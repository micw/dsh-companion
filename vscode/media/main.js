const {
  activityStatusText,
  canSteerQueued,
  createCompactionSubmitGate,
  createScrollBoundsRefresher,
  fileLinkRequest,
  projectQueueDock,
  scrollModeAfterScroll,
  sendActionForGesture,
  submitModeForGesture,
  submittedPromptText,
} = globalThis.dshCompanionTranscriptState;
const vscode = acquireVsCodeApi();
const output = document.getElementById('output');
const stickyPrompt = document.getElementById('sticky-prompt');
const stickyPromptJump = document.getElementById('sticky-prompt-jump');
const stickyPromptText = document.getElementById('sticky-prompt-text');
const stickyPromptTime = document.getElementById('sticky-prompt-time');
const scrollBottom = document.getElementById('scroll-bottom');
const queue = document.getElementById('queue');
const composer = document.getElementById('composer');
const prompt = document.getElementById('prompt');
const imageTray = document.getElementById('image-tray');
const imageError = document.getElementById('image-error');
const modelControls = document.getElementById('model-controls');
const modelTrigger = document.getElementById('model-trigger');
const modelPicker = document.getElementById('model-picker');
const modelSearch = document.getElementById('model-search');
const modelList = document.getElementById('model-list');
const modelOptionsPopup = document.getElementById('model-options-popup');
const providerSettingsTrigger = document.getElementById('provider-settings-trigger');
const permissionControl = document.getElementById('permission-control');
const permissionSelect = document.getElementById('permission-select');
const contextMeter = document.getElementById('context-meter');
const contextTrigger = document.getElementById('context-trigger');
const contextFill = contextMeter.querySelector('.context-fill');
const contextPanel = document.getElementById('context-panel');
const contextReading = document.getElementById('context-reading');
const contextFigures = document.getElementById('context-figures');
const compactButton = document.getElementById('compact');
const compactResult = document.getElementById('compact-result');
const providerUsage = document.getElementById('provider-usage');
const providerUsageTrigger = document.getElementById('provider-usage-trigger');
const providerUsagePanel = document.getElementById('provider-usage-panel');
const sessionInfo = document.getElementById('session-info');
const sessionInfoTrigger = document.getElementById('session-info-trigger');
const sessionInfoPanel = document.getElementById('session-info-panel');
const sessionInfoId = document.getElementById('session-info-id');
const sessionInfoCopy = document.getElementById('session-info-copy');
const sessionInfoTitle = document.getElementById('session-info-title');
const sessionInfoRefreshTitle = document.getElementById('session-info-refresh-title');
const sessionInfoTitleStatus = document.getElementById('session-info-title-status');
const sessionInfoCompanionVersion = document.getElementById('session-info-companion-version');
const sessionInfoBackendVersion = document.getElementById('session-info-backend-version');
const sessionCostRow = document.getElementById('session-cost-row');
const sessionCostControl = document.getElementById('session-cost-control');
const sessionCostSummary = document.getElementById('session-cost-summary');
const sessionCostBreakdown = document.getElementById('session-cost-breakdown');
const sessionInfoStatus = document.getElementById('session-info-status');
const send = document.getElementById('send');
const sendLabel = document.getElementById('send-label');
const stop = document.getElementById('stop');
const status = document.getElementById('status');
const backgroundActivity = createBackgroundActivity();
const forkDraftBanner = document.getElementById('fork-draft-banner');
const restored = vscode.getState() ?? {};
const restoredSessionId = typeof restored.sessionId === 'string' ? restored.sessionId : undefined;
// Older renderers saved automatic process expansion as if it were a manual choice.
// Reset only those ambiguous group preferences once; keep child/stat disclosures.
const restoredDisclosures = isRecord(restored.disclosures)
  ? Object.fromEntries(Object.entries(restored.disclosures).filter(([key, open]) => typeof open === 'boolean'
    && (restored.disclosurePolicyVersion === 1 || !/^turn:\d+(?::process:\d+)?$/.test(key)))) : {};
const state = {
  version: 3,
  disclosurePolicyVersion: 1,
  sessionId: restoredSessionId,
  forkDraft: isRecord(restored.forkDraft) ? restored.forkDraft : undefined,
  scrollTop: 0,
  disclosures: { ...restoredDisclosures },
};
forkDraftBanner.hidden = state.forkDraft === undefined;
const pendingSubmissions = new Map();
const committedRequestIds = new Set();
const removedQueueIds = new Set();
const pendingQueueActions = new Map();
let pendingImages = [];
let imageReading = false;
let imageErrorText = '';
let activeSubmissionId;
const imageUrls = new Map();
const imageWaiters = new Map();
const imageFailures = new Set();
let hostQueue = [];
let queueNotice;
const committedAgentIds = new Set();
let nextSubmitMode = 'queue';
let controlHeld = false;
let activeTurn;
let running = false;
let stickyPromptTarget;
let stickyPromptFrame;
let scrollMode = 'follow';
let scrollFrame;
let scrollGeneration = 0;
let userScrollIntent = false;
let userScrollAwayIntent = false;
let userScrollTimer;
let pointerScrolling = false;
let lastUserDownAt = -Infinity;
let lastOutputScrollTop = 0;
const scrollTrace = globalThis.dshCompanionScrollDiagnostics.createScrollTrace(output,
  () => ({ mode: scrollMode, intent: userScrollIntent, pointer: pointerScrolling }),
  message => { try { vscode.postMessage(message); } catch (_error) { /* Diagnostics cannot affect rendering. */ } });
const refreshScrollBounds = createScrollBoundsRefresher(output, requestAnimationFrame,
  kind => scrollTrace.record(kind));
const scrollHostKinds = Object.freeze({
  assistantRender: ['host-assistant-before', 'host-assistant-after'],
  process: ['host-process-before', 'host-process-after'],
  message: ['host-message-before', 'host-message-after'],
  resetTranscript: ['host-reset-before', 'host-reset-after'],
  historyPrependStart: ['host-prepend-before', 'host-prepend-after'],
  historyPrependEnd: ['host-prepend-before', 'host-prepend-after'],
});
let prependState;
let historyHasMore = false;
let historyLoading = false;
let modelCatalog;
let modelSelection;
let modelSelecting = false;
let modelOptionsAnchor;
let providerSettingsSnapshot;
const fullAccessRequests = new Map();
const fullAccessStatuses = new Set(['accepted', 'cancelled', 'unavailable', 'permission-failed', 'permission-changed-approval-unavailable', 'permission-state-unknown']);
const approvalUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
function clearFullAccessRequests(status = 'permission-state-unknown') {
  for (const pending of fullAccessRequests.values()) {
    clearTimeout(pending.timer);
    pending.resolve({ status });
  }
  fullAccessRequests.clear();
}
let permissionSelection;
let permissionSelecting = false;
let contextPressure;
let compactAvailable = false;
let compacting = false;
const compactionSubmitGate = createCompactionSubmitGate();
let contextPinned = false;
let providerUsagePinned = false;
let providerUsageRendering = false;
let providerAccounts = [];
let sessionInformation;
let sessionCost;
let sessionInfoPinned = false;
let sessionInfoStatusTimer;
const providerUsageErrors = new Map();
const providerUsageRefreshing = new Set();
let clientReady = false;
let backgroundStatus = '';
let backendConnection;
let connectionRecovered = false;
const unconfirmedSubmissions = new Set();
const observedSubmissions = new Set();
const backendDisabledApprovals = new WeakMap();
function backendReady() { return backendConnection === undefined ? clientReady : backendConnection.ready; }
function rememberBounded(set, id) {
  set.add(id);
  if (set.size > 64) set.delete(set.values().next().value);
}
function observeSubmission(id) {
  if (typeof id !== 'string') return;
  rememberBounded(observedSubmissions, id);
  unconfirmedSubmissions.delete(id);
  renderActivityStatus();
}
function updateApprovalAvailability() {
  for (const button of output.querySelectorAll('.approval-panel button, .tool-approval .approval-actions button')) {
    if (!backendReady()) {
      if (!backendDisabledApprovals.has(button)) backendDisabledApprovals.set(button, button.disabled);
      button.disabled = true;
    } else if (backendDisabledApprovals.has(button)) {
      button.disabled = backendDisabledApprovals.get(button);
      backendDisabledApprovals.delete(button);
    }
  }
}
let sending = false;
let stopping = false;
let hostStatus = 'Connecting…';

// The shared presenter owns all transcript rendering. This file owns editor chrome,
// host transport, durable attachments, and scroll/sticky-prompt interaction only.
const chatUi = globalThis.dshCompanionChatUi;
const sharedTranscript = new chatUi.TranscriptPresenter(output, {
  markdown: chatUi.createMarkdownRenderer({
    allowLocalImages: true,
    allowExternalImageActions: true,
    decorateLink(token, target) {
      if (target.kind === 'external') {
        token.attrSet('href', '#');
        token.attrSet('class', 'dsh-external-link');
        token.attrSet('data-external-href', target.href);
        token.attrs = token.attrs?.filter(([name]) => name !== 'rel') ?? null;
        token.attrSet('data-vscode-context', JSON.stringify({
          webviewSection: 'dshCompanionLink', dshCompanionLinkKind: 'external', dshCompanionLinkTarget: target.href,
        }));
        if (token.attrGet('title') === null) token.attrSet('title', target.href);
      } else {
        token.attrSet('data-vscode-context', JSON.stringify({
          webviewSection: 'dshCompanionLink', dshCompanionLinkKind: 'file', dshCompanionLinkTarget: target.path,
          ...(target.line === undefined ? {} : { dshCompanionLinkLine: target.line }),
          ...(target.endLine === undefined ? {} : { dshCompanionLinkEndLine: target.endLine }),
        }));
      }
    },
  }),
  manageScroll: false,
  renderToolResult: (tool, detail) => chatUi.renderSessionReferences(document, tool, detail, sessionId => {
    vscode.postMessage({ type: 'openSessionReference', sessionId });
  }),
  host: {
    openExternal: async href => {
      if (typeof href === 'string' && /^https?:\/\//i.test(href)) vscode.postMessage({ type: 'openLink', href });
    },
    openFile: async (path, line, endLine) => {
      const request = fileLinkRequest({ filePath: path, fileLine: line === undefined ? undefined : String(line),
        fileEndLine: endLine === undefined ? undefined : String(endLine) }, 'open');
      if (request !== undefined) vscode.postMessage(request);
    },
    copy: async text => {
      if (typeof text === 'string') vscode.postMessage({ type: 'copyText', format: 'plain', text });
    },
    copyHtml: async (_html, source) => {
      // The extension safely renders source Markdown for the clipboard; HTML is not trusted.
      if (typeof source === 'string') vscode.postMessage({ type: 'copyText', format: 'html', text: source });
    },
    canApproveWithFullAccess: () => backendReady() && state.forkDraft === undefined
      && permissionSelection?.options.some(option => option.value === 'danger-full-access') === true,
    approveWithFullAccess: token => {
      if (!backendReady() || !approvalUuid(token) || state.forkDraft !== undefined
        || !permissionSelection?.options.some(option => option.value === 'danger-full-access')) {
        return Promise.resolve({ status: 'unavailable' });
      }
      const requestId = crypto.randomUUID();
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          fullAccessRequests.delete(requestId);
          resolve({ status: 'permission-state-unknown' });
        }, 120000);
        fullAccessRequests.set(requestId, { token, resolve, timer });
        vscode.postMessage({ type: 'approveWithFullAccess', requestId, token });
      });
    },
    answerApproval: async (token, outcome) => {
      if (!backendReady() || typeof token !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(token)
        || !['allowed-once', 'rejected'].includes(outcome)) return false;
      vscode.postMessage({ type: 'answerApproval', token, outcome });
    },
    loadImage: attachDurableImage,
    loadMarkdownImage: requestMarkdownImage,
    forkAt: atSeq => {
      if (state.forkDraft === undefined && Number.isSafeInteger(atSeq) && atSeq >= 0) {
        vscode.postMessage({ type: 'forkAt', atSeq });
      }
    },
    canFork: () => state.forkDraft === undefined,
  },
  onViewState: disclosures => {
    state.disclosures = { ...disclosures };
    saveState();
    scheduleStickyPrompt();
  },
  onMutation: () => { followOutput(); scheduleStickyPrompt(); updateApprovalAvailability(); },
  isInteracting: () => pointerScrolling,
  optionalTheme: () => document.body.classList.contains('vscode-dark') ? 'dark' : 'default',
  loadMermaid: () => globalThis.dshCompanionLoadMermaid(),
  loadMath: () => globalThis.dshCompanionLoadMath(),
});
sharedTranscript.viewingState = state.disclosures;
const transcriptThemeObserver = new MutationObserver(() => {
  void sharedTranscript.refreshTheme();
});
transcriptThemeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });

requestAnimationFrame(autoGrowPrompt);

const goalResult = document.getElementById('goal-result');
let goalRequestId;
function goalDraft(text) { return /^\/goal(?=$|[\t\n\r ])/u.test(text.trim()); }
function showGoalResult(kind, text) {
  goalResult.dataset.kind = kind;
  goalResult.querySelector('[role="status"]').textContent = text;
  goalResult.hidden = !text;
}
document.getElementById('goal-dismiss').addEventListener('click', () => showGoalResult('success', ''));

composer.addEventListener('submit', (event) => {
  event.preventDefault();
  const mode = submitModeForGesture(running, nextSubmitMode === 'steer', prompt.value, compacting);
  nextSubmitMode = 'queue';
  const text = submittedPromptText(prompt.value);
  if ((text.length === 0 && pendingImages.length === 0) || !backendReady() || stopping || send.disabled || imageReading) return;
  const requestId = crypto.randomUUID();
  if (goalDraft(text)) {
    if (!goalDraft(prompt.value)) {
      showGoalResult('error', 'Use /goal directly, without a steering prefix.');
      return;
    }
    goalRequestId = requestId;
    sending = true;
    updateInputAvailability();
    showGoalResult('success', 'Running /goal…');
    vscode.postMessage({ type: 'goalCommand', requestId, text,
      images: pendingImages.map(({ mediaType, data, name }) => ({ mediaType, data, name })) });
    return;
  }
  showGoalResult('success', '');
  unconfirmedSubmissions.clear();
  connectionRecovered = false;
  renderActivityStatus();
  setOutputFollow();
  pendingSubmissions.set(requestId, {
    requestId, text, mode, submittedAt: Date.now(),
    images: pendingImages.map(image => ({ previewUrl: image.url, name: image.name })),
  });
  activeSubmissionId = requestId;
  sending = true;
  queueNotice = undefined;
  renderQueue();
  updateInputAvailability();
  renderImageTray();
  vscode.postMessage({
    type: 'submit', requestId, text, mode,
    images: pendingImages.map(({ mediaType, data, name }) => ({ mediaType, data, name })),
  });
});

prompt.addEventListener('input', () => {
  autoGrowPrompt();
  renderQueue();
  updateSendAvailability();
  renderSendAction();
});

prompt.addEventListener('paste', (event) => {
  if (sending || compactionSubmitGate.locked || imageReading || prompt.readOnly) return;
  const files = [...(event.clipboardData?.files ?? [])].filter(file => file.type.startsWith('image/'));
  if (files.length === 0) return;
  event.preventDefault();
  void addPastedImages(files);
});

function showImageError(text) {
  imageErrorText = text;
  renderImageError();
}

function renderImageError() {
  const text = pendingImages.length > 0 && !selectedModelAcceptsImages()
    ? 'The selected model does not support image input.' : imageErrorText;
  imageError.textContent = text;
  imageError.hidden = text === '';
}

function fileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return reject(new Error('The pasted image could not be read.'));
      resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('The pasted image could not be read.'));
    reader.readAsDataURL(file);
  });
}

async function addPastedImages(files) {
  imageReading = true;
  updateInputAvailability();
  showImageError('');
  try {
    for (const file of files) {
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
        throw new Error('Only PNG, JPEG, WebP, and GIF images can be pasted.');
      }
      if (file.size === 0 || file.size > 20 * 1024 * 1024) throw new Error('An image must be at most 20 MiB.');
      if (pendingImages.length >= 20
        || pendingImages.reduce((bytes, image) => bytes + image.bytes, 0) + file.size > 200 * 1024 * 1024) {
        throw new Error('One message can contain at most 20 images and 200 MiB of source images.');
      }
      const data = await fileBase64(file);
      const url = URL.createObjectURL(file);
      pendingImages.push({
        id: crypto.randomUUID(), mediaType: file.type, data, url, bytes: file.size,
        name: file.name.length > 0 && file.name.length <= 255 ? file.name : 'Clipboard image',
      });
    }
    renderImageTray();
  } catch (error) {
    showImageError(error instanceof Error ? error.message : 'The pasted image could not be read.');
  } finally {
    imageReading = false;
    updateInputAvailability();
  }
}

