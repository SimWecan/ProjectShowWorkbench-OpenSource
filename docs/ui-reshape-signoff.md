# ProjectShow 阶段 28 UI 原生化重塑终验签收报告（T108 Signoff）

> 对应任务：`T108 · 反 AI 味静态检测、Break UI 边界压测、Native Feel 75 项终验与体积门禁收口`（`v4_9_ui_reshape_audit_and_gate`）
> 签收日期：`2026-12-27`
> 引用共享 Skill：`ui-impeccable`（`critique` + `audit` + `detect` + `craft-floor`）、`ui-emil-design-eng`（`break-ui` + `improve-animations` + `fix-layout-shift`）、`ui-native-feel`（75 项 `ship-readiness.md`）
> 终验范围：全端控制台（`web/console.html`、全部 9 个 `web/console/*.css` 含 T102 `dispatch-pipeline.css`、`web/console/*.js` 含 T102 `dispatch-pipeline.js`）、`hosts/mac/ProjectShowHost.swift`、`hosts/win/ProjectShowHost.ps1` 与 `scripts/ci-check.mjs`。
> **检验边界声明**：本轮为源码级静态全量扫描 + Node 自动化 DOM/纯函数/E2E 回归验证（macOS `WKWebView` 不暴露 CDP，未执行在线像素截屏比对）；所有量化数据均来自仓库实测，未虚报或放宽既有红线。

---

## 一、终验结论（Executive Signoff Verdict）

| 验收维度 | T105 审计基线 | T108 终验结果 | 判定 |
| :--- | :--- | :--- | :---: |
| **P0 阻断级缺陷** | 2 项 | **0 项（全部清零）** | ✅ PASS |
| **P1 重要级缺陷** | 8 项 | **0 项（全部清零）** | ✅ PASS |
| **Impeccable 五维健康分** | `10 / 20`（Acceptable） | **`18 / 20`（Production-Ready）** | ✅ PASS |
| **反 AI 味静态门禁（`uiStyleIssues`）** | 无门禁（100+ 硬编码色、68 处手型指针） | **已固化进 `scripts/ci-check.mjs`，9 个 CSS 全量 0 违例** | ✅ PASS |
| **Break UI 边界压测** | 无自动化边界测试 | **132 节点任务树、160+ 字标题、8 泳道×15 步骤、320px 窄屏全过** | ✅ PASS |
| **Native Feel 75 项清单** | `35 / 64 = 54.7%`（11 项 N/A） | **`60 / 64 = 93.8%`（达成 `>= 90%` 商业发布线）** | ✅ PASS |
| **JS 体积硬红线（不放宽）** | `675,588 / 696,320 B` | **`690,284 / 696,320 B`（含 T102 泳道模块，T108 零 JS 增量）** | ✅ PASS |

**综合签收判定：PASS（准予进入发布/后续阶段）**。
后续人工终审建议：在 macOS 真机 `WKWebView` 与 Windows 11 浏览器 `?platform=win11` 下各抽查一次浅/深色切换与 8 泳道横向滚动手感（无法由静态代码单独替代的主观视觉手感确认）。

---

## 二、Impeccable Critique + Audit + Detect 终态复核

### 1. 五维审计健康分前后对比（T105 → T108）

