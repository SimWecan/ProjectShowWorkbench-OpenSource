import { applyAppearance, sanitizeAppearance } from "../appearance.js";

const PREVIEW_MARGIN = 12;

export function clampPreviewPosition({
  x, y, width, height, viewportWidth, viewportHeight, margin = PREVIEW_MARGIN,
}) {
  const safeWidth = Math.max(0, Math.min(width, viewportWidth - margin * 2));
  const safeHeight = Math.max(0, Math.min(height, viewportHeight - margin * 2));
  const maxX = Math.max(margin, viewportWidth - safeWidth - margin);
  const maxY = Math.max(margin, viewportHeight - safeHeight - margin);
  return {
    x: Math.min(Math.max(x, margin), maxX),
    y: Math.min(Math.max(y, margin), maxY),
  };
}

export function createAppearancePreview({ documentRef = document, root }) {
  const panel = documentRef.getElementById("appearance-preview");
  const handle = panel?.querySelector("[data-preview-drag-handle]");
  const closeButton = panel?.querySelector("[data-preview-close]");
  if (!panel || !root || !handle || !closeButton) throw new Error("外观预览 DOM 不完整");

  let open = false;
  let position = null;
  let returnFocus = null;
  let drag = null;
  let autoCloseTimer = null;

  function clearAutoClose() {
    if (autoCloseTimer === null) return;
    documentRef.defaultView.clearTimeout(autoCloseTimer);
    autoCloseTimer = null;
  }

  function viewport() {
    const view = documentRef.defaultView;
    return { width: view.innerWidth, height: view.innerHeight };
  }

  function setPosition(next) {
    position = { left: next.x, top: next.y };
    panel.style.left = `${next.x}px`;
    panel.style.top = `${next.y}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
  }

  function placeDefault() {
    const rect = panel.getBoundingClientRect();
    const view = viewport();
    const settingsRect = documentRef.querySelector("#settings-modal.open .settings-modal")?.getBoundingClientRect();
    const fitsRight = settingsRect &&
      settingsRect.right + PREVIEW_MARGIN + rect.width <= view.width - PREVIEW_MARGIN &&
      settingsRect.top >= PREVIEW_MARGIN &&
      settingsRect.top + rect.height <= view.height - PREVIEW_MARGIN;
    const x = fitsRight ? settingsRect.right + PREVIEW_MARGIN : view.width - rect.width - PREVIEW_MARGIN;
    const y = fitsRight ? settingsRect.top : view.height - rect.height - PREVIEW_MARGIN;
    setPosition(clampPreviewPosition({
      x, y, width: rect.width, height: rect.height,
      viewportWidth: view.width, viewportHeight: view.height,
    }));
  }

  function clampToViewport() {
    if (!open) return;
    if (!position) {
      placeDefault();
      return;
    }
    const rect = panel.getBoundingClientRect();
    const view = viewport();
    setPosition(clampPreviewPosition({
      x: position.left, y: position.top, width: rect.width, height: rect.height,
      viewportWidth: view.width, viewportHeight: view.height,
    }));
  }

  function show({ autoHideMs = 0 } = {}) {
    clearAutoClose();
    const active = documentRef.activeElement;
    if (active && active !== documentRef.body && !panel.contains(active)) returnFocus = active;
    panel.hidden = false;
    panel.classList.add("open");
    panel.setAttribute("aria-hidden", "false");
    open = true;
    if (!position) placeDefault();
    else clampToViewport();
    if (autoHideMs > 0) {
      autoCloseTimer = documentRef.defaultView.setTimeout(() => {
        autoCloseTimer = null;
        hide({ restoreFocus: false });
      }, autoHideMs);
    }
  }

  function endDrag(event) {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    if (handle.hasPointerCapture?.(drag.pointerId)) handle.releasePointerCapture(drag.pointerId);
    drag = null;
  }

  function hide({ restoreFocus = true } = {}) {
    clearAutoClose();
    const shouldRestoreFocus = restoreFocus && open;
    endDrag();
    open = false;
    panel.classList.remove("open");
    panel.hidden = true;
    panel.setAttribute("aria-hidden", "true");
    if (shouldRestoreFocus && returnFocus?.isConnected) returnFocus.focus();
    returnFocus = null;
  }

  function render(appearance) {
    applyAppearance(root, sanitizeAppearance(appearance));
  }

  closeButton.addEventListener("click", () => hide());
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target?.closest?.("button")) return;
    const rect = panel.getBoundingClientRect();
    setPosition({ x: rect.left, y: rect.top });
    drag = {
      pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      left: rect.left, top: rect.top,
    };
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const rect = panel.getBoundingClientRect();
    const view = viewport();
    setPosition(clampPreviewPosition({
      x: drag.left + event.clientX - drag.startX,
      y: drag.top + event.clientY - drag.startY,
      width: rect.width, height: rect.height,
      viewportWidth: view.width, viewportHeight: view.height,
    }));
  });
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
  documentRef.defaultView.addEventListener("resize", clampToViewport);

  return { show, hide, render, isOpen: () => open, clampToViewport };
}