function renderImageTray() {
  imageTray.replaceChildren();
  for (const image of pendingImages) {
    const chip = document.createElement('div');
    chip.className = 'image-chip';
    const preview = document.createElement('img');
    preview.src = image.url;
    preview.alt = image.name;
    const name = document.createElement('span');
    name.textContent = image.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = 'Remove image';
    remove.setAttribute('aria-label', `Remove ${image.name}`);
    remove.disabled = sending || compactionSubmitGate.locked || imageReading;
    remove.addEventListener('click', () => {
      pendingImages = pendingImages.filter(candidate => candidate.id !== image.id);
      URL.revokeObjectURL(image.url);
      showImageError('');
      renderImageTray();
      updateInputAvailability();
    });
    chip.append(preview, name, remove);
    imageTray.append(chip);
  }
  imageTray.hidden = pendingImages.length === 0;
}

function validImageUpload(value) {
  return isRecord(value) && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(value.mediaType)
    && typeof value.data === 'string' && value.data.length > 0
    && value.data.length <= Math.ceil(20 * 1024 * 1024 / 3) * 4
    && value.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(value.data)
    && (value.name === undefined || typeof value.name === 'string' && value.name.length <= 255);
}

function validImageRefs(value) {
  return Array.isArray(value) && value.length <= 20 && value.every(image => isRecord(image)
    && typeof image.attachmentId === 'string' && image.attachmentId.length > 0 && image.attachmentId.length <= 256
    && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mediaType)
    && Number.isSafeInteger(image.bytes) && image.bytes > 0
    && Number.isSafeInteger(image.width) && image.width > 0
    && Number.isSafeInteger(image.height) && image.height > 0
    && (image.name === undefined || typeof image.name === 'string'));
}

function pendingImageFromUpload(upload) {
  const raw = atob(upload.data);
  const bytes = Uint8Array.from(raw, character => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: upload.mediaType }));
  return {
    id: crypto.randomUUID(), mediaType: upload.mediaType, data: upload.data,
    name: upload.name ?? 'Clipboard image', bytes: bytes.byteLength, url,
  };
}

function attachDurableImage(image, node) {
  if (!validImageRefs([image])) { node.alt = 'Image unavailable'; return; }
  const cached = imageUrls.get(image.attachmentId);
  if (cached !== undefined) {
    node.src = cached;
    return;
  }
  if (imageFailures.has(image.attachmentId)) {
    node.alt = 'Image unavailable';
    return;
  }
  const waiting = imageWaiters.get(image.attachmentId);
  if (waiting !== undefined) {
    waiting.push(node);
    return;
  }
  imageWaiters.set(image.attachmentId, [node]);
  vscode.postMessage({ type: 'loadImage', attachmentId: image.attachmentId });
}

function appendImageGallery(parent, images) {
  if (!Array.isArray(images) || images.length === 0) return;
  const gallery = document.createElement('div');
  gallery.className = 'message-images';
  for (const image of images) {
    const preview = document.createElement('img');
    preview.alt = image.name ?? 'Attached image';
    preview.title = preview.alt;
    if (typeof image.previewUrl === 'string') preview.src = image.previewUrl;
    else attachDurableImage(image, preview);
    gallery.append(preview);
  }
  parent.append(gallery);
}

prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    requestSubmission(event.ctrlKey);
  }
});

send.addEventListener('click', (event) => {
  event.preventDefault();
  requestSubmission(event.ctrlKey);
});
function requestSubmission(controlKey) {
  nextSubmitMode = submitModeForGesture(running, controlKey, prompt.value, compacting);
  try { composer.requestSubmit(); }
  finally { nextSubmitMode = 'queue'; }
}
document.addEventListener('keydown', event => setControlHeld(event.ctrlKey));
document.addEventListener('keyup', event => setControlHeld(event.ctrlKey));
document.addEventListener('pointermove', event => setControlHeld(event.ctrlKey));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) setControlHeld(false);
});
window.addEventListener('blur', () => setControlHeld(false));

stop.addEventListener('click', () => {
  if (!backendReady() || stopping || (!running && !compacting && !hasWaitingQueue())) return;
  stopping = true;
  queueNotice = undefined;
  updateInputAvailability();
  renderQueue();
  vscode.postMessage({ type: 'stop' });
});

modelTrigger.addEventListener('click', () => {
  if (modelTrigger.disabled) return;
  if (modelTrigger.dataset.configure === 'true') {
    openProviderSettings();
    return;
  }
  if (modelPicker.hidden) openModelPicker();
  else closeModelPicker(true);
});

modelSearch.addEventListener('input', renderModelPicker);
modelList.addEventListener('scroll', positionModelOptions);
window.addEventListener('resize', positionModelOptions);

providerSettingsTrigger.addEventListener('click', openProviderSettings);
permissionSelect.addEventListener('change', () => {
  const preset = permissionSelect.value;
  if (!backendReady()) { renderPermissionSelect(); return; }
  if (permissionSelecting || preset === 'custom' || preset === permissionSelection?.currentValue) return;
  permissionSelecting = true;
  renderPermissionSelect();
  vscode.postMessage({ type: 'selectPermission', preset });
});

contextMeter.addEventListener('pointerenter', () => setContextOpen(true));
contextMeter.addEventListener('pointerleave', () => {
  if (!contextPinned) setContextOpen(false);
});
contextMeter.addEventListener('focusin', () => setContextOpen(true));
contextMeter.addEventListener('focusout', (event) => {
  if (!contextPinned && !contextMeter.contains(event.relatedTarget)) setContextOpen(false);
});
contextTrigger.addEventListener('click', () => {
  contextPinned = !contextPinned;
  setContextOpen(contextPinned);
});
providerUsage.addEventListener('pointerenter', () => setProviderUsageOpen(true));
providerUsage.addEventListener('pointerleave', () => {
  if (!providerUsagePinned) setProviderUsageOpen(false);
});
providerUsage.addEventListener('focusin', () => setProviderUsageOpen(true));
providerUsage.addEventListener('focusout', (event) => {
  if (!providerUsageRendering && !providerUsagePinned && !providerUsage.contains(event.relatedTarget)) {
    setProviderUsageOpen(false);
  }
});
providerUsageTrigger.addEventListener('click', () => {
  providerUsagePinned = !providerUsagePinned;
  setProviderUsageOpen(providerUsagePinned);
});
sessionInfo.addEventListener('pointerenter', () => setSessionInfoOpen(true));
sessionInfo.addEventListener('pointerleave', () => {
  if (!sessionInfoPinned) setSessionInfoOpen(false);
});
sessionInfo.addEventListener('focusin', () => setSessionInfoOpen(true));
sessionInfo.addEventListener('focusout', (event) => {
  if (!sessionInfoPinned && !sessionInfo.contains(event.relatedTarget)) setSessionInfoOpen(false);
});
sessionInfoTrigger.addEventListener('click', () => {
  sessionInfoPinned = !sessionInfoPinned;
  setSessionInfoOpen(sessionInfoPinned);
});
sessionInfoCopy.addEventListener('click', (event) => {
  event.stopPropagation();
  sessionInfoCopy.disabled = true;
  vscode.postMessage({ type: 'copySessionId' });
});
sessionInfoRefreshTitle.addEventListener('click', (event) => {
  event.stopPropagation();
  if (!backendReady() || sessionInfoRefreshTitle.disabled || !sessionInformation) return;
  sessionInfoRefreshTitle.disabled = true;
  sessionInfoTitleStatus.hidden = false;
  sessionInfoTitleStatus.dataset.error = 'false';
  sessionInfoTitleStatus.textContent = 'Generating title…';
  vscode.postMessage({ type: 'refreshSessionTitle' });
});
compactButton.addEventListener('click', () => {
  if (!backendReady() || running || compacting || compactionSubmitGate.locked || !compactAvailable) return;
  compactResult.hidden = true;
  closeContextPanel();
  compactionSubmitGate.request();
  setCompacting(true);
  vscode.postMessage({ type: 'compact' });
});

stickyPromptJump.addEventListener('click', () => {
  if (stickyPromptTarget === undefined) return;
  setOutputSticky();
  stickyPromptTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

scrollBottom.addEventListener('click', scrollToLatestOutput);

output.addEventListener('scroll', () => {
  scrollTrace.record('native-scroll');
  const nearBottom = isNearOutputBottom();
  const userGesture = userScrollIntent || pointerScrolling;
  if (userGesture && !userScrollAwayIntent && output.scrollTop > lastOutputScrollTop) lastUserDownAt = Date.now();
  const recentDown = Date.now() - lastUserDownAt < 1_500;
  const nextMode = scrollModeAfterScroll(scrollMode, nearBottom, userGesture, userScrollAwayIntent, recentDown);
  lastOutputScrollTop = output.scrollTop;
  if (userGesture || nextMode !== scrollMode) {
    scrollMode = nextMode;
    userScrollIntent = false;
    userScrollAwayIntent = false;
    if (userScrollTimer !== undefined) clearTimeout(userScrollTimer);
    userScrollTimer = undefined;
    if (scrollMode === 'sticky') cancelScheduledOutputScroll();
    else if (!pointerScrolling) followOutput();
    updateScrollButton();
  }
  state.scrollTop = output.scrollTop;
  saveState();
  scheduleStickyPrompt();
  requestOlderHistory();
}, { passive: true });

output.addEventListener('wheel', markUserScrollIntent, { passive: true });
output.addEventListener('touchmove', markUserScrollIntent, { passive: true });

window.addEventListener('resize', () => {
  scrollTrace.record('resize');
  refreshScrollBounds();
  scheduleStickyPrompt();
  positionContextPanel();
  positionProviderUsagePanel();
  positionSessionInfoPanel();
  positionScrollButton();
});

// Route selected transcript text through the same VS Code clipboard bridge as Copy Markdown.
// A webview copy command can target the document rather than the selected element.
function copyTranscriptSelection(event) {
  if (event.defaultPrevented || event.target.closest?.('input, textarea, select, [contenteditable]')) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !output.contains(selection.anchorNode)
    || !output.contains(selection.focusNode)) return;
  const text = selection.toString();
  if (!text || new Blob([text]).size > 4 * 1024 * 1024) return;
  vscode.postMessage({ type: 'copyText', format: 'plain', text });
  event.preventDefault();
  event.stopPropagation();
}

document.addEventListener('copy', copyTranscriptSelection);
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.isComposing
    && event.key.toLowerCase() === 'c') copyTranscriptSelection(event);
});

// Transcript links and copy controls are handled once by the common presenter.

document.addEventListener('pointerdown', (event) => {
  if (event.button === 0 && output.contains(event.target)) {
    pointerScrolling = true;
    markUserScrollIntent();
  }
  const targetControl = event.target.closest?.('.stat-control');
  closeStatControls(targetControl);
  if (!modelControls.contains(event.target)) closeModelPicker();
  else if (!modelOptionsPopup.contains(event.target) && !modelOptionsAnchor?.contains(event.target)) closeModelOptions();
  if (!contextMeter.contains(event.target)) closeContextPanel();
  if (!providerUsage.contains(event.target)) closeProviderUsagePanel();
  if (!sessionInfo.contains(event.target)) closeSessionInfoPanel();
});

document.addEventListener('pointerup', finishPointerInteraction);
document.addEventListener('pointercancel', finishPointerInteraction);
document.addEventListener('selectionchange', () => sharedTranscript.flush());

document.addEventListener('keydown', (event) => {
  if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)
    && !event.target.closest?.('textarea, input, select, button')) {
    markUserScrollIntent(event);
  }
  if (event.key !== 'Escape') return;
  if (!modelOptionsPopup.hidden) {
    event.preventDefault();
    closeModelOptions(true);
    return;
  }
  if (!modelPicker.hidden) closeModelPicker(true);
  if (!contextPanel.hidden) closeContextPanel(true);
  if (!providerUsagePanel.hidden) closeProviderUsagePanel(true);
  if (!sessionInfoPanel.hidden) closeSessionInfoPanel(true);
  closeStatControls();
});

const markdownImageRequests = new Map();
function clearMarkdownImageRequests() {
  for (const pending of markdownImageRequests.values()) { clearTimeout(pending.timer); pending.reject(new Error('Image unavailable')); }
  markdownImageRequests.clear();
}
function requestMarkdownImage(path) {
  if (typeof path !== 'string' || !path || path.length > 4096 || !state.sessionId || markdownImageRequests.size >= 32) return Promise.reject(new Error('Image unavailable'));
  const requestId = crypto.randomUUID(), sessionId = state.sessionId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { markdownImageRequests.delete(requestId); reject(new Error('Image unavailable')); }, 30000);
    markdownImageRequests.set(requestId, { resolve, reject, timer, sessionId });
    vscode.postMessage({ type: 'loadMarkdownImage', requestId, path });
  });
}

window.addEventListener('message', (event) => {
  applyHostMessage(event.data);
});

function reportDiagnosticBatch(batchId, processed, failed) {
  try {
    vscode.postMessage({ type: 'diagnosticBatch', batchId, processed, failed });
  } catch (_error) {
    // Diagnostics must not change transcript delivery.
  }
}

