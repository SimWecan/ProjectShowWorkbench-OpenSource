// hosts/mac/InspirationCapture.swift
// ProjectShow P6.6 macOS 灵感后台捕获桥接：
// 1. 可配置全局热键（Carbon RegisterEventHotKey）唤出灵感草稿并预填安全文本；
// 2. 可选剪贴板监听（默认关闭，按 changeCount 只处理新内容，密码管理器 Concealed 类型直接跳过）；
// 3. 密钥/Token/密码模式在宿主侧先做安全拦截，捕获后静默回传 /api/inspirations/capture；
// 4. 配置由本地服务提供，宿主定时/由页面通知刷新，禁用的热键会主动注销，避免继续占用系统快捷键。

import AppKit
import ApplicationServices
import Carbon
import Foundation

struct InspirationCaptureConfig: Equatable {
    var enabled: Bool
    var clipboardEnabled: Bool
    var silent: Bool
    var hotkey: String
    var dedupeWindowMs: Int

    // 宿主在未成功读取本地服务配置前保持安全默认：不捕获、不监听剪贴板。
    static let safeDefaults = InspirationCaptureConfig(
        enabled: false,
        clipboardEnabled: false,
        silent: true,
        hotkey: "option+command+i",
        dedupeWindowMs: 300_000
    )
}

private struct InspirationCaptureConfigEnvelope: Decodable {
    let config: RawConfig?
    struct RawConfig: Decodable {
        let enabled: Bool?
        let clipboardEnabled: Bool?
        let silent: Bool?
        let hotkey: String?
        let dedupeWindowMs: Int?
    }
}

/// 配置的全局热键：支持 option+command+i、alt+cmd+i、⌥⌘I 等写法。
struct InspirationHotkeySpec: Equatable {
    let keyCode: UInt32
    let modifiers: UInt32
    let label: String

    private static let keyCodes: [String: UInt32] = [
        "a": UInt32(kVK_ANSI_A), "b": UInt32(kVK_ANSI_B), "c": UInt32(kVK_ANSI_C),
        "d": UInt32(kVK_ANSI_D), "e": UInt32(kVK_ANSI_E), "f": UInt32(kVK_ANSI_F),
        "g": UInt32(kVK_ANSI_G), "h": UInt32(kVK_ANSI_H), "i": UInt32(kVK_ANSI_I),
        "j": UInt32(kVK_ANSI_J), "k": UInt32(kVK_ANSI_K), "l": UInt32(kVK_ANSI_L),
        "m": UInt32(kVK_ANSI_M), "n": UInt32(kVK_ANSI_N), "o": UInt32(kVK_ANSI_O),
        "p": UInt32(kVK_ANSI_P), "q": UInt32(kVK_ANSI_Q), "r": UInt32(kVK_ANSI_R),
        "s": UInt32(kVK_ANSI_S), "t": UInt32(kVK_ANSI_T), "u": UInt32(kVK_ANSI_U),
        "v": UInt32(kVK_ANSI_V), "w": UInt32(kVK_ANSI_W), "x": UInt32(kVK_ANSI_X),
        "y": UInt32(kVK_ANSI_Y), "z": UInt32(kVK_ANSI_Z),
        "0": UInt32(kVK_ANSI_0), "1": UInt32(kVK_ANSI_1), "2": UInt32(kVK_ANSI_2),
        "3": UInt32(kVK_ANSI_3), "4": UInt32(kVK_ANSI_4), "5": UInt32(kVK_ANSI_5),
        "6": UInt32(kVK_ANSI_6), "7": UInt32(kVK_ANSI_7), "8": UInt32(kVK_ANSI_8),
        "9": UInt32(kVK_ANSI_9),
        "space": UInt32(kVK_Space), "return": UInt32(kVK_Return), "enter": UInt32(kVK_Return),
        "escape": UInt32(kVK_Escape), "esc": UInt32(kVK_Escape), "tab": UInt32(kVK_Tab),
    ]

