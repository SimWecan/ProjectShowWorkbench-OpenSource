// hosts/mac/ProjectShowHost.swift
// macOS 原生桌面宿主：置顶悬浮指挥条 (NSPanel) + 主控制台 (WKWebView) + 系统菜单栏托盘 (NSStatusItem)
// 关键修复与纪律：
// 1. 使用 withExtendedLifetime 强持有 delegate，防止 swiftc -O 下弱引用 app.delegate 提前释放导致无界面；
// 2. 启动时优先从 data/runtime.json 动态发现活跃回环端口并校验同机 PID，未运行则以独立脱离进程拉起本地 Node 编排服务；
// 3. 运行期监听前端 runtime.port_migrated 通知与 data/runtime.json 变化，自动切换控制台、悬浮条与灵感捕获目标端口；
// 4. 退出宿主绝不杀死后台 Node 服务或托管中的 AI 执行进程；
// 5. 自动按 NSScreen.main.visibleFrame 定位悬浮条，启动直接唤起主控制台并支持重复 open 重新置前。

import AppKit
import ApplicationServices
import Darwin
import Foundation
import UniformTypeIdentifiers
import WebKit

private struct RuntimeEndpointFile: Decodable {
    let host: String?
    let activePort: Int?
    let port: Int?
    let url: String?
    let pid: Int32?
    let preferredPort: Int?
    let fallbackReason: String?
    let migrationEpoch: Int?
}

func isLoopbackHostName(_ host: String) -> Bool {
    let clean = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return ["127.0.0.1", "localhost", "::1", "[::1]"].contains(clean)
}

func isLocalPidRunning(_ pid: Int32) -> Bool {
    guard pid > 0 else { return false }
    if kill(pid, 0) == 0 { return true }
    return errno == EPERM
}

func resolveRuntimeDataDir(repoRoot: String?, dataDir: String? = nil) -> String? {
    if let explicit = dataDir?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
        return explicit
    }
    if let envDir = ProcessInfo.processInfo.environment["PROJECTSHOW_DATA_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
       !envDir.isEmpty {
        return envDir
    }
    guard let root = repoRoot?.trimmingCharacters(in: .whitespacesAndNewlines), !root.isEmpty else {
        return nil
    }
    return (root as NSString).appendingPathComponent("data")
}

func discoverRuntimeBaseUrl(repoRoot: String?, dataDir: String? = nil) -> URL? {
    guard let resolvedDataDir = resolveRuntimeDataDir(repoRoot: repoRoot, dataDir: dataDir) else {
        return nil
    }
    let runtimePath = (resolvedDataDir as NSString).appendingPathComponent("runtime.json")
    guard let raw = try? Data(contentsOf: URL(fileURLWithPath: runtimePath)),
          let record = try? JSONDecoder().decode(RuntimeEndpointFile.self, from: raw) else {
        return nil
    }

    if let pid = record.pid, !isLocalPidRunning(pid) {
        return nil
    }

    var host = (record.host ?? "127.0.0.1").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var port = record.activePort ?? record.port ?? 0

    if let rawUrl = record.url?.trimmingCharacters(in: .whitespacesAndNewlines), !rawUrl.isEmpty,
       let parsed = URL(string: rawUrl), parsed.scheme?.lowercased() == "http",
       let parsedHost = parsed.host?.lowercased(), isLoopbackHostName(parsedHost) {
        host = parsedHost
        if port <= 0, let parsedPort = parsed.port {
            port = parsedPort
        }
    }

    guard isLoopbackHostName(host), (1...65535).contains(port) else {
        return nil
    }
    let urlHost = host == "::1" ? "[::1]" : host
    return URL(string: "http://\(urlHost):\(port)")
}

struct HostConfig {
    var baseUrl: URL
    let repoRoot: String?
    let dataDir: String?
    let explicitUrl: Bool
    let smokeCheck: Bool

