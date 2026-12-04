/**
 * CheckpointManager - Manages git-based checkpoints for code rollback
 *
 * Provides UI for:
 * - Viewing checkpoint history for a thread
 * - Showing diffs for checkpoints
 * - Rolling back to previous checkpoints
 * - Accepting/rejecting AI changes
 */

import { DiffViewer } from './DiffViewer.js';
import { GitGraphRenderer } from './GitGraphRenderer.js';
import { GitHubAuthModal } from './GitHubAuthModal.js';
import { DiscardUndoCard } from './DiscardUndoCard.js';
import { confirmLargeDiscard, needsStrongWarning } from './discardWarning.js';
import {
  describeSaveStatus, undoChangesConfirmText, DOT_LABEL, HEADER_TEXT, DATA_BACKUP_TEXT, showDiscardBanner,
} from './saveStatus.js';
import { VersionsSection } from './VersionsSection.js';

export class CheckpointManager {
  constructor(chatApp) {
    this.chatApp = chatApp;
    this.currentThreadId = null;
    this.checkpoints = [];
    this.currentHead = null;
    this.isVisible = false;
    this.diffViewer = null;
    this.badgeCheckInterval = null;
    this.gitGraphRenderer = new GitGraphRenderer(this);
    this.gitHubAuthModal = new GitHubAuthModal();
    this.selectedCommit = null;
    this.graphData = null;
    // The way back from a discard, in the chat itself (see DiscardUndoCard.js).
    this.undoCard = new DiscardUndoCard({
      onUndo: (backupRef) => this.undoDiscard(backupRef),
      onDismiss: (backupRef) => this.dismissDiscard(backupRef),
    });

    this.initializeUI();
  }

  /**
   * Initialize the checkpoint panel UI
   */
  initializeUI() {
    // Get existing checkpoint button from header
    this.checkpointButton = document.querySelector('[data-llamabot="checkpoint-btn"]');
    if (this.checkpointButton) {
      this.checkpointButton.onclick = () => this.togglePanel();
    }

    // The neutral "changes not yet saved" dot on the History button (LP-46)
    this.unsavedBadge = document.querySelector('[data-llamabot="unsaved-badge"]');

    // Create checkpoint panel (hidden by default)
    this.checkpointPanel = this.createCheckpointPanel();

    // Whole-app saved versions (LP-47), above the Git checkpoints.
    this.versions = new VersionsSection(this.checkpointPanel.querySelector('.versions-mount'));

    // A discard still waiting for its undo shows in the chat after a reload.
    // Must run after this.checkpointPanel is set (it used to run inside
    // createCheckpointPanel and silently returned early).
    this.refreshDiscardUndo();

    // Attach to DOM
    const chatSection = document.querySelector('.chat-section');
    if (chatSection) {
      chatSection.appendChild(this.checkpointPanel);
    }

    // Initial save-status check, then poll (also keeps "2 min ago" fresh)
    this.refreshSaveStatus();
    this.startBadgePolling();
  }

  /**
   * Poll the save status every 30 seconds
   */
  startBadgePolling() {
    // Clear any existing interval
    if (this.badgeCheckInterval) {
      clearInterval(this.badgeCheckInterval);
    }

    // Poll every 30 seconds
    this.badgeCheckInterval = setInterval(() => {
      this.updateUnsavedBadge();
    }, 30000);
  }

  /**
   * Kept for existing callers: the badge now follows the save status.
   */
  updateUnsavedBadge() {
    return this.refreshSaveStatus();
  }

  /**
   * Read GET /api/checkpoints/status and show it on the badge and in the panel (LP-46).
   */
  async refreshSaveStatus() {
    try {
      const response = await fetch('/api/checkpoints/status', { credentials: 'same-origin' });
      if (!response.ok) return;
      this.saveStatus = await response.json();
    } catch (error) {
      console.warn('Could not check save status:', error);
      return;
    }
    this.renderSaveStatus();
  }

  renderSaveStatus() {
    const view = describeSaveStatus(this.saveStatus);

    if (this.unsavedBadge) {
      this.unsavedBadge.classList.toggle('hidden', !view.showDot);
      this.unsavedBadge.setAttribute('aria-label', DOT_LABEL);
    }
    if (this.checkpointButton) {
      this.checkpointButton.setAttribute('aria-label',
        view.showDot ? `Version history, ${DOT_LABEL.toLowerCase()}` : 'Version history');
    }

    const panel = this.checkpointPanel;
    if (!panel) return;
    const q = (sel) => panel.querySelector(sel);
    q('.save-status')?.setAttribute('data-state', view.state);
    // The live region only changes with the state, so a screen reader hears each
    // change once, not "2 min ago… 3 min ago…" on every poll.
    const text = q('.save-status-text');
    if (text && text.textContent !== view.text) text.textContent = view.text;
    const time = q('.save-status-time');
    if (time) time.textContent = view.time;
    const detail = q('.save-status-detail');
    if (detail) {
      detail.textContent = view.detail;
      detail.classList.toggle('hidden', !view.detail);
    }
    const icon = q('.save-status-icon');
    if (icon) {
      icon.className = 'save-status-icon fa-solid ' + ({
        saved: 'fa-circle-check', working: 'fa-spinner fa-spin', 'not-saved': 'fa-circle-info',
        off: 'fa-circle-pause',
      }[view.state] || 'fa-circle-notch');
    }
    q('.save-status-header')?.classList.toggle('hidden', view.autosaveOff);
    const skippedBox = q('.save-status-skipped');
    if (skippedBox) {
      skippedBox.classList.toggle('hidden', !view.skipped?.length);
      const list = q('.save-status-skipped-list');
      if (list) {
        list.textContent = '';
        for (const path of view.skipped || []) {
          const li = document.createElement('li');
          li.textContent = path;
          list.appendChild(li);
        }
      }
    }
    q('.btn-save-now')?.classList.toggle('hidden', !view.showSaveNow);
    q('.save-status-autosave-link')?.classList.toggle('hidden', !view.autosaveOff);

    // "Changed since last save" (and Undo changes, inside it) only when there is something.
    const dirty = this.saveStatus ? !this.saveStatus.clean : false;
    q('.save-status-files-toggle')?.classList.toggle('hidden', !dirty);
    if (!dirty) {
      q('.changed-files-section')?.classList.add('hidden');
      q('.save-status-files-toggle')?.setAttribute('aria-expanded', 'false');
    }
  }

