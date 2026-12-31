import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_APPEARANCE,
  COLOR_GROUPS,
  FONT_FIELDS,
  RADIUS_FIELDS,
  sanitizeAppearance,
  applyAppearance,
  contrastRatio,
  appearanceWarnings,
} from "../web/appearance.js";

test("默认配置完整且正文对比度达到 7:1", () => {
  const value = sanitizeAppearance();
  assert.equal(value.version, 1);
  assert.equal(COLOR_GROUPS.flatMap((group) => group.items).length, 19);
  assert.equal(FONT_FIELDS.length, 5);
  assert.equal(RADIUS_FIELDS.length, 2);
  for (const [text, background] of [
    ["text", "background"], ["muted", "surface"],
    ["chatText", "chatBackground"], ["taskText", "taskBackground"],
    ["codeText", "codeBackground"], ["floatbarText", "floatbarBackground"],
  ]) {
    assert.ok(contrastRatio(value.colors[text], value.colors[background]) >= 7, `${text}/${background}`);
  }
});

test("合法部分更新合并当前值并统一 HEX 大写", () => {
  const next = sanitizeAppearance({ colors: { accent: "#a1b2c3" }, fontSizes: { chat: 16 }, radii: { controls: 0 } });
  assert.equal(next.colors.accent, "#A1B2C3");
  assert.equal(next.colors.background, DEFAULT_APPEARANCE.colors.background);
  assert.equal(next.fontSizes.chat, 16);
  assert.equal(next.radii.controls, 0);
});

test("任意 CSS、未知字段、原型键和非法数值不能进入结果", () => {
  const base = sanitizeAppearance({ colors: { accent: "#123456" } });
  const input = JSON.parse('{"colors":{"accent":"url(https://evil.invalid)","__proto__":{"polluted":true}},"fontSizes":{"chat":99},"radii":{"controls":-1},"__proto__":{"polluted":true},"extra":"x"}');
  const next = sanitizeAppearance(input, base);
  assert.equal(next.colors.accent, "#123456");
  assert.equal(next.fontSizes.chat, DEFAULT_APPEARANCE.fontSizes.chat);
  assert.equal(next.radii.controls, DEFAULT_APPEARANCE.radii.controls);
  assert.equal(Object.hasOwn(next, "extra"), false);
  assert.equal({}.polluted, undefined);
});

test("语义变量、锐角和 color-scheme 正确写入根元素", () => {
  const properties = new Map();
  const root = {
    dataset: { theme: "mist" },
    style: {
      colorScheme: "",
      setProperty(key, value) { properties.set(key, value); },
    },
    removeAttribute(name) { if (name === "data-theme") delete this.dataset.theme; },
  };
  const value = applyAppearance(root, {
    colors: { background: "#F4F4F0", floatbarBackground: "#EEEEEE" },
    radii: { controls: 0, surfaces: 0 },
  });
  assert.equal(properties.get("--bg"), "#F4F4F0");
  assert.equal(properties.get("--radius-control"), "0px");
  assert.equal(properties.get("--radius-surface"), "0px");
  assert.equal(root.style.colorScheme, "light");
  assert.equal(root.dataset.colorScheme, "light");
  assert.equal(root.dataset.theme, undefined);
  assert.equal(value.radii.surfaces, 0);
});

test("低对比度配置产生警告但不改写颜色", () => {
  const value = sanitizeAppearance({ colors: { text: "#151719", background: "#151719" } });
  assert.ok(appearanceWarnings(value).some((item) => item.id === "text/background"));
  assert.equal(value.colors.text, "#151719");
});