    static func parse(_ args: [String]) -> HostConfig {
        let envUrl = ProcessInfo.processInfo.environment["PROJECTSHOW_URL"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        var urlStr = envUrl
        var explicit = envUrl != nil && !(envUrl?.isEmpty ?? true)
        var smoke = false
        var cliDataDir: String? = nil
        var i = 1
        while i < args.count {
            if args[i] == "--smoke-check" {
                smoke = true
            } else if args[i] == "--url", i + 1 < args.count {
                urlStr = args[i + 1]
                explicit = true
                i += 1
            } else if args[i] == "--data-dir", i + 1 < args.count {
                cliDataDir = args[i + 1]
                i += 1
            }
            i += 1
        }
        let plistRepo = Bundle.main.object(forInfoDictionaryKey: "ProjectShowRepoRoot") as? String
        let envRepo = ProcessInfo.processInfo.environment["PROJECTSHOW_REPO_ROOT"]
        let repoRoot = envRepo ?? plistRepo

        if !explicit, let discovered = discoverRuntimeBaseUrl(repoRoot: repoRoot, dataDir: cliDataDir) {
            urlStr = discovered.absoluteString
        }
        let finalUrlStr = (urlStr?.isEmpty == false ? urlStr! : "http://127.0.0.1:7899")
        guard let parsed = URL(string: finalUrlStr),
              let host = parsed.host?.lowercased(),
              isLoopbackHostName(host) else {
            fputs("[ProjectShowHost] Rejected non-loopback URL: \(finalUrlStr)\n", stderr)
            exit(2)
        }
        return HostConfig(baseUrl: parsed, repoRoot: repoRoot, dataDir: cliDataDir, explicitUrl: explicit, smokeCheck: smoke)
    }
}

func checkServerHealthy(baseUrl: URL) -> Bool {
    let healthUrl = baseUrl.appendingPathComponent("health")
    var req = URLRequest(url: healthUrl)
    req.timeoutInterval = 1.0
    let sem = DispatchSemaphore(value: 0)
    var healthy = false
    let task = URLSession.shared.dataTask(with: req) { data, resp, _ in
        if let http = resp as? HTTPURLResponse, http.statusCode == 200,
           let d = data, let text = String(data: d, encoding: .utf8),
           text.contains("projectshow-command-center") {
            healthy = true
        }
        sem.signal()
    }
    task.resume()
    _ = sem.wait(timeout: .now() + 1.2)
    return healthy
}

@discardableResult
func ensureLocalServerRunning(config: HostConfig) -> URL {
    if !config.explicitUrl,
       let discovered = discoverRuntimeBaseUrl(repoRoot: config.repoRoot, dataDir: config.dataDir),
       checkServerHealthy(baseUrl: discovered) {
        return discovered
    }
    if checkServerHealthy(baseUrl: config.baseUrl) { return config.baseUrl }
    guard let repoRoot = config.repoRoot else { return config.baseUrl }
    let entry = (repoRoot as NSString).appendingPathComponent("server/index.mjs")
    guard FileManager.default.fileExists(atPath: entry) else { return config.baseUrl }

    let candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
    guard let nodeBin = candidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
        return config.baseUrl
    }

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: nodeBin)
    proc.arguments = [entry]
    proc.currentDirectoryURL = URL(fileURLWithPath: repoRoot)
    var env = ProcessInfo.processInfo.environment
    if config.explicitUrl, let port = config.baseUrl.port {
        env["PROJECTSHOW_PORT"] = String(port)
    }
    if let dataDir = config.dataDir, !dataDir.isEmpty {
        env["PROJECTSHOW_DATA_DIR"] = dataDir
    }
    proc.environment = env
    proc.standardInput = FileHandle.nullDevice
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    try? proc.run()

    for _ in 0..<25 {
        if !config.explicitUrl,
           let discovered = discoverRuntimeBaseUrl(repoRoot: config.repoRoot, dataDir: config.dataDir),
           checkServerHealthy(baseUrl: discovered) {
            return discovered
        }
        if checkServerHealthy(baseUrl: config.baseUrl) { return config.baseUrl }
        Thread.sleep(forTimeInterval: 0.15)
    }
    if !config.explicitUrl,
       let discovered = discoverRuntimeBaseUrl(repoRoot: config.repoRoot, dataDir: config.dataDir) {
        return discovered
    }
    return config.baseUrl
}

@MainActor
final class ConsoleWebDelegate: NSObject, WKUIDelegate, WKNavigationDelegate {
    var baseUrl: URL

