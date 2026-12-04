/**
 * Message rendering and display logic
 */

import { MarkdownParser } from './MarkdownParser.js';
import { ToolMessageRenderer } from './ToolMessageRenderer.js';

import { leoDiagnostics } from '../utils/LeoDiagnostics.js';
import {
  EFFICIENCY_WIKI_URL,
  USE_CHATGPT_LABEL,
  paywallCardCopy,
  paywallOffersChatgpt,
} from './paywallCopy.js';

const COPY_ICON = '<i class="fa-regular fa-copy" aria-hidden="true"></i>';
const CHECK_ICON = '<i class="fa-solid fa-check" aria-hidden="true"></i>';
const COPY_BOTTOM_IDLE = `${COPY_ICON}<span>Copy</span>`;
const COPY_BOTTOM_DONE = `${CHECK_ICON}<span>Copied</span>`;

let _mintedKeySeq = 0;

/**
 * A client-side message key, for when the provider gave us no id.
 *
 * Verified against langchain: ``AIMessageChunk.id`` is stable across every chunk
 * of a response AND survives merging into the final message — but it is ``None``
 * on every chunk when the provider omits it. Mid-stream is exactly the case where
 * `content` cannot identify a row (the text is half-written), so a rating with no
 * key at all is the one that gets fabricated into a placeholder row on the
 * mothership (annotation #688). A minted key beats no key.
 */
function mintMessageKey() {
  return `client-${Date.now()}-${++_mintedKeySeq}`;
}

export class MessageRenderer {
  constructor(messageHistoryElement, iframeManager = null, getRailsDebugInfoCallback = null, scrollManager = null, loadingVerbs = null, config = {}, container = null, elements = {}, faviconBadgeManager = null, appState = null) {
    this.messageHistory = messageHistoryElement;
    this.markdownParser = new MarkdownParser();
    this.toolRenderer = new ToolMessageRenderer(iframeManager, getRailsDebugInfoCallback);
    this.scrollManager = scrollManager;
    this.loadingVerbs = loadingVerbs;
    this.config = config;
    this.container = container;
    this.elements = elements;
    this.faviconBadgeManager = faviconBadgeManager;
    this.appState = appState;

    // Set up event delegation for code block copy buttons
    this.setupCodeBlockCopyHandler();
    // Set up event delegation for per-message 👍/👎 feedback buttons
    this.setupFeedbackHandler();
    // Set up event delegation for per-message reply/quote buttons
    this.setupReplyHandler();
  }

  /**
   * Add a message to the conversation window
   * @param {string} content - The content of the message
   * @param {string} type - The type of message ('human', 'ai', 'tool', 'error', 'queued', 'end')
   * @param {object} baseMessage - The base langgraph message object
   * @param {Array} attachments - Optional array of attachment metadata {filename, mime_type}
   * @returns {HTMLElement|null} The message div or null
   */
  addMessage(content, type, baseMessage = null, attachments = null) {
    if (type === 'human') {
      return this.renderHumanMessage(content, attachments);
    }

    if (type === 'ai') {
      return this.renderAiMessage(content, baseMessage);
    }

    if (type === 'tool') {
      return this.updateToolMessage(content, baseMessage);
    }

    if (type === 'error') {
      return this.renderErrorMessage(content);
    }

    if (type === 'queued') {
      return this.renderQueuedMessage(content);
    }

    if (type === 'end') {
      return this.handleEndMessage();
    }

    if (type === 'approval_request') {
      return this.renderApprovalMessage(content);
    }

    if (type === 'question_request' || type === 'uiux_question_request' || type === 'suggest_mode_switch' || type === 'implement_ticket') {
      return this.renderInterruptMessage(content);
    }

    if (type === 'system_message') {
      return this.renderSystemMessage(content);
    }

    return null;
  }

  /**
   * Render human message with markdown support, copy button, and attachment badges
   * @param {string} content - Text content of the message
   * @param {Array} attachments - Optional array of attachment metadata {filename, mime_type}
   */
  renderHumanMessage(content, attachments = []) {
    const messageDiv = document.createElement('div');
    messageDiv.setAttribute('data-llamabot', 'human-message');

    // Store raw content for copy functionality
    messageDiv.setAttribute('data-raw-content', content);

    // Parse markdown (same as AI messages)
    messageDiv.innerHTML = this.markdownParser.parse(content);

    // Apply custom CSS classes if configured
    if (this.config.cssClasses?.humanMessage) {
      messageDiv.className = this.config.cssClasses.humanMessage;
    }

    // Add attachment badges if present
    if (attachments && attachments.length > 0) {
      const attachmentContainer = this.createAttachmentBadges(attachments);
      messageDiv.appendChild(attachmentContainer);
    }

    // Add copy button for human messages with content
    if (content && content.trim()) {
      this.addCopyButton(messageDiv);
    }

    this.insertMessage(messageDiv);
    return messageDiv;
  }

