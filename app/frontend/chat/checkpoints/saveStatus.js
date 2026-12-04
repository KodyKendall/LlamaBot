/**
 * What the History panel says about saving (LP-46).
 *
 * Built only from GET /api/checkpoints/status, whose `clean` is live git status —
 * so the panel can never claim "saved" after a save that failed. There is no
 * "unsaved" count any more: a user once saw "669 unsaved changes" for work that
 * was safe on disk, and the only button on offer was Discard.
 */

export const SAVED_TEXT = 'All changes saved';
export const WORKING_TEXT = 'Saving after Leo finishes…';
// LP-54: nothing has failed, Leo just hasn't saved yet — say what will happen.
export const NOT_SAVED_TEXT = 'Leo will save your latest changes after this turn.';
// Only after a save actually failed.
export const SAVE_FAILED_TEXT = "Your latest changes aren't in a save point yet";
// LP-54: code vs data, said plainly (a customer read "save" as his records).
export const HEADER_TEXT = "Leo saves your app's code after each change.";
export const DATA_BACKUP_TEXT = 'Your data (records, uploads) is backed up separately by LlamaPress.';

/** "Saved. 1 file was skipped because it is set to be ignored." */
export function skippedNotice(count) {
  if (!count) return '';
  return count === 1
    ? 'Saved. 1 file was skipped because it is set to be ignored.'
    : `Saved. ${count} files were skipped because they are set to be ignored.`;
}
export const DOT_LABEL = 'Changes not yet saved';
// LP-49: the user turned auto-save off on purpose, so unsaved changes are expected.
export const AUTOSAVE_OFF_TEXT = 'Auto-save is off';

/** "just now", "2 min ago", "3 hours ago", "4 days ago", else the date. */
export function relativeTime(iso, now = new Date()) {
  if (!iso) return '';
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return '';
  const mins = Math.floor((now - then) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  return then.toLocaleDateString();
}

/**
 * @returns {{state: 'unknown'|'saved'|'working'|'not-saved'|'off', text: string, time: string,
 *            detail: string, showSaveNow: boolean, showDot: boolean, autosaveOff: boolean}}
 */
export function describeSaveStatus(status, now = new Date()) {
  const base = { time: '', detail: '', showSaveNow: false, showDot: false, autosaveOff: false, skipped: [] };
  if (!status) return { ...base, state: 'unknown', text: 'Checking save status…' };

  // Off (LP-49): calm and factual, never the "not saved" dot. Only an explicit
  // false counts, so an older backend without the field keeps LP-46's behaviour.
  if (status.autosave_enabled === false) {
    const ago = relativeTime(status.last_saved_at, now);
    return {
      ...base,
      state: 'off',
      text: AUTOSAVE_OFF_TEXT,
      time: ago ? ` · last saved ${ago}` : '',
      detail: status.last_save_error || '',
      showSaveNow: !status.clean,
      autosaveOff: true,
    };
  }

  // A turn that hasn't touched anything yet is still "saved"; one mid-edit is not.
  if (!status.clean && status.turn_in_progress) {
    return { ...base, state: 'working', text: WORKING_TEXT };
  }
  if (status.clean) {
    const ago = relativeTime(status.last_saved_at, now);
    const skipped = Array.isArray(status.last_save_skipped) ? status.last_save_skipped : [];
    return {
      ...base, state: 'saved', text: SAVED_TEXT, time: ago ? ` · ${ago}` : '',
      detail: skippedNotice(skipped.length), skipped,
    };
  }
  return {
    ...base,
    state: 'not-saved',
    text: status.last_save_error ? SAVE_FAILED_TEXT : NOT_SAVED_TEXT,
    detail: status.last_save_error || '',
    showSaveNow: true,
    showDot: true,
  };
}

// LP-54: a 2-month-old "N discarded file(s) can still be restored" banner was noise
// that made a customer think something was lost. The backup itself is kept.
export const DISCARD_BANNER_MAX_AGE_DAYS = 7;

/** Show the green discard banner? Only for an undismissed discard under a week old. */
export function showDiscardBanner(latest) {
  if (!latest || !latest.pending) return false;
  const age = typeof latest.age_days === 'number' ? latest.age_days : 0;
  return age < DISCARD_BANNER_MAX_AGE_DAYS;
}

/** "This will undo changes to 4 files since your last save. …" */
export function undoChangesConfirmText(count) {
  const files = `${count} file${count === 1 ? '' : 's'}`;
  // Discard snapshots first (LP-7), so "can't be undone" would be false — and
  // scaring people into keeping a change is how the old badge did harm.
  return `This will undo changes to ${files} since your last save.\n\n`
    + 'A backup is kept, so you can bring them back with "Undo discard".';
}
