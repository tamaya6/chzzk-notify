// Notifications and Badge management module
import { isQuietHours } from './storage.js';
import { t } from './i18n.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const OFFSCREEN_IDLE_CLOSE_MS = 5000;

// Ensure offscreen document exists for sound playback
let creatingOffscreenPromise = null;
let closingOffscreenPromise = null;
let offscreenCloseTimer = null;

function scheduleOffscreenClose() {
  if (offscreenCloseTimer) {
    clearTimeout(offscreenCloseTimer);
  }
  offscreenCloseTimer = setTimeout(async () => {
    offscreenCloseTimer = null;
    try {
      if (chrome.offscreen?.closeDocument && await hasOffscreenDocument()) {
        closingOffscreenPromise = chrome.offscreen.closeDocument();
        try {
          await closingOffscreenPromise;
        } finally {
          closingOffscreenPromise = null;
        }
      }
    } catch (err) {
      console.warn('Failed to close idle offscreen document:', err);
    }
  }, OFFSCREEN_IDLE_CLOSE_MS);
}
async function ensureOffscreenDocument() {
  if (closingOffscreenPromise) {
    await closingOffscreenPromise.catch(() => {});
  }
  if (await hasOffscreenDocument()) return;
  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }
  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['AUDIO_PLAYBACK'],
    justification: 'Play notification audio chime for live streams'
  });
  try {
    await creatingOffscreenPromise;
  } finally {
    creatingOffscreenPromise = null;
  }
}

async function hasOffscreenDocument() {
  if (!chrome.offscreen || !chrome.offscreen.hasDocument) return false;
  return await chrome.offscreen.hasDocument();
}

/**
 * Play notification sound via offscreen document
 */