    static func parse(_ raw: String) -> InspirationHotkeySpec? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !text.isEmpty else { return nil }
        text = text
            .replacingOccurrences(of: "⌥", with: " option+")
            .replacingOccurrences(of: "⌘", with: " command+")
            .replacingOccurrences(of: "⌃", with: " control+")
            .replacingOccurrences(of: "⇧", with: " shift+")
        let tokens = text.split(separator: "+").map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard tokens.count >= 2 else { return nil }

        var modifiers: UInt32 = 0
        var keyToken = ""
        for token in tokens {
            switch token {
            case "option", "alt": modifiers |= UInt32(optionKey)
            case "command", "cmd": modifiers |= UInt32(cmdKey)
            case "control", "ctrl": modifiers |= UInt32(controlKey)
            case "shift": modifiers |= UInt32(shiftKey)
            default:
                guard keyToken.isEmpty else { return nil }
                keyToken = token
            }
        }
        guard !keyToken.isEmpty, modifiers != 0, let keyCode = keyCodes[keyToken] else { return nil }

        var label = ""
        if modifiers & UInt32(controlKey) != 0 { label += "⌃" }
        if modifiers & UInt32(optionKey) != 0 { label += "⌥" }
        if modifiers & UInt32(shiftKey) != 0 { label += "⇧" }
        if modifiers & UInt32(cmdKey) != 0 { label += "⌘" }
        label += keyToken.uppercased()
        return InspirationHotkeySpec(keyCode: keyCode, modifiers: modifiers, label: label)
    }
}

/// 宿主侧敏感内容防线。与后端保持同一类高风险模式，宁可放过多普通文本，也不把密钥/密码写入灵感。
enum InspirationCaptureSafety {
    private static let patterns: [NSRegularExpression] = [
        "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
        "\\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}\\b",
        "\\bAIza[0-9A-Za-z_-]{20,}\\b",
        "\\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\\b",
        "\\bAKIA[0-9A-Z]{16}\\b",
        "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b",
        "\\bBearer\\s+[A-Za-z0-9._~+/=-]{12,}",
        "\\b(?:ps|tf)_[A-Za-z0-9_-]{12,}\\b",
        "(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|pwd|密码)\\s*[:=：]\\s*[\"']?[^\\s\"',;，。]{6,}",
    ].compactMap { try? NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }

    static func containsSensitiveContent(_ text: String) -> Bool {
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return patterns.contains { $0.firstMatch(in: text, options: [], range: range) != nil }
    }

    static func safeDraft(_ text: String) -> String {
        guard !containsSensitiveContent(text) else { return "" }
        return String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(4000))
    }

    static func isConcealedPasteboard(_ pasteboard: NSPasteboard) -> Bool {
        let concealed = NSPasteboard.PasteboardType(rawValue: "org.nspasteboard.ConcealedType")
        return pasteboard.types?.contains(concealed) == true
    }

    /// 全局热键优先捕获系统当前选中文本；若焦点元素是安全输入框则不读取。
    static func selectedText() -> String? {
        let systemWide = AXUIElementCreateSystemWide()
        var focusedValue: CFTypeRef?
        guard AXUIElementCopyAttributeValue(systemWide, kAXFocusedUIElementAttribute as CFString, &focusedValue) == .success,
              let focusedValue,
              CFGetTypeID(focusedValue) == AXUIElementGetTypeID() else { return nil }
        let focused = focusedValue as! AXUIElement
        var roleValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(focused, kAXRoleAttribute as CFString, &roleValue) == .success,
           (roleValue as? String) == "AXSecureTextField" {
            return nil
        }
        var selectedValue: CFTypeRef?
        guard AXUIElementCopyAttributeValue(focused, kAXSelectedTextAttribute as CFString, &selectedValue) == .success,
              let text = selectedValue as? String,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return text
    }
}

final class InspirationCaptureClient {
    private let lock = NSLock()
    private var baseUrl: URL
    private let repoRoot: String?
    private let dataDir: String?
    private let session: URLSession

