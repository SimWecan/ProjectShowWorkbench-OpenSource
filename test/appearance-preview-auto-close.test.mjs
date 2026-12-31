import test from "node:test";
import assert from "node:assert/strict";
import { createAppearancePreview } from "../web/console/appearance-preview.js";

function createClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimeout(callback, delay = 0) {
      const id = nextId++;
      tasks.set(id, { id, at: now + Number(delay), callback });
      return id;
    },
    clearTimeout(id) { tasks.delete(id); },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const next = [...tasks.values()]
          .filter((task) => task.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        tasks.delete(next.id);
        now = next.at;
        next.callback();
      }
      now = target;
    },
    pending() { return tasks.size; },
  };
}

function createHarness() {
  const clock = createClock();
  const documentRef = {
    activeElement: null,
    body: {},
    defaultView: {
      innerWidth: 1600,
      innerHeight: 1000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      addEventListener() {},
    },
    getElementById(id) { return id === "appearance-preview" ? panel : null; },
    querySelector() { return null; },
  };
  function element() {
    const classes = new Set();
    return {
      style: {}, hidden: true, isConnected: true, focusCalls: 0,
      classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
      setAttribute() {}, addEventListener() {},
      contains(node) { return node === this; },
      getBoundingClientRect() { return { left: 0, top: 0, right: 320, bottom: 460, width: 320, height: 460 }; },
      focus() { this.focusCalls++; documentRef.activeElement = this; },
    };
  }
  const panel = element();
  const handle = element();
  const closeButton = element();
  panel.querySelector = (selector) => selector === "[data-preview-drag-handle]" ? handle : closeButton;
  const outside = element();
  documentRef.activeElement = outside;
  const preview = createAppearancePreview({ documentRef, root: element() });
  return { clock, documentRef, panel, outside, preview };
}

test("实际修改后 1000ms 自动隐藏，且不恢复焦点", () => {
  const { clock, outside, preview } = createHarness();
  preview.show({ autoHideMs: 1000 });
  outside.focusCalls = 0;
  assert.equal(preview.isOpen(), true);
  clock.advance(999);
  assert.equal(preview.isOpen(), true);
  clock.advance(1);
  assert.equal(preview.isOpen(), false);
  assert.equal(outside.focusCalls, 0);
  assert.equal(clock.pending(), 0);
});

test("连续修改只保留最新计时器，从最后修改重新计算完整 1000ms", () => {
  const { clock, preview } = createHarness();
  preview.show({ autoHideMs: 1000 });
  clock.advance(600);
  preview.show({ autoHideMs: 1000 });
  assert.equal(clock.pending(), 1);
  clock.advance(600);
  assert.equal(preview.isOpen(), true);
  clock.advance(399);
  assert.equal(preview.isOpen(), true);
  clock.advance(1);
  assert.equal(preview.isOpen(), false);
});

test("手动 hide 取消计时器并保留默认焦点恢复", () => {
  const { clock, outside, preview } = createHarness();
  preview.show({ autoHideMs: 1000 });
  clock.advance(400);
  preview.hide();
  assert.equal(preview.isOpen(), false);
  assert.equal(outside.focusCalls, 1);
  assert.equal(clock.pending(), 0);
  clock.advance(1000);
  assert.equal(outside.focusCalls, 1);
});

test("普通 show 不自动关闭，自动关闭后可以重新打开", () => {
  const { clock, preview } = createHarness();
  preview.show();
  clock.advance(5000);
  assert.equal(preview.isOpen(), true);
  preview.hide();
  preview.show({ autoHideMs: 1000 });
  clock.advance(1000);
  assert.equal(preview.isOpen(), false);
  preview.show({ autoHideMs: 1000 });
  assert.equal(preview.isOpen(), true);
});