function applyHostMessage(message) {
  if (!isRecord(message)) return;
  if (message.type === 'markdownImageLoaded' || message.type === 'markdownImageFailed') {
    const pending = markdownImageRequests.get(message.requestId);
    if (!pending) return;
    markdownImageRequests.delete(message.requestId); clearTimeout(pending.timer);
    const image = message.image;
    if (pending.sessionId === state.sessionId && message.type === 'markdownImageLoaded' && isRecord(image)
      && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mediaType)
      && typeof image.data === 'string' && image.data.length > 0 && image.data.length <= 27962028
      && image.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(image.data)) pending.resolve({ mediaType: image.mediaType, data: image.data });
    else pending.reject(new Error('Image unavailable'));
    return;
  }
  if (message.type === 'openProviderSettings' && Object.keys(message).length === 1) {
    openProviderSettings();
    return;
  }
  if (message.type === 'batch') {
    if (!Array.isArray(message.messages) || message.messages.length > 64
      || !Number.isSafeInteger(message.batchId) || message.batchId <= 0
      || typeof message.trace !== 'boolean') return;
    let processed = 0;
    scrollTrace.setBatch(message.batchId);
    try {
      for (const item of message.messages) {
        if (isRecord(item) && item.type !== 'batch') {
          const kinds = Object.hasOwn(scrollHostKinds, item.type) ? scrollHostKinds[item.type] : undefined;
          if (kinds !== undefined) scrollTrace.record(kinds[0]);
          applyHostMessage(item);
          if (kinds !== undefined) scrollTrace.afterMutation(kinds[1]);
          processed += 1;
        }
      }
    } catch (error) {
      reportDiagnosticBatch(message.batchId, processed, true);
      throw error;
    } finally {
      scrollTrace.setBatch(0);
    }
    if (message.trace) reportDiagnosticBatch(message.batchId, processed, false);
    return;
  }
  if (message.type === 'goalActivity') {
    backgroundActivity.updateGoal(message.goal);
    return;
  }
  if (message.type === 'goalActionResult') {
    backgroundActivity.goalResult(message);
    return;
  }
  if (message.type === 'backgroundActivity') {
    backgroundActivity.update(message.items);
    return;
  }
  if (message.type === 'backgroundOutput') {
    backgroundActivity.output(message.id, message.text);
    return;
  }
  if (message.type === 'backendConnection') {
    if (Object.keys(message).length !== 3
      || !Object.hasOwn(message, 'phase') || !Object.hasOwn(message, 'ready')
      || !['connected', 'connecting', 'disconnected'].includes(message.phase)
      || typeof message.ready !== 'boolean' || message.ready && message.phase !== 'connected') return;
    if (!message.ready) connectionRecovered = true;
    if (message.ready && connectionRecovered) hostStatus = 'Connected';
    backendConnection = { phase: message.phase, ready: message.ready };
    if (!message.ready) clearFullAccessRequests('unavailable');
    updateInputAvailability();
    sharedTranscript.refreshHostCapabilities();
    renderPermissionSelect();
    renderQueue();
    if (!modelPicker.hidden) renderModelPicker();
    renderActivityStatus();
    return;
  }
  if (applySharedTranscriptMessage(message)) return;
  if (message.type === 'connected' && Object.keys(message).length === 1) {
    clientReady = true;
    updateInputAvailability();
    return;
  }
  if (message.type === 'forkDraft' && isRecord(message.draft)
    && typeof message.draft.sourceSessionId === 'string'
    && Number.isSafeInteger(message.draft.atSeq)) {
    backgroundActivity.reset();
    state.forkDraft = message.draft;
    sharedTranscript.refreshHostCapabilities?.();
    clearMarkdownImageRequests();
    state.sessionId = undefined;
    forkDraftBanner.hidden = false;
    providerSettingsTrigger.disabled = true;
    renderModelTrigger();
    renderPermissionSelect();
    renderContextMeter();
    updateInputAvailability();
    saveState();
    return;
  }
  if (message.type === 'session') {
    if (state.sessionId !== message.sessionId) {
      backgroundActivity.reset();
      clearMarkdownImageRequests();
    }
    state.sessionId = message.sessionId;
    state.forkDraft = undefined;
    sharedTranscript.refreshHostCapabilities?.();
    forkDraftBanner.hidden = true;
    providerSettingsTrigger.disabled = false;
    renderModelTrigger();
    renderPermissionSelect();
    renderContextMeter();
    updateInputAvailability();
    if (message.sessionId === restoredSessionId) {
      requestAnimationFrame(setOutputFollow);
    }
    saveState();
    vscode.postMessage({ type: 'sessionBound', sessionId: message.sessionId });
    return;
  }
  if (message.type === 'sessionInformation') {
    if (!isSessionInformation(message)) return;
    sessionInformation = {
      sessionId: message.sessionId,
      companionVersion: message.companionVersion,
      backendVersion: message.backendVersion,
    };
    renderSessionInformation();
    return;
  }
  if (message.type === 'sessionTitle') {
    if (typeof message.title !== 'string' || message.title.length === 0) return;
    sessionInfoTitle.textContent = message.title;
    sessionInfoTitle.title = message.title;
    return;
  }
  if (message.type === 'sessionTitleRefreshResult') {
    sessionInfoRefreshTitle.disabled = false;
    sessionInfoTitleStatus.hidden = false;
    if (typeof message.error === 'string') {
      sessionInfoTitleStatus.dataset.error = 'true';
      sessionInfoTitleStatus.textContent = message.error;
    } else {
      sessionInfoTitleStatus.dataset.error = 'false';
      sessionInfoTitleStatus.textContent = typeof message.title === 'string'
        ? 'Title updated' : 'No title input is available';
    }
    return;
  }
  if (message.type === 'sessionIdCopied') {
    showSessionInfoStatus('Copied');
    sessionInfoCopy.disabled = false;
    return;
  }
  if (message.type === 'sessionIdCopyFailed') {
    if (typeof message.text !== 'string') return;
    showSessionInfoStatus(message.text, true);
    sessionInfoCopy.disabled = false;
    return;
  }
  if (message.type === 'imageLoaded') {
    if (typeof message.attachmentId !== 'string' || !validImageUpload(message.image)) return;
    const waiting = imageWaiters.get(message.attachmentId);
    if (waiting === undefined) return;
    const image = pendingImageFromUpload(message.image);
    imageUrls.set(message.attachmentId, image.url);
    for (const node of waiting) node.src = image.url;
    imageWaiters.delete(message.attachmentId);
    return;
  }
  if (message.type === 'imageLoadFailed') {
    if (typeof message.attachmentId !== 'string') return;
    imageFailures.add(message.attachmentId);
    for (const node of imageWaiters.get(message.attachmentId) ?? []) node.alt = 'Image unavailable';
    imageWaiters.delete(message.attachmentId);
    return;
  }
  if (message.type === 'historyState') {
    historyHasMore = message.hasMore === true;
    historyLoading = false;
    requestAnimationFrame(() => requestOlderHistory(true));
    return;
  }
  if (message.type === 'historyLoadFailed') {
    historyLoading = false;
    status.textContent = typeof message.text === 'string' ? message.text : 'Could not load earlier history';
    return;
  }
  if (message.type === 'modelCatalog') {
    if (!isModelCatalog(message.catalog)) return;
    modelCatalog = message.catalog;
    renderModelTrigger();
    updateInputAvailability();
    if (!modelPicker.hidden) renderModelPicker();
    return;
  }
  if (message.type === 'modelSelection') {
    if (!isModelSelection(message.selection)) return;
    modelSelection = message.selection;
    renderModelTrigger();
    renderProviderUsage();
    updateInputAvailability();
    if (!modelPicker.hidden) renderModelPicker();
    return;
  }
  if (message.type === 'modelSelecting') {
    modelSelecting = message.value === true;
    renderModelTrigger();
    return;
  }
  if (message.type === 'modelCatalogRefreshFailed') {
    hostStatus = 'Model catalog refresh failed; close and reopen the model picker to retry.';
    renderActivityStatus();
    return;
  }
  if (message.type === 'modelSelectionFailed') {
    status.textContent = typeof message.text === 'string' ? message.text : 'Could not select model';
    return;
  }
  if (message.type === 'providerSettings') {
    if (providerSettingsSnapshotError(message.snapshot) !== undefined) return;
    providerSettingsSnapshot = message.snapshot;
    renderModelTrigger();
    updateInputAvailability();
    if (!modelPicker.hidden) renderModelPicker();
    return;
  }
  if (message.type === 'fullAccessApprovalResult') {
    if (!approvalUuid(message.requestId) || !approvalUuid(message.token) || !fullAccessStatuses.has(message.status)) return;
    const pending = fullAccessRequests.get(message.requestId);
    if (!pending || pending.token !== message.token) return;
    fullAccessRequests.delete(message.requestId);
    clearTimeout(pending.timer);
    pending.resolve({ status: message.status });
    return;
  }
  if (message.type === 'permissionSelection') {
    if (message.selection !== undefined && !isPermissionSelection(message.selection)) return;
    permissionSelection = message.selection;
    sharedTranscript.refreshHostCapabilities?.();
    renderPermissionSelect();
    return;
  }
  if (message.type === 'permissionSelecting') {
    permissionSelecting = message.value === true;
    renderPermissionSelect();
    return;
  }
  if (message.type === 'permissionSelectionFailed') {
    status.textContent = 'Could not select permission';
    return;
  }
  if (message.type === 'contextPressure') {
    if (message.pressure !== undefined && !isContextPressure(message.pressure)) return;
    contextPressure = message.pressure;
    renderContextMeter();
    return;
  }
  if (message.type === 'sessionCost') {
    if (message.cost !== undefined && !isCostSummary(message.cost)) return;
    sessionCost = message.cost;
    renderSessionCost();
    return;
  }
  if (message.type === 'providerAccounts') {
    if (!Array.isArray(message.snapshots) || !message.snapshots.every(isProviderAccountSnapshot)) return;
    providerAccounts = message.snapshots;
    for (const snapshot of providerAccounts) {
      if (snapshot.error === undefined) providerUsageErrors.delete(snapshot.provider);
    }
    renderProviderUsage();
    return;
  }
  if (message.type === 'providerUsageRefreshing') {
    if (typeof message.provider !== 'string') return;
    if (message.value === true) providerUsageRefreshing.add(message.provider);
    else providerUsageRefreshing.delete(message.provider);
    renderProviderUsage();
    return;
  }
  if (message.type === 'providerUsageFailed') {
    if (typeof message.provider !== 'string' || typeof message.text !== 'string') return;
    providerUsageErrors.set(message.provider, message.text);
    renderProviderUsage();
    return;
  }
  if (message.type === 'compactAvailable') {
    compactAvailable = message.value === true;
    renderContextMeter();
    return;
  }
  if (message.type === 'compacting') {
    setCompacting(message.value === true);
    return;
  }
  if (message.type === 'compactResult') {
    if (!['success', 'error'].includes(message.kind)
      || (message.text !== undefined && typeof message.text !== 'string')) return;
    if (compactionSubmitGate.settle()) updateInputAvailability();
    compactResult.hidden = message.text === undefined;
    compactResult.dataset.kind = message.kind;
    compactResult.textContent = message.text ?? '';
    return;
  }
  if (message.type === 'queue') {
    if (!Array.isArray(message.items) || !message.items.every((item) =>
      isRecord(item) && typeof item.id === 'string' && typeof item.text === 'string'
      && typeof item.textOnly === 'boolean' && typeof item.takeBackAvailable === 'boolean'
      && validImageRefs(item.images)
      && ['user', 'agent-message', 'subagent-settled', 'other'].includes(item.sourceKind)
      && (item.contextLabel === undefined || typeof item.contextLabel === 'string')
      && ['queued', 'steering', 'context'].includes(item.placement)
      && (item.requestId === undefined || typeof item.requestId === 'string'))) return;
    hostQueue = message.items.filter((item) => !removedQueueIds.has(item.id));
    syncPendingAgentRows();
    updateInputAvailability();
    renderQueue();
    return;
  }
  if (message.type === 'queueItemRemoved') {
    if (typeof message.itemId !== 'string'
      || (message.action !== 'remove' && message.action !== 'takeBack')
      || (message.requestId !== undefined && typeof message.requestId !== 'string')
      || (message.action === 'takeBack' && (typeof message.text !== 'string'
        || !Array.isArray(message.images) || !message.images.every(validImageUpload)))) return;
    const restoredImages = message.action === 'takeBack'
      ? message.images.map(pendingImageFromUpload) : [];
    pendingQueueActions.delete(message.itemId);
    removedQueueIds.add(message.itemId);
    hostQueue = hostQueue.filter((item) => item.id !== message.itemId);
    syncPendingAgentRows();
    if (typeof message.requestId === 'string') pendingSubmissions.delete(message.requestId);
    if (message.action === 'takeBack') {
      if (prompt.value.trim().length === 0 && pendingImages.length === 0) {
        prompt.value = message.text;
        pendingImages = restoredImages;
        renderImageTray();
        autoGrowPrompt();
        prompt.focus();
      } else {
        prompt.value = `${message.text}${prompt.value === '' ? '' : `\n\n${prompt.value}`}`;
        pendingImages = [...restoredImages, ...pendingImages];
        renderImageTray();
        autoGrowPrompt();
        queueNotice = 'The queued message was returned above the newer draft.';
      }
    }
    updateInputAvailability();
    renderQueue();
    return;
  }
  if (message.type === 'queueItemSteered') {
    if (typeof message.itemId !== 'string' || Object.keys(message).length !== 2) return;
    pendingQueueActions.delete(message.itemId);
    updateInputAvailability();
    renderQueue();
    return;
  }
  if (message.type === 'queueActionFailed') {
    if (typeof message.itemId !== 'string' || typeof message.text !== 'string') return;
    pendingQueueActions.delete(message.itemId);
    queueNotice = message.text;
    updateInputAvailability();
    renderQueue();
    return;
  }
  if (message.type === 'queueStopResult') {
    if (!Number.isSafeInteger(message.failed) || message.failed < 0
      || typeof message.cancelFailed !== 'boolean') return;
    queueNotice = message.failed > 0 || message.cancelFailed
      ? 'Stop could not clear every waiting message. Check the queue before sending again.' : undefined;
    renderQueue();
    return;
  }
  if (message.type === 'goalResult') {
    if (!goalRequestId || message.requestId !== goalRequestId || !['success', 'error'].includes(message.kind)
      || (message.text !== undefined && typeof message.text !== 'string')) return;
    goalRequestId = undefined;
    sending = false;
    if (message.kind === 'success') {
      prompt.value = '';
      pendingImages.forEach(image => URL.revokeObjectURL(image.url));
      pendingImages = [];
      showImageError('');
      autoGrowPrompt();
    }
    showGoalResult(message.kind, message.text ?? (message.kind === 'success' ? 'Goal command completed.' : 'Goal command failed.'));
    updateInputAvailability();
    return;
  }
  if (message.type === 'submissionAccepted') {
    if (typeof message.requestId !== 'string') return;
    if (activeSubmissionId === message.requestId) {
      activeSubmissionId = undefined;
      prompt.value = '';
      pendingImages.forEach(image => URL.revokeObjectURL(image.url));
      pendingImages = [];
      showImageError('');
      autoGrowPrompt();
      updateInputAvailability();
    }
    pendingSubmissions.delete(message.requestId);
    renderQueue();
    return;
  }
  if (message.type === 'submissionFailed') {
    if (typeof message.requestId !== 'string') return;
    if (message.disposition === 'unconfirmed' && !observedSubmissions.has(message.requestId)) {
      rememberBounded(unconfirmedSubmissions, message.requestId);
    }
    renderActivityStatus();
    if (activeSubmissionId === message.requestId) activeSubmissionId = undefined;
    pendingSubmissions.delete(message.requestId);
    renderQueue();
    return;
  }
  if (message.type === 'restoreSubmission') {
    if (typeof message.text !== 'string' || !Array.isArray(message.images)
      || message.images.length > 20 || !message.images.every(validImageUpload)) return;
    if (prompt.value.trim() !== '' || pendingImages.length > 0) return;
    prompt.value = message.text;
    pendingImages = message.images.map(pendingImageFromUpload);
    renderImageTray();
    autoGrowPrompt();
    updateInputAvailability();
    return;
  }
  if (message.type === 'submissionObserved') {
    observeSubmission(message.requestId);
    pendingSubmissions.delete(message.requestId);
    renderQueue();
    return;
  }
  if (message.type === 'running') {
    if (typeof message.value !== 'boolean') return;
    sharedTranscript.event({ type: 'running', args: [message.value] });
    setRunning(message.value);
    return;
  }
  if (message.type === 'status') {
    if (typeof message.text !== 'string') return;
    hostStatus = message.text;
    renderActivityStatus();
    return;
  }
  if (message.type === 'sending') {
    sending = message.value === true;
    updateInputAvailability();
    return;
  }
  if (message.type === 'stopping') {
    stopping = message.value === true;
    updateInputAvailability();
    renderQueue();
    return;
  }
}

// Translate the webview's compatibility wire envelope into canonical sink events.
// Returning true prevents the historical rendering path from running a second time.
function applySharedTranscriptMessage(message) {
  let event;
  switch (message.type) {
    case 'resetTranscript':
      backgroundActivity.reset();
      clearFullAccessRequests();
      clearMarkdownImageRequests();
      committedAgentIds.clear();
      activeTurn = undefined;
      prependState = undefined;
      stickyPromptTarget = undefined;
      stickyPrompt.hidden = true;
      refreshScrollBounds.invalidate();
      event = { type: 'reset', args: [] };
      break;
    case 'message':
      if ((message.images !== undefined && !validImageRefs(message.images))
        || (message.messageId !== undefined && (typeof message.messageId !== 'string' || message.messageId.length === 0))) return true;
      event = { type: 'history', args: [message.role, message.text, message.time, message.turn, message.step, message.images, ...(message.messageId === undefined ? [] : [message.messageId])] };
      break;
    case 'userCommitted':
      if (typeof message.text !== 'string' || !Number.isSafeInteger(message.turn) || message.turn <= 0
        || (message.time !== undefined && !Number.isFinite(message.time))
        || (message.step !== undefined && (!Number.isSafeInteger(message.step) || message.step < 0))
        || (message.images !== undefined && !validImageRefs(message.images))
        || (message.messageId !== undefined && (typeof message.messageId !== 'string' || message.messageId.length === 0))) return true;
      if (typeof message.requestId === 'string') {
        pendingSubmissions.delete(message.requestId);
        committedRequestIds.add(message.requestId);
        observeSubmission(message.requestId);
      }
      hostQueue = hostQueue.filter(item => item.id !== message.messageId
        && (typeof message.requestId !== 'string' || item.requestId !== message.requestId));
      activeTurn = message.turn;
      renderQueue();
      event = { type: 'userCommitted', args: [message.requestId, message.text, message.time, message.turn, message.step, message.images, ...(message.messageId === undefined ? [] : [message.messageId])] };
      break;
    case 'assistantStart': event = { type: 'assistantStart', args: [message.turn, message.step] }; break;
    case 'assistantRender': event = { type: 'assistantSnapshot', args: [message.text] }; break;
    case 'assistantAbandoned': event = { type: 'assistantAbandoned', args: [] }; break;
    case 'assistantTime': event = { type: 'assistantTime', args: [message.time] }; break;
    case 'approvalAnswerUnavailable': event = { type: 'approvalAnswerUnavailable', args: [message.token] }; break;
    case 'process':
      event = { type: 'process', args: [message.event] };
      try { if (chatUi.decodeTranscriptEvent(event) === undefined) return true; }
      catch (_error) { return true; }
      if (isRecord(message.event)) {
        activeTurn = message.event.turn;
        if (message.event.type === 'context' && typeof message.event.messageId === 'string') {
          committedAgentIds.add(message.event.messageId);
        }
      }
      break;
    case 'compaction':
      if (!isCompactionEvent(message.event)) return true;
      if (compactionSubmitGate.observe(message.event)) updateInputAvailability();
      event = { type: 'compaction', args: [message.event] };
      break;
    case 'historyPrependStart':
      if (prependState !== undefined) return true;
      cancelScheduledOutputScroll();
      prependState = { scrollTop: output.scrollTop, scrollHeight: output.scrollHeight,
        following: scrollMode === 'follow' && !userScrollIntent && !pointerScrolling };
      event = { type: 'historyPrependStart', args: [] };
      break;
    case 'historyPrependEnd': {
      const previous = prependState;
      sharedTranscript.event({ type: 'historyPrependEnd', args: [] });
      prependState = undefined;
      if (previous !== undefined && !previous.following) {
        output.scrollTop = previous.scrollTop + output.scrollHeight - previous.scrollHeight;
        state.scrollTop = output.scrollTop;
        saveState();
      } else followOutput();
      scheduleStickyPrompt();
      return true;
    }
    case 'error': event = { type: 'history', args: ['error', message.text] }; break;
    default: return false;
  }
  try {
    sharedTranscript.event(event);
  } catch (error) {
    // A malformed host event is ignored at the common contract boundary.
    if (!(error instanceof Error) || !/^Invalid .*event/.test(error.message)) throw error;
  }
  if (message.type === 'process') renderQueue();
  followOutput();
  scheduleStickyPrompt();
  return true;
}

