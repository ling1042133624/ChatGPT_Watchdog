/*
 * ChatGPT Finish Notifier - popup controller
 *
 * 目标：实现扩展弹窗里的设置、测试和诊断能力。
 *
 * 功能：
 * - 从 chrome.storage.sync 读取/保存用户设置。
 * - 测试 Windows/浏览器通知。
 * - 测试弹窗内提示音和 ChatGPT 页面内提示音。
 * - 诊断当前 ChatGPT 标签页状态。
 * - 诊断所有 ChatGPT 标签页状态，便于排查多标签页 A/B/C 场景。
 * - 强制用当前 AI 文本触发通知，用于确认通知链路是否正常。
 */

const DEFAULTS = {
  enabled: true,
  desktopNotification: true,
  sound: true,
  tabFlash: true,
  quietMs: 3500,
  focusTabOnClick: true,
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

const fields = [
  'enabled',
  'desktopNotification',
  'sound',
  'tabFlash',
  'passiveDetection',
  'requireFinishEvidence',
  'oncePerUserMessage',
  'pageBanner',
  'soundOnReturn',
  'stickyNotification',
  'quietMs',
  'activeClearGraceMs',
  'noEvidenceGraceMs',
  'forceNotifyAfterMs',
  'visibleFallbackStableMs',
  'backgroundFallbackStableMs'
];

const statusEl = document.getElementById('status');

function setStatus(text, timeout = 8000) {
  statusEl.textContent = text;
  clearTimeout(setStatus.timer);
  if (timeout) setStatus.timer = setTimeout(() => { statusEl.textContent = ''; }, timeout);
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function isChatGPTTab(tab) {
  return Boolean(tab && /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//.test(tab.url || ''));
}

async function sendToActiveContentScript(message) {
  const tab = await getActiveTab();
  if (!isChatGPTTab(tab)) throw new Error('请先切到 chatgpt.com 页面后再检测。');
  return chrome.tabs.sendMessage(tab.id, message);
}

async function load() {
  const settings = await chrome.storage.sync.get(DEFAULTS);
  for (const key of fields) {
    const el = document.getElementById(key);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(settings[key]);
    else el.value = settings[key];
  }
}

async function saveField(event) {
  const el = event.target;
  const value = el.type === 'checkbox' ? el.checked : Number(el.value);
  await chrome.storage.sync.set({ [el.id]: value });
  setStatus('已保存。', 2000);
}

function playTestSound() {
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioContext();
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.42);
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.setValueAtTime(1175, ctx.currentTime + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.45);
    setTimeout(() => ctx.close().catch(() => {}), 650);
    setStatus('已播放插件弹窗内测试提示音。');
  } catch (e) {
    setStatus('当前浏览器阻止了提示音。');
  }
}

function summarizePending(pending) {
  if (!pending) return '-';
  return `${pending.source || '-'}; age=${pending.ageMs ?? '-'}ms; active=${pending.sawActive}; changed=${pending.sawAssistantChange}; notified=${pending.notified}`;
}

function formatEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return '-';
  return events.slice(-5).map((e) => `${e.type}@-${e.ageMs}ms`).join(' | ');
}

function formatStatus(result) {
  if (!result || !result.ok) return '没有收到页面检测结果，请刷新 ChatGPT 页面。';
  const lines = [
    `检测正常：enabled=${result.enabled}; armed=${result.armed}; reason=${result.armReason || '-'}; visibility=${result.visibility || '-'}`,
    `pending=${summarizePending(result.pendingRun)}`,
    `生成中=${result.isGenerating}; 已见生成=${result.sawGeneratingIndicator}; 已见输出变化=${result.changedInSession}; 变化次数=${result.sessionChangeCount}`,
    `运行态原因=${Array.isArray(result.activeReasons) && result.activeReasons.length ? result.activeReasons.join(' | ') : '-'}; activeAgo=${result.activeRecentlyMs ?? '-'}ms`,
    `完成证据=${result.finishEvidenceReady}; 证据=${Array.isArray(result.finishEvidenceReasons) && result.finishEvidenceReasons.length ? result.finishEvidenceReasons.join(' | ') : '-'}`,
    `输出来源=${result.outputSource}; 明确AI=${result.outputIsDefiniteAssistant}; 输出字数=${result.outputChars}; AI角色字数=${result.latestAssistantChars}; 用户字数=${result.latestUserChars}`,
    `turn=${result.turnCount}; baselineTurn=${result.baselineTurnCount}; stable=${result.stableForMs}ms; timerDue=${result.finishTimerDueInMs ?? '-'}ms; scan=${result.scanCounter}; mutation=${result.mutationCounter}`,
    `requireEvidence=${result.requireFinishEvidence}; oncePerUser=${result.oncePerUserMessage}; banner=${result.pageBanner}; bannerVisible=${result.bannerVisible}; returnSound=${result.soundOnReturn}; pendingReturnSound=${result.pendingSoundOnVisible}`,
    `visibleFallback=${result.visibleFallbackStableMs}; backgroundFallback=${result.backgroundFallbackStableMs}; visibleFor=${result.visibleForMs ?? '-'}ms; userChangeAgo=${result.lastUserChangeAgoMs ?? '-'}ms; pendingUserAgo=${result.pendingUserAgoMs ?? '-'}ms`,
    `上次通知=${result.lastNotifyReason || '-'}; 上次错误=${result.lastError || '-'}`,
    `事件=${formatEvents(result.events)}`
  ];
  if (result.preview) lines.push(`预览：${result.preview}`);
  return lines.join('\n');
}

