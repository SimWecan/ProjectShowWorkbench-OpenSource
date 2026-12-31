// hosts/mac/AxGuiBridge.swift
// macOS 原生无切窗双向 GUI 桥接引擎（基于官方 ApplicationServices AXUIElement API）
// 能力：
// 1. 无需切换前台应用（不调用 activate），直接向后台独立桌面 GUI 客户端写入对话并触发发送；
// 2. 自动轮询目标窗口 AXWebArea 新增文本块，等待流式输出稳定后将真实回复回传至 ProjectShow 控制台；
// 3. 支持 --ax-check / --ax-chat / --ax-read 三个 CLI 子模式，与 ProjectShowHost 共享同一可执行体与辅助功能授权。

import AppKit
import ApplicationServices
import Foundation

private func axAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var val: AnyObject?
    return AXUIElementCopyAttributeValue(el, name as CFString, &val) == .success ? val : nil
}

private func axString(_ el: AXUIElement, _ name: String) -> String {
    (axAttr(el, name) as? String) ?? ""
}

private func axBool(_ el: AXUIElement, _ name: String) -> Bool? {
    if let n = axAttr(el, name) as? NSNumber { return n.boolValue }
    return nil
}

private func axSettable(_ el: AXUIElement, _ name: String) -> Bool {
    var b: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(el, name as CFString, &b) == .success && b.boolValue
}

private func axActions(_ el: AXUIElement) -> [String] {
    var arr: CFArray?
    guard AXUIElementCopyActionNames(el, &arr) == .success, let list = arr as? [String] else { return [] }
    return list
}

private func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    (axAttr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

private func enableAppAccessibility(_ axApp: AXUIElement) {
    AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
}

private func findRunningApp(bundleId: String, appPath: String) -> NSRunningApplication? {
    if !bundleId.isEmpty,
       let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first {
        return app
    }
    if !appPath.isEmpty {
        let targetUrl = URL(fileURLWithPath: appPath).standardizedFileURL
        for app in NSWorkspace.shared.runningApplications {
            if let u = app.bundleURL?.standardizedFileURL, u == targetUrl {
                return app
            }
        }
    }
    return nil
}

private func ensureAppRunningInBackground(bundleId: String, appPath: String) -> (app: NSRunningApplication?, coldStarted: Bool) {
    if let existing = findRunningApp(bundleId: bundleId, appPath: appPath) {
        return (existing, false)
    }
    guard !appPath.isEmpty, FileManager.default.fileExists(atPath: appPath) else {
        return (nil, false)
    }
    // 后台静默拉起，不切换前台焦点
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = false
    cfg.hides = false
    let sem = DispatchSemaphore(value: 0)
    var launchedApp: NSRunningApplication?
    NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: appPath), configuration: cfg) { app, _ in
        launchedApp = app
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 4.0)
    if let app = launchedApp {
        return (app, true)
    }
    for _ in 0..<20 {
        if let app = findRunningApp(bundleId: bundleId, appPath: appPath) {
            return (app, true)
        }
        Thread.sleep(forTimeInterval: 0.15)
    }
    return (nil, true)
}

private func findFirstWebArea(in el: AXUIElement, depth: Int = 0, nodes: inout Int) -> AXUIElement? {
    if depth > 14 || nodes > 600 { return nil }
    nodes += 1
    if axString(el, kAXRoleAttribute) == "AXWebArea" {
        return el
    }
    for k in axChildren(el) {
        if let found = findFirstWebArea(in: k, depth: depth + 1, nodes: &nodes) {
            return found
        }
    }
    return nil
}

private func pickPrimaryChatRoot(_ axApp: AXUIElement) -> (window: AXUIElement, root: AXUIElement)? {
    let wins = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    for w in wins {
        let wt = axString(w, kAXTitleAttribute)
        let sub = axString(w, kAXSubroleAttribute)
        if sub == "AXDialog" || wt == "打开" || wt == "Open" || wt == "保存" || wt == "Save" {
            continue
        }
        var nodes = 0
        if let web = findFirstWebArea(in: w, depth: 0, nodes: &nodes) {
            return (w, web)
        }
    }
    if let first = wins.first {
        return (first, first)
    }
    return nil
}

private struct ScoredElement {
    let element: AXUIElement
    let score: Int
    let order: Int
    let desc: String
}

