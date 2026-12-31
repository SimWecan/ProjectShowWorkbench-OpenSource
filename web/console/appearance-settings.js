import {
  COLOR_GROUPS, FONT_FIELDS, RADIUS_FIELDS,
  appearanceWarnings,
} from "../appearance.js";

export function createAppearanceSettings({
  controller, documentRef = document, onStatus = () => {}, onUserChange = () => {},
}) {
  const container = documentRef.getElementById("appearance-controls");
  const contrast = documentRef.getElementById("appearance-contrast");
  const hexPattern = /^#[\dA-Fa-f]{6}$/;

  function row(labelText, controlHtml, extraClass = "") {
    return `<div class="settings-row appearance-row${extraClass ? ` ${extraClass}` : ""}"><span class="settings-row-title">${labelText}</span><div class="appearance-inputs">${controlHtml}</div></div>`;
  }

  function build() {
    container.textContent = "";
    for (const group of COLOR_GROUPS) {
      const section = documentRef.createElement("section");
      section.className = "appearance-group";
      const title = documentRef.createElement("h3");
      title.textContent = group.title;
      section.appendChild(title);
      const rows = documentRef.createElement("div");
      rows.innerHTML = group.items.map((item) => row(item.label,
        `<input type="color" data-appearance-color="${item.key}" aria-label="${item.label}颜色选择">` +
        `<input type="text" class="appearance-hex" data-appearance-hex="${item.key}" aria-label="${item.label}HEX" maxlength="7" spellcheck="false">`
      )).join("");
      section.appendChild(rows);
      container.appendChild(section);
    }
    for (const [titleText, fields, kind] of [["分区字号", FONT_FIELDS, "font"], ["圆角与锐角", RADIUS_FIELDS, "radius"]]) {
      const section = documentRef.createElement("section");
      section.className = "appearance-group";
      const title = documentRef.createElement("h3");
      title.textContent = titleText;
      section.appendChild(title);
      const rows = documentRef.createElement("div");
      rows.innerHTML = fields.map((field) => row(`${field.label}（${field.min}–${field.max} px）`,
        `<input type="range" class="appearance-range" data-appearance-${kind}-range="${field.key}" min="${field.min}" max="${field.max}" step="${field.step}" aria-label="${field.label}滑动条">` +
        `<input type="number" data-appearance-${kind}="${field.key}" min="${field.min}" max="${field.max}" step="${field.step}" aria-label="${field.label}">` +
        `<span class="appearance-unit" aria-hidden="true">px</span>`,
        "appearance-numeric-row"
      )).join("");
      section.appendChild(rows);
      container.appendChild(section);
    }
  }

  function renderContrast() {
    const warnings = appearanceWarnings(controller.current);
    contrast.textContent = warnings.length
      ? warnings.map((item) => `${item.label} ${item.ratio.toFixed(2)}:1，建议至少 ${item.threshold}:1`).join("；")
      : "关键文字与状态色对比度均达到建议标准。";
    contrast.dataset.warning = String(warnings.length > 0);
  }

  function refresh() {
    const current = controller.current;
    container.querySelectorAll("[data-appearance-color]").forEach((input) => {
      const value = current.colors[input.dataset.appearanceColor];
      input.value = value;
      const hex = container.querySelector(`[data-appearance-hex="${input.dataset.appearanceColor}"]`);
      if (hex) hex.value = value;
    });
    container.querySelectorAll("[data-appearance-font]").forEach((input) => {
      input.value = current.fontSizes[input.dataset.appearanceFont];
    });
    container.querySelectorAll("[data-appearance-radius]").forEach((input) => {
      input.value = current.radii[input.dataset.appearanceRadius];
    });
    container.querySelectorAll("[data-appearance-font-range]").forEach((input) => {
      input.value = current.fontSizes[input.dataset.appearanceFontRange];
    });
    container.querySelectorAll("[data-appearance-radius-range]").forEach((input) => {
      input.value = current.radii[input.dataset.appearanceRadiusRange];
    });
    renderContrast();
  }

  function updateAppearanceField(group, key, value) {
    if (controller.current[group][key] === value) return false;
    if (group === "colors") controller.update({ colors: { [key]: value } });
    else if (group === "fontSizes") controller.update({ fontSizes: { [key]: value } });
    else if (group === "radii") controller.update({ radii: { [key]: value } });
    else throw new Error(`未知外观分组：${group}`);
    onUserChange(controller.current);
    return true;
  }

  function wire() {
    container.querySelectorAll("[data-appearance-color]").forEach((input) => {
      input.addEventListener("input", () => {
        const key = input.dataset.appearanceColor;
        const value = input.value.toUpperCase();
        updateAppearanceField("colors", key, value);
        const hex = container.querySelector(`[data-appearance-hex="${key}"]`);
        if (hex) hex.value = value;
      });
    });
    container.querySelectorAll("[data-appearance-hex]").forEach((input) => {
      const commit = () => {
        const key = input.dataset.appearanceHex;
        if (!hexPattern.test(input.value)) {
          input.value = controller.current.colors[key];
          onStatus("颜色格式无效：请输入 #RRGGBB。");
          return;
        }
        const value = input.value.toUpperCase();
        updateAppearanceField("colors", key, value);
        const picker = container.querySelector(`[data-appearance-color="${key}"]`);
        if (picker) picker.value = value;
      };
      input.addEventListener("input", () => { if (hexPattern.test(input.value)) commit(); });
      input.addEventListener("change", commit);
    });
    container.querySelectorAll("[data-appearance-font-range]").forEach((input) => {
      input.addEventListener("input", () => {
        const key = input.dataset.appearanceFontRange;
        const value = Number(input.value);
        const number = container.querySelector(`[data-appearance-font="${key}"]`);
        if (number) number.value = input.value;
        updateAppearanceField("fontSizes", key, value);
      });
    });
    container.querySelectorAll("[data-appearance-radius-range]").forEach((input) => {
      input.addEventListener("input", () => {
        const key = input.dataset.appearanceRadiusRange;
        const value = Number(input.value);
        const number = container.querySelector(`[data-appearance-radius="${key}"]`);
        if (number) number.value = input.value;
        updateAppearanceField("radii", key, value);
      });
    });
    container.querySelectorAll("[data-appearance-font]").forEach((input) => {
      input.addEventListener("input", () => {
        const key = input.dataset.appearanceFont;
        const value = Number(input.value);
        if (input.value !== "" && Number.isFinite(value) && value >= Number(input.min) && value <= Number(input.max)) {
          const range = container.querySelector(`[data-appearance-font-range="${key}"]`);
          if (range) range.value = String(value);
          updateAppearanceField("fontSizes", key, value);
        }
      });
      input.addEventListener("change", () => {
        const key = input.dataset.appearanceFont;
        input.value = controller.current.fontSizes[key];
        const range = container.querySelector(`[data-appearance-font-range="${key}"]`);
        if (range) range.value = input.value;
      });
    });
    container.querySelectorAll("[data-appearance-radius]").forEach((input) => {
      input.addEventListener("input", () => {
        const key = input.dataset.appearanceRadius;
        const value = Number(input.value);
        if (input.value !== "" && Number.isFinite(value) && value >= Number(input.min) && value <= Number(input.max)) {
          const range = container.querySelector(`[data-appearance-radius-range="${key}"]`);
          if (range) range.value = String(value);
          updateAppearanceField("radii", key, value);
        }
      });
      input.addEventListener("change", () => {
        const key = input.dataset.appearanceRadius;
        input.value = controller.current.radii[key];
        const range = container.querySelector(`[data-appearance-radius-range="${key}"]`);
        if (range) range.value = input.value;
      });
    });
    documentRef.getElementById("btn-reset-appearance").addEventListener("click", () => {
      controller.reset();
      refresh();
      onStatus("已恢复默认外观。");
      onUserChange(controller.current);
    });
  }

  build();
  wire();
  refresh();
  return { refresh, renderContrast };
}