  /**
   * "Save now": one checkpoint of everything not yet in a save point.
   */
  async saveNow() {
    // LP-54: never an alert(). The outcome shows in the panel: a failed save is
    // recorded server-side and comes back through /status with honest wording.
    this.showPanelMessage('');
    try {
      const response = await fetch('/api/checkpoints', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Saved your recent changes' })
      });
      if (response.ok) {
        await response.json();
        this.fetchCheckpoints();
      } else if (response.status === 409) {
        // A coding task is still editing: a real reason, worth saying as is.
        const errorData = await response.json().catch(() => ({}));
        this.showPanelMessage(errorData.detail || '');
      }
    } catch (error) {
      console.error('Error saving:', error);
      this.showPanelMessage("Couldn't reach Leo to save. Your app is still running.");
    }
    await this.refreshSaveStatus();
    this.checkUncommittedChanges();
  }

  /** One line of inline status in the History panel (role=status, polite). */
  showPanelMessage(message) {
    const el = this.checkpointPanel?.querySelector('.checkpoint-panel-message');
    if (!el) return;
    el.textContent = message || '';
    el.classList.toggle('hidden', !message);
  }

  /**
   * Create the checkpoint toggle button
   */
  createCheckpointButton() {
    const button = document.createElement('button');
    button.className = 'checkpoint-button';
    button.innerHTML = '🔖 Checkpoints';
    button.title = 'View and manage code checkpoints';
    button.onclick = () => this.togglePanel();
    return button;
  }

  /**
   * Create the checkpoint panel structure
   */
  createCheckpointPanel() {
    const panel = document.createElement('div');
    panel.className = 'checkpoint-panel hidden';
    panel.dataset.llamabot = 'checkpoint-panel';
    panel.innerHTML = `
      <div class="checkpoint-panel-header">
        <h3><i class="fa-solid fa-clock-rotate-left"></i> History</h3>
        <button class="save-checkpoint-btn" title="Save checkpoint">
          <i class="fa-solid fa-plus"></i>
        </button>
        <button class="sync-github-btn" title="Push to remote">
          <i class="fa-solid fa-cloud-arrow-up"></i>
        </button>
        <button class="pull-github-btn" title="Check for updates">
          <i class="fa-solid fa-cloud-arrow-down"></i>
          <span class="pull-updates-badge hidden"></span>
        </button>
        <button class="github-auth-btn" title="Contact kody@llamapress.ai for your code">
          <i class="fa-brands fa-github"></i>
        </button>
        <button class="expand-history-btn" title="Open full git history">
          <i class="fa-solid fa-up-right-and-down-left-from-center"></i>
        </button>
        <button class="close-checkpoint-panel" title="Close">✕</button>
      </div>
      <div class="pull-updates-panel hidden">
        <div class="pull-updates-status">
          <i class="fa-solid fa-spinner fa-spin"></i> Checking for updates…
        </div>
        <button class="btn-pull-updates hidden">
          <i class="fa-solid fa-cloud-arrow-down"></i> <span class="btn-pull-updates-text">Update now</span>
        </button>
        <div class="pull-branch-switcher">
          <label class="pull-branch-label">Branch</label>
          <select class="pull-branch-select"></select>
        </div>
      </div>
      <div class="versions-mount"></div>
      <div class="save-status" data-llamabot="save-status" data-state="unknown">
        <p class="save-status-header">${HEADER_TEXT}</p>
        <div class="save-status-row">
          <i class="save-status-icon fa-solid fa-circle-notch" aria-hidden="true"></i>
          <div class="save-status-body">
            <span class="save-status-text" role="status" aria-live="polite">Checking save status…</span><span class="save-status-time"></span>
            <span class="save-status-detail hidden"></span>
            <a class="save-status-autosave-link hidden" href="/settings#autosave" target="_blank" rel="noopener">Auto-save setting</a>
          </div>
          <button type="button" class="btn-save-now hidden">Save now</button>
        </div>
        <p class="checkpoint-panel-message hidden" role="status" aria-live="polite"></p>
        <details class="save-status-skipped hidden">
          <summary>Show skipped files</summary>
          <ul class="save-status-skipped-list"></ul>
        </details>
        <button type="button" class="save-status-files-toggle hidden" aria-expanded="false" aria-controls="changed-since-last-save">
          Changed since last save <i class="fa-solid fa-chevron-down uncommitted-expand-icon" aria-hidden="true"></i>
        </button>
        <div class="changed-files-section hidden" id="changed-since-last-save">
          <div class="uncommitted-file-list"></div>
          <button type="button" class="btn-discard-changes">Undo changes since last save</button>
        </div>
        <p class="save-status-note save-status-data-note">${DATA_BACKUP_TEXT}</p>
        <button type="button" class="btn-undo-discard-quiet hidden">Restore files from an earlier discard</button>
      </div>
      <div class="discard-undo-banner hidden">
        <div class="discard-undo-info">
          <i class="fa-solid fa-rotate-left"></i>
          <span class="discard-undo-text">Discarded changes are recoverable</span>
        </div>
        <div class="discard-undo-actions">
          <button type="button" class="btn-undo-discard" title="Restore the changes you last discarded">
            Undo discard
          </button>
          <button type="button" class="btn-dismiss-discard" aria-label="Dismiss the discarded files notice">
            Dismiss
          </button>
        </div>
      </div>
      <div class="save-checkpoint-form hidden">
        <input type="text" class="checkpoint-message-input" placeholder="Describe your changes...">
        <div class="save-checkpoint-actions">
          <button class="btn-save-checkpoint"><i class="fa-solid fa-check"></i> Save</button>
          <button class="btn-cancel-checkpoint">Cancel</button>
        </div>
      </div>
      <div class="checkpoint-panel-content" tabindex="0">
        <div class="checkpoint-list"></div>
        <div class="checkpoint-empty-state hidden">
          <p>No history yet</p>
          <small>Click + to save a checkpoint</small>
        </div>
      </div>
      <div class="checkpoint-detail-panel hidden">
        <div class="checkpoint-detail-header">
          <span class="checkpoint-detail-sha" title="Click to copy"></span>
          <button class="checkpoint-detail-close" title="Close">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>
        <div class="checkpoint-detail-body">
          <div class="checkpoint-detail-message"></div>
          <div class="checkpoint-detail-meta"></div>
          <div class="checkpoint-detail-files">
            <div class="checkpoint-detail-files-header">
              <i class="fa-regular fa-file-code"></i> Changed Files
            </div>
            <div class="checkpoint-detail-files-list"></div>
          </div>
        </div>
        <div class="checkpoint-detail-actions">
          <button type="button" class="btn-detail-rollback" aria-describedby="go-back-help">
            <i class="fa-solid fa-rotate-left" aria-hidden="true"></i> Go back to this version
          </button>
          <small class="go-back-help" id="go-back-help">Your current version is saved first.</small>
          <button class="btn-detail-diff">
            <i class="fa-solid fa-code-compare"></i> View Full Diff
          </button>
        </div>
      </div>
    `;

    // Add close button handler
    const closeBtn = panel.querySelector('.close-checkpoint-panel');
    closeBtn.onclick = () => this.togglePanel();

    // Add save checkpoint button handler
    const saveBtn = panel.querySelector('.save-checkpoint-btn');
    saveBtn.onclick = () => this.showSaveCheckpointForm();

    // Add sync to GitHub button handler
    const syncBtn = panel.querySelector('.sync-github-btn');
    syncBtn.onclick = () => this.syncToGitHub();

    // Add pull-updates button handler (toggles the updates popover)
    const pullBtn = panel.querySelector('.pull-github-btn');
    pullBtn.onclick = () => this.toggleUpdatesPanel();

    // Add "Update now" button handler
    const doPullBtn = panel.querySelector('.btn-pull-updates');
    doPullBtn.onclick = () => this.pullFromGitHub();

    // Add branch switcher handler
    const branchSelect = panel.querySelector('.pull-branch-select');
    branchSelect.onchange = (e) => this.switchBranch(e.target.value);

    // Add GitHub auth button handler (disabled unless ENABLE_GITHUB_BUTTON is set)
    const ghAuthBtn = panel.querySelector('.github-auth-btn');
    if (window.ENABLE_GITHUB_BUTTON) {
      ghAuthBtn.onclick = () => this.gitHubAuthModal.start();
      ghAuthBtn.title = 'Connect GitHub';
    } else {
      ghAuthBtn.disabled = true;
      ghAuthBtn.classList.add('github-auth-btn-disabled');
    }

    // Add expand to full page button handler
    const expandBtn = panel.querySelector('.expand-history-btn');
    expandBtn.onclick = () => this.openFullHistoryPage();

    // Add discard changes button handler
    const discardBtn = panel.querySelector('.btn-discard-changes');
    discardBtn.onclick = () => this.discardUncommittedChanges();

    // Undo the last discard — a discard now snapshots first, so it is recoverable
    const undoDiscardBtn = panel.querySelector('.btn-undo-discard');
    undoDiscardBtn.onclick = () => this.undoDiscard();
    // LP-54: the banner can be dismissed (the backup is kept), and the backup
    // stays reachable after the banner is gone.
    panel.querySelector('.btn-dismiss-discard').onclick = () => {
      if (this.latestDiscardRef) this.dismissDiscard(this.latestDiscardRef);
    };
    panel.querySelector('.btn-undo-discard-quiet').onclick = () => this.undoDiscard();

    // "Changed since last save" expands the file list (with Undo changes inside)
    const filesToggle = panel.querySelector('.save-status-files-toggle');
    filesToggle.onclick = () => this.toggleUncommittedFileList();

    // "Save now" (shown only when something isn't in a save point)
    panel.querySelector('.btn-save-now').onclick = () => this.saveNow();

    // Add form handlers
    const saveFormBtn = panel.querySelector('.btn-save-checkpoint');
    const cancelFormBtn = panel.querySelector('.btn-cancel-checkpoint');
    const messageInput = panel.querySelector('.checkpoint-message-input');

    saveFormBtn.onclick = () => this.saveCheckpoint();
    cancelFormBtn.onclick = () => this.hideSaveCheckpointForm();

    // Allow Enter key to submit
    messageInput.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.saveCheckpoint();
      } else if (e.key === 'Escape') {
        this.hideSaveCheckpointForm();
      }
    };

    // Add detail panel handlers
    const detailCloseBtn = panel.querySelector('.checkpoint-detail-close');
    detailCloseBtn.onclick = () => this.hideCommitDetail();

    const detailSha = panel.querySelector('.checkpoint-detail-sha');
    detailSha.onclick = () => {
      if (this.selectedCommit) {
        navigator.clipboard.writeText(this.selectedCommit.sha).then(() => {
          this.showSuccess('SHA copied to clipboard');
        });
      }
    };

    const detailRollbackBtn = panel.querySelector('.btn-detail-rollback');
    detailRollbackBtn.onclick = () => {
      if (this.selectedCommit) {
        this.confirmRollback(this.selectedCommit.sha);
      }
    };

    const detailDiffBtn = panel.querySelector('.btn-detail-diff');
    detailDiffBtn.onclick = () => {
      if (this.selectedCommit) {
        this.showDiff(this.selectedCommit.sha);
      }
    };

    return panel;
  }

  /**
   * Show the save checkpoint form
   */
  showSaveCheckpointForm() {
    const form = this.checkpointPanel.querySelector('.save-checkpoint-form');
    const input = this.checkpointPanel.querySelector('.checkpoint-message-input');
    form.classList.remove('hidden');
    input.value = '';
    input.focus();
  }

  /**
   * Hide the save checkpoint form
   */
  hideSaveCheckpointForm() {
    const form = this.checkpointPanel.querySelector('.save-checkpoint-form');
    form.classList.add('hidden');
  }

  /**
   * Save a new checkpoint with the user's message
   */
  async saveCheckpoint() {
    const input = this.checkpointPanel.querySelector('.checkpoint-message-input');
    const message = input.value.trim();

    if (!message) {
      this.showError('Please enter a description for your checkpoint');
      return;
    }

    try {
      const response = await fetch('/api/checkpoints', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          description: message
        })
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.detail || `Failed to save checkpoint: ${response.statusText}`);
      }

      const data = await response.json();

      // Hide form and refresh list
      this.hideSaveCheckpointForm();
      this.showSuccess(data.skipped ? 'Everything is already saved' : `Checkpoint saved: ${message}`);
      this.fetchCheckpoints();
      this.refreshSaveStatus();
      this.checkUncommittedChanges();

    } catch (error) {
      console.error('Error saving checkpoint:', error);
      // The server's detail is already one plain sentence (LP-20).
      this.showError(error.message);
    }
  }

  /**
   * Toggle checkpoint panel visibility
   */
  togglePanel() {
    this.isVisible = !this.isVisible;

    if (this.isVisible) {
      this.checkpointPanel.classList.remove('hidden');
      this.versions.refresh();
      this.fetchCheckpoints();
      this.refreshSaveStatus();
      this.checkUncommittedChanges();
      this.checkRemoteStatus(); // refresh the "updates available" badge
    } else {
      this.checkpointPanel.classList.add('hidden');
      this.checkpointPanel.querySelector('.pull-updates-panel').classList.add('hidden');
      this.versions.stop();
    }
  }

  /**
   * Fill the "Changed since last save" list (one click down — never a headline count).
   */
  async checkUncommittedChanges() {
    try {
      const response = await fetch('/api/checkpoints/uncommitted', {
        credentials: 'same-origin'
      });

      if (!response.ok) {
        throw new Error(`Failed to check changed files: ${response.statusText}`);
      }

      const data = await response.json();
      const fileList = this.checkpointPanel.querySelector('.uncommitted-file-list');

      if (data.has_changes) {
        this.renderUncommittedFileList(data.changed_files || [], data.untracked_files || []);
      } else {
        fileList.innerHTML = '';
      }

    } catch (error) {
      console.warn('Could not list changed files:', error);
    }
  }

  /**
   * Render the list of uncommitted files
   */
  renderUncommittedFileList(changedFiles, untrackedFiles) {
    const fileList = this.checkpointPanel.querySelector('.uncommitted-file-list');

    const modifiedHtml = changedFiles.map(file => `
      <div class="uncommitted-file-item modified">
        <i class="fa-solid fa-pen"></i>
        <span class="uncommitted-file-name">${this.escapeHtml(file)}</span>
        <span class="uncommitted-file-type">modified</span>
      </div>
    `).join('');

    const newHtml = untrackedFiles.map(file => `
      <div class="uncommitted-file-item new">
        <i class="fa-solid fa-plus"></i>
        <span class="uncommitted-file-name">${this.escapeHtml(file)}</span>
        <span class="uncommitted-file-type">new file</span>
      </div>
    `).join('');

    fileList.innerHTML = modifiedHtml + newHtml;
  }

  /**
   * Toggle the uncommitted file list visibility
   */
  toggleUncommittedFileList() {
    const fileList = this.checkpointPanel.querySelector('.changed-files-section');
    const expandIcon = this.checkpointPanel.querySelector('.uncommitted-expand-icon');
    const toggle = this.checkpointPanel.querySelector('.save-status-files-toggle');

    if (fileList.classList.contains('hidden')) {
      this.checkUncommittedChanges();
      toggle?.setAttribute('aria-expanded', 'true');
      fileList.classList.remove('hidden');
      expandIcon.classList.remove('fa-chevron-down');
      expandIcon.classList.add('fa-chevron-up');
    } else {
      toggle?.setAttribute('aria-expanded', 'false');
      fileList.classList.add('hidden');
      expandIcon.classList.remove('fa-chevron-up');
      expandIcon.classList.add('fa-chevron-down');
    }
  }

  /**
   * Discard all uncommitted changes
   */
  async discardUncommittedChanges() {
    // Ask for the size first: one edit gets the light confirm, a whole
    // never-committed app gets a modal that says so (LP-7, 0.7.15).
    let changes;
    try {
      const response = await fetch('/api/checkpoints/uncommitted', { credentials: 'same-origin' });
      if (!response.ok) throw new Error(response.statusText);
      changes = await response.json();
    } catch (error) {
      this.showError('Could not check what would be discarded: ' + error.message);
      return;
    }

    if (needsStrongWarning(changes)) {
      const choice = await this.confirmLargeDiscard(changes);
      if (choice === 'checkpoint') {
        if (!this.isVisible) this.togglePanel();
        this.showSaveCheckpointForm();
        return;
      }
      if (choice !== 'discard') return;
    } else if (!confirm(undoChangesConfirmText(changes.total_count))) {
      // The backend snapshots everything first, so this is recoverable — say so
      // rather than scaring people with the old "cannot be undone".
      return;
    }

    try {
      const response = await fetch('/api/checkpoints/discard', {
        method: 'POST',
        credentials: 'same-origin'
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.detail || `Failed to discard changes: ${response.statusText}`);
      }

      const data = await response.json();

      // Refresh the Rails iframe to show reverted state
      if (this.chatApp.iframeManager) {
        this.chatApp.iframeManager.refreshRailsApp((callback) => this.chatApp.getRailsDebugInfo(callback));
      }

      this.showSuccess(data.backup_ref
        ? `${data.message} — click "Undo discard" to get them back.`
        : data.message);
      this.checkUncommittedChanges(); // Update banner
      this.updateUnsavedBadge(); // Update badge after discarding
      this.refreshDiscardUndo(); // Offer the way back

    } catch (error) {
      console.error('Error discarding changes:', error);
      this.showError('Failed to discard changes: ' + error.message);
    }
  }

  /**
   * The strong discard warning (a modal). Its own method so tests can stub it.
   */
  confirmLargeDiscard(changes) {
    return confirmLargeDiscard(changes);
  }

  /**
   * Show or hide the "Undo discard" banner based on whether a snapshot exists,
   * and the chat's Undo card based on whether a discard is still pending.
   */
  async refreshDiscardUndo() {
    const banner = this.checkpointPanel?.querySelector('.discard-undo-banner');

    try {
      const response = await fetch('/api/checkpoints/discard/backups', {
        credentials: 'same-origin'
      });
      if (!response.ok) throw new Error(response.statusText);

      const data = await response.json();
      this.undoCard.render(data.backups);
      if (!banner) return;
      const latest = data.has_backups ? data.backups[0] : null;
      const show = showDiscardBanner(latest);
      this.latestDiscardRef = latest?.ref || null;
      banner.classList.toggle('hidden', !show);
      // The backup outlives the banner: Undo stays one click away in the panel.
      this.checkpointPanel?.querySelector('.btn-undo-discard-quiet')
        ?.classList.toggle('hidden', !latest || show);

      if (show) {
        banner.querySelector('.discard-undo-text').textContent =
          `${latest.file_count} discarded file(s) can still be restored`;
      }
    } catch (error) {
      // Never block the panel on this — worst case the undo button stays hidden.
      console.error('Error checking discard backups:', error);
      banner?.classList.add('hidden');
      this.checkpointPanel?.querySelector('.btn-undo-discard-quiet')?.classList.add('hidden');
    }
  }

  /**
   * Restore the changes a discard threw away (the latest one, by default).
   */
  async undoDiscard(backupRef = null) {
    try {
      const response = await fetch('/api/checkpoints/discard/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(backupRef ? { backup_ref: backupRef } : {})
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.detail || `Failed to undo: ${response.statusText}`);
      }

      const data = await response.json();

      if (!data.success) {
        this.showError(data.message);
        return;
      }

      if (this.chatApp.iframeManager) {
        this.chatApp.iframeManager.refreshRailsApp((callback) => this.chatApp.getRailsDebugInfo(callback));
      }

      this.showSuccess(data.message);
      this.checkUncommittedChanges();
      this.updateUnsavedBadge();

    } catch (error) {
      console.error('Error undoing discard:', error);
      this.showError('Failed to undo discard: ' + error.message);
    } finally {
      // Success clears the card; a failure re-enables its button.
      this.refreshDiscardUndo();
    }
  }

  /**
   * Take down the chat's Undo card for a discard. The backup is kept, so the
   * panel's "Undo discard" still works.
   */
  async dismissDiscard(backupRef) {
    try {
      await fetch('/api/checkpoints/discard/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ backup_ref: backupRef })
      });
    } catch (error) {
      console.error('Error dismissing discard:', error);
    }
    this.refreshDiscardUndo();
  }

  /**
   * Sync commits to GitHub (git push)
   */
  async syncToGitHub() {
    // Confirm with user
    if (!confirm('Push all commits to GitHub? This will sync your local changes with the remote repository.')) {
      return;
    }
    await this.pushToGitHub({ allowSignIn: true });
  }

  /**
   * POST /api/git/push once. The server already syncs credentials and retries on
   * an auth failure (LP-20); when it still can't push and this box offers GitHub
   * sign-in it says `needs_github_auth`, and we open the sign-in modal and push
   * once more after it completes. Never loops: the retry has allowSignIn false.
   */
  async pushToGitHub({ allowSignIn }) {
    const syncBtn = this.checkpointPanel.querySelector('.sync-github-btn');
    try {
      syncBtn.disabled = true;
      syncBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';

      const response = await fetch('/api/git/push', {
        method: 'POST',
        credentials: 'same-origin'
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.detail || "Couldn't push to GitHub right now. Please try again in a moment.");
      }

      const data = await response.json();

      if (data.success) {
        this.showSuccess(data.message);
        // Refresh the uncommitted changes banner to reflect current state
        await this.checkUncommittedChanges();
      } else if (data.needs_github_auth && allowSignIn && window.ENABLE_GITHUB_BUTTON) {
        this.gitHubAuthModal.start({
          onAuthenticated: () => this.pushToGitHub({ allowSignIn: false }),
        });
      } else {
        this.showError(data.message || "Couldn't push to GitHub right now. Please try again in a moment.");
      }

    } catch (error) {
      console.error('Error pushing to GitHub:', error);
      this.showError(error.message);
    } finally {
      syncBtn.disabled = false;
      syncBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-up"></i>';
    }
  }

  /**
   * Show/hide the "updates available" popover under the header.
   */
  toggleUpdatesPanel() {
    const panel = this.checkpointPanel.querySelector('.pull-updates-panel');
    const willShow = panel.classList.contains('hidden');
    panel.classList.toggle('hidden');
    if (willShow) {
      this.checkRemoteStatus(); // re-check each time it's opened
    }
  }

  /**
   * Ask the backend whether this box is behind the remote, and populate the
   * branch switcher. Drives the badge on the pull button and the popover text.
   */
  async checkRemoteStatus() {
    const badge = this.checkpointPanel.querySelector('.pull-updates-badge');
    const statusEl = this.checkpointPanel.querySelector('.pull-updates-status');
    const updateBtn = this.checkpointPanel.querySelector('.btn-pull-updates');
    const select = this.checkpointPanel.querySelector('.pull-branch-select');

    try {
      const response = await fetch('/api/git/remote-status', { credentials: 'same-origin' });
      const data = await response.json();

      if (!response.ok || !data.success) {
        statusEl.innerHTML = '<i class="fa-solid fa-circle-exclamation"></i> Couldn\'t check for updates.';
        updateBtn.classList.add('hidden');
        badge.classList.add('hidden');
        return;
      }

      // Populate branch switcher
      select.innerHTML = '';
      (data.branches || []).forEach((name) => {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        if (name === data.branch) opt.selected = true;
        select.appendChild(opt);
      });

      // Badge + status text
      if (data.behind > 0) {
        badge.textContent = data.behind;
        badge.classList.remove('hidden');
        this.checkpointPanel.querySelector('.pull-github-btn').classList.add('has-updates');
        const word = data.behind === 1 ? 'update' : 'updates';
        statusEl.innerHTML = `<i class="fa-solid fa-circle-arrow-down"></i> ${data.behind} ${word} available on <strong>${data.branch}</strong>.`;
        this.checkpointPanel.querySelector('.btn-pull-updates-text').textContent =
          `Update now (${data.behind})`;
        updateBtn.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
        this.checkpointPanel.querySelector('.pull-github-btn').classList.remove('has-updates');
        statusEl.innerHTML = `<i class="fa-solid fa-circle-check"></i> You're up to date on <strong>${data.branch}</strong>.`;
        updateBtn.classList.add('hidden');
      }
    } catch (error) {
      console.error('Error checking for updates:', error);
      statusEl.innerHTML = '<i class="fa-solid fa-circle-exclamation"></i> Couldn\'t check for updates.';
      updateBtn.classList.add('hidden');
    }
  }

  /**
   * Pull the latest code for the current branch and restart LlamaPress.
   */
  async pullFromGitHub() {
    if (!confirm('Update this app to the latest version? It will restart and the page will reload automatically.')) {
      return;
    }

    const updateBtn = this.checkpointPanel.querySelector('.btn-pull-updates');
    const original = updateBtn.innerHTML;
    try {
      updateBtn.disabled = true;
      updateBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Updating…';

      const response = await fetch('/api/git/pull', {
        method: 'POST',
        credentials: 'same-origin'
      });
      const data = await response.json();

      if (response.ok && data.success) {
        this.showSuccess(data.message || 'Update applied — restarting.');
        this.checkpointPanel.querySelector('.pull-updates-panel').classList.add('hidden');
        this.fetchCheckpoints();
        await this.checkRemoteStatus();
        // Give Rails a moment to come back up, then reload the embedded app.
        if (this.chatApp.iframeManager) {
          setTimeout(() => {
            this.chatApp.iframeManager.refreshRailsApp((callback) => this.chatApp.getRailsDebugInfo(callback));
          }, 4000);
        }
      } else {
        this.showError(data.message || 'Failed to update');
      }
    } catch (error) {
      console.error('Error pulling updates:', error);
      this.showError('Failed to update: ' + error.message);
    } finally {
      updateBtn.disabled = false;
      updateBtn.innerHTML = original;
    }
  }

  /**
   * Switch to a different branch, pull its latest code, and restart LlamaPress.
   */
  async switchBranch(branch) {
    if (!branch) return;
    if (!confirm(`Switch this app to branch "${branch}"? It will update and restart, and the page will reload automatically.`)) {
      this.checkRemoteStatus(); // reset the dropdown to the current branch
      return;
    }

    const select = this.checkpointPanel.querySelector('.pull-branch-select');
    try {
      select.disabled = true;

      const response = await fetch('/api/git/checkout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch })
      });
      const data = await response.json();

      if (response.ok && data.success) {
        this.showSuccess(data.message || `Switched to ${branch} — restarting.`);
        this.checkpointPanel.querySelector('.pull-updates-panel').classList.add('hidden');
        this.fetchCheckpoints();
        await this.checkRemoteStatus();
        if (this.chatApp.iframeManager) {
          setTimeout(() => {
            this.chatApp.iframeManager.refreshRailsApp((callback) => this.chatApp.getRailsDebugInfo(callback));
          }, 4000);
        }
      } else {
        this.showError(data.message || `Failed to switch to ${branch}`);
        this.checkRemoteStatus();
      }
    } catch (error) {
      console.error('Error switching branch:', error);
      this.showError('Failed to switch branch: ' + error.message);
      this.checkRemoteStatus();
    } finally {
      select.disabled = false;
    }
  }

  /**
   * Fetch all checkpoints (not filtered by thread)
   */
  async fetchCheckpoints() {
    try {
      // Fetch both checkpoints and git graph data in parallel
      const [checkpointsResponse, graphData] = await Promise.all([
        fetch('/api/checkpoints', { credentials: 'same-origin' }),
        this.gitGraphRenderer.fetchGraphData()
      ]);

      if (!checkpointsResponse.ok) {
        throw new Error(`Failed to fetch checkpoints: ${checkpointsResponse.statusText}`);
      }

      const data = await checkpointsResponse.json();
      this.checkpoints = data.checkpoints || [];
      this.graphData = graphData;

      // Get current HEAD commit to mark which checkpoint we're on
      await this.fetchCurrentHead();

      this.renderCheckpointList();

    } catch (error) {
      console.error('Error fetching checkpoints:', error);
      this.showError('Failed to load checkpoints');
    }
  }

  /**
   * Fetch current git HEAD to identify which checkpoint is active
   */
  async fetchCurrentHead() {
    try {
      const response = await fetch('/api/checkpoints/current-head', {
        credentials: 'same-origin'
      });

      if (response.ok) {
        const data = await response.json();
        this.currentHead = data.head_sha;
      }
    } catch (error) {
      console.warn('Could not fetch current HEAD:', error);
      this.currentHead = null;
    }
  }

  /**
   * Render the checkpoint list
   */
  renderCheckpointList() {
    const listContainer = this.checkpointPanel.querySelector('.checkpoint-list');
    const emptyState = this.checkpointPanel.querySelector('.checkpoint-empty-state');

    // Check for errors in graph data
    if (this.graphData?.error) {
      listContainer.innerHTML = `
        <div class="checkpoint-error-state">
          <i class="fa-solid fa-circle-exclamation"></i>
          <p>Failed to load git history</p>
          <pre class="error-detail">${this.escapeHtml(this.graphData.error)}</pre>
          <button class="btn-retry-fetch" onclick="window.checkpointManager?.fetchCheckpoints()">
            <i class="fa-solid fa-rotate-right"></i> Retry
          </button>
        </div>
      `;
      emptyState.classList.add('hidden');
      return;
    }

    // Use graph data commits if available, otherwise fall back to checkpoints
    const commits = this.graphData?.commits || [];
    const totalCommits = commits.length;

    if (totalCommits === 0 && this.checkpoints.length === 0) {
      listContainer.innerHTML = '';
      emptyState.classList.remove('hidden');
      return;
    }

    emptyState.classList.add('hidden');

    // Render using graph data for visualization
    if (totalCommits > 0) {
      listContainer.innerHTML = commits.map((commit, index) => {
        const nextCommit = index < totalCommits - 1 ? commits[index + 1] : null;
        const prevCommit = index > 0 ? commits[index - 1] : null;
        return this.renderGraphCommitItem(commit, index, totalCommits, nextCommit, prevCommit);
      }).join('');
    } else {
      // Fallback to old checkpoint rendering
      listContainer.innerHTML = this.checkpoints.map(checkpoint => {
        return this.renderCheckpointItem(checkpoint);
      }).join('');
    }

    // Add event listeners to buttons
    this.attachCheckpointEventListeners();

    // Attach git hash copy handlers
    this.gitGraphRenderer.attachCopyHandlers(listContainer);
  }

  /**
   * Render a single checkpoint item (legacy fallback)
   */
  renderCheckpointItem(checkpoint) {
    const timestamp = this.formatTimestamp(checkpoint.created_at);
    const fileCount = checkpoint.changed_files_count || 0;
    const isCurrent = this.currentHead && checkpoint.checkpoint_id.startsWith(this.currentHead);
    const currentIndicator = isCurrent ? '<i class="fa-solid fa-location-dot"></i> ' : '';

    return `
      <div class="checkpoint-item ${isCurrent ? 'current-checkpoint' : ''}" data-checkpoint-id="${checkpoint.checkpoint_id}">
        <div class="checkpoint-header">
          <span class="checkpoint-status">${currentIndicator}</span>
          <span class="checkpoint-description">${this.escapeHtml(checkpoint.description)}</span>
        </div>
        <div class="checkpoint-meta">
          <span class="checkpoint-time"><i class="fa-regular fa-clock"></i> ${timestamp}</span>
          <span class="checkpoint-files-toggle" data-checkpoint-id="${checkpoint.checkpoint_id}">
            <i class="fa-regular fa-file-code"></i> ${fileCount} file${fileCount !== 1 ? 's' : ''} <i class="fa-solid fa-chevron-down expand-icon"></i>
          </span>
        </div>
        <div class="checkpoint-file-list hidden" data-checkpoint-id="${checkpoint.checkpoint_id}">
          <div class="checkpoint-file-list-loading">Loading...</div>
        </div>
        <div class="checkpoint-actions">
          <button class="btn-rollback" data-checkpoint-id="${checkpoint.checkpoint_id}" ${isCurrent ? 'disabled' : ''}>
            <i class="fa-solid fa-check"></i> ${isCurrent ? 'Current' : 'Apply'}
          </button>
          <button class="btn-view-diff" data-checkpoint-id="${checkpoint.checkpoint_id}">
            <i class="fa-solid fa-code-compare"></i> View Changes
          </button>
        </div>
      </div>
    `;
  }

  /**
   * Render a commit item as a simple linear list (no branch visualization)
   */
  renderGraphCommitItem(commit, index, totalCommits, nextCommit, prevCommit) {
    const timestamp = this.gitGraphRenderer.formatTimestamp(commit.timestamp);
    const fileCount = commit.changed_files_count || 0;
    const isCurrent = this.currentHead && commit.sha.startsWith(this.currentHead);

    // Truncate commit message
    const truncatedMessage = commit.subject.length > 50
      ? commit.subject.substring(0, 47) + '...'
      : commit.subject;

    // Render refs (branch/tag badges)
    const refsHtml = commit.refs && commit.refs.length > 0
      ? commit.refs.slice(0, 3).map(ref => `<span class="git-ref-badge">${this.escapeHtml(ref)}</span>`).join('')
      : '';

    return `
      <div class="checkpoint-item git-commit-item ${isCurrent ? 'current-checkpoint' : ''}"
           data-checkpoint-id="${commit.sha}"
           data-commit-index="${index}">
        <div class="checkpoint-content">
          <div class="checkpoint-header">
            ${isCurrent ? '<i class="fa-solid fa-location-dot current-indicator"></i>' : ''}
            <span class="checkpoint-description" title="${this.escapeHtml(commit.subject)}">
              ${this.escapeHtml(truncatedMessage)}
            </span>
          </div>
          <div class="git-commit-refs-row">${refsHtml}</div>
          <div class="checkpoint-meta">
            <span class="checkpoint-time"><i class="fa-regular fa-clock"></i> ${timestamp}</span>
            <span class="git-commit-sha-badge" data-sha="${commit.sha}" title="Click to copy">
              ${commit.short_sha}
            </span>
            <span class="checkpoint-files-count">
              <i class="fa-regular fa-file-code"></i> ${fileCount}
            </span>
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Attach event listeners to checkpoint action buttons
   */
  attachCheckpointEventListeners() {
    // File list toggle (for legacy items)
    this.checkpointPanel.querySelectorAll('.checkpoint-files-toggle').forEach(toggle => {
      toggle.onclick = () => {
        const checkpointId = toggle.dataset.checkpointId;
        this.toggleFileList(checkpointId, toggle);
      };
    });

    // View diff buttons
    this.checkpointPanel.querySelectorAll('.btn-view-diff').forEach(btn => {
      btn.onclick = () => {
        const checkpointId = btn.dataset.checkpointId;
        this.showDiff(checkpointId);
      };
    });

    // Rollback buttons
    this.checkpointPanel.querySelectorAll('.btn-rollback').forEach(btn => {
      btn.onclick = () => {
        const checkpointId = btn.dataset.checkpointId;
        this.confirmRollback(checkpointId);
      };
    });

    // Git commit items - click to show detail panel
    this.checkpointPanel.querySelectorAll('.git-commit-item').forEach(item => {
      item.onclick = (e) => {
        // Don't trigger if clicking on the graph node (which copies SHA)
        if (e.target.closest('.git-graph-node') || e.target.closest('.git-commit-sha-badge')) {
          return;
        }
        const commitIndex = parseInt(item.dataset.commitIndex, 10);
        if (this.graphData?.commits && this.graphData.commits[commitIndex]) {
          this.showCommitDetail(this.graphData.commits[commitIndex]);
        }
      };
    });

    // SHA badge click to copy
    this.checkpointPanel.querySelectorAll('.git-commit-sha-badge').forEach(badge => {
      badge.onclick = (e) => {
        e.stopPropagation();
        const sha = badge.dataset.sha;
        if (sha) {
          navigator.clipboard.writeText(sha).then(() => {
            this.showSuccess('SHA copied to clipboard');
          });
        }
      };
    });
  }

  /**
   * Show commit detail panel with full message and file list
   */
  async showCommitDetail(commit) {
    this.selectedCommit = commit;

    const detailPanel = this.checkpointPanel.querySelector('.checkpoint-detail-panel');
    const shaEl = detailPanel.querySelector('.checkpoint-detail-sha');
    const messageEl = detailPanel.querySelector('.checkpoint-detail-message');
    const metaEl = detailPanel.querySelector('.checkpoint-detail-meta');
    const filesListEl = detailPanel.querySelector('.checkpoint-detail-files-list');

    // Populate SHA
    shaEl.textContent = commit.short_sha;
    shaEl.dataset.sha = commit.sha;

    // Populate message
    messageEl.textContent = commit.subject;

    // Populate meta
    const timestamp = this.gitGraphRenderer.formatTimestamp(commit.timestamp);
    metaEl.innerHTML = `
      <div class="detail-meta-row">
        <i class="fa-regular fa-user"></i> ${this.escapeHtml(commit.author)}
      </div>
      <div class="detail-meta-row">
        <i class="fa-regular fa-clock"></i> ${timestamp}
      </div>
    `;

    // Show loading state for files
    filesListEl.innerHTML = '<div class="loading-files">Loading files...</div>';

    // Show the panel
    detailPanel.classList.remove('hidden');
    detailPanel.classList.add('visible');

    // Highlight selected item
    this.checkpointPanel.querySelectorAll('.checkpoint-item').forEach(item => {
      item.classList.remove('selected');
    });
    const selectedItem = this.checkpointPanel.querySelector(`[data-checkpoint-id="${commit.sha}"]`);
    if (selectedItem) {
      selectedItem.classList.add('selected');
    }

    // Fetch and display changed files
    try {
      const response = await fetch(`/api/checkpoints/${commit.sha}/diff`, {
        credentials: 'same-origin'
      });

      if (response.ok) {
        const diffData = await response.json();
        const files = diffData.changed_files || [];

        if (files.length === 0) {
          filesListEl.innerHTML = '<div class="no-files">No files changed</div>';
        } else {
          filesListEl.innerHTML = files.map(file => `
            <div class="detail-file-item">
              <i class="fa-regular fa-file-code"></i>
              <span class="detail-file-name">${this.escapeHtml(file)}</span>
            </div>
          `).join('');
        }
      } else {
        filesListEl.innerHTML = '<div class="error-files">Failed to load files</div>';
      }
    } catch (error) {
      console.error('Error loading commit files:', error);
      filesListEl.innerHTML = '<div class="error-files">Failed to load files</div>';
    }
  }

  /**
   * Hide commit detail panel
   */
  hideCommitDetail() {
    this.selectedCommit = null;

    const detailPanel = this.checkpointPanel.querySelector('.checkpoint-detail-panel');
    detailPanel.classList.remove('visible');
    detailPanel.classList.add('hidden');

    // Remove selection highlight
    this.checkpointPanel.querySelectorAll('.checkpoint-item').forEach(item => {
      item.classList.remove('selected');
    });
  }

  /**
   * Toggle the file list for a checkpoint
   */
  async toggleFileList(checkpointId, toggleElement) {
    const fileList = this.checkpointPanel.querySelector(`.checkpoint-file-list[data-checkpoint-id="${checkpointId}"]`);
    const expandIcon = toggleElement.querySelector('.expand-icon');

    if (fileList.classList.contains('hidden')) {
      // Expand - show file list
      fileList.classList.remove('hidden');
      expandIcon.classList.remove('fa-chevron-down');
      expandIcon.classList.add('fa-chevron-up');

      // Fetch files if not already loaded
      if (fileList.querySelector('.checkpoint-file-list-loading')) {
        await this.loadFileList(checkpointId, fileList);
      }
    } else {
      // Collapse
      fileList.classList.add('hidden');
      expandIcon.classList.remove('fa-chevron-up');
      expandIcon.classList.add('fa-chevron-down');
    }
  }

  /**
   * Load the list of changed files for a checkpoint
   */
  async loadFileList(checkpointId, fileListElement) {
    try {
      const response = await fetch(`/api/checkpoints/${checkpointId}/diff`, {
        credentials: 'same-origin'
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch files: ${response.statusText}`);
      }

      const data = await response.json();
      const files = data.changed_files || [];

      if (files.length === 0) {
        fileListElement.innerHTML = '<div class="checkpoint-file-item no-files">No files changed</div>';
      } else {
        fileListElement.innerHTML = files.map(file => `
          <div class="checkpoint-file-item">
            <i class="fa-regular fa-file-code"></i>
            <span class="checkpoint-file-name">${this.escapeHtml(file)}</span>
          </div>
        `).join('');
      }

    } catch (error) {
      console.error('Error loading file list:', error);
      fileListElement.innerHTML = '<div class="checkpoint-file-item error">Failed to load files</div>';
    }
  }

  /**
   * Show diff for a checkpoint
   */
  async showDiff(checkpointId) {
    try {
      const response = await fetch(`/api/checkpoints/${checkpointId}/diff`, {
        credentials: 'same-origin'  // Include cookies for session auth
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch diff: ${response.statusText}`);
      }

      const diffData = await response.json();

      // Create and show diff viewer modal
      if (!this.diffViewer) {
        this.diffViewer = new DiffViewer(this);
      }
      this.diffViewer.show(diffData);

    } catch (error) {
      console.error('Error fetching diff:', error);
      this.showError('Failed to load diff');
    }
  }

  /**
   * Confirm rollback with user
   */
  confirmRollback(checkpointId) {
    const checkpoint = (this.checkpoints || []).find(cp => cp.checkpoint_id === checkpointId);
    const commit = (this.graphData?.commits || []).find(c => c.sha === checkpointId);
    const description = commit?.subject || checkpoint?.description || 'this version';

    // The server saves the current state first (LP-46), so this is not a one-way door.
    const confirmed = confirm(
      `Go back to "${description}"?\n\n` +
      `Your current version is saved first, so you can come back to it from History.`
    );

    if (confirmed) {
      this.rollback(checkpointId);
    }
  }

  /**
   * Rollback to a checkpoint
   */
  async rollback(checkpointId) {
    try {
      const response = await fetch(`/api/checkpoints/${checkpointId}/rollback`, {
        method: 'POST',
        credentials: 'same-origin',  // Include cookies for session auth
        headers: {
          'Content-Type': 'application/json'
        }
      });

      if (!response.ok) {
        throw new Error(`Rollback failed: ${response.statusText}`);
      }

      const data = await response.json();

      if (data.success) {
        // Automatically refresh Rails iframe to show rolled-back code
        if (this.chatApp.iframeManager) {
          this.chatApp.iframeManager.refreshRailsApp((callback) => this.chatApp.getRailsDebugInfo(callback));
        }

        this.showSuccess(data.saved_before_restore
          ? 'Went back to that version. Your previous version is saved in History.'
          : 'Went back to that version.');
        this.refreshSaveStatus();
        // Refresh checkpoint list
        this.fetchCheckpoints();
      } else {
        throw new Error('Rollback was not successful');
      }

    } catch (error) {
      console.error('Error during rollback:', error);
      this.showError('Failed to rollback: ' + error.message);
    }
  }

  /**
   * Accept a checkpoint (mark as accepted)
   */
  async acceptCheckpoint(checkpointId) {
    try {
      const response = await fetch(`/api/checkpoints/${checkpointId}/accept`, {
        method: 'POST',
        credentials: 'same-origin',  // Include cookies for session auth
        headers: {
          'Content-Type': 'application/json'
        }
      });

      if (!response.ok) {
        throw new Error(`Failed to accept checkpoint: ${response.statusText}`);
      }

      // Refresh checkpoint list to show updated status
      this.fetchCheckpoints();

    } catch (error) {
      console.error('Error accepting checkpoint:', error);
      this.showError('Failed to accept checkpoint');
    }
  }

  /**
   * Get status icon based on acceptance state
   */
  getStatusIcon(isAccepted) {
    if (isAccepted === true) return '✅';
    if (isAccepted === false) return '❌';
    return '⏳'; // Pending
  }

  /**
   * Format timestamp as relative time
   */
  formatTimestamp(isoString) {
    const date = new Date(isoString);
    const now = new Date();
    const diffMs = now - date;
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'just now';
    if (diffMins < 60) return `${diffMins} min${diffMins > 1 ? 's' : ''} ago`;
    if (diffHours < 24) return `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`;
    if (diffDays < 7) return `${diffDays} day${diffDays > 1 ? 's' : ''} ago`;

    return date.toLocaleDateString();
  }

  /**
   * Escape HTML to prevent XSS
   */
  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  /**
   * Show success message
   */
  showSuccess(message) {
    // Use ChatApp's notification system if available
    if (this.chatApp.showNotification) {
      this.chatApp.showNotification(message, 'success');
    } else {
      this.showPanelMessage(message);
    }
  }

  /**
   * Show error message
   */
  showError(message) {
    // Use ChatApp's notification system if available
    if (this.chatApp.showNotification) {
      this.chatApp.showNotification(message, 'error');
    } else {
      this.showPanelMessage(message);
    }
  }

  /**
   * Update when thread changes (no longer filters by thread)
   */
  onThreadChange(threadId) {
    this.currentThreadId = threadId;
    // Don't need to refresh - we show all checkpoints regardless of thread
  }

  /**
   * Refresh checkpoints (called after AI makes changes)
   */
  refresh() {
    this.fetchCheckpoints();
  }

  /**
   * Open full-page git history view in a new tab
   */
  openFullHistoryPage() {
    window.open('/git-history', '_blank');
  }
}
