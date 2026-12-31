import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  findNextTreeRowIndex,
  shouldHandleQuickFocus,
  clampFloatingRect,
  positionAnchoredPopover,
} from "../web/console/ui-polish.js";

test("ui-polish pure helpers compute roving tree keyboard focus, Cmd/Ctrl+K quick jump, and floating chat rect clamping", () => {
  assert.equal(findNextTreeRowIndex(-1, "ArrowDown", 5), 0);
  assert.equal(findNextTreeRowIndex(0, "ArrowDown", 5), 1);
  assert.equal(findNextTreeRowIndex(4, "ArrowDown", 5), 4);
  assert.equal(findNextTreeRowIndex(3, "ArrowUp", 5), 2);
  assert.equal(findNextTreeRowIndex(0, "ArrowUp", 5), 0);
  assert.equal(findNextTreeRowIndex(2, "Home", 5), 0);
  assert.equal(findNextTreeRowIndex(2, "End", 5), 4);
  assert.equal(findNextTreeRowIndex(0, "ArrowDown", 0), -1);

  assert.equal(shouldHandleQuickFocus({ key: "k", metaKey: true }), true);
  assert.equal(shouldHandleQuickFocus({ key: "K", ctrlKey: true }), true);
  assert.equal(shouldHandleQuickFocus({ key: "k", metaKey: true, shiftKey: true }), false);
  assert.equal(shouldHandleQuickFocus({ key: "k", altKey: true, metaKey: true }), false);
  assert.equal(shouldHandleQuickFocus({ key: "j", metaKey: true }), false);

  assert.deepEqual(
    clampFloatingRect({ left: -50, top: -20, width: 200, height: 100 }, { width: 1200, height: 800 }),
    { left: 12, top: 12, width: 360, height: 320 }
  );
  assert.deepEqual(
    clampFloatingRect({ left: 1100, top: 700, width: 600, height: 500 }, { width: 1200, height: 800 }),
    { left: 588, top: 288, width: 600, height: 500 }
  );
  assert.deepEqual(
    clampFloatingRect({ left: 40, top: 40, width: 2000, height: 1500 }, { width: 1000, height: 700 }),
    { left: 12, top: 12, width: 976, height: 676 }
  );
});

test("task AI popover stays inside the viewport at bottom, right and narrow edges", () => {
  const viewport = { width: 1280, height: 800 };
  assert.deepEqual(
    positionAnchoredPopover({ left: 900, right: 950, top: 700 }, { width: 300, height: 180 }, viewport),
    { left: 958, top: 612 }
  );
  assert.deepEqual(
    positionAnchoredPopover({ left: 1180, right: 1230, top: 100 }, { width: 300, height: 180 }, viewport),
    { left: 872, top: 92 }
  );
  assert.deepEqual(
    positionAnchoredPopover({ left: 260, right: 300, top: 500 }, { width: 300, height: 200 }, { width: 320, height: 600 }),
    { left: 12, top: 392 }
  );
});

test("task AI popover handles oversized content and refreshes placement on resize or scroll", () => {
  assert.deepEqual(
    positionAnchoredPopover({ left: 30, right: 70, top: 350 }, { width: 700, height: 600 }, { width: 500, height: 400 }),
    { left: 8, top: 8 }
  );

  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const interactionsJs = fs.readFileSync(new URL("../web/console/task-interactions.js", import.meta.url), "utf8");
  const popoverCss = html.match(/\.task-ai-popover\s*\{([\s\S]*?)\}/)?.[1] || "";
  assert.match(popoverCss, /max-height:\s*calc\(100vh - 16px\)/);
  assert.match(popoverCss, /overflow-y:\s*auto/);
  assert.match(mainJs, /\/web\/console\/task-interactions\.js/);
  assert.match(interactionsJs, /new ResizeObserver\(positionPopover\)/);
  assert.match(interactionsJs, /document\.addEventListener\("scroll", positionPopover, \{ capture: true, passive: true \}\)/);
  assert.match(interactionsJs, /taskAiPopoverCleanup\?\.\(\)/);
});

test("ui-polish wires center card history dialog, floating chat drag/resize, and compact approval policy popover", () => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const polishCss = fs.readFileSync(new URL("../web/console/ui-polish.css", import.meta.url), "utf8");
  const polishJs = fs.readFileSync(new URL("../web/console/ui-polish.js", import.meta.url), "utf8");
  const boardJs = fs.readFileSync(new URL("../web/console/worker-board.js", import.meta.url), "utf8");
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");

  assert.ok(html.includes('/web/console/ui-polish.css'), "console.html should link ui-polish.css");
  assert.match(polishCss, /\.worker-board:empty::before/);
  assert.match(polishCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.doesNotMatch(polishCss, /#6ee7c0|#ff8e99|#ffd27d/i);

  assert.match(mainJs, /\/web\/console\/ui-polish\.js/);
  assert.match(mainJs, /applyPanels\(false\)/);
  assert.match(mainJs, /if\s*\(!force\s*&&\s*state\.leftTab\s*!==\s*"files"\)/);

  // 1. Center board done card 「变更历史」 opens historical changes dialog
  assert.match(boardJs, /data-action="open-history"/);
  assert.match(boardJs, /data-changes-task=/);
  assert.match(boardJs, /onOpenHistory/);
  assert.match(mainJs, /onOpenHistory:\s*\(id\)\s*=>\s*\{[\s\S]*openTaskReviewFromBoard\(id\)[\s\S]*reviewPanel\?\.openChanges\(id\)/);

  // 2. Multi-AI floating chat supports drag and 8-direction resize
  for (const dir of ["n", "s", "w", "e", "nw", "ne", "sw", "se"]) {
    assert.ok(html.includes(`data-chat-resize="${dir}"`), `missing resize handle ${dir}`);
  }
  assert.match(polishJs, /bindFloatingChat/);
  assert.match(polishCss, /\.chat-resize/);

  // 3. Approval policy compact icon trigger beside 审批中心 heading + popover
  const inspectorHead = html.slice(html.indexOf('id="panel-inspector"'), html.indexOf('id="pane-right-inbox"'));
  assert.match(inspectorHead, /id="approval-heading"/);
  assert.match(inspectorHead, /id="btn-approval-policy-pop"/);
  assert.match(inspectorHead, /id="approval-policy-popover"/);
  assert.match(inspectorHead, /data-approval-policy="require_approval"/);
  assert.match(inspectorHead, /data-approval-policy="direct_trust"/);
  const inboxPane = html.slice(html.indexOf('id="pane-right-inbox"'), html.indexOf('id="pane-right-timeline"'));
  assert.doesNotMatch(inboxPane, /class="inbox-policy-hint"/);
  assert.match(polishJs, /bindPolicyPopover/);

  const inboxJs = fs.readFileSync(new URL("../web/console/inbox-panel.js", import.meta.url), "utf8");
  assert.match(mainJs, /\/web\/console\/inbox-panel\.js/);
  assert.match(inboxJs, /export function createInboxPanel/);
  assert.match(inboxJs, /function renderApprovalPolicy/);
  assert.match(inboxJs, /byId\("btn-approval-policy-pop"\)/);
  assert.match(inboxJs, /byId\("inbox-policy-summary"\)/);
  assert.match(inboxJs, /\[data-approval-policy\]/);
});