  /**
   * Create attachment badges for display in message history
   * @param {Array} attachments - Array of attachment objects with filename, mime_type
   * @returns {HTMLElement} - Container with attachment badges
   */
  createAttachmentBadges(attachments) {
    const container = document.createElement('div');
    container.className = 'message-attachments';

    // Icon mapping for different file types
    const iconMap = {
      'application/pdf': 'fa-file-pdf',
      'image/png': 'fa-file-image',
      'image/jpeg': 'fa-file-image',
      'image/gif': 'fa-file-image',
      'image/webp': 'fa-file-image',
      'video/webm': 'fa-file-video',
      'video/mp4': 'fa-file-video',
      'audio/mpeg': 'fa-file-audio',
      'audio/wav': 'fa-file-audio',
    };

    attachments.forEach(attachment => {
      const badge = document.createElement('div');
      badge.className = 'message-attachment-badge';

      const icon = iconMap[attachment.mime_type] || 'fa-file';
      const filename = attachment.filename || 'attachment';

      badge.innerHTML = `
        <i class="fa-solid ${icon}"></i>
        <span class="attachment-filename" title="${filename}">${this.truncateFilename(filename)}</span>
      `;

      container.appendChild(badge);
    });

    return container;
  }

  /**
   * Truncate filename for display while preserving extension
   * @param {string} filename - The filename to truncate
   * @param {number} maxLength - Maximum length before truncation
   * @returns {string} - Truncated filename
   */
  truncateFilename(filename, maxLength = 20) {
    if (filename.length <= maxLength) return filename;
    const ext = filename.split('.').pop();
    const name = filename.slice(0, -(ext.length + 1));
    const truncatedName = name.slice(0, maxLength - ext.length - 4) + '...';
    return `${truncatedName}.${ext}`;
  }

  /**
   * Render AI message with copy button
   */
  renderAiMessage(content, baseMessage) {
    const messageDiv = document.createElement('div');
    messageDiv.setAttribute('data-llamabot', 'ai-message');

    // Ensure content is a valid string (handle undefined, null, etc.)
    const safeContent = (content !== undefined && content !== null && content !== 'undefined')
      ? String(content)
      : '';

    // Store raw markdown for copy functionality
    messageDiv.setAttribute('data-raw-content', safeContent);

    // Stable identity for feedback. Without it the mothership matched a rating to a
    // message by comparing text, so a reply truncated by a dropped socket matched nothing
    // and a placeholder row was fabricated from the fragment (annotation #688) — the real
    // message stayed unrated, and 4% of end-user annotations landed on such rows.
    //
    // Minted when the provider sent none, so a mid-stream rating is never keyless.
    const messageKey = baseMessage?.id || baseMessage?.message_key || mintMessageKey();
    messageDiv.setAttribute('data-message-key', String(messageKey));

    // The streamed text and the control row are SIBLINGS, not parent and child.
    // handleTextContent re-renders with `innerHTML =` on every chunk, which
    // destroys child nodes — so buttons appended to the bubble itself would be
    // eaten by the next chunk. Only message-body is ever rewritten.
    const body = document.createElement('div');
    body.setAttribute('data-llamabot', 'message-body');
    body.innerHTML = this.markdownParser.parse(safeContent);
    messageDiv.appendChild(body);

    // Check if this is a tool call message (OpenAI format)
    if ((content === '' || content === null) && baseMessage?.tool_calls?.length > 0) {
      messageDiv.setAttribute('data-llamabot', 'tool-message');
      // Tool bubbles render their own markup into the bubble and are not
      // streamed chunk-by-chunk, so they do not use the body/actions split.
      messageDiv.innerHTML = '';
      const toolCall = baseMessage.tool_calls[0];
      let firstArgument = toolCall.args[Object.keys(toolCall.args)[0]] || '';

      // Extract agent depth for sub-agent badge display
      const agentDepth = baseMessage.agent_depth || 0;

      // A malformed tool payload must not escape into socket.onmessage — a
      // throw here used to take down the whole chat panel for the rest of the
      // page load, not just drop this one message.
      try {
        messageDiv.innerHTML = this.toolRenderer.createCollapsibleToolMessage(
          toolCall.name,
          firstArgument,
          JSON.stringify(toolCall.args),
          '',
          agentDepth
        );
      } catch (e) {
        console.error('[MessageRenderer] tool message failed to render:', e, toolCall);
        messageDiv.innerHTML = `<div class="tool-message-fallback">${toolCall.name}</div>`;
      }
      messageDiv.id = baseMessage.tool_calls[0].id;

      // Add agent depth data attribute to the message div for CSS styling
      if (agentDepth > 0) {
        messageDiv.setAttribute('data-agent-depth', agentDepth);
      }
    } else {
      // Apply custom CSS classes if configured (only for regular AI messages, not tool messages)
      if (this.config.cssClasses?.aiMessage) {
        messageDiv.className = this.config.cssClasses.aiMessage;
      }

      // Always, including for the empty bubble the stream opens with. Rating a
      // reply is most valuable at the moment it goes wrong, which is mid-run.
      this.addCopyButton(messageDiv);
      // A bubble born with its text (history, a whole message frame) is already
      // final. A streamed one opens empty and gets this from finalizeAiMessages().
      if (safeContent.trim()) this.addBottomCopyButton(messageDiv);
    }

    this.insertMessage(messageDiv);
    return messageDiv;
  }