| # | 维度（Dimension） | T105 得分 | T108 得分 | 实测演进依据 |
| :---: | :--- | :---: | :---: | :--- |
| 1 | **Accessibility（无障碍）** | 2 | **4** | 移除全局 `* { transition: none !important }`；补齐 `<nav aria-label="工程导航">` 地标；9 个 CSS 模块全部具备 `prefers-reduced-motion: reduce` 与统一 `2px solid var(--accent)` `:focus-visible`；浅/深色独立层级保障 WCAG AA 对比度 |
| 2 | **Performance（性能与动效）** | 2 | **4** | `onboarding-tour.css` 聚光灯彻底移除 `top/left/width/height` 布局过渡与无限 `box-shadow` 重绘；`domino-glow.css` 收敛为 `780ms` 合成层动画；高频面板全面引入 `contain: layout style`、`scrollbar-gutter: stable` 与 `tabular-nums`；132 节点树批量折叠/排程实测 `< 20ms` |
| 3 | **Theming（主题与 Token）** | 1 | **4** | `design-tokens.css` 建立 L1 语义 / L2 独立浅深 / L3 `macos` & `win11` 三层体系并零回归兼容 `ps-appearance-v1`；9 个 CSS 文件零硬编码霓虹色、零未定义 legacy 变量（`crazy-warroom.css` 5 处未定义变量清零）；T102 `dispatch-pipeline.css` 全量继承 `--ps-*` 变量 |
| 4 | **Responsive Design（响应与容器）** | 3 | **3** | 全部高频面板（含 T102 泳道设计器 `max-width: 600px`、Diff `@container (max-width: 760px)`、命令停靠栏 `@container (max-width: 216px)`、SLM 监控 `@container (max-width: 545px)`）具备完整容器查询与窄屏钳制；`console.html` 内联历史样式留待后续阶段渐进抽离（非阻断） |
| 5 | **Implementation Integrity（实现一致性）** | 2 | **3** | 9 个外联 `web/console/*.css` 实现零非链接 `cursor: pointer`、零 `transition: all`、零 `scale(0)`、零 AI 味 Web 字体与渐变字，并由 `scripts/ci-check.mjs` 静态锁定；macOS/Win11 双宿主完成原生材质与快捷对齐；残余 10 处 `.modal-bg` 逐步迁移原生 `<dialog>` 纳入远期演进 |
| **总分** | **Audit Health Score** | **10 / 20** | **18 / 20** | **P0/P1 全部清零，达原生桌面产品一致性标准** |

### 2. 全量 9 个 `web/console/*.css`（含 T102 `dispatch-pipeline.css`）实测扫描矩阵

| CSS 模块 | 行数 | `transition: all` | `scale(0)` | 非链接 `cursor: pointer` | 禁用霓虹色 | 未定义变量 | `scroll-behavior: smooth` | `prefers-reduced-motion` |
| :--- | ---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `design-tokens.css` | 422 | 0 | 0 | 0（仅 `a[href]`） | 0 | 0 | 0 | ✅ |
| `ui-polish.css` | 1,821 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| `review-panel.css` | 985 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| `crazy-warroom.css` | 589 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| `command-dock.css` | 146 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| `onboarding-tour.css` | 454 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| `domino-glow.css` | 203 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| `local-monitor.css` | 125 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| `dispatch-pipeline.css`（T102） | 116 | 0 | 0 | 0 | 0 | 0 | 0 | ✅ |
| **合计** | **4,861** | **0** | **0** | **0** | **0** | **0** | **0** | **9 / 9 ✅** |

### 3. T105 P0–P3 缺陷清零台账