private func findChatInput(in root: AXUIElement) -> ScoredElement? {
    var best: ScoredElement?
    var nodes = 0
    var order = 0

    func dfs(_ el: AXUIElement, depth: Int) {
        if depth > 28 || nodes > 4500 { return }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        let sub = axString(el, kAXSubroleAttribute)
        let title = axString(el, kAXTitleAttribute)
        let desc = axString(el, kAXDescriptionAttribute)
        let ph = axString(el, "AXPlaceholderValue")
        let label = "\(title) \(desc) \(ph)".lowercased()

        let isSearch = sub == "AXSearchField" || label.contains("搜索") || label.contains("search") || label.contains("查找")
        if !isSearch && axSettable(el, kAXValueAttribute) {
            var score = 0
            if role == "AXTextArea" {
                score = 100
            } else if role == "AXComboBox" && (label.contains("message") || label.contains("input") || label.contains("输入") || label.contains("ask") || label.contains("问")) {
                score = 95
            } else if role == "AXTextField" {
                score = 55
            }
            if score > 0 {
                if label.contains("问") || label.contains("输入") || label.contains("描述") || label.contains("构建") ||
                   label.contains("message") || label.contains("ask") || label.contains("chat") || label.contains("任务") || label.contains("消息") {
                    score += 30
                }
                order += 1
                let cand = ScoredElement(element: el, score: score, order: order, desc: !desc.isEmpty ? desc : (!title.isEmpty ? title : ph))
                if let cur = best {
                    if cand.score > cur.score || (cand.score == cur.score && cand.order > cur.order) {
                        best = cand
                    }
                } else {
                    best = cand
                }
            }
        }
        for k in axChildren(el) {
            dfs(k, depth: depth + 1)
        }
    }

    dfs(root, depth: 0)
    return best
}

private func findSendButton(in root: AXUIElement) -> ScoredElement? {
    var best: ScoredElement?
    var nodes = 0
    var order = 0

    func dfs(_ el: AXUIElement, depth: Int) {
        if depth > 28 || nodes > 4500 { return }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        if role == "AXButton" {
            let enabled = axBool(el, kAXEnabledAttribute) ?? true
            if enabled {
                let title = axString(el, kAXTitleAttribute)
                let desc = axString(el, kAXDescriptionAttribute)
                let help = axString(el, kAXHelpAttribute)
                let classes = (axAttr(el, "AXDOMClassList") as? [String])?.joined(separator: " ") ?? ""
                let combined = "\(title) \(desc) \(help) \(classes)".lowercased()
                let forbidden = combined.contains("stop") || combined.contains("停止") || combined.contains("cancel") ||
                                combined.contains("取消") || combined.contains("voice") || combined.contains("语音") ||
                                combined.contains("copy") || combined.contains("复制")
                if !forbidden {
                    var score = 0
                    if desc == "发送消息" || desc == "发送" || title == "发送" || title == "发送消息" ||
                       desc.lowercased() == "send" || desc.lowercased() == "send message" || title.lowercased() == "send" {
                        score = 120
                    } else if combined.contains("发送") || combined.contains("send") || combined.contains("submit") {
                        score = 80
                    }
                    if score > 0 && axActions(el).contains(kAXPressAction) {
                        order += 1
                        let cand = ScoredElement(element: el, score: score, order: order, desc: !desc.isEmpty ? desc : title)
                        if let cur = best {
                            if cand.score > cur.score || (cand.score == cur.score && cand.order > cur.order) {
                                best = cand
                            }
                        } else {
                            best = cand
                        }
                    }
                }
            }
        }
        for k in axChildren(el) {
            dfs(k, depth: depth + 1)
        }
    }

    dfs(root, depth: 0)
    return best
}

