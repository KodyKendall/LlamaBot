import assert from 'node:assert/strict';
import test from 'node:test';

import { StepStatusPill, stepPillView, formatStepElapsed } from '../../frontend/chat/ui/StepStatusPill.js';

function fakeElement() {
  const classes = new Set(['hidden']);
  const attrs = {};
  const listeners = {};
  return {
    textContent: '',
    hidden: true,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
    },
    setAttribute: (k, v) => { attrs[k] = v; },
    getAttribute: (k) => attrs[k],
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    click: () => listeners.click?.(),
  };
}

function setup({ thread = 't1' } = {}) {
  let now = 1_000_000;
  const element = fakeElement();
  const textEl = fakeElement();
  const stopButton = fakeElement();
  const stops = [];
  const announced = [];
  const pill = new StepStatusPill({
    element, textEl, stopButton,
    getThreadId: () => thread,
    onStopTool: (tid) => stops.push(['tool', tid]),
    onStopRun: (tid) => stops.push(['run', tid]),
    announce: (t) => announced.push(t),
    now: () => now,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  return { pill, element, textEl, stopButton, stops, announced, tick: (ms) => { now += ms; pill.render(); }, now: () => now };
}

test('elapsed reads like "1m 05s"', () => {
  assert.equal(formatStepElapsed(5_000), '5s');
  assert.equal(formatStepElapsed(65_000), '1m 05s');
  assert.equal(formatStepElapsed(220_000), '3m 40s');
});

test('shows the step and a ticking timer, no Stop before 2 minutes', () => {
  const s = setup();
  s.pill.handleFrame({ type: 'step_status', state: 'running', thread_id: 't1', kind: 'model',
    label: 'Waiting for the AI model', started_at: (s.now() - 65_000) / 1000 });
  assert.equal(s.element.classList.contains('hidden'), false);
  assert.equal(s.textEl.textContent, 'Waiting for the AI model · 1m 05s');
  assert.equal(s.stopButton.hidden, true);
  assert.equal(s.element.classList.contains('stalled'), false);
});

test('turns amber with a named Stop button past 2 minutes, and Stop on a tool stops only the tool', () => {
  const s = setup();
  s.pill.handleFrame({ type: 'step_status', state: 'running', thread_id: 't1', kind: 'tool',
    name: 'bash_command', label: 'Running a command', started_at: (s.now() - 110_000) / 1000 });
  assert.equal(s.stopButton.hidden, true);
  s.tick(15_000);
  assert.equal(s.element.classList.contains('stalled'), true);
  assert.equal(s.stopButton.hidden, false);
  assert.equal(s.stopButton.getAttribute('aria-label'), 'Stop running a command');
  assert.match(s.textEl.textContent, /^Running a command · 2m 05s/);
  s.stopButton.click();
  assert.deepEqual(s.stops, [['tool', 't1']]);
  assert.match(s.textEl.textContent, /^Stopping running a command/);
});

test('Stop on a stalled model step stops the run', () => {
  const s = setup();
  s.pill.handleFrame({ type: 'step_status', state: 'running', thread_id: 't1', kind: 'model',
    label: 'Waiting for the AI model', started_at: (s.now() - 130_000) / 1000 });
  s.stopButton.click();
  assert.deepEqual(s.stops, [['run', 't1']]);
});

test('a message mid-tool asks to stop it and read the message', () => {
  const s = setup();
  s.pill.handleFrame({ type: 'step_busy', thread_id: 't1', kind: 'tool', name: 'bash_command',
    label: 'Running a command', started_at: (s.now() - 252_000) / 1000 });
  assert.equal(s.textEl.textContent, 'Leo is running a command for 4m 12s. Stop it and read your message?');
  assert.equal(s.stopButton.hidden, false);
});

test('idle frame and turn end hide the pill; other threads do not show', () => {
  const s = setup();
  s.pill.handleFrame({ type: 'step_status', state: 'running', thread_id: 't2', kind: 'model',
    label: 'Waiting for the AI model', started_at: s.now() / 1000 });
  assert.equal(s.element.classList.contains('hidden'), true);
  s.pill.handleFrame({ type: 'step_status', state: 'running', thread_id: 't1', kind: 'model',
    label: 'Waiting for the AI model', started_at: s.now() / 1000 });
  assert.equal(s.element.classList.contains('hidden'), false);
  s.pill.handleFrame({ type: 'step_status', state: 'idle', thread_id: 't1' });
  assert.equal(s.element.classList.contains('hidden'), true);
  s.pill.handleFrame({ type: 'step_status', state: 'running', thread_id: 't1', kind: 'model',
    label: 'Waiting for the AI model', started_at: s.now() / 1000 });
  s.pill.clearThread('t1');
  assert.equal(s.element.classList.contains('hidden'), true);
});

test('screen readers hear the stall politely, at most once every 30 seconds', () => {
  const s = setup();
  s.pill.handleFrame({ type: 'step_status', state: 'running', thread_id: 't1', kind: 'tool',
    label: 'Running a command', started_at: (s.now() - 119_000) / 1000 });
  assert.equal(s.announced.length, 0);
  s.tick(2_000);
  assert.equal(s.announced.length, 1);
  for (let i = 0; i < 10; i++) s.tick(1_000);
  assert.equal(s.announced.length, 1);
  s.pill.handleFrame({ type: 'step_busy', thread_id: 't1', kind: 'tool', name: 'bash_command',
    label: 'Running a command', started_at: (s.now() - 200_000) / 1000 });
  assert.equal(s.announced.length, 1, 'a new state inside 30s waits');
  s.tick(30_000);
  assert.equal(s.announced.length, 2);
});

test('pure view never shows Stop for a short step', () => {
  assert.equal(stepPillView({ kind: 'tool', label: 'Running a command', startedAt: 0 }, 5_000).showStop, false);
  assert.equal(stepPillView(null, 0).text, '');
});
