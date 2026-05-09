/*
 * ChatGPT Finish Notifier - content script
 *
 * 目标：运行在每个 ChatGPT 标签页里，判断当前标签页的 AI 任务是否已经真正完成。
 *
 * 核心职责：
 * 1. 监听 ChatGPT 页面 DOM：MutationObserver + 定时扫描双保险。
 * 2. 识别最新用户消息、最新 assistant 输出、会话 turn 数和文本指纹。
 * 3. 维护 pending run 状态机，避免把历史会话误判成新任务。
 * 4. 识别运行态：停止按钮、progressbar、spinner、thinking/searching/analyzing/running 等。
 * 5. 识别完成证据：复制、朗读、赞/踩、重新生成、重试、分享、更多操作等。
 * 6. 多标签页场景下，将本标签页 pending run 写入 sessionStorage，切回后台页后可恢复。
 * 7. 任务完成时通知 background.js，并在页面内播放提示音、显示常驻横幅、闪烁标题。
 *
 * 设计原则：
 * - 不依赖单个固定 selector，因为 ChatGPT 网页 DOM 经常变化。
 * - 不把“正文短时间不变”单独等同于完成，避免长链路思考/工具调用误报。
 * - 每条用户消息默认只提醒一次，避免多阶段输出反复弹窗。
 */

