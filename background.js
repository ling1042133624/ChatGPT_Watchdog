/*
 * ChatGPT Finish Notifier - background service worker
 *
 * 目标：处理扩展级能力，包括 Windows/浏览器通知、点击通知返回对应标签页、badge 管理。
 *
 * 数据流：
 * content.js 判断 ChatGPT 任务完成
 *   -> chrome.runtime.sendMessage({ type: 'CHATGPT_FINISHED' })
 *   -> background.js 调用 chrome.notifications.create()
 *   -> 用户看到系统通知，点击后返回对应 ChatGPT 标签页
 *
 * 注意：requireInteraction 只能请求 Edge/Windows 让通知常驻，是否自动收起最终受系统通知策略影响。
 */

const DEFAULTS = {
  enabled: true,
  desktopNotification: true,
  sound: true,
  tabFlash: true,
  quietMs: 3500,
  passiveDetection: true,
  forceNotifyAfterMs: 0,
  requireFinishEvidence: true,
  activeClearGraceMs: 5000,
  noEvidenceGraceMs: 60000,
  oncePerUserMessage: true,
  focusTabOnClick: true,
  pageBanner: true,
  soundOnReturn: true,
  stickyNotification: true,
  visibleFallbackStableMs: 8000,
  backgroundFallbackStableMs: 0,
  pendingRunMaxAgeMs: 24 * 60 * 60 * 1000
};

const notificationToTab = new Map();

async function getSettings() {
  return chrome.storage.sync.get(DEFAULTS);
}

function trimMessage(text, maxLength = 180) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized || 'ChatGPT 的回复已经完成。';
  return normalized.slice(0, maxLength - 1) + '…';
}

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.sync.get(Object.keys(DEFAULTS));
  const next = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (existing[key] !== undefined) next[key] = existing[key];
  }
  await chrome.storage.sync.set(next);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || typeof message.type !== 'string') {
      sendResponse({ ok: false, error: 'Unknown message.' });
      return;
    }

    const settings = await getSettings();

    if (message.type === 'CHATGPT_FINISHED') {
      if (!settings.enabled || !settings.desktopNotification) {
        sendResponse({ ok: true, skipped: true });
        return;
      }

      const tabId = sender.tab && sender.tab.id;
      const notificationId = `chatgpt-finished-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      if (typeof tabId === 'number') {
        notificationToTab.set(notificationId, tabId);
        chrome.action.setBadgeText({ tabId, text: '完成' }).catch(() => {});
        chrome.action.setBadgeBackgroundColor({ tabId, color: '#10a37f' }).catch(() => {});
      }

      chrome.notifications.create(notificationId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: message.title || 'ChatGPT 已完成回复',
        message: trimMessage(message.preview),
        priority: 2,
        requireInteraction: settings.stickyNotification !== false,
        contextMessage: '点击通知可返回对应的 ChatGPT 标签页'
      }, () => {
        const err = chrome.runtime.lastError;
        sendResponse(err ? { ok: false, error: err.message } : { ok: true, id: notificationId });
      });
      return;
    }

    if (message.type === 'TEST_NOTIFICATION') {
      if (!settings.enabled || !settings.desktopNotification) {
        sendResponse({ ok: true, skipped: true });
        return;
      }
      const notificationId = `chatgpt-test-${Date.now()}`;
      chrome.notifications.create(notificationId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'ChatGPT 完成提醒测试',
        message: '如果你看到这个通知，Windows 桌面通知已经可用。',
        priority: 2,
        requireInteraction: settings.stickyNotification !== false,
        contextMessage: '点击通知可返回对应的 ChatGPT 标签页'
      }, () => {
        const err = chrome.runtime.lastError;
        sendResponse(err ? { ok: false, error: err.message } : { ok: true, id: notificationId });
      });
      return;
    }

    if (message.type === 'CLEAR_FINISHED_BADGE') {
      const tabId = sender.tab && sender.tab.id;
      if (typeof tabId === 'number') {
        await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
      }
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: 'Unsupported message type.' });
  })();

  return true;
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  const settings = await getSettings();
  if (!settings.focusTabOnClick) return;

  const tabId = notificationToTab.get(notificationId);
  if (typeof tabId !== 'number') return;

  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && typeof tab.windowId === 'number') {
      await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    }
  } catch (e) {
    // Tab may have been closed; ignore.
  }
});

chrome.notifications.onClosed.addListener((notificationId) => {
  notificationToTab.delete(notificationId);
});