    init(baseUrl: URL, repoRoot: String?, dataDir: String? = nil) {
        self.baseUrl = baseUrl
        self.repoRoot = repoRoot
        self.dataDir = dataDir
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 3
        config.timeoutIntervalForResource = 5
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        self.session = URLSession(configuration: config)
    }

    func updateBaseUrl(_ nextUrl: URL) {
        guard nextUrl.scheme?.lowercased() == "http",
              let host = nextUrl.host?.lowercased(),
              isLoopbackHostName(host) else {
            return
        }
        lock.lock()
        baseUrl = nextUrl
        lock.unlock()
    }

    private func activeBaseUrl() -> URL {
        if let discovered = discoverRuntimeBaseUrl(repoRoot: repoRoot, dataDir: dataDir) {
            lock.lock()
            baseUrl = discovered
            lock.unlock()
            return discovered
        }
        lock.lock()
        let current = baseUrl
        lock.unlock()
        return current
    }

    private func readToken() -> String? {
        if let env = ProcessInfo.processInfo.environment["PROJECTSHOW_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines), !env.isEmpty {
            return env
        }
        let tokenPath: String
        if let customDir = dataDir?.trimmingCharacters(in: .whitespacesAndNewlines), !customDir.isEmpty {
            tokenPath = (customDir as NSString).appendingPathComponent(".token")
        } else if let envDir = ProcessInfo.processInfo.environment["PROJECTSHOW_DATA_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines), !envDir.isEmpty {
            tokenPath = (envDir as NSString).appendingPathComponent(".token")
        } else {
            guard let root = repoRoot, !root.isEmpty else { return nil }
            tokenPath = (root as NSString).appendingPathComponent("data/.token")
        }
        guard let raw = try? String(contentsOfFile: tokenPath, encoding: .utf8) else { return nil }
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return token.isEmpty ? nil : token
    }

    func fetchConfig(completion: @escaping (InspirationCaptureConfig?) -> Void) {
        guard let token = readToken() else { completion(nil); return }
        let targetBase = activeBaseUrl()
        var request = URLRequest(url: targetBase.appendingPathComponent("api/inspirations/capture/config"))
        request.setValue(token, forHTTPHeaderField: "x-ps-token")
        session.dataTask(with: request) { data, response, _ in
            guard let http = response as? HTTPURLResponse, http.statusCode == 200, let data,
                  let envelope = try? JSONDecoder().decode(InspirationCaptureConfigEnvelope.self, from: data),
                  let raw = envelope.config else {
                completion(nil)
                return
            }
            var config = InspirationCaptureConfig.safeDefaults
            if let value = raw.enabled { config.enabled = value }
            if let value = raw.clipboardEnabled { config.clipboardEnabled = value }
            if let value = raw.silent { config.silent = value }
            if let value = raw.hotkey { config.hotkey = value }
            if let value = raw.dedupeWindowMs { config.dedupeWindowMs = value }
            completion(config)
        }.resume()
    }

