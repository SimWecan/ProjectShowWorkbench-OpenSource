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

private func isDialogWindow(_ w: AXUIElement) -> Bool {
    let wt = axString(w, kAXTitleAttribute)
    let sub = axString(w, kAXSubroleAttribute)
    return sub == "AXDialog" || wt == "打开" || wt == "Open" || wt == "保存" || wt == "Save"
}

private func findWebAreaBroad(in el: AXUIElement, depth: Int = 0, nodes: inout Int) -> AXUIElement? {
    if depth > 24 || nodes > 1800 { return nil }
    nodes += 1
    if axString(el, kAXRoleAttribute) == "AXWebArea" { return el }
    var children = axChildren(el)
    if let nav = axAttr(el, "AXChildrenInNavigationOrder") as? [AXUIElement], nav.count > children.count {
        children = nav
    }
    for k in children {
        if let found = findWebAreaBroad(in: k, depth: depth + 1, nodes: &nodes) {
            return found
        }
    }
    return nil
}

/// 仅返回真正的 AXWebArea 根节点；绝不把裸 AXWindow 壳当作聊天根返回（避免提前终止重试）。
private func pickWebAreaChatRoot(_ axApp: AXUIElement) -> (window: AXUIElement, root: AXUIElement)? {
    let wins = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    for w in wins {
        if isDialogWindow(w) { continue }
        var nodes = 0
        if let web = findWebAreaBroad(in: w, depth: 0, nodes: &nodes) {
            return (w, web)
        }
    }
    return nil
}

