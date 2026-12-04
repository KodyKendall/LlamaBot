// LP-53: a long Leo reply can be copied from its END, not only from its top.
//
// Michelle O. (FHMS 2.0), 2026-11-18: the only copy control sat in the bubble's
// top-right corner, hidden until hover. At the bottom of a multi-screen report it
// was off-screen, so she drag-selected instead and pasted half-reports to her AI
// architect. On an iPad it never appeared at all (no hover).
//
// Rules under test:
//   * a finalized AI reply gets ONE bottom Copy button, outside message-body, so a
//     stream rewrite or resume cannot wipe it; a reply still streaming gets none;
//   * it shares the top button's handler: full data-raw-content, checkmark for
//     1.5s, "Copied" announced through the shared live region;
//   * no number of addCopyButton / replaceLastAiMessage / finalizeAiMessages calls
//     makes a second top row or a second bottom button;
//   * the top row comes FIRST in the bubble (sticky only works from there) and the
//     CSS keeps copy visible on touch screens.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CSS = readFileSync(resolve(APP_ROOT, 'frontend', 'style.css'), 'utf8');

// ---------------------------------------------------------------------------
// Mini-DOM (same model as feedback_buttons_during_stream: innerHTML = destroys
// child nodes, exactly like the browser)
// ---------------------------------------------------------------------------

class El {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this._attrs = {};
    this._html = '';
    this._listeners = {};
    this.className = '';
    this.textContent = '';
    this.style = {};
    this.id = '';
    this.title = '';
    this.type = '';
    this.onclick = null;
    this.classList = {
      _s: new Set(),
      add: (...n) => n.forEach((x) => this.classList._s.add(x)),
      remove: (...n) => n.forEach((x) => this.classList._s.delete(x)),
      contains: (n) => this.classList._s.has(n),
    };
  }

  get innerHTML() { return this._html; }
  set innerHTML(v) {
    this._html = String(v);
    this.children.forEach((c) => { c.parentElement = null; });
    this.children = [];
  }

  setAttribute(k, v) { this._attrs[k] = String(v); }
  getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; }
  hasAttribute(k) { return k in this._attrs; }
  removeAttribute(k) { delete this._attrs[k]; }

  appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
  insertBefore(c, ref) {
    c.parentElement = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
    return c;
  }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; }
  remove() { if (this.parentElement) this.parentElement.removeChild(this); }

  get firstChild() { return this.children[0] || null; }

  _matches(sel) {
    const s = sel.trim();
    const attr = /^\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/.exec(s);
    if (attr) {
      const [, name, val] = attr;
      if (val === undefined) return this.hasAttribute(name);
      return this.getAttribute(name) === val;
    }
    if (s.startsWith('.')) return this.classList.contains(s.slice(1));
    return this.tagName === s.toUpperCase();
  }

  matches(sel) { return sel.split(',').some((p) => this._matches(p)); }

  _descendants(out = []) {
    for (const c of this.children) { out.push(c); c._descendants(out); }
    return out;
  }

  querySelectorAll(sel) {
    const leaf = sel.split(',').map((p) => p.trim().split(/\s+/).pop()).join(',');
    return this._descendants().filter((e) => e.matches(leaf));
  }

  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }

  closest(sel) {
    let n = this;
    while (n) { if (n.matches(sel)) return n; n = n.parentElement; }
    return null;
  }

  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }

  click() {
    if (this.onclick) this.onclick({ stopPropagation() {}, target: this });
  }
}

const copied = [];
const announced = [];
const timers = [];

globalThis.document = {
  createElement: (t) => new El(t),
  querySelector: () => null,
  addEventListener: () => {},
  getElementById: () => null,
};
globalThis.window = globalThis;
globalThis.navigator = { clipboard: { writeText: (t) => { copied.push(t); return Promise.resolve(); } } };
globalThis.CustomEvent = class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } };
globalThis.window.dispatchEvent = () => {};
globalThis.window.LeoA11y = { announce: (t) => announced.push(t) };

const { MessageRenderer } = await import(
  resolve(APP_ROOT, 'frontend', 'chat', 'messages', 'MessageRenderer.js')
);

function makeRenderer() {
  const history = new El();
  const appState = { getThreadId: () => 'thread-1' };
  const r = new MessageRenderer(history, null, null, null, null, {}, null, {}, null, appState);
  return { r, history };
}

const CHUNK = (id) => ({ id, type: 'AIMessageChunk' });
const LONG = Array.from({ length: 120 }, (_, i) => `${i + 1}. line ${i + 1}`).join('\n');

function stream(renderer, bubble, text) {
  bubble.querySelector('[data-llamabot="message-body"]').innerHTML = renderer.markdownParser.parse(text);
  bubble.setAttribute('data-raw-content', text);
}

const rows = (b) => b.querySelectorAll('[data-llamabot="message-actions"]');
const bottoms = (b) => b.querySelectorAll('[data-llamabot="copy-bottom-btn"]');
const tick = () => new Promise((r) => setImmediate(r));

async function withFakeTimers(fn) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms) => { timers.push({ f, ms }); return timers.length; };
  try { return await fn(); } finally { globalThis.setTimeout = real; }
}

// ---------------------------------------------------------------------------

test('a reply still streaming has no bottom Copy button yet', () => {
  const { r } = makeRenderer();
  const bubble = r.addMessage('', 'ai', CHUNK('c1'));
  stream(r, bubble, LONG.slice(0, 200));
  assert.equal(bottoms(bubble).length, 0);
});

