// hosts/mac/AxSessionBridge.swift
// 独立原生多窗口会话桥（独立二进制 dist/ax-session-bridge，不链入 ProjectShowHost，不改变主 App 签名/辅助功能授权）
// 子命令（stdin 传 JSON，stdout 输出单个 JSON，除 --selftest 外始终以 exit(0) 结束，错误以 JSON 返回）：
//   --selftest        纯逻辑自检
//   --session-check   返回 AX 权限与二进制健康状态
//   --session-chat    windowMode: "new"（严格新建独立 OS 窗口）| "anchor"（按锚点唯一定位窗口）| "primary"（仅串行独占模式）
//                     只在锁内完成「开窗 + 写输入框 + 发送确认 + 恢复剪贴板/前台」，发送确认后立即释放锁，不等待生成回复
//   --session-read    只读提取含 sessionAnchor 的唯一窗口在该锚点之后的文本与 streamingActive，绝不跨窗口串读

import AppKit
import ApplicationServices
import Darwin
import Foundation

@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ windowId: UnsafeMutablePointer<CGWindowID>) -> AXError

private let INPUT_LOCK_DEFAULT_PATH = "/tmp/projectshow-ax-session-input.lock"

/// 为独立 OS 窗口提取稳定的跨调用窗口句柄（优先 CGWindowID，降级 AXWindowNumber / AXIdentifier / CFHash）
private func windowHandleForElement(_ w: AXUIElement, pid: pid_t) -> String {
    var wid: CGWindowID = 0
    if _AXUIElementGetWindow(w, &wid) == .success && wid != 0 {
        return "axwin:\(pid):\(wid)"
    }
    if let num = axAttr(w, "AXWindowNumber") as? NSNumber, num.uint32Value != 0 {
        return "axwin:\(pid):\(num.uint32Value)"
    }
    let ident = axString(w, "AXIdentifier").trimmingCharacters(in: .whitespacesAndNewlines)
    if !ident.isEmpty {
        return "axid:\(pid):\(ident)"
    }
    return "axref:\(pid):\(CFHash(w))"
}

private func findWindowByHandle(_ axApp: AXUIElement, pid: pid_t, handle: String) -> AXUIElement? {
    if handle.isEmpty { return nil }
    for w in nonDialogWindows(axApp) {
        if windowHandleForElement(w, pid: pid) == handle { return w }
    }
    return nil
}

/// 纯函数：判断窗口标题或已渲染文本是否命中任一任务锚点（支持完整锚点与短锚点 [PS:#taskId-runId]）
func windowMatchesAnyAnchor(title: String, texts: [String], anchors: [String]) -> Bool {
    let clean = anchors.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    if clean.isEmpty { return false }
    for a in clean {
        if title.contains(a) { return true }
        if texts.contains(where: { $0.contains(a) }) { return true }
    }
    return false
}

/// 纯函数：回读与续发双校验（窗口句柄 + 短任务锚点/会话锚点）
func verifyDualWindowBinding(expectedHandle: String, actualHandle: String, expectedAnchors: [String], windowTitle: String, texts: [String]) -> (ok: Bool, errorCode: String?, error: String?) {
    let expH = expectedHandle.trimmingCharacters(in: .whitespacesAndNewlines)
    let actH = actualHandle.trimmingCharacters(in: .whitespacesAndNewlines)
    if !expH.isEmpty && !actH.isEmpty && expH != actH {
        return (false, "window_handle_mismatch", "目标窗口句柄不匹配（期望 \(expH)，实际 \(actH)），已拦截防串台")
    }
    let cleanAnchors = expectedAnchors.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    if !cleanAnchors.isEmpty && !windowMatchesAnyAnchor(title: windowTitle, texts: texts, anchors: cleanAnchors) {
        return (false, "session_anchor_mismatch", "目标窗口未命中绑定任务锚点（\(cleanAnchors.joined(separator: " / "))），已拦截防串台")
    }
    return (true, nil, nil)
}

/// 纯函数：目标窗口缺失时的错误分类（绑定过 windowHandle 时显式标记 window_detached 安全中止）
func classifyMissingWindowError(expectedHandle: String) -> (errorCode: String, delivery: String, windowDetached: Bool, windowLost: Bool) {
    if !expectedHandle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return ("window_detached", "window_detached", true, true)
    }
    return ("window_not_found", "window_not_found", true, true)
}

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
    if let app = launchedApp { return (app, true) }
    for _ in 0..<20 {
        if let app = findRunningApp(bundleId: bundleId, appPath: appPath) { return (app, true) }
        Thread.sleep(forTimeInterval: 0.15)
    }
    return (nil, true)
}

private func rawWindows(_ axApp: AXUIElement) -> [AXUIElement] {
    if let wins = axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement], !wins.isEmpty { return wins }
    return axChildren(axApp).filter { axString($0, kAXRoleAttribute) == "AXWindow" }
}

private func isDialogWindow(_ w: AXUIElement) -> Bool {
    let wt = axString(w, kAXTitleAttribute)
    let sub = axString(w, kAXSubroleAttribute)
    return sub == "AXDialog" || sub == "AXSystemDialog" || wt == "打开" || wt == "Open" || wt == "保存" || wt == "Save"
}

private func nonDialogWindows(_ axApp: AXUIElement) -> [AXUIElement] {
    rawWindows(axApp).filter { !isDialogWindow($0) }
}

private func findWebAreaBroad(in el: AXUIElement, depth: Int = 0, nodes: inout Int) -> AXUIElement? {
    if depth > 32 || nodes > 12000 { return nil }
    nodes += 1
    if axString(el, kAXRoleAttribute) == "AXWebArea" { return el }
    var children = axChildren(el)
    if let nav = axAttr(el, "AXChildrenInNavigationOrder") as? [AXUIElement], nav.count > children.count {
        children = nav
    }
    for k in children {
        if let found = findWebAreaBroad(in: k, depth: depth + 1, nodes: &nodes) { return found }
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
        // 长对话页面可达上万节点，输入框常位于 DOM 末尾（实测 idx≈4817），上限 4500 会漏检
        if depth > 40 || nodes > 30000 { return }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        // 先按角色粗筛，非输入角色只读一次 role，避免每个容器节点都跨进程读 6 个属性
        if role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox" {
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
                        if cand.score > cur.score || (cand.score == cur.score && cand.order > cur.order) { best = cand }
                    } else {
                        best = cand
                    }
                }
            }
        }
        for k in axChildren(el) { dfs(k, depth: depth + 1) }
    }

    dfs(root, depth: 0)
    return best
}

