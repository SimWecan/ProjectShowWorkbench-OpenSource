# ProjectShow 共享 UI / 原生设计 Skill Library 清单与治理规范

> 对应任务：`T104 · 五大 UI/原生设计 Skill 下载审计与入库 TerraFin-MCP 共享 Skill Library`（`v4_9_shared_skill_library_import`）
> 审计入库日期：`2026-12-27`
> 共享存储位置：TerraFin-MCP `skilllibrary` 分区（供 ProjectShow 及所有接入 TerraFin-MCP 的项目通过 `skill_match` / `skill_read` 按需调用）

## 一、架构与边界原则

1. **共享入库、零仓内冗余**：五个第三方 UI/原生设计 Skill 经隔离下载、去脚本化审计与 commit hash 锁定后，通过 TerraFin-MCP `skill_upload` 统一入库至共享 `SkillLibrary`。ProjectShow 仓库**仅保存本索引清单与契约校验单测，严禁把第三方 Skill 全量源码复制进 ProjectShow 仓库**。
2. **仅保留规范资产、严禁执行未审计脚本**：所有入库包仅保留 `SKILL.md`、`references/`、`checklists/`、`LICENSE`、`NOTICE.md`、`PROVENANCE.json` 及纯声明式 CSS/JSON 规格表；彻底剔除 `.sh`/`.ps1`/`.py`/`.js`/`.ts`/`.cmd`/二进制、HTML 演示页、截图与原始 `.xaml` 导出文件，且全程未执行第三方仓库内任何脚本。
3. **无密钥调用**：客户端使用具备 `skilllibrary` 只读权限的 TerraFin-MCP 分区凭证调用 `skill_match` 与 `skill_read`；本仓库文档与测试严禁写入任何明文 Bearer 凭据。

---

## 二、五大共享 Skill 入库总表

| TerraFin Skill ID | 上游仓库 | 锁定 Commit SHA | 许可证 | 入库文件数 | 核心规范资产 | 对应下游任务 |
| :--- | :--- | :--- | :--- | ---: | :--- | :--- |
| `ui-impeccable` | `pbakaus/impeccable` | `6e7765487e0753ba4ac7fd9cd8af6b6086e7d78a` | Apache-2.0 | 53 | `SKILL.md`、`references/*.md`（含 `init`/`document`/`audit`/`critique`/`craft-floor` 等 49 篇）、`LICENSE`、`NOTICE.md`、`PROVENANCE.json` | T105、T108 |
| `ui-emil-design-eng` | `emilkowalski/skills` | `3ee2f065beba5b627beba0217d79d17b9c2a8423` | MIT | 38 | 聚合导航 `SKILL.md`、`references/ui-cheatsheet.md`、`references/performance-cheatsheet.md`、17 项子技能（`emil-design-eng`/`choreograph`/`improve-animations`/`fix-layout-shift`/`break-ui` 等）、`LICENSE`、`PROVENANCE.json` | T107、T108 |
| `ui-native-feel` | `yetone/native-feel-skill` | `9bd88c6378e1a80a4da165f3ee7bebb761a74945` | MIT | 12 | `SKILL.md`、`checklists/ship-readiness.md`（75 项原生发布清单）、`checklists/decision-tree.md`、`references/01–07`、`LICENSE`、`PROVENANCE.json` | T105、T106、T108 |
| `ui-macos-design` | `ceorkm/macos-design-skill` | `8f528a2364f996cd42f02a10b1b27198a74ca2a3` | Unspecified (attributed to `ceorkm`) | 5 | `SKILL.md`、`references/layout-and-composition.md`、`references/interaction-patterns.md`、`references/visual-design.md`、`PROVENANCE.json` | T106 |
| `ui-win11-fluent` | `Green0408/win11-fluent-ui-skill` | `df85db32b244a6ab15f8d071fd73a28234dd0a23` | MIT | 15 | `SKILL.md`、`references/`（`FLUENT-COMPOSE.md`、`KIT.md`、`WINUI-MOTION-SPEC.md`、`official-values.md/.json`、`fluent2-tokens/controls/motion.css`、微软官方文档快照）、`LICENSE`、`PROVENANCE.json` | T106 |