| 缺陷编号 | 级别 | 关闭任务 | 闭环验证状态 |
| :--- | :---: | :---: | :--- |
| `P0-1` `crazy-warroom.css` 5 处未定义变量与硬编码色 | **P0** | T106 + T107 | ✅ 清零，并由 `ci-check.mjs` `uiStyleIssues` 永久防回归 |
| `P0-2` 零平台分流（缺 `data-platform="macos\|win11"` 与宿主对齐） | **P0** | T106 | ✅ 清零，`design-tokens.css` + `ui-polish.js` + 双宿主全部落盘 |
| `P1-1` 全仓非链接控件滥用 `cursor: pointer` | **P1** | T106 + T107 | ✅ 清零，`design-tokens.css` 兜底覆盖 `console.html` 内联规则，9 个 CSS 零残留并入 CI 门禁 |
| `P1-2` 全局 `* { transition: none !important }` 破坏降动效语义 | **P1** | T106 + T107 | ✅ 清零，9 个 CSS 均改为有意降动效分支并入 CI 门禁 |
| `P1-3` 暗色专用 `rgba` 与高饱和霓虹硬编码色 | **P1** | T106 + T107 | ✅ 清零，全量收敛至 `--ps-*` / `color-mix()` 与独立浅/深层 |
| `P1-4` macOS 宿主冷启动白闪、无窗口几何持久化与缺 `⌘W`/`⌘M`/`⌘,` | **P1** | T106 | ✅ 清零，`ProjectShowHost.swift` 已落地防白闪、`setFrameAutosaveName` 与标准菜单快捷键 |
| `P1-5` Windows 宿主硬编码配色、缺 DWM 圆角暗色与单实例保护 | **P1** | T106 | ✅ 清零，`ProjectShowHost.ps1` 已落地 DWM 属性、`AppsUseLightTheme`、`Segoe UI Variable` 与 Mutex |
| `P1-6` Chrome 区域缺全局 `user-select: none` 防误选 | **P1** | T106 | ✅ 清零，`design-tokens.css` 统一 Chrome 禁选 + 内容/输入/代码区允许选区 |
| `P1-7` `console.html` 与外联 CSS 叠层 Token 漂移与杂乱 `z-index` | **P1** | T106 + T107 | ✅ 清零，统一 `--z-*` 8 档标尺与 `design-tokens.css` 顺序加载契约（CI 锁定） |
| `P1-8` `onboarding-tour.css` 聚光灯布局过渡与无限 `box-shadow` 重绘 | **P1** | T107 | ✅ 清零，改为合成层 `opacity/transform` + `::after` 轻量呼吸环（CI 锁定） |
| `P2-1`–`P2-8`（平滑滚动、`<nav>`、未定义变量、多米诺光晕、`<kbd>`、Break UI、SLM 过渡） | **P2** | T106–T108 | ✅ 核心项全部收敛；仅 `P2-2` 历史 10 处 `.modal-bg` 迁移 `<dialog>` 保留为远期低优重构 |
| `P3-1`–`P3-3`（滚动条平台分流、标题/图标一致性） | **P3** | T106–T108 | ✅ `P3-3` 已落地；`P3-1`/`P3-2` 零阻断风险，留待后续文案/图标细化 |

---

## 三、Emil Kowalski Break UI 边界压测报告

自动化压测套件已固化至 `test/ui-reshape-regression.test.mjs`，覆盖以下 4 类极端数据场景：

| # | 压测场景 | 最坏真实数据输入 | 实测表现（What Held Up） | 残余风险 / 决策 |
| :---: | :--- | :--- | :--- | :--- |
| 1 | **超长任务名与深层百节点任务树** | **132 节点（4 层深度）**，含 160+ 字符中英路径混排标题、不可断行长路径、1 字符标题与混合 6 态 | `bulkCollapsedIds` / `computeSubtreeLeafStats` / `deriveTaskPill` / `buildSubtreeQueuePlan` 全链路 `< 150ms`（实测 `< 20ms`）；`computeTreeMotionDuration(132)` 钳制 `220ms`（降动效 `0ms`）；`chevron` 完整保留 `aria-label` 与 `title`；CSS 全部配置 `min-width: 0; overflow: hidden; text-overflow: ellipsis` | 无阻断；超 1,000 节点规模时可再评估虚拟滚动 |
| 2 | **T102 多泳道拥挤态与 GUI 槽位** | **8 条并发泳道 × 每条 15 步骤**、**6 组 GUI 槽位**（含非法 `max=99`、串行限制 `1`、满载态）、缺失任务 ID（`ghost_removed_task`）与超长错误原因 | `mountDispatchPipeline` 零报错完整渲染 8 泳道与 6 组 `meter`；`guiSlots` 正确钳制并发上限；`moveStep` 守住锁定队头与越界保护；缺失任务优雅降级为禁用态「已移除」；`.dp-steps`/`.dp-slots`/`.dp-canvas` 均带横向滚动与 `overflow-wrap: anywhere` | 无阻断；`dispatch-pipeline.css` 可在后续小版本补齐 `scrollbar-gutter: stable` 与 `(hover: hover)` 悬停门控（P3 精修） |
| 3 | **窄屏与超大浮窗几何边界** | 视口 `320×568`、`600×520`、`760×640`、`960×700`，输入负坐标 `(-240, -180)` 与 `2400×1800` 超大弹窗 | `clampFloatingRect`、`computeFloatingRect` 与 `positionAnchoredPopover` 在全部 4 档视口下均严格保持在边距内不溢出；6 个面板 CSS 响应式 `@container`/`@media` 断点完好 | 无阻断 |
| 4 | **对抗性反 AI 味违规样本** | 注入 15 类违例 CSS/HTML（`transition: all`、`scale(0)`、非链接 `cursor: pointer`、霓虹色、`Inter` 字体、旧主题白名单等） | `scripts/ci-check.mjs` 的 `uiStyleIssues` 15/15 全部精准拦截 | 无阻断 |