test('finalizing adds exactly one bottom Copy button, outside message-body', () => {
  const { r } = makeRenderer();
  const bubble = r.addMessage('', 'ai', CHUNK('c1'));
  stream(r, bubble, LONG);
  r.finalizeAiMessages();

  const [btn] = bottoms(bubble);
  assert.ok(btn, 'no bottom button after finalize');
  assert.equal(bottoms(bubble).length, 1);
  assert.equal(btn.tagName, 'BUTTON');
  assert.equal(btn.getAttribute('aria-label'), 'Copy message');
  assert.equal(btn.closest('[data-llamabot="message-body"]'), null, 'inside message-body: a rewrite would wipe it');
  assert.equal(bubble.children[bubble.children.length - 1], btn.parentElement, 'not at the bottom of the bubble');
});

test('repeated finalize / addCopyButton / resume never duplicates either control', () => {
  const { r } = makeRenderer();
  const bubble = r.addMessage('', 'ai', CHUNK('c1'));
  stream(r, bubble, LONG.slice(0, 50));
  for (let i = 0; i < 3; i++) {
    r.addCopyButton(bubble);
    r.finalizeAiMessages();
  }
  r.replaceLastAiMessage(LONG);       // resume after a reconnect
  r.replaceLastAiMessage(LONG + '!'); // and a second one
  r.finalizeAiMessages();

  assert.equal(rows(bubble).length, 1, 'second top row');
  assert.equal(bottoms(bubble).length, 1, 'second bottom button');
});

test('the bottom button survives a stream resume rewriting the body', () => {
  const { r } = makeRenderer();
  const bubble = r.addMessage('', 'ai', CHUNK('c1'));
  stream(r, bubble, 'partial');
  r.finalizeAiMessages();
  r.replaceLastAiMessage(LONG);
  assert.equal(bottoms(bubble).length, 1);
});

test('the bottom button copies the WHOLE raw markdown, checks for 1.5s, announces', async () => {
  const { r } = makeRenderer();
  const bubble = r.addMessage('', 'ai', CHUNK('c1'));
  stream(r, bubble, LONG);
  r.finalizeAiMessages();
  copied.length = 0; announced.length = 0; timers.length = 0;

  const [btn] = bottoms(bubble);
  const idle = btn.innerHTML;
  await withFakeTimers(async () => { btn.click(); await tick(); });

  assert.equal(copied[0], LONG, 'clipboard must hold line 1 through line 120');
  assert.match(copied[0], /^1\. line 1\n/);
  assert.match(copied[0], /120\. line 120$/);
  assert.match(btn.innerHTML, /fa-check/);
  assert.deepEqual(announced, ['Copied']);
  const restore = timers.find((t) => t.ms === 1500);
  assert.ok(restore, 'no 1.5s restore');
  restore.f();
  assert.equal(btn.innerHTML, idle);
});

test('the top button shares the same handler', async () => {
  const { r } = makeRenderer();
  const bubble = r.addMessage('', 'ai', CHUNK('c1'));
  stream(r, bubble, LONG);
  r.finalizeAiMessages();
  copied.length = 0; announced.length = 0;

  const top = bubble.querySelector('[data-llamabot="copy-btn"]');
  assert.equal(top.getAttribute('aria-label'), 'Copy message');
  await withFakeTimers(async () => { top.click(); await tick(); });
  assert.equal(copied[0], LONG);
  assert.deepEqual(announced, ['Copied']);
});

test('a reply loaded from history is already final and has its bottom button', () => {
  const { r } = makeRenderer();
  const bubble = r.addMessage(LONG, 'ai', { id: 'm1', type: 'ai' });
  assert.equal(bottoms(bubble).length, 1);
});

test('human messages keep the top-only copy button', () => {
  const { r } = makeRenderer();
  const bubble = r.addMessage('hello', 'human');
  r.finalizeAiMessages();
  assert.equal(bubble.querySelectorAll('[data-llamabot="copy-btn"]').length, 1);
  assert.equal(bottoms(bubble).length, 0);
});

test('the top control row is the first child, so it can be sticky', () => {
  const { r } = makeRenderer();
  const ai = r.addMessage('', 'ai', CHUNK('c1'));
  assert.equal(ai.children[0].getAttribute('data-llamabot'), 'message-actions');
  const human = r.addMessage('hello', 'human');
  assert.equal(human.children[0].getAttribute('data-llamabot'), 'message-actions');
});

// --- CSS ----------------------------------------------------------------------

function block(re) {
  const m = re.exec(CSS);
  assert.ok(m, `missing CSS: ${re}`);
  const start = m.index + m[0].length;
  let depth = 1, i = start;
  while (depth && i < CSS.length) { if (CSS[i] === '{') depth++; if (CSS[i] === '}') depth--; i++; }
  return CSS.slice(start, i - 1);
}

test('touch screens (hover: none) always show the copy buttons', () => {
  const touch = block(/@media\s*\(hover:\s*none\)\s*\{/);
  assert.match(touch, /\[data-llamabot="copy-btn"\][^{]*\{[^}]*opacity:\s*1/);
});

test('the top control row is sticky', () => {
  const row = block(/\[data-llamabot="ai-message"\] \[data-llamabot="message-actions"\][^{]*\{/);
  assert.match(row, /position:\s*sticky/);
});

test('the bottom button is visible without hover and has a focus ring', () => {
  const btn = block(/\n\[data-llamabot="copy-bottom-btn"\]\s*\{/);
  assert.doesNotMatch(btn, /opacity:\s*0[^.]/);
  const focus = block(/\[data-llamabot="copy-bottom-btn"\]:focus-visible[^{]*\{/);
  assert.match(focus, /outline:/);
});
