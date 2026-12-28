/**
 * Main entry point for the chat application
 * Initializes and coordinates all modules
 */

import { DEFAULT_CONFIG, getRailsUrl, INACTIVITY_WARNING_BANNER_ENABLED } from './config.js';
import { setCookie, getCookie } from './utils/cookies.js';
import { errorReporter } from './utils/ErrorReporter.js';
import { AutoSendGuard } from './utils/autoSendGuard.js';
import { leoDiagnostics } from './utils/LeoDiagnostics.js';
import { AppState } from './state/AppState.js';
import { StreamingState } from './state/StreamingState.js';
import { MessageRenderer } from './messages/MessageRenderer.js';
import { pickChatgptModel } from './messages/paywallCopy.js';
import { WebSocketManager, authFailureReport } from './websocket/WebSocketManager.js';
import { MessageHandler } from './websocket/MessageHandler.js';
import { ScrollManager } from './ui/ScrollManager.js';
import { IframeManager } from './ui/IframeManager.js';
import { ElementSelector } from './ui/ElementSelector.js';
import { QuotedReplyManager } from './ui/QuotedReplyManager.js';
import { MenuManager } from './ui/MenuManager.js';
import { MobileViewManager } from './ui/MobileViewManager.js';
import { TokenIndicator } from './ui/TokenIndicator.js';
import { PromptManager } from './ui/PromptManager.js';
import { BrandGuide } from './ui/BrandGuide.js';
import { ColorAttach } from './ui/ColorAttach.js';
import { ErrorAttach } from './ui/ErrorAttach.js';
import { isCustomAgentMode } from './utils/agentModes.js';
import { RailsErrorPoll } from './ui/RailsErrorPoll.js';
import { fetchRailsApiToken } from './utils/railsApiToken.js';
import { FileAttachmentManager } from './ui/FileAttachmentManager.js';
import { ScreenRecorder } from './ui/ScreenRecorder.js';
import { ScreenshotAnnotator } from './ui/ScreenshotAnnotator.js';
import { SlashCommandManager } from './ui/SlashCommandManager.js';
import { VoiceDictation } from './ui/VoiceDictation.js';
import { PanelResizeManager } from './ui/PanelResizeManager.js';
import { ThreadManager } from './threads/ThreadManager.js';
import { LoadingVerbs } from './utils/LoadingVerbs.js';
import { ClipboardFormatter } from './utils/ClipboardFormatter.js';
import { CheckpointManager } from './checkpoints/CheckpointManager.js';
import { DiffViewer } from './checkpoints/DiffViewer.js';
import { FaviconBadgeManager } from './ui/FaviconBadgeManager.js';
import { StallMonitor } from './ui/StallMonitor.js';
import { BackgroundTaskPill } from './ui/BackgroundTaskPill.js';
import { StepStatusPill } from './ui/StepStatusPill.js';
import { sendButtonAction } from './utils/sendButtonMode.js';
import { chooseInitialModel, resolveRememberedModel, resolveNewThreadModel, modelOptionState } from './utils/modelDefaults.js';
import { safeInit, selectedElementsOf } from './utils/safeInit.js';
import { rememberThread, startsFreshChat } from './threads/lastThread.js';
import { hasAnyImage, isImageAttachment, visionCapableModels, cannotSeeImagesNotice } from './utils/imageNotice.js';

// Image auto-switch: when a user attaches an image while on a text-only model,
// we move them onto an image-capable model so the image is actually seen.
//
// WHICH model is box-dependent (Muse where the box has a META key, DeepSeek's
// vision model where it does not), so it is resolved server-side by model_policy
// and reported as `vision_model` on /api/available-models; this.visionModel
// holds it from then on. This constant is only the pre-0.7.5 answer, used when
// an older backend omits the field — never as a general default.
const LEGACY_IMAGE_MODEL = 'muse-spark-1.2-contributor';
// There is deliberately NO compile-time default model here. It is box-dependent
// (Muse where the box has a META key, DeepSeek where it does not), so it is
// resolved server-side by model_policy and reported as `default_model` on
// /api/available-models; this.defaultTextModel holds it from then on.

/**
 * Main application class - LlamaBot Client
 */