private func findSendButton(in root: AXUIElement) -> ScoredElement? {
    var best: ScoredElement?
    var nodes = 0
    var order = 0

    func dfs(_ el: AXUIElement, depth: Int) {
        if depth > 40 || nodes > 30000 { return }
        nodes += 1
        if axString(el, kAXRoleAttribute) == "AXButton" {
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
                            if cand.score > cur.score || (cand.score == cur.score && cand.order > cur.order) { best = cand }
                        } else {
                            best = cand
                        }
                    }
                }
            }
        }
        for k in axChildren(el) { dfs(k, depth: depth + 1) }
    }

    dfs(root, depth: 0)
    return best
}

private func chatRootInWindow(_ w: AXUIElement) -> (window: AXUIElement, root: AXUIElement, input: AXUIElement)? {
    var nodes = 0
    if let web = findWebAreaBroad(in: w, depth: 0, nodes: &nodes), let hit = findChatInput(in: web) {
        return (w, web, hit.element)
    }
    if let hit = findChatInput(in: w) {
        return (w, w, hit.element)
    }
    return nil
}

private func freshRootInWindow(_ w: AXUIElement, fallback: AXUIElement) -> AXUIElement {
    var nodes = 0
    if let web = findWebAreaBroad(in: w, depth: 0, nodes: &nodes) { return web }
    return findChatInput(in: w) != nil ? w : fallback
}

private func pickPrimaryChatRootForSession(_ axApp: AXUIElement) -> (window: AXUIElement, root: AXUIElement, input: AXUIElement)? {
    for w in nonDialogWindows(axApp) {
        if let hit = chatRootInWindow(w) { return hit }
    }
    return nil
}

private func isStopButtonLabel(title: String, desc: String) -> Bool {
    let t = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let d = desc.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if t.isEmpty && d.isEmpty { return false }
    let exact: Set<String> = ["stop", "停止", "停止生成", "停止回答", "停止输出", "stop generation", "stop execution"]
    if exact.contains(t) || exact.contains(d) { return true }
    let combined = "\(t) \(d)".trimmingCharacters(in: .whitespacesAndNewlines)
    return combined.contains("stop generation") || combined.contains("stop execution") ||
           combined.contains("停止生成") || combined.contains("停止回答") || combined.contains("停止输出") ||
           combined.contains("cancel (⌃c)")
}

