export const APPEARANCE_STORAGE_KEY = "ps-appearance-v1";
const HEX = /^#[\dA-Fa-f]{6}$/;

export const DEFAULT_APPEARANCE = Object.freeze({
  version: 1,
  colors: Object.freeze({
    background: "#151719", sidebar: "#1B1E21", surface: "#24272B",
    text: "#E5E7E9", muted: "#AEB4BA", border: "#3A3F45", accent: "#91A8BC",
    chatBackground: "#1B1E21", chatText: "#E5E7E9",
    taskBackground: "#24272B", taskText: "#E5E7E9",
    codeBackground: "#111417", codeText: "#E5E7E9",
    floatbarBackground: "#1B1E21", floatbarText: "#E5E7E9",
    success: "#8FB89E", running: "#8EA9BE", waiting: "#C1AA78", error: "#C58F92",
  }),
  fontSizes: Object.freeze({ base: 13, tasks: 12.5, chat: 13, code: 12, floatbar: 12 }),
  radii: Object.freeze({ controls: 8, surfaces: 16 }),
});

const COLOR_VARIABLES = {
  background: "--bg", sidebar: "--bg-sidebar", surface: "--surface",
  text: "--text", muted: "--muted", border: "--line", accent: "--accent",
  chatBackground: "--chat-bg", chatText: "--chat-text",
  taskBackground: "--task-bg", taskText: "--task-text",
  codeBackground: "--code-bg", codeText: "--code-text",
  floatbarBackground: "--floatbar-bg", floatbarText: "--floatbar-text",
  success: "--status-success", running: "--status-running",
  waiting: "--status-waiting", error: "--status-error",
};

export const COLOR_GROUPS = [
  { id: "global", title: "全局颜色", items: [
    { key: "background", label: "页面背景" }, { key: "sidebar", label: "侧栏背景" },
    { key: "surface", label: "卡片／弹窗背景" }, { key: "text", label: "主要文字" },
    { key: "muted", label: "次要文字" }, { key: "border", label: "边框" },
    { key: "accent", label: "强调色" },
  ] },
  { id: "regions", title: "分区颜色", items: [
    { key: "chatBackground", label: "对话区背景" }, { key: "chatText", label: "对话文字" },
    { key: "taskBackground", label: "任务树背景" }, { key: "taskText", label: "任务树文字" },
    { key: "codeBackground", label: "代码背景" }, { key: "codeText", label: "代码文字" },
    { key: "floatbarBackground", label: "悬浮条背景" }, { key: "floatbarText", label: "悬浮条文字" },
  ] },
  { id: "status", title: "状态颜色", items: [
    { key: "success", label: "成功" }, { key: "running", label: "运行" },
    { key: "waiting", label: "等待" }, { key: "error", label: "错误" },
  ] },
];