function hasWaitingQueue() {
  return hostQueue.some((item) => !removedQueueIds.has(item.id)
    && (typeof item.requestId !== 'string' || !committedRequestIds.has(item.requestId)));
}

function renderQueue() {
  const previousScrollTop = queue.scrollTop;
  queue.replaceChildren();
  const pendingContextIds = sharedTranscript.pendingContextIds;
  const dockQueue = hostQueue.filter(item => !pendingContextIds.has(item.id) && !committedAgentIds.has(item.id));
  const { items, lastQueuedId } = projectQueueDock(dockQueue, pendingSubmissions.values(),
    committedRequestIds, removedQueueIds);
  queue.hidden = items.length === 0 && queueNotice === undefined;
  for (const item of items) {
    const row = document.createElement('article');
    row.className = 'queue-item';
    const label = document.createElement('span');
    label.className = 'queue-label';
    label.textContent = item.state;
    const text = document.createElement('span');
    text.className = 'queue-text';
    text.textContent = item.text;
    const content = document.createElement('div');
    content.className = 'queue-content';
    row.append(label);
    appendImageGallery(content, item.images);
    content.append(text);
    row.append(content);
    if (typeof item.id === 'string' && item.sourceKind === 'user') {
      row.dataset.itemId = item.id;
      const actions = document.createElement('div');
      actions.className = 'queue-actions';
      if (item.placement === 'queued') {
        const steer = document.createElement('button');
        steer.type = 'button';
        steer.textContent = 'Steer';
        steer.setAttribute('aria-label', 'Steer queued message into current Turn');
        steer.title = running ? 'Move this message into the running Turn' : 'Available while a Turn is running';
        steer.disabled = !backendReady() || !canSteerQueued(item, running) || stopping || pendingQueueActions.size > 0;
        steer.addEventListener('click', () => requestQueueAction(item.id, 'steer'));
        actions.append(steer);
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', 'Remove waiting message');
      remove.disabled = !backendReady() || stopping || pendingQueueActions.size > 0;
      remove.addEventListener('click', () => requestQueueAction(item.id, 'remove'));
      actions.append(remove);
      if (item.id === lastQueuedId && item.placement === 'queued') {
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.textContent = 'Edit';
        edit.setAttribute('aria-label', 'Return last queued message to composer');
        edit.title = 'Remove this message and return its text and images to the composer';
        edit.disabled = !backendReady() || stopping || pendingQueueActions.size > 0 || !item.takeBackAvailable
          || prompt.value.trim().length > 0 || pendingImages.length > 0;
        actions.append(edit);
        edit.addEventListener('click', () => requestQueueAction(item.id, 'takeBack'));
      }
      row.append(actions);
    }
    queue.append(row);
  }
  if (queueNotice !== undefined) {
    const notice = document.createElement('p');
    notice.className = 'queue-notice';
    notice.setAttribute('role', 'status');
    notice.textContent = queueNotice;
    queue.append(notice);
  }
  queue.scrollTop = previousScrollTop;
}

function requestQueueAction(itemId, action) {
  const item = hostQueue.find((candidate) => candidate.id === itemId);
  if (!backendReady() || stopping || pendingQueueActions.size > 0 || item === undefined) return;
  if (action === 'steer' && !canSteerQueued(item, running)) return;
  if (action === 'takeBack' && (prompt.value.trim().length > 0 || pendingImages.length > 0)) return;
  pendingQueueActions.set(itemId, action);
  queueNotice = undefined;
  updateInputAvailability();
  renderQueue();
  vscode.postMessage({ type: 'queueAction', itemId, action });
}

function syncPendingAgentRows() {
  sharedTranscript.event({ type: 'queue', args: [hostQueue] });
}

function incompleteSessionCost(cost) {
  return cost.coverage?.partiallyAccountedTurns > 0 || cost.coverage?.unaccountedTurns > 0;
}

function appendCostBreakdown(panel, cost) {
  const rows = [];
  const partial = incompleteSessionCost(cost);
  for (const total of cost.totals) {
    rows.push([`${partial ? 'Known subtotal' : 'Total'} (${total.currency})`, partial ? `≥${formatMoney(total, undefined, true)} known` : formatMoney(total)]);
  }
  if (isRecord(cost.coverage)) {
    rows.push(['Accounted turns', String(cost.coverage.accountedTurns)]);
    if (cost.coverage.partiallyAccountedTurns !== undefined) {
      rows.push(['Partially accounted turns', String(cost.coverage.partiallyAccountedTurns)]);
    }
    if (partial) {
      rows.push(['Unaccounted turns', String(cost.coverage.unaccountedTurns)]);
    }
  }
  for (const bucket of cost.breakdown) {
    rows.push([
      `${titleCase(bucket.kind)} · ${String(bucket.calls)} call${bucket.calls === 1 ? '' : 's'}${partial ? ` (${bucket.currency})` : ''}`,
      formatMoney(bucket, undefined, partial),
    ]);
  }
  for (const detail of cost.details ?? []) {
    rows.push([`${titleCase(detail.kind)} detail`, formatMoney(detail)]);
    rows.push(['Coverage', detail.scope === 'turn' ? 'Complete turn snapshot' : 'Model call']);
    if (Array.isArray(detail.routes) && detail.routes.length > 0) {
      rows.push(['Provider / model', detail.routes.join(', ')]);
    }
    if (Array.isArray(detail.sources) && detail.sources.length > 0) {
      rows.push(['Source', detail.sources.join(', ')]);
    }
    if (Array.isArray(detail.tariffVersions) && detail.tariffVersions.length > 0) {
      rows.push(['Tariff', detail.tariffVersions.join(', ')]);
    }
    if (isRecord(detail.components)) {
      for (const [key, title] of [
        ['inputNanos', 'Input'],
        ['outputNanos', 'Output'],
        ['cacheReadNanos', 'Cache read'],
        ['cacheWriteNanos', 'Cache write'],
      ]) {
        if (Number.isSafeInteger(detail.components[key])) {
          rows.push([title, formatMoney({ currency: detail.currency, nanos: detail.components[key] })]);
        }
      }
    }
  }
  appendStatRows(panel, rows);
}

function compactCostSummary(cost, smallAmountDigits) {
  const partial = incompleteSessionCost(cost);
  if (cost.totals.length !== 1) {
    const suffix = partial ? ' · known subtotal' : '';
    return `${String(cost.totals.length)} currencies${suffix}`;
  }
  const total = cost.totals[0];
  const unit = total.nanos < 100_000_000 ? 1_000_000 : 100_000;
  const amount = formatMoney(partial ? { ...total, nanos: total.nanos - total.nanos % unit } : total, smallAmountDigits);
  if (partial) return `≥${amount} known`;
  const kinds = new Set(cost.breakdown.map((bucket) => bucket.kind));
  if (kinds.size > 1) return `Σ ${amount}`;
  if (kinds.has('estimated')) return `~${amount}`;
  if (kinds.has('virtual')) return `${amount} equivalent`;
  return amount;
}

function formatMoney(amount, smallAmountDigits, fullPrecision = false) {
  const value = amount.nanos / 1_000_000_000;
  // Rounding up a known subtotal would overstate the lower bound.
  const digits = fullPrecision || (value > 0 && value < 0.000001) ? 9 : value < 0.01 ? 6 : 4;
  const fixedDigits = !fullPrecision && smallAmountDigits !== undefined && value < 0.1 ? smallAmountDigits : undefined;
  try {
    return new Intl.NumberFormat(amount.currency === 'USD' ? 'en-US' : undefined, {
      style: 'currency',
      currency: amount.currency,
      minimumFractionDigits: fixedDigits ?? (value === 0 ? 2 : value < 0.01 ? Math.min(4, digits) : 2),
      maximumFractionDigits: fixedDigits ?? digits,
    }).format(value);
  } catch {
    return `${value.toFixed(fixedDigits ?? digits)} ${amount.currency}`;
  }
}

function statControl(id, iconKind, labelText, titleText, valueText) {
  const root = document.createElement('details');
  root.className = 'stat-control';
  root.open = disclosureState(id, false);
  root.addEventListener('toggle', () => {
    state.disclosures[id] = root.open;
    saveState();
  });
  const trigger = document.createElement('summary');
  trigger.className = 'stat-trigger';
  const icon = statIcon(iconKind);
  const label = document.createElement('span');
  label.textContent = labelText;
  trigger.append(icon, label);
  const panel = document.createElement('div');
  panel.className = 'stat-panel';
  const title = document.createElement('div');
  title.className = 'stat-title';
  const titleLabel = document.createElement('span');
  titleLabel.textContent = titleText;
  const titleValue = document.createElement('strong');
  titleValue.textContent = valueText;
  title.append(titleLabel, titleValue);
  panel.append(title);
  root.append(trigger, panel);
  return { root, panel };
}

function closeStatControls(except) {
  for (const control of document.querySelectorAll('.stat-control[open]')) {
    if (control !== except) control.open = false;
  }
}

function statIcon(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('stat-icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  if (kind === 'usage') {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M2.5 3.5C2.5 2.1 4.9 1 8 1s5.5 1.1 5.5 2.5v9C13.5 13.9 11.1 15 8 15s-5.5-1.1-5.5-2.5v-9Zm1 0C3.5 4.2 5.3 5 8 5s4.5-.8 4.5-1.5S10.7 2 8 2s-4.5.8-4.5 1.5Zm0 3v2C3.5 9.2 5.3 10 8 10s4.5-.8 4.5-1.5v-2C11.5 7.2 9.9 8 8 8s-3.5-.8-4.5-1.5Zm9 4C11.5 11.2 9.9 12 8 12s-3.5-.8-4.5-1.5v2C3.5 13.2 5.3 14 8 14s4.5-.8 4.5-1.5v-2Z');
    svg.append(path);
  } else if (kind === 'cost') {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M2.5 5C2.5 3.9 4.9 3 8 3s5.5.9 5.5 2v6c0 1.1-2.4 2-5.5 2s-5.5-.9-5.5-2V5Zm1 0c0 .4 1.6 1 4.5 1s4.5-.6 4.5-1S10.9 4 8 4s-4.5.6-4.5 1Zm0 2v1c0 .4 1.6 1 4.5 1s4.5-.6 4.5-1V7c-1 .6-2.7 1-4.5 1s-3.5-.4-4.5-1Zm0 3v1c0 .4 1.6 1 4.5 1s4.5-.6 4.5-1v-1c-1 .6-2.7 1-4.5 1s-3.5-.4-4.5-1Z');
    svg.append(path);
  } else {
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '6');
    circle.setAttribute('fill', 'none');
    circle.setAttribute('stroke', 'currentColor');
    circle.setAttribute('stroke-width', '1.3');
    const hand = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    hand.setAttribute('d', 'M8 4.5V8l2.5 1.5');
    hand.setAttribute('fill', 'none');
    hand.setAttribute('stroke', 'currentColor');
    hand.setAttribute('stroke-width', '1.3');
    hand.setAttribute('stroke-linecap', 'round');
    svg.append(circle, hand);
  }
  return svg;
}

function appendStatRows(panel, rows) {
  const list = document.createElement('dl');
  for (const [label, value] of rows) {
    const term = document.createElement('dt');
    term.textContent = label;
    const detail = document.createElement('dd');
    detail.textContent = value;
    list.append(term, detail);
  }
  panel.append(list);
}