(() => {
  const DEFAULTS = {
    enabled: true,
    desktopNotification: true,
    sound: true,
    tabFlash: true,
    quietMs: 3500,
    minAssistantChars: 2,
    passiveDetection: true,
    forceNotifyAfterMs: 0,
    requireFinishEvidence: true,
    activeClearGraceMs: 5000,
    noEvidenceGraceMs: 60000,
    oncePerUserMessage: true,
    pageBanner: true,
    soundOnReturn: true,
    stickyNotification: true,
    visibleFallbackStableMs: 8000,
    backgroundFallbackStableMs: 0,
    pendingRunMaxAgeMs: 24 * 60 * 60 * 1000
  };

  const DEBUG_PREFIX = '[ChatGPT Finish Notifier]';
  const PENDING_KEY = 'cfn.pendingRun.v3';
  const EVENT_LOG_LIMIT = 80;

  let settings = { ...DEFAULTS };
  let observer = null;
  let initializedAt = Date.now();
  let initSettledAt = initializedAt + 3000;

  let armed = false;
  let armReason = '';
  let lastArmAt = 0;
  let baselineOutputFingerprint = '';
  let baselineTurnCount = 0;
  let changedInSession = false;
  let sessionChangeCount = 0;
  let sawGeneratingIndicator = false;
  let generatingFirstSeenAt = 0;

  let pendingRun = null;
  let recentSendIntentAt = 0;
  let pendingUserFingerprint = '';
  let pendingUserObservedAt = 0;
  let lastUserFingerprint = '';
  let lastUserChangeAt = 0;
  let lastOutputFingerprint = '';
  let lastOutputText = '';
  let lastOutputChangeAt = 0;
  let lastOutputSource = 'none';
  let lastOutputIsDefiniteAssistant = false;
  let lastTurnCount = 0;

  let lastNotifiedSessionKey = '';
  let lastNotifiedAt = 0;
  let notificationInFlight = false;
  let finishTimer = null;
  let finishTimerDueAt = 0;

  let originalTitle = document.title;
  let titleFlashTimer = null;
  let bannerEl = null;
  let pendingSoundOnVisible = false;
  let lastVisibilityChangeAt = 0;
  let visibleSinceAt = document.visibilityState === 'visible' ? Date.now() : 0;
  let scanCounter = 0;
  let mutationCounter = 0;
  let lastScanReason = 'init';
  let lastNotifyReason = '';
  let lastError = '';
  let lastActiveRunState = { active: false, reasons: [] };
  let lastActiveRunSeenAt = 0;
  let lastFinishEvidence = { ready: false, reasons: [] };
  let eventLog = [];
  let unattributedOutputChangeCount = 0;
  let firstUnattributedOutputChangeAt = 0;
  let hiddenAt = 0;
  let hiddenOutputFingerprint = '';
  let hiddenHadPendingSignals = false;

  const knownAssistantFingerprints = new Set();
  const notifiedRunIds = new Set();

  const SEND_TEXT_RE = /(send|submit|发送|提交|ask|提问|发送提示|send prompt)/i;
  const STOP_TEXT_RE = /(stop generating|stop streaming|stop responding|stop task|cancel response|cancel task|interrupt|abort|halt|停止生成|停止回答|中止生成|停止任务|取消任务|取消回答|取消生成|打断|中断|终止|停止|中止|取消)/i;
  const COMPOSER_RE = /(prompt|composer|textarea|message|输入|发送|提问|ask|chat)/i;
  const ACTIVE_STATUS_TEXT_RE = /^(thinking|reasoning|working|searching|browsing|reading|analyzing|analysing|running|processing|generating|writing|using|fetching|loading|queued|continuing|researching|waiting|思考中|推理中|搜索中|浏览中|分析中|处理中|运行中|生成中|读取中|排队中|研究中|等待中|正在(?:搜索|思考|推理|分析|处理|生成|运行|读取|浏览|查找|使用|调用|等待|研究)|请稍候|稍等)([.。…\s]|$)/i;
  const FINAL_ACTION_RE = /(good response|bad response|read aloud|regenerate|retry|share|more actions|copy message|copy|复制回复|复制|朗读|重新生成|重试|分享|更多|赞|踩)/i;
  const FINAL_TESTID_RE = /(copy-turn|copy|good-response|bad-response|read-aloud|regenerate|retry|share|message-action|more|feedback|thumb)/i;

  function logEvent(type, detail = {}) {
    const entry = {
      t: Date.now(),
      type,
      detail
    };
    eventLog.push(entry);
    if (eventLog.length > EVENT_LOG_LIMIT) eventLog = eventLog.slice(-EVENT_LOG_LIMIT);
    try { console.debug(DEBUG_PREFIX, type, detail); } catch (_) {}
  }

  function debounce(fn, delay) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), delay);
    };
  }

  function now() {
    return Date.now();
  }

  function safeString(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    try { return String(value); } catch (_) { return ''; }
  }

  function uniqueStrings(values) {
    const seen = new Set();
    const result = [];
    for (const value of values) {
      const normalized = safeString(value).replace(/\s+/g, ' ').trim();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      result.push(normalized);
    }
    return result;
  }

  function elementTextForMatching(el) {
    if (!el || !(el instanceof Element)) return '';
    const fields = [
      el.getAttribute('aria-label'),
      el.getAttribute('title'),
      el.getAttribute('data-testid'),
      el.getAttribute('data-state'),
      el.getAttribute('name'),
      el.getAttribute('type'),
      el.id,
      typeof el.className === 'string' ? el.className : '',
      el.textContent
    ];
    return fields.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  }

  function isStyleHidden(el) {
    if (!el || !(el instanceof Element)) return true;
    if (el.closest('[hidden], [aria-hidden="true"]')) return true;
    let node = el;
    let depth = 0;
    while (node && node instanceof Element && depth < 8) {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return true;
      node = node.parentElement;
      depth += 1;
    }
    return false;
  }

  function hasLayoutBox(el) {
    if (!el || !(el instanceof Element) || isStyleHidden(el)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isAvailableElement(el) {
    if (!el || !(el instanceof Element)) return false;
    if (isStyleHidden(el)) return false;
    if (document.visibilityState !== 'visible') return true;
    return hasLayoutBox(el);
  }

  function uniqueElements(elements) {
    const seen = new Set();
    const result = [];
    for (const el of elements) {
      if (!el || seen.has(el)) continue;
      seen.add(el);
      result.push(el);
    }
    return result;
  }

  function sortByDocumentOrder(elements) {
    return elements.slice().sort((a, b) => {
      if (a === b) return 0;
      const pos = a.compareDocumentPosition(b);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
  }

  function safeQueryAll(selector, root = document) {
    try {
      return Array.from(root.querySelectorAll(selector)).filter((node) => node instanceof Element);
    } catch (_) {
      return [];
    }
  }

  function cleanMessageText(text) {
    return safeString(text)
      .replace(/ChatGPT can make mistakes\. Check important info\.?/gi, ' ')
      .replace(/ChatGPT 可能会出错。请核查重要信息。?/g, ' ')
      .replace(/\bCopy\b|\bCopied\b|\bRegenerate\b|\bShare\b|\bRead aloud\b|\bGood response\b|\bBad response\b|\bRetry\b|\bEdit\b/gi, ' ')
      .replace(/复制|已复制|重新生成|分享|朗读|赞|踩|重试|编辑|更多/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getReadableText(el) {
    if (!el || !(el instanceof Element)) return '';
    const preferred = el.querySelector('.markdown, [data-testid*="message"], [data-testid*="turn"]');
    const raw = preferred && preferred !== el ? preferred.innerText || preferred.textContent : el.innerText || el.textContent;
    return cleanMessageText(raw);
  }

  function fingerprint(text) {
    const payload = `${location.origin}${location.pathname}|${safeString(text)}`;
    let hash = 0;
    for (let i = 0; i < payload.length; i += 1) {
      hash = ((hash << 5) - hash + payload.charCodeAt(i)) | 0;
    }
    return `${payload.length}:${hash}`;
  }

  function getRoleNodes(role) {
    const selectors = [
      `[data-message-author-role="${role}"]`,
      `article [data-message-author-role="${role}"]`,
      `[data-testid^="conversation-turn-"] [data-message-author-role="${role}"]`,
      `[data-testid*="conversation-turn"] [data-message-author-role="${role}"]`
    ];
    const nodes = [];
    for (const selector of selectors) {
      document.querySelectorAll(selector).forEach((node) => {
        if (node instanceof Element && !isStyleHidden(node)) nodes.push(node);
      });
    }
    return sortByDocumentOrder(uniqueElements(nodes));
  }

  function getLatestRoleText(role) {
    const nodes = getRoleNodes(role);
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const text = getReadableText(nodes[i]);
      if (text) return text;
    }
    return '';
  }

  function getConversationTurnNodes() {
    const selectors = [
      'article',
      '[data-testid^="conversation-turn-"]',
      '[data-testid*="conversation-turn"]',
      '[data-message-id]',
      '[data-testid*="assistant-message"]',
      '[data-testid*="user-message"]'
    ];
    const raw = [];
    for (const selector of selectors) {
      document.querySelectorAll(selector).forEach((node) => {
        if (node instanceof Element && !isStyleHidden(node)) raw.push(node);
      });
    }

    const sorted = sortByDocumentOrder(uniqueElements(raw));
    const filtered = [];
    for (const node of sorted) {
      const text = getReadableText(node);
      if (text.length < 1) continue;
      const containsExisting = filtered.some((existing) => existing.contains(node));
      if (containsExisting) continue;
      for (let i = filtered.length - 1; i >= 0; i -= 1) {
        if (node.contains(filtered[i])) filtered.splice(i, 1);
      }
      filtered.push(node);
    }
    return filtered;
  }

  function detectRoleFromTurn(node) {
    if (!node || !(node instanceof Element)) return '';
    const direct = node.getAttribute('data-message-author-role');
    if (direct) return direct;
    const roleNode = node.querySelector('[data-message-author-role]');
    if (roleNode) return roleNode.getAttribute('data-message-author-role') || '';
    const testId = node.getAttribute('data-testid') || '';
    if (/assistant/i.test(testId)) return 'assistant';
    if (/user/i.test(testId)) return 'user';
    return '';
  }

  function getTurnSnapshot() {
    return getConversationTurnNodes().map((node) => ({
      node,
      role: detectRoleFromTurn(node),
      text: getReadableText(node)
    })).filter((item) => item.text);
  }

  function getOutputCandidate() {
    const assistantNodes = getRoleNodes('assistant');
    for (let i = assistantNodes.length - 1; i >= 0; i -= 1) {
      const text = getReadableText(assistantNodes[i]);
      if (text) {
        return {
          text,
          source: 'assistant-role',
          definiteAssistant: true,
          turnCount: getTurnSnapshot().length
        };
      }
    }

    const turns = getTurnSnapshot();
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].role === 'assistant') {
        return {
          text: turns[i].text,
          source: 'assistant-turn',
          definiteAssistant: true,
          turnCount: turns.length
        };
      }
    }

    const lastTurn = turns[turns.length - 1];
    if (lastTurn && (armed || pendingRun || sawGeneratingIndicator || now() - recentSendIntentAt < 120000)) {
      return {
        text: lastTurn.text,
        source: 'last-turn-fallback',
        definiteAssistant: false,
        turnCount: turns.length
      };
    }

    return {
      text: '',
      source: 'none',
      definiteAssistant: false,
      turnCount: turns.length
    };
  }

  function getControlText(el) {
    if (!el || !(el instanceof Element)) return '';
    const fields = [
      elementTextForMatching(el),
      Array.from(el.querySelectorAll('svg, path, use, title')).map(elementTextForMatching).join(' ')
    ];
    return fields.join(' ').replace(/\s+/g, ' ').trim();
  }

  function getControls(root = document, includeHiddenFinalControls = false) {
    const controls = safeQueryAll('button, [role="button"], a[role="button"]', root);
    return controls.filter((control) => {
      if (includeHiddenFinalControls) return !isStyleHidden(control);
      return isAvailableElement(control);
    });
  }

  function looksLikeComposer(el) {
    if (!el || !(el instanceof Element)) return false;
    if (el.matches('textarea, #prompt-textarea, [contenteditable="true"], [role="textbox"], [data-testid*="composer"]')) return true;
    if (el.closest('textarea, #prompt-textarea, [contenteditable="true"], [role="textbox"], [data-testid*="composer"]')) return true;
    const form = el.closest('form');
    if (form && form.querySelector('textarea, #prompt-textarea, [contenteditable="true"], [role="textbox"], [data-testid*="composer"]')) return true;
    const text = elementTextForMatching(el.closest('form') || el.parentElement || el);
    return COMPOSER_RE.test(text);
  }

  function looksLikeSendControl(el) {
    if (!el || !(el instanceof Element)) return false;
    const button = el.closest('button, [role="button"]');
    if (!button) return false;
    const text = getControlText(button);
    const testId = button.getAttribute('data-testid') || '';
    const isSubmitButton = button instanceof HTMLButtonElement && button.type === 'submit';
    return (
      isSubmitButton ||
      SEND_TEXT_RE.test(text) ||
      /send|submit|composer-submit|prompt-send/i.test(testId) ||
      (looksLikeComposer(button) && /arrow-up|up|send/i.test(text))
    );
  }

  function controlLooksStop(control) {
    if (!control || !(control instanceof Element)) return false;
    const text = getControlText(control);
    const testId = control.getAttribute('data-testid') || '';
    const aria = control.getAttribute('aria-label') || '';
    return STOP_TEXT_RE.test(text) || STOP_TEXT_RE.test(testId) || STOP_TEXT_RE.test(aria) || /stop|cancel|interrupt|abort/i.test(testId);
  }

  function hasStopControl() {
    return getControls(document).some(controlLooksStop);
  }

  function hasActiveSpinner() {
    const selectors = [
      '[role="progressbar"]',
      '[data-testid*="spinner" i]',
      '[data-testid*="loading" i]',
      '[data-testid*="progress" i]',
      '[class*="animate-spin"]',
      '[class*="spinner" i]',
      '[class*="loading" i]'
    ];
    for (const selector of selectors) {
      const node = safeQueryAll(selector).find((candidate) => {
        if (!isAvailableElement(candidate)) return false;
        if (candidate.closest('nav, header, aside')) return false;
        const text = cleanMessageText(getControlText(candidate));
        if (text.length > 180) return false;
        return true;
      });
      if (node) return true;
    }
    return false;
  }

  function getNearestTurnContainer(node) {
    if (!node || !(node instanceof Element)) return null;
    return node.closest('article, [data-testid^="conversation-turn-"], [data-testid*="conversation-turn"], [data-message-id]') || node;
  }

  function getLatestAssistantContainer() {
    const assistantNodes = getRoleNodes('assistant');
    const latest = assistantNodes[assistantNodes.length - 1];
    return getNearestTurnContainer(latest);
  }

  function statusNodeLooksActive(node) {
    if (!node || !(node instanceof Element) || !isAvailableElement(node)) return false;
    if (node.closest('[data-chatgpt-finish-notifier-banner]')) return false;
    const attrs = [
      node.getAttribute('aria-label'),
      node.getAttribute('data-testid'),
      node.getAttribute('data-state'),
      node.getAttribute('role'),
      typeof node.className === 'string' ? node.className : ''
    ].filter(Boolean).join(' ');
    const text = cleanMessageText(getControlText(node));
    const shortText = text.length <= 140 ? text : '';
    if (node.getAttribute('aria-busy') === 'true') return true;
    if (/generating|streaming|loading|pending|thinking|reasoning|progress|spinner/i.test(attrs)) return true;
    if (shortText && ACTIVE_STATUS_TEXT_RE.test(shortText)) return true;
    return false;
  }

  function collectActiveStatusReasons() {
    const reasons = [];

    if (hasStopControl()) reasons.push('stop-or-cancel-control');
    if (hasActiveSpinner()) reasons.push('visible-spinner-or-progress');

    const targetedSelectors = [
      '[aria-busy="true"]',
      '[data-state="generating"]',
      '[data-state="streaming"]',
      '[data-state="loading"]',
      '[data-state="pending"]',
      '[data-streaming="true"]',
      '[data-testid*="thinking" i]',
      '[data-testid*="reasoning" i]',
      '[data-testid*="progress" i]',
      '[data-testid*="spinner" i]'
    ];

    for (const selector of targetedSelectors) {
      for (const node of safeQueryAll(selector)) {
        if (statusNodeLooksActive(node)) {
          const label = cleanMessageText(getControlText(node)).slice(0, 50) || (node.getAttribute('data-testid') || selector).slice(0, 50);
          reasons.push(`${selector}:${label}`);
          break;
        }
      }
      if (reasons.length >= 4) break;
    }

    const latestContainer = getLatestAssistantContainer();
    if (latestContainer) {
      const localStatusNodes = safeQueryAll('[aria-busy="true"], [role="status"], [role="progressbar"], [data-state], [data-testid], [class*="animate-spin"]', latestContainer);
      for (const node of localStatusNodes) {
        if (statusNodeLooksActive(node)) {
          const label = cleanMessageText(getControlText(node)).slice(0, 50) || (node.getAttribute('data-testid') || 'status').slice(0, 50);
          reasons.push(`latest-assistant-active:${label}`);
          break;
        }
      }
    }

    // Global aria-live/status nodes are noisy. Accept them only when they are
    // short status labels, not containers that include the full answer text.
    for (const node of safeQueryAll('[aria-live]:not([aria-live="off"]), [role="status"]')) {
      if (!isAvailableElement(node)) continue;
      if (node.closest('[data-message-author-role="assistant"], article, [data-testid*="conversation-turn"]')) continue;
      const text = cleanMessageText(getControlText(node));
      if (text && text.length <= 100 && ACTIVE_STATUS_TEXT_RE.test(text)) {
        reasons.push(`short-live-status:${text.slice(0, 50)}`);
        break;
      }
    }

    return uniqueStrings(reasons).slice(0, 6);
  }

  function getActiveRunState() {
    const reasons = collectActiveStatusReasons();
    const active = reasons.length > 0;
    if (active) {
      lastActiveRunSeenAt = now();
      sawGeneratingIndicator = true;
      if (!generatingFirstSeenAt) generatingFirstSeenAt = now();
      if (pendingRun) {
        pendingRun.sawActive = true;
        pendingRun.lastSeenAt = now();
        savePendingRun();
      }
    }
    lastActiveRunState = { active, reasons };
    return lastActiveRunState;
  }

  function composerTextInputReady() {
    const selectors = ['#prompt-textarea', 'textarea', '[contenteditable="true"]', '[role="textbox"]', '[data-testid*="composer"] textarea', '[data-testid*="composer"] [contenteditable="true"]', '[data-testid*="composer"] [role="textbox"]'];
    for (const selector of selectors) {
      for (const node of safeQueryAll(selector)) {
        if (!isAvailableElement(node)) continue;
        if (node.matches('[disabled], [aria-disabled="true"], [readonly]')) continue;
        return true;
      }
    }
    return false;
  }

  function controlLooksFinal(control) {
    if (!control || !(control instanceof Element)) return false;
    const text = getControlText(control);
    const testId = control.getAttribute('data-testid') || '';
    const aria = control.getAttribute('aria-label') || '';
    return FINAL_ACTION_RE.test(text) || FINAL_ACTION_RE.test(testId) || FINAL_ACTION_RE.test(aria) || FINAL_TESTID_RE.test(testId);
  }

  function latestAssistantLooksLikeTail(candidate) {
    const turns = getTurnSnapshot();
    if (!turns.length) return Boolean(candidate.definiteAssistant);
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (!turns[i].text) continue;
      return turns[i].role === 'assistant' || candidate.definiteAssistant;
    }
    return Boolean(candidate.definiteAssistant);
  }

  function getFinishEvidence(candidate) {
    const reasons = [];
    const latestContainer = getLatestAssistantContainer();

    if (latestContainer) {
      const localControls = getControls(latestContainer, true);
      for (const control of localControls) {
        if (controlLooksFinal(control)) {
          const label = getControlText(control) || control.getAttribute('data-testid') || control.getAttribute('aria-label') || 'control';
          reasons.push(`assistant-final-action:${label.slice(0, 48)}`);
          break;
        }
      }

      for (const control of getControls(document, true)) {
        if (!(latestContainer.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        if (controlLooksFinal(control)) {
          const label = getControlText(control) || control.getAttribute('data-testid') || control.getAttribute('aria-label') || 'control';
          reasons.push(`tail-final-action:${label.slice(0, 48)}`);
          break;
        }
      }
    }

    for (const button of getControls(document, true)) {
      const text = getControlText(button);
      const testId = button.getAttribute('data-testid') || '';
      if (/regenerate|retry|重新生成|重试/i.test(text) || /regenerate|retry/i.test(testId)) {
        reasons.push('global-regenerate-control');
        break;
      }
    }

    const currentTime = now();
    const activeRecently = lastActiveRunSeenAt && currentTime - lastActiveRunSeenAt < (Number(settings.activeClearGraceMs) || DEFAULTS.activeClearGraceMs);
    const stableFor = lastOutputChangeAt ? currentTime - lastOutputChangeAt : 0;
    const visibleFallbackStableMs = Number(settings.visibleFallbackStableMs) || DEFAULTS.visibleFallbackStableMs;
    const backgroundFallbackStableMs = Number(settings.backgroundFallbackStableMs) || 0;
    const noStop = !hasStopControl();
    const composerReady = composerTextInputReady();
    const latestTail = latestAssistantLooksLikeTail(candidate);
    const sessionWasReal = changedInSession && Boolean(pendingRun || sawGeneratingIndicator || lastUserChangeAt || recentSendIntentAt || /^user|enter|form|generating|passive|stored|visible/.test(armReason));
    const visibleDwell = document.visibilityState === 'visible' && visibleSinceAt ? currentTime - visibleSinceAt : 0;

    if (!activeRecently && (sawGeneratingIndicator || (pendingRun && pendingRun.sawActive)) && composerReady && noStop) {
      reasons.push('composer-ready-after-active-run');
    }

    // Visible compensation for Edge/background throttling. This is gated by a
    // real pending run plus changed output, so opening an old history page does
    // not notify.
    if (
      document.visibilityState === 'visible' &&
      visibleDwell >= Math.min(visibleFallbackStableMs, 3000) &&
      sessionWasReal &&
      latestTail &&
      candidate.definiteAssistant &&
      stableFor >= Math.min(visibleFallbackStableMs, Math.max(Number(settings.quietMs) || DEFAULTS.quietMs, 3000)) &&
      noStop &&
      !activeRecently
    ) {
      if (composerReady) reasons.push('visible-stable-assistant-composer-ready');
      else reasons.push('visible-stable-assistant-no-active');
    }

    if (
      document.visibilityState !== 'visible' &&
      backgroundFallbackStableMs > 0 &&
      sessionWasReal &&
      latestTail &&
      candidate.definiteAssistant &&
      stableFor >= backgroundFallbackStableMs &&
      composerReady &&
      noStop &&
      !activeRecently
    ) {
      reasons.push('background-stable-assistant-composer-ready');
    }

    const ready = reasons.length > 0 && Boolean(candidate.text && candidate.text.length >= (Number(settings.minAssistantChars) || DEFAULTS.minAssistantChars));
    lastFinishEvidence = { ready, reasons: uniqueStrings(reasons).slice(0, 6) };
    return lastFinishEvidence;
  }

  function makeRunId() {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function savePendingRun() {
    if (!pendingRun) return;
    try {
      sessionStorage.setItem(PENDING_KEY, JSON.stringify(pendingRun));
    } catch (e) {
      lastError = `savePending: ${e && e.message ? e.message : e}`;
    }
  }

  function clearPendingRun() {
    pendingRun = null;
    try { sessionStorage.removeItem(PENDING_KEY); } catch (_) {}
  }

  function loadPendingRun() {
    try {
      const raw = sessionStorage.getItem(PENDING_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.id || !parsed.startedAt) return null;
      const maxAge = Number(settings.pendingRunMaxAgeMs) || DEFAULTS.pendingRunMaxAgeMs;
      if (now() - parsed.startedAt > maxAge || parsed.notified) {
        sessionStorage.removeItem(PENDING_KEY);
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function scheduleFinishCheck(delay, options = {}) {
    const quietMs = Number(settings.quietMs) || DEFAULTS.quietMs;
    const waitMs = Math.max(0, typeof delay === 'number' ? delay : quietMs);
    const dueAt = now() + waitMs;

    if (!options.force && finishTimer && finishTimerDueAt && finishTimerDueAt <= dueAt + 50) {
      return;
    }

    clearTimeout(finishTimer);
    finishTimerDueAt = dueAt;
    finishTimer = setTimeout(() => {
      finishTimer = null;
      finishTimerDueAt = 0;
      checkFinished();
    }, waitMs);
  }

  function arm(reason, options = {}) {
    const candidate = getOutputCandidate();
    const turns = getTurnSnapshot();
    const currentFp = fingerprint(`assistant|${candidate.text}`);
    const userText = getLatestRoleText('user');
    const userFp = userText ? fingerprint(`user|${userText}`) : lastUserFingerprint || pendingUserFingerprint || '';

    if (!pendingRun || options.forceNewRun) {
      pendingRun = {
        id: makeRunId(),
        url: location.href,
        path: location.pathname,
        userFp,
        baselineOutputFp: options.baselineFingerprint || currentFp,
        baselineTurnCount: options.baselineTurnCount ?? turns.length,
        startedAt: now(),
        lastSeenAt: now(),
        sawActive: Boolean(options.sawGeneratingIndicator || sawGeneratingIndicator),
        sawAssistantChange: Boolean(options.changedInSession),
        notified: false,
        source: reason
      };
    } else {
      pendingRun.lastSeenAt = now();
      pendingRun.userFp = pendingRun.userFp || userFp;
      pendingRun.sawActive = pendingRun.sawActive || Boolean(options.sawGeneratingIndicator || sawGeneratingIndicator);
      pendingRun.sawAssistantChange = pendingRun.sawAssistantChange || Boolean(options.changedInSession);
      pendingRun.source = pendingRun.source || reason;
    }

    armed = true;
    armReason = reason;
    lastArmAt = lastArmAt || now();
    if (options.forceNewRun || reason === 'user-send' || reason === 'enter-send' || reason === 'form-submit' || reason === 'user-message-confirmed') {
      lastArmAt = now();
    }
    baselineOutputFingerprint = pendingRun.baselineOutputFp || options.baselineFingerprint || currentFp;
    baselineTurnCount = pendingRun.baselineTurnCount ?? options.baselineTurnCount ?? turns.length;
    changedInSession = Boolean(options.changedInSession || pendingRun.sawAssistantChange || (candidate.text && fingerprint(`assistant|${candidate.text}`) !== baselineOutputFingerprint));
    sessionChangeCount = changedInSession ? Math.max(sessionChangeCount, 1) : sessionChangeCount;
    sawGeneratingIndicator = Boolean(options.sawGeneratingIndicator || pendingRun.sawActive || sawGeneratingIndicator);
    lastNotifyReason = '';
    lastError = '';

    if (reason === 'user-send' || reason === 'enter-send' || reason === 'form-submit') {
      recentSendIntentAt = now();
    }

    savePendingRun();
    scheduleFinishCheck(600, { force: true });
    logEvent('armed', {
      reason,
      pendingId: pendingRun.id,
      baselineTurnCount,
      candidateSource: candidate.source,
      candidateLength: candidate.text.length,
      changedInSession
    });
  }

  function markOutputChange(candidate, previousFingerprint) {
    const outputFp = fingerprint(`assistant|${candidate.text}`);
    lastOutputFingerprint = outputFp;
    lastOutputText = candidate.text;
    lastOutputChangeAt = now();
    lastOutputSource = candidate.source;
    lastOutputIsDefiniteAssistant = candidate.definiteAssistant;
    lastTurnCount = candidate.turnCount;

    if (armed || pendingRun) {
      if (!pendingRun) arm('output-change-without-pending', { baselineFingerprint: previousFingerprint || baselineOutputFingerprint, changedInSession: true });
      if (outputFp !== baselineOutputFingerprint) {
        changedInSession = true;
        sessionChangeCount += 1;
        if (pendingRun) {
          pendingRun.sawAssistantChange = true;
          pendingRun.lastSeenAt = now();
          savePendingRun();
        }
      }
      scheduleFinishCheck(undefined, { force: true });
      logEvent('output-change', { source: candidate.source, chars: candidate.text.length, changedInSession, sessionChangeCount });
      return;
    }

    if (now() < initSettledAt) return;
    if (!settings.passiveDetection) return;

    const looksNew = candidate.text && !knownAssistantFingerprints.has(outputFp);
    const recentActivity = now() - recentSendIntentAt < 120000 || sawGeneratingIndicator;
    const recentUserChange = pendingUserObservedAt && now() - pendingUserObservedAt < 180000;

    if (candidate.definiteAssistant && looksNew && previousFingerprint) {
      if (!firstUnattributedOutputChangeAt || now() - firstUnattributedOutputChangeAt > 300000) {
        firstUnattributedOutputChangeAt = now();
        unattributedOutputChangeCount = 0;
      }
      unattributedOutputChangeCount += 1;
    }

    const hiddenStreamingLikely = document.visibilityState !== 'visible' && unattributedOutputChangeCount >= 2 && firstUnattributedOutputChangeAt && now() - firstUnattributedOutputChangeAt < 300000;

    if (candidate.definiteAssistant && looksNew && previousFingerprint && (recentActivity || recentUserChange || hiddenStreamingLikely)) {
      arm('passive-assistant-change', {
        baselineFingerprint: previousFingerprint,
        baselineTurnCount: Math.max(0, candidate.turnCount - 1),
        changedInSession: true,
        sawGeneratingIndicator: sawGeneratingIndicator || hiddenStreamingLikely,
        forceNewRun: true
      });
      return;
    }

    if (!candidate.definiteAssistant && recentActivity && candidate.turnCount >= baselineTurnCount + 2 && previousFingerprint) {
      arm('passive-last-turn-change', {
        baselineFingerprint: previousFingerprint,
        baselineTurnCount,
        changedInSession: true,
        sawGeneratingIndicator: sawGeneratingIndicator || hiddenStreamingLikely,
        forceNewRun: true
      });
    }
  }

  function playTone() {
    if (!settings.sound) return;
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      const ctx = new AudioContext();
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.2, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.48);

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.setValueAtTime(1175, ctx.currentTime + 0.18);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.5);

      window.setTimeout(() => ctx.close().catch(() => {}), 750);
    } catch (e) {
      lastError = `sound: ${e && e.message ? e.message : e}`;
      logEvent('sound-error', { error: lastError });
    }
  }

  function flashTitle() {
    if (!settings.tabFlash) return;
    clearInterval(titleFlashTimer);
    originalTitle = document.title.replace(/^\(完成\)\s*/, '');
    let on = false;
    let count = 0;
    titleFlashTimer = setInterval(() => {
      on = !on;
      document.title = on ? `(完成) ${originalTitle}` : originalTitle;
      count += 1;
      if (count >= 10) {
        clearInterval(titleFlashTimer);
        titleFlashTimer = null;
        document.title = originalTitle;
      }
    }, 900);
  }

  function ensurePageBanner(text, reason) {
    if (!settings.pageBanner) return;
    try {
      if (!bannerEl || !document.documentElement.contains(bannerEl)) {
        bannerEl = document.createElement('div');
        bannerEl.setAttribute('data-chatgpt-finish-notifier-banner', 'true');
        bannerEl.style.cssText = [
          'position: fixed',
          'z-index: 2147483647',
          'right: 18px',
          'top: 18px',
          'max-width: min(440px, calc(100vw - 36px))',
          'padding: 14px 14px 12px',
          'border-radius: 14px',
          'border: 1px solid rgba(0,0,0,.14)',
          'background: Canvas',
          'color: CanvasText',
          'box-shadow: 0 12px 34px rgba(0,0,0,.25)',
          'font: 14px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          'white-space: normal'
        ].join(';');
        bannerEl.innerHTML = `
          <div style="display:flex;align-items:flex-start;gap:10px">
            <div style="font-size:22px;line-height:1">✓</div>
            <div style="min-width:0;flex:1">
              <div data-cfn-title style="font-weight:700;margin-bottom:5px">ChatGPT 已完成回复</div>
              <div data-cfn-preview style="font-size:13px;opacity:.82;max-height:5.8em;overflow:hidden"></div>
              <div data-cfn-reason style="font-size:11px;opacity:.58;margin-top:7px"></div>
            </div>
            <button data-cfn-close type="button" style="border:0;background:transparent;color:inherit;font-size:20px;line-height:1;cursor:pointer;padding:0 2px" aria-label="关闭完成提醒">×</button>
          </div>`;
        bannerEl.querySelector('[data-cfn-close]').addEventListener('click', () => {
          if (bannerEl) bannerEl.remove();
          bannerEl = null;
          pendingSoundOnVisible = false;
          chrome.runtime.sendMessage({ type: 'CLEAR_FINISHED_BADGE' }).catch(() => {});
        });
        document.documentElement.appendChild(bannerEl);
      }
      const preview = bannerEl.querySelector('[data-cfn-preview]');
      const reasonEl = bannerEl.querySelector('[data-cfn-reason]');
      if (preview) preview.textContent = cleanMessageText(text).slice(0, 220) || 'ChatGPT 的回复已经完成。';
      if (reasonEl) reasonEl.textContent = reason ? `触发：${reason}` : '';
    } catch (e) {
      lastError = `banner: ${e && e.message ? e.message : e}`;
    }
  }

  async function sendDesktopNotification(text) {
    if (!settings.desktopNotification) return { ok: true, skipped: true };
    return chrome.runtime.sendMessage({
      type: 'CHATGPT_FINISHED',
      title: 'ChatGPT 已完成回复',
      preview: text || 'ChatGPT 的回复已经完成。'
    });
  }

  async function notifyFinished(text, reason) {
    const fp = fingerprint(`assistant|${text}`);
    const runId = pendingRun && pendingRun.id ? pendingRun.id : `${lastArmAt}:${fp}`;
    const sessionKey = `${runId}:${fp}`;
    if (sessionKey === lastNotifiedSessionKey || notificationInFlight) return;
    if (now() - lastNotifiedAt < 1200) return;
    if (settings.oncePerUserMessage !== false && runId && notifiedRunIds.has(runId)) {
      lastNotifyReason = 'suppressed-duplicate-run';
      armed = false;
      return;
    }

    notificationInFlight = true;
    lastNotifiedSessionKey = sessionKey;
    lastNotifiedAt = now();
    lastNotifyReason = reason;

    try {
      ensurePageBanner(text, reason);
      if (document.hidden && settings.soundOnReturn !== false) {
        pendingSoundOnVisible = true;
      } else {
        playTone();
      }
      flashTitle();
      const result = await sendDesktopNotification(text);
      if (result && result.error) lastError = result.error;
      knownAssistantFingerprints.add(fp);
      if (settings.oncePerUserMessage !== false && runId) {
        notifiedRunIds.add(runId);
        while (notifiedRunIds.size > 80) notifiedRunIds.delete(notifiedRunIds.values().next().value);
      }
      if (pendingRun) {
        pendingRun.notified = true;
        savePendingRun();
      }
      logEvent('notified', {
        reason,
        armReason,
        length: text.length,
        source: lastOutputSource,
        sessionChangeCount,
        runId
      });
    } catch (e) {
      lastError = e && e.message ? e.message : String(e);
      console.warn(DEBUG_PREFIX, 'notification failed:', e);
    } finally {
      notificationInFlight = false;
      armed = false;
      changedInSession = false;
      sessionChangeCount = 0;
      sawGeneratingIndicator = false;
      generatingFirstSeenAt = 0;
      clearPendingRun();
    }
  }

  function fallbackCandidateEligible(candidate) {
    if (candidate.definiteAssistant) return true;
    if (candidate.turnCount >= baselineTurnCount + 2) return true;
    if (sawGeneratingIndicator && sessionChangeCount >= 2) return true;
    if (now() - recentSendIntentAt < 120000 && sessionChangeCount >= 2) return true;
    return false;
  }

  async function checkFinished() {
    if (!settings.enabled || !armed) return;

    const candidate = getOutputCandidate();
    const fp = fingerprint(`assistant|${candidate.text}`);
    if (fp !== lastOutputFingerprint) {
      markOutputChange(candidate, lastOutputFingerprint);
      return;
    }

    const minChars = Number(settings.minAssistantChars) || DEFAULTS.minAssistantChars;
    const quietMs = Number(settings.quietMs) || DEFAULTS.quietMs;
    const activeClearGraceMs = Number(settings.activeClearGraceMs) || DEFAULTS.activeClearGraceMs;
    const noEvidenceGraceMs = Number(settings.noEvidenceGraceMs) || DEFAULTS.noEvidenceGraceMs;
    const forceNotifyAfterMs = Number(settings.forceNotifyAfterMs) || 0;
    const stableFor = lastOutputChangeAt ? now() - lastOutputChangeAt : 0;
    const activeRunState = getActiveRunState();
    const activeRecently = lastActiveRunSeenAt && now() - lastActiveRunSeenAt < activeClearGraceMs;
    const requireFinishEvidence = settings.requireFinishEvidence !== false;

    if (!candidate.text || candidate.text.length < minChars) {
      scheduleFinishCheck(quietMs);
      return;
    }

    if (!changedInSession && fp === baselineOutputFingerprint) {
      scheduleFinishCheck(quietMs);
      return;
    }

    if (!fallbackCandidateEligible(candidate)) {
      scheduleFinishCheck(quietMs);
      return;
    }

    if (stableFor < quietMs) {
      scheduleFinishCheck(Math.max(300, quietMs - stableFor + 120));
      return;
    }

    if (activeRunState.active || activeRecently) {
      const canForceDespiteActive = !requireFinishEvidence && forceNotifyAfterMs > 0 && stableFor >= forceNotifyAfterMs && !activeRecently;
      if (!canForceDespiteActive) {
        const waitForClear = activeRecently ? Math.max(800, activeClearGraceMs - (now() - lastActiveRunSeenAt) + 200) : quietMs;
        scheduleFinishCheck(Math.min(Math.max(waitForClear, 800), quietMs));
        return;
      }
    }

    const finishEvidence = getFinishEvidence(candidate);
    if (requireFinishEvidence && !finishEvidence.ready) {
      scheduleFinishCheck(Math.max(1000, quietMs));
      return;
    }

    if (!requireFinishEvidence && !finishEvidence.ready && stableFor < noEvidenceGraceMs) {
      scheduleFinishCheck(Math.max(1000, Math.min(quietMs, noEvidenceGraceMs - stableFor + 200)));
      return;
    }

    const reason = finishEvidence.ready ? `finish-evidence:${finishEvidence.reasons.join(',')}` : 'stable-no-active-no-evidence-grace';
    await notifyFinished(candidate.text, reason);
  }

  function maybeConfirmPendingFromUserChange() {
    if (!pendingUserFingerprint) return;
    const candidate = getOutputCandidate();
    const currentFp = fingerprint(`assistant|${candidate.text}`);
    if (candidate.text && currentFp !== lastOutputFingerprint && now() - pendingUserObservedAt < 180000) {
      arm('user-message-confirmed', {
        baselineFingerprint: lastOutputFingerprint,
        baselineTurnCount: Math.max(0, candidate.turnCount - 1),
        changedInSession: true,
        forceNewRun: true
      });
    }
  }

  function scan(reason = 'scan') {
    if (!settings.enabled) return;
    scanCounter += 1;
    lastScanReason = reason;

    const turns = getTurnSnapshot();
    lastTurnCount = turns.length;

    const userText = getLatestRoleText('user');
    const userFp = userText ? fingerprint(`user|${userText}`) : '';
    if (userFp && userFp !== lastUserFingerprint) {
      const isInitialLoad = now() < initSettledAt && !lastUserFingerprint;
      lastUserFingerprint = userFp;
      if (!isInitialLoad) {
        lastUserChangeAt = now();
        pendingUserFingerprint = userFp;
        pendingUserObservedAt = now();
        if (now() - recentSendIntentAt < 45000) {
          arm('user-message-confirmed', { baselineTurnCount: Math.max(0, turns.length - 1), forceNewRun: true });
        } else {
          logEvent('user-message-observed-unconfirmed', { chars: userText.length, reason });
        }
      }
    }

    const generating = getActiveRunState().active;
    if (generating) {
      if (!sawGeneratingIndicator) generatingFirstSeenAt = now();
      sawGeneratingIndicator = true;
      if (!armed && now() > initSettledAt) {
        arm('generating-indicator', { sawGeneratingIndicator: true, baselineTurnCount: turns.length, forceNewRun: true });
      } else if (armed) {
        scheduleFinishCheck();
      }
    }

    const candidate = getOutputCandidate();
    const outputFp = fingerprint(`assistant|${candidate.text}`);
    if (candidate.text && outputFp !== lastOutputFingerprint) {
      const previous = lastOutputFingerprint;
      maybeConfirmPendingFromUserChange();
      markOutputChange(candidate, previous);
    } else if (armed) {
      scheduleFinishCheck();
    }
  }

  const debouncedScan = debounce(() => scan('mutation'), 180);

  function bindUserIntentListeners() {
    const armFromEvent = (event, reason) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (looksLikeSendControl(target)) {
        arm(reason, { baselineTurnCount: getTurnSnapshot().length, forceNewRun: true });
      }
    };

    document.addEventListener('pointerdown', (event) => armFromEvent(event, 'user-send'), true);
    document.addEventListener('click', (event) => armFromEvent(event, 'user-send'), true);

    document.addEventListener('submit', (event) => {
      const form = event.target instanceof HTMLFormElement ? event.target : null;
      if (form && looksLikeComposer(form)) arm('form-submit', { baselineTurnCount: getTurnSnapshot().length, forceNewRun: true });
    }, true);

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || !looksLikeComposer(target)) return;
      arm('enter-send', { baselineTurnCount: getTurnSnapshot().length, forceNewRun: true });
    }, true);
  }

  async function loadSettings() {
    try {
      settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
    } catch (e) {
      settings = { ...DEFAULTS };
    }
  }

  function startObserver() {
    if (observer) observer.disconnect();
    observer = new MutationObserver((mutations) => {
      mutationCounter += mutations.length;
      debouncedScan();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'aria-label',
        'aria-busy',
        'data-testid',
        'data-message-author-role',
        'data-state',
        'data-streaming',
        'disabled',
        'class',
        'style',
        'title',
        'hidden',
        'contenteditable',
        'role'
      ]
    });
  }

  function getStatus() {
    const candidate = getOutputCandidate();
    const turns = getTurnSnapshot();
    const activeRunState = getActiveRunState();
    const finishEvidence = getFinishEvidence(candidate);
    return {
      ok: true,
      url: location.href,
      title: document.title,
      visibility: document.visibilityState,
      enabled: settings.enabled,
      armed,
      armReason,
      pendingRun: pendingRun ? {
        id: pendingRun.id,
        source: pendingRun.source,
        ageMs: now() - pendingRun.startedAt,
        sawActive: Boolean(pendingRun.sawActive),
        sawAssistantChange: Boolean(pendingRun.sawAssistantChange),
        baselineTurnCount: pendingRun.baselineTurnCount,
        notified: Boolean(pendingRun.notified)
      } : null,
      sawGeneratingIndicator,
      isGenerating: activeRunState.active,
      activeReasons: activeRunState.reasons,
      activeRecentlyMs: lastActiveRunSeenAt ? now() - lastActiveRunSeenAt : null,
      finishEvidenceReady: finishEvidence.ready,
      finishEvidenceReasons: finishEvidence.reasons,
      requireFinishEvidence: settings.requireFinishEvidence !== false,
      oncePerUserMessage: settings.oncePerUserMessage !== false,
      changedInSession,
      sessionChangeCount,
      latestUserChars: getLatestRoleText('user').length,
      latestAssistantChars: getLatestRoleText('assistant').length,
      outputChars: candidate.text.length,
      outputSource: candidate.source,
      outputIsDefiniteAssistant: candidate.definiteAssistant,
      turnCount: turns.length,
      baselineTurnCount,
      quietMs: settings.quietMs,
      activeClearGraceMs: settings.activeClearGraceMs,
      visibleFallbackStableMs: settings.visibleFallbackStableMs,
      backgroundFallbackStableMs: settings.backgroundFallbackStableMs,
      pageBanner: settings.pageBanner !== false,
      soundOnReturn: settings.soundOnReturn !== false,
      pendingSoundOnVisible,
      bannerVisible: Boolean(bannerEl && document.documentElement.contains(bannerEl)),
      lastUserChangeAgoMs: lastUserChangeAt ? now() - lastUserChangeAt : null,
      pendingUserAgoMs: pendingUserObservedAt ? now() - pendingUserObservedAt : null,
      lastVisibilityChangeAgoMs: lastVisibilityChangeAt ? now() - lastVisibilityChangeAt : null,
      visibleForMs: visibleSinceAt ? now() - visibleSinceAt : null,
      stableForMs: lastOutputChangeAt ? now() - lastOutputChangeAt : 0,
      finishTimerDueInMs: finishTimerDueAt ? Math.max(0, finishTimerDueAt - now()) : null,
      sinceArmMs: lastArmAt ? now() - lastArmAt : 0,
      recentSendIntentAgoMs: recentSendIntentAt ? now() - recentSendIntentAt : null,
      scanCounter,
      mutationCounter,
      lastScanReason,
      lastNotifyReason,
      lastError,
      knownAssistantCount: knownAssistantFingerprints.size,
      notifiedRunCount: notifiedRunIds.size,
      unattributedOutputChangeCount,
      hiddenAgoMs: hiddenAt ? now() - hiddenAt : null,
      hiddenHadPendingSignals,
      preview: candidate.text.slice(0, 160),
      events: eventLog.slice(-12).map((e) => ({ ageMs: now() - e.t, type: e.type, detail: e.detail }))
    };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return false;

    if (message.type === 'GET_CONTENT_STATUS') {
      scan('diagnose');
      const status = getStatus();
      if (armed) window.setTimeout(() => checkFinished(), 0);
      sendResponse(status);
      return true;
    }

    if (message.type === 'TEST_PAGE_SOUND') {
      playTone();
      sendResponse({ ok: true });
      return true;
    }

    if (message.type === 'FORCE_NOTIFY_CURRENT') {
      const candidate = getOutputCandidate();
      if (!armed && !pendingRun) {
        arm('manual-force-arm', { changedInSession: true, forceNewRun: true });
      }
      notifyFinished(candidate.text || 'ChatGPT 的回复已经完成。', 'manual-force-current').then(() => {
        sendResponse({ ok: true, outputChars: candidate.text.length, source: candidate.source });
      }).catch((e) => {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      });
      return true;
    }

    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [key, change] of Object.entries(changes)) settings[key] = change.newValue;
  });

  function handlePageBecameVisible() {
    lastVisibilityChangeAt = now();
    visibleSinceAt = now();

    const currentCandidateBeforeScan = getOutputCandidate();
    const currentOutputFpBeforeScan = fingerprint(`assistant|${currentCandidateBeforeScan.text}`);
    if (!armed && !pendingRun && hiddenOutputFingerprint && currentCandidateBeforeScan.definiteAssistant && currentCandidateBeforeScan.text && currentOutputFpBeforeScan !== hiddenOutputFingerprint && !knownAssistantFingerprints.has(currentOutputFpBeforeScan)) {
      arm('visible-output-changed-while-hidden', {
        baselineFingerprint: hiddenOutputFingerprint,
        baselineTurnCount: Math.max(0, currentCandidateBeforeScan.turnCount - 1),
        changedInSession: true,
        sawGeneratingIndicator: hiddenHadPendingSignals,
        forceNewRun: true
      });
    }
    chrome.runtime.sendMessage({ type: 'CLEAR_FINISHED_BADGE' }).catch(() => {});
    if (pendingSoundOnVisible && settings.soundOnReturn !== false) {
      pendingSoundOnVisible = false;
      window.setTimeout(() => playTone(), 150);
    }

    const restored = loadPendingRun();
    if (restored && !pendingRun) {
      pendingRun = restored;
      const candidate = getOutputCandidate();
      arm('stored-pending-visible', {
        baselineFingerprint: pendingRun.baselineOutputFp,
        baselineTurnCount: pendingRun.baselineTurnCount,
        changedInSession: Boolean(candidate.text && fingerprint(`assistant|${candidate.text}`) !== pendingRun.baselineOutputFp),
        sawGeneratingIndicator: pendingRun.sawActive
      });
    }

    scan('visibility-visible');
    if (armed) {
      window.setTimeout(() => checkFinished(), 250);
      window.setTimeout(() => checkFinished(), 2500);
      window.setTimeout(() => checkFinished(), Math.max(4000, Number(settings.visibleFallbackStableMs) || DEFAULTS.visibleFallbackStableMs));
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') handlePageBecameVisible();
    else {
      visibleSinceAt = 0;
      hiddenAt = now();
      hiddenOutputFingerprint = lastOutputFingerprint;
      hiddenHadPendingSignals = Boolean(armed || pendingRun || sawGeneratingIndicator);
      savePendingRun();
    }
  });
  window.addEventListener('focus', handlePageBecameVisible);

  (async function init() {
    await loadSettings();
    initializedAt = now();
    initSettledAt = initializedAt + 3000;
    visibleSinceAt = document.visibilityState === 'visible' ? now() : 0;

    const initialUser = getLatestRoleText('user');
    lastUserFingerprint = initialUser ? fingerprint(`user|${initialUser}`) : '';

    getRoleNodes('assistant').forEach((node) => {
      const text = getReadableText(node);
      if (text) knownAssistantFingerprints.add(fingerprint(`assistant|${text}`));
    });

    const candidate = getOutputCandidate();
    lastOutputText = candidate.text;
    lastOutputFingerprint = fingerprint(`assistant|${candidate.text}`);
    lastOutputChangeAt = now();
    lastOutputSource = candidate.source;
    lastOutputIsDefiniteAssistant = candidate.definiteAssistant;
    lastTurnCount = getTurnSnapshot().length;

    const restored = loadPendingRun();
    if (restored) {
      pendingRun = restored;
      armed = true;
      armReason = 'stored-pending-init';
      lastArmAt = pendingRun.startedAt;
      baselineOutputFingerprint = pendingRun.baselineOutputFp || lastOutputFingerprint;
      baselineTurnCount = pendingRun.baselineTurnCount || lastTurnCount;
      sawGeneratingIndicator = Boolean(pendingRun.sawActive);
      changedInSession = Boolean(candidate.text && fingerprint(`assistant|${candidate.text}`) !== baselineOutputFingerprint);
      sessionChangeCount = changedInSession ? 1 : 0;
      scheduleFinishCheck(1000, { force: true });
      logEvent('restored-pending-run', { id: pendingRun.id, changedInSession });
    }

    bindUserIntentListeners();
    startObserver();
    window.setInterval(() => scan('interval'), 1000);
    logEvent('content-script-loaded', getStatus());
  })();
})();