async function diagnoseAllChatGPTTabs() {
  const tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'] });
  if (!tabs.length) return '没有找到已打开的 ChatGPT 标签页。';

  const chunks = [];
  for (const tab of tabs) {
    try {
      const result = await chrome.tabs.sendMessage(tab.id, { type: 'GET_CONTENT_STATUS' });
      const title = (tab.title || '').replace(/\s+/g, ' ').slice(0, 46);
      chunks.push([
        `# tabId=${tab.id}; active=${tab.active}; audible=${tab.audible}; title=${title}`,
        `url=${tab.url}`,
        `armed=${result.armed}; reason=${result.armReason || '-'}; pending=${summarizePending(result.pendingRun)}`,
        `generating=${result.isGenerating}; activeReasons=${Array.isArray(result.activeReasons) && result.activeReasons.length ? result.activeReasons.join(' | ') : '-'}`,
        `evidence=${result.finishEvidenceReady}; evidenceReasons=${Array.isArray(result.finishEvidenceReasons) && result.finishEvidenceReasons.length ? result.finishEvidenceReasons.join(' | ') : '-'}`,
        `changed=${result.changedInSession}; output=${result.outputChars}; source=${result.outputSource}; stable=${result.stableForMs}ms; lastNotify=${result.lastNotifyReason || '-'}; err=${result.lastError || '-'}`,
        result.preview ? `preview=${result.preview}` : ''
      ].filter(Boolean).join('\n'));
    } catch (e) {
      const title = (tab.title || '').replace(/\s+/g, ' ').slice(0, 46);
      chunks.push(`# tabId=${tab.id}; title=${title}\n无法连接页面脚本：${e.message || e}`);
    }
  }
  return chunks.join('\n\n');
}

for (const key of fields) {
  const el = document.getElementById(key);
  if (el) el.addEventListener('change', saveField);
}

document.getElementById('test').addEventListener('click', async () => {
  try {
    const result = await chrome.runtime.sendMessage({ type: 'TEST_NOTIFICATION' });
    if (result && result.ok && !result.skipped) setStatus('已发送测试通知。');
    else if (result && result.skipped) setStatus('通知未启用。');
    else setStatus(result && result.error ? result.error : '发送失败。');
  } catch (e) {
    setStatus(e.message || '发送失败。');
  }
});

document.getElementById('testSound').addEventListener('click', playTestSound);

document.getElementById('testPageSound').addEventListener('click', async () => {
  try {
    await sendToActiveContentScript({ type: 'TEST_PAGE_SOUND' });
    setStatus('已请求 ChatGPT 页面播放提示音。');
  } catch (e) {
    setStatus(e.message || '页面内提示音测试失败。');
  }
});

document.getElementById('diagnose').addEventListener('click', async () => {
  try {
    const result = await sendToActiveContentScript({ type: 'GET_CONTENT_STATUS' });
    setStatus(formatStatus(result), 20000);
  } catch (e) {
    setStatus(e.message || '检测失败，请刷新 ChatGPT 页面。');
  }
});

const diagnoseAllButton = document.getElementById('diagnoseAll');
if (diagnoseAllButton) {
  diagnoseAllButton.addEventListener('click', async () => {
    try {
      const text = await diagnoseAllChatGPTTabs();
      setStatus(text, 30000);
    } catch (e) {
      setStatus(e.message || '检测全部标签页失败。');
    }
  });
}

document.getElementById('forceNotify').addEventListener('click', async () => {
  try {
    const result = await sendToActiveContentScript({ type: 'FORCE_NOTIFY_CURRENT' });
    if (result && result.ok) setStatus(`已用当前文本触发通知。source=${result.source}; chars=${result.outputChars}`);
    else setStatus(result && result.error ? result.error : '强制通知失败。');
  } catch (e) {
    setStatus(e.message || '强制通知失败。');
  }
});

load();