    init(baseUrl: URL) {
        self.baseUrl = baseUrl
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.begin { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Terrafin ProjectshowWorkbench"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.runModal()
        completionHandler()
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Terrafin ProjectshowWorkbench"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        let resp = alert.runModal()
        completionHandler(resp == .alertFirstButtonReturn)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Terrafin ProjectshowWorkbench"
        alert.informativeText = prompt
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 340, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        let resp = alert.runModal()
        completionHandler(resp == .alertFirstButtonReturn ? input.stringValue : nil)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let target = baseUrl.appendingPathComponent("console").absoluteString
        let html = """
        <!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        body{margin:0;min-height:100vh;display:grid;place-items:center;background:#081018;color:#edf5f7;font:14px/1.6 -apple-system,sans-serif;}
        .box{max-width:460px;padding:24px;border:1px solid rgba(151,177,198,.25);border-radius:16px;background:#101d2a;}
        h2{margin:0 0 8px;font-size:18px;color:#ffd27d;} p{color:#9eb3bf;margin:0 0 14px;}
        button{border:1px solid #71e4bd;background:rgba(113,228,189,.15);color:#71e4bd;padding:7px 14px;border-radius:9px;font-weight:600;cursor:pointer;}
        </style></head><body><div class="box">
        <h2>本地服务尚未就绪</h2>
        <p>无法连接 \(target)（\(error.localizedDescription)）。请确认本机已运行 <code>npm start</code> 后点击重试。</p>
        <button onclick="location.href='\(target)'">重新连接</button>
        </div></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }
}

@MainActor
final class ProjectShowAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler {
    var config: HostConfig
    let webDelegate: ConsoleWebDelegate
    var statusItem: NSStatusItem?
    var floatPanel: NSPanel?
    var floatWebView: WKWebView?
    var consoleWindow: NSWindow?
    var consoleWebView: WKWebView?
    var runtimeSyncTimer: Timer?
    var forceQuit = false
    var floatMode: String = "bar"        // "bar" | "dot"
    var floatDockEdge: String = "top"    // "top" | "bottom" | "left" | "right" | "float"
    var dragStartMouse: NSPoint?
    var dragStartOrigin: NSPoint?
    var floatOverlayKind = ""
    var floatOverlayRestoreFrame: NSRect?
    var mouseUpMonitor: Any?
    var inspirationCapture: InspirationCaptureBridge?
    private var captureFeedbackWorkItem: DispatchWorkItem?
    private var captureFeedbackActive = false
    private var captureFeedbackImage: NSImage?
    private var captureFeedbackTitle = ""
    private var captureFeedbackPosition: NSControl.ImagePosition = .imageOnly

    init(config: HostConfig) {
        self.config = config
        self.webDelegate = ConsoleWebDelegate(baseUrl: config.baseUrl)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let resolvedUrl = ensureLocalServerRunning(config: config)
        config.baseUrl = resolvedUrl
        webDelegate.baseUrl = resolvedUrl
        applyBrandIcon()
        setupMainMenu()
        setupStatusBar()
        setupFloatPanel()
        setupConsoleWindow()
        setupInspirationCapture()
        startRuntimeSyncTimer()
        // 兜底监听鼠标松开：即使指针滑出屏幕边缘导致 WebKit 漏发 pointerup，也能可靠触发四边吸附
        mouseUpMonitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseUp) { [weak self] event in
            if let self = self, self.dragStartMouse != nil, let panel = self.floatPanel {
                self.finishFloatDrag(panel)
            }
            return event
        }
        openConsole()
    }

    private func startRuntimeSyncTimer() {
        runtimeSyncTimer?.invalidate()
        runtimeSyncTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.rediscoverRuntimeEndpoint()
            }
        }
    }

    private func sameOrigin(_ a: URL?, _ b: URL) -> Bool {
        guard let a else { return false }
        return a.scheme?.lowercased() == b.scheme?.lowercased()
            && a.host?.lowercased() == b.host?.lowercased()
            && a.port == b.port
    }

    private func switchRuntimeBaseUrl(_ nextUrl: URL, sourceWebView: WKWebView? = nil) {
        guard nextUrl.scheme?.lowercased() == "http",
              let host = nextUrl.host?.lowercased(),
              isLoopbackHostName(host),
              let port = nextUrl.port, (1...65535).contains(port) else {
            return
        }
        let changed = !sameOrigin(config.baseUrl, nextUrl)
        config.baseUrl = nextUrl
        webDelegate.baseUrl = nextUrl
        inspirationCapture?.updateBaseUrl(nextUrl)

        if let wv = consoleWebView, wv !== sourceWebView, !sameOrigin(wv.url, nextUrl) {
            var comps = URLComponents(url: nextUrl.appendingPathComponent("console"), resolvingAgainstBaseURL: false)
            if let frag = wv.url?.fragment, !frag.isEmpty { comps?.fragment = frag }
            if let target = comps?.url {
                wv.load(URLRequest(url: target))
            }
        }
        if let fwv = floatWebView, fwv !== sourceWebView, !sameOrigin(fwv.url, nextUrl) {
            fwv.load(URLRequest(url: nextUrl.appendingPathComponent("floatbar")))
        }
        if changed {
            statusItem?.button?.toolTip = "Terrafin ProjectshowWorkbench (\(nextUrl.absoluteString))"
        }
    }

    private func rediscoverRuntimeEndpoint() {
        guard let discovered = discoverRuntimeBaseUrl(repoRoot: config.repoRoot, dataDir: config.dataDir) else {
            return
        }
        guard !sameOrigin(config.baseUrl, discovered) else { return }
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard checkServerHealthy(baseUrl: discovered) else { return }
            DispatchQueue.main.async {
                self?.switchRuntimeBaseUrl(discovered)
            }
        }
    }

    private func applyBrandIcon() {
        if let icon = Bundle.main.image(forResource: "AppIcon") {
            NSApp.applicationIconImage = icon
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openConsole()
        floatPanel?.orderFrontRegardless()
        return true
    }

    private func makePlatformUserScript() -> WKUserScript {
        let js = "window.__PS_PLATFORM__='macos';if(document.documentElement){document.documentElement.dataset.platform='macos';}"
        return WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "打开主控制台", action: #selector(openConsole), keyEquivalent: "o")
        appMenu.addItem(withTitle: "设置…", action: #selector(openSettings), keyEquivalent: ",")
        appMenu.addItem(withTitle: "刷新界面", action: #selector(reloadConsole), keyEquivalent: "r")
        appMenu.addItem(withTitle: "显示 / 隐藏悬浮指挥条", action: #selector(toggleFloatbar), keyEquivalent: "f")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出桌面宿主（保留后台 AI 进程）", action: #selector(quitHostOnly), keyEquivalent: "q")
        appItem.submenu = appMenu

        // 支持 Cmd+C / Cmd+V / Cmd+A 编辑快捷键
        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        // 支持标准 macOS 窗口快捷键 Cmd+W / Cmd+M
        let winItem = NSMenuItem()
        mainMenu.addItem(winItem)
        let winMenu = NSMenu(title: "窗口")
        winMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winItem.submenu = winMenu

        NSApp.mainMenu = mainMenu
    }

    private func setupStatusBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let icon = Bundle.main.image(forResource: "AppIcon") {
            let mini = icon.copy() as? NSImage ?? icon
            mini.size = NSSize(width: 18, height: 18)
            mini.isTemplate = false
            item.button?.image = mini
            item.button?.imagePosition = .imageOnly
        } else {
            item.button?.title = "PS"
        }
        item.button?.toolTip = "Terrafin ProjectshowWorkbench"
        let menu = NSMenu()
        menu.addItem(withTitle: "打开主控制台", action: #selector(openConsole), keyEquivalent: "o")
        menu.addItem(withTitle: "显示 / 隐藏悬浮指挥条", action: #selector(toggleFloatbar), keyEquivalent: "f")
        menu.addItem(withTitle: "在默认浏览器中打开", action: #selector(openInBrowser), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出桌面宿主（保留后台 AI 进程）", action: #selector(quitHostOnly), keyEquivalent: "q")
        item.menu = menu
        statusItem = item
    }

    private func setupFloatPanel() {
        let contentCtrl = WKUserContentController()
        contentCtrl.addUserScript(makePlatformUserScript())
        contentCtrl.add(self, name: "psHost")
        let webCfg = WKWebViewConfiguration()
        webCfg.userContentController = contentCtrl

        let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let barW: CGFloat = 560
        let barH: CGFloat = 54
        let originX = visible.midX - barW / 2
        let originY = visible.maxY - barH - 6
        let frame = NSRect(x: originX, y: originY, width: barW, height: barH)

        let panel = NSPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        // 交由前端 pointer capture + Swift drag_begin/step/end 统一接管拖动，避免系统原生拖动吞掉 pointerup 导致无法贴边吸附
        panel.isMovableByWindowBackground = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        let wv = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: webCfg)
        wv.setValue(false, forKey: "drawsBackground")
        wv.autoresizingMask = [.width, .height]
        wv.load(URLRequest(url: config.baseUrl.appendingPathComponent("floatbar")))

        panel.contentView = wv
        panel.orderFrontRegardless()
        floatPanel = panel
        floatWebView = wv
    }

    private func setupInspirationCapture() {
        let bridge = InspirationCaptureBridge(baseUrl: config.baseUrl, repoRoot: config.repoRoot, dataDir: config.dataDir)
        bridge.onQuickNote = { [weak self] text in
            self?.openConsole()
            self?.presentQuickNote(text)
        }
        bridge.onHotkeyConflict = { [weak self] in
            self?.consoleWebView?.evaluateJavaScript("window.__psHotkeyConflict?.()")
        }
        bridge.onCaptureFeedback = { [weak self] _ in self?.flashInspirationCaptureFeedback() }
        bridge.start()
        inspirationCapture = bridge
    }

    private func presentQuickNote(_ text: String, retries: Int = 20) {
        guard let view = consoleWebView else { return }
        if !view.isLoading, let url = view.url,
           url.scheme == config.baseUrl.scheme, url.host == config.baseUrl.host,
           url.port == config.baseUrl.port, url.path == "/console" {
            // Pass the draft as data, never as a JS expression or URL parameter.
            view.callAsyncJavaScript(
                "if (!window.__psQuickNote) return false; await window.__psQuickNote(draft); return true",
                arguments: ["draft": text], in: nil, in: .page
            ) { [weak self] result in
                if case .success(let value) = result, value as? Bool == false, retries > 0 {
                    self?.retryQuickNote(text, retries)
                }
            }
        } else if retries > 0 {
            retryQuickNote(text, retries)
        }
    }

    private func retryQuickNote(_ text: String, _ retries: Int) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            self?.presentQuickNote(text, retries: retries - 1)
        }
    }

    private func flashInspirationCaptureFeedback() {
        guard let button = statusItem?.button else { return }
        if !captureFeedbackActive {
            captureFeedbackActive = true
            captureFeedbackImage = button.image
            captureFeedbackTitle = button.title
            captureFeedbackPosition = button.imagePosition
        }
        captureFeedbackWorkItem?.cancel()
        button.image = nil
        button.title = "💡"
        button.imagePosition = .noImage
        let restore = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.statusItem?.button?.image = self.captureFeedbackImage
            self.statusItem?.button?.title = self.captureFeedbackTitle
            self.statusItem?.button?.imagePosition = self.captureFeedbackPosition
            self.captureFeedbackActive = false
            self.captureFeedbackWorkItem = nil
        }
        captureFeedbackWorkItem = restore
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4, execute: restore)
    }

    private func setupConsoleWindow() {
        let contentCtrl = WKUserContentController()
        contentCtrl.addUserScript(makePlatformUserScript())
        contentCtrl.add(self, name: "psHost")
        let webCfg = WKWebViewConfiguration()
        webCfg.userContentController = contentCtrl
        let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let winW = min(1280, visible.width - 80)
        let winH = min(800, visible.height - 120)
        let rect = NSRect(
            x: visible.midX - winW / 2,
            y: visible.midY - winH / 2 - 20,
            width: winW,
            height: winH
        )
        let win = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "Terrafin ProjectshowWorkbench"
        win.delegate = self
        win.isReleasedWhenClosed = false
        // 防冷启动白闪 + 原生窗口尺寸与位置持久化
        win.backgroundColor = NSColor(srgbRed: 21.0 / 255.0, green: 23.0 / 255.0, blue: 25.0 / 255.0, alpha: 1.0)
        win.setFrameAutosaveName("ProjectShowConsoleWindow")

        let visualEffect = NSVisualEffectView(frame: NSRect(origin: .zero, size: rect.size))
        visualEffect.material = .underWindowBackground
        visualEffect.blendingMode = .behindWindow
        visualEffect.state = .followsWindowActiveState
        visualEffect.autoresizingMask = [.width, .height]

        let wv = WKWebView(frame: visualEffect.bounds, configuration: webCfg)
        wv.setValue(false, forKey: "drawsBackground")
        wv.uiDelegate = webDelegate
        wv.navigationDelegate = webDelegate
        wv.autoresizingMask = [.width, .height]
        wv.load(URLRequest(url: config.baseUrl.appendingPathComponent("console")))
        visualEffect.addSubview(wv)
        win.contentView = visualEffect

        consoleWindow = win
        consoleWebView = wv
    }

    @objc func openSettings() {
        openConsole()
        consoleWebView?.evaluateJavaScript(
            "window.__psOpenSettings ? window.__psOpenSettings() : document.getElementById('btn-open-settings')?.click()",
            completionHandler: nil
        )
    }

    @objc func openConsole() {
        presentConsole(focus: "")
    }

    private func presentConsole(focus: String) {
        let safeFocus = ["tasks", "inbox"].contains(focus) ? focus : ""
        if !safeFocus.isEmpty, var components = URLComponents(url: config.baseUrl.appendingPathComponent("console"), resolvingAgainstBaseURL: false) {
            components.fragment = safeFocus
            if let target = components.url, consoleWebView?.url?.absoluteString != target.absoluteString {
                consoleWebView?.load(URLRequest(url: target))
            }
        }
        if let win = consoleWindow {
            if win.isMiniaturized { win.deminiaturize(nil) }
            win.makeKeyAndOrderFront(nil)
        }
        NSApp.activate()
    }

    @objc func reloadConsole() {
        rediscoverRuntimeEndpoint()
        consoleWebView?.reload()
        floatWebView?.reload()
    }

    @objc func toggleFloatbar() {
        guard let panel = floatPanel else { return }
        if panel.isVisible { panel.orderOut(nil) } else { panel.orderFrontRegardless() }
    }

    @objc func openInBrowser() {
        NSWorkspace.shared.open(config.baseUrl.appendingPathComponent("console"))
    }

    @objc func quitHostOnly() {
        forceQuit = true
        NSApp.terminate(nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if forceQuit { return true }
        let alert = NSAlert()
        alert.messageText = "关闭主控制台窗口"
        alert.informativeText = "后台运行的 AI 执行进程与编排服务不会被停止。请选择操作："
        alert.addButton(withTitle: "最小化到托盘")
        alert.addButton(withTitle: "退出桌面宿主")
        alert.addButton(withTitle: "取消")
        let choice = alert.runModal()
        if choice == .alertFirstButtonReturn {
            sender.orderOut(nil)
            return false
        }
        if choice == .alertSecondButtonReturn {
            quitHostOnly()
            return true
        }
        return false
    }

    private func activeScreenFrame(near point: NSPoint, fallback panel: NSPanel) -> NSRect {
        for screen in NSScreen.screens where screen.frame.contains(point) {
            return screen.visibleFrame
        }
        let center = NSPoint(x: panel.frame.midX, y: panel.frame.midY)
        for screen in NSScreen.screens where screen.frame.contains(center) {
            return screen.visibleFrame
        }
        return panel.screen?.visibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    }

    private func targetSizeFor(mode: String, edge: String) -> NSSize {
        if mode == "dot" { return NSSize(width: 56, height: 56) }
        if edge == "left" || edge == "right" { return NSSize(width: 68, height: 336) }
        return NSSize(width: 560, height: 54)
    }

    /// T12：进度气泡与任务速览使用临时扩窗，关闭后逐像素恢复互动球原位置。
    private func resizeFloatPanelForOverlay(_ requestedKind: String) {
        guard let panel = floatPanel else { return }
        let kind = ["progress", "overview"].contains(requestedKind) ? requestedKind : ""
        if kind == floatOverlayKind { return }
        if kind.isEmpty {
            let restore = floatOverlayRestoreFrame
            floatOverlayKind = ""
            floatOverlayRestoreFrame = nil
            if let restore { panel.setFrame(restore, display: true, animate: true) }
            return
        }

        if floatOverlayRestoreFrame == nil { floatOverlayRestoreFrame = panel.frame }
        floatOverlayKind = kind
        guard let base = floatOverlayRestoreFrame else { return }
        let vertical = floatDockEdge == "left" || floatDockEdge == "right"
        // A docked bar must retain its full height while the bubble is visible.
        let minHeight = targetSizeFor(mode: floatMode, edge: floatDockEdge).height
        let size = vertical
            ? NSSize(width: 400, height: max(minHeight, kind == "overview" ? 380 : 170))
            : NSSize(width: 600, height: kind == "overview" ? 340 : 160)
        var x = base.midX - size.width / 2
        var y = base.midY - size.height / 2
        switch floatDockEdge {
        case "left": x = base.minX
        case "right": x = base.maxX - size.width
        case "top": y = base.maxY - size.height
        case "bottom": y = base.minY
        default: break
        }
        let visible = activeScreenFrame(near: NSPoint(x: base.midX, y: base.midY), fallback: panel)
        let margin: CGFloat = 6
        x = max(visible.minX + margin, min(x, visible.maxX - size.width - margin))
        y = max(visible.minY + margin, min(y, visible.maxY - size.height - margin))
        panel.setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true, animate: true)
        panel.orderFrontRegardless()
    }

    private func finishFloatDrag(_ panel: NSPanel) {
        dragStartMouse = nil
        dragStartOrigin = nil
        snapFloatPanelToEdge(panel, animate: true, useMouseAnchor: true)
    }

    private func snapFloatPanelToEdge(_ panel: NSPanel, animate: Bool = true, useMouseAnchor: Bool = false) {
        let mouse = NSEvent.mouseLocation
        let visible = activeScreenFrame(near: mouse, fallback: panel)
        let cur = panel.frame
        let margin: CGFloat = 6
        let prevEdge = floatDockEdge
        let wasVertical = (prevEdge == "left" || prevEdge == "right")

        // 使用有符号距离（允许拖动超出屏幕边缘产生负值），彻底解决 560px 横条贴近左右沿过冲后 abs() 变大失效的问题
        let leftGap = cur.minX - visible.minX
        let rightGap = visible.maxX - cur.maxX
        let topGap = visible.maxY - cur.maxY
        let bottomGap = cur.minY - visible.minY

        let mouseLeft = mouse.x - visible.minX
        let mouseRight = visible.maxX - mouse.x
        let mouseTop = visible.maxY - mouse.y
        let mouseBottom = mouse.y - visible.minY

        struct EdgeCandidate {
            let name: String
            let gap: CGFloat
            let mouseDist: CGFloat
        }

        var candidates: [EdgeCandidate] = []
        if leftGap <= 44 || mouseLeft <= 56 {
            candidates.append(EdgeCandidate(name: "left", gap: leftGap, mouseDist: max(0, mouseLeft)))
        }
        if rightGap <= 44 || mouseRight <= 56 {
            candidates.append(EdgeCandidate(name: "right", gap: rightGap, mouseDist: max(0, mouseRight)))
        }
        if topGap <= 36 || mouseTop <= 44 {
            candidates.append(EdgeCandidate(name: "top", gap: topGap, mouseDist: max(0, mouseTop)))
        }
        if bottomGap <= 36 || mouseBottom <= 44 {
            candidates.append(EdgeCandidate(name: "bottom", gap: bottomGap, mouseDist: max(0, mouseBottom)))
        }

        let edge: String
        if candidates.isEmpty {
            edge = "float"
        } else if candidates.count == 1 {
            edge = candidates[0].name
        } else {
            // 角落或沿某边滑向相邻边时，优先切入新触发且接触/过冲的边（如从顶部滑向左侧直接转为左侧竖列）
            let newlyEntered = candidates.filter { $0.name != prevEdge && ($0.gap <= 16 || $0.mouseDist <= 36) }
            let pool = newlyEntered.isEmpty ? candidates : newlyEntered
            edge = pool.min(by: { min($0.gap, $0.mouseDist) < min($1.gap, $1.mouseDist) })?.name ?? "float"
        }

        floatDockEdge = edge
        let size = targetSizeFor(mode: floatMode, edge: edge)
        let isVertical = (edge == "left" || edge == "right")

        var x: CGFloat
        var y: CGFloat
        switch edge {
        case "left":
            x = visible.minX + margin
            y = (useMouseAnchor ? mouse.y : cur.midY) - size.height / 2
        case "right":
            x = visible.maxX - size.width - margin
            y = (useMouseAnchor ? mouse.y : cur.midY) - size.height / 2
        case "top":
            x = (useMouseAnchor ? mouse.x : cur.midX) - size.width / 2
            y = visible.maxY - size.height - margin
        case "bottom":
            x = (useMouseAnchor ? mouse.x : cur.midX) - size.width / 2
            y = visible.minY + margin
        default:
            // 从竖列拖回屏幕中央时以鼠标为锚点展开回横向悬浮条
            x = ((useMouseAnchor && wasVertical != isVertical) ? mouse.x : cur.midX) - size.width / 2
            y = ((useMouseAnchor && wasVertical != isVertical) ? mouse.y : cur.midY) - size.height / 2
        }

        // 钳制在屏幕可见区域内
        x = max(visible.minX + margin, min(x, visible.maxX - size.width - margin))
        y = max(visible.minY + margin, min(y, visible.maxY - size.height - margin))

        panel.setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true, animate: animate)
        floatWebView?.evaluateJavaScript("window.__psSetDockEdge && window.__psSetDockEdge('\(edge)')", completionHandler: nil)
    }

    private func pickProjectFolder() {
        let panel = NSOpenPanel()
        panel.title = "选择本机工程文件夹"
        panel.prompt = "选择此工程目录"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        if let root = config.repoRoot {
            panel.directoryURL = URL(fileURLWithPath: (root as NSString).deletingLastPathComponent)
        }
        panel.begin { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            guard let data = try? JSONSerialization.data(withJSONObject: [url.path]),
                  let jsonArr = String(data: data, encoding: .utf8) else { return }
            self?.consoleWebView?.evaluateJavaScript(
                "window.__psOnFolderPicked && window.__psOnFolderPicked((\(jsonArr))[0])",
                completionHandler: nil
            )
        }
    }

    private func pickHtmlFile(initialDir: String?) {
        let panel = NSOpenPanel()
        panel.title = "选择要导入的工程进度 HTML 文件"
        panel.prompt = "导入并解析工程树"
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        if #available(macOS 11.0, *) {
            panel.allowedContentTypes = [.html]
        } else {
            panel.allowedFileTypes = ["html", "htm"]
        }
        if let dir = initialDir, !dir.isEmpty, FileManager.default.fileExists(atPath: dir) {
            panel.directoryURL = URL(fileURLWithPath: dir)
        } else if let root = config.repoRoot {
            panel.directoryURL = URL(fileURLWithPath: root)
        }
        panel.begin { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            guard let data = try? JSONSerialization.data(withJSONObject: [url.path]),
                  let jsonArr = String(data: data, encoding: .utf8) else { return }
            self?.consoleWebView?.evaluateJavaScript(
                "window.__psOnHtmlFilePicked && window.__psOnHtmlFilePicked((\(jsonArr))[0])",
                completionHandler: nil
            )
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let dict = message.body as? [String: Any],
              let action = dict["action"] as? String else { return }

        if action == "open_console" {
            presentConsole(focus: dict["focus"] as? String ?? "")
        } else if action == "overlay_resize" {
            resizeFloatPanelForOverlay(dict["overlay"] as? String ?? "")
        } else if action == "pick_folder" {
            pickProjectFolder()
        } else if action == "pick_html_file" {
            pickHtmlFile(initialDir: dict["initialDir"] as? String)
        } else if action == "inspiration_capture_refresh" {
            inspirationCapture?.refreshConfigNow()
        } else if action == "runtime_port_migrated" {
            if let urlStr = dict["url"] as? String, let nextUrl = URL(string: urlStr) {
                switchRuntimeBaseUrl(nextUrl, sourceWebView: message.webView)
            } else if let portNum = dict["activePort"] as? Int, (1...65535).contains(portNum),
                      let host = config.baseUrl.host, isLoopbackHostName(host),
                      let nextUrl = URL(string: "http://\(host == "::1" ? "[::1]" : host):\(portNum)") {
                switchRuntimeBaseUrl(nextUrl, sourceWebView: message.webView)
            }
        } else if action == "runtime_port_rediscover" {
            rediscoverRuntimeEndpoint()
        } else if action == "open_accessibility_settings" {
            // 触发官方辅助功能授权弹窗并将 ProjectShow 注册进系统辅助功能列表
            let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(opts)
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
                NSWorkspace.shared.open(url)
            }
        } else if action == "drag_begin", let panel = floatPanel {
            dragStartMouse = NSEvent.mouseLocation
            dragStartOrigin = panel.frame.origin
        } else if action == "drag_step", let panel = floatPanel,
                  let startMouse = dragStartMouse, let startOrigin = dragStartOrigin {
            let now = NSEvent.mouseLocation
            let nextOrigin = NSPoint(
                x: startOrigin.x + (now.x - startMouse.x),
                y: startOrigin.y + (now.y - startMouse.y)
            )
            panel.setFrameOrigin(nextOrigin)
        } else if action == "drag_end", let panel = floatPanel {
            finishFloatDrag(panel)
        } else if action == "resize", let mode = dict["mode"] as? String, let panel = floatPanel {
            floatMode = mode == "dot" ? "dot" : "bar"
            snapFloatPanelToEdge(panel, animate: true, useMouseAnchor: false)
        }
    }
}

@main
struct ProjectShowEntry {
    static func main() {
        // 优先处理无界面自检与 AX GUI 桥接子命令（与主宿主共享同一可执行体与辅助功能授权）
        if CommandLine.arguments.contains("--capture-selftest") {
            let ok = runInspirationCaptureSelfTest()
            exit(ok ? 0 : 1)
        }
        if CommandLine.arguments.contains("--ax-selftest") {
            runAxBridgeSelfTestMode()
        }
        if CommandLine.arguments.contains("--ax-check") {
            runAxCheckMode()
        }
        if CommandLine.arguments.contains("--ax-read") {
            runAxReadMode()
        }
        if CommandLine.arguments.contains("--ax-chat") {
            runAxChatMode()
        }

        let cfg = HostConfig.parse(CommandLine.arguments)
        if CommandLine.arguments.contains("--capture-probe") {
            exit(runInspirationCaptureConnectionProbe(baseUrl: cfg.baseUrl, repoRoot: cfg.repoRoot, dataDir: cfg.dataDir) ? 0 : 1)
        }
        if cfg.smokeCheck {
            print("PROJECTSHOW_MAC_HOST_OK url=\(cfg.baseUrl.absoluteString)")
            exit(0)
        }

        MainActor.assumeIsolated {
            let app = NSApplication.shared
            app.setActivationPolicy(.regular)
            let delegate = ProjectShowAppDelegate(config: cfg)
            app.delegate = delegate
            // 强延长 delegate 生命周期，防止 swiftc -O 下弱引用提前释放
            withExtendedLifetime(delegate) {
                app.run()
            }
        }
    }
}