  /**
   * Add a copy button to a message element
   * @param {HTMLElement} messageDiv - The message element to add the button to
   */
  /**
   * Replace the newest assistant bubble's text with an authoritative version.
   *
   * Used by stream resume after a reconnect: the bubble on screen holds only the chunks
   * that survived the drop, so it can begin mid-sentence (rsb-dev 2026-08-28 rendered the
   * last 435 chars of a 906-char answer). Rewrites in place rather than appending a second
   * bubble, so a resume that fires twice cannot duplicate the reply.
   *
   * Returns true when a bubble was rewritten, false when there was nothing to rewrite.
   */
  replaceLastAiMessage(content) {
    if (typeof content !== 'string' || !content) return false;

    const bubbles = this.messageHistory?.querySelectorAll?.('[data-llamabot="ai-message"]');
    if (!bubbles || bubbles.length === 0) return false;

    const target = bubbles[bubbles.length - 1];
    // Already correct — a second resume must be a no-op, not a re-render.
    if (target.getAttribute('data-raw-content') === content) return true;

    target.setAttribute('data-raw-content', content);
    // Body only — rewriting the bubble would take the control row with it.
    const body = target.querySelector('[data-llamabot="message-body"]') || target;
    body.innerHTML = this.markdownParser.parse(content);
    target.setAttribute('data-llamabot-resumed', 'true');
    this.addCopyButton(target);  // no-op when the row is already there
    return true;
  }

  /**
   * Build the control row (copy, 👍, 👎, reply) for a message bubble.
   *
   * Idempotent: finalizeAiMessages() still sweeps at end of stream as a backstop
   * for bubbles created by other paths, and replaceLastAiMessage() calls this
   * again after a resume — neither may produce a second row.
   */
  addCopyButton(messageDiv) {
    if (messageDiv.querySelector('[data-llamabot="message-actions"]')) return;

    const actions = document.createElement('div');
    actions.setAttribute('data-llamabot', 'message-actions');

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.setAttribute('data-llamabot', 'copy-btn');
    copyBtn.setAttribute('aria-label', 'Copy message');
    copyBtn.innerHTML = COPY_ICON;
    copyBtn.title = 'Copy raw markdown';
    copyBtn.onclick = (e) => {
      e.stopPropagation();
      this.copyMessage(messageDiv, copyBtn, COPY_ICON, CHECK_ICON);
    };
    actions.appendChild(copyBtn);

    // 👍 / 👎 end-user feedback, in the same control row as copy.
    const thumbUp = document.createElement('button');
    thumbUp.setAttribute('data-llamabot', 'thumb-up-btn');
    thumbUp.innerHTML = '<i class="fa-regular fa-thumbs-up"></i>';
    thumbUp.title = 'Good response';
    actions.appendChild(thumbUp);

    const thumbDown = document.createElement('button');
    thumbDown.setAttribute('data-llamabot', 'thumb-down-btn');
    thumbDown.innerHTML = '<i class="fa-regular fa-thumbs-down"></i>';
    thumbDown.title = 'Bad response';
    actions.appendChild(thumbDown);

    // Reply/quote this message: surfaces a quote preview above the input so the
    // user can reply to this specific message and have Leo quote it back.
    const replyBtn = document.createElement('button');
    replyBtn.setAttribute('data-llamabot', 'reply-btn');
    replyBtn.innerHTML = '<i class="fa-solid fa-reply"></i>';
    replyBtn.title = 'Reply to this message';
    actions.appendChild(replyBtn);

    // FIRST in the bubble, not last: the row is position:sticky (LP-53) and a
    // sticky element can only stick from where it sits in the flow — appended
    // after a long reply it would sit at the bottom and never reach the top.
    messageDiv.insertBefore(actions, messageDiv.firstChild);
  }

