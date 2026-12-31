import test from "node:test";
import assert from "node:assert/strict";

import { createReviewPanel, formatVerifyFailure } from "../web/console/review-panel.js";

const failedResult = {
  command: "npm test",
  exitCode: 1,
  stdout: "Token 账本窗口校验失败\n预期 7 日，实际 6 日",
  stderr: "AssertionError: summary mismatch",
};

test("formatVerifyFailure copies command, exit code, stdout and stderr with original newlines", () => {
  assert.equal(formatVerifyFailure(failedResult), [
    "$ npm test",
    "exit code: 1",
    "--- stdout ---\nToken 账本窗口校验失败\n预期 7 日，实际 6 日",
    "--- stderr ---\nAssertionError: summary mismatch",
  ].join("\n\n"));
});

test("formatVerifyFailure omits empty streams and handles missing fields", () => {
  assert.equal(formatVerifyFailure({ command: "npm test", exitCode: 2, stdout: "failure only" }), [
    "$ npm test",
    "exit code: 2",
    "--- stdout ---\nfailure only",
  ].join("\n\n"));
  assert.equal(formatVerifyFailure({}), "$ \n\nexit code: unknown\n\n命令无终端输出。");
});

function makePanelElement(tag = "div") {
  const listeners = new Map();
  const attrs = new Map();
  const element = {
    tagName: tag.toUpperCase(), className: "", children: [], style: {}, dataset: {},
    value: "", checked: false, textContent: "", selected: false,
    setAttribute(key, value) { attrs.set(key, String(value)); },
    getAttribute(key) { return attrs.get(key) ?? null; },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    replaceChildren(...nodes) { this.children = [...nodes]; },
    addEventListener(type, listener) { listeners.set(type, listener); },
    dispatch(type, event = {}) {
      return listeners.get(type)?.({
        target: element,
        preventDefault() {},
        stopPropagation() {},
        ...event,
      });
    },
    findAll(predicate, output = []) {
      if (predicate(element)) output.push(element);
      for (const child of element.children) {
        if (child && typeof child.findAll === "function") child.findAll(predicate, output);
      }
      return output;
    },
    focus() { this.focused = true; },
    select() { this.selected = true; },
    remove() { this.removed = true; },
  };
  return element;
}

async function mountVerifyCopyPanel(t, writeText, { reviewPatch = {}, verifyRun = null } = {}) {
  const container = makePanelElement("div");
  const body = makePanelElement("body");
  globalThis.document = {
    createElement: (tag) => makePanelElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    getElementById: () => null,
    body,
  };
  globalThis.window = { confirm: () => true, alert: () => {} };
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText } },
  });
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  });

  const statuses = [];
  const calls = [];
  const panel = createReviewPanel({
    containerEl: container,
    onStatus: (message) => statuses.push(message),
    async api(method, route, body) {
      calls.push({ method, route, body });
      if (route.endsWith("/verify-commands")) return { verifyRun };
      return {
        review: {
          taskId: "tsk_verify_copy",
          title: "失败复制测试",
          status: "pending_review",
          isGitRepo: false,
          changedFiles: ["src/app.js"],
          fileStats: [],
          verifyCommands: ["npm test", "npm run lint"],
          lastVerify: {
            allPassed: false,
            passedCount: 1,
            failedCount: 1,
            totalCount: 2,
            durationMs: 20,
            results: [
              { command: "npm run lint", exitCode: 0, durationMs: 8, ok: true, stdout: "ok", stderr: "" },
              { ...failedResult, durationMs: 12, ok: false },
            ],
          },
          ...reviewPatch,
        },
      };
    },
  });
  await panel.setTask("tsk_verify_copy");
  return { body, container, statuses, calls };
}

test("failed result copies full context without toggling details and passed result has no copy button", async (t) => {
  const copied = [];
  const events = [];
  const { container, statuses } = await mountVerifyCopyPanel(t, async (text) => { copied.push(text); });
  const buttons = container.findAll((element) => element.className.split(" ").includes("review-copy-verify-btn"));
  assert.equal(buttons.length, 1);
  await buttons[0].dispatch("click", {
    preventDefault() { events.push("preventDefault"); },
    stopPropagation() { events.push("stopPropagation"); },
  });
  assert.deepEqual(copied, [formatVerifyFailure({ ...failedResult, durationMs: 12, ok: false })]);
  assert.deepEqual(events, ["preventDefault", "stopPropagation"]);
  assert.equal(buttons[0].textContent, "已复制");
  assert.ok(statuses.includes("已复制失败报错。"));
});

test("clipboard rejection selects a temporary read-only textarea for manual copy", async (t) => {
  const { body, container, statuses } = await mountVerifyCopyPanel(t, async () => { throw new Error("denied"); });
  const button = container.findAll((element) => element.className.split(" ").includes("review-copy-verify-btn"))[0];
  assert.ok(button);
  await button.dispatch("click");
  const fallback = body.findAll((element) => element.className === "review-copy-fallback")[0];
  assert.ok(fallback);
  assert.equal(fallback.readOnly, true);
  assert.equal(fallback.selected, true);
  assert.equal(fallback.value, formatVerifyFailure({ ...failedResult, durationMs: 12, ok: false }));
  assert.ok(statuses.some((message) => message.includes("请按 Ctrl/⌘+C 手动复制")));
  assert.ok(!statuses.includes("已复制失败报错。"));
});


test("layered plan exposes a manual full-verification action that sends full=true", async (t) => {
  const fullPlan = {
    scope: "full", reason: "manual_full", fullDeferred: false,
    commands: ["npm test"], affectedTests: [], generatedTests: [], deferredCommands: [],
  };
  const { container, calls, statuses } = await mountVerifyCopyPanel(t, async () => {}, {
    reviewPatch: {
      verifyCommands: ["node --test 'test/a.test.mjs'"],
      contractVerifyCommands: ["npm test"],
      verificationPlan: {
        scope: "targeted", reason: "affected_tests", fullDeferred: true,
        commands: ["node --test 'test/a.test.mjs'"], affectedTests: ["test/a.test.mjs"],
        generatedTests: ["test/a.test.mjs"], deferredCommands: ["npm test"],
      },
      lastVerify: null,
    },
    verifyRun: {
      allPassed: true, passedCount: 1, failedCount: 0, totalCount: 1, durationMs: 25,
      verificationPlan: fullPlan, results: [{ command: "npm test", ok: true, exitCode: 0 }],
    },
  });
  const fullButton = container.findAll((element) => element.id === "btn-review-run-full")[0];
  assert.ok(fullButton, "定向计划应提供独立的全量验证按钮");
  await fullButton.dispatch("click");
  const request = calls.find((call) => call.method === "POST" && call.route.endsWith("/verify-commands"));
  assert.deepEqual(request.body, { full: true });
  assert.ok(statuses.some((message) => message.includes("全量验证通过")));
});