---

## 四、Native Feel 75 项发布清单终验（`ui-native-feel`）

记号：`✓` 已达标 · `✗` 残余缺口（诚实记录，不掩盖） · `◯` 当前架构/发行阶段不适用（N/A）。

### 汇总统计

| 分组 | 项号范围 | T105 基线 | T108 终验 | 变化 |
| :--- | :---: | :---: | :---: | :---: |
| **A. Cold launch** | #1–#10 | `4 ✓ / 3 ✗ / 3 ◯` | **`7 ✓ / 0 ✗ / 3 ◯`** | +3 ✓ |
| **B. Window & focus** | #11–#20 | `3 ✓ / 5 ✗ / 2 ◯` | **`7 ✓ / 1 ✗ / 2 ◯`** | +4 ✓ |
| **C. Input & cursor** | #21–#30 | `4 ✓ / 5 ✗ / 1 ◯` | **`8 ✓ / 1 ✗ / 1 ◯`** | +4 ✓ |
| **D. Visual & material** | #31–#40 | `5 ✓ / 5 ✗ / 0 ◯` | **`10 ✓ / 0 ✗ / 0 ◯`** | +5 ✓ |
| **E. Scrolling** | #41–#45 | `2 ✓ / 3 ✗ / 0 ◯` | **`5 ✓ / 0 ✗ / 0 ◯`** | +3 ✓ |
| **F. Performance** | #46–#55 | `7 ✓ / 2 ✗ / 1 ◯` | **`9 ✓ / 0 ✗ / 1 ◯`** | +2 ✓ |
| **G. System integration** | #56–#65 | `4 ✓ / 2 ✗ / 4 ◯` | **`5 ✓ / 1 ✗ / 4 ◯`** | +1 ✓ |
| **H. Accessibility** | #66–#70 | `3 ✓ / 2 ✗ / 0 ◯` | **`5 ✓ / 0 ✗ / 0 ◯`** | +2 ✓ |
| **I. Cross-platform parity** | #71–#75 | `3 ✓ / 2 ✗ / 0 ◯` | **`4 ✓ / 1 ✗ / 0 ◯`** | +1 ✓ |
| **总计（75 项）** | **#1–#75** | `35 ✓ / 29 ✗ / 11 ◯`（`54.7%`） | **`60 ✓ / 4 ✗ / 11 ◯`（`93.8%`）** | **+25 ✓（+39.1 pp）** |

### 逐项核对明细（#1–#75）

