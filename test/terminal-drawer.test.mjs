import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { computeTerminalRect, TERMINAL_BOUNDS } from "../web/console/terminal-drawer.js";

const ROOT = path.resolve(import.meta.dirname, "..");

test("computeTerminalRect moves terminal window and clamps inside viewport", () => {
  const start = { left: 160, top: 260, width: 720, height: 380 };
  const vp = { width: 1280, height: 800 };

  assert.deepEqual(
    computeTerminalRect(start, "", { dx: 80, dy: -60 }, vp),
    { left: 240, top: 200, width: 720, height: 380 }
  );

  // Clamp against top-left margin
  assert.deepEqual(
    computeTerminalRect(start, "", { dx: -500, dy: -500 }, vp),
    { left: TERMINAL_BOUNDS.margin, top: TERMINAL_BOUNDS.margin, width: 720, height: 380 }
  );

  // Clamp against bottom-right margin
  assert.deepEqual(
    computeTerminalRect(start, "", { dx: 900, dy: 900 }, vp),
    { left: vp.width - 720 - TERMINAL_BOUNDS.margin, top: vp.height - 380 - TERMINAL_BOUNDS.margin, width: 720, height: 380 }
  );
});

test("computeTerminalRect expands and shrinks from edges and corners with min-size protection", () => {
  const start = { left: 200, top: 240, width: 640, height: 360 };
  const vp = { width: 1280, height: 800 };

  // Expand south-east
  assert.deepEqual(
    computeTerminalRect(start, "se", { dx: 120, dy: 80 }, vp),
    { left: 200, top: 240, width: 760, height: 440 }
  );

  // Shrink south-east past minimum bounds -> clamps to TERMINAL_BOUNDS.minW / minH
  assert.deepEqual(
    computeTerminalRect(start, "se", { dx: -500, dy: -300 }, vp),
    { left: 200, top: 240, width: TERMINAL_BOUNDS.minW, height: TERMINAL_BOUNDS.minH }
  );

  // Expand north-west keeps right & bottom edges anchored
  assert.deepEqual(
    computeTerminalRect(start, "nw", { dx: -60, dy: -40 }, vp),
    { left: 140, top: 200, width: 700, height: 400 }
  );

  // Shrink north-west past minimum keeps right & bottom edges anchored at min size
  const shrunkNW = computeTerminalRect(start, "nw", { dx: 400, dy: 300 }, vp);
  assert.equal(shrunkNW.width, TERMINAL_BOUNDS.minW);
  assert.equal(shrunkNW.height, TERMINAL_BOUNDS.minH);
  assert.equal(shrunkNW.left + shrunkNW.width, start.left + start.width);
  assert.equal(shrunkNW.top + shrunkNW.height, start.top + start.height);

  // Expand north past top margin stops at margin without shifting bottom edge
  const clampedN = computeTerminalRect(start, "n", { dx: 0, dy: -400 }, vp);
  assert.equal(clampedN.top, TERMINAL_BOUNDS.margin);
  assert.equal(clampedN.top + clampedN.height, start.top + start.height);
});

test("console.html wires terminal drawer move, 8-direction resize, expand button, and flex log", () => {
  const html = fs.readFileSync(path.join(ROOT, "web/console.html"), "utf8");
  assert.match(html, /id="term-expand"/);
  for (const dir of ["n", "s", "w", "e", "nw", "ne", "sw", "se"]) {
    assert.match(html, new RegExp(`data-term-resize="${dir}"`));
  }
  assert.match(html, /#terminal-drawer\.is-custom:not\(\.large\):not\(\[hidden\]\)/);
  assert.match(html, /#terminal-drawer\.large:not\(\[hidden\]\)/);
  assert.match(html, /#terminal-drawer\.is-dragging > header/);
  assert.match(html, /#term-log\s*\{[^}]*flex:\s*1 1 auto/);
});

test("terminal visual hierarchy keeps existing controls and accessible focus states", () => {
  const html = fs.readFileSync(path.join(ROOT, "web/console.html"), "utf8");
  for (const id of ["term-target", "term-open", "term-clear", "term-expand", "term-close", "term-log", "term-command", "term-run"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /class="term-heading"/);
  assert.match(html, /class="term-window-actions" role="group" aria-label="终端窗口操作"/);
  assert.match(html, /#terminal-drawer #term-form:focus-within/);
  assert.match(html, /#term-log:empty::before/);
  assert.match(html, /@media \(max-width:720px\)/);
});