export async function playNotificationAudio(soundType = 'chime', volume = 0.6) {
  if (offscreenCloseTimer) {
    clearTimeout(offscreenCloseTimer);
    offscreenCloseTimer = null;
  }
  try {
    await ensureOffscreenDocument();
    const delays = [0, 60, 120];
    let lastErr = null;
    for (const delay of delays) {
      if (delay > 0) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }
      try {
        await chrome.runtime.sendMessage({
          type: 'PLAY_SOUND',
          soundType,
          volume
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    console.warn('Failed to play notification audio:', err);
  } finally {
    scheduleOffscreenClose();
  }
}

/**
 * Update extension action badge with current live count
 */
export function updateActionBadge(liveCount) {
  if (liveCount > 0) {
    chrome.action.setBadgeText({ text: String(liveCount) });
    chrome.action.setBadgeBackgroundColor({ color: '#00FFA3' });
    chrome.action.setBadgeTextColor?.({ color: '#000000' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

/**
 * Track notification ID to channel mapping for click events
 */
const notificationMap = new Map(); // notificationId -> { channelId, type }
const DEFAULT_ICON = chrome.runtime.getURL('icons/icon128.png');

/**
 * Validate notification icon URL scheme (only allow https:// or extension resources)
 */
function resolveSafeIconUrl(url) {
  if (!url || typeof url !== 'string') return DEFAULT_ICON;
  if (url.startsWith('https://') || url.startsWith('chrome-extension://')) {
    return url;
  }
  return DEFAULT_ICON;
}

/**
 * Safely create a notification with fallback to default icon on failure
 */
async function safeCreateNotification(notifId, options) {
  try {
    await chrome.notifications.create(notifId, options);
  } catch (err) {
    console.warn(`[Chzzk Notify] Failed to create notification (${notifId}) with custom icon:`, err);
    try {
      options.iconUrl = DEFAULT_ICON;
      await chrome.notifications.create(notifId, options);
    } catch (fallbackErr) {
      console.error('[Chzzk Notify] Failed to create fallback notification:', fallbackErr);
    }
  }
}

export function getNotificationTarget(notificationId) {
  const cached = notificationMap.get(notificationId);
  if (cached) return cached;

  // Recover target after MV3 Service Worker restart from deterministic notification ID format
  if (typeof notificationId === 'string') {
    const match = notificationId.match(/^(live_start|live_end|category)_([^_]+)_\d+$/);
    if (match) {
      return {
        type: match[1] === 'category' ? 'category_change' : match[1],
        channelId: match[2]
      };
    }
  }
  return undefined;
}

export function clearNotificationTarget(notificationId) {
  notificationMap.delete(notificationId);
}

/**
 * Trigger live start notification
 */
export async function notifyLiveStart(channel, settings, { playSound = true } = {}) {
  if (!settings.notifyOnLiveStart) return false;
  if (isQuietHours(settings)) return false;

  const notifId = `live_start_${channel.channelId}_${Date.now()}`;
  notificationMap.set(notifId, { channelId: channel.channelId, type: 'live_start' });

  const lang = settings.language || 'auto';

  // Chrome notification
  await safeCreateNotification(notifId, {
    type: 'basic',
    iconUrl: resolveSafeIconUrl(channel.channelImageUrl),
    title: t('notifLiveStartTitle', { channelName: channel.channelName }, lang),
    message: `${channel.liveTitle}\n[${channel.liveCategoryValue || 'Just Chatting'}]`,
    contextMessage: 'Chzzk Live Notification',
    priority: 2
  });

  // Sound playback
  if (playSound && settings.soundEnabled) {
    playNotificationAudio(settings.selectedSound, settings.soundVolume);
  }
  return true;
}

/**
 * Trigger live ended notification
 */
export async function notifyLiveEnd(channel, settings, prevTitle = '') {
  if (!settings.notifyOnLiveEnd) return;
  if (isQuietHours(settings)) return;

  const notifId = `live_end_${channel.channelId}_${Date.now()}`;
  notificationMap.set(notifId, { channelId: channel.channelId, type: 'live_end' });

  const lang = settings.language || 'auto';
  const title = channel.liveTitle || prevTitle || t('noTitle', {}, lang);

  await safeCreateNotification(notifId, {
    type: 'basic',
    iconUrl: resolveSafeIconUrl(channel.channelImageUrl),
    title: t('notifLiveEndTitle', { channelName: channel.channelName }, lang),
    message: t('notifLiveEndMsg', { title }, lang),
    contextMessage: 'Chzzk Live Notification',
    priority: 1
  });
}

/**
 * Trigger category changed notification
 */
export async function notifyCategoryChange(channel, oldCategory, newCategory, settings, { playSound = true } = {}) {
  if (!settings.notifyOnCategoryChange) return false;
  if (isQuietHours(settings)) return false;

  const notifId = `category_${channel.channelId}_${Date.now()}`;
  notificationMap.set(notifId, { channelId: channel.channelId, type: 'category_change' });

  const lang = settings.language || 'auto';
  const oldCat = oldCategory || t('notifCategoryUnset', {}, lang);

  await safeCreateNotification(notifId, {
    type: 'basic',
    iconUrl: resolveSafeIconUrl(channel.channelImageUrl),
    title: t('notifCategoryTitle', { channelName: channel.channelName }, lang),
    message: t('notifCategoryMsg', { oldCategory: oldCat, newCategory, title: channel.liveTitle || '' }, lang),
    contextMessage: 'Chzzk Live Notification',
    priority: 1
  });

  if (playSound && settings.soundEnabled) {
    playNotificationAudio('pop', settings.soundVolume * 0.8);
  }
  return true;
}

/**
 * Trigger a test notification to verify toast notifications
 */
export async function notifyTest(settings = {}) {
  const notifId = `test_notif_${Date.now()}`;
  notificationMap.set(notifId, { channelId: null, type: 'test' });

  const lang = settings.language || 'auto';

  await safeCreateNotification(notifId, {
    type: 'basic',
    iconUrl: DEFAULT_ICON,
    title: t('notifTestTitle', {}, lang),
    message: t('notifTestMsg', {}, lang),
    contextMessage: 'Chzzk Live Notification',
    priority: 2
  });

  if (settings.soundEnabled !== false) {
    playNotificationAudio(settings.selectedSound || 'chime', settings.soundVolume ?? 0.6);
  }
}