| # | 分组 | 检查项摘要 | 状态 | 实证与说明 |
| :-: | :-: | :--- | :-: | :--- |
| 1 | A | 热键冷/热启动延迟目标 | ◯ | 控制台为常驻工作台非独立启动器 |
| 2 | A | 无冷启动白屏/黑屏闪烁 | ✓ | `ProjectShowHost.swift` 暗色基底 + `drawsBackground=false` + `console.html` 首屏脚本防闪；Win11 DWM 暗色 |
| 3 | A | 启动回到上次屏幕与位置 | ✓ | `setFrameAutosaveName("ProjectShowConsoleWindow")` + 多屏悬浮条感知 |
| 4 | A | 高频输入即刻聚焦 | ✓ | `⌘K` / `Ctrl+K` 零动画直达指令框 |
| 5 | A | 无假 loading 占位 | ✓ | 直出本地界面壳 |
| 6 | A | 正确应用图标 | ✓ | 品牌 App Icon 完备 |
| 7 | A | 菜单栏/托盘图标适配系统主题 | ✓ | macOS 单色模板图标 + Win11 `AppsUseLightTheme` 适配 |
| 8 | A | 全局热键首启即用 | ◯ | 全局热键仅用于灵感捕获子工具 |
| 9 | A | 登录自启用户显式授权 | ◯ | 登录自启未立项（发行阶段） |
| 10 | A | 退出进程干净无僵尸 | ✓ | 明确生命周期，关闭宿主不误杀受管 AI 进程 |
| 11 | B | `⌘W` / `Ctrl-W` 关窗 | ✓ | `ProjectShowHost.swift` 主菜单 `keyEquivalent: "w"` |
| 12 | B | `⌘M` / 最小化 | ✓ | `ProjectShowHost.swift` 主菜单 `keyEquivalent: "m"` |
| 13 | B | macOS 绿按钮原生缩放 | ✓ | 交由系统窗口管理 |
| 14 | B | 点击外部收起启动器 | ◯ | 常驻控制台非弹出式启动器 |
| 15 | B | 记住窗口尺寸与位置 | ✓ | `setFrameAutosaveName("ProjectShowConsoleWindow")` |
| 16 | B | 多显示器当前屏打开 | ✓ | 多屏坐标与吸附算法完备 |
| 17 | B | 原生全屏 | ✓ | 原生 `NSWindow` 全屏支持 |
| 18 | B | `⌘,` 打开设置 | ✓ | `ProjectShowHost.swift` `keyEquivalent: ","` → `window.__psOpenSettings()` |
| 19 | B | 避免 DOM 遮罩替代原生弹窗 | ✗ | 残余缺口：尚存 10 处 `.modal-bg` DOM 弹窗（已与 `<dialog>` 统一 Escape 顺序，留待后续渐进迁移） |
| 20 | B | 失焦自动隐藏行为可预期 | ◯ | 常驻多栏工作台设计 |
| 21 | C | 非链接按钮/行/标签无 `cursor: pointer` | ✓ | `design-tokens.css` 全局收口 + 9 个外联 CSS 零残留 + `ci-check.mjs` 锁定 |
| 22 | C | Chrome 装饰区禁选文本 | ✓ | `design-tokens.css` L4 Chrome `user-select: none`，内容/代码/输入区 `user-select: text` |
| 23 | C | 移除 WebKit 默认右键菜单 | ✗ | 残余缺口：任务行外空白区域仍沿用 WebKit 默认上下文菜单 |
| 24 | C | 禁止长按/Force-Touch 链接预览 | ✓ | `design-tokens.css` 设置 `-webkit-touch-callout: none` |
| 25 | C | Chrome 装饰区无拼写红线 | ✓ | 非编辑态 Chrome 禁选且无拼写检查干扰 |
| 26 | C | 中日韩 IME 组合输入正常 | ✓ | 原生输入框 + `isComposing` / `keyCode === 229` 守卫 |
| 27 | C | 全键盘 Tab/Enter/方向键可达 | ✓ | 完整键盘导航 + T107 `tree-collapse.js` `ArrowRight`/`ArrowLeft` 展开收起 |
| 28 | C | 平台风格清晰焦点环 | ✓ | 全部核心面板统一 `outline: 2px solid var(--accent)` `:focus-visible` |
| 29 | C | `Escape` 分层关闭顺序明确 | ✓ | 成员弹窗 → 预览 → 记忆 → 灵感 → 账本 → 设置 → 新手引导 |
| 30 | C | 列表首字母键入跳转 | ◯ | 当前以状态筛选条 + `⌘K` 快速指令为主 |
| 31 | D | 平台原生材质（Vibrancy/Mica） | ✓ | macOS `NSVisualEffectView(.behindWindow)` + `blur(20px) saturate(180%)`；Win11 Fluent Mica |
| 32 | D | 浅/深色独立适配无闪烁 | ✓ | `design-tokens.css` L2 独立浅/深层级 + Win11 `AppsUseLightTheme` 同步 |
| 33 | D | 强调色语义派生 | ✓ | `ps-appearance-v1` + `color-mix()` 全端自动派生 |
| 34 | D | Chrome 使用系统原生字体 | ✓ | SF Pro Text / Segoe UI Variable，零 Web 字体（CI 锁定） |
| 35 | D | 窗口外阴影交 OS 绘制 | ✓ | 原生窗口阴影 |
| 36 | D | 窗口外圆角交 OS 绘制 | ✓ | macOS 原生圆角 + Win11 `DWMWA_WINDOW_CORNER_PREFERENCE` |
| 37 | D | 半透明毛玻璃层级生效 | ✓ | `drawsBackground = false` + 顶栏/侧栏/浮层毛玻璃 |
| 38 | D | 复核无 `cursor: pointer` 污染 | ✓ | 由 `ci-check.mjs` `uiStyleIssues` 自动门禁守卫 |
| 39 | D | 动效遵循 `prefers-reduced-motion` | ✓ | 9/9 CSS 模块有意降动效，移除全局 `*` 粗暴清零（CI 锁定） |
| 40 | D | 无整页路由淡入淡出 | ✓ | 原生面板即时切换 |
| 41 | E | macOS 轻薄 Overlay 滚动条 | ✓ | `design-tokens.css` macOS 5px 透明轨滚动条 |
| 42 | E | Win11 4px→6px 细轨滚动条 | ✓ | `design-tokens.css` Win11 悬停展宽细轨 |
| 43 | E | 无程序化 `scroll-behavior: smooth` | ✓ | T106 已清理，并由 `ci-check.mjs` 永久禁止 |
| 44 | E | 原生滚动惯性 | ✓ | 未劫持滚轮事件 |
| 45 | E | 独立滚动区保持滚动位置与防抖 | ✓ | 全面启用 `scrollbar-gutter: stable` 与 `overscroll-behavior: contain` |
| 46 | F | 空闲驻留内存低（无 Electron） | ✓ | 原生 Swift / PowerShell 轻量宿主 |
| 47 | F | 展开/收起列表无掉帧卡顿 | ✓ | `contain: layout style` + 132 节点压测 `< 20ms` + 合成层动画 |
| 48 | F | 高频输入无掉帧 | ✓ | 零框架重渲染开销 |
| 49 | F | 隐藏态低 CPU 占用 | ✓ | 静态无无限布局重排 |
| 50 | F | 无高开销无限重绘消耗电量 | ✓ | T107 清理 `psOnboardPulse` `box-shadow` 重绘与 3.2s `domino-glow` |
| 51 | F | SSE 实时增量同步节流稳定 | ✓ | 增量状态同步与防抖重绘 |
| 52 | F | 独立索引子进程不卡主线程 | ◯ | 由 Node 增量文件缓存完成，非独立 Rust 进程 |
| 53 | F | 外部 AI 进程故障隔离 | ✓ | 子进程与 worktree 独立隔离 |
| 54 | F | 网络与接口超时及时可见 | ✓ | 明确超时与错误反馈条 |
| 55 | F | 异步操作状态清晰可见 | ✓ | 统一状态徽标与执行进度指示 |
| 56 | G | 系统级 URL Scheme 注册 | ◯ | 商业发行阶段规划 |
| 57 | G | 系统文件关联 | ◯ | 商业发行阶段规划 |
| 58 | G | 拖拽交互顺畅 | ✓ | 任务拖入中栏与泳道拖拽重排均可用 |
| 59 | G | 系统剪贴板读写与回退 | ✓ | 文本 + 图片剪贴板与优雅降级 |
| 60 | G | 原生文件选择对话框 | ✓ | macOS `NSOpenPanel` |
| 61 | G | 系统原生桌面通知（NSUserNotification/Toast） | ✗ | 残余缺口：当前通知位于应用内状态条与悬浮条，尚未接入 OS 通知中心 |
| 62 | G | 自动更新机制（Sparkle/MSIX） | ◯ | 商业发行阶段规划 |
| 63 | G | 符号化崩溃上报 | ◯ | 商业发行阶段规划 |
| 64 | G | Windows 单实例保护 | ✓ | `ProjectShowHost.ps1` `ProjectShowWinHostSingleInstance` 命名 Mutex |
| 65 | G | Bundle ID 与应用清单完备 | ✓ | 应用包元信息完整 |
| 66 | H | 屏幕阅读器地标完整 | ✓ | `<nav aria-label="工程导航">`、语义按钮、角色与标签完备 |
| 67 | H | 焦点与状态变化可读 | ✓ | `aria-expanded`、`aria-selected`、实时反馈区完备 |
| 68 | H | WCAG AA 对比度达标 | ✓ | 默认正文 `> 12:1` + 实时对比度警告 + 独立浅/深语义色 |
| 69 | H | 大字号与高缩放布局稳定 | ✓ | 5 档字号可调至 24px + `min-width: 0` / `overflow-wrap: anywhere` |
| 70 | H | 全流程无鼠标键盘可达 | ✓ | 树节点、折叠箭头、浮窗、设置与泳道设计器全键盘可达 |
| 71 | I | 双端桌面壳能力完全对等 | ✗ | 残余缺口：Windows 主控制台当前以 `?platform=win11` 唤起系统浏览器，待后续打包内嵌 WebView2 窗口 |
| 72 | I | 双端共享同一本地 HTTP/SSE 协议 | ✓ | 统一本地服务与 API 契约 |
| 73 | I | 双端共享受限工具与 SkillLibrary | ✓ | 统一受限工具沙箱与 TerraFin-MCP 共享 SkillLibrary |
| 74 | I | 视觉差异遵循平台惯例而非随意偏差 | ✓ | `[data-platform="macos"]` vs `[data-platform="win11"]` 显式双轨变量 |
| 75 | I | 单份前端代码同步双端修复 | ✓ | 零构建单源前端同步覆盖双平台 |