---

## 三、安全审计摘要与剔除项

- **文件类型审计**：5 个入库包合计 `123` 个纯文本/规范文件，零可执行脚本（无 `.sh`/`.ps1`/`.py`/`.js`/`.mjs`/`.ts`/`.cmd`/`.bat`/二进制），零 NUL 字节。
- **密钥与危险命令审计**：全部 123 个文件经 ProjectShow `scanSecretsInText` 扫描零命中，零 `curl|sh` 或危险命令载荷。
- **专项裁切说明**：
  - `ui-impeccable`：剔除 `skill/scripts/*`、`crates/`、`cli/`、`browser-bundle/`、`extension/`、`vscode/` 及第三方插件脚本，在 `SKILL.md` 顶部显式标注使用内置 **Launcher unavailable** 直读模式（直接读取项目 `PRODUCT.md`/`DESIGN.md` 与 `references/craft-floor.md`）。
  - `ui-emil-design-eng`：将上游 17 项子技能整理至 `references/skills/<sub-skill>/` 并提供统一根 `SKILL.md` 路由表与两份速查表，剔除 `.claude-plugin/` 元数据。
  - `ui-win11-fluent`：仅保留 Markdown 规范、官方数值 `official-values.json` 与纯声明式 CSS token 表（`fluent2-tokens.css`、`fluent2-controls.css`、`fluent2-motion.css`），剔除 `check_ui_conventions.py`、`extract_tokens.py`、`fluent2-motion.js`、`selftest.html`、`fluent2-tool-starter.html`、`tests/*` 与 `raw/*.xaml`。

---

## 四、检索标签、触发场景与 Phase 28 调用矩阵

以下触发规则已注册至 TerraFin-MCP `mcp-server/config/skill-selection.json`，并通过 `test_skill_selection.py` 回归及本机实时 `skill_match` 核验：

| 下游阶段任务 | 推荐检索词示例（`skill_match`） | 命中 Skill | 推荐 `skill_read` 核心章节 |
| :--- | :--- | :--- | :--- |
| **T105 · 设计宪章与全量 UI 缺陷审计** | `"生成 ProjectShow 设计宪章 DESIGN.md 并执行反 AI 味 UI 缺陷审计"` | `ui-impeccable` | `SKILL.md`, `references/init.md`, `references/document.md`, `references/audit.md`, `references/craft-floor.md` |
| **T105 / T106 / T108 · 原生感与 75 项清单** | `"检查 WKWebView 和 WebView2 原生感与 75 项清单去除网页感"` | `ui-native-feel` | `SKILL.md`, `checklists/ship-readiness.md`, `references/03-webview-survival.md`, `references/06-native-conventions.md` |
| **T106 · macOS 原生外壳与 Token** | `"按 macOS 原生设计落地毛玻璃 vibrancy、0.5px 微阴影与红绿灯按钮排布"` | `ui-macos-design` | `SKILL.md`, `references/layout-and-composition.md`, `references/visual-design.md`, `references/interaction-patterns.md` |
| **T106 · Win11 Fluent 原生外壳与 Token** | `"落地 Win11 Fluent 2 控件 token、Mica/Acrylic 层次与 WinUI 3 官方动效"` | `ui-win11-fluent` | `SKILL.md`, `references/official-values.md`, `references/fluent2-tokens.css`, `references/WINUI-MOTION-SPEC.md` |
| **T107 / T108 · 微交互、动效、抖动与边界压测** | `"治理任务树展开收起布局抖动、编排可中断弹簧动画并做 Break UI 极端数据压测"` | `ui-emil-design-eng` | `SKILL.md`, `references/skills/emil-design-eng/SKILL.md`, `references/skills/choreograph/SKILL.md`, `references/skills/improve-animations/SKILL.md`, `references/skills/fix-layout-shift/SKILL.md`, `references/skills/break-ui/SKILL.md` |