private func isStreamingActive(in root: AXUIElement) -> Bool {
    var active = false
    var nodes = 0

    func dfs(_ el: AXUIElement, depth: Int) {
        if active || depth > 26 || nodes > 3500 { return }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        if role == "AXButton" {
            let label = "\(axString(el, kAXTitleAttribute)) \(axString(el, kAXDescriptionAttribute))".lowercased()
            if label.contains("stop generation") || label.contains("stop execution") || label.contains("停止生成") ||
               label.contains("停止回答") || label.contains("停止输出") || label == "stop" || label == "停止" ||
               label.contains("cancel (⌃c)") {
                let enabled = axBool(el, kAXEnabledAttribute) ?? true
                if enabled {
                    active = true
                    return
                }
            }
        } else if role == "AXStaticText" {
            let v = axString(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
            let low = v.lowercased()
            if v == "Agent working" || v.hasPrefix("思考中") || v.hasPrefix("正在思考") || v.hasPrefix("深度思考中") ||
               v.hasPrefix("正在生成") || v.hasPrefix("正在搜索") || v.hasPrefix("联网搜索") ||
               v.hasPrefix("正在分析") || v.hasPrefix("正在执行") || v.hasPrefix("正在调用") ||
               low == "thinking..." || low == "thinking…" || low == "generating..." || low == "searching..." ||
               low == "working..." || low == "analyzing..." {
                active = true
                return
            }
        }
        for k in axChildren(el) {
            dfs(k, depth: depth + 1)
        }
    }

    dfs(root, depth: 0)
    return active
}

private func isTransientOrIncompleteCandidate(_ text: String) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return true }
    let lines = trimmed.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    if lines.isEmpty { return true }
    let transientExact: Set<String> = [
        "已完成", "已思考", "思考完成", "已停止", "思考中", "思考中...", "思考中…",
        "正在思考", "正在思考...", "正在思考…", "深度思考中", "深度思考中...", "深度思考中…",
        "正在生成", "正在生成...", "正在生成…", "正在搜索", "正在搜索...", "正在搜索…",
        "正在分析", "正在分析...", "正在执行", "加载中", "加载中...", "处理中", "请稍候",
        "Agent working", "Thinking...", "Thinking…", "Generating...", "Searching...", "Working...",
    ]
    if lines.allSatisfy({ transientExact.contains($0) }) { return true }
    // 未闭合 Markdown 代码围栏说明仍在输出代码
    let fenceCount = lines.filter { $0.hasPrefix("```") }.count
    if fenceCount % 2 == 1 { return true }
    return false
}

private func extractWebTexts(in root: AXUIElement, skipInputDesc: String = "") -> [String] {
    var texts: [String] = []
    var nodes = 0

    let noiseExact: Set<String> = [
        "Copy", "Copy code", "复制", "复制代码", "重新生成", "分享", "赞", "踩",
        "Undo to this point", "Agent said", "You said", "Agent working", "Review",
        "Conversation Log", "New Conversation", "新建会话", "工作区", "Overview",
        "Files", "Terminal", "Settings", "Ask anything, @ to mention, / for actions",
        "尽管问，或做个任务...", "描述你想要构建的内容, / 调用指令, @ 文件或对话",
        "刚刚", "发送", "发送消息", "Chat", "Kimi", "DeepSeek Harness",
    ]

    func dfs(_ el: AXUIElement, depth: Int) {
        if depth > 30 || nodes > 6000 { return }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        // 跳过输入框内部文本，防止把自己正在输入的内容当成回复
        if role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox" {
            return
        }
        if role == "AXStaticText" {
            let v = axString(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
            if !v.isEmpty && !noiseExact.contains(v) && (skipInputDesc.isEmpty || v != skipInputDesc) {
                // 跳过纯相对时间短标签如 "1m ago" / "15:48"
                let isShortTime = v.count <= 10 && (v.hasSuffix("m ago") || v.hasSuffix("h ago") || v.hasSuffix("s ago"))
                if !isShortTime {
                    texts.append(v)
                }
            }
            return
        }
        for k in axChildren(el) {
            dfs(k, depth: depth + 1)
        }
    }

    dfs(root, depth: 0)
    return texts
}