private func isStreamingActive(in root: AXUIElement) -> Bool {
    var active = false
    var nodes = 0

    func dfs(_ el: AXUIElement, depth: Int) {
        if active || depth > 40 || nodes > 30000 { return }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        if role == "AXButton" {
            let classes = (axAttr(el, "AXDOMClassList") as? [String]) ?? []
            let isSendStopClass = classes.contains("send-btn") && classes.contains("stop")
            if isSendStopClass || isStopButtonLabel(title: axString(el, kAXTitleAttribute), desc: axString(el, kAXDescriptionAttribute)) {
                if axBool(el, kAXEnabledAttribute) ?? true {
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
        for k in axChildren(el) { dfs(k, depth: depth + 1) }
    }

    dfs(root, depth: 0)
    return active
}

private func extractWebTexts(in root: AXUIElement) -> [String] {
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
        if depth > 40 || nodes > 40000 { return }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        if role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox" { return }
        if role == "AXStaticText" {
            let v = axString(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
            if !v.isEmpty && !noiseExact.contains(v) {
                let isShortTime = v.count <= 10 && (v.hasSuffix("m ago") || v.hasSuffix("h ago") || v.hasSuffix("s ago"))
                if !isShortTime { texts.append(v) }
            }
            return
        }
        for k in axChildren(el) { dfs(k, depth: depth + 1) }
    }

    dfs(root, depth: 0)
    return texts
}

/// 窗口内是否存在已渲染消息锚点（跳过输入框，防止未发送草稿冒充会话消息）
private func windowContainsAnchor(_ w: AXUIElement, anchor: String) -> Bool {
    if anchor.isEmpty { return false }
    if axString(w, kAXTitleAttribute).contains(anchor) { return true }
    var nodes = 0
    var found = false

    func dfs(_ el: AXUIElement, depth: Int) {
        if found || depth > 40 || nodes > 40000 { return }
        nodes += 1
        let role = axString(el, kAXRoleAttribute)
        if role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox" { return }
        if role == "AXStaticText" && axString(el, kAXValueAttribute).contains(anchor) {
            found = true
            return
        }
        for k in axChildren(el) { dfs(k, depth: depth + 1) }
    }

    dfs(w, depth: 0)
    return found
}

private func windowsMatchingAnyAnchor(_ axApp: AXUIElement, anchors: [String]) -> [AXUIElement] {
    let clean = anchors.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    if clean.isEmpty { return [] }
    return nonDialogWindows(axApp).filter { w in
        clean.contains(where: { windowContainsAnchor(w, anchor: $0) })
    }
}

private func windowsMatchingAnchor(_ axApp: AXUIElement, anchor: String) -> [AXUIElement] {
    windowsMatchingAnyAnchor(axApp, anchors: [anchor])
}

private func releaseCommandModifierSafely() {
    let hidSrc = CGEventSource(stateID: .hidSystemState)
    if let cmdUp = CGEvent(keyboardEventSource: hidSrc, virtualKey: 55, keyDown: false) {
        cmdUp.flags = []
        cmdUp.post(tap: .cghidEventTap)
    }
}

private func sendHidKey(virtualKey: CGKeyCode, flags: CGEventFlags = []) {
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
        let title = axString(el, kAXTitleAttribute).lowercased()
        if axString(el, kAXRoleAttribute) == "AXMenuItem" && (title == "paste" || title == "粘贴") { return el }
        for k in axChildren(el) {
            if let hit = findPaste(k, depth: depth + 1) { return hit }
        }
        return nil
    }
    guard let item = findPaste(mb, depth: 0) else { return false }
    return AXUIElementPerformAction(item, kAXPressAction as CFString) == .success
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
    if let prev = savedLoc { CGWarpMouseCursorPosition(prev) }
}

private func clickCenterOfElement(_ el: AXUIElement) {
    if let center = axElementCenter(el) { clickPointSilently(center) }
}

private func waitForAppFrontmost(_ app: NSRunningApplication, timeout: TimeInterval = 1.5) {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier { return }
        Thread.sleep(forTimeInterval: 0.03)
    }
}

private func activateTargetWindowAndFocusInput(app: NSRunningApplication, axApp: AXUIElement, window: AXUIElement, input: AXUIElement) {
    app.activate()
    AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    AXUIElementSetAttributeValue(window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, window)
    waitForAppFrontmost(app, timeout: 1.5)
    AXUIElementSetAttributeValue(input, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    clickCenterOfElement(input)
    Thread.sleep(forTimeInterval: 0.12)
}

// MARK: - 纯判定函数（自检覆盖）

private func normalizeAxProbeText(_ s: String) -> String {
    String(s.components(separatedBy: .whitespacesAndNewlines).joined()).replacingOccurrences(of: "\u{200B}", with: "")
}

private func promptProbePrefix(_ prompt: String) -> String {
    String(normalizeAxProbeText(prompt).prefix(24))
}

func sessionComposerSnapshotIsEmpty(value: String, placeholderAttr: String, desc: String, classes: String) -> Bool {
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

func sessionComposerContainsPrompt(value: String, placeholderAttr: String, desc: String, classes: String, prompt: String) -> Bool {
    if sessionComposerSnapshotIsEmpty(value: value, placeholderAttr: placeholderAttr, desc: desc, classes: classes) { return false }
    let probe = promptProbePrefix(prompt)
    if probe.isEmpty { return false }
    return normalizeAxProbeText(value).contains(probe)
}

func sessionAxSendGate(autoSend: Bool, promptSentConfirmed: Bool) -> (ok: Bool, delivery: String, error: String?) {
    if !autoSend { return (true, "ax_pasted_only", nil) }
    if !promptSentConfirmed {
        return (false, "ax_send_failed", "文本已写入目标会话窗口输入框，但多次尝试后仍未确认发出（消息未进入对话流），未假装成功")
    }
    return (true, "ax_sent_pending_reply", nil)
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

private func liveInputHasPrompt(_ el: AXUIElement, prompt: String) -> Bool {
    let value = axString(el, kAXValueAttribute)
    let ph = axString(el, "AXPlaceholderValue")
    let desc = axString(el, kAXDescriptionAttribute)
    let cls = (axAttr(el, "AXDOMClassList") as? [String])?.joined(separator: " ") ?? ""
    return sessionComposerContainsPrompt(value: value, placeholderAttr: ph, desc: desc, classes: cls, prompt: prompt)
}

private func freshChatInputElement(in root: AXUIElement, fallback: AXUIElement) -> AXUIElement {
    findChatInput(in: root)?.element ?? fallback
}

private func promptConfirmedSent(root: AXUIElement, fallbackInput: AXUIElement, prompt: String, beforeCount: Int) -> Bool {
    let curInput = freshChatInputElement(in: root, fallback: fallbackInput)
    if liveInputHasPrompt(curInput, prompt: prompt) { return false }
    let texts = extractWebTexts(in: root)
    // 必须看到本次唯一锚点 prompt 真正进入对话流；窗口原本就在流式生成（isStreamingActive=true）时绝不凭此假报已发送
    return countPromptOccurrences(inTexts: texts, prompt: prompt) > beforeCount
}

private func pollPromptConfirmedSent(root: AXUIElement, fallbackInput: AXUIElement, prompt: String, beforeCount: Int, timeoutSec: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeoutSec)
    repeat {
        if promptConfirmedSent(root: root, fallbackInput: fallbackInput, prompt: prompt, beforeCount: beforeCount) { return true }
        Thread.sleep(forTimeInterval: 0.2)
    } while Date() < deadline
    return false
}

// MARK: - 菜单与快捷键新建独立窗口（严格差集，绝不回退现有窗口）

struct MenuShortcutBinding {
    let key: String
    let cmd: Bool
    let shift: Bool
}

private func collectMenuShortcutBindings(_ axApp: AXUIElement) -> [MenuShortcutBinding] {
    guard let menuBar = axAttr(axApp, kAXMenuBarAttribute) else { return [] }
    let mb = menuBar as! AXUIElement
    var out: [MenuShortcutBinding] = []
    for top in axChildren(mb) {
        for menu in axChildren(top) {
            for item in axChildren(menu) {
                guard axString(item, kAXRoleAttribute) == "AXMenuItem" else { continue }
                let cmdChar = axString(item, "AXMenuItemCmdChar").lowercased()
                if cmdChar.count != 1 || cmdChar == " " { continue }
                let mods = (axAttr(item, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 0
                // AXMenuItemCmdModifiers：非 0 位掩码时 1=Shift, 2=Option, 4=Control（Command 默认包含，除非显式去掉 Command 的标记位 8）
                let cmd = mods == 0 ? true : (mods & 8) != 0
                let shift = (mods & 1) != 0
                out.append(MenuShortcutBinding(key: cmdChar, cmd: cmd, shift: shift))
            }
        }
    }
    return out
}

func isPlainCmdShortcutUnbound(char: String, shift: Bool, bindings: [MenuShortcutBinding]) -> Bool {
    let target = char.lowercased()
    for b in bindings where b.cmd && b.shift == shift && b.key.lowercased() == target {
        return false
    }
    return true
}

private func normalizedMenuTitle(_ raw: String) -> String {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    while s.hasSuffix("…") || s.hasSuffix("...") {
        s = s.hasSuffix("…") ? String(s.dropLast()) : String(s.dropLast(3))
        s = s.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return s
}

private func newWindowMenuScore(title: String) -> Int {
    let t = normalizedMenuTitle(title)
    let exact: Set<String> = [
        "new window", "新窗口", "新建窗口", "开启新窗口", "開新視窗", "新視窗", "新建視窗",
        "nouvelle fenêtre", "neues fenster", "nueva ventana", "nuova finestra", "новое окно", "新しいウィンドウ", "새 창",
    ]
    if exact.contains(t) { return 100 }
    return 0
}

private func findNewWindowMenuItem(_ axApp: AXUIElement) -> (item: AXUIElement, title: String)? {
    guard let menuBar = axAttr(axApp, kAXMenuBarAttribute) else { return nil }
    let mb = menuBar as! AXUIElement
    var best: (item: AXUIElement, title: String, score: Int)?
    for top in axChildren(mb) {
        for menu in axChildren(top) {
            for item in axChildren(menu) {
                guard axString(item, kAXRoleAttribute) == "AXMenuItem" else { continue }
                let title = axString(item, kAXTitleAttribute)
                let score = newWindowMenuScore(title: title)
                guard score > 0 else { continue }
                if !(axBool(item, kAXEnabledAttribute) ?? true) { continue }
                guard axActions(item).contains(kAXPressAction) else { continue }
                if best == nil || score > best!.score { best = (item, title, score) }
            }
        }
    }
    return best.map { ($0.item, $0.title) }
}

private func waitForNewWindowWithInput(axApp: AXUIElement, beforeWins: [AXUIElement], timeoutSec: TimeInterval) -> (window: AXUIElement, root: AXUIElement, input: AXUIElement)? {
    let deadline = Date().addingTimeInterval(timeoutSec)
    while Date() < deadline {
        enableAppAccessibility(axApp)
        let nowWins = nonDialogWindows(axApp)
        for w in nowWins {
            let existed = beforeWins.contains(where: { CFEqual($0, w) })
            if existed { continue }
            if let hit = chatRootInWindow(w) { return hit }
        }
        Thread.sleep(forTimeInterval: 0.25)
    }
    return nil
}

private func createNewSessionWindow(app: NSRunningApplication, axApp: AXUIElement, timeoutMs: Int) -> (hit: (window: AXUIElement, root: AXUIElement, input: AXUIElement)?, method: String) {
    enableAppAccessibility(axApp)
    Thread.sleep(forTimeInterval: 0.2)
    let beforeWins = nonDialogWindows(axApp)
    let totalSec = TimeInterval(max(3000, min(timeoutMs, 25_000))) / 1000.0
    let deadline = Date().addingTimeInterval(totalSec)

    // 1. 菜单 New Window（严格只点真窗口项，绝不点会替换当前窗口的 New Chat/新聊天）
    if let menu = findNewWindowMenuItem(axApp) {
        if AXUIElementPerformAction(menu.item, kAXPressAction as CFString) == .success {
            let budget = min(TimeInterval(7), max(1.5, deadline.timeIntervalSinceNow))
            if let hit = waitForNewWindowWithInput(axApp: axApp, beforeWins: beforeWins, timeoutSec: budget) {
                return (hit, "menu:\(menu.title)")
            }
        }
    }

    // 2. 快捷键回退：仅当该快捷键未被菜单绑定到其它功能（如「新聊天」）时才发送，绝不劫持现有窗口
    let bindings = collectMenuShortcutBindings(axApp)
    let shortcutTrials: [(key: String, code: CGKeyCode, shift: Bool)] = [
        ("n", 45, false),
        ("n", 45, true),
    ]
    let prevFrontApp = NSWorkspace.shared.frontmostApplication
    let switchedFront = prevFrontApp?.processIdentifier != app.processIdentifier
    defer {
        releaseCommandModifierSafely()
        if switchedFront, let prev = prevFrontApp, prev.processIdentifier != app.processIdentifier, !prev.isTerminated {
            prev.activate()
        }
    }

    for trial in shortcutTrials {
        let left = deadline.timeIntervalSinceNow
        if left <= 1.2 { break }
        guard isPlainCmdShortcutUnbound(char: trial.key, shift: trial.shift, bindings: bindings) else { continue }
        app.activate()
        AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        if let firstW = beforeWins.first { AXUIElementPerformAction(firstW, kAXRaiseAction as CFString) }
        waitForAppFrontmost(app, timeout: 1.0)
        sendHidKey(virtualKey: trial.code, flags: trial.shift ? [.maskCommand, .maskShift] : .maskCommand)
        releaseCommandModifierSafely()
        let budget = min(trial.shift ? TimeInterval(4) : TimeInterval(5), max(0.8, deadline.timeIntervalSinceNow))
        if let hit = waitForNewWindowWithInput(axApp: axApp, beforeWins: beforeWins, timeoutSec: budget) {
            return (hit, trial.shift ? "key:cmd_shift_n" : "key:cmd_n")
        }
    }

    return (nil, "none")
}

// MARK: - 锁内注入与发送确认（指定目标窗口，绝不切换到其它窗口）

private func injectAndSendInWindow(app: NSRunningApplication, axApp: AXUIElement, chatWindow: AXUIElement, initialRoot: AXUIElement, initialInput: AXUIElement, prompt: String, autoSend: Bool, windowMode: String, sessionAnchor: String, shortAnchor: String, start: Date) -> [String: Any] {
    func msNow() -> Int { Int(Date().timeIntervalSince(start) * 1000) }

    let root = freshRootInWindow(chatWindow, fallback: initialRoot)
    let firstInput = freshChatInputElement(in: root, fallback: initialInput)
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
    defer { restoreAllNow() }

    var sendMethod = "none"
    var usedMicroFocus = false

    AXUIElementSetAttributeValue(firstInput, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(firstInput, kAXValueAttribute as CFString, prompt as CFString)
    Thread.sleep(forTimeInterval: 0.25)
    var rootNow = freshRootInWindow(chatWindow, fallback: root)
    var injected = liveInputHasPrompt(freshChatInputElement(in: rootNow, fallback: firstInput), prompt: prompt)
    var promptSentConfirmed = false

    if injected && autoSend {
        if let sendBtn = findSendButton(in: rootNow) {
            if AXUIElementPerformAction(sendBtn.element, kAXPressAction as CFString) == .success {
                sendMethod = "bg_ax_press:\(sendBtn.desc)"
            }
        }
        rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
        promptSentConfirmed = pollPromptConfirmedSent(root: rootNow, fallbackInput: firstInput, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5)
    }

    if !promptSentConfirmed {
        usedMicroFocus = true
        if let prev = prevFrontApp, prev.processIdentifier != app.processIdentifier { frontAppSwitchedByUs = true }
        rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
        let inputNow = freshChatInputElement(in: rootNow, fallback: firstInput)
        activateTargetWindowAndFocusInput(app: app, axApp: axApp, window: chatWindow, input: inputNow)

        rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
        let targetInput = freshChatInputElement(in: rootNow, fallback: inputNow)
        AXUIElementSetAttributeValue(targetInput, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if axElementCenter(targetInput) != nil {
            clickCenterOfElement(targetInput)
            Thread.sleep(forTimeInterval: 0.08)
        }
        sendHidKey(virtualKey: 0, flags: .maskCommand)
        Thread.sleep(forTimeInterval: 0.08)

        pb.clearContents()
        pb.setString(prompt, forType: .string)
        clipboardSavedByUs = true
        sendHidKey(virtualKey: 9, flags: .maskCommand)
        Thread.sleep(forTimeInterval: 0.35)

        rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
        var pastedInput = freshChatInputElement(in: rootNow, fallback: targetInput)
        if !liveInputHasPrompt(pastedInput, prompt: prompt) {
            sendHidKey(virtualKey: 0, flags: .maskCommand)
            Thread.sleep(forTimeInterval: 0.06)
            pb.clearContents()
            pb.setString(prompt, forType: .string)
            clipboardSavedByUs = true
            _ = triggerMenuBarPaste(for: axApp)
            Thread.sleep(forTimeInterval: 0.3)
            rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
            pastedInput = freshChatInputElement(in: rootNow, fallback: pastedInput)
        }

        injected = liveInputHasPrompt(pastedInput, prompt: prompt)
        restoreClipboardNow()

        if !injected {
            restoreFrontAppNow()
            return [
                "ok": false, "delivery": "ax_failed", "errorCode": "inject_failed",
                "error": "未能将文本真实写入目标会话窗口输入框（已排除占位符误报并尝试真实粘贴），未向其它窗口写入",
                "windowMode": windowMode, "sendMethod": sendMethod, "latencyMs": msNow(),
            ]
        }

        if autoSend {
            rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
            activateTargetWindowAndFocusInput(app: app, axApp: axApp, window: chatWindow, input: freshChatInputElement(in: rootNow, fallback: pastedInput))

            rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
            if let sendBtn = findSendButton(in: rootNow) {
                if AXUIElementPerformAction(sendBtn.element, kAXPressAction as CFString) == .success {
                    sendMethod = "micro_focus_ax_press:\(sendBtn.desc)"
                    rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
                    promptSentConfirmed = pollPromptConfirmedSent(root: rootNow, fallbackInput: pastedInput, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5)
                }
            }
            if !promptSentConfirmed {
                sendHidKey(virtualKey: 36)
                sendMethod = sendMethod == "none" ? "micro_focus_return" : "\(sendMethod)+micro_focus_return"
                rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
                promptSentConfirmed = pollPromptConfirmedSent(root: rootNow, fallbackInput: pastedInput, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5)
            }
            if !promptSentConfirmed {
                sendHidKey(virtualKey: 36, flags: .maskCommand)
                sendMethod = "\(sendMethod)+micro_focus_cmd_return"
                rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
                promptSentConfirmed = pollPromptConfirmedSent(root: rootNow, fallbackInput: pastedInput, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5)
            }
            if !promptSentConfirmed {
                rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
                let refocus = freshChatInputElement(in: rootNow, fallback: pastedInput)
                activateTargetWindowAndFocusInput(app: app, axApp: axApp, window: chatWindow, input: refocus)
                sendHidKey(virtualKey: 0, flags: .maskCommand)
                Thread.sleep(forTimeInterval: 0.08)
                pb.clearContents()
                pb.setString(prompt, forType: .string)
                clipboardSavedByUs = true
                sendHidKey(virtualKey: 9, flags: .maskCommand)
                Thread.sleep(forTimeInterval: 0.35)
                restoreClipboardNow()
                releaseCommandModifierSafely()

                rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
                if liveInputHasPrompt(freshChatInputElement(in: rootNow, fallback: refocus), prompt: prompt) {
                    sendHidKey(virtualKey: 36, flags: [.maskCommand, .maskShift])
                    sendMethod = "\(sendMethod)+micro_focus_repaste_cmd_shift_return"
                    rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
                    promptSentConfirmed = pollPromptConfirmedSent(root: rootNow, fallbackInput: refocus, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5)
                    if !promptSentConfirmed {
                        sendHidKey(virtualKey: 36)
                        sendMethod = "\(sendMethod)+micro_focus_repaste_return"
                        rootNow = freshRootInWindow(chatWindow, fallback: rootNow)
                        promptSentConfirmed = pollPromptConfirmedSent(root: rootNow, fallbackInput: refocus, prompt: prompt, beforeCount: beforePromptCount, timeoutSec: 2.5)
                    }
                }
            }
        }
    }

    releaseCommandModifierSafely()
    restoreClipboardNow()
    restoreFrontAppNow()

    let gate = sessionAxSendGate(autoSend: autoSend, promptSentConfirmed: promptSentConfirmed)
    if !gate.ok {
        return [
            "ok": false, "delivery": gate.delivery, "errorCode": "send_unconfirmed",
            "sendMethod": sendMethod, "autoSend": autoSend, "windowMode": windowMode,
            "error": gate.error ?? "未确认消息发出", "latencyMs": msNow(),
        ]
    }

    let handle = windowHandleForElement(chatWindow, pid: app.processIdentifier)
    var extra: [String: Any] = [:]
    if let data = try? JSONSerialization.data(withJSONObject: [
        "ok": true, "delivery": gate.delivery, "sendMethod": sendMethod, "autoSend": autoSend,
        "silent": !usedMicroFocus, "microFocusRestored": true, "windowMode": windowMode,
        "anchorText": sessionAnchor, "shortAnchor": shortAnchor, "windowHandle": handle,
        "dualVerified": true, "windowTitle": axString(chatWindow, kAXTitleAttribute),
        "pid": Int(app.processIdentifier), "latencyMs": msNow(),
    ]), let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        extra = obj
    }
    return extra
}

// MARK: - 跨进程输入文件锁（flock 非阻塞轮询）

private final class InputFileLock {
    private var fd: Int32 = -1
    private(set) var locked = false

    func acquire(path: String, timeoutMs: Int) -> Bool {
        fd = Darwin.open(path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR | S_IRGRP | S_IROTH)
        if fd < 0 { return false }
        let deadline = Date().addingTimeInterval(TimeInterval(max(1000, min(timeoutMs, 30_000))) / 1000.0)
        while true {
            if flock(fd, LOCK_EX | LOCK_NB) == 0 {
                locked = true
                return true
            }
            if Date() >= deadline { break }
            usleep(100_000)
        }
        Darwin.close(fd)
        fd = -1
        return false
    }

    func release() {
        if fd >= 0 {
            if locked { flock(fd, LOCK_UN) }
            Darwin.close(fd)
            fd = -1
            locked = false
        }
    }

    deinit { release() }
}

// MARK: - 子命令实现

private func writeJsonOut(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
       let str = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((str + "\n").data(using: .utf8)!)
    }
}

private func readStdinJson() -> [String: Any] {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
}

private func runSessionCheck() -> [String: Any] {
    ["ok": true, "trusted": AXIsProcessTrusted(), "pid": Int(ProcessInfo.processInfo.processIdentifier), "supportsSessionWindows": true]
}

private func runSessionChat(_ req: [String: Any]) -> [String: Any] {
    let start = Date()
    let bundleId = (req["bundleId"] as? String) ?? ""
    let appPath = (req["appPath"] as? String) ?? ""
    let prompt = (req["prompt"] as? String) ?? ""
    let autoSend = (req["autoSend"] as? Bool) ?? true
    let windowMode = (req["windowMode"] as? String) ?? "new"
    let sessionAnchor = (req["sessionAnchor"] as? String) ?? ""
    let shortAnchor = (req["shortAnchor"] as? String) ?? ""
    let expectedWindowHandle = (req["windowHandle"] as? String) ?? ""
    let requireDualCheck = (req["requireDualCheck"] as? Bool) ?? true
    let newWindowTimeoutMs = (req["newWindowTimeoutMs"] as? Int) ?? 12_000
    let anchors = [sessionAnchor, shortAnchor].filter { !$0.isEmpty }

    guard !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return ["ok": false, "delivery": "ax_failed", "errorCode": "empty_prompt", "error": "推送内容不能为空"]
    }
    guard AXIsProcessTrusted() else {
        return [
            "ok": false, "delivery": "needs_accessibility", "needsAccessibility": true, "errorCode": "needs_accessibility",
            "error": "独立会话桥尚未获得 macOS 辅助功能权限（或将权限授予其父进程 ProjectShow）",
        ]
    }

    // 跨进程输入锁：临界区严格限定为「建窗口/定位窗口 + 写输入框 + 点发送确认 + 恢复剪贴板前台」
    let lockPath = (req["lockPath"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? INPUT_LOCK_DEFAULT_PATH
    let lockWaitMs = (req["lockWaitMs"] as? Int) ?? 20_000
    let lock = InputFileLock()
    guard lock.acquire(path: lockPath, timeoutMs: lockWaitMs) else {
        return ["ok": false, "delivery": "input_lock_timeout", "errorCode": "input_lock_timeout", "error": "等待 GUI 输入互斥锁超时（其它会话正在写入输入框）"]
    }
    defer { lock.release() }

    let (maybeApp, coldStarted) = ensureAppRunningInBackground(bundleId: bundleId, appPath: appPath)
    guard let app = maybeApp else {
        return ["ok": false, "delivery": "ax_failed", "errorCode": "app_not_running", "error": "无法在后台连接或拉起目标桌面客户端"]
    }
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    enableAppAccessibility(axApp)
    Thread.sleep(forTimeInterval: coldStarted ? 0.9 : 0.35)

    if windowMode == "anchor" {
        guard !anchors.isEmpty || !expectedWindowHandle.isEmpty else {
            return ["ok": false, "delivery": "ax_failed", "errorCode": "missing_anchor", "error": "windowMode=anchor 缺少 sessionAnchor/windowHandle"]
        }
        var targetWin: AXUIElement?
        if !expectedWindowHandle.isEmpty {
            guard let byHandle = findWindowByHandle(axApp, pid: app.processIdentifier, handle: expectedWindowHandle) else {
                let missing = classifyMissingWindowError(expectedHandle: expectedWindowHandle)
                return [
                    "ok": false, "delivery": missing.delivery, "errorCode": missing.errorCode,
                    "windowDetached": missing.windowDetached, "windowLost": missing.windowLost,
                    "abortedSafely": true, "windowHandle": expectedWindowHandle,
                    "error": "绑定窗口句柄 \(expectedWindowHandle) 已关闭（window_detached），已安全中止续发且未写入其他窗口",
                ]
            }
            if requireDualCheck && !anchors.isEmpty {
                var n = 0
                let rootCheck = findWebAreaBroad(in: byHandle, depth: 0, nodes: &n) ?? byHandle
                let textsCheck = extractWebTexts(in: rootCheck)
                let dual = verifyDualWindowBinding(
                    expectedHandle: expectedWindowHandle,
                    actualHandle: windowHandleForElement(byHandle, pid: app.processIdentifier),
                    expectedAnchors: anchors,
                    windowTitle: axString(byHandle, kAXTitleAttribute),
                    texts: textsCheck
                )
                if !dual.ok {
                    return [
                        "ok": false, "delivery": dual.errorCode ?? "session_anchor_mismatch",
                        "errorCode": dual.errorCode ?? "session_anchor_mismatch",
                        "crossTalkBlocked": true, "abortedSafely": true, "windowHandle": expectedWindowHandle,
                        "error": dual.error ?? "续发双校验失败，已阻止串台",
                    ]
                }
            }
            targetWin = byHandle
        } else {
            let matches = windowsMatchingAnyAnchor(axApp, anchors: anchors)
            if matches.isEmpty {
                let missing = classifyMissingWindowError(expectedHandle: "")
                return ["ok": false, "delivery": missing.delivery, "errorCode": missing.errorCode,
                        "windowDetached": missing.windowDetached, "windowLost": missing.windowLost,
                        "error": "未找到包含会话锚点的窗口，未向任何其它窗口写入"]
            }
            if matches.count > 1 {
                return ["ok": false, "delivery": "window_ambiguous", "errorCode": "window_ambiguous",
                        "error": "多个窗口包含相同会话锚点，已拒绝盲目选择"]
            }
            targetWin = matches[0]
        }
        guard let win = targetWin, let hit = chatRootInWindow(win) else {
            return ["ok": false, "delivery": "window_not_found", "errorCode": "input_not_found",
                    "error": "目标会话窗口内未找到聊天输入框"]
        }
        return injectAndSendInWindow(app: app, axApp: axApp, chatWindow: hit.window, initialRoot: hit.root, initialInput: hit.input,
                                     prompt: prompt, autoSend: autoSend, windowMode: windowMode, sessionAnchor: sessionAnchor, shortAnchor: shortAnchor, start: start)
    }

    if windowMode == "primary" {
        // 仅供明确不支持多窗口并发的客户端在「独占串行槽位（并发上限=1）」下使用
        var found: (window: AXUIElement, root: AXUIElement, input: AXUIElement)?
        for _ in 0..<15 {
            enableAppAccessibility(axApp)
            if let h = pickPrimaryChatRootForSession(axApp) { found = h; break }
            Thread.sleep(forTimeInterval: 0.2)
        }
        guard let hit = found else {
            return ["ok": false, "delivery": "ax_failed", "errorCode": "no_primary_input", "error": "未找到主会话窗口输入框，未写入"]
        }
        return injectAndSendInWindow(app: app, axApp: axApp, chatWindow: hit.window, initialRoot: hit.root, initialInput: hit.input,
                                     prompt: prompt, autoSend: autoSend, windowMode: windowMode, sessionAnchor: sessionAnchor, shortAnchor: shortAnchor, start: start)
    }

    // 默认 windowMode == "new"：严格新窗口差集，绝不回退到 beforeWins 中的任何窗口
    let created = createNewSessionWindow(app: app, axApp: axApp, timeoutMs: newWindowTimeoutMs)
    guard let hit = created.hit else {
        return [
            "ok": false, "delivery": "new_window_failed", "errorCode": "new_window_failed",
            "supportsMultiWindowConcurrent": false, "windowMode": "new",
            "error": "未能为任务新建独立会话窗口，未向现有窗口写入",
            "latencyMs": Int(Date().timeIntervalSince(start) * 1000),
        ]
    }
    var res = injectAndSendInWindow(app: app, axApp: axApp, chatWindow: hit.window, initialRoot: hit.root, initialInput: hit.input,
                                    prompt: prompt, autoSend: autoSend, windowMode: windowMode, sessionAnchor: sessionAnchor, shortAnchor: shortAnchor, start: start)
    res["windowCreateMethod"] = created.method
    return res
}

private func runSessionRead(_ req: [String: Any]) -> [String: Any] {
    let start = Date()
    let bundleId = (req["bundleId"] as? String) ?? ""
    let appPath = (req["appPath"] as? String) ?? ""
    let sessionAnchor = (req["sessionAnchor"] as? String) ?? ""
    let shortAnchor = (req["shortAnchor"] as? String) ?? ""
    let expectedWindowHandle = (req["windowHandle"] as? String) ?? ""
    let requireDualCheck = (req["requireDualCheck"] as? Bool) ?? true
    let maxBlocks = max(5, min((req["maxBlocks"] as? Int) ?? 24, 120))
    let allowPrimaryFallback = (req["allowPrimaryFallback"] as? Bool) ?? false
    let anchors = [sessionAnchor, shortAnchor].filter { !$0.isEmpty }

    guard AXIsProcessTrusted() else {
        return ["ok": false, "needsAccessibility": true, "errorCode": "needs_accessibility", "error": "尚未获得 macOS 辅助功能权限"]
    }
    guard !anchors.isEmpty || !expectedWindowHandle.isEmpty else {
        return ["ok": false, "errorCode": "missing_anchor", "error": "sessionAnchor/shortAnchor 不能为空"]
    }
    guard let app = findRunningApp(bundleId: bundleId, appPath: appPath) else {
        let missing = classifyMissingWindowError(expectedHandle: expectedWindowHandle)
        return ["ok": false, "errorCode": missing.errorCode, "windowDetached": missing.windowDetached, "windowLost": true,
                "abortedSafely": true, "error": "目标桌面 GUI 客户端当前未运行"]
    }

    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    enableAppAccessibility(axApp)
    Thread.sleep(forTimeInterval: 0.2)

    var targetWindow: AXUIElement?
    var usedFallback = false
    if !expectedWindowHandle.isEmpty {
        if let byHandle = findWindowByHandle(axApp, pid: app.processIdentifier, handle: expectedWindowHandle) {
            targetWindow = byHandle
        } else {
            let missing = classifyMissingWindowError(expectedHandle: expectedWindowHandle)
            return [
                "ok": false, "errorCode": missing.errorCode, "windowDetached": missing.windowDetached,
                "windowLost": missing.windowLost, "abortedSafely": true, "windowHandle": expectedWindowHandle,
                "error": "绑定窗口句柄 \(expectedWindowHandle) 已意外关闭（window_detached），已安全中止回读",
            ]
        }
    } else {
        let matches = windowsMatchingAnyAnchor(axApp, anchors: anchors)
        if matches.count > 1 {
            return ["ok": false, "errorCode": "window_ambiguous", "error": "匹配到多个包含锚点的窗口，暂停自动读取以防串话"]
        }
        if let w = matches.first {
            targetWindow = w
        } else if allowPrimaryFallback, let p = pickPrimaryChatRootForSession(axApp) {
            targetWindow = p.window
            usedFallback = true
        } else {
            let missing = classifyMissingWindowError(expectedHandle: "")
            return ["ok": false, "errorCode": missing.errorCode, "windowDetached": missing.windowDetached, "windowLost": true,
                    "error": "未找到包含会话锚点的窗口（可能已被关闭）"]
        }
    }

    guard let w = targetWindow else {
        let missing = classifyMissingWindowError(expectedHandle: expectedWindowHandle)
        return ["ok": false, "errorCode": missing.errorCode, "windowDetached": missing.windowDetached, "windowLost": true, "error": "目标窗口不可用"]
    }
    let actualHandle = windowHandleForElement(w, pid: app.processIdentifier)
    let winTitle = axString(w, kAXTitleAttribute)
    var nodes = 0
    let root = findWebAreaBroad(in: w, depth: 0, nodes: &nodes) ?? w
    let texts = extractWebTexts(in: root)

    if requireDualCheck && !usedFallback {
        let dual = verifyDualWindowBinding(
            expectedHandle: expectedWindowHandle,
            actualHandle: actualHandle,
            expectedAnchors: anchors,
            windowTitle: winTitle,
            texts: texts
        )
        if !dual.ok {
            return [
                "ok": false, "errorCode": dual.errorCode ?? "session_anchor_mismatch",
                "crossTalkBlocked": true, "abortedSafely": true, "windowHandle": actualHandle,
                "error": dual.error ?? "回读双校验失败，已拦截潜在串台",
            ]
        }
    }

    // 只取锚点用户消息之后的文本（锚点已被虚拟化滚出时，仅在显式允许的主窗口串行兜底或同窗口内取尾部）
    var replyBlocks: [String] = []
    if let anchorIdx = texts.lastIndex(where: { line in anchors.contains(where: { line.contains($0) }) }) {
        replyBlocks = Array(texts[(anchorIdx + 1)...])
    } else {
        replyBlocks = texts
    }
    let tail = Array(replyBlocks.suffix(maxBlocks * 3))
    let joined = tail.joined(separator: "\n")
    return [
        "ok": true, "text": joined, "streamingActive": isStreamingActive(in: root),
        "blockCount": tail.count, "windowTitle": winTitle, "windowHandle": actualHandle,
        "anchorText": sessionAnchor, "shortAnchor": shortAnchor, "dualVerified": !usedFallback,
        "usedFallback": usedFallback,
        "latencyMs": Int(Date().timeIntervalSince(start) * 1000),
    ]
}

private func runSelfTest() -> Bool {
    var allOk = true
    func check(_ cond: Bool, _ name: String) {
        if !cond { allOk = false }
        FileHandle.standardError.write("[session-selftest] \(cond ? "PASS" : "FAIL") \(name)\n".data(using: .utf8)!)
    }
    let ph = "尽管问，或做个任务..."
    check(sessionComposerSnapshotIsEmpty(value: ph, placeholderAttr: ph, desc: "", classes: "composer"), "占位符视为空输入")
    check(sessionComposerSnapshotIsEmpty(value: ph, placeholderAttr: "", desc: ph, classes: "editor is-empty"), "is-empty 假写入视为空")
    let anchor = "PS-RUN:task_a:run_01:0123456789ab"
    let prompt = "[\(anchor)]\n\n【ProjectShow 派工】测试正文"
    check(sessionComposerContainsPrompt(value: prompt, placeholderAttr: "", desc: ph, classes: "editor", prompt: prompt), "含锚点 prompt 校验通过")
    check(!sessionComposerContainsPrompt(value: prompt, placeholderAttr: "", desc: ph, classes: "editor is-empty", prompt: prompt), "is-empty 下拒绝误判注入成功")
    check(isStopButtonLabel(title: "", desc: "停止生成") && !isStopButtonLabel(title: "发送", desc: ""), "停止与发送按钮区分")
    check(sessionAxSendGate(autoSend: false, promptSentConfirmed: false).delivery == "ax_pasted_only", "autoSend=false 仅粘贴门禁")
    check(sessionAxSendGate(autoSend: true, promptSentConfirmed: false).ok == false, "未确认发出返回 ok=false")
    check(sessionAxSendGate(autoSend: true, promptSentConfirmed: true).delivery == "ax_sent_pending_reply", "确认发出返回 ax_sent_pending_reply")
    let boundNewChat = [MenuShortcutBinding(key: "n", cmd: true, shift: false)]
    check(!isPlainCmdShortcutUnbound(char: "N", shift: false, bindings: boundNewChat), "⌘N 被绑定时不发送快捷键防劫持")
    check(isPlainCmdShortcutUnbound(char: "N", shift: true, bindings: boundNewChat), "⌘N 被绑定不影响未占用的 ⌘⇧N")
    check(newWindowMenuScore(title: "New Window…") == 100 && newWindowMenuScore(title: "新窗口") == 100, "New Window 菜单识别")
    check(newWindowMenuScore(title: "新聊天") == 0 && newWindowMenuScore(title: "发起新对话") == 0, "新聊天菜单不误判为独立新窗口")
    let shortTag = "[PS:#tsk_101-run_01]"
    check(verifyDualWindowBinding(expectedHandle: "axwin:1:100", actualHandle: "axwin:1:100", expectedAnchors: [shortTag], windowTitle: "Chat", texts: ["\(shortTag) 开始执行"]).ok, "句柄与短锚点双校验通过")
    check(verifyDualWindowBinding(expectedHandle: "axwin:1:100", actualHandle: "axwin:1:200", expectedAnchors: [shortTag], windowTitle: "Chat", texts: ["\(shortTag) 开始执行"]).errorCode == "window_handle_mismatch", "窗口句柄不匹配拦截串台")
    check(verifyDualWindowBinding(expectedHandle: "axwin:1:100", actualHandle: "axwin:1:100", expectedAnchors: [shortTag], windowTitle: "Chat", texts: ["[PS:#tsk_other-run_02] 别的任务"]).errorCode == "session_anchor_mismatch", "短锚点不匹配拦截串台")
    check(classifyMissingWindowError(expectedHandle: "axwin:1:100").errorCode == "window_detached", "已绑定窗口丢失标记 window_detached")
    check(classifyMissingWindowError(expectedHandle: "").errorCode == "window_not_found", "未绑定句柄兼容 window_not_found")
    return allOk
}

/// 只读诊断探针：只查询窗口与输入框是否存在，绝不点击、不发送按键、不写剪贴板或输入框
private func runSessionProbe(_ req: [String: Any]) -> [String: Any] {
    let start = Date()
    let bundleId = (req["bundleId"] as? String) ?? ""
    let appPath = (req["appPath"] as? String) ?? ""
    let anchor = (req["sessionAnchor"] as? String) ?? ""
    guard AXIsProcessTrusted() else {
        return ["ok": false, "trusted": false, "needsAccessibility": true, "error": "AX 权限未授予"]
    }
    guard let app = findRunningApp(bundleId: bundleId, appPath: appPath) else {
        return ["ok": true, "trusted": true, "running": false, "windowCount": 0, "found": false, "error": "目标应用未运行"]
    }
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    enableAppAccessibility(axApp)
    Thread.sleep(forTimeInterval: 0.15)
    let wins = nonDialogWindows(axApp)
    var foundHit: (window: AXUIElement, root: AXUIElement, input: AXUIElement)? = nil
    if !anchor.isEmpty {
        let m = windowsMatchingAnchor(axApp, anchor: anchor)
        if m.count == 1 { foundHit = chatRootInWindow(m[0]) }
    } else {
        foundHit = pickPrimaryChatRootForSession(axApp)
    }
    var out: [String: Any] = [
        "ok": true, "trusted": true, "running": true, "pid": Int(app.processIdentifier),
        "windowCount": wins.count, "found": foundHit != nil,
        "elapsedMs": Int(Date().timeIntervalSince(start) * 1000),
    ]
    if let hit = foundHit {
        out["windowTitle"] = axString(hit.window, kAXTitleAttribute)
        out["inputRole"] = axString(hit.input, kAXRoleAttribute)
        out["inputDesc"] = axString(hit.input, kAXDescriptionAttribute)
        out["inputPlaceholder"] = axString(hit.input, "AXPlaceholderValue")
        out["inputSettable"] = axSettable(hit.input, kAXValueAttribute)
        out["hasSendButton"] = findSendButton(in: hit.root) != nil
        out["streamingActive"] = isStreamingActive(in: hit.root)
    }
    return out
}

@main
struct AxSessionBridgeMain {
    static func main() {
        let args = CommandLine.arguments
        if args.contains("--selftest") {
            exit(runSelfTest() ? 0 : 1)
        }
        if args.contains("--session-probe") {
            writeJsonOut(runSessionProbe(readStdinJson()))
            exit(0)
        }
        if args.contains("--session-check") {
            writeJsonOut(runSessionCheck())
            exit(0)
        }
        if args.contains("--session-chat") {
            writeJsonOut(runSessionChat(readStdinJson()))
            exit(0)
        }
        if args.contains("--session-read") {
            writeJsonOut(runSessionRead(readStdinJson()))
            exit(0)
        }
        writeJsonOut(["ok": false, "error": "未知子命令（支持 --selftest / --session-check / --session-chat / --session-read）"])
        exit(0)
    }
}