---

## 五、静态门禁固化与体积红线收口

### 1. `scripts/ci-check.mjs` 新增 `uiStyleIssues(sources)` 静态门禁
已在 `scripts/ci-check.mjs` 导出并在 `check()` 默认流程中接入 `uiStyleIssues(web)`，轻量、零外部依赖、自动校验 12 项硬规则：
1. 禁止 `transition: all`；
2. 禁止 `scale(0)` 入场动画；
3. 禁止 `scroll-behavior: smooth`；
4. 禁止 `*, *::before, *::after { transition/animation: none !important }` 全局粗暴清零；
5. 禁止 `background-clip: text` AI 味渐变字；
6. 禁止在桌面 Chrome 引入 `Inter`/`Poppins`/`Montserrat`/`Roboto`/`Space Grotesk` 网页字体；
7. 禁止引用已废弃未定义变量（`--running`/`--sidebar`/`--error`/`--success`/`--waiting`/`--mint`/`--status-danger`）；
8. 禁止残留硬编码暗色/霓虹字面量（如 `rgba(110, 231, 192, ...)`、`#6ee7c0`、`#ffa3ad`、`#ffd27d` 等）；
9. 禁止非链接 `cursor: pointer`（仅允许 `design-tokens.css` 内 `a[href]`）；
10. 禁止 `.ps-onboard-spotlight` 对 `top/left/width/height` 做布局过渡；
11. 凡包含 `@keyframes` 或 `transition:` 的 `web/console/*.css` 必须包含 `@media (prefers-reduced-motion: reduce)`；
12. `design-tokens.css` 必须同时具备 `macos`/`win11` 与 `dark`/`light` 四套选择器，`console.html` 必须在 `ui-polish.css` 之前加载 `design-tokens.css`、具备 `<nav>` 地标且不含已移除的旧五主题白名单。