private func computeNewReply(before: [String], now: [String], sentPrompt: String) -> String {
    let promptTrim = sentPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let promptShort = String(promptTrim.prefix(40))

    // 策略 1：优先定位最后一次出现的用户刚发送的 prompt，在其之后提取新增回复
    var startIdx = -1
    if !promptShort.isEmpty {
        for i in stride(from: now.count - 1, through: 0, by: -1) {
            if now[i] == promptTrim || (promptShort.count >= 4 && now[i].contains(promptShort)) {
                startIdx = i + 1
                break
            }
        }
    }

    var delta: [String] = []
    if startIdx >= 0 && startIdx <= now.count {
        // 仅保留确实比 before 多出的或位于 prompt 之后的非重复尾部文本
        let afterPrompt = Array(now[startIdx...])
        // 若 before 中也出现过相同 prompt，取两者的公共前缀之后
        var beforeAfter: [String] = []
        if !promptShort.isEmpty {
            for i in stride(from: before.count - 1, through: 0, by: -1) {
                if before[i] == promptTrim || (promptShort.count >= 4 && before[i].contains(promptShort)) {
                    beforeAfter = Array(before[(i + 1)...])
                    break
                }
            }
        }
        if !beforeAfter.isEmpty {
            var p = 0
            while p < beforeAfter.count && p < afterPrompt.count && beforeAfter[p] == afterPrompt[p] {
                p += 1
            }
            delta = Array(afterPrompt[p...])
        } else {
            delta = afterPrompt
        }
    } else {
        // 策略 2：按公共前缀与计数差提取新增文本块
        var p = 0
        while p < before.count && p < now.count && before[p] == now[p] {
            p += 1
        }
        var beforeCounts: [String: Int] = [:]
        for s in before[p...] { beforeCounts[s, default: 0] += 1 }
        for s in now[p...] {
            if let cnt = beforeCounts[s], cnt > 0 {
                beforeCounts[s] = cnt - 1
            } else {
                delta.append(s)
            }
        }
    }

    // 过滤掉刚发送的 prompt 本身以及极短的瞬态标签
    let filtered = delta.filter { seg in
        let t = seg.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty || t == promptTrim { return false }
        if t.hasPrefix("Worked for ") || t.hasPrefix("Thought for ") || t.hasPrefix("已思考") { return false }
        return true
    }

    return filtered.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
}

private func releaseCommandModifierSafely() {
    let hidSrc = CGEventSource(stateID: .hidSystemState)
    if let cmdUp = CGEvent(keyboardEventSource: hidSrc, virtualKey: 55, keyDown: false) {
        cmdUp.flags = []
        cmdUp.post(tap: .cghidEventTap)
    }
}

private func sendHidKey(virtualKey: CGKeyCode, flags: CGEventFlags = []) {
    // 使用 privateState + 完整成对按下/松开修饰键，严禁遗留 ⌘ 修饰位导致点击 Dock 误触发访达定位！
    let src = CGEventSource(stateID: .privateState)
    let needsCmd = flags.contains(.maskCommand)
    if needsCmd, let cmdDown = CGEvent(keyboardEventSource: src, virtualKey: 55, keyDown: true) {
        cmdDown.flags = .maskCommand
        cmdDown.post(tap: .cghidEventTap)
        usleep(18_000)
    }
    if let down = CGEvent(keyboardEventSource: src, virtualKey: virtualKey, keyDown: true),
       let up = CGEvent(keyboardEventSource: src, virtualKey: virtualKey, keyDown: false) {
        down.flags = flags
        up.flags = needsCmd ? .maskCommand : []
        down.post(tap: .cghidEventTap)
        usleep(35_000)
        up.post(tap: .cghidEventTap)
    }
    if needsCmd {
        usleep(18_000)
        if let cmdUp = CGEvent(keyboardEventSource: src, virtualKey: 55, keyDown: false) {
            cmdUp.flags = []
            cmdUp.post(tap: .cghidEventTap)
        }
        releaseCommandModifierSafely()
    }
}

private func triggerMenuBarPaste(for axApp: AXUIElement) -> Bool {
    guard let menuBar = axAttr(axApp, kAXMenuBarAttribute) else { return false }
    let mb = menuBar as! AXUIElement
    var nodes = 0
    func findPaste(_ el: AXUIElement, depth: Int) -> AXUIElement? {
        if depth > 6 || nodes > 300 { return nil }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        let title = axString(el, kAXTitleAttribute).lowercased()
        if role == "AXMenuItem" && (title == "paste" || title == "粘贴") {
            return el
        }
        for k in axChildren(el) {
            if let hit = findPaste(k, depth: depth + 1) { return hit }
        }
        return nil
    }
    guard let item = findPaste(mb, depth: 0) else { return false }
    return AXUIElementPerformAction(item, kAXPressAction as CFString) == .success
}