function compactTokens(value) {
  if (!Number.isFinite(value)) return '—';
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${Math.round(value / 1000)}K`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

function exactTokens(value) {
  return Number.isFinite(Number(value)) ? Math.round(Number(value)).toLocaleString() : '—';
}

function findCatalogModel(providerId, modelId) {
  for (const group of modelCatalog?.groups ?? []) {
    if (group.id !== providerId) continue;
    const model = group.models.find(candidate => candidate.optionSelections?.some(route => route.model === modelId))
      ?? group.models.find(candidate => candidate.id === modelId);
    if (model !== undefined) return { group, model };
  }
  return undefined;
}

function optionRoute(model, modelId) {
  return model.optionSelections?.find(route => route.model === modelId)
    ?? model.optionSelections?.find(route => model.options.every(option => route.values[option.id] === option.defaultValue));
}

function modelModifiers(model, selection) {
  const values = optionRoute(model, selection?.model)?.values;
  const labels = (model.options ?? []).flatMap(option => {
    const value = values?.[option.id];
    return value === option.defaultValue ? [] : option.values.filter(item => item.id === value).map(item => item.name);
  });
  const effort = selection?.reasoningEffort;
  if (effort !== undefined && effort !== model.reasoning?.defaultEffort) labels.push(effortLabel(model, effort) ?? effort);
  return labels;
}

function effortLabel(model, effort) {
  if (!isRecord(model?.reasoning)) return undefined;
  if (effort === undefined) {
    const name = model.reasoning.efforts.find(candidate => candidate.id === model.reasoning.defaultEffort)?.name;
    return name === undefined ? 'Provider default' : `${name} (default)`;
  }
  return model.reasoning.efforts.find((candidate) => candidate.id === effort)?.name ?? effort;
}

function openProviderSettings() {
  closeModelPicker();
  vscode.postMessage({ type: 'openSettings' });
}

function selectedModelEnabled() {
  if (modelSelection === undefined || modelCatalog === undefined
    || !modelCatalog.routableProviders.includes(modelSelection.provider)) return false;
  const provider = providerSettingsSnapshot?.providers.find(candidate => candidate.id === modelSelection.provider);
  const model = provider?.models.find(candidate => candidate.id === modelSelection.model);
  return model?.enabled !== false;
}

function selectedModelAcceptsImages() {
  const models = modelCatalog?.groups.find(group => group.id === modelSelection?.provider)?.models;
  const model = models?.find(candidate => candidate.id === modelSelection?.model)
    ?? findCatalogModel(modelSelection?.provider, modelSelection?.model)?.model;
  return model?.inputModalities === undefined || model.inputModalities.includes('image');
}

function renderModelTrigger() {
  const found = modelSelection === undefined
    ? undefined
    : findCatalogModel(modelSelection.provider, modelSelection.model);
  const modelName = modelCatalog !== undefined && modelCatalog.routableProviders.length === 0
    ? 'Configure a provider'
    : (found === undefined
      ? modelSelection === undefined ? 'Loading models…'
        : `${modelSelection.provider}/${modelSelection.model}${modelCatalog === undefined ? ' (loading models…)' : ''}`
      : `${found.group.name} / ${found.model.name}`);
  const modifiers = found === undefined ? [] : modelModifiers(found.model, modelSelection);
  modelTrigger.replaceChildren();
  const name = document.createElement('span');
  name.className = 'model-trigger-name';
  name.textContent = modelName;
  modelTrigger.append(name);
  if (modifiers.length > 0) {
    const effort = document.createElement('span');
    effort.className = 'model-trigger-effort';
    effort.textContent = `· ${modifiers.join(' · ')}`;
    modelTrigger.append(effort);
  }
  const label = [modelName, ...modifiers].join(' · ');
  modelTrigger.title = running || compacting
    ? 'Model and options can be changed after the current activity finishes.'
    : label;
  modelTrigger.setAttribute('aria-label', `Select model, current ${label}`);
  modelTrigger.disabled = state.forkDraft !== undefined || running || compacting || modelSelecting
    || modelCatalog === undefined;
  modelTrigger.dataset.configure = modelCatalog?.routableProviders.length === 0 ? 'true' : 'false';
}

function renderPermissionSelect() {
  permissionControl.hidden = permissionSelection === undefined;
  permissionSelect.replaceChildren();
  if (permissionSelection === undefined) return;
  for (const item of permissionSelection.options) {
    const option = document.createElement('option');
    option.value = item.value;
    option.textContent = displayPermissionName(item);
    option.title = item.description ?? item.name;
    option.disabled = item.value === 'custom';
    permissionSelect.append(option);
  }
  permissionSelect.value = permissionSelection.currentValue;
  const current = permissionSelection.options.find(item => item.value === permissionSelection.currentValue);
  permissionSelect.title = current?.description
    ?? `Session permission: ${current?.name ?? permissionSelection.currentValue}`;
  permissionSelect.disabled = !backendReady() || state.forkDraft !== undefined || running || compacting || permissionSelecting;
}

function displayPermissionName(item) {
  if (item.name !== item.value) return item.name;
  if (item.value === 'read-only') return 'Read Only';
  if (item.value === 'workspace-write') return 'Workspace Write';
  if (item.value === 'danger-full-access') return 'Full access';
  return item.name.split('-').map(titleCase).join(' ');
}

function openModelPicker() {
  closeStatControls();
  closeContextPanel();
  closeProviderUsagePanel();
  closeSessionInfoPanel();
  modelSearch.value = '';
  modelPicker.hidden = false;
  modelTrigger.setAttribute('aria-expanded', 'true');
  renderModelPicker();
  modelSearch.focus();
  if (backendReady()) vscode.postMessage({ type: 'refreshModelCatalog' });
}

function closeModelPicker(restoreFocus = false) {
  if (modelPicker.hidden) return;
  closeModelOptions();
  modelPicker.hidden = true;
  modelTrigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus) modelTrigger.focus();
}

function renderModelPicker() {
  closeModelOptions();
  modelList.replaceChildren();
  if (modelCatalog === undefined) return;
  const query = modelSearch.value.trim().toLocaleLowerCase();
  let visible = 0;
  for (const group of modelCatalog.groups) {
    const variants = new Set(group.models.flatMap(model => (model.optionSelections ?? []).map(route => route.model)));
    const models = group.models.filter((model) => {
      const enabled = modelRouteEnabled(group.id, model.id);
      return (model.options !== undefined || !variants.has(model.id)) && enabled && (!query || [
        group.id, group.name, model.id, model.name, model.description,
      ].filter(Boolean).join('\n').toLocaleLowerCase().includes(query));
    });
    if (models.length === 0) continue;
    const section = document.createElement('section');
    section.className = 'model-group';
    const heading = document.createElement('div');
    heading.className = 'model-group-title';
    heading.textContent = group.name;
    section.append(heading);
    for (const model of models) section.append(modelRow(group, model));
    modelList.append(section);
    visible += models.length;
  }
  for (const failure of modelCatalog.failures) {
    const warning = document.createElement('div');
    warning.className = 'model-warning';
    warning.textContent = `${failure.name}: ${failure.message}`;
    modelList.append(warning);
  }
  if (visible === 0 && modelCatalog.failures.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'model-empty';
    empty.textContent = query ? 'No models match this search.' : 'No models available.';
    modelList.append(empty);
  }
}

function modelPreference(model) {
  const preference = model.preference;
  if (!isRecord(preference)) return undefined;
  const routeId = optionRoute(model, preference.model)?.model ?? model.id;
  if (preference.model !== routeId || (preference.reasoningEffort !== undefined
    && !model.reasoning?.efforts.some(effort => effort.id === preference.reasoningEffort))) return undefined;
  return preference;
}

function modelRow(group, model) {
  const row = document.createElement('div');
  row.className = 'model-row';
  const selected = isCurrentModel(group, model);
  row.dataset.selected = String(Boolean(selected));
  const selection = selected ? modelSelection : modelPreference(model);
  const route = optionRoute(model, selection?.model);
  const modelId = route?.model ?? model.id;
  const mark = document.createElement('span');
  mark.className = selected ? 'model-current' : 'model-current-placeholder';
  mark.setAttribute('aria-hidden', 'true');
  const choose = document.createElement('button');
  choose.type = 'button';
  choose.className = 'model-choice';
  choose.disabled = !backendReady() || modelSelecting || !modelRouteEnabled(group.id, modelId);
  choose.setAttribute('aria-pressed', String(selected));
  choose.title = `${group.id}/${model.id}`;
  const name = document.createElement('span');
  name.className = 'model-name';
  name.textContent = model.name;
  choose.append(name);
  if (typeof model.description === 'string') {
    const description = document.createElement('span');
    description.className = 'model-description';
    description.textContent = model.description;
    choose.append(description);
  }
  const modifiers = modelModifiers(model, selection);
  if (modifiers.length > 0) {
    const summary = document.createElement('span');
    summary.className = 'model-modifiers';
    summary.textContent = modifiers.join(' · ');
    choose.append(summary);
  }
  choose.addEventListener('click', () => {
    if (selected) closeModelPicker(true);
    else submitModelSelection(group.id, modelId, selection?.reasoningEffort);
  });
  row.append(mark, choose);
  if (model.options?.length || isRecord(model.reasoning)) {
    const tune = document.createElement('button');
    tune.type = 'button';
    tune.className = 'model-option-trigger';
    tune.title = `Options for ${model.name}`;
    tune.disabled = !backendReady() || modelSelecting || running || compacting;
    tune.setAttribute('aria-label', tune.title);
    tune.setAttribute('aria-haspopup', 'dialog');
    tune.setAttribute('aria-expanded', 'false');
    tune.setAttribute('aria-controls', 'model-options-popup');
    // Static icon; provider labels are assigned via textContent.
    tune.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12M6 2v4m4 0v4m-4 0v4"/></svg>';
    tune.addEventListener('click', () => {
      if (modelOptionsAnchor === tune) closeModelOptions(true);
      else openModelOptions(group, model, route, selection?.reasoningEffort, tune);
    });
    row.append(tune);
  }
  return row;
}

function modelRouteEnabled(providerId, modelId) {
  return providerSettingsSnapshot?.providers.find(provider => provider.id === providerId)
    ?.models.find(candidate => candidate.id === modelId)?.enabled !== false;
}

function isCurrentModel(group, model) {
  return modelSelection?.provider === group.id && (modelSelection.model === model.id
    || model.optionSelections?.some(route => route.model === modelSelection.model));
}

function openModelOptions(group, model, route, effort, anchor) {
  closeModelOptions();
  if (anchor.disabled) return;
  let draftRoute = route;
  let draftEffort = effort;
  const options = model.options ?? [];
  const targetFor = (option, value) => {
    const candidates = (model.optionSelections ?? []).filter(candidate =>
      candidate.values[option.id] === value && modelRouteEnabled(group.id, candidate.model));
    const distance = candidate => options.filter(other => other !== option &&
      candidate.values[other.id] !== draftRoute?.values[other.id]).length;
    return candidates.reduce((best, candidate) =>
      best === undefined || distance(candidate) < distance(best) ? candidate : best, undefined);
  };
  const effortValid = () => draftEffort === undefined || model.reasoning?.efforts.some(item => item.id === draftEffort);
  const canApply = () => backendReady() && !modelSelecting && !running && !compacting && effortValid()
    && (options.length === 0 || draftRoute !== undefined) && modelRouteEnabled(group.id, draftRoute?.model ?? model.id);
  const header = document.createElement('div');
  header.className = 'model-options-header';
  const title = document.createElement('strong');
  title.textContent = model.name;
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'model-options-apply';
  apply.title = isCurrentModel(group, model) ? 'Apply model options' : 'Select model';
  apply.setAttribute('aria-label', apply.title);
  apply.textContent = '✓';
  apply.addEventListener('click', () => {
    if (canApply()) submitModelSelection(group.id, draftRoute?.model ?? model.id, draftEffort);
  });
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'model-options-reset';
  reset.textContent = 'Reset to defaults';
  reset.addEventListener('click', () => {
    draftRoute = optionRoute(model);
    draftEffort = undefined;
    sync();
  });
  header.append(title, reset, apply);
  const body = document.createElement('div');
  body.className = 'model-options-fields';
  const updates = [];
  const sync = () => {
    for (const update of updates) update();
    apply.disabled = !canApply();
  };
  const field = (name, values, current, available, change) => {
    const row = document.createElement('div');
    row.className = 'model-options-field';
    const label = document.createElement('span');
    label.textContent = name;
    const buttons = document.createElement('div');
    buttons.className = 'model-options-segments';
    buttons.dataset.columns = String(Math.min(3, values.length));
    buttons.setAttribute('role', 'group');
    buttons.setAttribute('aria-label', name);
    for (const value of values) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = value.name;
      if (value.description) button.title = value.description;
      button.addEventListener('click', () => { if (available(value.id)) { change(value.id); sync(); } });
      updates.push(() => {
        button.disabled = !available(value.id);
        button.setAttribute('aria-pressed', String(value.id === current()));
      });
      buttons.append(button);
    }
    row.append(label, buttons);
    body.append(row);
  };
  for (const option of options) {
    field(option.name, option.values, () => draftRoute?.values[option.id], value => targetFor(option, value) !== undefined,
      value => { draftRoute = targetFor(option, value); });
  }
  if (isRecord(model.reasoning)) {
    const efforts = [{ id: undefined, name: effortLabel(model, undefined) }, ...model.reasoning.efforts];
    if (!effortValid()) efforts.unshift({ id: draftEffort, name: draftEffort, unavailable: true });
    field('Reasoning', efforts, () => draftEffort, value => !efforts.find(item => item.id === value)?.unavailable,
      value => { draftEffort = value; });
  }
  modelOptionsPopup.append(header, body);
  modelOptionsPopup.setAttribute('aria-label', `Options for ${model.name}`);
  modelOptionsAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  modelOptionsPopup.hidden = false;
  sync();
  positionModelOptions();
  body.querySelector('button:not(:disabled)')?.focus();
}

function positionModelOptions() {
  if (modelOptionsPopup.hidden || !modelOptionsAnchor) return;
  const picker = modelPicker.getBoundingClientRect();
  const list = modelList.getBoundingClientRect();
  const anchor = modelOptionsAnchor.getBoundingClientRect();
  if (anchor.bottom < list.top || anchor.top > list.bottom) { closeModelOptions(); return; }
  const margin = 6;
  const viewportHeight = window.innerHeight;
  modelOptionsPopup.style.maxHeight = `${Math.max(0, viewportHeight - margin * 2)}px`;
  const height = modelOptionsPopup.offsetHeight;
  const below = anchor.bottom + 4;
  const above = anchor.top - height - 4;
  const top = below + height <= viewportHeight - margin ? below : above;
  modelOptionsPopup.style.top = `${Math.max(margin, Math.min(top, viewportHeight - height - margin)) - picker.top}px`;
}

function closeModelOptions(restoreFocus = false) {
  if (modelOptionsPopup.hidden) return;
  const anchor = modelOptionsAnchor;
  modelOptionsPopup.hidden = true;
  modelOptionsPopup.replaceChildren();
  modelOptionsAnchor = undefined;
  anchor?.setAttribute('aria-expanded', 'false');
  if (restoreFocus && anchor?.isConnected) anchor.focus();
}

function submitModelSelection(provider, model, reasoningEffort) {
  if (!backendReady() || modelSelecting || running || compacting) return;
  modelSelecting = true;
  renderModelTrigger();
  closeModelPicker();
  vscode.postMessage({
    type: 'selectModel',
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  });
}

function renderSessionInformation() {
  const available = sessionInformation !== undefined;
  sessionInfo.hidden = !available;
  if (!available) {
    closeSessionInfoPanel();
    return;
  }
  sessionInfoId.textContent = sessionInformation.sessionId;
  sessionInfoId.title = sessionInformation.sessionId;
  sessionInfoCompanionVersion.textContent = sessionInformation.companionVersion;
  sessionInfoBackendVersion.textContent = sessionInformation.backendVersion;
  renderSessionCost();
  if (!sessionInfoPanel.hidden) positionSessionInfoPanel();
}

function renderSessionCost() {
  const available = isCostSummary(sessionCost) && sessionCost.totals.length > 0;
  sessionCostRow.hidden = !available;
  if (!available) {
    sessionCostSummary.textContent = '';
    sessionCostBreakdown.replaceChildren();
    if (!sessionInfoPanel.hidden) positionSessionInfoPanel();
    return;
  }
  sessionCostSummary.textContent = compactCostSummary(sessionCost, 3);
  sessionCostBreakdown.replaceChildren();
  appendCostBreakdown(sessionCostBreakdown, sessionCost);
  if (!sessionInfoPanel.hidden) positionSessionInfoPanel();
}

function showSessionInfoStatus(text, error = false) {
  if (sessionInfoStatusTimer !== undefined) clearTimeout(sessionInfoStatusTimer);
  sessionInfoStatus.hidden = false;
  sessionInfoStatus.dataset.error = error ? 'true' : 'false';
  sessionInfoStatus.textContent = text;
  sessionInfoCopy.textContent = error ? 'Retry' : 'Copied';
  sessionInfoStatusTimer = setTimeout(() => {
    sessionInfoStatus.hidden = true;
    sessionInfoStatus.textContent = '';
    sessionInfoCopy.textContent = 'Copy';
    sessionInfoStatusTimer = undefined;
  }, 1800);
}

function setSessionInfoOpen(open) {
  if (open && sessionInfo.hidden) return;
  if (open) {
    closeStatControls();
    closeModelPicker();
    closeContextPanel();
    closeProviderUsagePanel();
  }
  sessionInfoPanel.hidden = !open;
  sessionInfoTrigger.setAttribute('aria-expanded', String(open));
  if (open) positionSessionInfoPanel();
}

function positionSessionInfoPanel() {
  if (sessionInfoPanel.hidden) return;
  positionComposerPanel(sessionInfoTrigger, sessionInfoPanel);
}

function closeSessionInfoPanel(restoreFocus = false) {
  sessionInfoPinned = false;
  setSessionInfoOpen(false);
  if (restoreFocus && !sessionInfo.hidden) sessionInfoTrigger.focus();
}

function currentProviderAccount() {
  if (typeof modelSelection?.provider !== 'string') return undefined;
  return providerAccounts.find((snapshot) => snapshot.provider === modelSelection.provider);
}

function selectedAllowance(snapshot) {
  const groups = snapshot?.value?.allowances ?? [];
  return groups.find((group) => group.id === snapshot.value.activeAllowance)
    ?? groups.find((group) => group.primary !== undefined || group.secondary !== undefined)
    ?? groups[0];
}

function firstAllowanceWindow(group) {
  return group?.primary ?? group?.secondary;
}

function allowanceResetSeconds(window, observedAt, now = Date.now()) {
  if (Number.isSafeInteger(window?.resetsAt)) return Math.max(0, window.resetsAt - Math.floor(now / 1000));
  if (Number.isSafeInteger(window?.resetsInSeconds)) {
    if (window.resetsInSeconds < 0) return -1;
    const elapsed = Number.isSafeInteger(observedAt) ? Math.max(0, Math.floor((now - observedAt) / 1000)) : 0;
    return Math.max(0, window.resetsInSeconds - elapsed);
  }
  return undefined;
}

function allowanceTimeMarkerPercent(window, observedAt, now = Date.now()) {
  const remaining = allowanceResetSeconds(window, observedAt, now);
  if (!Number.isSafeInteger(window?.windowSeconds) || window.windowSeconds <= 0
    || remaining === undefined || remaining < 0) {
    return undefined;
  }
  return Math.max(0, Math.min(100, (window.windowSeconds - remaining) / window.windowSeconds * 100));
}

function formatAllowanceDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const value = Math.max(0, Math.floor(seconds));
  if (value < 60) return `${String(value)}s`;
  const minutes = Math.floor(value / 60);
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.round(value / 3600);
  if (hours < 24) return `${String(Math.max(1, hours))}h`;
  const days = Math.floor(hours / 24);
  const remainder = hours % 24;
  return remainder === 0 ? `${String(days)}d` : `${String(days)}d ${String(remainder)}h`;
}

function formatAllowanceWindow(seconds) {
  if (!Number.isSafeInteger(seconds)) return '';
  if (seconds % 86400 === 0) return `${String(seconds / 86400)}d`;
  if (seconds % 3600 === 0) return `${String(seconds / 3600)}h`;
  if (seconds % 60 === 0) return `${String(seconds / 60)}m`;
  return `${String(seconds)}s`;
}

function formatAllowancePercent(value) {
  if (!Number.isFinite(value)) return 'unknown';
  return `${Number.isInteger(value) ? String(value) : value.toFixed(1)}%`;
}

function formatCreditBalance(balance) {
  const parts = /^(-?)(\d+)(?:\.(\d+))?$/.exec(balance);
  if (parts === null) return balance;
  const [, sign, whole, fraction = ''] = parts;
  const grouped = new Intl.NumberFormat('en-US').format(BigInt(whole));
  const decimals = fraction.replace(/0+$/, '');
  return `${sign}${grouped}${decimals === '' ? '' : `.${decimals}`}`;
}

function providerUsageSummary(snapshot) {
  const group = selectedAllowance(snapshot);
  const window = firstAllowanceWindow(group);
  if (group?.reached === true) {
    const reset = formatAllowanceDuration(allowanceResetSeconds(window, snapshot?.observedAt));
    return { label: `Limit reached${reset === '' ? '' : ` · ${reset}`}`, tone: 'danger' };
  }
  if (window === undefined) {
    return { label: snapshot?.refreshing ? 'Usage…' : 'Usage', tone: snapshot?.status === 'stale' ? 'warning' : 'normal' };
  }
  const reset = formatAllowanceDuration(allowanceResetSeconds(window, snapshot?.observedAt));
  const money = allowanceMoney(window);
  const used = money === undefined
    ? `${formatAllowancePercent(window.usedPercent)} used`
    : `${formatMoney({ currency: money.currency, nanos: money.remainingNanos })} remaining`;
  const label = `${used}${reset === '' ? '' : ` · ${reset}`}`;
  const tone = window.usedPercent >= 95 ? 'danger'
    : window.usedPercent >= 80 || snapshot.status === 'stale' ? 'warning' : 'normal';
  return { label, tone };
}

function renderProviderUsage() {
  const snapshot = currentProviderAccount();
  providerUsage.hidden = snapshot === undefined;
  if (snapshot === undefined) {
    closeProviderUsagePanel();
    return;
  }
  const summary = providerUsageSummary(snapshot);
  providerUsageTrigger.textContent = providerUsageRefreshing.has(snapshot.provider) ? 'Usage…' : summary.label;
  providerUsageTrigger.classList.toggle('warning', summary.tone === 'warning');
  providerUsageTrigger.classList.toggle('danger', summary.tone === 'danger');
  providerUsageTrigger.setAttribute('aria-label', summary.tone === 'normal' ? summary.label : `Warning: ${summary.label}`);
  providerUsageTrigger.title = summary.label;
  if (!providerUsagePanel.hidden) {
    renderProviderUsagePanel(snapshot);
    positionProviderUsagePanel();
  }
}

function renderProviderUsagePanel(snapshot) {
  const restoreRefreshFocus = document.activeElement === providerUsagePanel.querySelector('.provider-usage-refresh');
  providerUsageRendering = true;
  providerUsagePanel.replaceChildren();
  const head = document.createElement('div');
  head.className = 'provider-usage-head';
  const title = document.createElement('strong');
  const plan = snapshot.value?.plan;
  title.textContent = plan === undefined ? 'Provider usage' : `Plan: ${plan.name ?? plan.id}`;
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.className = 'provider-usage-refresh';
  refresh.textContent = providerUsageRefreshing.has(snapshot.provider) || snapshot.refreshing ? 'Refreshing…' : 'Refresh';
  refresh.disabled = providerUsageRefreshing.has(snapshot.provider) || snapshot.refreshing;
  refresh.addEventListener('click', (event) => {
    event.stopPropagation();
    providerUsageErrors.delete(snapshot.provider);
    providerUsageRefreshing.add(snapshot.provider);
    renderProviderUsage();
    vscode.postMessage({ type: 'refreshProviderUsage', provider: snapshot.provider });
  });
  head.append(title, refresh);
  providerUsagePanel.append(head);

  if (snapshot.value?.accountStatus === 'authentication-required') {
    appendProviderUsageMeta('Authentication required', 'provider-usage-error');
  }
  const credits = snapshot.value?.credits;
  if (credits?.unlimited === true) appendProviderUsageMeta('Credits: unlimited');
  else if (typeof credits?.balance === 'string') appendProviderUsageMeta(`Credit balance: ${formatCreditBalance(credits.balance)}`);
  if (credits?.overageLimitReached === true) appendProviderUsageMeta('Overage limit reached', 'provider-usage-error');

  const groups = snapshot.value?.allowances ?? [];
  for (const group of groups) {
    const section = document.createElement('section');
    section.className = 'provider-usage-group';
    const groupHead = document.createElement('div');
    groupHead.className = 'provider-usage-group-head';
    const groupName = document.createElement('strong');
    groupName.textContent = group.name ?? group.id;
    const groupState = document.createElement('span');
    groupState.textContent = group.reached === true
      ? 'Limit reached'
      : group.id === snapshot.value?.activeAllowance ? 'Active' : '';
    groupHead.append(groupName, groupState);
    section.append(groupHead);
    if (group.primary !== undefined) {
      section.append(providerUsageWindow(
        group.secondary === undefined ? '' : 'Primary',
        group.primary,
        snapshot.observedAt,
      ));
    }
    if (group.secondary !== undefined) {
      section.append(providerUsageWindow('Secondary', group.secondary, snapshot.observedAt));
    }
    providerUsagePanel.append(section);
  }
  if (groups.length === 0) appendProviderUsageMeta('No allowance data available yet.');
  if (snapshot.observedAt !== undefined && groups.length > 0) {
    const age = formatAllowanceDuration((Date.now() - snapshot.observedAt) / 1000);
    appendProviderUsageMeta(`Updated ${age} ago${snapshot.status === 'stale' ? ' · stale' : ''}`);
  }
  const error = providerUsageErrors.get(snapshot.provider) ?? snapshot.error;
  if (typeof error === 'string' && error !== '') appendProviderUsageMeta(error, 'provider-usage-error');
  if (restoreRefreshFocus) refresh.focus();
  providerUsageRendering = false;
}

function providerUsageWindow(label, window, observedAt) {
  const block = document.createElement('div');
  block.className = 'provider-usage-window';
  const head = document.createElement('div');
  head.className = 'provider-usage-window-head';
  const duration = formatAllowanceWindow(window.windowSeconds);
  const name = document.createElement('span');
  const money = allowanceMoney(window);
  if (label === '') {
    name.textContent = money === undefined
      ? `${formatAllowancePercent(window.usedPercent)} used`
      : `${formatMoney({ currency: money.currency, nanos: money.remainingNanos })} remaining`;
    head.append(name);
  } else {
    name.textContent = `${label}${duration === '' ? '' : ` (${duration})`}`;
    const value = document.createElement('span');
    value.textContent = formatAllowancePercent(window.usedPercent);
    head.append(name, value);
  }
  const monetary = money === undefined ? undefined : document.createElement('div');
  if (monetary !== undefined) {
    monetary.className = 'provider-usage-reset';
    monetary.textContent = `${formatMoney({ currency: money.currency, nanos: money.usedNanos })}`
      + ` of ${formatMoney({ currency: money.currency, nanos: money.limitNanos })} used`
      + ` · ${formatAllowancePercent(window.usedPercent)}`;
  }
  const progress = document.createElement('div');
  progress.className = 'provider-usage-progress';
  progress.setAttribute('role', 'progressbar');
  progress.setAttribute('aria-valuemin', '0');
  progress.setAttribute('aria-valuemax', '100');
  const width = Math.max(0, Math.min(100, window.usedPercent));
  progress.setAttribute('aria-valuenow', String(width));
  progress.setAttribute('aria-valuetext', `${formatAllowancePercent(window.usedPercent)} used`);
  const fill = document.createElement('span');
  fill.className = 'provider-usage-fill';
  fill.style.width = `${String(width)}%`;
  progress.append(fill);
  const elapsed = allowanceTimeMarkerPercent(window, observedAt);
  if (elapsed !== undefined) {
    const marker = document.createElement('span');
    marker.className = 'provider-usage-time-marker';
    marker.style.left = `${String(Math.max(1.5, Math.min(98.5, elapsed)))}%`;
    marker.title = `${String(Math.round(elapsed))}% of the allowance window elapsed`;
    progress.append(marker);
  }
  const reset = document.createElement('div');
  reset.className = 'provider-usage-reset';
  const resetSeconds = allowanceResetSeconds(window, observedAt);
  const remaining = formatAllowanceDuration(resetSeconds);
  reset.textContent = resetSeconds !== undefined && resetSeconds < 0
    ? 'Does not reset'
    : remaining === '' ? 'Reset unknown' : `Resets in ${remaining}`;
  block.append(head);
  if (monetary !== undefined) block.append(monetary);
  block.append(progress, reset);
  return block;
}

function allowanceMoney(window) {
  if (window?.monetary === undefined) return undefined;
  return {
    ...window.monetary,
    usedNanos: window.monetary.limitNanos - window.monetary.remainingNanos,
  };
}

function appendProviderUsageMeta(text, className = 'provider-usage-meta') {
  const row = document.createElement('div');
  row.className = className;
  row.textContent = text;
  providerUsagePanel.append(row);
}

function setProviderUsageOpen(open) {
  if (open && providerUsage.hidden) return;
  if (open) {
    closeStatControls();
    closeModelPicker();
    closeContextPanel();
    closeSessionInfoPanel();
    const snapshot = currentProviderAccount();
    if (snapshot !== undefined) renderProviderUsagePanel(snapshot);
  }
  providerUsagePanel.hidden = !open;
  providerUsageTrigger.setAttribute('aria-expanded', String(open));
  if (open) positionProviderUsagePanel();
}

function positionProviderUsagePanel() {
  if (providerUsagePanel.hidden) return;
  positionComposerPanel(providerUsageTrigger, providerUsagePanel);
}

function closeProviderUsagePanel(restoreFocus = false) {
  providerUsagePinned = false;
  setProviderUsageOpen(false);
  if (restoreFocus && !providerUsage.hidden) providerUsageTrigger.focus();
}

function renderContextMeter() {
  const usedTokens = contextPressure?.projectedTokens ?? contextPressure?.pressureTokens;
  const contextWindow = contextPressure?.contextWindow;
  const available = Number.isSafeInteger(usedTokens) && Number.isSafeInteger(contextWindow) && contextWindow > 0;
  contextMeter.hidden = state.forkDraft !== undefined || !available;
  if (state.forkDraft !== undefined || !available) {
    closeContextPanel();
    return;
  }
  const percent = Math.min(100, Math.round(usedTokens / contextWindow * 100));
  const circumference = 2 * Math.PI * 5.5;
  contextFill.setAttribute('stroke-dasharray', `${String(circumference * percent / 100)} ${String(circumference)}`);
  const label = `${String(percent)}% of context used`;
  contextTrigger.setAttribute('aria-label', label);
  contextTrigger.title = `${label} · ~${compactTokens(usedTokens)} / ${compactTokens(contextWindow)}`;
  contextReading.textContent = label;
  contextFigures.textContent = `~${compactTokens(usedTokens)} / ${compactTokens(contextWindow)}`;
  compactButton.hidden = state.forkDraft !== undefined || !compactAvailable;
  compactButton.disabled = !backendReady() || running || compacting || compactionSubmitGate.locked;
  compactButton.textContent = compacting || compactionSubmitGate.locked ? 'Compacting…' : 'Compact';
}

function setContextOpen(open) {
  if (open && contextMeter.hidden) return;
  if (open) {
    closeStatControls();
    closeModelPicker();
    closeProviderUsagePanel();
    closeSessionInfoPanel();
  }
  contextPanel.hidden = !open;
  contextTrigger.setAttribute('aria-expanded', String(open));
  if (open) positionContextPanel();
}

function positionContextPanel() {
  if (contextPanel.hidden) return;
  positionComposerPanel(contextTrigger, contextPanel);
}

function positionComposerPanel(trigger, panel) {
  const margin = 12;
  const gap = 8;
  const triggerRect = trigger.getBoundingClientRect();
  const width = panel.offsetWidth;
  const height = panel.offsetHeight;
  const centered = triggerRect.left + triggerRect.width / 2 - width / 2;
  const left = Math.min(Math.max(centered, margin), Math.max(margin, window.innerWidth - width - margin));
  const above = triggerRect.top - gap - height;
  const top = above >= margin
    ? above
    : Math.min(triggerRect.bottom + gap, Math.max(margin, window.innerHeight - height - margin));
  panel.style.left = `${String(left)}px`;
  panel.style.top = `${String(top)}px`;
}

function closeContextPanel(restoreFocus = false) {
  contextPinned = false;
  setContextOpen(false);
  if (restoreFocus && !contextMeter.hidden) contextTrigger.focus();
}

function setRunning(value) {
  running = value;
  if (value) closeModelPicker();
  syncPendingAgentRows();
  updateInputAvailability();
  renderQueue();
  renderActivityStatus();
  renderModelTrigger();
  renderPermissionSelect();
  renderContextMeter();
}

function setCompacting(value) {
  compacting = value;
  if (value) closeModelPicker();
  updateInputAvailability();
  renderActivityStatus();
  renderModelTrigger();
  renderPermissionSelect();
  renderContextMeter();
}

function setControlHeld(value) {
  if (controlHeld === value) return;
  controlHeld = value;
  renderSendAction();
}

function renderSendAction() {
  const action = goalDraft(prompt.value)
    ? { mode: 'send', label: 'Run', title: 'Run /goal directly in DSH' }
    : sendActionForGesture(running, controlHeld, prompt.value, compacting);
  send.dataset.mode = action.mode;
  sendLabel.textContent = action.label;
  send.title = action.title;
  send.setAttribute('aria-label', action.title);
}

function updateSendAvailability() {
  send.disabled = !backendReady() || sending || stopping || prompt.readOnly || compactionSubmitGate.locked || imageReading
    || state.forkDraft === undefined && ((!goalDraft(prompt.value) && !selectedModelEnabled())
      || pendingImages.length > 0 && !selectedModelAcceptsImages());
}

function updateInputAvailability() {
  backgroundActivity.refreshGoalControls();
  prompt.disabled = compactionSubmitGate.locked;
  prompt.readOnly = sending || [...pendingQueueActions.values()].includes('takeBack');
  updateSendAvailability();
  stop.hidden = state.forkDraft !== undefined || !running && !compacting && !hasWaitingQueue();
  stop.disabled = !backendReady() || stopping;
  compactButton.disabled = !backendReady() || running || compacting || compactionSubmitGate.locked;
  composer.dataset.running = running || compacting ? 'true' : 'false';
  updateApprovalAvailability();
  renderSendAction();
  renderImageTray();
  renderImageError();
}

function validGoal(goal) {
  return isRecord(goal) && typeof goal.id === 'string' && goal.id.length <= 256 && goal.id.trim() !== ''
    && Number.isSafeInteger(goal.revision) && goal.revision > 0
    && typeof goal.objective === 'string' && goal.objective.length <= 65536 && goal.objective.trim() !== ''
    && ['active', 'paused', 'blocked', 'complete'].includes(goal.phase)
    && ['armed', 'disarmed', 'unknown'].includes(goal.activation)
    && Number.isSafeInteger(goal.roundsStarted) && goal.roundsStarted >= 0
    && Number.isSafeInteger(goal.maxGoalRounds) && goal.maxGoalRounds > 0
    && (goal.blockedReason === undefined || isRecord(goal.blockedReason)
      && typeof goal.blockedReason.code === 'string' && typeof goal.blockedReason.message === 'string');
}

function goalPresentation(goal) {
  const state = goal.phase === 'active' ? goal.activation : goal.phase;
  const [label, glyph] = {
    armed: ['Goal active', 'M8 5a3 3 0 1 0 0 6a3 3 0 1 0 0-6M8 8h.1'],
    paused: ['Goal paused', 'M6.5 5.5v5M9.5 5.5v5'],
    blocked: ['Goal blocked', 'M8 5v3.5M8 11v.1'],
    disarmed: ['Goal needs Resume', 'M6 5l5 3-5 3z'],
    unknown: ['Goal activation unknown', 'M6.3 6a1.8 1.8 0 1 1 3 1.4L8 8.6V9M8 11v.1'],
  }[state];
  const rounds = `${goal.roundsStarted}/${goal.maxGoalRounds}`;
  return { state, glyph, rounds, title: `${label} · Rounds ${rounds}` };
}

// Keep one editor per goal identity. A newer snapshot must not rebase an open draft.
function createGoalSection(panel) {
  const root = document.createElement('section');
  root.className = 'goal-activity';
  const heading = document.createElement('strong');
  const objective = document.createElement('details');
  const summary = document.createElement('summary');
  objective.append(summary);
  const reason = document.createElement('div');
  const editor = document.createElement('textarea');
  editor.setAttribute('aria-label', 'Goal objective');
  editor.rows = 3;
  editor.maxLength = 65536;
  const controls = document.createElement('div');
  controls.className = 'goal-actions';
  const result = document.createElement('div');
  result.setAttribute('role', 'status');
  root.append(heading, objective, reason, editor, controls, result);
  panel.prepend(root);
  let goal;
  let editRevision;
  let pending;

  function button(label, click) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.addEventListener('click', () => {
      if (!element.hidden && !element.disabled && !panel.hidden && panel.contains(root)) click();
    });
    controls.append(element);
    return element;
  }
  const edit = button('Edit', () => {
    editRevision = goal.revision;
    editor.value = goal.objective;
    result.textContent = '';
    refresh();
    editor.focus();
  });
  const pause = button('Pause', () => submit('pause'));
  const resume = button('Resume', () => submit('resume'));
  const clear = button('Clear', () => submit('clear'));
  const save = button('Save', () => submit('edit'));
  const cancel = button('Cancel', () => {
    editRevision = undefined;
    result.textContent = '';
    refresh();
    edit.focus();
  });
  editor.addEventListener('input', refresh);

  function refresh() {
    const editing = editRevision !== undefined;
    const unknown = goal.phase === 'active' && goal.activation === 'unknown';
    const armed = goal.phase === 'active' && goal.activation === 'armed';
    objective.hidden = editing;
    editor.hidden = save.hidden = cancel.hidden = !editing;
    editor.readOnly = cancel.disabled = !!pending;
    edit.hidden = clear.hidden = editing || unknown;
    pause.hidden = edit.hidden || !armed;
    resume.hidden = edit.hidden || armed;
    edit.disabled = pause.disabled = resume.disabled = clear.disabled = !!pending || !backendReady();
    save.disabled = edit.disabled || unknown || !editor.value.trim() || editor.value.length > editor.maxLength;
  }

  function submit(action) {
    if (pending || panel.hidden || !panel.contains(root) || !backendReady()) return;
    const requestId = crypto.randomUUID();
    pending = { requestId, action };
    result.textContent = '';
    refresh();
    vscode.postMessage({ type: 'goalAction', requestId, id: goal.id, action,
      revision: editRevision ?? goal.revision, ...(action === 'edit' ? { objective: editor.value } : {}) });
  }

  function acknowledge(message) {
    if (!pending || message.requestId !== pending.requestId || !['success', 'error', 'cancelled'].includes(message.kind)
      || (message.text !== undefined && typeof message.text !== 'string')) return;
    if (message.kind === 'success' && pending.action === 'edit') editRevision = undefined;
    pending = undefined;
    result.dataset.kind = message.kind;
    result.textContent = message.text ?? (message.kind === 'error' ? 'Goal action failed.' : '');
    refresh();
  }

  function update(next) {
    goal = next;
    const presentation = goalPresentation(goal);
    heading.dataset.goalState = presentation.state;
    heading.textContent = presentation.title;
    if (summary.textContent !== goal.objective) summary.textContent = goal.objective;
    reason.textContent = goal.phase === 'blocked' ? goal.blockedReason?.message || goal.blockedReason?.code || '' : '';
    refresh();
  }
  return { root, refresh, update, acknowledge };
}

// Activity and output belong to the live host snapshot, never to saved webview state.
function createBackgroundActivity() {
  const toggle = document.getElementById('background-toggle');
  const panel = document.getElementById('background-panel');
  const rows = new Map();
  const tail = document.createElement('pre');
  tail.tabIndex = 0;
  tail.id = 'background-output';
  let watching = null;
  let timer;
  let revealTimer;
  let goal;
  let goalSection;

  function updateGoal(next) {
    if (next !== null && !validGoal(next)) return;
    if (goal && next?.id === goal.id && next.revision < goal.revision) return;
    const focused = toggle === document.activeElement || panel.contains(document.activeElement);
    if (next?.phase === 'complete') next = null;
    if (goal?.id !== next?.id) {
      goalSection?.root.remove();
      goalSection = next ? createGoalSection(panel) : undefined;
    }
    goal = next;
    goalSection?.update(goal);
    renderToggle(focused);
  }

  function icon(agent) {
    return activityIcon(agent
      ? 'M8 1v3M3 4h10v9H3zM1 7v3m14-3v3M6 7v1m4-1v1m-4 3h4'
      : 'M1 2.5h14v11H1zM4 6l2 2-2 2m4 0h4');
  }

  function activityIcon(shape) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', shape);
    svg.append(path);
    return svg;
  }

  function watch(id) {
    if (id === watching) return;
    const previous = rows.get(watching);
    if (previous) {
      previous.follow.setAttribute('aria-expanded', 'false');
      previous.follow.removeAttribute('aria-controls');
      tail.remove();
      tail.textContent = '';
    }
    watching = id;
    if (id !== null) {
      const row = rows.get(id);
      row.follow.setAttribute('aria-expanded', 'true');
      row.follow.setAttribute('aria-controls', tail.id);
      row.root.append(tail);
    }
    vscode.postMessage({ type: 'watchBackgroundOutput', id });
  }

  function createRow(item) {
    const root = document.createElement('div');
    root.className = 'background-row';
    const label = document.createElement('span');
    const state = document.createElement('span');
    state.className = 'background-state';
    const detail = document.createElement('span');
    detail.className = 'background-detail';
    const follow = document.createElement('button');
    follow.type = 'button';
    follow.className = 'background-follow';
    follow.textContent = 'Output';
    follow.setAttribute('aria-expanded', 'false');
    follow.addEventListener('click', () => {
      if (!panel.hidden && panel.contains(follow)) {
        watch(watching === item.id ? null : item.id);
      }
    });
    root.append(icon(item.kind === 'agent'), label, state, detail);
    panel.append(root);
    return { root, label, state, detail, follow, item };
  }

  function refreshElapsed() {
    const now = Date.now();
    for (const { state, item } of rows.values()) {
      let text = item.status === 'running' ? 'Running' : 'Stopping';
      if (item.startedAt !== undefined) {
        const seconds = Math.max(0, Math.floor((now - item.startedAt) / 1000));
        text += ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      }
      if (state.textContent !== text) state.textContent = text;
    }
  }

  function expand(open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    clearInterval(timer);
    if (open) {
      refreshElapsed();
      timer = setInterval(refreshElapsed, 1000);
    } else watch(null);
  }
  toggle.addEventListener('click', () => { if (!toggle.hidden) expand(panel.hidden); });

  function update(items) {
    if (!Array.isArray(items)) return;
    const next = new Map();
    for (const item of items) {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id || next.has(item.id)
        || !['agent', 'command', 'job'].includes(item.kind) || typeof item.label !== 'string'
        || !['running', 'stopping'].includes(item.status)
        || (item.startedAt !== undefined && (!Number.isSafeInteger(item.startedAt) || item.startedAt < 0))
        || (item.detail !== undefined && typeof item.detail !== 'string')
        || (item.canFollow !== undefined && typeof item.canFollow !== 'boolean')) return;
      next.set(item.id, item);
    }
    clearTimeout(revealTimer);
    // Brief terminal tasks should never flash in the dock. A new snapshot supersedes
    // this deadline, including when a task finishes before it becomes visible.
    const now = Date.now();
    let delay = Infinity;
    for (const [id, item] of next) {
      if (item.kind === 'agent' || item.startedAt === undefined) continue;
      const wait = item.startedAt + 2000 - now;
      if (wait > 0) {
        next.delete(id);
        delay = Math.min(delay, wait);
      }
    }
    if (delay < Infinity) revealTimer = setTimeout(() => update(items), Math.min(delay, 2147483647));

    const focused = document.activeElement === toggle || panel.contains(document.activeElement);
    for (const [id, row] of rows) {
      const item = next.get(id);
      if (watching === id && (!item?.canFollow || item.kind !== row.item.kind)) watch(null);
      if (item?.kind !== row.item.kind) {
        row.root.remove();
        rows.delete(id);
      }
    }
    for (const item of next.values()) {
      const row = rows.get(item.id) ?? createRow(item);
      rows.set(item.id, row);
      row.item = item;
      row.label.textContent = item.label;
      row.detail.hidden = !item.detail;
      row.detail.textContent = item.detail ?? '';
      if (item.kind !== 'agent' && item.canFollow) {
        row.follow.setAttribute('aria-label', `Output: ${item.label}`);
        if (!row.follow.parentNode) row.root.append(row.follow);
      } else row.follow.remove();
    }
    if (!panel.hidden) refreshElapsed();
    renderToggle(focused);
  }

  function renderToggle(focused) {
    let agents = 0;
    for (const { item } of rows.values()) if (item.kind === 'agent') agents++;
    const tasks = rows.size - agents;
    backgroundStatus = goal?.phase === 'active' && goal.activation === 'armed' ? 'Continuing goal…'
      : agents && tasks ? 'Background activity…'
      : agents ? (agents === 1 ? 'Subagent running…' : 'Subagents running…')
        : tasks ? (tasks === 1 ? 'Background job running…' : 'Background jobs running…') : '';
    renderActivityStatus();
    toggle.hidden = !rows.size && !goal;
    if (toggle.hidden) expand(false);
    const presentation = goal && goalPresentation(goal);
    const counts = presentation ? [presentation.title] : [];
    if (agents) counts.push(`${agents} subagent${agents === 1 ? '' : 's'}`);
    if (tasks) counts.push(`${tasks} terminal task${tasks === 1 ? '' : 's'}`);
    const title = `Background activity: ${counts.join(', ')}`;
    if (toggle.title !== title) {
      toggle.title = title;
      toggle.setAttribute('aria-label', title);
      toggle.replaceChildren();
      if (presentation) {
        const indicator = document.createElement('span');
        indicator.className = 'goal-indicator';
        indicator.dataset.goalState = presentation.state;
        indicator.title = presentation.title;
        const target = 'M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M8 1v2m0 10v2M1 8h2m10 0h2';
        indicator.append(activityIcon(target + presentation.glyph), presentation.rounds);
        toggle.append(indicator);
      }
      if (agents) toggle.append(icon(true), String(agents));
      if (tasks) toggle.append(icon(false), String(tasks));
    }
    if (focused && !panel.contains(document.activeElement)) {
      (toggle.hidden ? prompt : toggle).focus({ preventScroll: true });
    }
  }

  function output(id, text) {
    if (watching === null || id !== watching || typeof text !== 'string' || text === tail.textContent) return;
    const atEnd = tail.scrollHeight - tail.clientHeight - tail.scrollTop < 8;
    tail.textContent = text;
    if (atEnd) tail.scrollTop = tail.scrollHeight;
  }

  // Keep the transcript's current scroll mode when the in-flow dock changes height.
  const resize = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { followOutput(); positionScrollButton(); }) : undefined;
  resize?.observe(panel);
  resize?.observe(toggle.parentElement);
  window.addEventListener('beforeunload', () => {
    resize?.disconnect();
    clearTimeout(revealTimer);
    expand(false);
  });
  return {
    update, output, updateGoal,
    refreshGoalControls: () => goalSection?.refresh(),
    goalResult: message => goalSection?.acknowledge(message),
    reset() { updateGoal(null); update([]); },
  };
}

function renderActivityStatus() {
  const text = backendConnection !== undefined && !backendReady()
    ? 'Reconnecting to DSH…'
    : backendReady() && unconfirmedSubmissions.size > 0
      ? connectionRecovered
        ? 'Connection restored; last message was not confirmed. Review history before sending again.'
        : 'Last message was not confirmed. Review history before sending again.'
      : activityStatusText({ running, compacting, hostStatus });
  const showBackground = text === 'Connected' && backgroundStatus !== '';
  status.dataset.running = running || compacting || showBackground ? 'true' : 'false';
  status.textContent = showBackground ? backgroundStatus : text;
}

function saveState() {
  vscode.setState(state);
}

function isNearOutputBottom() {
  return output.scrollHeight - output.scrollTop - output.clientHeight < 32;
}

function setOutputFollow() {
  scrollMode = 'follow';
  scrollTrace.record('mode-follow');
  lastUserDownAt = -Infinity;
  userScrollIntent = false;
  userScrollAwayIntent = false;
  if (userScrollTimer !== undefined) clearTimeout(userScrollTimer);
  userScrollTimer = undefined;
  updateScrollButton();
  followOutput();
}

function scrollToLatestOutput() {
  setOutputFollow();
}

function setOutputSticky() {
  scrollMode = 'sticky';
  scrollTrace.record('mode-sticky');
  lastUserDownAt = -Infinity;
  userScrollIntent = false;
  userScrollAwayIntent = false;
  if (userScrollTimer !== undefined) clearTimeout(userScrollTimer);
  userScrollTimer = undefined;
  cancelScheduledOutputScroll();
  updateScrollButton();
}

function updateScrollButton() {
  scrollBottom.hidden = scrollMode !== 'sticky';
  if (!scrollBottom.hidden) positionScrollButton();
}

function positionScrollButton() {
  if (scrollBottom.hidden) return;
  const outputRect = output.getBoundingClientRect();
  scrollBottom.style.top = `${String(Math.max(outputRect.top + 12, outputRect.bottom - 44))}px`;
}

function cancelScheduledOutputScroll() {
  scrollGeneration += 1;
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
  scrollFrame = undefined;
}

function markUserScrollIntent(event) {
  const away = event?.type === 'wheel' && event.deltaY < 0
    || event?.type === 'keydown' && ['ArrowUp', 'PageUp', 'Home'].includes(event.key);
  const towardBottom = event?.type === 'wheel' && event.deltaY > 0
    || event?.type === 'keydown' && ['ArrowDown', 'PageDown', 'End', ' '].includes(event.key);
  if (event?.type === 'wheel' && away) scrollTrace.arm();
  if (away && output.scrollHeight > output.clientHeight) setOutputSticky();
  if (away) lastUserDownAt = -Infinity;
  else if (towardBottom) lastUserDownAt = Date.now();
  userScrollIntent = true;
  userScrollAwayIntent = away;
  cancelScheduledOutputScroll();
  if (userScrollTimer !== undefined) clearTimeout(userScrollTimer);
  userScrollTimer = window.setTimeout(() => {
    userScrollTimer = undefined;
    userScrollIntent = false;
    userScrollAwayIntent = false;
    if (scrollMode === 'sticky' && isNearOutputBottom() && Date.now() - lastUserDownAt < 1_500) {
      setOutputFollow();
      return;
    }
    if (scrollMode === 'follow') followOutput();
  }, 150);
}

function finishPointerInteraction() {
  const wasPointerScrolling = pointerScrolling;
  pointerScrolling = false;
  if (!wasPointerScrolling) return;
  sharedTranscript.flush();
  const selection = window.getSelection();
  const transcriptSelection = selection !== null && !selection.isCollapsed
    && (output.contains(selection.anchorNode) || output.contains(selection.focusNode));
  if (transcriptSelection) {
    setOutputSticky();
    return;
  }
  if (scrollMode === 'follow') followOutput();
}

function followOutput() {
  if (prependState !== undefined) return;
  refreshScrollBounds();
  if (scrollMode !== 'follow' || userScrollIntent || pointerScrolling) {
    if (scrollMode !== 'follow') cancelScheduledOutputScroll();
    return;
  }
  scrollGeneration += 1;
  if (scrollFrame !== undefined) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined;
    if (scrollMode !== 'follow' || userScrollIntent || pointerScrolling) return;
    scrollTrace.record('follow-write-before', output.scrollHeight);
    output.scrollTop = output.scrollHeight;
    scrollTrace.record('follow-write-after');
    state.scrollTop = output.scrollTop;
    saveState();
    scheduleStickyPrompt();
    const renderedGeneration = scrollGeneration;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = undefined;
      if (scrollMode !== 'follow' || userScrollIntent || pointerScrolling) return;
      scrollTrace.record('follow-write-before', output.scrollHeight);
      output.scrollTop = output.scrollHeight;
      scrollTrace.record('follow-write-after');
      state.scrollTop = output.scrollTop;
      saveState();
      scheduleStickyPrompt();
      if (renderedGeneration !== scrollGeneration) followOutput();
    });
  });
}

function requestOlderHistory(initial = false) {
  if (initial && output.querySelector('.message.user') !== null) return;
  if (!historyHasMore || historyLoading || prependState !== undefined || output.scrollTop > 480) return;
  historyLoading = true;
  vscode.postMessage({ type: 'loadOlder' });
}

function scheduleStickyPrompt() {
  if (stickyPromptFrame !== undefined) return;
  stickyPromptFrame = requestAnimationFrame(() => {
    stickyPromptFrame = undefined;
    updateStickyPrompt();
  });
}

function updateStickyPrompt() {
  const prompts = [...output.querySelectorAll('.message.user')];
  const viewport = output.getBoundingClientRect();
  const promptRects = prompts.map((message) => ({ message, rect: message.getBoundingClientRect() }));
  const visible = promptRects.some(({ rect }) => rect.bottom > viewport.top && rect.top < viewport.bottom);
  if (visible) {
    setStickyPrompt();
    return;
  }
  const target = promptRects.findLast(({ rect }) => rect.bottom <= viewport.top);
  setStickyPrompt(target?.message);
}

function setStickyPrompt(target) {
  stickyPromptTarget = target;
  stickyPrompt.hidden = target === undefined;
  if (target === undefined) return;
  const text = target.querySelector('.body')?.textContent ?? '';
  const imageCount = target.querySelectorAll('.message-images img').length;
  stickyPromptText.textContent = text || (imageCount === 1 ? 'Image' : imageCount > 1 ? `${imageCount} images` : '');
  const sourceTime = target.querySelector('.message-time');
  stickyPromptTime.hidden = sourceTime === null;
  if (sourceTime !== null) {
    stickyPromptTime.textContent = sourceTime.textContent;
    stickyPromptTime.dateTime = sourceTime.dateTime;
    stickyPromptTime.title = sourceTime.title;
  }
}

function autoGrowPrompt() {
  prompt.style.height = 'auto';
  const height = Math.min(prompt.scrollHeight, 200);
  prompt.style.height = `${String(height)}px`;
  prompt.style.overflowY = prompt.scrollHeight > 200 ? 'auto' : 'hidden';
}

function titleCase(value) {
  return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);
}

function isCostSummary(value) {
  if (!isRecord(value) || Object.keys(value).some((key) => (
    !['totals', 'breakdown', 'details', 'coverage'].includes(key)
  )) || (value.coverage !== undefined && (!isRecord(value.coverage)
    || Object.keys(value.coverage).some((key) => !['accountedTurns', 'partiallyAccountedTurns', 'unaccountedTurns'].includes(key))
    || !isCount(value.coverage.accountedTurns) || Object.is(value.coverage.accountedTurns, -0)
    || (value.coverage.partiallyAccountedTurns !== undefined
      && (!isCount(value.coverage.partiallyAccountedTurns) || Object.is(value.coverage.partiallyAccountedTurns, -0)))
    || !isCount(value.coverage.unaccountedTurns) || Object.is(value.coverage.unaccountedTurns, -0)))
    || !Array.isArray(value.totals) || !value.totals.every(isMonetaryAmount)
    || !Array.isArray(value.breakdown)) return false;
  const totals = new Map();
  for (const total of value.totals) {
    if (totals.has(total.currency)) return false;
    totals.set(total.currency, total.nanos);
  }
  const buckets = new Set();
  const sums = new Map();
  for (const bucket of value.breakdown) {
    if (!isRecord(bucket) || Object.keys(bucket).length !== 4
      || !['reported', 'estimated', 'virtual'].includes(bucket.kind)
      || typeof bucket.currency !== 'string' || !/^[A-Z]{3,12}$/u.test(bucket.currency)
      || !isCount(bucket.nanos) || Object.is(bucket.nanos, -0)
      || !Number.isSafeInteger(bucket.calls) || bucket.calls <= 0
      || (bucket.routes !== undefined
        && (!Array.isArray(bucket.routes) || !bucket.routes.every((item) => typeof item === 'string')))
      || (bucket.sources !== undefined
        && (!Array.isArray(bucket.sources) || !bucket.sources.every((item) => typeof item === 'string')))
      || (bucket.tariffVersions !== undefined
        && (!Array.isArray(bucket.tariffVersions)
          || !bucket.tariffVersions.every((item) => typeof item === 'string')))
      || (bucket.components !== undefined && (!isRecord(bucket.components)
        || !['inputNanos', 'outputNanos', 'cacheReadNanos', 'cacheWriteNanos']
          .every((key) => bucket.components[key] === undefined || isCount(bucket.components[key]))))) return false;
    const key = `${bucket.currency}\0${bucket.kind}`;
    if (buckets.has(key)) return false;
    buckets.add(key);
    const sum = (sums.get(bucket.currency) ?? 0) + bucket.nanos;
    if (!Number.isSafeInteger(sum)) return false;
    sums.set(bucket.currency, sum);
  }
  if (totals.size !== sums.size) return false;
  for (const [currency, nanos] of sums) if (totals.get(currency) !== nanos) return false;
  return value.details === undefined || (Array.isArray(value.details) && value.details.every(isCostDetail));
}

function isCostDetail(detail) {
  return isRecord(detail) && Object.keys(detail).every((key) => (
    ['scope', 'kind', 'currency', 'nanos', 'calls', 'routes', 'sources', 'tariffVersions', 'components'].includes(key)
  )) && ['call', 'turn'].includes(detail.scope)
    && ['reported', 'estimated', 'virtual'].includes(detail.kind)
    && typeof detail.currency === 'string' && /^[A-Z]{3,12}$/u.test(detail.currency)
    && isCount(detail.nanos) && !Object.is(detail.nanos, -0) && Number.isSafeInteger(detail.calls) && detail.calls > 0
    && (detail.routes === undefined
      || (Array.isArray(detail.routes) && detail.routes.every((item) => typeof item === 'string')))
    && (detail.sources === undefined
      || (Array.isArray(detail.sources) && detail.sources.every((item) => typeof item === 'string')))
    && (detail.tariffVersions === undefined
      || (Array.isArray(detail.tariffVersions)
        && detail.tariffVersions.every((item) => typeof item === 'string')))
    && (detail.components === undefined || (isRecord(detail.components)
      && Object.keys(detail.components).length > 0
      && Object.keys(detail.components).every((key) => (
        ['inputNanos', 'outputNanos', 'cacheReadNanos', 'cacheWriteNanos'].includes(key)
      )) && ['inputNanos', 'outputNanos', 'cacheReadNanos', 'cacheWriteNanos']
        .every((key) => detail.components[key] === undefined
          || (isCount(detail.components[key]) && !Object.is(detail.components[key], -0)))));
}

function isMonetaryAmount(value) {
  return isRecord(value) && Object.keys(value).length === 2
    && typeof value.currency === 'string' && /^[A-Z]{3,12}$/u.test(value.currency)
    && isCount(value.nanos) && !Object.is(value.nanos, -0);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isSessionInformation(value) {
  return isRecord(value) && typeof value.sessionId === 'string' && value.sessionId.length > 0
    && typeof value.companionVersion === 'string' && value.companionVersion.length > 0
    && typeof value.backendVersion === 'string' && value.backendVersion.length > 0;
}

function providerSettingsSnapshotError(value) {
  if (!isRecord(value) || typeof value.writable !== 'boolean'
    || !Number.isSafeInteger(value.modelPolicyRevision) || value.modelPolicyRevision < 0
    || !Array.isArray(value.families) || value.families.length > 1_000
    || !Array.isArray(value.providers) || value.providers.length > 1_000) return 'invalid snapshot header';
  const familyIds = new Set();
  for (const family of value.families) {
    if (!isRecord(family) || typeof family.id !== 'string' || family.id.length === 0 || familyIds.has(family.id)
      || typeof family.name !== 'string' || family.name.length === 0
      || (family.maxInstances !== null && (!Number.isSafeInteger(family.maxInstances) || family.maxInstances <= 0))
      || !Number.isSafeInteger(family.instanceCount) || family.instanceCount < 0
      || (family.maxInstances !== null && family.instanceCount > family.maxInstances)) return 'invalid provider family';
    familyIds.add(family.id);
  }
  const ids = new Set();
  for (const provider of value.providers) {
    if (!isRecord(provider) || typeof provider.id !== 'string' || provider.id.length === 0 || ids.has(provider.id)
      || (provider.familyId !== undefined && (typeof provider.familyId !== 'string' || provider.familyId.length === 0))
      || (provider.familyId !== undefined && !familyIds.has(provider.familyId))
      || (provider.instanceId !== undefined && (typeof provider.instanceId !== 'string' || provider.instanceId.length === 0))
      || typeof provider.name !== 'string' || !['native', 'catalog', 'dynamic', 'wrapper'].includes(provider.kind)
      || typeof provider.active !== 'boolean' || typeof provider.enabled !== 'boolean'
      || (provider.baseURL !== undefined && typeof provider.baseURL !== 'string')
      || !Number.isSafeInteger(provider.revision) || provider.revision < 0
      || !isRecord(provider.credential)
      || Object.keys(provider.credential).some(key => !['ref', 'configured', 'writable', 'source'].includes(key))
      || typeof provider.credential.ref !== 'string'
      || typeof provider.credential.configured !== 'boolean' || typeof provider.credential.writable !== 'boolean'
      || (provider.credential.source !== undefined && typeof provider.credential.source !== 'string')
      || !Array.isArray(provider.models) || provider.models.length > 1_000
      || !provider.models.every(model => isRecord(model)
        && typeof model.id === 'string' && model.id.length > 0
        && typeof model.name === 'string' && typeof model.enabled === 'boolean'
        && (model.description === undefined || typeof model.description === 'string'))) return 'invalid provider entry';
    ids.add(provider.id);
  }
  return undefined;
}

function isModelSelection(value) {
  return isRecord(value) && typeof value.provider === 'string' && value.provider.length > 0
    && typeof value.model === 'string' && value.model.length > 0
    && (value.reasoningEffort === undefined
      || (typeof value.reasoningEffort === 'string' && value.reasoningEffort.length > 0));
}

function isPermissionSelection(value) {
  return isRecord(value) && typeof value.currentValue === 'string' && value.currentValue.length > 0
    && Array.isArray(value.options) && value.options.some((item) => item?.value === value.currentValue)
    && value.options.every((item) => isRecord(item) && typeof item.value === 'string' && item.value.length > 0
      && typeof item.name === 'string' && item.name.length > 0
      && (item.description === undefined || typeof item.description === 'string'));
}

function isContextPressure(value) {
  return isRecord(value)
    && isOptionalCount(value.pressureTokens)
    && isOptionalCount(value.projectedTokens)
    && (value.contextWindow === undefined
      || (Number.isSafeInteger(value.contextWindow) && value.contextWindow > 0));
}

function isProviderAccountSnapshot(value) {
  if (!isRecord(value) || typeof value.provider !== 'string'
    || !['ready', 'stale', 'unavailable'].includes(value.status)
    || typeof value.refreshing !== 'boolean' || !isOptionalCount(value.observedAt)
    || (value.error !== undefined && typeof value.error !== 'string')) return false;
  if (value.value === undefined) return true;
  if (!isRecord(value.value) || !['ready', 'authentication-required'].includes(value.value.accountStatus)
    || (value.value.activeAllowance !== undefined && typeof value.value.activeAllowance !== 'string')
    || !Array.isArray(value.value.allowances) || !value.value.allowances.every(isAllowanceGroup)) return false;
  const plan = value.value.plan;
  if (plan !== undefined && (!isRecord(plan) || typeof plan.id !== 'string'
    || (plan.name !== undefined && typeof plan.name !== 'string'))) return false;
  const credits = value.value.credits;
  return credits === undefined || (isRecord(credits)
    && (credits.hasCredits === undefined || typeof credits.hasCredits === 'boolean')
    && (credits.unlimited === undefined || typeof credits.unlimited === 'boolean')
    && (credits.balance === undefined || typeof credits.balance === 'string')
    && (credits.overageLimitReached === undefined || typeof credits.overageLimitReached === 'boolean'));
}

function isAllowanceGroup(value) {
  return isRecord(value) && typeof value.id === 'string'
    && (value.name === undefined || typeof value.name === 'string')
    && (value.reached === undefined || typeof value.reached === 'boolean')
    && (value.primary === undefined || isAllowanceWindow(value.primary))
    && (value.secondary === undefined || isAllowanceWindow(value.secondary));
}

function isAllowanceWindow(value) {
  return isRecord(value) && typeof value.usedPercent === 'number' && Number.isFinite(value.usedPercent)
    && value.usedPercent >= 0 && isOptionalCount(value.windowSeconds)
    && (value.monetary === undefined || isAllowanceMoney(value.monetary))
    && isOptionalInteger(value.resetsAt) && isOptionalInteger(value.resetsInSeconds);
}

function isAllowanceMoney(value) {
  return isRecord(value) && typeof value.currency === 'string' && /^[A-Z]{3,12}$/u.test(value.currency)
    && isOptionalCount(value.limitNanos) && value.limitNanos !== undefined
    && isOptionalCount(value.remainingNanos) && value.remainingNanos !== undefined
    && value.remainingNanos <= value.limitNanos;
}

function isOptionalInteger(value) {
  return value === undefined || Number.isSafeInteger(value);
}

function isOptionalCount(value) {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

function isCompactionEvent(value) {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) return false;
  if (value.type === 'start') return Number.isFinite(value.time)
    && (value.live === undefined || value.live === true);
  if (value.type === 'summary') return isOptionalCount(value.itemCount) && value.itemCount !== undefined
    && isOptionalCount(value.tokenCount) && value.tokenCount !== undefined;
  if (value.type === 'interrupted') return true;
  return value.type === 'end' && Number.isFinite(value.time)
    && (value.error === undefined || typeof value.error === 'string');
}

function isModelCatalog(value) {
  return isRecord(value) && isModelSelection(value.default)
    && Array.isArray(value.routableProviders) && value.routableProviders.every((item) => typeof item === 'string')
    && Array.isArray(value.failures) && value.failures.every((failure) => (
      isRecord(failure) && typeof failure.id === 'string' && typeof failure.name === 'string'
      && typeof failure.message === 'string'
    ))
    && Array.isArray(value.groups) && value.groups.every((group) => (
      isRecord(group) && typeof group.id === 'string' && typeof group.name === 'string'
      && Array.isArray(group.models) && group.models.every((model) => (
        isRecord(model) && typeof model.id === 'string' && typeof model.name === 'string'
        && (model.description === undefined || typeof model.description === 'string')
        && isModelOptionMetadata(model)
        && (model.reasoning === undefined || (
          isRecord(model.reasoning) && Array.isArray(model.reasoning.efforts)
          && (model.reasoning.defaultEffort === undefined || typeof model.reasoning.defaultEffort === 'string')
          && model.reasoning.efforts.every((effort) => (
            isRecord(effort) && typeof effort.id === 'string' && typeof effort.name === 'string'
            && (effort.description === undefined || typeof effort.description === 'string')
          ))
        ))
      ))
    ));
}

function isModelOptionMetadata(model) {
  const { options, optionSelections } = model;
  if (options === undefined && optionSelections === undefined) return true;
  return Array.isArray(options) && options.length > 0 && options.every(option =>
    isRecord(option) && typeof option.id === 'string' && typeof option.name === 'string'
    && typeof option.defaultValue === 'string' && Array.isArray(option.values)
    && option.values.every(value => isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string')
    && option.values.some(value => value.id === option.defaultValue))
    && Array.isArray(optionSelections) && optionSelections.every(route =>
      isRecord(route) && typeof route.model === 'string' && isRecord(route.values)
      && options.every(option => Object.hasOwn(route.values, option.id)
        && option.values.some(value => value.id === route.values[option.id])))
    && optionSelections.some(route => options.every(option => route.values[option.id] === option.defaultValue));
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

window.addEventListener('beforeunload', () => {
  clearMarkdownImageRequests();
  clearFullAccessRequests();
  transcriptThemeObserver.disconnect();
  sharedTranscript.dispose();
  for (const image of pendingImages) URL.revokeObjectURL(image.url);
  for (const url of imageUrls.values()) URL.revokeObjectURL(url);
});

updateInputAvailability();
renderModelTrigger();
renderPermissionSelect();
renderProviderUsage();
renderSessionInformation();
renderContextMeter();
updateScrollButton();
saveState();
vscode.postMessage({ type: 'ready' });