    func capture(text: String, source: String, completion: ((Bool) -> Void)? = nil) {
        guard let token = readToken() else { completion?(false); return }
        let targetBase = activeBaseUrl()
        var request = URLRequest(url: targetBase.appendingPathComponent("api/inspirations/capture"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-ps-token")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["source": source, "content": text])
        session.dataTask(with: request) { _, response, _ in
            guard let http = response as? HTTPURLResponse else { completion?(false); return }
            completion?((200..<300).contains(http.statusCode))
        }.resume()
    }
}

private func inspirationHotKeyCallback(
    _ nextHandler: EventHandlerCallRef?,
    _ event: EventRef?,
    _ userData: UnsafeMutableRawPointer?
) -> OSStatus {
    guard let userData else { return noErr }
    let manager = Unmanaged<InspirationHotkeyManager>.fromOpaque(userData).takeUnretainedValue()
    manager.fire()
    return noErr
}

final class InspirationHotkeyManager {
    var onHotKey: (() -> Void)?
    private var hotKeyRef: EventHotKeyRef?
    private var handlerRef: EventHandlerRef?
    private let signature: OSType = 0x5053494E // 'PSIN'

    init() {
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(
            GetApplicationEventTarget(),
            inspirationHotKeyCallback,
            1,
            &eventType,
            Unmanaged.passUnretained(self).toOpaque(),
            &handlerRef
        )
    }

    deinit {
        unregister()
        if let handlerRef { RemoveEventHandler(handlerRef) }
    }

    func unregister() {
        if let hotKeyRef {
            UnregisterEventHotKey(hotKeyRef)
            self.hotKeyRef = nil
        }
    }

    @discardableResult
    func register(_ spec: InspirationHotkeySpec) -> Bool {
        unregister()
        let hotKeyID = EventHotKeyID(signature: signature, id: 1)
        let status = RegisterEventHotKey(
            spec.keyCode,
            spec.modifiers,
            hotKeyID,
            GetApplicationEventTarget(),
            0,
            &hotKeyRef
        )
        return status == noErr
    }

    fileprivate func fire() {
        onHotKey?()
    }
}

final class InspirationCaptureBridge {
    private let client: InspirationCaptureClient
    private let hotkeyManager = InspirationHotkeyManager()
    private var config = InspirationCaptureConfig.safeDefaults
    private var currentHotkey: InspirationHotkeySpec?
    private var configTimer: Timer?
    private var clipboardTimer: Timer?
    private var configFetchInFlight = false
    private var lastChangeCount = NSPasteboard.general.changeCount
    private var started = false
    var onQuickNote: ((String) -> Void)?
    var onHotkeyConflict: (() -> Void)?
    private var rejectedSpec: InspirationHotkeySpec?
    var onCaptureFeedback: ((String) -> Void)?

    init(baseUrl: URL, repoRoot: String?, dataDir: String? = nil) {
        self.client = InspirationCaptureClient(baseUrl: baseUrl, repoRoot: repoRoot, dataDir: dataDir)
        self.hotkeyManager.onHotKey = { [weak self] in self?.handleGlobalHotKey() }
    }

    func updateBaseUrl(_ nextUrl: URL) {
        client.updateBaseUrl(nextUrl)
        refreshConfigNow()
    }

    func start() {
        guard !started else { return }
        started = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.lastChangeCount = NSPasteboard.general.changeCount
            self.clipboardTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: true) { [weak self] _ in
                self?.pollClipboard()
            }
            self.configTimer = Timer.scheduledTimer(withTimeInterval: 8.0, repeats: true) { [weak self] _ in
                self?.refreshConfig()
            }
            self.refreshConfig()
        }
    }

    func refreshConfigNow() {
        DispatchQueue.main.async { [weak self] in self?.refreshConfig() }
    }

    private func refreshConfig() {
        guard !configFetchInFlight else { return }
        configFetchInFlight = true
        client.fetchConfig { [weak self] fetched in
            DispatchQueue.main.async {
                guard let self else { return }
                self.configFetchInFlight = false
                if let fetched { self.applyConfig(fetched) }
            }
        }
    }

    private func applyConfig(_ next: InspirationCaptureConfig) {
        let previous = config
        config = next
        if next.enabled, let spec = InspirationHotkeySpec.parse(next.hotkey) {
            if currentHotkey != spec {
                if hotkeyManager.register(spec) {
                    currentHotkey = spec
                    rejectedSpec = nil
                } else {
                    currentHotkey = nil
                    if rejectedSpec != spec { onHotkeyConflict?() }
                    rejectedSpec = spec
                }
            }
        } else {
            hotkeyManager.unregister()
            currentHotkey = nil
        }
        if !next.enabled || !next.clipboardEnabled || previous.clipboardEnabled != next.clipboardEnabled {
            // 启用监听时从当前剪贴板状态开始，不把已经存在的内容误当成新捕获。
            lastChangeCount = NSPasteboard.general.changeCount
        }
    }