private func collectInnerText(_ el: AXUIElement, depth: Int = 0) -> String {
    if depth > 8 { return "" }
    let v = axString(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
    if !v.isEmpty { return v }
    var parts: [String] = []
    for k in axChildren(el) {
        let sub = collectInnerText(k, depth: depth + 1)
        if !sub.isEmpty { parts.append(sub) }
    }
    return parts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
}

private func axElementCenter(_ el: AXUIElement) -> CGPoint? {
    var posVal: AnyObject?
    var sizeVal: AnyObject?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posVal) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeVal) == .success,
          let pv = posVal, let sv = sizeVal else { return nil }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pv as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sv as! AXValue, .cgSize, &sz),
          sz.width > 4, sz.height > 4 else { return nil }
    return CGPoint(x: pt.x + sz.width * 0.5, y: pt.y + sz.height * 0.5)
}

private func clickPointSilently(_ pt: CGPoint) {
    let src = CGEventSource(stateID: .hidSystemState)
    let savedLoc = CGEvent(source: nil)?.location
    if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
       let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
        down.post(tap: .cghidEventTap)
        usleep(35_000)
        up.post(tap: .cghidEventTap)
    }
    if let prev = savedLoc {
        CGWarpMouseCursorPosition(prev)
    }
}

private func waitForAppFrontmost(_ app: NSRunningApplication, timeout: TimeInterval = 1.5) {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier {
            return
        }
        Thread.sleep(forTimeInterval: 0.03)
    }
}

private func writeJsonOut(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    }
}

private func readStdinJson() -> [String: Any] {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return [:]
    }
    return obj
}

func runAxCheckMode() -> Never {
    let trusted = AXIsProcessTrusted()
    writeJsonOut([
        "ok": true,
        "trusted": trusted,
        "pid": ProcessInfo.processInfo.processIdentifier,
    ])
    exit(0)
}

func runAxReadMode() -> Never {
    let started = Date()
    let req = readStdinJson()
    let bundleId = (req["bundleId"] as? String) ?? ""
    let appPath = (req["appPath"] as? String) ?? ""
    let maxBlocks = (req["maxBlocks"] as? Int) ?? 20

    guard AXIsProcessTrusted() else {
        writeJsonOut([
            "ok": false,
            "needsAccessibility": true,
            "error": "ProjectShow 尚未获得 macOS 辅助功能权限（如刚刚重编译，请在「系统设置 → 隐私与安全性 → 辅助功能」中将 ProjectShow 开关关闭再重新打开）",
        ])
        exit(0)
    }

    guard let app = findRunningApp(bundleId: bundleId, appPath: appPath) else {
        writeJsonOut(["ok": false, "error": "目标桌面 GUI 客户端当前未运行"])
        exit(0)
    }

    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    enableAppAccessibility(axApp)
    Thread.sleep(forTimeInterval: 0.25)

    guard let (_, root) = pickPrimaryChatRoot(axApp) else {
        writeJsonOut(["ok": false, "error": "未找到目标应用的对话窗口"])
        exit(0)
    }

    let texts = extractWebTexts(in: root)
    let streaming = isStreamingActive(in: root)
    let tail = Array(texts.suffix(maxBlocks)).joined(separator: "\n")
    let ms = Int(Date().timeIntervalSince(started) * 1000)
    writeJsonOut([
        "ok": true,
        "text": tail,
        "streamingActive": streaming,
        "blockCount": texts.count,
        "latencyMs": ms,
    ])
    exit(0)
}