export const FONT_FIELDS = [
  { key: "base", label: "全局正文", min: 12, max: 18, step: 0.5 },
  { key: "tasks", label: "工程进度树", min: 11, max: 24, step: 0.5 },
  { key: "chat", label: "对话", min: 11, max: 24, step: 0.5 },
  { key: "code", label: "代码与文件预览", min: 11, max: 24, step: 0.5 },
  { key: "floatbar", label: "悬浮条", min: 10, max: 16, step: 0.5 },
];
export const RADIUS_FIELDS = [
  { key: "controls", label: "控件圆角", min: 0, max: 16, step: 1 },
  { key: "surfaces", label: "卡片／弹窗圆角", min: 0, max: 24, step: 1 },
];

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function validColor(value, fallback) {
  return typeof value === "string" && HEX.test(value) ? value.toUpperCase() : fallback;
}
function validNumber(value, fallback, field) {
  const safeFallback = Number.isFinite(fallback) ? fallback : DEFAULT_APPEARANCE.fontSizes.base;
  if (typeof value !== "number" || !Number.isFinite(value) || value < field.min || value > field.max) return safeFallback;
  return Math.round(value / field.step) * field.step;
}
function relativeLuminance(hex) {
  const channels = [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}
function mixHex(a, b, weightB) {
  const channel = (offset) => Math.round(parseInt(a.slice(offset, offset + 2), 16) * (1 - weightB) + parseInt(b.slice(offset, offset + 2), 16) * weightB);
  return `#${[1, 3, 5].map((offset) => channel(offset).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
}

export function sanitizeAppearance(input = {}, base = DEFAULT_APPEARANCE) {
  const source = isRecord(input) ? input : {};
  const safeBase = isRecord(base) ? base : DEFAULT_APPEARANCE;
  const result = { version: 1, colors: {}, fontSizes: {}, radii: {} };
  for (const key of Object.keys(COLOR_VARIABLES)) {
    const fallback = validColor(safeBase.colors?.[key], DEFAULT_APPEARANCE.colors[key]);
    result.colors[key] = validColor(source.colors?.[key], fallback);
  }
  for (const field of FONT_FIELDS) {
    const fallback = validNumber(safeBase.fontSizes?.[field.key], DEFAULT_APPEARANCE.fontSizes[field.key], field);
    result.fontSizes[field.key] = validNumber(source.fontSizes?.[field.key], fallback, field);
  }
  for (const field of RADIUS_FIELDS) {
    const fallback = validNumber(safeBase.radii?.[field.key], DEFAULT_APPEARANCE.radii[field.key], field);
    result.radii[field.key] = validNumber(source.radii?.[field.key], fallback, field);
  }
  return result;
}

export function contrastRatio(a, b) {
  if (!HEX.test(a) || !HEX.test(b)) return 1;
  const [high, low] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

export function appearanceToCssVariables(input) {
  const value = sanitizeAppearance(input);
  const c = value.colors;
  const result = Object.fromEntries(Object.entries(COLOR_VARIABLES).map(([key, variable]) => [variable, c[key]]));
  Object.assign(result, {
    "--bg-stage": mixHex(c.sidebar, c.surface, 0.45),
    "--surface-hover": mixHex(c.surface, c.text, 0.08),
    "--surface-glass": c.surface,
    "--titlebar-bg": c.background,
    "--strip-bg": c.sidebar,
    "--code-gutter": mixHex(c.codeBackground, c.codeText, 0.12),
    "--line-strong": mixHex(c.border, c.text, 0.18),
    "--faint": mixHex(c.muted, c.background, 0.1),
    "--accent-soft": mixHex(c.surface, c.accent, 0.16),
    "--accent-border": c.accent,
  });
  for (const [key, fontSize] of Object.entries(value.fontSizes)) result[`--font-${key}`] = `${fontSize}px`;
  result["--radius-control"] = `${value.radii.controls}px`;
  result["--radius-surface"] = `${value.radii.surfaces}px`;
  return result;
}

export function applyAppearance(root, input) {
  const value = sanitizeAppearance(input);
  for (const [key, cssValue] of Object.entries(appearanceToCssVariables(value))) root.style.setProperty(key, cssValue);
  const scheme = contrastRatio(value.colors.background, "#000000") >= contrastRatio(value.colors.background, "#FFFFFF") ? "light" : "dark";
  root.style.colorScheme = scheme;
  root.dataset.colorScheme = scheme;
  root.removeAttribute("data-theme");
  return value;
}

export function appearanceWarnings(input) {
  const c = sanitizeAppearance(input).colors;
  const checks = [
    ["text/background", "主要文字／页面背景", c.text, c.background, 4.5],
    ["muted/surface", "次要文字／卡片背景", c.muted, c.surface, 4.5],
    ["chatText/chatBackground", "对话文字／背景", c.chatText, c.chatBackground, 4.5],
    ["taskText/taskBackground", "任务树文字／背景", c.taskText, c.taskBackground, 4.5],
    ["codeText/codeBackground", "代码文字／背景", c.codeText, c.codeBackground, 4.5],
    ["floatbarText/floatbarBackground", "悬浮条文字／背景", c.floatbarText, c.floatbarBackground, 4.5],
    ["accent/surface", "强调色／卡片背景", c.accent, c.surface, 3],
    ["success/surface", "成功状态／卡片背景", c.success, c.surface, 4.5],
    ["running/surface", "运行状态／卡片背景", c.running, c.surface, 4.5],
    ["waiting/surface", "等待状态／卡片背景", c.waiting, c.surface, 4.5],
    ["error/surface", "错误状态／卡片背景", c.error, c.surface, 4.5],
  ];
  return checks.map(([id, label, foreground, background, threshold]) => ({ id, label, ratio: contrastRatio(foreground, background), threshold }))
    .filter((item) => item.ratio < item.threshold);
}