    private func pollClipboard() {
        let pasteboard = NSPasteboard.general
        let count = pasteboard.changeCount
        guard config.enabled, config.clipboardEnabled else {
            lastChangeCount = count
            return
        }
        guard count != lastChangeCount else { return }
        lastChangeCount = count
        guard !InspirationCaptureSafety.isConcealedPasteboard(pasteboard) else { return }
        guard let text = pasteboard.string(forType: .string) else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !InspirationCaptureSafety.containsSensitiveContent(trimmed) else { return }
        sendCapture(trimmed, source: "clipboard")
    }

    private func handleGlobalHotKey() {
        guard config.enabled else { return }
        let board = NSPasteboard.general
        let text = InspirationCaptureSafety.isConcealedPasteboard(board) ? "" :
            (board.string(forType: .string) ?? InspirationCaptureSafety.selectedText() ?? "")
        let draft = InspirationCaptureSafety.safeDraft(text)
        if let onQuickNote { onQuickNote(draft) }
        else if !draft.isEmpty { sendCapture(draft, source: "hotkey") }
    }

    private func sendCapture(_ text: String, source: String) {
        let payload = String(text.prefix(8000))
        client.capture(text: payload, source: source) { [weak self] ok in
            guard ok, let self, !self.config.silent else { return }
            DispatchQueue.main.async { self.onCaptureFeedback?(source) }
        }
    }
}

/// 无界面自检：构建宿主与人工回归时验证热键解析和敏感内容拦截。
func runInspirationCaptureSelfTest() -> Bool {
    let cases: [(String, Bool)] = [
        ("parse option+command+i", InspirationHotkeySpec.parse("option+command+i") != nil),
        ("empty draft", InspirationCaptureSafety.safeDraft("   ").isEmpty),
        ("bounded draft", InspirationCaptureSafety.safeDraft(String(repeating: "字", count: 4010)).count == 4000),
        ("draft excludes passwords", InspirationCaptureSafety.safeDraft("password: " + String(repeating: "x", count: 20)).isEmpty),
        ("custom shortcut", InspirationHotkeySpec.parse("command+shift+alt+7") != nil),
        ("parse alt+cmd+i", InspirationHotkeySpec.parse("alt+cmd+i") != nil),
        ("parse ⌥⌘I", InspirationHotkeySpec.parse("⌥⌘I") != nil),
        ("reject modifierless hotkey", InspirationHotkeySpec.parse("i") == nil),
        ("detect sk token", InspirationCaptureSafety.containsSensitiveContent("sk-test-1234567890abcdef")),
        ("detect password assignment", InspirationCaptureSafety.containsSensitiveContent("password: hunter2hunter2")),
        ("detect private key", InspirationCaptureSafety.containsSensitiveContent("-----BEGIN PRIVATE KEY-----")),
        ("allow normal inspiration", !InspirationCaptureSafety.containsSensitiveContent("整理一个灵感：给全局热键增加页面开关")),
    ]
    var ok = true
    for (name, passed) in cases {
        print("[capture-selftest] \(passed ? "PASS" : "FAIL") \(name)")
        if !passed { ok = false }
    }
    return ok
}

/// 宿主到本地服务的无界面连通性探针：验证 Token 文件、配置接口与字段解析。
func runInspirationCaptureConnectionProbe(baseUrl: URL, repoRoot: String?, dataDir: String? = nil) -> Bool {
    let client = InspirationCaptureClient(baseUrl: baseUrl, repoRoot: repoRoot, dataDir: dataDir)
    let semaphore = DispatchSemaphore(value: 0)
    var fetched: InspirationCaptureConfig?
    client.fetchConfig { config in
        fetched = config
        semaphore.signal()
    }
    let completed = semaphore.wait(timeout: .now() + 5) == .success
    guard completed, let fetched else {
        print("[capture-probe] FAILED")
        return false
    }
    print("[capture-probe] PASS enabled=\(fetched.enabled) clipboard=\(fetched.clipboardEnabled) silent=\(fetched.silent) hotkey=\(fetched.hotkey)")
    return true
}