func runAxChatMode() -> Never {
    let started = Date()
    let req = readStdinJson()
    let bundleId = (req["bundleId"] as? String) ?? ""
    let appPath = (req["appPath"] as? String) ?? ""
    let prompt = ((req["prompt"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let autoSend = (req["autoSend"] as? Bool) ?? true
    let waitForReply = (req["waitForReply"] as? Bool) ?? true
    let replyTimeoutMs = (req["replyTimeoutMs"] as? Int) ?? 45_000

    guard !prompt.isEmpty else {
        writeJsonOut(["ok": false, "error": "推送内容不能为空"])
        exit(0)
    }

    guard AXIsProcessTrusted() else {
        writeJsonOut([
            "ok": false,
            "needsAccessibility": true,
            "error": "ProjectShow 尚未生效 macOS 辅助功能权限（若已勾选但刚刚重编译，请在「系统设置 → 隐私与安全性 → 辅助功能」中将 ProjectShow 开关关闭再重新打开）",
        ])
        exit(0)
    }

    let (maybeApp, coldStarted) = ensureAppRunningInBackground(bundleId: bundleId, appPath: appPath)
    guard let app = maybeApp else {
        writeJsonOut(["ok": false, "error": "无法在后台连接或拉起目标桌面客户端"])
        exit(0)
    }

    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    enableAppAccessibility(axApp)
    Thread.sleep(forTimeInterval: coldStarted ? 1.5 : 0.28)

    var chatRoot: AXUIElement?
    for _ in 0..<(coldStarted ? 20 : 6) {
        if let (_, root) = pickPrimaryChatRoot(axApp) {
            chatRoot = root
            break
        }
        Thread.sleep(forTimeInterval: 0.2)
    }

    guard let root = chatRoot else {
        writeJsonOut(["ok": false, "error": "已连接目标客户端进程，但未找到可见对话窗口（请确认该桌面端未最小化关闭主窗口）"])
        exit(0)
    }

    guard let inputHit = findChatInput(in: root) else {
        writeJsonOut(["ok": false, "error": "已在后台连接目标窗口，但未识别到对话输入框（请确认目标客户端停留在对话页）"])
        exit(0)
    }

    // 1. 记录发送前的对话快照与当前前台应用（以便瞬时投递后秒切回 ProjectShow）
    let beforeTexts = extractWebTexts(in: root, skipInputDesc: inputHit.desc)
    let prevFrontApp = NSWorkspace.shared.frontmostApplication
    let pb = NSPasteboard.general
    let prevClipboard = pb.string(forType: .string)

    // 2. 先尝试纯后台 AX 写入；若 Electron/Chromium 受控输入拦截后台写入，则执行 ~300ms 瞬时焦点注入并立刻切回原应用
    var injected = false
    var usedMicroFocus = false

    _ = AXUIElementSetAttributeValue(inputHit.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(inputHit.element, kAXValueAttribute as CFString, prompt as CFString)
    Thread.sleep(forTimeInterval: 0.14)
    if !collectInnerText(inputHit.element).isEmpty || findSendButton(in: root) != nil {
        injected = true
    }

    var sendMethod = "none"
    if !injected {
        usedMicroFocus = true
        pb.clearContents()
        pb.setString(prompt, forType: .string)

        // 瞬时激活目标窗口完成真实 ⌘V 粘贴（随后立刻切回 ProjectShow）
        app.activate()
        _ = AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        waitForAppFrontmost(app, timeout: 1.2)
        Thread.sleep(forTimeInterval: 0.12)

        _ = AXUIElementSetAttributeValue(inputHit.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementPerformAction(inputHit.element, kAXPressAction as CFString)
        if let center = axElementCenter(inputHit.element) {
            clickPointSilently(center)
        }
        Thread.sleep(forTimeInterval: 0.08)

        // 优先走应用原生菜单 Edit → Paste（完全不触碰系统硬件修饰键），未生效再安全投递成对 ⌘V
        var pastedOk = triggerMenuBarPaste(for: axApp)
        if pastedOk {
            Thread.sleep(forTimeInterval: 0.16)
            pastedOk = !collectInnerText(inputHit.element).isEmpty || findSendButton(in: root) != nil
        }
        if !pastedOk {
            sendHidKey(virtualKey: 9, flags: .maskCommand)
            Thread.sleep(forTimeInterval: 0.22)
        }
        releaseCommandModifierSafely()

        let innerNow = collectInnerText(inputHit.element)
        let sendReady = findSendButton(in: root) != nil
        injected = !innerNow.isEmpty || sendReady

        if injected && autoSend {
            if let sendBtn = findSendButton(in: root),
               AXUIElementPerformAction(sendBtn.element, kAXPressAction as CFString) == .success {
                sendMethod = "micro_focus_ax_press:\(sendBtn.desc)"
            } else {
                sendHidKey(virtualKey: 36)
                sendMethod = "micro_focus_return"
            }
            Thread.sleep(forTimeInterval: 0.12)
        }

        // 立刻切回 ProjectShow 并恢复用户原剪贴板！
        if let prev = prevFrontApp, prev.processIdentifier != app.processIdentifier {
            prev.activate()
            let prevAx = AXUIElementCreateApplication(prev.processIdentifier)
            _ = AXUIElementSetAttributeValue(prevAx, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }
        pb.clearContents()
        if let orig = prevClipboard {
            pb.setString(orig, forType: .string)
        }
    } else if autoSend {
        if let sendBtn = findSendButton(in: root),
           AXUIElementPerformAction(sendBtn.element, kAXPressAction as CFString) == .success {
            sendMethod = "bg_ax_press:\(sendBtn.desc)"
        }
    }

    // 严格核验：若确认文本根本未写入目标输入框，绝不谎称“已发送”！
    guard injected else {
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        writeJsonOut([
            "ok": false,
            "error": "未能将文本写入目标桌面端输入框（已核验输入框仍为空且发送按钮未激活，请确认目标窗口处于正常可输入对话页）",
            "latencyMs": ms,
        ])
        exit(0)
    }

    if !autoSend {
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        writeJsonOut([
            "ok": true,
            "silent": !usedMicroFocus,
            "microFocusRestored": usedMicroFocus,
            "delivery": "ax_pasted_only",
            "inputDesc": inputHit.desc,
            "latencyMs": ms,
        ])
        exit(0)
    }

    if !waitForReply {
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        writeJsonOut([
            "ok": true,
            "silent": !usedMicroFocus,
            "microFocusRestored": usedMicroFocus,
            "delivery": "ax_sent",
            "sendMethod": sendMethod,
            "latencyMs": ms,
        ])
        exit(0)
    }

    // 4. 在后台持续观察目标窗口新增的 AI 回复（全程不切窗），过滤中间态噪声并待流式结束稳定 2.2s 后回传
    let deadline = Date().addingTimeInterval(Double(max(5000, replyTimeoutMs)) / 1000.0)
    var lastCandidate = ""
    var lastChangedAt = Date()
    var everSawReply = false
    var lastStreaming = false

    Thread.sleep(forTimeInterval: 0.9)
    while Date() < deadline {
        let nowTexts = extractWebTexts(in: root, skipInputDesc: inputHit.desc)
        let candidate = computeNewReply(before: beforeTexts, now: nowTexts, sentPrompt: prompt)
        let streaming = isStreamingActive(in: root)
        lastStreaming = streaming

        if !candidate.isEmpty && !isTransientOrIncompleteCandidate(candidate) {
            everSawReply = true
            if candidate != lastCandidate {
                lastCandidate = candidate
                lastChangedAt = Date()
            } else {
                let stableMs = Int(Date().timeIntervalSince(lastChangedAt) * 1000)
                if !streaming && stableMs >= 2200 {
                    let ms = Int(Date().timeIntervalSince(started) * 1000)
                    writeJsonOut([
                        "ok": true,
                        "silent": true,
                        "microFocusRestored": usedMicroFocus,
                        "delivery": "ax_replied",
                        "sendMethod": sendMethod,
                        "reply": lastCandidate,
                        "streamingActive": false,
                        "stableMs": stableMs,
                        "latencyMs": ms,
                    ])
                    exit(0)
                }
            }
        }
        Thread.sleep(forTimeInterval: 0.7)
    }

    let ms = Int(Date().timeIntervalSince(started) * 1000)
    let finalStableMs = Int(Date().timeIntervalSince(lastChangedAt) * 1000)
    if everSawReply && !lastCandidate.isEmpty && !isTransientOrIncompleteCandidate(lastCandidate) {
        writeJsonOut([
            "ok": true,
            "silent": true,
            "microFocusRestored": usedMicroFocus,
            "delivery": "ax_replied_partial",
            "sendMethod": sendMethod,
            "reply": lastCandidate,
            "streamingActive": lastStreaming,
            "stableMs": finalStableMs,
            "latencyMs": ms,
        ])
    } else {
        writeJsonOut([
            "ok": true,
            "silent": true,
            "microFocusRestored": usedMicroFocus,
            "delivery": "ax_sent_pending_reply",
            "sendMethod": sendMethod,
            "reply": "",
            "streamingActive": lastStreaming,
            "stableMs": 0,
            "latencyMs": ms,
        ])
    }
    exit(0)
}
