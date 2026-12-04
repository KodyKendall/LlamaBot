/**
 * "Waiting for the AI model · 1m 05s" / "Running a command · 3m 40s" — what Leo
 * is doing right now and for how long (LP-58 Fix F).
 *
 * Before this the chat showed a cycling llama verb no matter what was happening,
 * so a 12-minute silent model step looked exactly like a healthy one. The backend
 * sends `step_status` frames (running / idle) per thread from
 * StepStatusMiddleware; the clock ticks here, from the step's wall-clock start,
 * so a reconnecting tab shows the true elapsed time.
 *
 * Past 2 minutes the pill turns amber and shows a Stop button (text + timer +
 * button, never colour alone). Stop on a TOOL ends just that command and lets
 * Leo read the user's message; Stop on a model step stops the turn.
 *
 * `step_busy` is the server noticing the user sent a message while a tool runs:
 * the pill asks "Leo is running … for 4m 12s. Stop it and read your message?".
 */

export const STALL_AFTER_MS = 120_000;
export const ANNOUNCE_EVERY_MS = 30_000;

export function formatStepElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  if (!m) return `${s}s`;
  return `${m}m ${String(s % 60).padStart(2, '0')}s`;
}

/**
 * Pure view of one step: `{ text, stalled, showStop, stopLabel }`.
 * `step` = { kind, label, startedAt (epoch s), busy, stopping, stallAfterMs }.
 */
export function stepPillView(step, nowMs) {
  if (!step) return { text: '', stalled: false, showStop: false, stopLabel: '' };
  const elapsedMs = nowMs - step.startedAt * 1000;
  const elapsed = formatStepElapsed(elapsedMs);
  const stalled = elapsedMs >= (step.stallAfterMs || STALL_AFTER_MS);
  const isTool = step.kind === 'tool';
  const what = (step.label || '').replace(/^./, (c) => c.toLowerCase());
  if (step.stopping) {
    return { text: `Stopping ${what}…`, stalled, showStop: false, stopLabel: '' };
  }
  if (step.busy && isTool) {
    return {
      text: `Leo is ${what} for ${elapsed}. Stop it and read your message?`,
      stalled: true,
      showStop: true,
      stopLabel: `Stop ${what} and read my message`,
    };
  }
  return {
    text: `${step.label} · ${elapsed}${stalled ? ' — taking longer than usual' : ''}`,
    stalled,
    showStop: stalled,
    stopLabel: isTool ? `Stop ${what}` : 'Stop Leo',
  };
}

export class StepStatusPill {
  /**
   * @param {object} o
   * @param {HTMLElement} o.element   pill container
   * @param {HTMLElement} o.textEl    span the text goes in
   * @param {HTMLButtonElement} o.stopButton
   * @param {() => string} o.getThreadId
   * @param {(threadId: string) => void} o.onStopTool
   * @param {(threadId: string) => void} o.onStopRun
   * @param {(text: string) => void} [o.announce]  polite live region
   */
  constructor({
    element, textEl, stopButton, getThreadId, onStopTool, onStopRun, announce,
    now = () => Date.now(), setInterval: si = (fn, ms) => setInterval(fn, ms),
    clearInterval: ci = (id) => clearInterval(id),
  }) {
    this.element = element;
    this.textEl = textEl;
    this.stopButton = stopButton;
    this.getThreadId = getThreadId;
    this.onStopTool = onStopTool;
    this.onStopRun = onStopRun;
    this.announce = announce || (() => {});
    this.now = now;
    this._setInterval = si;
    this._clearInterval = ci;
    this.steps = {};
    this.timer = null;
    this.lastAnnouncedAt = -Infinity;
    this.lastAnnouncedKey = '';
    this.stopButton?.addEventListener?.('click', () => this.stop());
  }

  handleFrame(data) {
    const tid = data.thread_id != null ? String(data.thread_id) : this.getThreadId?.();
    if (!tid) return;
    if (data.type === 'step_status' && data.state === 'running') {
      this.steps[tid] = {
        kind: data.kind,
        name: data.name,
        label: data.label,
        startedAt: data.started_at,
        stallAfterMs: (data.stall_after_s || 120) * 1000,
        busy: false,
        stopping: false,
      };
    } else if (data.type === 'step_status') {
      delete this.steps[tid];
    } else if (data.type === 'step_busy') {
      this.steps[tid] = {
        ...(this.steps[tid] || {}),
        kind: data.kind,
        name: data.name,
        label: data.label,
        startedAt: data.started_at,
        stallAfterMs: (data.stall_after_s || 120) * 1000,
        busy: true,
      };
    } else if (data.type === 'step_stopping') {
      if (this.steps[tid]) this.steps[tid].stopping = Boolean(data.stopped);
    }
    this.render();
  }

  /** A turn ended on this thread: whatever step it was in is over. */
  clearThread(threadId) {
    delete this.steps[String(threadId ?? this.getThreadId?.())];
    this.render();
  }

  current() {
    return this.steps[this.getThreadId?.()] || null;
  }

  stop() {
    const tid = this.getThreadId?.();
    const step = this.current();
    if (!tid || !step) return;
    if (step.kind === 'tool') {
      step.stopping = true;
      this.onStopTool?.(tid);
    } else {
      this.onStopRun?.(tid);
    }
    this.render();
  }

  render() {
    const step = this.current();
    const view = stepPillView(step, this.now());
    if (!step) {
      this.element?.classList.add('hidden');
      this.element?.classList.remove('stalled');
      if (this.timer !== null) {
        this._clearInterval(this.timer);
        this.timer = null;
      }
      return;
    }
    if (this.textEl) this.textEl.textContent = view.text;
    this.element?.classList.remove('hidden');
    this.element?.classList.toggle?.('stalled', view.stalled);
    if (this.stopButton) {
      this.stopButton.classList.toggle?.('hidden', !view.showStop);
      this.stopButton.hidden = !view.showStop;
      this.stopButton.setAttribute?.('aria-label', view.stopLabel || 'Stop');
    }
    this._maybeAnnounce(step, view);
    if (this.timer === null) {
      this.timer = this._setInterval(() => this.render(), 1000);
    }
  }

  /** Screen readers hear changes of state, politely, at most every 30s. */
  _maybeAnnounce(step, view) {
    const key = `${step.label}|${view.stalled}|${step.busy}|${step.stopping}`;
    if (key === this.lastAnnouncedKey) return;
    if (!view.stalled && !step.busy && !step.stopping) {
      // Ordinary step changes are not worth a word; Leo's "working" covers them.
      this.lastAnnouncedKey = key;
      return;
    }
    const t = this.now();
    if (t - this.lastAnnouncedAt < ANNOUNCE_EVERY_MS) return;
    this.lastAnnouncedAt = t;
    this.lastAnnouncedKey = key;
    this.announce(view.text);
  }
}