private func pickPrimaryChatRoot(_ axApp: AXUIElement) -> (window: AXUIElement, root: AXUIElement)? {
    if let ready = pickWebAreaChatRoot(axApp) {
        return ready
    }
    let wins = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    if let first = wins.first(where: { !isDialogWindow($0) }) ?? wins.first {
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

func isStopButtonLabel(title: String, desc: String) -> Bool {
    let t = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let d = desc.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if t.isEmpty && d.isEmpty { return false }
    let exact: Set<String> = ["stop", "停止", "停止生成", "停止回答", "停止输出", "stop generation", "stop execution"]
    if exact.contains(t) || exact.contains(d) { return true }
    let combined = trimmedLowerJoin(t, d)
    return combined.contains("stop generation") || combined.contains("stop execution") ||
           combined.contains("停止生成") || combined.contains("停止回答") || combined.contains("停止输出") ||
           combined.contains("cancel (⌃c)")
}

private func trimmedLowerJoin(_ a: String, _ b: String) -> String {
    "\(a) \(b)".trimmingCharacters(in: .whitespacesAndNewlines)
}

private func isStreamingActive(in root: AXUIElement) -> Bool {
    var active = false
    var nodes = 0

    func dfs(_ el: AXUIElement, depth: Int) {
        if active || depth > 26 || nodes > 3500 { return }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        if role == "AXButton" {
            let classes = (axAttr(el, "AXDOMClassList") as? [String]) ?? []
            let isSendStopClass = classes.contains("send-btn") && classes.contains("stop")
            if isSendStopClass || isStopButtonLabel(title: axString(el, kAXTitleAttribute), desc: axString(el, kAXDescriptionAttribute)) {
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


// MARK: - 输入框占位符与发送确认纯判定（供自检与回归测试直接调用）

private func normalizeAxProbeText(_ s: String) -> String {
    String(s.components(separatedBy: .whitespacesAndNewlines).joined()).replacingOccurrences(of: "\u{200B}", with: "")
}

private func promptProbePrefix(_ prompt: String) -> String {
    let norm = normalizeAxProbeText(prompt)
    return String(norm.prefix(24))
}

/// 判断 AX 输入框快照是否为空（排除占位符冒充已输入文本的陷阱）。
func composerSnapshotIsEmpty(value: String, placeholderAttr: String, desc: String, classes: String) -> Bool {
    let clsTokens = Set(classes.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init))
    if clsTokens.contains("is-empty") { return true }
    let v = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if v.isEmpty { return true }
    let ph = placeholderAttr.trimmingCharacters(in: .whitespacesAndNewlines)
    if !ph.isEmpty && v == ph { return true }
    let d = desc.trimmingCharacters(in: .whitespacesAndNewlines)
    if d.count >= 6 && v == d { return true }
    return false
}

/// 判断输入框是否真正包含本次 prompt（而不是只有占位符或 `is-empty` 下的伪写入）。
func composerContainsPrompt(value: String, placeholderAttr: String, desc: String, classes: String, prompt: String) -> Bool {
    if composerSnapshotIsEmpty(value: value, placeholderAttr: placeholderAttr, desc: desc, classes: classes) {
        return false
    }
    let probe = promptProbePrefix(prompt)
    if probe.isEmpty { return false }
    return normalizeAxProbeText(value).contains(probe)
}

/// 发送门禁：只有确认消息已离开输入框（已真实发出）后才允许返回 ax_sent / 进入回复轮询。
func axSendGateResult(autoSend: Bool, promptSentConfirmed: Bool, waitForReply: Bool) -> (ok: Bool, delivery: String, error: String?)? {
    if !autoSend {
        return (true, "ax_pasted_only", nil)
    }
    if !promptSentConfirmed {
        return (false, "ax_send_failed", "文本已写入输入框，但多次尝试后仍未确认发出（消息未进入对话流）。请检查目标客户端页面状态或手动发送")
    }
    if !waitForReply {
        return (true, "ax_sent", nil)
    }
    return nil
}

private func countPromptOccurrences(inTexts texts: [String], prompt: String) -> Int {
    let probe = promptProbePrefix(prompt)
    guard !probe.isEmpty else { return 0 }
    var total = 0
    for t in texts {
        var rest = normalizeAxProbeText(t)
        while let r = rest.range(of: probe) {
            total += 1
            rest = String(rest[r.upperBound...])
        }
    }
    return total
}

private func liveInputSnapshot(_ el: AXUIElement) -> (value: String, ph: String, desc: String, classes: String) {
    let cls = (axAttr(el, "AXDOMClassList") as? [String])?.joined(separator: " ") ?? ""
    return (axString(el, kAXValueAttribute), axString(el, "AXPlaceholderValue"), axString(el, kAXDescriptionAttribute), cls)
}

private func liveInputHasPrompt(_ el: AXUIElement, prompt: String) -> Bool {
    let s = liveInputSnapshot(el)
    return composerContainsPrompt(value: s.value, placeholderAttr: s.ph, desc: s.desc, classes: s.classes, prompt: prompt)
}

private func freshChatInputElement(in root: AXUIElement, fallback: AXUIElement) -> AXUIElement {
    return findChatInput(in: root)?.element ?? fallback
}

/// 核验“刚才能确认在输入框里的 prompt 现在已经离开输入框，并出现在对话流或触发生成中”。
private func promptConfirmedSent(root: AXUIElement, fallbackInput: AXUIElement, prompt: String, beforeCount: Int) -> Bool {
    let curInput = freshChatInputElement(in: root, fallback: fallbackInput)
    if liveInputHasPrompt(curInput, prompt: prompt) { return false }
    let texts = extractWebTexts(in: root)
    if countPromptOccurrences(inTexts: texts, prompt: prompt) > beforeCount { return true }
    return isStreamingActive(in: root)
}

private func pollPromptConfirmedSent(root: AXUIElement, fallbackInput: AXUIElement, prompt: String, beforeCount: Int, timeoutSec: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeoutSec)
    repeat {
        if promptConfirmedSent(root: root, fallbackInput: fallbackInput, prompt: prompt, beforeCount: beforeCount) {
            return true
        }
        Thread.sleep(forTimeInterval: 0.2)
    } while Date() < deadline
    return false
}

private func clickCenterOfElement(_ el: AXUIElement) {
    guard let center = axElementCenter(el) else { return }
    clickPointSilently(center)
}

private func activateWindowAndFocusInput(app: NSRunningApplication, axApp: AXUIElement, window: AXUIElement?, input: AXUIElement) {
    app.activate()
    AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    if let w = window {
        AXUIElementPerformAction(w, "AXRaise" as CFString)
        AXUIElementSetAttributeValue(w, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    }
    waitForAppFrontmost(app, timeout: 1.5)
    AXUIElementSetAttributeValue(input, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    clickCenterOfElement(input)
    Thread.sleep(forTimeInterval: 0.12)
}

func runAxBridgeSelfTest() -> Bool {
    var allOk = true
    func check(_ cond: Bool, _ name: String) {
        if !cond { allOk = false }
        print("[ax-selftest] \(cond ? "PASS" : "FAIL") \(name)")
    }
    check(isStopButtonLabel(title: "", desc: "停止"), "空 title + 停止 识别为生成中")
    check(isStopButtonLabel(title: "", desc: "stop"), "空 title + stop 识别为生成中")
    check(!isStopButtonLabel(title: "", desc: "发送"), "发送 不误判为停止")
    let ph = "输入 “/” 快速使用技能，“@” 添加上下文"
    check(composerSnapshotIsEmpty(value: ph, placeholderAttr: "", desc: ph, classes: "composer-editor is-empty"), "is-empty 下 value 为占位符视为空")
    check(composerSnapshotIsEmpty(value: ph, placeholderAttr: ph, desc: "", classes: "composer-editor"), "value 等于 placeholderAttr 视为空")
    let samplePrompt = "【ProjectShow 派工】任务「示例」（t1）\n目标：测试"
    check(composerSnapshotIsEmpty(value: samplePrompt, placeholderAttr: "", desc: ph, classes: "composer-editor") == false, "真实文本不视为空")
    check(!composerContainsPrompt(value: ph + "\n" + samplePrompt, placeholderAttr: "", desc: ph, classes: "composer-editor is-empty", prompt: samplePrompt), "is-empty 假写入不算已注入")
    check(composerContainsPrompt(value: samplePrompt, placeholderAttr: "", desc: ph, classes: "composer-editor", prompt: samplePrompt), "真实粘贴后含 prompt 算已注入")
    let unconfirmed = axSendGateResult(autoSend: true, promptSentConfirmed: false, waitForReply: false)
    check(unconfirmed?.ok == false && unconfirmed?.delivery == "ax_send_failed", "未确认发出不返回 ax_sent")
    let sentNoWait = axSendGateResult(autoSend: true, promptSentConfirmed: true, waitForReply: false)
    check(sentNoWait?.ok == true && sentNoWait?.delivery == "ax_sent", "确认发出后返回 ax_sent")
    check(axSendGateResult(autoSend: true, promptSentConfirmed: true, waitForReply: true) == nil, "确认发出后需要回复时进入轮询")
    check(axSendGateResult(autoSend: false, promptSentConfirmed: false, waitForReply: false)?.delivery == "ax_pasted_only", "仅显式 autoSend=false 返回 ax_pasted_only")
    return allOk
}

func runAxBridgeSelfTestMode() -> Never {
    let ok = runAxBridgeSelfTest()
    exit(ok ? 0 : 1)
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
    let result = runAxChatTransaction()
    writeJsonOut(result)
    exit(0)
}

private func runAxChatTransaction() -> [String: Any] {
    let started = Date()
    let req = readStdinJson()
    let bundleId = (req["bundleId"] as? String) ?? ""
    let appPath = (req["appPath"] as? String) ?? ""
    let prompt = ((req["prompt"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let autoSend = (req["autoSend"] as? Bool) ?? true
    let waitForReply = (req["waitForReply"] as? Bool) ?? true
    let replyTimeoutMs = (req["replyTimeoutMs"] as? Int) ?? 45_000

    func msNow() -> Int { Int(Date().timeIntervalSince(started) * 1000) }

    guard !prompt.isEmpty else {
        return ["ok": false, "error": "推送内容不能为空", "latencyMs": msNow()]
    }

    guard AXIsProcessTrusted() else {
        return [
            "ok": false,
            "needsAccessibility": true,
            "error": "ProjectShow 尚未生效 macOS 辅助功能权限（若已勾选但刚刚重编译，请在「系统设置 → 隐私与安全性 → 辅助功能」中将 ProjectShow 开关关闭再重新打开）",
        ]
    }

    let (maybeApp, coldStarted) = ensureAppRunningInBackground(bundleId: bundleId, appPath: appPath)
    guard let app = maybeApp else {
        return ["ok": false, "error": "无法在后台连接或拉起目标桌面客户端"]
    }

    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    enableAppAccessibility(axApp)
    Thread.sleep(forTimeInterval: coldStarted ? 1.0 : 0.4)

    // 只有同时找到真正的 WebArea 根与聊天输入框才停止重试（绝不因窗口壳存在而提前放弃）
    var chatWindow: AXUIElement?
    var chatRoot: AXUIElement?
    var initialInput: AXUIElement?
    let maxTries = coldStarted ? 50 : 25
    for _ in 0..<maxTries {
        enableAppAccessibility(axApp)
        if let (w, r) = pickWebAreaChatRoot(axApp), let hit = findChatInput(in: r) {
            chatWindow = w
            chatRoot = r
            initialInput = hit.element
            break
        }
        Thread.sleep(forTimeInterval: 0.2)
    }

    guard let root = chatRoot, let firstInput = initialInput else {
        return [
            "ok": false,
            "delivery": "ax_failed",
            "error": "已连接目标客户端进程，但等待后仍未找到对话输入框（请确认目标客户端停留在对话页且窗口未最小化）",
            "latencyMs": msNow(),
        ]
    }

    let beforeTexts = extractWebTexts(in: root)
    let beforePromptCount = countPromptOccurrences(inTexts: beforeTexts, prompt: prompt)
    let prevFrontApp = NSWorkspace.shared.frontmostApplication
    let pb = NSPasteboard.general
    let prevClipboard = pb.string(forType: .string)

    var clipboardSavedByUs = false
    var frontAppSwitchedByUs = false
    var restoredFinal = false

    func restoreClipboardNow() {
        if clipboardSavedByUs {
            pb.clearContents()
            if let orig = prevClipboard { pb.setString(orig, forType: .string) }
            clipboardSavedByUs = false
        }
    }
    func restoreFrontAppNow() {
        releaseCommandModifierSafely()
        if frontAppSwitchedByUs, let prev = prevFrontApp, prev.processIdentifier != app.processIdentifier, !prev.isTerminated {
            prev.activate()
            let prevAx = AXUIElementCreateApplication(prev.processIdentifier)
            _ = AXUIElementSetAttributeValue(prevAx, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }
        frontAppSwitchedByUs = false
    }
    func restoreAllNow() {
        if restoredFinal { return }
        restoredFinal = true
        restoreClipboardNow()
        restoreFrontAppNow()
    }
    // 普通 return 的安全网（所有返回均走正常 return，由 runAxChatMode 统一 exit）
    defer { restoreAllNow() }

    var sendMethod = "none"
    var usedMicroFocus = false

    // 1. 先尝试后台 AX 写入，但必须通过「排除占位符与 is-empty」的严格校验
    AXUIElementSetAttributeValue(firstInput, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(firstInput, kAXValueAttribute as CFString, prompt as CFString)
    Thread.sleep(forTimeInterval: 0.2)
    var injected = liveInputHasPrompt(freshChatInputElement(in: root, fallback: firstInput), prompt: prompt)
    var promptSentConfirmed = false

    // 后台写入若真生效，直接尝试后台点击发送按钮并做发出核验
    if injected && autoSend {
        if let sendBtn = findSendButton(in: root) {
            if AXUIElementPerformAction(sendBtn.element, kAXPressAction as CFString) == .success {
                sendMethod = "bg_ax_press:\(sendBtn.desc)"
            }
        }
        promptSentConfirmed = pollPromptConfirmedSent(
            root: root, fallbackInput: firstInput, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5
        )
    }

    // 2. 未成功注入或未确认发出：走 micro-focus 真实键盘粘贴 + 多手段核验发送
    if !promptSentConfirmed {
        usedMicroFocus = true
        // 若之前未切换前台，记录切走标记（若后台已 activate 失败也不影响恢复）
        if let prev = prevFrontApp, prev.processIdentifier != app.processIdentifier {
            frontAppSwitchedByUs = true
        }
        let inputNow = freshChatInputElement(in: root, fallback: firstInput)
        activateWindowAndFocusInput(app: app, axApp: axApp, window: chatWindow, input: inputNow)

        // 重新解析聚焦后的输入框并执行 ⌘A 清空残留 + ⌘V 真实粘贴
        let targetInput = freshChatInputElement(in: root, fallback: inputNow)
        AXUIElementSetAttributeValue(targetInput, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if axElementCenter(targetInput) != nil {
            clickCenterOfElement(targetInput)
            Thread.sleep(forTimeInterval: 0.08)
        }
        sendHidKey(virtualKey: 0, flags: .maskCommand) // ⌘A 全选输入框内旧内容
        Thread.sleep(forTimeInterval: 0.08)

        pb.clearContents()
        pb.setString(prompt, forType: .string)
        clipboardSavedByUs = true
        sendHidKey(virtualKey: 9, flags: .maskCommand) // ⌘V 原生粘贴，触发编辑器真实状态更新
        Thread.sleep(forTimeInterval: 0.35)

        var pastedInput = freshChatInputElement(in: root, fallback: targetInput)
        if !liveInputHasPrompt(pastedInput, prompt: prompt) {
            // 回退：应用菜单 Edit → Paste，仍用严格校验而非占位符非空
            sendHidKey(virtualKey: 0, flags: .maskCommand)
            Thread.sleep(forTimeInterval: 0.06)
            pb.clearContents()
            pb.setString(prompt, forType: .string)
            clipboardSavedByUs = true
            _ = triggerMenuBarPaste(for: axApp)
            Thread.sleep(forTimeInterval: 0.3)
            pastedInput = freshChatInputElement(in: root, fallback: pastedInput)
        }

        injected = liveInputHasPrompt(pastedInput, prompt: prompt)
        restoreClipboardNow()

        if !injected {
            restoreFrontAppNow()
            return [
                "ok": false,
                "delivery": "ax_failed",
                "error": "未能将文本真实写入目标桌面端输入框（已排除占位符误报并尝试真实粘贴）。已恢复剪贴板与前台窗口",
                "sendMethod": sendMethod,
                "latencyMs": msNow(),
            ]
        }

        if autoSend {
            // 确保窗口仍在前台且输入框聚焦，依次尝试：点击发送按钮 → Return → ⌘Return → 重新粘贴后补发
            activateWindowAndFocusInput(app: app, axApp: axApp, window: chatWindow, input: pastedInput)

            if let sendBtn = findSendButton(in: root) {
                if AXUIElementPerformAction(sendBtn.element, kAXPressAction as CFString) == .success {
                    sendMethod = "micro_focus_ax_press:\(sendBtn.desc)"
                    promptSentConfirmed = pollPromptConfirmedSent(
                        root: root, fallbackInput: pastedInput, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5
                    )
                }
            }

            if !promptSentConfirmed {
                sendHidKey(virtualKey: 36) // Return
                sendMethod = sendMethod == "none" ? "micro_focus_return" : "\(sendMethod)+micro_focus_return"
                promptSentConfirmed = pollPromptConfirmedSent(
                    root: root, fallbackInput: pastedInput, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5
                )
            }

            if !promptSentConfirmed {
                sendHidKey(virtualKey: 36, flags: .maskCommand) // ⌘Return
                sendMethod = "\(sendMethod)+micro_focus_cmd_return"
                promptSentConfirmed = pollPromptConfirmedSent(
                    root: root, fallbackInput: pastedInput, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5
                )
            }

            if !promptSentConfirmed {
                // 输入框可能被清空或残留异常文本：重新干净粘贴一次后再用快捷键补发（覆盖队列/立即补充快捷键场景）
                let refocus = freshChatInputElement(in: root, fallback: pastedInput)
                activateWindowAndFocusInput(app: app, axApp: axApp, window: chatWindow, input: refocus)
                sendHidKey(virtualKey: 0, flags: .maskCommand)
                Thread.sleep(forTimeInterval: 0.08)
                pb.clearContents()
                pb.setString(prompt, forType: .string)
                clipboardSavedByUs = true
                sendHidKey(virtualKey: 9, flags: .maskCommand)
                Thread.sleep(forTimeInterval: 0.35)
                restoreClipboardNow()
                releaseCommandModifierSafely()

                if liveInputHasPrompt(freshChatInputElement(in: root, fallback: refocus), prompt: prompt) {
                    sendHidKey(virtualKey: 36, flags: [.maskCommand, .maskShift]) // ⌘⇧Return（部分客户端排队时“立即补充”）
                    sendMethod = "\(sendMethod)+micro_focus_repaste_cmd_shift_return"
                    promptSentConfirmed = pollPromptConfirmedSent(
                        root: root, fallbackInput: refocus, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5
                    )
                    if !promptSentConfirmed {
                        sendHidKey(virtualKey: 36)
                        sendMethod = "\(sendMethod)+micro_focus_repaste_return"
                        promptSentConfirmed = pollPromptConfirmedSent(
                            root: root, fallbackInput: refocus, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5
                        )
                    }
                }
            }
        }
    }

    releaseCommandModifierSafely()
    restoreClipboardNow()
    if !autoSend || promptSentConfirmed {
        restoreFrontAppNow()
    }

    if let gate = axSendGateResult(autoSend: autoSend, promptSentConfirmed: promptSentConfirmed, waitForReply: waitForReply) {
        if !gate.ok {
            return [
                "ok": false,
                "delivery": gate.delivery,
                "sendMethod": sendMethod,
                "autoSend": autoSend,
                "silent": !usedMicroFocus,
                "microFocusRestored": usedMicroFocus && !frontAppSwitchedByUs,
                "error": gate.error ?? "未确认消息发出",
                "latencyMs": msNow(),
            ]
        }
        return [
            "ok": true,
            "silent": !usedMicroFocus,
            "microFocusRestored": usedMicroFocus,
            "delivery": gate.delivery,
            "sendMethod": sendMethod,
            "autoSend": autoSend,
            "latencyMs": msNow(),
        ]
    }

    // 3. 已确认真实发出：后台持续观察目标窗口新增回复（前台应用与剪贴板已恢复）
    let deadline = Date().addingTimeInterval(Double(max(5000, replyTimeoutMs)) / 1000.0)
    var lastCandidate = ""
    var lastChangedAt = Date()
    var everSawReply = false
    var lastStreaming = false

    Thread.sleep(forTimeInterval: 0.9)
    while Date() < deadline {
        let nowTexts = extractWebTexts(in: root)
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
                    return [
                        "ok": true,
                        "silent": true,
                        "microFocusRestored": usedMicroFocus,
                        "delivery": "ax_replied",
                        "sendMethod": sendMethod,
                        "reply": lastCandidate,
                        "streamingActive": false,
                        "stableMs": stableMs,
                        "latencyMs": msNow(),
                    ]
                }
            }
        }
        Thread.sleep(forTimeInterval: 0.7)
    }

    if everSawReply && !lastCandidate.isEmpty && !isTransientOrIncompleteCandidate(lastCandidate) {
        return [
            "ok": true,
            "silent": true,
            "microFocusRestored": usedMicroFocus,
            "delivery": "ax_replied_partial",
            "sendMethod": sendMethod,
            "reply": lastCandidate,
            "streamingActive": lastStreaming,
            "stableMs": Int(Date().timeIntervalSince(lastChangedAt) * 1000),
            "latencyMs": msNow(),
        ]
    }
    return [
        "ok": true,
        "silent": true,
        "microFocusRestored": usedMicroFocus,
        "delivery": "ax_sent_pending_reply",
        "sendMethod": sendMethod,
        "reply": "",
        "streamingActive": lastStreaming,
        "stableMs": 0,
        "latencyMs": msNow(),
    ]
}