  /**
   * Copy a message's full raw markdown and confirm it: checkmark for 1.5s plus a
   * polite "Copied" for screen readers. Shared by the top and bottom buttons, so
   * both always copy the same thing — data-raw-content, first line to last.
   */
  copyMessage(messageDiv, btn, idleHtml, doneHtml) {
    const rawContent = messageDiv.getAttribute('data-raw-content') || '';
    return navigator.clipboard.writeText(rawContent).then(() => {
      btn.innerHTML = doneHtml;
      window.LeoA11y?.announce('Copied');
      setTimeout(() => {
        btn.innerHTML = idleHtml;
      }, 1500);
    });
  }

  /**
   * LP-53: a Copy button at the bottom-right of a FINISHED AI reply.
   *
   * At the end of a multi-screen report the top control row is off-screen, and
   * on touch screens it never appeared (hover-only); users drag-selected and
   * pasted half-reports. This one is always visible. It lives outside
   * message-body so stream rewrites and resumes cannot wipe it, and it is only
   * added once the reply is final, so its arrival also says "Leo is done".
   * Idempotent: finalizeAiMessages() and resumes may call it again.
   */
  addBottomCopyButton(messageDiv) {
    if (messageDiv.getAttribute('data-llamabot') !== 'ai-message') return;
    if (messageDiv.querySelector('[data-llamabot="copy-bottom-btn"]')) return;

    const footer = document.createElement('div');
    footer.setAttribute('data-llamabot', 'message-footer');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-llamabot', 'copy-bottom-btn');
    btn.setAttribute('aria-label', 'Copy message');
    btn.title = 'Copy the whole message';
    btn.innerHTML = COPY_BOTTOM_IDLE;
    btn.onclick = (e) => {
      e.stopPropagation();
      this.copyMessage(messageDiv, btn, COPY_BOTTOM_IDLE, COPY_BOTTOM_DONE);
    };
    footer.appendChild(btn);
    messageDiv.appendChild(footer);
  }

  /**
   * Event delegation for per-message reply buttons. Dispatches a bubbling
   * custom event with the message's role + raw content; the app wires it to the
   * quoted-reply preview above the input.
   */
  setupReplyHandler() {
    this.messageHistory.addEventListener('click', (e) => {
      const replyBtn = e.target.closest('[data-llamabot="reply-btn"]');
      if (!replyBtn) return;

      e.stopPropagation();
      const messageDiv = replyBtn.closest('[data-raw-content]');
      const content = messageDiv?.getAttribute('data-raw-content') || '';
      if (!content.trim()) return;

      const type = messageDiv.getAttribute('data-llamabot');
      const role = type === 'ai-message' ? 'assistant' : 'user';

      this.messageHistory.dispatchEvent(new CustomEvent('llamabot:reply-to-message', {
        detail: { role, content },
        bubbles: true,
      }));
    });
  }

  /**
   * Event delegation for per-message 👍/👎 buttons.
   * 👍 sends immediately; 👎 prompts for an optional one-line note first.
   * Idempotent — re-clicking just re-sends (the mothership upserts).
   */
  setupFeedbackHandler() {
    this.messageHistory.addEventListener('click', (e) => {
      const upBtn = e.target.closest('[data-llamabot="thumb-up-btn"]');
      const downBtn = e.target.closest('[data-llamabot="thumb-down-btn"]');
      if (!upBtn && !downBtn) return;

      e.stopPropagation();
      const btn = upBtn || downBtn;
      const rating = upBtn ? 'good' : 'bad';
      const messageDiv = btn.closest('[data-llamabot="ai-message"], [data-raw-content]');
      const content = messageDiv?.getAttribute('data-raw-content') || '';
      const messageKey = messageDiv?.getAttribute('data-message-key') || null;

      let note = null;
      if (rating === 'bad') {
        // Optional one-line note for 👎; cancel (null) still sends the rating.
        note = window.prompt('What went wrong? (optional)') || null;
      }

      this.submitMessageFeedback({ rating, content, note, messageKey });

      // Visual confirmation: solid-fill the chosen thumb, reset its sibling.
      const row = messageDiv || btn.parentElement;
      const up = row.querySelector('[data-llamabot="thumb-up-btn"] i');
      const down = row.querySelector('[data-llamabot="thumb-down-btn"] i');
      if (up) up.className = rating === 'good' ? 'fa-solid fa-thumbs-up' : 'fa-regular fa-thumbs-up';
      if (down) down.className = rating === 'bad' ? 'fa-solid fa-thumbs-down' : 'fa-regular fa-thumbs-down';
    });
  }