class ChatApp {
  constructor(containerSelector = 'body', userConfig = {}) {
    // Store container reference
    this.container = document.querySelector(containerSelector);
    if (!this.container) {
      throw new Error(`Container not found: ${containerSelector}`);
    }

    // Generate unique instance ID
    this.instanceId = `llamabot-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    // Merge configuration (deep merge for nested objects)
    this.config = this.mergeConfig(DEFAULT_CONFIG, userConfig);

    // Initialize state
    this.appState = new AppState();
    this.streamingState = new StreamingState();

    // Browser-side error telemetry → mothership (source="frontend"). Installed as
    // early as possible so a crash during the rest of init is still reported.
    this.errorReporter = errorReporter;
    this.errorReporter.setAppState(this.appState);
    this.errorReporter.install();

    // Bounded diagnostics ring buffer, attached to thumbs feedback. Patched here so
    // console output from the rest of init is already captured.
    leoDiagnostics.patchConsole();
    window.LeoDiagnostics = leoDiagnostics;

    // Drops a repeat "Ask Leo to fix this" click on the Rails crash page — it
    // sends a real, billed user message and the button has no pending state, so
    // a slow first response gets clicked again. See utils/autoSendGuard.js.
    this.autoSendGuard = new AutoSendGuard();

    // Initialize UI components
    this.messageRenderer = null;
    this.scrollManager = null;
    this.iframeManager = null;
    this.elementSelector = null;
    this.quotedReplyManager = null;
    this.menuManager = null;
    this.mobileViewManager = null;
    this.threadManager = null;
    this.tokenIndicator = null;
    this.promptManager = null;
    this.fileAttachmentManager = null;
    this.screenRecorder = null;
    this.screenshotAnnotator = null;
    this.slashCommandManager = null;
    this.panelResizeManager = null;
    this.checkpointManager = null;
    this.faviconBadgeManager = null;
    this.loadingVerbs = new LoadingVerbs();

    // Initialize WebSocket components
    this.webSocketManager = null;
    this.messageHandler = null;

    // Store element references (will be populated in initComponents)
    this.elements = {};

    // Per-model multimodal capability, mirrored from the backend
    // (model_capabilities.py). Seeded with the known text-only models so the
    // image auto-switch works on the very first send, before
    // /api/available-models resolves. Merged with fetched data in
    // fetchAvailableModels(). Unknown models default to vision-capable
    // (matching the backend's permissive default), so we never spuriously
    // start a new thread for a model we can't classify.
    this.modelCapabilities = new Map([
      ['deepseek-v4-flash', { images: false }],
      ['deepseek-v4-pro', { images: false }],
      ['deepseek-v4-flash-gmi', { images: false }],
      ['deepseek-v4-flash-fireworks', { images: false }],
      // ...but DeepSeek V4.1 Flash IS multimodal (verified against Fireworks),
      // so seed it true or an image upload bounces off it to Gemini before
      // /api/available-models resolves.
      ['deepseek-v4.1-flash-fireworks', { images: true }],
      ['deepseek-v4.1-flash', { images: true }],
      ['claude-haiku-5.5', { images: true }],
      ['claude-haiku-5.5-bedrock', { images: true }],
      // Qwen3.7 Plus is image-capable — seed it so an image upload while it's
      // selected is NOT spuriously auto-switched to Gemini before the async
      // /api/available-models fetch resolves (the unknown-model default is
      // permissive, but a stale/missing fetch previously bounced it off Qwen).
      ['qwen3.7-plus', { images: true }],
      // Qwen3-8B on our RunPod pod is the dense TEXT model — seed it false so an
      // image upload auto-switches instead of 400ing on image_url.
      ['qwen3-8b-runpod', { images: false }],
      // Qwen3.8-27B on Hetzner reads images (Hetzner's own model table lists
      // Text + Image), so seed it true for the same reason as Qwen3.7 Plus.
      ['qwen3.8-27b-hetzner', { images: true }],
      // Glimmer's base model is multimodal, but the AWQ checkpoint we serve has
      // an unverified vision path — declared text-only on the backend too.
      ['muse-glimmer-30b-runpod', { images: false }],
      ['nemotron-lightning-30b-runpod', { images: false }],
      ['nemotron-lightning-30b-fireworks', { images: false }],
    ]);

    // Operator gates, hydrated from /api/available-models (fetchAvailableModels).
    // Default permissive so the UI works before the fetch resolves; the backend
    // (get_llm / _build_message_content) is the authoritative gate either way.
    // - modelSwitchingAllowed=false hides the model dropdown and pins the default.
    // - visionAllowed=false refuses images at attach time, with a support hand-off.
    this.modelSwitchingAllowed = true;
    this.visionAllowed = true;

    // The model to reset to on a new thread / pin to under the switching lock,
    // and the initial dropdown selection. Null until fetchAvailableModels()
    // hydrates it from the backend's resolved `default_model` — never a
    // hardcoded id, or the frontend and model_policy disagree the moment the
    // fleet default changes.
    this.defaultTextModel = null;

    // Whether the user has a model choice of their own — a saved cookie, an
    // `?llm_model=` pin, or a manual dropdown pick. Their choice always wins;
    // only when it is absent does the dropdown follow the server default.
    this.userChoseModel = false;

    // A remembered choice (cookie or ?llm_model= pin) waiting for the dropdown
    // to be complete. Config-registered models have no <option> until
    // addMissingModelOptions() runs, so the choice is recorded at startup and
    // resolved by applyPendingModelChoice(). Null once resolved.
    this.pendingModelChoice = null;

    // Whether this box has a usable vision model at all. Distinct from
    // visionAllowed: that is the operator switching vision OFF, this is a box
    // with no META key, where the only model it can run (DeepSeek) cannot read
    // images. Both must refuse an image — sending one anyway reaches a text-only
    // model and 400s with `unknown variant image_url`. Optimistic until the
    // fetch resolves, matching the gates above.
    this.visionModelAvailable = true;

    // Where the image auto-switch sends a user who attaches an image while on a
    // text-only model. Null until fetchAvailableModels() hydrates it from the
    // backend's resolved `vision_model`; empty string means this box has no
    // vision model at all, and the auto-switch refuses instead of switching.
    this.visionModel = null;

    // LP-21. The mothership's backup for users on "Automatic" (from
    // /api/available-models `fallback_model`; '' = none named), and whether the
    // running turn raised a model notice — a turn that ends without one clears it.
    this.policyFallbackModel = '';
    this.modelNoticeThisTurn = false;

    // Set once an image attach has been refused, so the banner still explains
    // itself even though nothing ended up in the composer.
    this.visionBlockNoticeActive = false;

    // The vision-disabled banner is dismissable, but the dismissal is NOT
    // remembered: it clears the banner now, and the next refused image brings
    // it back. The banner is the only place the refusal is explained.
    this.visionBannerDismissed = false;

    // Agent running state (for stop button)
    this.isAgentRunning = false;
    this.cancelPressCount = 0;
    this.stallMonitor = new StallMonitor();

    // Last payload we sent (carries its client_message_id). Kept so the backend
    // idempotency guard has a stable key; resume-on-reconnect no longer re-sends
    // it — Layer 2 attaches to the still-running background run instead.
    this.lastSentMessageData = null;

    // Activity tracking for lease management
    this.lastActivitySync = 0;
    this.ACTIVITY_SYNC_INTERVAL = 60000; // Sync to backend every 60 seconds max
    this.leaseConfig = null;
    this.inactivityCheckInterval = null;
  }

  /**
   * Deep merge two configuration objects
   * Avoids infinite recursion on DOM/ActionCable objects
   */
  mergeConfig(defaults, userConfig) {
    const result = { ...defaults };

    for (const key in userConfig) {
      const value = userConfig[key];

      // Skip null/undefined
      if (value === null || value === undefined) {
        result[key] = value;
        continue;
      }

      // Don't deep merge: DOM elements, ActionCable objects, or arrays
      if (
        value instanceof Element ||
        value.constructor?.name === 'Consumer' || // ActionCable Consumer
        value.constructor?.name === 'Subscription' || // ActionCable Subscription
        Array.isArray(value)
      ) {
        result[key] = value;
      }
      // Deep merge plain objects only
      else if (typeof value === 'object' && value.constructor === Object) {
        result[key] = this.mergeConfig(defaults[key] || {}, value);
      }
      // Primitive values
      else {
        result[key] = value;
      }
    }

    return result;
  }

  /**
   * Initialize the application
   */
  init() {
    // Wait for DOM to be ready
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => this.initComponents());
    } else {
      this.initComponents();
    }
  }

  /**
   * Initialize all components
   */
  initComponents() {
    // Cache DOM element references (scoped to container)
    this.cacheElements();

    // Initialize UI managers (pass container and config)
    this.scrollManager = new ScrollManager(this.elements.messageHistory);
    this.iframeManager = new IframeManager(this.container);
    this.menuManager = new MenuManager(this.container);
    this.mobileViewManager = new MobileViewManager(this.scrollManager, this.container, this.elements);
    this.panelResizeManager = new PanelResizeManager(this.container, this.elements);
    this.tokenIndicator = new TokenIndicator();
    this.clipboardFormatter = new ClipboardFormatter(this.elements.messageHistory);
    this.clipboardFormatter.init();

    // Initialize favicon badge manager for tab notifications
    this.faviconBadgeManager = new FaviconBadgeManager();

    // Wire up scroll manager to update favicon unread count
    this.scrollManager.setUnreadCountCallback((count) => {
      this.faviconBadgeManager.updateUnreadCount(count);
    });

    // Initialize message renderer with iframe manager, debug info callback, scroll manager, and loading verbs
    this.messageRenderer = new MessageRenderer(
      this.elements.messageHistory,
      this.iframeManager,
      (callback) => this.getRailsDebugInfo(callback),
      this.scrollManager,
      this.loadingVerbs,
      this.config,
      this.container,
      this.elements,
      this.faviconBadgeManager,
      this.appState
    );

    // Initialize thread manager
    this.threadManager = new ThreadManager(
      this.messageRenderer,
      this.menuManager,
      this.scrollManager
    );

    // Initialize checkpoint manager for code rollback
    this.checkpointManager = new CheckpointManager(this);

    // Initialize message handler
    this.messageHandler = new MessageHandler(
      this.appState,
      this.streamingState,
      this.messageRenderer,
      this.iframeManager,
      this.scrollManager,
      this.tokenIndicator,
      this.config
    );

    // Initialize WebSocket (pass config and elements)
    this.webSocketManager = new WebSocketManager(this.messageHandler, this.config, this.elements);
    const socket = this.webSocketManager.connect();
    this.appState.setSocket(socket);

    // On transient disconnects, leave the thinking indicator running — the
    // backend run keeps going (Layer 2: it's a background run, not bound to this
    // socket) and we re-attach on reconnect to replay what we missed. Only show
    // the lost-connection error when retries are exhausted.
    window.addEventListener('websocketReconnectFailed', (e) => {
      const d = e?.detail || {};
      this.errorReporter?.report(
        'FrontendConnectionLost',
        `WebSocket reconnect exhausted (code=${d.code ?? 'n/a'}, reason=${d.reason || 'n/a'}, attempts=${d.attempts ?? 'n/a'})`,
      );
      this.webSocketManager?.clearQueue();
      this.hideThinkingIndicator();
      this.setAgentRunning(false);
    });

    // Sign-in recovery (see WebSocketManager.handleAuthError). A rejected
    // token used to be console-only, and the chat spun until a manual reload.
    window.addEventListener('websocketReauthenticating', () => {
      const line = this.elements.thinkingArea?.querySelector('.typing-indicator');
      if (line) {
        this.loadingVerbs?.stopCycling();
        line.textContent = '🦙 Reconnecting to Leo…';
      }
    });

    window.addEventListener('websocketAuthFailed', (e) => {
      this.errorReporter?.report('FrontendWsAuthFailed', authFailureReport(e?.detail));
      this.stopDurationTimerDisplay();
      this.setAgentRunning(false);
      this.renderErrorCard('Leo could not sign you in. Refresh the page to continue.', 'Refresh', () => {
        window.location.reload();
      });
    });

    // The server never confirmed a message (no `ack`). Stop the spinner and let
    // the user re-send it. Same client_message_id, so the server de-dupes if
    // the first copy did land.
    window.addEventListener('websocketMessageUndelivered', (e) => {
      const data = e?.detail?.data;
      if (!data) return;
      this.stopDurationTimerDisplay();
      this.setAgentRunning(false);
      this.renderErrorCard('Your message was not delivered.', 'Retry', (card) => {
        card.remove();
        this.webSocketManager?.retryMessage(data);
        this.showThinkingIndicator();
        this.startDurationTimerDisplay();
        this.setAgentRunning(true);
      });
    });

    // On (re)connect, if a run is in progress, ATTACH to the background run for
    // the active thread and replay anything we missed while disconnected — we do
    // NOT re-send the user message (that's what caused the duplicate-restart
    // bug). The client_message_id idempotency guard remains a backstop. The
    // small delay lets the auth message go first (sendAuthMessage is async).
    // `websocketReady`, not `websocketConnected`: the server refuses `attach`
    // until the socket has authenticated, and the token fetch is async. This
    // used to be a 300ms timer racing that handshake — losing the race now
    // costs the run its live output, so wait for the real signal instead.
    window.addEventListener('websocketReady', () => {
      if (!this.isAgentRunning) return;
      const threadId = this.appState.getThreadId?.();
      if (!threadId) return;
      const lastSeq = this.messageHandler?.getLastSeq?.(threadId) || 0;
      if (this.webSocketManager?.send({ type: 'attach', thread_id: threadId, last_seq: lastSeq })) {
        console.log(`Resumed: attached to background run (thread=${threadId}, last_seq=${lastSeq})`);
      }
    });

    // Layer 2: the background run for this thread is gone (server restarted, or
    // the replay window was evicted). We can't replay live output; stop the
    // spinner so the UI isn't stuck. The thread's final state is in the
    // checkpointer and shows on the next load/refresh.
    window.addEventListener('websocketReplayUnavailable', () => {
      this.hideThinkingIndicator();
      this.setAgentRunning(false);
    });

    // Any inbound frame proves the run is alive. Delegation heartbeats arrive
    // through this same path, so the generic stall affordance works for both
    // nested agents and future long-running operations.
    window.addEventListener('websocketActivity', () => {
      this.stallMonitor.markActivity();
      this.clearStallHint();
    });

    // Listen for agent task completion to stop duration timer and show elapsed time
    window.addEventListener('agentTaskCompleted', (event) => {
      const elapsedTime = event.detail?.elapsedTime;
      this.stopDurationTimerDisplay();
      this.setAgentRunning(false);
      this.lastSentMessageData = null;

      // Update any completed plan badges with the elapsed time
      if (elapsedTime) {
        this.updateCompletedPlanBadges(elapsedTime);
      }

      // Maybe surface the "How is Leo doing this session?" banner. Only count
      // genuine turn-ends toward the warm-up — 'system_message'/'error'/'paywall_hit'
      // also fire this event, and counting them made the banner appear early (and
      // is a bad moment to ask right after an error/paywall anyway).
      if (event.detail?.type === 'end') {
        this.maybeShowSessionFeedback();
        // The server saved the chat before 'end'; list it (new chat, new order).
        this.threadManager.fetchThreads();
      }
    });

    // Listen for HITL approval decisions and send via WebSocket
    window.addEventListener('approvalDecision', (event) => {
      if (!this.webSocketManager) return;
      const { decisions, thread_id, agent_name } = event.detail;
      this.webSocketManager.send({
        type: 'approval_response',
        decisions,
        thread_id,
        agent_name,
      });
    });

    // Listen for HITL rejection — cancel the run and tell Leonardo
    window.addEventListener('approvalRejected', (event) => {
      if (!this.webSocketManager) return;
      const { thread_id, agent_name, toolName } = event.detail;
      // Cancel the paused graph
      this.webSocketManager.send({ type: 'cancel' });
      // Send a follow-up message so Leonardo knows why
      setTimeout(() => {
        this.webSocketManager.send({
          message: `I rejected your proposed ${toolName} edit. Please don't make that change.`,
          thread_id,
          agent_name,
          agent_mode: this.elements.agentModeSelect?.value,
          // Never a hardcoded id: fall back to the server's resolved default,
          // and if even that hasn't landed yet omit the key so the backend
          // applies its own default rather than us guessing wrong.
          llm_model: this.elements.modelSelect?.value || this.defaultTextModel || undefined,
          backup_model: this.elements.backupModelSelect?.value || undefined,
          origin: window.location.host,
          ask_before_edits: true,
        });
      }, 500);
    });

    // Everything below is a feature, not the panel. Each step is wrapped so a
    // module that has drifted out of sync with this file (see safeInit.js)
    // costs its own feature and nothing else — on leo-tama a single missing
    // method here left the whole chat panel dead for the page load.

    // Initialize event listeners
    this.initEventListeners();

    safeInit('iframe controls', () => {
      this.iframeManager.initNavigationButtons();
      this.iframeManager.initTabSwitching();
      this.iframeManager.initViewModeToggle();
      this.iframeManager.initUrlNavigation();
    });

    safeInit('element selector', () => {
      this.elementSelector = new ElementSelector(this.iframeManager);
      this.elementSelector.init(this.elements.elementSelectorBtn, this.elements.messageInput);
    });

    safeInit('quoted replies', () => {
      // Reply button on hovered messages
      this.quotedReplyManager = new QuotedReplyManager();
      this.quotedReplyManager.init(this.elements.messageInput);
      this.elements.messageHistory?.addEventListener('llamabot:reply-to-message', (e) => {
        this.quotedReplyManager.setQuote(e.detail);
      });
    });

    safeInit('prompt library', () => {
      this.promptManager = new PromptManager();
      const inputArea = this.container.querySelector('.input-area');
      this.promptManager.init(this.elements.promptLibraryBtn, this.elements.messageInput, inputArea);

      // Close toolbar when prompt library is clicked
      if (this.elements.promptLibraryBtn) {
        this.elements.promptLibraryBtn.addEventListener('click', () => {
          this.closeToolsToolbar();
        });
      }
    });

    safeInit('brand guide', () => {
      // Lives in the tools toolbar
      this.brandGuide = new BrandGuide();
      this.brandGuide.init(
        this.elements.brandGuideBtn,
        this.elements.brandGuideContainer,
        this.elements.messageInput,
        (src, name) => this.fileAttachmentManager?.openImagePreview(src, name)
      );
      // Collapse the tools toolbar once the brand guide opens, like the other tools.
      if (this.elements.brandGuideBtn) {
        this.elements.brandGuideBtn.addEventListener('click', () => {
          this.closeToolsToolbar();
        });
      }
    });

    safeInit('color attach', () => {
      // Standalone color selector (attaches a color to the message)
      this.colorAttach = new ColorAttach();
      this.colorAttach.init(
        this.elements.colorAttachBtn,
        this.elements.messageInput
      );
      if (this.elements.colorAttachBtn) {
        this.elements.colorAttachBtn.addEventListener('click', () => {
          this.closeToolsToolbar();
        });
      }
    });

    safeInit('js error attach', () => {
      // Errors from the Rails preview iframe, offered for attaching to a message.
      // Own safeInit: this listens on a postMessage channel the app pushes to, and
      // a skew in the preview must not cost the composer any of the steps below.
      this.errorAttach = new ErrorAttach({
        // The tray shows in every mode, but it only attaches itself to the
        // prompt by default in the built-in ones — a per-instance custom mode
        // is someone else's agent and has no instructions about the block.
        // See ui/ErrorAttach.js `showLeo`.
        isCustomMode: () => isCustomAgentMode(this.elements.agentModeSelect?.value),
      });
      this.errorAttach.init(
        this.elements.jsErrorBanner,
        this.elements.messageInput
      );
    });

    safeInit('rails error poll', () => {
      // The other half of the tray: crashes from the Rails app itself. They
      // cannot be pushed the way the preview's JS errors are — the app has no
      // handle on this page — so we poll LlamaBot's proxy of the crash feed.
      // Own safeInit for the same reason as the tray above.
      this.railsErrorPoll = new RailsErrorPoll({
        getToken: () => this.getRailsApiToken(),
        // Mid-turn crashes belong to Leo's auto-recovery, which is already
        // fixing them without showing the user a broken page.
        isAgentRunning: () => this.isAgentRunning,
        onErrors: (errors) => errors.forEach((e) => this.errorAttach?.record(e)),
      });
      this.railsErrorPoll.start();

      // A 500 usually arrives as a page the preview just navigated to, and by
      // the time it has loaded the crash is already in the feed. Asking now
      // instead of on the next tick is the difference between the notice
      // appearing with the broken page and appearing a few seconds later.
      this.elements.liveSiteFrame?.addEventListener('load', () => {
        this.railsErrorPoll.nudge();
      });
    });

    // The step that failed on leo-tama (initAssetModal). Attaching, uploads and
    // the asset modal are wired separately so a skew in one does not cost the
    // others — and none of them can stop the steps below.
    safeInit('file attachments', () => {
      this.fileAttachmentManager = new FileAttachmentManager();
      this.fileAttachmentManager.init(
        this.elements.fileAttachBtn,
        this.elements.fileInput,
        this.elements.attachmentsPreview
      );
      this.applyVisionPolicy();
      this.fileAttachmentManager.setupDragAndDrop(
        this.elements.inputArea,
        this.elements.dropZoneOverlay
      );
      this.fileAttachmentManager.setupPaste(this.elements.messageInput);
      // Re-evaluate the image-switch banner whenever attachments change.
      this.fileAttachmentManager.onChange = () => this.updateImageSwitchBanner();
    });

    safeInit('upload menu', () => {
      this.fileAttachmentManager.initUploadMenu(
        this.container.querySelector('[data-llamabot="file-attach-menu"]'),
        this.container.querySelector('[data-llamabot="attach-for-ai-btn"]'),
        this.container.querySelector('[data-llamabot="upload-to-assets-btn"]'),
        this.container.querySelector('[data-llamabot="upload-file-input"]')
      );
    });

    safeInit('file browser', () => {
      this.fileAttachmentManager.initFileBrowser(
        this.container.querySelector('[data-llamabot="browse-files-btn"]'),
        this.container.querySelector('[data-llamabot="file-browser-panel"]'),
        this.container.querySelector('[data-llamabot="file-browser-list"]'),
        this.container.querySelector('[data-llamabot="file-browser-close"]')
      );
    });

    safeInit('asset modal', () => {
      this.fileAttachmentManager.initAssetModal(
        document.querySelector('[data-llamabot="asset-modal"]'),
        this.container.querySelector('[data-llamabot="file-browser-expand"]')
      );
    });

    safeInit('screen recording', () => {
      this.screenRecorder = new ScreenRecorder();
      this.initScreenRecording();
    });

    safeInit('screenshot capture', () => {
      this.screenshotAnnotator = new ScreenshotAnnotator({
        getCaptureTarget: () => this.activePreviewIframe(),
      });
      this.initScreenshotCapture();
    });

    safeInit('slash commands', () => {
      this.slashCommandManager = new SlashCommandManager(this.container);
      this.slashCommandManager.init(this.elements.messageInput, this);
    });

    safeInit('voice dictation', () => {
      // Server-decided: AssemblyAI key present AND the Settings toggle on.
      // Otherwise the mic button stays hidden.
      if (window.LLAMABOT_VOICE_DICTATION !== true) return;
      this.voiceDictation = new VoiceDictation({
        notify: (message) => this.slashCommandManager?.showToast(message, 'error'),
      });
      this.voiceDictation.init(this.elements.micButton, this.elements.messageInput);
    });

    // Load threads, and again each time the menu opens so a chat started
    // since page load is listed.
    safeInit('thread list', () => {
      this.menuManager.onOpen = () => this.threadManager.fetchThreads();
      this.threadManager.fetchThreads();
    });

    // Re-open the chat the user was last in, unless the URL starts its own
    // (?prompt=, ?welcome_prompt=, ?conversation= — read before they are stripped
    // below) or the user has already started a new one by the time it loads.
    safeInit('last chat', () => {
      if (startsFreshChat(new URLSearchParams(window.location.search))) return;
      this.threadManager.restoreLastThread({ shouldApply: () => !this.appState.getThreadId() });
    });

    // Setup activity tracking for lease management
    safeInit('activity tracking', () => this.setupActivityTracking());

    // Load settings from cookies
    this.loadSettingsFromCookies();

    // Check for ?llm_model= URL param (e.g. funnels that need an image-capable
    // model); overrides the cookie and must run before any auto-send below.
    this.checkModelParam();

    // Check for ?agent_mode= URL param (e.g. the excel-to-app funnel handing off in
    // 'engineer'); overrides the cookie and must run before the auto-prompt below so
    // the first message routes to the chosen agent, not the Beginner-mode default.
    this.checkAgentModeParam();

    // Fetch available models and disable unavailable ones
    this.fetchAvailableModels();

    // Connecting or disconnecting a ChatGPT account changes which models are
    // usable, and the sign-in modal lives in chat.html — so it tells us rather
    // than the user having to reload to clear "(Connect account)".
    document.addEventListener('llamabot:chatgpt-connection-changed', () => {
      this.fetchAvailableModels();
    });

    // "Use your ChatGPT account" (paywall card) and "Connect ChatGPT" (a
    // customer-paid turn with nothing connected).
    window.addEventListener('llamabot:use-chatgpt', (e) => this.useChatgptAccount(e.detail || {}));

    // Check for ?conversation= URL parameter and render pre-loaded messages
    this.checkConversationParam();

    // Check for ?prompt= URL parameter and auto-send after WebSocket connects
    this.checkAutoPrompt();

    // Check for ?welcome_prompt= URL parameter (fade-in + confetti on completion)
    this.checkWelcomePrompt();

    // Dispatch ready event for external scripts to hook into
    window.dispatchEvent(new CustomEvent('llamabot:ready', { detail: { instance: this } }));
  }

  /**
   * Cache DOM element references scoped to this instance's container
   */
  cacheElements() {
    this.elements = {
      messageHistory: this.container.querySelector('[data-llamabot="message-history"]'),
      messageInput: this.container.querySelector('[data-llamabot="message-input"]'),
      sendButton: this.container.querySelector('[data-llamabot="send-button"]'),
      agentModeSelect: this.container.querySelector('[data-llamabot="agent-mode-select"]'),
      modelSelect: this.container.querySelector('[data-llamabot="model-select"]'),
      backupModelSelect: this.container.querySelector('[data-llamabot="backup-model-select"]'),
      modelToggleBtn: this.container.querySelector('[data-llamabot="model-toggle-btn"]'),
      modelSelectorContainer: this.container.querySelector('[data-llamabot="model-selector-container"]'),
      thinkingArea: this.container.querySelector('[data-llamabot="thinking-area"]'),
      elementSelectorBtn: this.container.querySelector('[data-llamabot="element-selector-btn"]'),
      captureLogsBtn: this.container.querySelector('[data-llamabot="capture-logs-btn"]'),
      connectionStatus: this.container.querySelector('[data-llamabot="connection-status"]'),
      hamburgerMenu: this.container.querySelector('[data-llamabot="hamburger-menu"]'),
      menuDrawer: this.container.querySelector('[data-llamabot="menu-drawer"]'),
      scrollToBottomBtn: this.container.querySelector('[data-llamabot="scroll-to-bottom"]'),
      liveSiteFrame: this.container.querySelector('[data-llamabot="live-site-frame"]'),
      vsCodeFrame: this.container.querySelector('[data-llamabot="vscode-frame"]'),
      promptLibraryBtn: this.container.querySelector('[data-llamabot="prompt-library-btn"]'),
      brandGuideBtn: this.container.querySelector('[data-llamabot="brand-guide-btn"]'),
      brandGuideContainer: this.container.querySelector('[data-llamabot="brand-guide-container"]'),
      colorAttachBtn: this.container.querySelector('[data-llamabot="color-attach-btn"]'),
      jsErrorBanner: this.container.querySelector('[data-llamabot="js-error-banner"]'),
      fileAttachBtn: this.container.querySelector('[data-llamabot="file-attach-btn"]'),
      fileInput: this.container.querySelector('[data-llamabot="file-input"]'),
      attachmentsPreview: this.container.querySelector('[data-llamabot="attachments-preview"]'),
      dropZoneOverlay: this.container.querySelector('[data-llamabot="drop-zone-overlay"]'),
      inputArea: this.container.querySelector('.input-area'),
      toolsToggleBtn: this.container.querySelector('[data-llamabot="tools-toggle-btn"]'),
      toolsToolbar: this.container.querySelector('[data-llamabot="tools-toolbar"]'),
      screenRecordBtn: this.container.querySelector('[data-llamabot="screen-record-btn"]'),
      recordingTimer: this.container.querySelector('[data-llamabot="recording-timer"]'),
      screenshotBtn: this.container.querySelector('[data-llamabot="screenshot-btn"]'),
      collapsedScreenRecordBtn: this.container.querySelector('[data-llamabot="collapsed-screen-record-btn"]'),
      collapsedRecordingTimer: this.container.querySelector('[data-llamabot="collapsed-recording-timer"]'),
      floatingRecordIndicator: this.container.querySelector('[data-llamabot="floating-record-indicator"]'),
      floatingRecordTimer: this.container.querySelector('[data-llamabot="floating-record-timer"]'),
      executionModeSelector: this.container.querySelector('[data-llamabot="execution-mode-selector"]'),
      executionModeTrigger: this.container.querySelector('[data-llamabot="execution-mode-trigger"]'),
      executionModeLabel: this.container.querySelector('[data-llamabot="execution-mode-label"]'),
      executionModeMenu: this.container.querySelector('[data-llamabot="execution-mode-menu"]'),
      stopRecordingBtn: this.container.querySelector('[data-llamabot="stop-recording-btn"]'),
      micButton: this.container.querySelector('[data-llamabot="mic-button"]')
    };
  }

  /**
   * Initialize event listeners
   */
  /**
   * Wire the bottom "How is Leo doing this session?" banner. The banner itself is
   * surfaced by maybeShowSessionFeedback() after a few turns on a thread; here we
   * just bind Good / Bad (POST scope:"session") and the dismiss (×) button.
   * Per-thread state ('answered' | 'dismissed') is persisted in localStorage so we
   * never nag the same thread twice.
   */
  setupSessionFeedback() {
    const q = (sel) => this.container.querySelector(`[data-llamabot="${sel}"]`);
    const banner = q('session-feedback-banner');
    if (!banner) return;
    this._feedbackBanner = banner;
    this._feedbackTurns = new Map();       // threadId -> completed turns this page-load
    this._feedbackThresholds = new Map();  // threadId -> randomized trigger point
    this._feedbackShown = new Set();       // threadIds already surfaced this page-load
    this._feedbackActiveThreadId = null;   // threadId the visible banner is rating

    const choices = banner.querySelector('.session-feedback-choices');
    const followup = q('session-feedback-followup');
    const note = q('session-feedback-note');
    const thanks = q('session-feedback-thanks');

    // Always rate the thread the banner was surfaced for — captured at show-time.
    // The live thread id can change out from under us (sidebar switch, image-model
    // auto-switch), which would otherwise record "answered" against the wrong
    // thread and let the banner re-appear on the one the user actually rated.
    const activeThreadId = () => this._feedbackActiveThreadId || this.appState.getThreadId?.();
    const stateKey = () => {
      const tid = activeThreadId();
      return tid ? `leo_session_feedback_${tid}` : null;
    };
    const remember = (state) => {
      const key = stateKey();
      if (key) { try { localStorage.setItem(key, state); } catch (e) { /* ignore */ } }
    };
    const hide = () => banner.classList.add('hidden');

    const submit = (rating, noteText = null) => {
      const threadId = activeThreadId();
      if (threadId) {
        fetch('/api/feedback', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            thread_id: threadId,
            rating,
            scope: 'session',
            note: noteText || undefined,
            debug_context: leoDiagnostics.snapshot({
              threadId,
              agentMode: this.appState?.getAgentConfig?.()?.name || null,
              llmModel: this.elements?.modelSelect?.value || null,
            }),
          }),
        }).catch((err) => console.warn('session feedback failed', err));
      }
      remember('answered');
      choices?.classList.add('hidden');
      followup?.classList.add('hidden');
      thanks?.classList.remove('hidden');
      setTimeout(hide, 1500);
    };

    // "Bad" doesn't record right away — swap the buttons for a "what went wrong?"
    // field and record the rating (with the optional note) when they hit Send.
    const sendBadWithNote = () => submit('bad', note?.value.trim() || null);

    q('session-feedback-good')?.addEventListener('click', () => submit('good'));
    q('session-feedback-bad')?.addEventListener('click', () => {
      choices?.classList.add('hidden');
      followup?.classList.remove('hidden');
      note?.focus();
    });
    q('session-feedback-send')?.addEventListener('click', sendBadWithNote);
    note?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); sendBadWithNote(); }
    });
    q('session-feedback-dismiss')?.addEventListener('click', () => { remember('dismissed'); hide(); });
  }

  /**
   * Called after each successfully completed assistant turn (only 'end' events;
   * see the agentTaskCompleted listener). Surfaces the session-feedback banner
   * once per thread, after a randomized 5–7 turn warm-up (≈10–14 messages), unless
   * the thread was already answered/dismissed (persisted) or the banner is showing.
   */
  maybeShowSessionFeedback() {
    const banner = this._feedbackBanner;
    if (!banner) return;
    const threadId = this.appState.getThreadId?.();
    if (!threadId) return;

    // Already answered/dismissed on this thread (survives reloads)?
    try {
      if (localStorage.getItem(`leo_session_feedback_${threadId}`)) return;
    } catch (e) { /* ignore */ }
    if (this._feedbackShown.has(threadId)) return;
    if (!banner.classList.contains('hidden')) return;  // currently visible

    const turns = (this._feedbackTurns.get(threadId) || 0) + 1;
    this._feedbackTurns.set(threadId, turns);

    let threshold = this._feedbackThresholds.get(threadId);
    if (threshold == null) {
      // ~10 messages in: a "turn" here is one user→assistant exchange (≈2 messages),
      // so 5–7 turns ≈ 10–14 messages. Randomized so it doesn't feel mechanical.
      threshold = 5 + Math.floor(Math.random() * 3);  // 5–7
      this._feedbackThresholds.set(threadId, threshold);
    }
    if (turns < threshold) return;

    this._feedbackShown.add(threadId);
    this._feedbackActiveThreadId = threadId;  // rate THIS thread even if it switches
    banner.querySelector('.session-feedback-choices')?.classList.remove('hidden');
    this.container.querySelector('[data-llamabot="session-feedback-followup"]')?.classList.add('hidden');
    this.container.querySelector('[data-llamabot="session-feedback-thanks"]')?.classList.add('hidden');
    banner.classList.remove('hidden');
  }

  initEventListeners() {
    // "How is Leo doing this session?" bottom banner (Good/Bad + dismiss)
    this.setupSessionFeedback();

    // Dismiss (×) on the model-substitution notice.
    this.container
      .querySelector('[data-llamabot="model-switch-dismiss"]')
      ?.addEventListener('click', () => this.hideModelNotice());

    // Backup model picker (LP-21). Remembered like the model itself.
    this.elements.backupModelSelect?.addEventListener('change', (e) => {
      setCookie('backupModel', e.target.value, this.config.cookieExpiryDays);
    });

    // Dismiss (×) on the "Leo can't view images" banner — until the next refusal.
    this.container
      .querySelector('[data-llamabot="vision-disabled-dismiss"]')
      ?.addEventListener('click', () => {
        this.visionBannerDismissed = true;
        this.updateImageSwitchBanner();
      });

    // Send button (doubles as stop button when agent is running and the box
    // is empty — typed text is queued for the running turn, like Enter)
    if (this.elements.sendButton) {
      this.elements.sendButton.addEventListener('click', () => {
        if (this.currentSendButtonAction() === 'stop') {
          this.handleStopClick();
        } else {
          this.sendMessageWithDebugInfo();
        }
      });
    }
    this.elements.messageInput?.addEventListener('input', () => this.updateSendButtonMode());

    // Message input
    if (this.elements.messageInput) {
      this.elements.messageInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          const hasText = this.elements.messageInput.value.trim().length > 0;
          if (hasText) {
            this.sendMessageWithDebugInfo();
          } else if (this.currentSendButtonAction() === 'stop') {
            this.handleStopClick();
          }
        }
      });
    }

    // Agent mode selector
    if (this.elements.agentModeSelect) {
      this.elements.agentModeSelect.addEventListener('change', (e) => {
        this.appState.setAgentMode(e.target.value);
        setCookie('agentMode', e.target.value, this.config.cookieExpiryDays);
        this.updateDropdownLabel(this.elements.agentModeSelect);
        // "Show Leo" defaults differently per mode, so a visible tray has to
        // redraw its checkbox when the mode changes under it.
        this.errorAttach?.render();
      });
      // Initialize with short label
      this.updateDropdownLabel(this.elements.agentModeSelect);
    }

    // Model selector
    if (this.elements.modelSelect) {
      this.elements.modelSelect.addEventListener('change', (e) => {
        setCookie('llmModel', e.target.value, this.config.cookieExpiryDays);
        // A manual pick outranks the server default for the rest of the session
        // (a later fetchAvailableModels — e.g. after connecting a ChatGPT
        // account — must not yank the user back onto the default).
        this.userChoseModel = true;
        this.updateDropdownLabel(this.elements.modelSelect);
        this.updateImageSwitchBanner();
      });
      // Initialize with short label
      this.updateDropdownLabel(this.elements.modelSelect);
    }

    // Execution mode dropdown (Plan/Ask/Auto)
    if (this.elements.executionModeTrigger && this.elements.executionModeMenu) {
      // Toggle menu on trigger click
      this.elements.executionModeTrigger.addEventListener('click', (e) => {
        e.stopPropagation();
        this.elements.executionModeMenu.classList.toggle('hidden');
      });

      // Handle option selection
      this.elements.executionModeMenu.querySelectorAll('.execution-mode-option').forEach(option => {
        option.addEventListener('click', () => {
          const mode = option.dataset.mode;
          this.setExecutionMode(mode);
          this.elements.executionModeMenu.classList.add('hidden');
        });
      });

      // Close menu when clicking outside
      document.addEventListener('click', (e) => {
        if (this.elements.executionModeSelector && !this.elements.executionModeSelector.contains(e.target)) {
          this.elements.executionModeMenu.classList.add('hidden');
        }
      });
    }

    // Tools toolbar toggle
    if (this.elements.toolsToggleBtn && this.elements.toolsToolbar) {
      this.elements.toolsToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isHidden = this.elements.toolsToolbar.classList.contains('hidden');
        if (isHidden) {
          this.elements.toolsToolbar.classList.remove('hidden');
          this.elements.toolsToggleBtn.classList.add('active');
        } else {
          this.elements.toolsToolbar.classList.add('hidden');
          this.elements.toolsToggleBtn.classList.remove('active');
        }
      });

      // Close toolbar when clicking outside
      document.addEventListener('click', (e) => {
        if (this.elements.toolsToolbar &&
            !this.elements.toolsToolbar.contains(e.target) &&
            !this.elements.toolsToggleBtn.contains(e.target)) {
          this.elements.toolsToolbar.classList.add('hidden');
          this.elements.toolsToggleBtn.classList.remove('active');
        }
      });
    }

    // Model toggle button - show/hide model selector (inside toolbar)
    if (this.elements.modelToggleBtn && this.elements.modelSelectorContainer) {
      this.elements.modelToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isHidden = this.elements.modelSelectorContainer.classList.contains('hidden');
        if (isHidden) {
          this.elements.modelSelectorContainer.classList.remove('hidden');
          this.elements.modelToggleBtn.classList.add('active');
          // Close toolbar when model selector opens
          this.closeToolsToolbar();
        } else {
          this.elements.modelSelectorContainer.classList.add('hidden');
          this.elements.modelToggleBtn.classList.remove('active');
        }
      });

      // Close model selector when clicking outside
      document.addEventListener('click', (e) => {
        if (!this.elements.modelToggleBtn.contains(e.target) &&
            !this.elements.modelSelectorContainer.contains(e.target)) {
          this.elements.modelSelectorContainer.classList.add('hidden');
          this.elements.modelToggleBtn.classList.remove('active');
        }
      });
    }

    // Suggested prompts - handle clicks on all buttons with data-llamabot="suggested-prompt"
    const suggestedPrompts = this.container.querySelectorAll('[data-llamabot="suggested-prompt"]');
    suggestedPrompts.forEach(button => {
      button.addEventListener('click', (e) => {
        const promptText = e.target.textContent || e.target.innerText;
        if (this.elements.messageInput) {
          this.elements.messageInput.value = promptText;
          // Optionally auto-send the message
          if (this.config.autoSendSuggestedPrompts !== false) {
            this.sendMessageWithDebugInfo();
          }
        }
      });
    });

    // LEGACY: Listen for stream end event
    // This was used for HTML streaming preview feature
    // Keeping for backwards compatibility but may be deprecated
    window.addEventListener('streamEnded', () => {
      // Refresh Rails app after agent finishes making changes
      this.iframeManager.refreshRailsApp((callback) => this.getRailsDebugInfo(callback));
    });

    // Listen for iframe refresh requested (triggered by refresh button)
    window.addEventListener('iframeRefreshRequested', () => {
      // Refresh Rails app to show latest changes
      this.iframeManager.refreshRailsApp((callback) => this.getRailsDebugInfo(callback));
      this.iframeManager.refreshInboxFrame();
    });

    // Listen for thread change
    window.addEventListener('threadChanged', (e) => {
      this.appState.setThreadId(e.detail.threadId);
      rememberThread(e.detail.threadId);
      // The research pill shows the tasks of the chat on screen.
      this.backgroundTaskPill?.render();
      // Reset token indicator when switching threads (we don't have historical token counts)
      if (this.tokenIndicator) {
        this.tokenIndicator.reset();
      }
      // Notify checkpoint manager of thread change
      if (this.checkpointManager) {
        this.checkpointManager.onThreadChange(e.detail.threadId);
      }
    });

    // Update the token wheel after a historical thread finishes loading.
    // ThreadManager dispatches this once it has computed the character-based
    // estimate (~4 chars/token) from the fetched message history.
    window.addEventListener('threadTokensEstimated', (e) => {
      if (this.tokenIndicator) {
        const tokens = e.detail.tokens;
        this.tokenIndicator.update({ input_tokens: tokens, output_tokens: 0, total_tokens: tokens });
      }
    });

    // Listen for new thread creation
    window.addEventListener('createNewThread', () => {
      this.threadManager.createNewThread();
      // A new thread resets to the default text model ONLY when the user never
      // chose one. This event is not the user-initiated action its old comment
      // claimed: two of its three dispatchers fire from the agent
      // (suggest_mode_switch, and the "implement this ticket" card) and then
      // auto-send the user's text on the fresh thread, so an unconditional reset
      // moved people off their own model mid-conversation. Never persisted
      // either — see resolveNewThreadModel.
      // The image auto-switch path calls createNewThread() directly (not via
      // this event), so it keeps the vision model it just selected.
      const newThreadModel = resolveNewThreadModel({
        userChoseModel: this.userChoseModel,
        defaultTextModel: this.defaultTextModel,
      });
      if (newThreadModel.select) {
        this.setModel(newThreadModel.select, { persist: newThreadModel.persist });
      }
      this.updateImageSwitchBanner();
      // Reset token indicator for new conversation
      if (this.tokenIndicator) {
        this.tokenIndicator.reset();
      }
    });

    // Listen for launchpad commands from Rails iframe (prefill chat input)
    window.addEventListener('message', (event) => {
      if (event.data && event.data.source === 'launchpad' && event.data.type === 'prefill-chat') {
        const command = event.data.command;
        if (command && this.elements.messageInput) {
          if (event.data.auto_send && !this.autoSendGuard.shouldSend(command)) {
            // A repeat click on the Rails crash page's "Ask Leo to fix this"
            // button. It sends a real user message that costs the customer a
            // message off their daily cap, and the button gives no pending
            // state, so a slow first response reliably gets clicked again.
            // Say so instead of silently doing nothing — that is what produced
            // the second click in the first place.
            console.log('Launchpad: dropped a repeat auto-send of the same request');
            this.messageRenderer.renderSystemMessage(
              "Already sent — Leo is working on that. You don't need to click again."
            );
            return;
          }

          this.elements.messageInput.value = command;
          this.elements.messageInput.focus();
          // Trigger input event to update send button state
          this.elements.messageInput.dispatchEvent(new Event('input', { bubbles: true }));
          console.log('Launchpad: Prefilled chat with command:', command);

          if (event.data.auto_send) {
            this.sendMessageWithDebugInfo();
            console.log('Launchpad: Auto-sent prefilled command');
          }
        }
      }
    });

    // Capture Rails logs button
    if (this.elements.captureLogsBtn) {
      // Track the current capture request so we can cancel it
      this.captureLogsAbortController = null;

      this.elements.captureLogsBtn.addEventListener('click', async () => {
        // Close toolbar
        this.closeToolsToolbar();

        // If already recording, cancel the capture
        if (this.elements.captureLogsBtn.classList.contains('recording')) {
          if (this.captureLogsAbortController) {
            this.captureLogsAbortController.abort();
            this.captureLogsAbortController = null;
          }
          this.elements.captureLogsBtn.classList.remove('recording');
          console.log('Log capture cancelled');
          return;
        }

        this.elements.captureLogsBtn.classList.add('recording');
        this.captureLogsAbortController = new AbortController();

        try {
          // Clear old JS logs first
          this.clearJsConsoleLogs();

          // Wait for Rails logs (10 seconds) - JS logs accumulate during this time
          const response = await fetch('/api/capture-rails-logs', {
            method: 'POST',
            signal: this.captureLogsAbortController.signal
          });

          if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(errorData.error || errorData.detail || `Server error: ${response.status}`);
          }

          const railsLogsRes = await response.json();

          // Now fetch JS logs that accumulated during the 10s recording period
          const jsLogs = await this.getJsConsoleLogs();

          // Format combined output
          let output = '';
          if (jsLogs && jsLogs.length > 0) {
            const formattedJsLogs = jsLogs.map(l => `[${l.type}] ${l.args.join(' ')}`).join('\n');
            output += `JavaScript Console Logs:\n\`\`\`\n${formattedJsLogs}\n\`\`\`\n\n`;
          }
          output += `Rails Server Logs:\n\`\`\`\n${railsLogsRes.logs}\n\`\`\``;

          if (this.elements.messageInput) {
            const existing = this.elements.messageInput.value;
            const separator = existing ? '\n\n' : '';
            this.elements.messageInput.value = existing + separator + output;
            this.elements.messageInput.dispatchEvent(new Event('input', { bubbles: true }));
          }
        } catch (err) {
          if (err.name === 'AbortError') {
            console.log('Log capture was cancelled');
          } else {
            console.error('Failed to capture logs:', err);
            // Show error to user via toast
            if (this.slashCommandManager) {
              this.slashCommandManager.showToast(`Failed to capture logs: ${err.message}`, 'error');
            }
          }
        } finally {
          this.elements.captureLogsBtn.classList.remove('recording');
          this.captureLogsAbortController = null;
        }
      });
    }
  }

  /**
   * Send message with debug info
   */
  sendMessageWithDebugInfo() {
    this.getRailsDebugInfo((debugInfoJson) => {
      this.sendMessage(debugInfoJson);
    });
  }

  /**
   * Handle stop button click (two-stage cancel)
   */
  handleStopClick() {
    if (!this.webSocketManager) return;
    // Include thread_id so the backend cancels the right background run.
    this.webSocketManager.send({ type: 'cancel', thread_id: this.appState.getThreadId?.() });
    this.cancelPressCount++;
    this.lastSentMessageData = null;
  }

  /**
   * Update agent running state and toggle send/stop button appearance
   */
  setAgentRunning(running) {
    if (running !== this.isAgentRunning) window.LeoA11y?.agentRunningChanged(running);
    this.isAgentRunning = running;
    if (!running) {
      this.cancelPressCount = 0;
    }
    this.updateSendButtonMode();
  }

  currentSendButtonAction() {
    const hasText = (this.elements.messageInput?.value || '').trim().length > 0;
    return sendButtonAction({
      running: this.isAgentRunning,
      backgroundRunning: this.backgroundTaskPill?.hasTasks() || false,
      hasText,
    });
  }

  /** Stop icon only while Leo (or his research) runs AND the box is empty; otherwise send. */
  updateSendButtonMode() {
    const btn = this.elements.sendButton;
    if (!btn) return;
    const icon = btn.querySelector('i');
    if (this.currentSendButtonAction() === 'stop') {
      btn.classList.add('stop-mode');
      btn.setAttribute('aria-label', 'Stop Leo');
      btn.disabled = false;
      if (icon) {
        icon.className = 'fa-solid fa-stop';
      }
    } else {
      btn.classList.remove('stop-mode');
      btn.setAttribute('aria-label', 'Send message');
      if (icon) {
        icon.className = 'fa-solid fa-arrow-up';
      }
    }
  }

  /**
   * Show the llama thinking indicator and start cycling the loading verbs.
   * Used both when sending a message and when resuming after a question/interrupt.
   */
  showThinkingIndicator() {
    if (!this.elements.thinkingArea) return;
    const verb = this.loadingVerbs.getRandomVerb();
    this.elements.thinkingArea.innerHTML = `<div class="typing-indicator">🦙 ${verb}...</div>`;
    this.elements.thinkingArea.classList.remove('hidden');
    const thinkingDiv = this.elements.thinkingArea.querySelector('.typing-indicator');
    if (thinkingDiv) {
      this.loadingVerbs.startCycling(thinkingDiv);
    }
    if (this.faviconBadgeManager) {
      this.faviconBadgeManager.startThinking();
    }
  }

  /**
   * Update execution mode UI and state
   */
  setExecutionMode(mode) {
    const labels = { auto: 'Auto', plan: 'Plan' };
    const iconClasses = {
      auto: 'fa-solid fa-forward',
      plan: 'fa-solid fa-pause',
    };
    this.appState.setExecutionMode(mode);
    setCookie('executionMode', mode, this.config.cookieExpiryDays);

    // Update trigger label
    if (this.elements.executionModeLabel) {
      this.elements.executionModeLabel.textContent = labels[mode] || mode;
    }
    // Update trigger icon
    const iconEl = this.elements.executionModeTrigger?.querySelector('.execution-mode-icon');
    if (iconEl) {
      iconEl.innerHTML = `<i class="${iconClasses[mode] || 'fa-solid fa-forward'}"></i>`;
    }

    // Update checkmark in menu
    if (this.elements.executionModeMenu) {
      this.elements.executionModeMenu.querySelectorAll('.execution-mode-option').forEach(opt => {
        const check = opt.querySelector('.execution-mode-check');
        if (opt.dataset.mode === mode) {
          opt.classList.add('selected');
          if (!check) {
            const title = opt.querySelector('.execution-mode-option-title');
            const checkSpan = document.createElement('span');
            checkSpan.className = 'execution-mode-check';
            checkSpan.textContent = '✓';
            title.prepend(checkSpan);
          }
        } else {
          opt.classList.remove('selected');
          if (check) check.remove();
        }
      });
    }
  }

  /**
   * Check for ?conversation= URL parameter and render pre-loaded chat bubbles.
   * Expects a base64-encoded JSON array: [{"role":"human"|"ai","content":"..."},...]
   */
  checkConversationParam() {
    const params = new URLSearchParams(window.location.search);
    const conversationB64 = params.get('conversation');
    if (!conversationB64) return;

    // Remove the param from URL so refresh doesn't duplicate
    const url = new URL(window.location);
    url.searchParams.delete('conversation');
    window.history.replaceState({}, '', url);

    try {
      const json = atob(conversationB64);
      const messages = JSON.parse(json);

      if (!Array.isArray(messages)) return;

      for (const msg of messages) {
        if (!msg.content || !msg.role) continue;
        const type = msg.role === 'human' ? 'human' : 'ai';
        this.messageRenderer.addMessage(msg.content, type);
      }
    } catch (e) {
      console.error('Failed to parse ?conversation= parameter:', e);
    }
  }

  /**
   * Check for ?prompt= URL parameter and auto-send once WebSocket is connected
   */
  checkAutoPrompt() {
    const params = new URLSearchParams(window.location.search);
    const autoPrompt = params.get('prompt');
    if (!autoPrompt) return;

    // Remove the prompt param from URL so it doesn't re-send on refresh
    const url = new URL(window.location);
    url.searchParams.delete('prompt');
    window.history.replaceState({}, '', url);

    // Wait for WebSocket connection + auth to complete, then send
    const sendOnConnect = () => {
      // Small delay to ensure auth message is sent first (sendAuthMessage is async)
      setTimeout(() => {
        const input = this.elements.messageInput;
        if (input) {
          input.value = autoPrompt;
        }
        this.sendMessageWithDebugInfo();
      }, 300);
    };

    if (this.webSocketManager?.socket?.readyState === 1) {
      sendOnConnect();
    } else {
      window.addEventListener('websocketConnected', sendOnConnect, { once: true });
    }
  }

  /**
   * Check for ?llm_model= URL parameter and pin the model for this session.
   * Used by funnels (e.g. mothership picture-to-html) that need an image-capable
   * model since the default DeepSeek cannot view images. Persists to the llmModel
   * cookie so the whole session stays on the chosen model, not just the first turn.
   * Records the pin as intent rather than validating it here, matching the
   * cookie restore in loadSettingsFromCookies() — see applyPendingModelChoice().
   */
  checkModelParam() {
    const params = new URLSearchParams(window.location.search);
    const model = params.get('llm_model');
    if (!model) return;

    // Remove the param so a refresh doesn't re-apply it after a manual switch
    const url = new URL(window.location);
    url.searchParams.delete('llm_model');
    window.history.replaceState({}, '', url);

    if (!this.elements.modelSelect) return;

    // No dropdown test here. This ran before addMissingModelOptions(), so
    // ?llm_model=<a config-registered model> silently no-opped — and the param
    // had already been stripped above, leaving nothing to debug with. That
    // killed the one workaround available while the cookie bug was live.
    this.pendingModelChoice = model;
    // An explicit pin beats the server default (see fetchAvailableModels).
    this.userChoseModel = true;
    if (Array.from(this.elements.modelSelect.options).some(option => option.value === model)) {
      this.elements.modelSelect.value = model;
    }
    setCookie('llmModel', model, this.config.cookieExpiryDays);
    this.updateDropdownLabel(this.elements.modelSelect);
  }

  /**
   * Put a remembered model choice on the dropdown, once the options exist.
   *
   * Called from fetchAvailableModels() immediately after addMissingModelOptions()
   * and before availability is read, so a choice this box cannot run right now
   * still reaches the existing needsNewSelection repair.
   */
  applyPendingModelChoice() {
    const pending = this.pendingModelChoice;
    if (!pending || !this.elements.modelSelect) return;
    this.pendingModelChoice = null;

    const { select, userChoseModel } = resolveRememberedModel({
      options: Array.from(this.elements.modelSelect.options),
      remembered: pending,
    });

    // A model this build has no option for was dropped from the registry.
    // Clearing the flag hands the selection back to the server default rather
    // than pinning a dead id the send path cannot use.
    this.userChoseModel = userChoseModel;
    if (select) {
      this.elements.modelSelect.value = select;
      this.updateDropdownLabel(this.elements.modelSelect);
    }
  }

  /**
   * Check for ?agent_mode= URL parameter and pin the agent persona for this session.
   * Used by the excel-to-app funnel to hand off in 'engineer' (rails_agent) so Leo
   * builds a real app instead of the Beginner-mode default. Mirrors checkModelParam:
   * validates against the dropdown options, persists to the agentMode cookie so the
   * whole session stays in that mode, and strips the param so a refresh can't re-apply
   * it after a manual switch. Ignores unknown keys (incl. per-instance custom modes
   * not present in this dropdown), matching the cookie-restore guard.
   */
  checkAgentModeParam() {
    const params = new URLSearchParams(window.location.search);
    const mode = params.get('agent_mode');
    if (!mode) return;

    // Remove the param so a refresh doesn't re-apply it after a manual switch
    const url = new URL(window.location);
    url.searchParams.delete('agent_mode');
    window.history.replaceState({}, '', url);

    if (!this.elements.agentModeSelect) return;
    const isValid = Array.from(this.elements.agentModeSelect.options).some(option => option.value === mode);
    if (!isValid) return;

    this.elements.agentModeSelect.value = mode;
    this.appState.setAgentMode(mode);
    setCookie('agentMode', mode, this.config.cookieExpiryDays);
    this.updateDropdownLabel(this.elements.agentModeSelect);
  }

  /**
   * Programmatically select a model in the dropdown.
   * No-ops if the model isn't a valid dropdown option.
   *
   * `persist` writes the llmModel cookie, which is what makes a model the user's
   * REMEMBERED choice on the next load. Pass false for any switch the user did not
   * ask for — the new-thread fallback, the switching-policy lock, the image
   * auto-switch. Persisting those rewrote the user's preference behind their back
   * and froze that day's box default onto them permanently (0.7.8); the comment in
   * fetchAvailableModels() spells out why that must never happen.
   */
  /**
   * Switch the picker to the customer's own ChatGPT plan. Not connected: the
   * picker's change handler (chat.html) opens the connect modal. Connected and
   * `resend`: send the blocked message again, now on their plan.
   */
  async useChatgptAccount({ resend = false } = {}) {
    const select = this.elements.modelSelect;
    if (!select) return;
    const model = pickChatgptModel(select.options);
    if (!model) return;
    select.value = model;
    select.dispatchEvent(new Event('change', { bubbles: true }));

    if (!resend || !this.lastSentText) return;
    let connected = false;
    try {
      const r = await fetch('/api/chatgpt-auth/status');
      connected = r.ok && (await r.json()).connected === true;
    } catch (_) {
      connected = false;
    }
    if (!connected || !this.elements.messageInput) return;
    this.elements.messageInput.value = this.lastSentText;
    this.sendMessage();
  }

  setModel(model, { persist = true } = {}) {
    if (!this.elements.modelSelect) return;
    const isValid = Array.from(this.elements.modelSelect.options)
      .some(option => option.value === model);
    if (!isValid) return;
    this.elements.modelSelect.value = model;
    if (persist) setCookie('llmModel', model, this.config.cookieExpiryDays);
    this.updateDropdownLabel(this.elements.modelSelect);
  }

  /**
   * Whether a model can accept image input. Unknown models default to true,
   * matching the backend's permissive default, so we never spuriously switch
   * a model we can't classify.
   */
  modelSupportsImages(model) {
    const cap = this.modelCapabilities.get(model);
    return cap ? cap.images !== false : true;
  }

  /**
   * Enforce the model-switching operator gate in the UI. When switching is
   * locked the model dropdown and its toggle button are hidden and the model is
   * pinned to the default text model. This is UX only — get_llm re-pins any
   * other requested model server-side. Safe to call more than once.
   */
  applyModelSwitchingPolicy() {
    const locked = !this.modelSwitchingAllowed;
    const toggleBtn = this.elements.modelToggleBtn;
    const container = this.elements.modelSelectorContainer;
    if (toggleBtn) toggleBtn.classList.toggle('hidden', locked);
    if (locked && container) {
      container.classList.add('hidden');
      toggleBtn?.classList.remove('active');
    }
    if (locked) {
      // Pin to the default text model regardless of any saved cookie/URL param.
      // Not persisted: the lock is the operator's decision, not the user's, and
      // saving it would outlive the lock as a pin on this box's default.
      this.setModel(this.defaultTextModel, { persist: false });
    }
  }

  /**
   * Whether any pending attachment is an inline image. Used by the vision-OFF gate
   * only: an Uploaded-files image is not blocked there, because Leo still needs its
   * path to use it in code (the server just holds the picture back). For "is any
   * image attached" use hasAnyImage() from utils/imageNotice.js.
   */
  hasImageAttachment(attachments) {
    return (attachments || []).some(a =>
      a.type !== 'uploaded_file' && (a.mime_type || '').startsWith('image/'));
  }

  /**
   * Whether the current thread already has user messages. Counts only human
   * bubbles, so the always-present welcome AI bubble reads as empty.
   */
  conversationHasMessages() {
    const history = this.elements.messageHistory;
    if (!history) return false;
    return history.querySelectorAll('[data-llamabot="human-message"]').length > 0;
  }

  /**
   * Build a plain-text transcript of the visible conversation, to carry over
   * when an image forces a fresh thread on a different provider. Soft-capped
   * to the most recent ~8000 chars to avoid a huge first message.
   */
  buildConversationTranscript() {
    const history = this.elements.messageHistory;
    if (!history) return '';
    const bubbles = history.querySelectorAll(
      '[data-llamabot="human-message"], [data-llamabot="ai-message"]');
    const lines = [];
    bubbles.forEach(el => {
      const isHuman = el.getAttribute('data-llamabot') === 'human-message';
      const raw = el.getAttribute('data-raw-content');
      // Skip AI bubbles with no raw content (the boilerplate welcome bubble).
      if (!isHuman && raw == null) return;
      const text = (raw != null ? raw : el.textContent || '').trim();
      if (text) lines.push(`${isHuman ? 'User' : 'Assistant'}: ${text}`);
    });
    let transcript = lines.join('\n\n');
    const CAP = 8000;
    if (transcript.length > CAP) {
      transcript = '...(earlier messages truncated)...\n\n' + transcript.slice(-CAP);
    }
    return transcript;
  }

  /**
   * Push the operator's vision gate down into the attachment manager: with
   * vision disabled, images are refused before they ever attach (a picture Leo
   * can't read is useless in the composer), and the user is told why.
   */
  applyVisionPolicy() {
    if (!this.fileAttachmentManager) return;
    this.fileAttachmentManager.blockImages = !this.visionUsable();
    this.fileAttachmentManager.onImageBlocked = () => this.refuseImageAttachment();
  }

  /**
   * Can an image actually be understood on this box? Two independent ways for
   * the answer to be no — the operator turned vision off, or the box has no
   * vision-capable model to switch to — and every image path has to honour
   * both, so they are asked as one question.
   */
  visionUsable() {
    return this.visionAllowed && this.visionModelAvailable;
  }

  /**
   * Tell the user an image was turned away. The message stays in the inline
   * banner above the composer — deliberately NOT a bottom-right toast, which
   * puts it across the screen from the thing they just tried to attach.
   * Called from every path that can produce an image.
   */
  refuseImageAttachment() {
    this.visionBlockNoticeActive = true;
    this.visionBannerDismissed = false;
    this.updateImageSwitchBanner();
  }

  /**
   * Show the pre-send banner only when sending the attached image would force
   * a new conversation: an image is attached, the current model can't see
   * images, and we're mid-conversation. Hidden otherwise.
   */
  updateImageSwitchBanner() {
    const attachments = this.fileAttachmentManager?.getAttachments() || [];
    const model = this.elements.modelSelect?.value || this.defaultTextModel;
    const hasImage = this.hasImageAttachment(attachments);

    // Vision unavailable takes precedence: images are refused at attach time, so
    // show the support hand-off (not the auto-switch notice). The notice flag
    // carries the case where the refused image never attached.
    const visionBanner = this.container.querySelector('[data-llamabot="vision-disabled-banner"]');
    const visionBlocked =
      (hasImage || this.visionBlockNoticeActive) && !this.visionUsable();
    if (visionBanner) {
      visionBanner.classList.toggle(
        'hidden',
        !visionBlocked || this.visionBannerDismissed,
      );
      // Same banner, two different causes — say which one, so an operator
      // reading a screenshot can tell "switched off" from "not configured".
      const offReason = visionBanner.querySelector('[data-llamabot="vision-reason-disabled"]');
      const noModelReason = visionBanner.querySelector('[data-llamabot="vision-reason-no-model"]');
      const noModel = this.visionAllowed && !this.visionModelAvailable;
      offReason?.classList.toggle('hidden', noModel);
      noModelReason?.classList.toggle('hidden', !noModel);
    }

    // Before sending: say now that this model won't see the picture (either button).
    const banner = this.container.querySelector('[data-llamabot="image-switch-banner"]');
    if (!banner) return;
    const shouldShow = !visionBlocked && hasAnyImage(attachments) && !this.modelSupportsImages(model);
    const label = banner.querySelector('[data-llamabot="image-switch-text"]');
    if (shouldShow && label) label.textContent = this.cannotSeeImagesText(model);
    banner.classList.toggle('hidden', !shouldShow);
  }

  /**
   * Add a dropdown <option> for every backend model the static markup lacks.
   *
   * Only models that ship a `label` get one: that field is the backend saying
   * "this is config-driven, the markup cannot know about me". A hardcoded model
   * missing from the dropdown is a build error, not something to paper over at
   * runtime — inventing an option for it would hide the skew.
   */
  addMissingModelOptions(models) {
    const select = this.elements.modelSelect;
    if (!select) return;
    const existing = new Set(Array.from(select.options).map(o => o.value));
    models.forEach(m => {
      if (!m.label || existing.has(m.value)) return;
      const option = document.createElement('option');
      option.value = m.value;
      option.textContent = m.label;
      // Same contract as the static options: modelLabel() prefers the short
      // label for inline notices, falling back to the full one.
      if (m.short_label) option.dataset.shortLabel = m.short_label;
      select.appendChild(option);
      existing.add(m.value);
    });
  }

  /**
   * The human label for a model value, straight from the dropdown so the notice
   * never invents a name the user has not seen. Falls back to the raw value for
   * a model the dropdown doesn't carry (frontend/backend version skew).
   */
  /** The "can't see images" text for this box: the model, and which ones can. */
  cannotSeeImagesText(model) {
    const capable = visionCapableModels(this.elements.modelSelect?.options, (m) => this.modelSupportsImages(m));
    return cannotSeeImagesNotice(this.modelLabel(model), capable);
  }

  /** LP-44 FR-7: a visible notice in the chat at send time, announced to screen readers. */
  showCannotSeeImagesNotice(model) {
    const text = this.cannotSeeImagesText(model);
    this.messageRenderer?.addMessage(text, 'system_message');
    window.LeoA11y?.announce(text);
  }

  modelLabel(value) {
    if (!value) return 'another model';
    const option = this.elements.modelSelect
      ? Array.from(this.elements.modelSelect.options).find(o => o.value === value)
      : null;
    return option?.dataset.shortLabel || option?.textContent?.trim() || value;
  }

  /**
   * Say, above the composer, that this turn is not running on the model the
   * dropdown shows (`model_substituted` frame).
   *
   * This used to be invisible: the substitution happens inside get_llm, so the
   * dropdown went on showing the user's pick while every turn ran on the box
   * default and the only trace was a container-log WARNING.
   *
   * `reason` says which of the two swaps this is, and they read completely
   * differently to a user. 'policy' is a standing configuration fact about the
   * box, raised before the run starts. 'fallback' (0.7.5) is a thing that just
   * happened to *this* turn: the model they picked stopped responding mid-step
   * and Leo finished somewhere else. Wording them the same would explain a
   * provider outage as a permissions problem.
   *
   * LP-21: stays up until dismissed or until a turn finishes without a swap
   * (clearModelNoticeIfRecovered). It used to auto-hide after 12s, and a user
   * who looked away lost track of which model was answering. `failure` is the
   * backend's classification of why a fallback happened (resilience.describe_
   * failure); older backends omit it and get the generic wording.
   */
  showModelSubstitutionNotice(requested, effective, reason, failure) {
    const banner = this.container.querySelector('[data-llamabot="model-switch-banner"]');
    if (!banner) return;

    const text = banner.querySelector('[data-llamabot="model-switch-text"]');
    if (text) {
      text.textContent = reason === 'fallback'
        ? `${this.modelFailureReason(requested, failure)} `
          + `Finished this step on ${this.modelLabel(effective)}.`
        : `${this.modelLabel(requested)} isn't enabled on this instance — `
          + `answering with ${this.modelLabel(effective)} instead.`;
    }
    banner.classList.remove('hidden');
    this.modelNoticeThisTurn = true;
    if (reason === 'fallback') this.showBackupInUse(effective);
  }

  /**
   * One plain sentence for why `requested` failed, from the frame's `failure`
   * code. Never the provider's own message — that is not written for a user.
   */
  modelFailureReason(requested, failure) {
    const name = this.modelLabel(requested);
    switch (failure?.code) {
      case 'no_credits':
        // LP-58: our provider account, never the customer's. No vendor text.
        return 'The AI service behind Leo had a problem on our side, not with your account.';
      case 'model_gone':
        return `${name} isn't available from its provider right now (model not found).`;
      case 'usage_limit': {
        const resets = failure.resets_at ? new Date(failure.resets_at) : null;
        const when = resets && !isNaN(resets)
          ? ` It resets ${resets.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`
          : '';
        return `${name} hit its usage limit.${when}`;
      }
      case 'auth':
        return /-chatgpt$/.test(requested || '')
          ? `Your ChatGPT sign-in for ${name} expired — reconnect your account to use it again.`
          : `${name} rejected this box's API key (expired or revoked).`;
      case 'rate_limited':
        return `${name} is rate-limiting requests right now.`;
      case 'bad_request':
        return `${name} rejected the request (something in it isn't supported by this model).`;
      case 'stall':
      default:
        return `${name} stopped responding.`;
    }
  }

  /** Mark the toolbar's Model button with the backup that is answering. */
  showBackupInUse(model) {
    const label = this.elements.modelToggleBtn?.querySelector('span');
    if (!label) return;
    label.textContent = `${this.modelLabel(model)} (backup)`;
    this.elements.modelToggleBtn.classList.add('backup-in-use');
  }

  /** Hide the model notice and drop the "(backup)" marker. */
  hideModelNotice() {
    this.container
      .querySelector('[data-llamabot="model-switch-banner"]')
      ?.classList.add('hidden');
    const label = this.elements.modelToggleBtn?.querySelector('span');
    if (label) label.textContent = 'Model';
    this.elements.modelToggleBtn?.classList.remove('backup-in-use');
  }

  /** On a turn's `end`: a turn that needed no swap means the picked model is back. */
  clearModelNoticeIfRecovered() {
    if (this.modelNoticeThisTurn) return;
    this.hideModelNotice();
  }

  /**
   * Fill the Backup picker with "Automatic" plus every model this box can run
   * right now, keeping the user's pick when it is still runnable. Labels come
   * from the main dropdown so both lists name models the same way.
   */
  populateBackupModelOptions(models) {
    const select = this.elements.backupModelSelect;
    if (!select || !this.elements.modelSelect) return;
    const saved = select.value || getCookie('backupModel') || '';
    const usable = new Set(models.filter(m => m.available).map(m => m.value));

    select.innerHTML = '';
    const automatic = document.createElement('option');
    automatic.value = '';
    automatic.textContent = this.policyFallbackModel
      ? `Automatic (${this.modelLabel(this.policyFallbackModel)})`
      : 'Automatic';
    select.appendChild(automatic);

    Array.from(this.elements.modelSelect.options).forEach(option => {
      if (!usable.has(option.value)) return;
      const entry = document.createElement('option');
      entry.value = option.value;
      entry.textContent = option.getAttribute('data-original-label') || option.textContent;
      select.appendChild(entry);
    });
    select.value = usable.has(saved) ? saved : '';
  }

  /**
   * Check for ?welcome_prompt= URL parameter.
   * Same as ?prompt= but also triggers a fade-in on the UI and confetti on completion.
   */
  checkWelcomePrompt() {
    const params = new URLSearchParams(window.location.search);
    const welcomePrompt = params.get('welcome_prompt');
    if (!welcomePrompt) return;

    // Remove the param from URL so it doesn't re-send on refresh
    const url = new URL(window.location);
    url.searchParams.delete('welcome_prompt');
    window.history.replaceState({}, '', url);

    // Fade-in effect on the chat UI
    document.body.classList.add('welcome-fade-in');

    // Set flag so MessageRenderer fires confetti on stream end
    window._welcomePromptActive = true;
    window.addEventListener('streamEnded', () => {
      if (!window._welcomePromptActive) return;
      window._welcomePromptActive = false;
      if (typeof confetti === 'function') {
        confetti({ particleCount: 150, spread: 80, origin: { y: 0.6 } });
        setTimeout(() => confetti({ particleCount: 80, spread: 100, origin: { y: 0.5 } }), 300);
      }
    }, { once: true });

    // Auto-send the prompt (same logic as checkAutoPrompt)
    const sendOnConnect = () => {
      setTimeout(() => {
        const input = this.elements.messageInput;
        if (input) {
          input.value = welcomePrompt;
        }
        this.sendMessageWithDebugInfo();
      }, 300);
    };

    if (this.webSocketManager?.socket?.readyState === 1) {
      sendOnConnect();
    } else {
      window.addEventListener('websocketConnected', sendOnConnect, { once: true });
    }
  }

  /**
   * Send message via WebSocket
   */
  /**
   * Fetch (and cache) the per-user Rails API token.
   *
   * Why this exists: the chat UI and the Rails app are on DIFFERENT ORIGINS, so this
   * page can't read Rails' session cookie. Rails mints a short-lived token for
   * whoever the cookie says you are, and we pass it to the agent, which presents it
   * back to Rails — so the agent acts as YOU, with your permissions.
   *
   * Rails is the only thing that can mint one (it holds the signing key). That's the
   * point: LlamaBot can't forge a token for someone else.
   *
   * Returns null when the user isn't signed into the Rails app. That's a normal
   * state, not an error — the reason lands in this._railsAuth and rides the frame
   * as `rails_auth`, so agents can tell the user to sign in.
   */
  async getRailsApiToken() {
    // Reuse while valid. Refresh a minute early so a token can't expire in flight
    // on a long agent turn.
    const now = Date.now();
    if (this._railsApiToken && now < this._railsApiTokenExpiresAt - 60_000) {
      return this._railsApiToken;
    }
    // Coalesce concurrent callers onto one request.
    if (this._railsApiTokenPromise) return this._railsApiTokenPromise;

    this._railsApiTokenPromise = (async () => {
      try {
        const { token, expiresIn, railsAuth } = await fetchRailsApiToken(getRailsUrl());
        this._railsApiToken = token;
        // Why there's no token, for the frame (see sendMessage).
        this._railsAuth = railsAuth;
        if (token) this._railsApiTokenExpiresAt = Date.now() + expiresIn * 1000;
        return token;
      } finally {
        this._railsApiTokenPromise = null;
      }
    })();

    return this._railsApiTokenPromise;
  }

  // async only for the token fetch below — every caller is fire-and-forget (never
  // awaits, never uses the return), and all the synchronous UI work still happens
  // before the first await.
  async sendMessage(debugInfo = null) {
    const input = this.elements.messageInput;
    if (!input) return;

    // A file is still uploading: hold the message until it arrives (LP-73). If the
    // upload fails the user has been told, and the text stays in the box.
    if (this.fileAttachmentManager?.hasPendingUploads?.()) {
      if (this.sendWaitingForUpload) return;
      this.sendWaitingForUpload = true;
      const arrived = await this.fileAttachmentManager.waitForUploads()
        .finally(() => { this.sendWaitingForUpload = false; });
      if (!arrived) return;
    }

    let message = input.value.trim();
    // What the user typed, before any quote/prompt/element decoration, so the
    // paywall card can re-send it on their ChatGPT plan.
    if (message) this.lastSentText = message;
    const agentMode = this.elements.agentModeSelect?.value;
    // Dropdown first, then the server's resolved default. `undefined` (rather
    // than a hardcoded id) when neither has landed, so the key drops out of the
    // frame and the backend applies its own default.
    const llmModel = this.elements.modelSelect?.value || this.defaultTextModel || undefined;
    // May be reassigned below if an attached image forces a vision model.
    let effectiveLlmModel = llmModel;

    // Ensure AppState is synchronized with current dropdown value before sending
    // This fixes a race condition where AppState could be stale after page initialization
    if (agentMode) {
      this.appState.setAgentMode(agentMode);
    }

    if (!message || !this.webSocketManager) return;

    // Prepend prompt content if a prompt is selected
    const promptContent = this.promptManager?.getSelectedPromptContent();
    if (promptContent) {
      message = `${promptContent}\n\n${message}`;
    }

    // NOTE: Legacy client-side "skill" injection was removed. Skills are now
    // Agent Skills (.leonardo/skills/<slug>/SKILL.md) that the model loads on
    // demand via the use_skill tool — no longer concatenated into the message.

    // If the user is replying to a specific message, prepend it as a quote block
    // so Leo sees which message they're responding to (and can quote it back).
    const quoteBlock = this.quotedReplyManager?.buildMessageBlock();
    if (quoteBlock) {
      message = `${quoteBlock}\n\n${message}`;
    }

    // Check if there are selected elements and append each to the message.
    // Multiple elements can be selected (1st, 2nd, ...); emit one block each.
    // Never let a skewed/broken ElementSelector block a send — selected
    // elements are optional context. (`?.` guards a null selector, not a live
    // one missing the method: fe-f52fb6bd, 8 occurrences on leo-tama.)
    const selectedElements = selectedElementsOf(this.elementSelector);
    if (selectedElements.length === 1) {
      message = `${message}\n\n<SELECTED_ELEMENT>\n${selectedElements[0].html}\n</SELECTED_ELEMENT>`;
    } else if (selectedElements.length > 1) {
      const blocks = selectedElements
        .map((el, i) => `<SELECTED_ELEMENT index="${i + 1}">\n${el.html}\n</SELECTED_ELEMENT>`)
        .join('\n\n');
      message = `${message}\n\n${blocks}`;
    }

    // Append any standalone colors the user attached (like image attachments).
    const attachedColors = this.colorAttach?.getColors() || [];
    if (attachedColors.length > 0) {
      const list = attachedColors.join(', ');
      const plural = attachedColors.length > 1 ? 's' : '';
      message = `${message}\n\n<SELECTED_COLORS>\nThe user selected the following brand color${plural}: ${list}\n</SELECTED_COLORS>`;
    }

    // Append the app preview's JavaScript errors, when "Show Leo" is checked
    // (it is by default) — see ui/ErrorAttach.js.
    const errorBlock = this.errorAttach?.buildMessageBlock() || '';
    if (errorBlock) {
      message = `${message}\n\n${errorBlock}`;
    }

    // Get file attachments before clearing (needed for display)
    const attachments = this.fileAttachmentManager?.getAttachments() || [];

    // Append uploaded file references to the message so the AI knows about them
    const uploadedFiles = attachments.filter(a => a.type === 'uploaded_file');
    if (uploadedFiles.length > 0) {
      const fileList = uploadedFiles.map(f => `- ${f.filename} (saved to ${f.path})`).join('\n');
      message = `${message}\n\n<UPLOADED_FILES>\nThe user uploaded the following files to the Rails app:\n${fileList}\n</UPLOADED_FILES>`;
    }

    // --- Vision gate: refuse image sends when the operator disables vision ---
    // Backstop only — images are already refused at attach time — for anything
    // that seeds an attachment around the manager. Nothing destructive has
    // happened yet (the input still holds the text), so just stop and point at
    // support. The backend re-enforces this in _build_message_content anyway.
    if (!this.visionUsable() && this.hasImageAttachment(attachments)) {
      this.refuseImageAttachment();
      return;
    }
    // --- end vision gate ---

    // --- Image on a text-only model: tell the user, don't switch behind their back ---
    // LP-44 replaced the old automatic switch to a vision model (and new thread).
    // The message still sends: the path in <UPLOADED_FILES> is useful on its own,
    // and the server adds a note so Leo knows a picture was attached but not shown.
    // Shown after the user's bubble is drawn and the composer is cleared, below.
    const imageNotSeen = hasAnyImage(attachments) && !this.modelSupportsImages(llmModel);
    // --- end image notice ---

    // Sent while Leo is still working: the backend queues it for the running
    // turn (it no longer cancels). Leo's next words go in a new bubble below
    // this message; the running turn's indicator, timer and overlay stay as is.
    const queuedMidTurn = this.isAgentRunning;
    this.appState.resetMessageState();

    if (!queuedMidTurn) {
      this.streamingState.reset();
      this.iframeManager.removeStreamingOverlay();

      // Show building overlay for beginner, engineer, and plan modes
      const executionModeForOverlay = this.appState.getExecutionMode();
      if (agentMode === 'beginner' || agentMode === 'engineer' || executionModeForOverlay === 'plan') {
        this.iframeManager.createStreamingOverlay({ showCloseButton: true, text: 'Your App is Building!' });
      }
    }

    // Extract attachment metadata for display (without large base64 data)
    const attachmentMeta = attachments.map(a => ({
      filename: a.filename,
      mime_type: a.mime_type,
      ...(a.path ? { path: a.path } : {})
    }));

    // Add user message with attachment badges
    this.messageRenderer.addMessage(input.value.trim(), 'human', null, attachmentMeta);

    if (!queuedMidTurn) {
      // Show thinking indicator in the dedicated thinking area
      if (this.elements.thinkingArea) {
        // Check if we have large attachments (>10MB) that will take time to upload
        const hasLargeAttachment = attachments.some(a => a.size > 10 * 1024 * 1024);

        if (hasLargeAttachment) {
          // Show upload indicator for large files
          const totalSize = attachments.reduce((sum, a) => sum + (a.size || 0), 0);
          const sizeStr = (totalSize / 1024 / 1024).toFixed(1);
          this.elements.thinkingArea.innerHTML = `<div class="typing-indicator">📤 Uploading ${sizeStr}MB...</div>`;
        } else {
          const verb = this.loadingVerbs.getRandomVerb();
          this.elements.thinkingArea.innerHTML = `<div class="typing-indicator">🦙 ${verb}...</div>`;
        }
        this.elements.thinkingArea.classList.remove('hidden');

        // Start cycling the verb in the thinking area (only for non-upload states)
        if (!hasLargeAttachment) {
          const thinkingDiv = this.elements.thinkingArea.querySelector('.typing-indicator');
          if (thinkingDiv) {
            this.loadingVerbs.startCycling(thinkingDiv);
          }
        }
      }

      // Start favicon thinking indicator
      if (this.faviconBadgeManager) {
        this.faviconBadgeManager.startThinking();
      }

      // Start the duration timer
      this.startDurationTimerDisplay();
    }

    // Change placeholder text while thinking
    input.placeholder = 'Queue another message...';

    // Don't create content message yet - it will be created on first content chunk
    // This prevents empty message boxes from showing up
    this.appState.setCurrentAiMessage(null);

    // Clear input
    input.value = '';
    input.style.height = 'auto';

    // Sent mid-dictation: late words must not refill the box we just cleared
    this.voiceDictation?.cancel();

    // Clear selected element badge
    if (this.elementSelector) {
      this.elementSelector.clearSelection();
    }

    // Clear the quoted-reply preview
    if (this.quotedReplyManager) {
      this.quotedReplyManager.clear();
    }

    // Clear selected prompt badge
    if (this.promptManager) {
      this.promptManager.clearSelection();
    }

    // Clear file attachments (already captured above for display)
    if (this.fileAttachmentManager) {
      this.fileAttachmentManager.clearAttachments();
    }
    if (imageNotSeen) this.showCannotSeeImagesNotice(llmModel);
    this.updateImageSwitchBanner(); // the composer is empty now: drop the pre-send banner

    // Clear attached color chips
    if (this.colorAttach) {
      this.colorAttach.clear();
    }

    // Consume the JS errors that just went out (a no-op if they didn't)
    if (this.errorAttach) {
      this.errorAttach.clear();
    }

    // Ensure thread ID exists
    const threadId = this.appState.ensureThreadId();
    rememberThread(threadId);

    // Force scroll to bottom for user messages
    this.scrollManager.scrollToBottom(true);

    // Determine agent name based on execution mode
    const executionMode = this.appState.getExecutionMode();
    let agentName = this.appState.getAgentConfig().name;
    if (executionMode === 'plan') {
      // Each base mode that has its own plan-flavored agent keeps it (so toggling
      // Plan ON preserves that mode's flow); everything else uses the beginner plan agent.
      // - engineer -> retains engineering depth
      // - ticket   -> retains the ticket flow but grounds the story with questions first
      const planAgentByMode = {
        engineer: 'rails_engineer_plan_mode_agent',
        ticket: 'rails_ticket_plan_mode_agent',
      };
      // Modes with no plan variant at all — they keep their own agent when Plan is
      // toggled. `chat` MUST stay here: the generic plan agent has tools, so falling
      // back to it would hand a chat-only user (the `user` role) a tool-using agent.
      // MODE_AGENTS in app/permissions.py grants chat exactly one graph and the
      // WebSocket enforces it, so a fallback here would just be denied anyway.
      const NO_PLAN_VARIANT = ['chat'];
      if (!NO_PLAN_VARIANT.includes(agentMode)) {
        agentName = planAgentByMode[agentMode] || 'rails_plan_mode_agent';
      }
    }

    // Send message. The client_message_id is the idempotency key: it stays
    // constant across reconnect resends so the backend can recognize and ignore
    // a duplicate instead of restarting the agent. crypto.randomUUID needs a
    // secure context (these pages are https); fall back to a random string.
    const clientMessageId = (window.crypto && window.crypto.randomUUID)
      ? window.crypto.randomUUID()
      : `cmid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // Per-user Rails token, so agents can call the app's API AS this user. Fetched
    // fresh-ish from Rails (see getRailsApiToken); null when they aren't signed into
    // the Rails app, in which case agents that need it say so rather than acting
    // unauthenticated. Awaited here so the very first message carries it.
    const apiToken = await this.getRailsApiToken();

    const messageData = {
      message: message,
      thread_id: threadId,
      client_message_id: clientMessageId,
      origin: window.location.host,
      debug_info: debugInfo,
      agent_name: agentName,
      agent_mode: agentMode,
      llm_model: effectiveLlmModel,
      // The user's backup pick (LP-21); omitted = Automatic.
      backup_model: this.elements.backupModelSelect?.value || undefined,
      // Uploaded-files IMAGES go too, as a path with no data: the server reads the
      // file for the vision model (LP-44). Other uploads are named in <UPLOADED_FILES>.
      attachments: attachments.filter(a => a.type !== 'uploaded_file' || isImageAttachment(a)),
      ask_before_edits: executionMode === 'ask'
    };
    if (apiToken) messageData.api_token = apiToken;
    // Sent every turn (never stale) so agents can say "sign in" instead of
    // "setup issue" when there's no token (LP-23).
    messageData.rails_auth = this._railsAuth || 'error';

    this.webSocketManager.send(messageData);
    this.lastSentMessageData = messageData;
    // A new turn: any model notice still showing is from an earlier one.
    this.modelNoticeThisTurn = false;
    this.setAgentRunning(true);

    // Call custom callback if provided
    if (this.config.onMessageReceived) {
      this.config.onMessageReceived({ message, threadId, agentMode, llmModel: effectiveLlmModel });
    }
  }

  /**
   * Get Rails debug info via postMessage
   */
  getRailsDebugInfo(callback, timeout = null) {
    const iframe = this.elements.liveSiteFrame;
    const timeoutMs = timeout || this.config.railsDebugTimeout;

    if (!iframe || !iframe.contentWindow) {
      callback(new Error("Iframe not available"));
      return;
    }

    const messageId = Math.random().toString(36).substring(2, 11);

    function handleMessage(event) {
      if (event.data && event.data.source === "llamapress") {
        window.removeEventListener("message", handleMessage);
        clearTimeout(timer);
        callback(event.data);
      }
    }

    window.addEventListener("message", handleMessage);

    iframe.contentWindow.postMessage({
      source: 'leonardo',
      type: "get_debug_info",
      id: messageId
    }, "*");

    const timer = setTimeout(() => {
      window.removeEventListener("message", handleMessage);
      callback(new Error("No response from Rails iframe"));
    }, timeoutMs);
  }

  /**
   * Clear JavaScript console logs in the Rails iframe via postMessage
   */
  clearJsConsoleLogs() {
    const iframe = this.elements.liveSiteFrame;
    if (iframe && iframe.contentWindow) {
      iframe.contentWindow.postMessage({ source: 'leonardo', type: 'clear-console-logs' }, '*');
    }
  }

  /**
   * Get JavaScript console logs from the Rails iframe via postMessage
   */
  getJsConsoleLogs() {
    return new Promise((resolve) => {
      const iframe = this.elements.liveSiteFrame;
      if (!iframe || !iframe.contentWindow) {
        resolve([]);
        return;
      }

      const handleMessage = (event) => {
        if (event.data && event.data.source === 'llamapress' && event.data.type === 'console-logs') {
          window.removeEventListener('message', handleMessage);
          clearTimeout(timer);
          resolve(event.data.logs || []);
        }
      };

      window.addEventListener('message', handleMessage);
      iframe.contentWindow.postMessage({ source: 'leonardo', type: 'get-console-logs' }, '*');

      const timer = setTimeout(() => {
        window.removeEventListener('message', handleMessage);
        resolve([]); // Return empty if no response
      }, 2000);
    });
  }

  /**
   * Execute JavaScript inside the Rails iframe via postMessage and return
   * {ok, result, error}. Responses are correlated by a per-call id, so
   * concurrent calls can't cross-resolve. Never rejects — timeouts and
   * missing iframes resolve to {ok: false, error}.
   */
  executeJsInIframe(code, timeoutMs = 5000) {
    return new Promise((resolve) => {
      const iframe = this.elements.liveSiteFrame;
      if (!iframe || !iframe.contentWindow) {
        resolve({ ok: false, result: null, error: 'Rails iframe not available' });
        return;
      }

      const id = Math.random().toString(36).substring(2, 11);

      const handleMessage = (event) => {
        if (event.data && event.data.source === 'llamapress'
            && event.data.type === 'js-execution-result' && event.data.id === id) {
          window.removeEventListener('message', handleMessage);
          clearTimeout(timer);
          resolve({ ok: !!event.data.ok, result: event.data.result, error: event.data.error || null });
        }
      };

      window.addEventListener('message', handleMessage);
      iframe.contentWindow.postMessage({ source: 'leonardo', type: 'execute-js', id, code }, '*');

      const timer = setTimeout(() => {
        window.removeEventListener('message', handleMessage);
        resolve({ ok: false, result: null, error: `Timeout: no response from iframe after ${timeoutMs}ms` });
      }, timeoutMs);
    });
  }

  /**
   * Load settings from cookies
   */
  loadSettingsFromCookies() {
    const savedMode = getCookie('agentMode');
    if (this.elements.agentModeSelect) {
      if (savedMode && Array.from(this.elements.agentModeSelect.options).some(option => option.value === savedMode)) {
        // Cookie exists and is valid - use it
        this.elements.agentModeSelect.value = savedMode;
        this.appState.setAgentMode(savedMode);
        this.updateDropdownLabel(this.elements.agentModeSelect);
      } else {
        // No cookie OR invalid cookie - sync state to match dropdown's current visual value
        this.appState.setAgentMode(this.elements.agentModeSelect.value);
        this.updateDropdownLabel(this.elements.agentModeSelect);
      }
    }

    // Restore execution mode from cookie
    const savedExecMode = getCookie('executionMode');
    if (savedExecMode && ['auto', 'plan'].includes(savedExecMode)) {
      this.setExecutionMode(savedExecMode);
    }

    const savedModel = getCookie('llmModel');
    if (this.elements.modelSelect) {
      if (savedModel) {
        // Record the INTENT, do not validate it here. Config-registered models
        // have no <option> until addMissingModelOptions() runs inside
        // fetchAvailableModels(), so a dropdown test at this point discards
        // every config-registered choice and the server default then overwrites
        // it — "it keeps auto switching back" (rsb-dev, 2026-09-02).
        // applyPendingModelChoice() decides once the options exist.
        this.pendingModelChoice = savedModel;
        this.userChoseModel = true;
        // Applied immediately when the option is already there, so registry
        // models keep behaving exactly as they did before this fix.
        if (Array.from(this.elements.modelSelect.options).some(option => option.value === savedModel)) {
          this.elements.modelSelect.value = savedModel;
        }
        this.updateDropdownLabel(this.elements.modelSelect);
      } else {
        // No cookie — the dropdown sits on its empty placeholder until
        // fetchAvailableModels() selects the server's default_model.
        this.updateDropdownLabel(this.elements.modelSelect);
      }
    }
  }

  /**
   * Fetch available models from backend and disable unavailable ones
   */
  async fetchAvailableModels() {
    if (!this.elements.modelSelect) return;

    try {
      const response = await fetch('/api/available-models');
      if (!response.ok) {
        console.warn('Failed to fetch available models:', response.status);
        return;
      }

      const data = await response.json();

      // Coarse operator gates (default permissive if the backend omits them).
      this.modelSwitchingAllowed = data.model_switching_allowed !== false;
      this.visionAllowed = data.vision_allowed !== false;
      // Box-dependent since 0.7.0. Keep the seed if an older backend omits it.
      if (data.default_model) this.defaultTextModel = data.default_model;
      // Box-dependent since 0.7.5. An older backend omits the field entirely —
      // fall back to the model that WAS hardcoded here, so a skewed frontend
      // behaves exactly as it did before rather than losing the auto-switch.
      // Note `??`, not `||`: "" is a real answer (this box has no vision model)
      // and must not be overwritten by the legacy default.
      this.visionModel = data.vision_model ?? LEGACY_IMAGE_MODEL;
      // Is there a vision-capable model this box can actually run? A box with no
      // META key reports the auto-switch target unavailable, which is what turns
      // the "vision unavailable" message on. Must be set BEFORE applyVisionPolicy.
      this.visionModelAvailable = (data.models || []).some(
        m => m.available && m.capabilities?.images,
      );
      this.applyModelSwitchingPolicy();
      this.applyVisionPolicy();
      this.updateImageSwitchBanner();

      // Config-registered models (OpenRouter endpoints) have no <option> in
      // chat.html — they are config, so the markup cannot know their names.
      // Create the missing options before the availability pass below, which
      // only ever walks options that already exist. Without this the backend
      // would offer a model the dropdown could never show, and setModel() on it
      // would silently no-op.
      this.addMissingModelOptions(data.models || []);

      // The user's own choice is resolved HERE and nowhere earlier: the options
      // it names may have been created one line above. Runs before the
      // availability pass so a remembered model this box cannot run right now
      // still reaches the needsNewSelection repair below.
      this.applyPendingModelChoice();

      const modelAvailability = new Map(
        data.models.map(m => [m.value, {
          available: m.available,
          reason: m.reason,
          // Models paid for by the user's own ChatGPT plan. "Unavailable" here
          // means "you haven't connected an account yet" — a thing the user can
          // fix in two clicks — so these must stay SELECTABLE. Disabling them
          // makes the connect prompt unreachable: a disabled <option> fires no
          // change event, so the only path to the sign-in modal is dead.
          requiresChatGptLogin: m.requires_chatgpt_login === true,
          // ...unless the operator disabled it (e.g. a ZDR box). Then it is
          // greyed out like any other model; see modelOptionState.
          disabledByPolicy: m.disabled_by_policy === true,
        }])
      );

      // Merge fetched capabilities into the seeded map (don't replace it, so
      // the static text-only seed survives even if the backend omits the key).
      data.models.forEach(m => {
        if (m.capabilities) {
          this.modelCapabilities.set(m.value, { ...m.capabilities });
        }
      });

      // Track if current selection becomes unavailable
      let currentValue = this.elements.modelSelect.value;
      let needsNewSelection = false;

      // Update each option in the dropdown
      Array.from(this.elements.modelSelect.options).forEach(option => {
        const modelInfo = modelAvailability.get(option.value);
        const state = modelOptionState(modelInfo);

        if (state === 'connect') {
          // Selectable on purpose — picking it is how you reach the sign-in
          // modal (see the change handler in chat.html). Marked, not disabled.
          option.disabled = false;
          option.title = modelInfo.reason || 'Connect your ChatGPT account to use this model';

          const originalLabel = option.getAttribute('data-original-label') || option.textContent;
          if (!originalLabel.includes('(Connect account)')) {
            option.setAttribute('data-original-label', originalLabel);
            option.textContent = `${originalLabel} (Connect account)`;
          }
        } else if (state === 'disabled') {
          // Disable unavailable models
          option.disabled = true;
          option.title = modelInfo.reason || 'API key not configured';

          // Add visual indicator to the label
          const originalLabel = option.getAttribute('data-original-label') || option.textContent;
          if (!originalLabel.includes('(No API Key)')) {
            option.setAttribute('data-original-label', originalLabel);
            option.textContent = `${originalLabel} (No API Key)`;
          }

          // Check if current selection is now unavailable
          if (option.value === currentValue) {
            needsNewSelection = true;
          }
        } else {
          option.disabled = false;
          option.title = '';
          // Restore the clean label once a model becomes usable — otherwise a
          // just-connected account keeps reading "(Connect account)" forever.
          const originalLabel = option.getAttribute('data-original-label');
          if (originalLabel) {
            option.textContent = originalLabel;
            option.removeAttribute('data-original-label');
          }
        }
      });

      // The server owns the default. With no choice of the user's own (no
      // cookie, no ?llm_model= pin, no manual pick) the dropdown follows
      // `default_model`, falling to the first available model when this box
      // can't run it. Deliberately NOT persisted to the llmModel cookie —
      // writing it would freeze today's default onto the user forever, so a
      // later fleet default change would never reach them.
      if (!this.userChoseModel) {
        const initial = chooseInitialModel({
          options: Array.from(this.elements.modelSelect.options),
          defaultModel: this.defaultTextModel,
        });
        if (initial) {
          this.elements.modelSelect.value = initial;
          // We just picked an available model, so the stale-selection repair
          // below has nothing left to fix.
          needsNewSelection = false;
        }
      }

      // If current selection is unavailable, switch to first available model
      if (needsNewSelection) {
        const unavailable = currentValue;
        const firstAvailable = Array.from(this.elements.modelSelect.options)
          .find(opt => !opt.disabled);

        if (firstAvailable) {
          this.elements.modelSelect.value = firstAvailable.value;
          // The llmModel cookie is deliberately NOT overwritten here. This
          // branch is a repair of a selection this box can't run *right now*
          // (a key not yet in .env, a model missing from instance.json's
          // enabled_models) — not a change of mind by the user. Overwriting
          // destroyed their pick permanently: every reload silently landed on
          // the fallback and the chosen model was never returned to once it
          // became available, which reads as "it doesn't remember my model".
          this.updateDropdownLabel(this.elements.modelSelect);
          // Same notice the backend raises when policy substitutes mid-turn —
          // a swap the user didn't ask for should never be silent, whichever
          // side notices it first.
          this.showModelSubstitutionNotice(unavailable, firstAvailable.value);
          console.info(`Switched to ${firstAvailable.value} (previous model unavailable)`);
        }
      }

      // Update the dropdown label display
      this.updateDropdownLabel(this.elements.modelSelect);

      this.policyFallbackModel = data.fallback_model || '';
      this.populateBackupModelOptions(data.models || []);

    } catch (error) {
      console.warn('Error fetching available models:', error);
    }
  }

  /**
   * Update dropdown to show short label when closed
   */
  updateDropdownLabel(selectElement) {
    if (!selectElement) return;

    const selectedOption = selectElement.options[selectElement.selectedIndex];
    const shortLabel = selectedOption?.getAttribute('data-short-label');

    if (shortLabel) {
      // Store original text if not already stored
      if (!selectedOption.hasAttribute('data-original-label')) {
        selectedOption.setAttribute('data-original-label', selectedOption.textContent);
      }

      // Update to short label when not open
      selectedOption.textContent = shortLabel;

      // Restore full labels when dropdown opens
      selectElement.addEventListener('focus', function restoreLabels() {
        Array.from(selectElement.options).forEach(option => {
          const originalLabel = option.getAttribute('data-original-label');
          if (originalLabel) {
            option.textContent = originalLabel;
          }
        });
      }, { once: false });

      // Restore short label when dropdown closes
      selectElement.addEventListener('blur', () => {
        setTimeout(() => {
          this.updateDropdownLabel(selectElement);
        }, 150);
      }, { once: true });
    }
  }

  // ============== Activity Tracking for Lease Management ==============

  /**
   * Setup activity tracking for lease renewal
   * Tracks user interactions and syncs to backend periodically
   */
  setupActivityTracking() {
    // Debounced activity reporter
    const reportActivity = () => {
      const now = Date.now();
      if (now - this.lastActivitySync > this.ACTIVITY_SYNC_INTERVAL) {
        this.lastActivitySync = now;
        fetch('/api/update-activity', { method: 'POST' })
          .catch(err => console.warn('Activity sync failed:', err));
      }
    };

    // Track user interactions
    if (this.elements.messageInput) {
      this.elements.messageInput.addEventListener('keydown', reportActivity);
    }
    if (this.elements.messageHistory) {
      this.elements.messageHistory.addEventListener('click', reportActivity);
      this.elements.messageHistory.addEventListener('scroll', reportActivity);
    }

    // Also report activity when sending messages (in sendMessage method)
    // This is already covered by keydown on Enter

    // Fetch lease config for warning timing
    this.fetchLeaseConfig();

    // Start inactivity warning check
    this.startInactivityCheck();

    // Setup continue button handler
    const continueBtn = this.container.querySelector('[data-llamabot="continue-session"]');
    if (continueBtn) {
      continueBtn.addEventListener('click', () => {
        this.hideTimeoutWarning();
        this.lastActivitySync = 0; // Force immediate sync
        fetch('/api/update-activity', { method: 'POST' })
          .catch(err => console.warn('Continue session activity sync failed:', err));
      });
    }
  }

  /**
   * Fetch lease configuration from backend
   */
  async fetchLeaseConfig() {
    try {
      const res = await fetch('/api/lease-status');
      if (res.ok) {
        this.leaseConfig = await res.json();
        console.log('Lease config loaded:', this.leaseConfig);
      }
    } catch (err) {
      console.warn('Failed to fetch lease config:', err);
    }
  }

  /**
   * Start periodic inactivity check
   */
  startInactivityCheck() {
    // Banner is disabled for now — don't burn a timer on a check that can't fire.
    if (!INACTIVITY_WARNING_BANNER_ENABLED) return;
    // Check every 30 seconds if we should show warning
    this.inactivityCheckInterval = setInterval(() => this.checkInactivityWarning(), 30000);
  }

  /**
   * Check if we should show the inactivity warning
   */
  checkInactivityWarning() {
    // Skip if no lease config or mothership not enabled
    if (!this.leaseConfig?.lease_duration_seconds || !this.leaseConfig?.mothership_enabled) {
      return;
    }

    const leaseSeconds = this.leaseConfig.lease_duration_seconds;
    const warningThreshold = (leaseSeconds - 60) * 1000; // Show warning 1 minute before expiry
    const timeSinceSync = Date.now() - this.lastActivitySync;

    // Only show warning if user has been inactive long enough
    if (this.lastActivitySync > 0 && timeSinceSync > warningThreshold) {
      this.showTimeoutWarning();
    }
  }

  /**
   * Show the timeout warning banner
   */
  showTimeoutWarning() {
    // Single choke point for the banner: with the flag off it never appears,
    // whoever calls this.
    if (!INACTIVITY_WARNING_BANNER_ENABLED) return;
    const banner = this.container.querySelector('[data-llamabot="timeout-warning"]');
    if (banner && banner.classList.contains('hidden')) {
      banner.classList.remove('hidden');
      console.log('Showing timeout warning - user inactive');
    }
  }

  /**
   * Hide the timeout warning banner
   */
  hideTimeoutWarning() {
    const banner = this.container.querySelector('[data-llamabot="timeout-warning"]');
    if (banner) {
      banner.classList.add('hidden');
    }
  }

  /**
   * Close the tools toolbar
   */
  closeToolsToolbar() {
    if (this.elements.toolsToolbar) {
      this.elements.toolsToolbar.classList.add('hidden');
    }
    if (this.elements.toolsToggleBtn) {
      this.elements.toolsToggleBtn.classList.remove('active');
    }
  }

  /**
   * Hide the thinking indicator when websocket disconnects
   * Stops the loading verb cycling and hides the thinking area
   * Shows error message if we were in the middle of thinking
   */
  /**
   * Swap the in-flight assistant bubble for what the server actually produced.
   *
   * Called by stream resume after the socket reconnects mid-run. Also resets the streaming
   * buffers, so any chunk that arrives late from the old run cannot append itself onto the
   * authoritative text and re-create the mid-sentence bubble we just fixed.
   */
  replaceStreamingMessage(content) {
    const replaced = this.messageRenderer?.replaceLastAiMessage?.(content);
    this.streamingState?.reset?.();
    return Boolean(replaced);
  }

  hideThinkingIndicator() {
    // Check if we were thinking (thinking area was visible)
    const wasThinking = this.elements.thinkingArea &&
      !this.elements.thinkingArea.classList.contains('hidden');

    // Stop the loading verb cycling
    if (this.loadingVerbs) {
      this.loadingVerbs.stopCycling();
    }

    // Hide the thinking area
    if (this.elements.thinkingArea) {
      this.elements.thinkingArea.classList.add('hidden');
      this.elements.thinkingArea.innerHTML = '';
    }

    // Reset the message input placeholder
    if (this.elements.messageInput) {
      this.elements.messageInput.placeholder = 'Ask Leonardo...';
    }

    // If we were thinking, show error message and play error sound
    if (wasThinking) {
      // This is the one the user actually feels: the run was live and the socket
      // went away. Report it — it produced zero server-side trace before.
      this.errorReporter?.report(
        'FrontendConnectionLost',
        'Lost connection mid-run (thinking indicator active)',
      );
      // Show error message
      if (this.messageRenderer) {
        this.messageRenderer.renderErrorMessage('Lost connection');
      }
    }

    // Also stop the duration timer on disconnect
    this.stopDurationTimerDisplay();
  }

  // ==========================================
  // Duration Timer Display Methods
  // ==========================================

  /**
   * Start the duration timer display
   * Timer is shown inline with the thinking indicator text
   */
  startDurationTimerDisplay() {
    // Start the timer in app state
    this.appState.startTaskTimer();
    this.stallMonitor.start();
    this.clearStallHint();

    // Update every second - the timer text is injected into the thinking area
    this.appState.taskTimerInterval = setInterval(() => {
      this.updateTimerInThinkingArea();
      this.updateStallHint();
    }, 1000);
  }

  /**
   * Status pill for background research ("Research running · 1:40"). Created on
   * first use, just above the thinking area, so it stays visible between turns.
   */
  /** LP-58: what Leo is doing right now, with a timer and (when stuck) Stop. */
  handleStepFrame(data) {
    if (!this.stepStatusPill) {
      const element = document.createElement('div');
      element.className = 'step-pill hidden';
      element.setAttribute('data-llamabot', 'step-pill');
      const textEl = document.createElement('span');
      textEl.className = 'step-pill-text';
      const stopButton = document.createElement('button');
      stopButton.type = 'button';
      stopButton.className = 'step-pill-stop hidden';
      stopButton.hidden = true;
      stopButton.textContent = 'Stop';
      stopButton.setAttribute('data-llamabot', 'step-pill-stop');
      element.append(textEl, stopButton);
      this.elements.thinkingArea?.parentNode?.insertBefore(element, this.elements.thinkingArea);
      this.stepStatusPill = new StepStatusPill({
        element,
        textEl,
        stopButton,
        getThreadId: () => this.appState.getThreadId?.(),
        onStopTool: (threadId) => this.webSocketManager?.send({ type: 'stop_tool', thread_id: threadId }),
        onStopRun: () => this.handleStopClick(),
        announce: (text) => window.LeoA11y?.announce(text),
      });
    }
    this.stepStatusPill.handleFrame(data);
  }

  handleBackgroundTask(data) {
    if (!this.backgroundTaskPill) {
      const element = document.createElement('div');
      element.className = 'background-task-pill hidden';
      element.setAttribute('data-llamabot', 'background-task-pill');
      this.elements.thinkingArea?.parentNode?.insertBefore(element, this.elements.thinkingArea);
      this.backgroundTaskPill = new BackgroundTaskPill({
        element,
        getThreadId: () => this.appState.getThreadId?.(),
        // Research outlives Leo's turn, so the Stop button follows it too.
        onChange: () => this.updateSendButtonMode(),
      });
    }
    this.backgroundTaskPill.handleFrame(data);
  }

  /**
   * The server started a turn on the visible chat without a send from this tab
   * (a message queued mid-turn, or research results arriving). Show it working.
   */
  handleRunStarted() {
    if (this.isAgentRunning) return;
    this.showThinkingIndicator();
    this.startDurationTimerDisplay();
    this.setAgentRunning(true);
  }

  handleDelegationProgress(data) {
    if (!this.elements.thinkingArea) return;
    const thinkingDiv = this.elements.thinkingArea.querySelector('.typing-indicator');
    if (thinkingDiv && data.message) {
      this.loadingVerbs?.stopCycling();
      thinkingDiv.textContent = `🦙 ${data.message}`;
    }
  }

  updateStallHint() {
    if (!this.elements.thinkingArea || !this.stallMonitor.shouldWarn(this.isAgentRunning)) return;
    if (this.elements.thinkingArea.querySelector('.stall-hint')) return;

    const hint = document.createElement('div');
    hint.className = 'stall-hint';
    hint.textContent = "Taking longer than usual — you can cancel and say ‘continue’ to retry.";
    this.elements.thinkingArea.appendChild(hint);
  }

  /** An error bubble with one action button (Refresh, Retry). */
  renderErrorCard(text, actionLabel, onAction) {
    const card = this.messageRenderer?.renderErrorMessage(text);
    if (!card) return null;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'error-card-action';
    button.textContent = actionLabel;
    button.addEventListener('click', () => onAction(card), { once: true });
    card.appendChild(button);
    return card;
  }

  clearStallHint() {
    this.elements.thinkingArea?.querySelector('.stall-hint')?.remove();
  }

  /**
   * Update the timer display in the thinking area
   * Appends/updates the timer text next to the thinking indicator
   */
  updateTimerInThinkingArea() {
    if (!this.elements.thinkingArea) return;

    const elapsedTime = this.appState.getFormattedElapsedTime();
    let timerSpan = this.elements.thinkingArea.querySelector('.duration-timer-inline');

    if (!timerSpan) {
      // Create the timer span if it doesn't exist
      timerSpan = document.createElement('span');
      timerSpan.className = 'duration-timer-inline';
      timerSpan.innerHTML = `
        <svg class="timer-icon" viewBox="0 0 24 24" width="12" height="12">
          <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2"/>
          <path d="M12 6v6l4 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
        </svg>
        <span class="timer-text">${elapsedTime}</span>
      `;
      this.elements.thinkingArea.appendChild(timerSpan);
    } else {
      // Update existing timer
      const timerText = timerSpan.querySelector('.timer-text');
      if (timerText) {
        timerText.textContent = elapsedTime;
      }
    }
  }

  /**
   * Stop the duration timer display
   * Called when task completes or on disconnect
   */
  stopDurationTimerDisplay() {
    // Stop the timer in app state
    this.appState.stopTaskTimer();
    this.stallMonitor.stop();
    this.clearStallHint();

    // Remove timer from thinking area if it exists
    if (this.elements.thinkingArea) {
      const timerSpan = this.elements.thinkingArea.querySelector('.duration-timer-inline');
      if (timerSpan) {
        timerSpan.remove();
      }
    }

    // Reset depth tracking
    this.appState.resetDepthTracking();
  }

  /**
   * Update completed plan badges with the elapsed time
   * Finds plan badges that show "✓ Complete" and appends the elapsed time
   */
  updateCompletedPlanBadges(elapsedTime) {
    // Find all plan done badges that don't already have a time
    const doneBadges = this.container.querySelectorAll('.plan-done-badge:not([data-has-time])');

    doneBadges.forEach(badge => {
      // Mark as having time so we don't add it twice
      badge.setAttribute('data-has-time', 'true');
      // Append the elapsed time
      badge.innerHTML = `✓ Complete <span class="plan-elapsed-time">${elapsedTime}</span>`;
    });
  }

  /**
   * Initialize screen recording functionality
   */
  initScreenRecording() {
    const btn = this.elements.screenRecordBtn;
    const timer = this.elements.recordingTimer;
    const collapsedTimer = this.elements.collapsedRecordingTimer;
    const floatingTimer = this.elements.floatingRecordTimer;
    const stopRecordingBtn = this.elements.stopRecordingBtn;

    if (!btn) return;

    // Helper function to stop recording
    const stopRecording = async () => {
      const blob = await this.screenRecorder.stopRecording();
      this.updateRecordButtonState(false);
      if (blob) {
        this.screenRecorder.showPreviewModal(blob);
      }
    };

    btn.addEventListener('click', async () => {
      // Close toolbar
      this.closeToolsToolbar();

      if (!this.screenRecorder.isRecording) {
        // Start recording
        try {
          await this.screenRecorder.startRecording(
            // Timer update callback - update all timers (toolbar, collapsed, floating)
            (timeStr) => {
              if (timer) {
                timer.textContent = timeStr;
              }
              if (collapsedTimer) {
                collapsedTimer.textContent = timeStr;
              }
              if (floatingTimer) {
                floatingTimer.textContent = timeStr;
              }
            },
            // On stop callback (when user clicks "Stop sharing" in browser)
            (blob) => {
              this.updateRecordButtonState(false);
              if (blob) {
                this.screenRecorder.showPreviewModal(blob);
              }
            }
          );

          this.updateRecordButtonState(true);
        } catch (err) {
          // User cancelled the screen picker or error occurred
          console.log('Screen recording cancelled or failed:', err.message);
        }
      } else {
        // Stop recording
        await stopRecording();
      }
    });

    // Floating stop button click handler
    if (stopRecordingBtn) {
      stopRecordingBtn.addEventListener('click', async () => {
        if (this.screenRecorder.isRecording) {
          await stopRecording();
        }
      });
    }
  }

  /**
   * The preview iframe currently on screen — what a screenshot should show,
   * without the chat panel beside it.
   * @returns {Element|null}
   */
  activePreviewIframe() {
    return this.container.querySelector('.content-iframe.active')
      || this.elements.liveSiteFrame
      || null;
  }

  /**
   * Initialize screenshot capture functionality
   */
  initScreenshotCapture() {
    const btn = this.elements.screenshotBtn;

    if (!btn) return;

    btn.addEventListener('click', async () => {
      // Close toolbar
      this.closeToolsToolbar();

      // No usable vision: don't even open the screen picker — the capture
      // would only attach an image Leo can't read (same gate as
      // file/paste/drop).
      if (!this.visionUsable()) {
        this.refuseImageAttachment();
        return;
      }

      try {
        await this.screenshotAnnotator.startCapture((attachment) => {
          // Add the screenshot to attachments
          if (this.fileAttachmentManager) {
            this.fileAttachmentManager.attachments.push(attachment);
            this.fileAttachmentManager.renderPreview();
          }
        });
      } catch (err) {
        // User cancelled the screen picker or error occurred
        console.log('Screenshot cancelled or failed:', err.message);
      }
    });
  }

  /**
   * Update record button visual state
   * @param {boolean} isRecording - Whether currently recording
   */
  updateRecordButtonState(isRecording) {
    const btn = this.elements.screenRecordBtn;
    const timer = this.elements.recordingTimer;
    const icon = btn?.querySelector('i');

    // Collapsed toolbar elements
    const collapsedBtn = this.elements.collapsedScreenRecordBtn;
    const collapsedTimer = this.elements.collapsedRecordingTimer;
    const collapsedIcon = collapsedBtn?.querySelector('i');

    // Floating indicator elements (visible in expanded mode outside toolbar)
    const floatingIndicator = this.elements.floatingRecordIndicator;
    const floatingTimer = this.elements.floatingRecordTimer;

    if (isRecording) {
      // Expanded button state (inside toolbar)
      if (btn) {
        btn.classList.add('recording');
        btn.dataset.tooltip = 'Stop screen recording';
        btn.setAttribute('aria-label', 'Stop recording');
      }
      if (icon) {
        icon.classList.remove('fa-circle');
        icon.classList.add('fa-stop');
      }
      if (timer) {
        timer.textContent = '00:00';
        timer.classList.remove('hidden');
      }

      // Collapsed button state
      if (collapsedBtn) {
        collapsedBtn.classList.add('recording');
        collapsedBtn.dataset.tooltip = 'Stop screen recording';
        collapsedBtn.setAttribute('aria-label', 'Stop recording');
      }
      if (collapsedIcon) {
        collapsedIcon.classList.remove('fa-circle');
        collapsedIcon.classList.add('fa-stop');
      }
      if (collapsedTimer) {
        collapsedTimer.textContent = '00:00';
        collapsedTimer.classList.remove('hidden');
      }

      // Floating indicator (visible in expanded mode)
      if (floatingIndicator) {
        floatingIndicator.classList.remove('hidden');
      }
      if (floatingTimer) {
        floatingTimer.textContent = '00:00';
      }
    } else {
      // Expanded button state
      if (btn) {
        btn.classList.remove('recording');
        btn.dataset.tooltip = 'Record your screen to show Leo a bug or flow';
        btn.setAttribute('aria-label', 'Record screen');
      }
      if (icon) {
        icon.classList.remove('fa-stop');
        icon.classList.add('fa-circle');
      }
      if (timer) {
        timer.classList.add('hidden');
      }

      // Collapsed button state
      if (collapsedBtn) {
        collapsedBtn.classList.remove('recording');
        collapsedBtn.dataset.tooltip = 'Record your screen to show Leo a bug or flow';
        collapsedBtn.setAttribute('aria-label', 'Record screen');
      }
      if (collapsedIcon) {
        collapsedIcon.classList.remove('fa-stop');
        collapsedIcon.classList.add('fa-circle');
      }
      if (collapsedTimer) {
        collapsedTimer.classList.add('hidden');
      }

      // Floating indicator
      if (floatingIndicator) {
        floatingIndicator.classList.add('hidden');
      }
    }
  }
}

/**
 * LlamaBot Client Library - Public API
 * Single global entry point for creating chat instances
 */
window.LlamaBot = {
  version: '0.1.0',

  /**
   * Create a new LlamaBot chat instance
   * @param {string} containerSelector - CSS selector for the container element
   * @param {Object} config - Configuration options to override defaults
   * @returns {ChatApp} The chat application instance
   */
  create: (containerSelector, config = {}) => {
    const instance = new ChatApp(containerSelector, config);
    instance.init();
    return instance;
  },

  /**
   * Default configuration (read-only reference)
   */
  get defaultConfig() {
    return { ...DEFAULT_CONFIG };
  }
};

// Export LlamaBot as default for ES6 module imports
export default window.LlamaBot;

// Export ChatApp class and config for advanced usage
export { ChatApp, DEFAULT_CONFIG };

// Auto-initialize for backward compatibility (if body contains chat elements)
// This maintains the existing single-page app behavior
// Only auto-init if:
// 1. Chat elements exist in DOM
// 2. Not explicitly disabled via window.LlamaBot.skipAutoInit
// 3. Document is still loading (meaning loaded via <script> tag, not dynamic import)
const shouldAutoInit =
  !window.LlamaBot.skipAutoInit &&
  document.querySelector('[data-llamabot="message-history"]') &&
  (document.readyState === 'loading' || document.readyState === 'interactive');

if (shouldAutoInit) {
  // Wait for DOM to be ready before initializing
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      const legacyInstance = window.LlamaBot.create('body');
      window.chatApp = legacyInstance;
    });
  } else {
    const legacyInstance = window.LlamaBot.create('body');
    window.chatApp = legacyInstance;
  }
}