---

## 五、机器可读清单（Manifest SSOT）

<!-- UI_SKILL_LIBRARY_MANIFEST_START -->
```json
{
  "manifestVersion": "1.0.0",
  "auditedAt": "2026-12-27",
  "storagePartition": "skilllibrary",
  "auditPolicy": {
    "normativeDocsOnly": true,
    "noThirdPartySourceInProjectShow": true,
    "noUnauditedScriptsExecuted": true,
    "forbiddenExtensions": [
      ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd",
      ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
      ".exe", ".dll", ".dylib", ".so", ".wasm", ".bin", ".html", ".htm", ".png"
    ]
  },
  "skills": [
    {
      "skill": "ui-impeccable",
      "upstreamRepo": "pbakaus/impeccable",
      "upstreamUrl": "https://github.com/pbakaus/impeccable",
      "commitSha": "6e7765487e0753ba4ac7fd9cd8af6b6086e7d78a",
      "commitDate": "2026-12-27T02:19:25+05:00",
      "license": "Apache-2.0",
      "retainedFileCount": 53,
      "retainedAssets": [
        "SKILL.md",
        "references/",
        "LICENSE",
        "NOTICE.md",
        "PROVENANCE.json"
      ],
      "excludedAssets": [
        "skill/scripts/*",
        "crates/*",
        "cli/*",
        "browser-bundle/*",
        "extension/*",
        "vscode/*",
        "skill/dsh-plugin/*",
        "skill/hermes-plugin/*",
        "skill/pi-extension/*"
      ],
      "triggers": [
        "impeccable",
        "design.md",
        "product.md",
        "craft-floor",
        "设计宪章",
        "反ai味",
        "反 ai 味",
        "ai slop",
        "ui 缺陷审计",
        "ui 审计",
        "界面审计",
        "设计审计",
        "视觉重塑",
        "界面重塑",
        "design token",
        "critique rubric",
        ["design", "audit"],
        ["design", "critique"],
        ["ui", "redesign"],
        ["ui", "polish"]
      ],
      "phaseTasks": ["T105", "T108"]
    },
    {
      "skill": "ui-emil-design-eng",
      "upstreamRepo": "emilkowalski/skills",
      "upstreamUrl": "https://github.com/emilkowalski/skills",
      "commitSha": "3ee2f065beba5b627beba0217d79d17b9c2a8423",
      "commitDate": "2026-12-27T00:32:29+01:00",
      "license": "MIT",
      "retainedFileCount": 38,
      "retainedAssets": [
        "SKILL.md",
        "references/ui-cheatsheet.md",
        "references/performance-cheatsheet.md",
        "references/skills/",
        "LICENSE",
        "PROVENANCE.json"
      ],
      "excludedAssets": [
        ".claude-plugin/*",
        ".gitattributes",
        ".gitignore"
      ],
      "triggers": [
        "emilkowalski",
        "emil kowalski",
        "design engineering",
        "choreograph",
        "fix-layout-shift",
        "break-ui",
        "improve-animations",
        "微交互",
        "动效编排",
        "布局抖动",
        "cls",
        "弹簧动画",
        "可中断动效",
        "手势动效",
        "极端数据压测",
        "边界压测",
        ["layout", "shift"],
        ["motion", "choreography"],
        ["animation", "interrupt"],
        ["spring", "animation"]
      ],
      "phaseTasks": ["T107", "T108"]
    },
    {
      "skill": "ui-native-feel",
      "upstreamRepo": "yetone/native-feel-skill",
      "upstreamUrl": "https://github.com/yetone/native-feel-skill",
      "commitSha": "9bd88c6378e1a80a4da165f3ee7bebb761a74945",
      "commitDate": "2026-05-30T23:12:34+08:00",
      "license": "MIT",
      "retainedFileCount": 12,
      "retainedAssets": [
        "SKILL.md",
        "checklists/ship-readiness.md",
        "checklists/decision-tree.md",
        "references/",
        "LICENSE",
        "PROVENANCE.json"
      ],
      "excludedAssets": [
        ".gitignore",
        "README.md"
      ],
      "triggers": [
        "native-feel",
        "native feel",
        "ship-readiness",
        "原生感",
        "原生化",
        "75 项清单",
        "75项清单",
        "webview 伪装",
        "去除网页感",
        "冷启动闪烁",
        "ipc 契约",
        "wkwebview",
        "webview2",
        ["native", "shell"],
        ["webview", "native"],
        ["desktop", "native"]
      ],
      "phaseTasks": ["T105", "T106", "T108"]
    },
    {
      "skill": "ui-macos-design",
      "upstreamRepo": "ceorkm/macos-design-skill",
      "upstreamUrl": "https://github.com/ceorkm/macos-design-skill",
      "commitSha": "8f528a2364f996cd42f02a10b1b27198a74ca2a3",
      "commitDate": "2026-02-14T18:45:35-05:00",
      "license": "Unspecified (GitHub public repo; attributed to ceorkm)",
      "retainedFileCount": 5,
      "retainedAssets": [
        "SKILL.md",
        "references/layout-and-composition.md",
        "references/interaction-patterns.md",
        "references/visual-design.md",
        "PROVENANCE.json"
      ],
      "excludedAssets": [
        ".gitignore",
        "README.md"
      ],
      "triggers": [
        "macos-design",
        "macos design",
        "macos 原生",
        "mac 风格",
        "苹果设计",
        "毛玻璃",
        "红绿灯按钮",
        "traffic lights",
        "vibrancy",
        "nsvisualeffectview",
        "mac 快捷键",
        "0.5px",
        ["macos", "ui"],
        ["macos", "设计"],
        ["macos", "界面"],
        ["apple", "design"],
        ["mac", "sidebar"]
      ],
      "phaseTasks": ["T106"]
    },
    {
      "skill": "ui-win11-fluent",
      "upstreamRepo": "Green0408/win11-fluent-ui-skill",
      "upstreamUrl": "https://github.com/Green0408/win11-fluent-ui-skill",
      "commitSha": "df85db32b244a6ab15f8d071fd73a28234dd0a23",
      "commitDate": "2026-10-29T17:45:25+08:00",
      "license": "MIT",
      "retainedFileCount": 15,
      "retainedAssets": [
        "SKILL.md",
        "references/FLUENT-COMPOSE.md",
        "references/KIT.md",
        "references/WINUI-MOTION-SPEC.md",
        "references/official-values.md",
        "references/official-values.json",
        "references/fluent2-tokens.css",
        "references/fluent2-controls.css",
        "references/fluent2-motion.css",
        "LICENSE",
        "PROVENANCE.json"
      ],
      "excludedAssets": [
        "check_ui_conventions.py",
        "extract_tokens.py",
        "fluent2-motion.js",
        "fluent2-tool-starter.html",
        "selftest.html",
        "tests/*",
        "raw/*.xaml"
      ],
      "triggers": [
        "win11-fluent",
        "win11 fluent",
        "fluent ui",
        "fluent 2",
        "fluent2",
        "winui",
        "winui 3",
        "win11 风格",
        "win11 界面",
        "windows 11 风格",
        "mica",
        "acrylic",
        "segoe ui variable",
        ["win11", "ui"],
        ["win11", "设计"],
        ["windows", "fluent"],
        ["fluent", "token"],
        ["win11", "动效"]
      ],
      "phaseTasks": ["T106"]
    }
  ]
}
```
<!-- UI_SKILL_LIBRARY_MANIFEST_END -->

---

## 六、后续迭代与复审纪律

1. 若上游发布重要规范更新，须在隔离临时目录重新拉取、锁定新 commit hash、复验零可执行脚本与零密钥后，经 TerraFin-MCP `skill_upload(..., overwrite=true)` 更新并同步修订本清单。
2. 下游任务（T105–T108）仅在实际采纳某 Skill 并产生可复验工程结论后，按脱敏原则调用 `skill_report_experience` 上报；仅检索或 `skill_read` 预览不得上报经验。