  /**
   * POST a per-message rating to the local box, which forwards it to the mothership.
   * Best-effort: failures are logged, never surfaced to the user or blocking the chat.
   */
  submitMessageFeedback({ rating, content, note = null, messageKey = null }) {
    const threadId = this.appState?.getThreadId?.();
    if (!threadId) return;
    fetch('/api/feedback', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        thread_id: threadId,
        rating,
        scope: 'message',
        // Both: the key is what the mothership should join on, `content` stays as a
        // fallback so older mothership code goes on resolving messages as it always did.
        message_key: messageKey || undefined,
        content: content || undefined,
        note: note || undefined,
        sent_at: new Date().toISOString(),
        // Bounded, redacted browser snapshot: ws close code, reconnect count,
        // recent console output, model/mode. Without it a thumbs-down like
        // "the connection is lost" is a complaint with no evidence attached.
        debug_context: leoDiagnostics.snapshot({
          threadId,
          agentMode: this.appState?.getAgentConfig?.()?.name || null,
          llmModel: document.querySelector('[data-llamabot="model-select"]')?.value || null,
        }),
      }),
    }).catch((err) => console.warn('message feedback failed', err));
  }

  /**
   * Set up event delegation for code block copy buttons
   */
  setupCodeBlockCopyHandler() {
    this.messageHistory.addEventListener('click', (e) => {
      const copyBtn = e.target.closest('[data-llamabot="code-copy-btn"]');
      if (!copyBtn) return;

      e.stopPropagation();

      // Find the code element within the same container
      const container = copyBtn.closest('.code-block-container');
      const codeElement = container?.querySelector('pre code');

      if (codeElement) {
        const codeText = codeElement.textContent;
        navigator.clipboard.writeText(codeText).then(() => {
          // Visual feedback
          copyBtn.innerHTML = '<i class="fa-solid fa-check"></i>';
          copyBtn.classList.add('copied');
          setTimeout(() => {
            copyBtn.innerHTML = '<i class="fa-regular fa-copy"></i>';
            copyBtn.classList.remove('copied');
          }, 1500);
        });
      }
    });
  }

  /**
   * Update tool message with result
   */
  updateToolMessage(content, baseMessage) {
    const messageDiv = document.getElementById(baseMessage.tool_call_id);

    if (messageDiv) {
      messageDiv.setAttribute('data-llamabot', 'tool-message');
      this.toolRenderer.updateCollapsibleToolMessage(messageDiv, content, baseMessage);
      return messageDiv;
    }

    // TODO: Handle Claude's LLM model case where message div doesn't exist yet
    return null;
  }

  /**
   * Render or update inline thinking message
   * Creates a collapsible thinking block that persists in the message history
   * @param {string} thinkingText - The thinking content to display
   * @param {string} thinkingId - Unique ID for this thinking block (to allow updates)
   * @returns {HTMLElement} The thinking message div
   */
  renderThinkingMessage(thinkingText, thinkingId = null) {
    const id = thinkingId || `thinking-${Date.now()}`;
    let messageDiv = document.getElementById(id);

    if (!messageDiv) {
      // Create new thinking message - starts collapsed
      messageDiv = document.createElement('div');
      messageDiv.id = id;
      messageDiv.setAttribute('data-llamabot', 'thinking-message');
      messageDiv.className = 'thinking-message';
      messageDiv.innerHTML = this.createThinkingMessageHTML(thinkingText, true);
      this.insertMessage(messageDiv);
    } else {
      // Update existing thinking message
      const textEl = messageDiv.querySelector('.thinking-message-text');
      if (textEl) {
        textEl.textContent = thinkingText;
        // Auto-scroll the thinking text
        textEl.scrollTop = textEl.scrollHeight;
      }
    }

    return messageDiv;
  }

  /**
   * Create HTML for thinking message
   * @param {string} text - The thinking text
   * @param {boolean} collapsed - Whether to start collapsed
   * @returns {string} HTML string
   */
  createThinkingMessageHTML(text, collapsed = false, isStreaming = true) {
    const escapedText = this.escapeHtml(text);
    const expandedClass = collapsed ? '' : 'expanded';
    const streamingClass = isStreaming ? 'streaming' : '';

    return `
      <div class="thinking-message-content ${expandedClass} ${streamingClass}">
        <div class="thinking-message-header" onclick="this.parentElement.classList.toggle('expanded');">
          <span class="thinking-label">thinking...</span>
        </div>
        <div class="thinking-message-text">${escapedText}</div>
      </div>
    `;
  }

  /**
   * Collapse a thinking message (called when streaming ends)
   * Removes expanded class and stops shimmer animation
   * @param {string} thinkingId - The ID of the thinking message to collapse
   */
  collapseThinkingMessage(thinkingId) {
    const messageDiv = document.getElementById(thinkingId);
    if (messageDiv) {
      const content = messageDiv.querySelector('.thinking-message-content');
      if (content) {
        content.classList.remove('expanded');
        content.classList.remove('streaming');
      }
    }
  }

  /**
   * Fold a finished turn's thinking rows into one, kept right above the answer
   * The surviving row holds every step's text, so nothing is lost on expand
   * @param {string[]} thinkingIds - IDs of the thinking messages from this turn
   */
  mergeThinkingMessages(thinkingIds) {
    const divs = thinkingIds.map((id) => document.getElementById(id)).filter(Boolean);
    if (divs.length < 2) return;

    const keep = divs[divs.length - 1];
    const text = divs
      .map((d) => d.querySelector('.thinking-message-text')?.textContent || '')
      .filter(Boolean)
      .join('\n\n');
    divs.slice(0, -1).forEach((d) => d.remove());

    const textEl = keep.querySelector('.thinking-message-text');
    if (textEl) textEl.textContent = text;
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
   * Render error message
   */
  renderErrorMessage(content) {
    const messageDiv = document.createElement('div');
    messageDiv.setAttribute('data-llamabot', 'error-message');
    messageDiv.textContent = content;

    // Apply custom CSS classes if configured
    if (this.config.cssClasses?.errorMessage) {
      messageDiv.className = this.config.cssClasses.errorMessage;
    }

    this.insertMessage(messageDiv);

    // Stop the thinking indicator when an error occurs
    this.stopThinking();

    // Play error sound
    const taskErrorSound = document.getElementById('taskErrorSound');
    if (taskErrorSound) {
      taskErrorSound.play().catch(() => {
        // Sound playback failed (likely due to autoplay restrictions)
      });
    }

    // Show error badge on favicon (red)
    if (this.faviconBadgeManager) {
      this.faviconBadgeManager.showError();
    }

    return messageDiv;
  }

  /**
   * Stop the thinking indicator and restore input state
   */
  stopThinking() {
    // Stop cycling verbs
    if (this.loadingVerbs) {
      this.loadingVerbs.stopCycling();
    }

    // Hide thinking area in input area - use scoped elements if available
    const thinkingArea = this.elements?.thinkingArea || document.getElementById('thinkingArea');
    if (thinkingArea) {
      thinkingArea.classList.add('hidden');
      thinkingArea.innerHTML = '';
    }

    // Restore original placeholder text - use scoped elements if available
    const messageInput = this.elements?.messageInput || document.getElementById('messageInput');
    if (messageInput) {
      messageInput.placeholder = 'Ask Leonardo...';
    }

    // Stop favicon thinking indicator (as safety net - showError/showComplete also stop it)
    if (this.faviconBadgeManager) {
      this.faviconBadgeManager.stopThinking();
    }
  }

  /**
   * Render queued message
   */
  renderQueuedMessage(content) {
    const messageDiv = document.createElement('div');
    messageDiv.setAttribute('data-llamabot', 'queued-message');
    messageDiv.textContent = content;

    // Apply custom CSS classes if configured
    if (this.config.cssClasses?.queuedMessage) {
      messageDiv.className = this.config.cssClasses.queuedMessage;
    }

    this.insertMessage(messageDiv);
    return messageDiv;
  }

  /**
   * Render approval request card (HTML content from MessageHandler)
   */
  renderApprovalMessage(htmlContent) {
    const messageDiv = document.createElement('div');
    messageDiv.setAttribute('data-llamabot', 'approval-message');
    messageDiv.innerHTML = htmlContent;
    this.insertMessage(messageDiv);
    this.stopThinking();
    return messageDiv;
  }

  /**
   * Render interrupt-based message (question card or mode switch card)
   */
  renderInterruptMessage(htmlContent) {
    const messageDiv = document.createElement('div');
    messageDiv.setAttribute('data-llamabot', 'interrupt-message');
    messageDiv.innerHTML = htmlContent;
    this.insertMessage(messageDiv);
    this.stopThinking();
    return messageDiv;
  }

  /**
   * Render system message (e.g. cancellation notice)
   */
  renderSystemMessage(content) {
    const messageDiv = document.createElement('div');
    messageDiv.setAttribute('data-llamabot', 'system-message');
    messageDiv.textContent = content;
    this.insertMessage(messageDiv);
    return messageDiv;
  }

  /**
   * Render paywall card with upgrade CTA
   *
   * `detail` is the paywall_hit frame — {block_reason, plan, resets_at}. The
   * copy depends on all three (a paying customer must never be told they are out
   * of FREE messages, and a spend ceiling is not a message count), so it lives in
   * paywallCopy.js where it is tested on its own. An older mothership sends none
   * of the fields and the fallbacks there reproduce the pre-0.7.7 card exactly.
   */
  renderPaywallMessage(upgradeUrl, detail = {}) {
    const { title, subtitle } = paywallCardCopy(detail);
    const messageDiv = document.createElement('div');
    messageDiv.setAttribute('data-llamabot', 'paywall-message');
    messageDiv.innerHTML = `
      <div class="paywall-card-icon">
        <i class="fa-solid fa-crown"></i>
      </div>
      <div class="paywall-card-body">
        <div class="paywall-card-title"></div>
        <div class="paywall-card-subtitle"></div>
        <button type="button" class="paywall-card-cta" data-llamabot="paywall-use-chatgpt" hidden>
          <i class="fa-solid fa-key"></i>
          <span></span>
        </button>
        <a href="${upgradeUrl}" target="_blank" rel="noopener noreferrer" class="paywall-card-cta">
          <i class="fa-solid fa-bolt"></i>
          <span>Upgrade to keep building</span>
        </a>
        <a href="${EFFICIENCY_WIKI_URL}" target="_blank" rel="noopener noreferrer" class="paywall-card-link">
          Use your messages efficiently
        </a>
      </div>
    `;
    // textContent, not innerHTML: the copy carries a rendered clock time from the
    // mothership payload, so it is not a trusted literal.
    messageDiv.querySelector('.paywall-card-title').textContent = title;
    messageDiv.querySelector('.paywall-card-subtitle').textContent = subtitle;

    // The way out that needs no upgrade: the customer's own ChatGPT plan. Shown
    // first, and only when the box's policy would actually run it.
    const useChatgpt = messageDiv.querySelector('[data-llamabot="paywall-use-chatgpt"]');
    if (useChatgpt && paywallOffersChatgpt(detail)) {
      useChatgpt.querySelector('span').textContent = USE_CHATGPT_LABEL;
      useChatgpt.hidden = false;
      useChatgpt.addEventListener('click', () => {
        window.dispatchEvent(new CustomEvent('llamabot:use-chatgpt', { detail: { resend: true } }));
        if (window.posthog) {
          window.posthog.capture('paywall_use_chatgpt_clicked', { plan: detail.plan });
        }
      });
    }

    const cta = messageDiv.querySelector('a.paywall-card-cta');
    if (cta) {
      cta.addEventListener('click', () => {
        if (window.posthog) {
          window.posthog.capture('paywall_upgrade_clicked', {
            upgrade_url: upgradeUrl,
            block_reason: detail.block_reason,
            plan: detail.plan,
          });
        }
      });
    }

    this.insertMessage(messageDiv);
    this.stopThinking();

    if (window.posthog) {
      window.posthog.capture('paywall_hit', {
        block_reason: detail.block_reason,
        plan: detail.plan,
      });
    }

    return messageDiv;
  }

  /**
   * Handle end of stream
   */
  handleEndMessage() {
    // Stop the thinking indicator
    this.stopThinking();

    // Finalize all AI messages (add copy buttons to those that don't have them)
    this.finalizeAiMessages();

    // Play task completed sound
    const taskCompletedSound = document.getElementById('taskCompletedSound');
    if (taskCompletedSound) {
      taskCompletedSound.play().catch(() => {
        // Sound playback failed (likely due to autoplay restrictions)
      });
    }

    // Show completion badge on favicon (green)
    if (this.faviconBadgeManager) {
      this.faviconBadgeManager.showComplete();
    }

    // Emit custom event for other components to handle
    window.dispatchEvent(new CustomEvent('streamEnded'));

    // Trigger auto-backup if enabled
    this.triggerAutoBackup();

    return null;
  }

  /**
   * Trigger non-blocking auto-backup on task completion
   */
  triggerAutoBackup() {
    // Check if auto-backup is enabled (default: on)
    if (localStorage.getItem('autoBackupEnabled') === 'false') return;

    const statusEl = document.querySelector('[data-llamabot="backup-status"]');
    if (!statusEl) return;

    statusEl.textContent = 'saving...';
    statusEl.className = 'backup-status backup-status--active';

    fetch('/api/auto-backup', { method: 'POST' })
      .then(res => res.json())
      .then(data => {
        if (data.status === 'skipped') {
          statusEl.textContent = 'not saved';
          statusEl.className = 'backup-status backup-status--error';
          setTimeout(() => {
            statusEl.textContent = '';
            statusEl.className = 'backup-status';
          }, 5000);
          return;
        }
        if (data.status === 'started' && data.backup_id) {
          this.pollBackupStatus(data.backup_id, statusEl);
        }
      })
      .catch(() => {
        statusEl.textContent = '';
        statusEl.className = 'backup-status';
      });
  }

  /**
   * Poll backup status until complete
   */
  pollBackupStatus(backupId, statusEl) {
    const poll = () => {
      fetch(`/api/auto-backup/${backupId}/status`)
        .then(res => res.json())
        .then(data => {
          if (data.status === 'running') {
            setTimeout(poll, 5000);
          } else if (data.status === 'completed') {
            statusEl.textContent = 'saved!';
            statusEl.className = 'backup-status backup-status--done';
            setTimeout(() => {
              statusEl.textContent = '';
              statusEl.className = 'backup-status';
            }, 3000);
          } else {
            statusEl.textContent = 'backup failed';
            statusEl.className = 'backup-status backup-status--error';
            setTimeout(() => {
              statusEl.textContent = '';
              statusEl.className = 'backup-status';
            }, 5000);
          }
        })
        .catch(() => {
          statusEl.textContent = '';
          statusEl.className = 'backup-status';
        });
    };
    setTimeout(poll, 5000);
  }

  /**
   * Finalize all AI messages by adding copy buttons to those that don't have them
   * Called when streaming ends to add copy buttons to streamed messages
   */
  finalizeAiMessages() {
    const aiMessages = this.messageHistory.querySelectorAll('[data-llamabot="ai-message"]');
    aiMessages.forEach(messageDiv => {
      // Skip if no content
      const rawContent = messageDiv.getAttribute('data-raw-content');
      if (!rawContent || rawContent.trim() === '') {
        return;
      }

      // Both idempotent. The top row usually exists already (added when the
      // bubble opened); the bottom button marks the reply as finished.
      this.addCopyButton(messageDiv);
      this.addBottomCopyButton(messageDiv);
    });
  }

  /**
   * Insert message into the message history
   */
  insertMessage(messageDiv) {
    // Simply append to the end of message history
    // (scroll button is now in input-area, not message-history)
    this.messageHistory.appendChild(messageDiv);

    // Increment unread count if user is not at bottom
    if (this.scrollManager) {
      this.scrollManager.incrementUnreadCount();
    }

    // Auto-scroll if user is already at bottom
    // Use requestAnimationFrame to ensure DOM has updated
    if (this.scrollManager) {
      requestAnimationFrame(() => {
        this.scrollManager.scrollToBottom();
      });
    }
  }

  /**
   * Reposition AI message to be below all tool messages
   * This keeps the streaming AI response at the bottom during tool calls
   */
  repositionAiMessageBelowTools(aiMessageDiv) {
    if (!aiMessageDiv || !aiMessageDiv.parentNode) return;

    // Find all tool messages
    const allMessages = Array.from(this.messageHistory.children);
    const toolMessages = allMessages.filter(msg => msg.getAttribute('data-llamabot') === 'tool-message');

    // If no tool messages, the AI message should stay where it is
    if (toolMessages.length === 0) return;

    // Find the last tool message
    const lastToolMessage = toolMessages[toolMessages.length - 1];

    // Move AI message after the last tool message (if it's not already there)
    const aiMessageIndex = allMessages.indexOf(aiMessageDiv);
    const lastToolIndex = allMessages.indexOf(lastToolMessage);

    // Only reposition if AI message is BEFORE the last tool message
    if (aiMessageIndex < lastToolIndex) {
      // Find thinking message (should stay at bottom)
      const thinkingMessage = allMessages.find(msg => msg.getAttribute('data-llamabot') === 'thinking-message');

      // Insert after last tool message but before thinking message
      if (thinkingMessage) {
        this.messageHistory.insertBefore(aiMessageDiv, thinkingMessage);
      } else {
        const scrollButton = document.querySelector('[data-llamabot="scroll-to-bottom"]');
        if (scrollButton && lastToolMessage.nextSibling === scrollButton) {
          // Insert before scroll button
          this.messageHistory.insertBefore(aiMessageDiv, scrollButton);
        } else if (lastToolMessage.nextSibling) {
          // Insert after last tool message
          this.messageHistory.insertBefore(aiMessageDiv, lastToolMessage.nextSibling);
        } else {
          // Append to end
          this.messageHistory.appendChild(aiMessageDiv);
        }
      }

      // Auto-scroll if user is already at bottom
      if (this.scrollManager) {
        requestAnimationFrame(() => {
          this.scrollManager.scrollToBottom();
        });
      }
    }
  }

  /**
   * Clear all messages
   */
  clearMessages() {
    const scrollButton = document.querySelector('[data-llamabot="scroll-to-bottom"]');
    this.messageHistory.innerHTML = '';

    if (scrollButton) {
      this.messageHistory.appendChild(scrollButton);
    }
  }

  /**
   * Get message history element
   */
  getMessageHistory() {
    return this.messageHistory;
  }
}