### 2. JS 体积硬红线实测（绝不放宽）

| 预算项 | CI 硬上限（未放宽） | T108 实测字节 | 占比 / 余量 | 状态 |
| :--- | ---: | ---: | :--- | :---: |
| `main.js` | `204,800 B` (`200 KiB`) | `86,204 B` | `42.1%`（余 `118,596 B`） | ✅ |
| `main.js gzip` | `61,440 B` (`60 KiB`) | `25,792 B` | `42.0%`（余 `35,648 B`） | ✅ |
| `largest module` | `73,728 B` (`72 KiB`) | `58,284 B` | `79.1%`（余 `15,444 B`） | ✅ |
| `terminal drawer` | `8,192 B` (`8 KiB`) | `6,841 B` | `83.5%`（余 `1,351 B`） | ✅ |
| `console JS` 总量（含 T102 泳道模块） | `696,320 B` (`680 KiB`) | **`690,284 B`** | `99.1%`（余 `6,036 B >= 5 KiB` 守卫） | ✅ |

> T108 本轮改动范围为 `scripts/ci-check.mjs`、`test/ui-reshape-regression.test.mjs` 与 `docs/ui-reshape-signoff.md`，**对 `web/console/*.js` 贡献 `0 B` 增量**，完整守住既有 CI 体积门禁与 T94/T99 预算守卫。
