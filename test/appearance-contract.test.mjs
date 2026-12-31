import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  DEFAULT_APPEARANCE,
  appearanceWarnings,
  contrastRatio,
} from "../web/appearance.js";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");

test("旧五主题文件和入口已移除", () => {
  assert.equal(fs.existsSync(new URL("../design/theme-preview.html", import.meta.url)), false);
  const html = read("../design/appearance-preview.html");
  assert.doesNotMatch(html, /夜幕黑|星空紫|暮光蓝|落日红|雾灰白|data-preview-theme/);
  assert.deepEqual([...html.matchAll(/data-appearance-scenario="([^"]+)"/g)].map((m) => m[1]), ["default", "custom-light", "custom-dark", "sharp", "large-font"]);
  assert.doesNotMatch(read("../index.html"), /design\/theme-preview\.html|五色主题画廊/);
});

test("预览无远程依赖且锐角和大字号是实际样式", () => {
  const html = read("../design/appearance-preview.html");
  assert.match(html, /<link rel="stylesheet" href="\.\.\/web\/themes\.css">/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.match(html, /sharp:\s*\{[^}]*controlRadius:\s*0,[^}]*surfaceRadius:\s*0/s);
  assert.match(html, /"large-font":\s*\{[^}]*chatSize:\s*18/s);
});

test("发行包含共享模块且不包含设计预览", () => {
  const releaseTest = read("./m3-floatbar-host-package.test.mjs");
  assert.match(releaseTest, /web\/appearance\.js/);
  assert.match(releaseTest, /web\/appearance-controller\.js/);
  assert.match(releaseTest, /web\/console\/appearance-settings\.js/);
  assert.match(releaseTest, /design\/appearance-preview\.html"\),\s*false/);
});

test("默认外观关键区域高对比且低对比配置只产生警告", () => {
  assert.deepEqual(appearanceWarnings(DEFAULT_APPEARANCE), []);
  const c = DEFAULT_APPEARANCE.colors;
  for (const [text, background] of [
    ["text", "background"], ["muted", "surface"],
    ["chatText", "chatBackground"], ["taskText", "taskBackground"],
    ["codeText", "codeBackground"], ["floatbarText", "floatbarBackground"],
  ]) assert.ok(contrastRatio(c[text], c[background]) >= 7, `${text}/${background}`);
  const custom = { colors: { text: c.background, muted: c.surface } };
  assert.ok(appearanceWarnings(custom).length >= 2);
  assert.equal(custom.colors.text, c.background);
});

test("主输入框保留 2px 强调色焦点轮廓", () => {
  const html = read("../web/console.html");
  assert.match(html, /textarea:focus-visible[^{}]*\{\s*outline:\s*2px solid var\(--accent\);\s*outline-offset:\s*2px;/);
  assert.doesNotMatch(html, /\.cmd-input:focus-visible\s*\{[^}]*outline:\s*none/);
});

function readDeclarations(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(escaped + "\\s*\\{([^}]+)\\}"));
  assert.ok(match, `缺少 CSS 规则：${selector}`);
  return Object.fromEntries([...match[1].matchAll(/([\w-]+)\s*:\s*([^;]+)/g)]
    .map((item) => [item[1], item[2].trim()]));
}

test("减少动态效果保留静态定位且只抑制动态 transform", () => {
  const html = read("../web/console.html");
  const media = html.match(/@media \(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n    \}/)?.[1];
  assert.ok(media, "缺少减少动态效果媒体查询");
  const rules = [...media.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map((match) => ({
    selectors: match[1].split(",").map((selector) => selector.trim()),
    declarations: Object.fromEntries([...match[2].matchAll(/([\w-]+)\s*:\s*([^;]+)/g)]
      .map((item) => [item[1], item[2].trim()])),
  }));
  const global = rules.find((rule) => rule.selectors.includes("*"));
  assert.equal(global?.declarations.animation, "none !important");
  assert.equal(global?.declarations.transition, "none !important");
  assert.equal(global?.declarations.transform, undefined, "通用规则不得清除静态定位 transform");
  const dynamicTransforms = new Set(rules
    .filter((rule) => rule.declarations.transform === "none !important")
    .flatMap((rule) => rule.selectors));
  for (const selector of [".client-tile:hover", ".starter-chip:hover"]) {
    assert.ok(dynamicTransforms.has(selector), `${selector} 的位移动效未停用`);
  }
  assert.equal(readDeclarations(html, ".tile-edit").transform, "translateY(-50%)");
});

function computeFloatbarBorderColors(html, state) {
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const sides = ["top", "right", "bottom", "left"];
  const computed = {};
  let order = 0;
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    for (const rawSelector of rule[1].split(",")) {
      const selector = rawSelector.trim();
      const bar = selector.match(/(?:^|\s)\.bar(\.dragging|\[data-mood="(waiting|error)"\])?$/);
      if (!bar) continue;
      if (bar[1] === ".dragging" && !state.dragging) continue;
      if (bar[2] && bar[2] !== state.mood) continue;
      const edge = selector.match(/(?:^|\s)body\[data-edge(?:="([^"]+)")?\]/);
      if (edge?.[1] && edge[1] !== state.edge) continue;
      const classCount = (selector.match(/\.[\w-]+|\[[^\]]+\]/g) || []).length;
      const typeCount = (selector.match(/(?:^|\s)body(?=\[|\s|\.|$)/g) || []).length;
      const specificity = classCount * 100 + typeCount;
      for (const declaration of rule[2].matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) {
        const property = declaration[1];
        const value = declaration[2].trim();
        let affectedSides = [];
        let color = value;
        if (property === "border") {
          affectedSides = sides;
          color = value.split(/\s+/).at(-1);
        } else if (property === "border-color") {
          affectedSides = sides;
        } else {
          const side = property.match(/^border-(top|right|bottom|left)-color$/)?.[1];
          if (side) affectedSides = [side];
        }
        for (const side of affectedSides) {
          const previous = computed[side];
          if (!previous || specificity > previous.specificity || (specificity === previous.specificity && order >= previous.order)) {
            computed[side] = { value: color, specificity, order };
          }
        }
      }
    }
    order += 1;
  }
  return Object.fromEntries(sides.map((side) => [side, computed[side]?.value]));
}

test("悬浮条边框计算样式在所有贴边方向保持状态优先级", () => {
  const html = read("../web/floatbar.html");
  const c = DEFAULT_APPEARANCE.colors;
  const colors = { line: c.border, accent: c.accent, "status-waiting": c.waiting, "status-error": c.error };
  const resolveColor = (value) => value?.replace(/^var\(--([\w-]+)\)$/, (_, key) => colors[key]);
  for (const edge of ["top", "bottom", "left", "right", "float"]) {
    for (const mood of ["calm", "waiting", "error"]) {
      for (const dragging of [false, true]) {
        const actual = Object.values(computeFloatbarBorderColors(html, { edge, mood, dragging })).map(resolveColor);
        let expected = Array(4).fill(colors.line);
        if (dragging) expected = Array(4).fill(colors.accent);
        else if (mood === "waiting" || mood === "error") expected = Array(4).fill(colors[`status-${mood}`]);
        else if (edge !== "float") expected[["top", "right", "bottom", "left"].indexOf(edge)] = colors.accent;
        assert.deepEqual(actual, expected, `${edge} / ${mood} / dragging=${dragging}`);
      }
    }
  }
});
