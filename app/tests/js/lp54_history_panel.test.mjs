// LP-54: honest save copy, the skipped-file notice, no alert(), and a discard
// banner that goes away after a week (while the backup stays restorable).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  describeSaveStatus, skippedNotice, showDiscardBanner,
  NOT_SAVED_TEXT, SAVE_FAILED_TEXT, SAVED_TEXT, HEADER_TEXT, DATA_BACKUP_TEXT,
} from '../../frontend/chat/checkpoints/saveStatus.js';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANAGER = readFileSync(resolve(APP, 'frontend/chat/checkpoints/CheckpointManager.js'), 'utf8');
const NOW = new Date('2026-11-19T06:10:00Z');
const status = (over = {}) => ({
  clean: true, last_saved_at: '2026-11-19T06:00:00Z', turn_in_progress: false, changed_files: 0,
  last_save_error: null, autosave_enabled: true, last_save_skipped: [], save_failure_count: 0, ...over,
});

test('the copy the ticket asks for', () => {
  assert.equal(HEADER_TEXT, "Leo saves your app's code after each change.");
  assert.equal(DATA_BACKUP_TEXT, 'Your data (records, uploads) is backed up separately by LlamaPress.');
  assert.equal(NOT_SAVED_TEXT, 'Leo will save your latest changes after this turn.');
});

test('pending changes with no failure promise a save, not a problem', () => {
  const s = describeSaveStatus(status({ clean: false, changed_files: 2 }), NOW);
  assert.equal(s.text, NOT_SAVED_TEXT);
  assert.equal(s.detail, '');
});

test('failure wording appears only after a real failure', () => {
  const stuck = "Leo can't make a save point right now. Your app and your data are safe and still running. LlamaPress has been told and will fix it.";
  const s = describeSaveStatus(status({ clean: false, changed_files: 2, last_save_error: stuck, save_failure_count: 3 }), NOW);
  assert.equal(s.text, SAVE_FAILED_TEXT);
  assert.equal(s.detail, stuck);
  assert.doesNotMatch(s.text + s.detail, /try again in a moment/);
});

test('a save that skipped ignored files says so in one line and lists them', () => {
  assert.equal(skippedNotice(1), 'Saved. 1 file was skipped because it is set to be ignored.');
  assert.equal(skippedNotice(3), 'Saved. 3 files were skipped because they are set to be ignored.');
  const s = describeSaveStatus(status({ last_save_skipped: ['bin/backups/dump.sql'] }), NOW);
  assert.equal(s.text, SAVED_TEXT);
  assert.equal(s.detail, 'Saved. 1 file was skipped because it is set to be ignored.');
  assert.deepEqual(s.skipped, ['bin/backups/dump.sql']);
});

test('discard banner: only for an undismissed discard under 7 days old', () => {
  assert.equal(showDiscardBanner(null), false);
  assert.equal(showDiscardBanner({ pending: true, age_days: 0 }), true);
  assert.equal(showDiscardBanner({ pending: true, age_days: 6 }), true);
  assert.equal(showDiscardBanner({ pending: true, age_days: 7 }), false);
  assert.equal(showDiscardBanner({ pending: true, age_days: 71 }), false);
  assert.equal(showDiscardBanner({ pending: false, age_days: 0 }), false);
});

test('the History panel never calls alert()', () => {
  assert.doesNotMatch(MANAGER.replace(/\/\/.*$/gm, ''), /\balert\(/);
});

test('the discard banner has a real Dismiss button wired to the dismiss endpoint', () => {
  assert.match(MANAGER, /<button type="button" class="btn-dismiss-discard" aria-label="[^"]+">/);
  assert.match(MANAGER, /btn-dismiss-discard'\)\.onclick/);
  assert.match(MANAGER, /\/api\/checkpoints\/discard\/dismiss/);
});

// ---------------------------------------------------------------- behaviour

function node(initial = '') {
  const set = new Set(initial.split(' ').filter(Boolean));
  return {
    textContent: '',
    classList: {
      add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c),
      toggle: (c, on) => { (on ?? !set.has(c)) ? set.add(c) : set.delete(c); },
    },
    setAttribute() {}, querySelector: () => null,
  };
}

const { CheckpointManager } = await import('../../frontend/chat/checkpoints/CheckpointManager.js');

function panelManager() {
  const parts = {
    '.checkpoint-panel-message': node('hidden'), '.btn-undo-discard-quiet': node('hidden'),
    '.discard-undo-text': node(),
  };
  const banner = node('hidden');
  banner.querySelector = (sel) => parts[sel] || null;
  parts['.discard-undo-banner'] = banner;
  const m = Object.create(CheckpointManager.prototype);
  m.checkpointPanel = { querySelector: (sel) => parts[sel] || null };
  m.undoCard = { render() {} };
  m.chatApp = {};
  m.refreshSaveStatus = async () => {};
  m.checkUncommittedChanges = () => {};
  m.fetchCheckpoints = () => {};
  return { m, parts, banner };
}

test('Save now failing shows nothing blocking: no alert, status carries the message', async () => {
  const { m, parts } = panelManager();
  globalThis.alert = () => { throw new Error('alert() must not be called'); };
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ detail: 'x' }) });
  await m.saveNow();
  assert.ok(parts['.checkpoint-panel-message'].classList.contains('hidden'));
  delete globalThis.alert;
});

test('Save now with no connection says so inline', async () => {
  const { m, parts } = panelManager();
  globalThis.fetch = async () => { throw new Error('offline'); };
  await m.saveNow();
  assert.ok(!parts['.checkpoint-panel-message'].classList.contains('hidden'));
  assert.match(parts['.checkpoint-panel-message'].textContent, /still running/);
});

test('a 71-day-old discard: no banner, but Undo stays in the panel', async () => {
  const { m, parts, banner } = panelManager();
  globalThis.fetch = async () => ({ ok: true, json: async () => ({
    has_backups: true,
    backups: [{ ref: 'refs/leonardo/discard-backups/1', file_count: 6, pending: true, age_days: 71 }],
  }) });
  await m.refreshDiscardUndo();
  assert.ok(banner.classList.contains('hidden'));
  assert.ok(!parts['.btn-undo-discard-quiet'].classList.contains('hidden'));
});

test('a fresh discard shows the banner and remembers which one Dismiss takes down', async () => {
  const { m, parts, banner } = panelManager();
  globalThis.fetch = async () => ({ ok: true, json: async () => ({
    has_backups: true,
    backups: [{ ref: 'refs/leonardo/discard-backups/2', file_count: 2, pending: true, age_days: 1 }],
  }) });
  await m.refreshDiscardUndo();
  assert.ok(!banner.classList.contains('hidden'));
  assert.equal(parts['.discard-undo-text'].textContent, '2 discarded file(s) can still be restored');
  assert.equal(m.latestDiscardRef, 'refs/leonardo/discard-backups/2');
  assert.ok(parts['.btn-undo-discard-quiet'].classList.contains('hidden'));
});
