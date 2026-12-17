// Main Service Worker for Chzzk Notify Extension
import { fetchFollowingLives, fetchAllFollowings, fetchUserStatus } from './modules/api.js';
import {
  getSettings,
  saveSettings,
  getCachedChannels,
  setCachedChannels,
  setUserInfo,
  getPreviousState,
  savePreviousState,
  isSessionSynced,
  markSessionSynced
} from './modules/storage.js';
import {
  notifyLiveStart,
  notifyLiveEnd,
  notifyCategoryChange,
  updateActionBadge,
  getNotificationTarget,
  clearNotificationTarget,
  playNotificationAudio,
  notifyTest
} from './modules/notifications.js';

const ALARM_NAME = 'CHZZK_CHECK_ALARM';
const FOLLOWINGS_TTL_MS = 20 * 60 * 1000;
let inFlightCheck = null;
let inFlightIsFullSync = false;

// Initialize extension on install or update
chrome.runtime.onInstalled.addListener(async () => {
  console.log('[Chzzk Notify] Extension installed/updated.');
  const settings = await getSettings();
  setupAlarm(settings.pollingIntervalMinutes);
  // Perform initial sync (without blasting notifications)
  await performCheck({ isFirstRun: true });
});

// Silent sync on Chrome browser startup
chrome.runtime.onStartup.addListener(async () => {
  console.log('[Chzzk Notify] Browser started. Performing silent sync.');
  const settings = await getSettings();
  setupAlarm(settings.pollingIntervalMinutes);
  await performCheck({ isFirstRun: true });
});

// Setup periodic alarm
function setupAlarm(intervalMinutes = 2) {
  const clampedMinutes = Math.min(60, Math.max(1, Number(intervalMinutes) || 2));
  chrome.alarms.clear(ALARM_NAME, () => {
    chrome.alarms.create(ALARM_NAME, {
      periodInMinutes: clampedMinutes
    });
    console.log(`[Chzzk Notify] Alarm registered with ${clampedMinutes}m interval.`);
  });
}

// Ensure periodic alarm exists (self-healing if Chrome dropped it)
async function ensureAlarmExists(intervalMinutes = 2) {
  if (!chrome.alarms?.get) return;
  try {
    const existing = await chrome.alarms.get(ALARM_NAME);
    if (!existing) {
      setupAlarm(intervalMinutes);
    }
  } catch (err) {
    console.warn('[Chzzk Notify] Failed to check alarm status:', err);
  }
}

// Alarm listener
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    await performCheck({ isFirstRun: false });
  }
});

/**
 * Main polling & difference detection engine (deduplicated for concurrent triggers)
 */
export async function performCheck({ isFirstRun = false, forceFullSync = false } = {}) {
  if (inFlightCheck) {
    if (forceFullSync && !inFlightIsFullSync) {
      await inFlightCheck.catch(() => {});
      return performCheck({ isFirstRun, forceFullSync: true });
    }
    return inFlightCheck;
  }
  inFlightIsFullSync = !!(forceFullSync || isFirstRun);
  inFlightCheck = runCheck({ isFirstRun, forceFullSync }).finally(() => {
    inFlightCheck = null;
    inFlightIsFullSync = false;
  });
  return inFlightCheck;
}

async function runCheck({ isFirstRun = false, forceFullSync = false } = {}) {
  try {
    const settings = await getSettings();
    await ensureAlarmExists(settings.pollingIntervalMinutes);
    const {
      channels: cachedChannels,
      channelSettings,
      lastUpdated,
      followingsLastUpdated,
      userInfo: cachedUserInfo
    } = await getCachedChannels();

    const needsFullSync = forceFullSync ||
      isFirstRun ||
      !followingsLastUpdated ||
      (Date.now() - followingsLastUpdated) >= FOLLOWINGS_TTL_MS ||
      cachedChannels.length === 0 ||
      !cachedUserInfo?.loggedIn;

    // 1. Fetch live channels (and followings/userStatus only when needed)
    let liveResult;
    let userStatus;
    let allFollowingsResult = null;

    if (needsFullSync) {
      [liveResult, userStatus, allFollowingsResult] = await Promise.all([
        fetchFollowingLives(),
        fetchUserStatus(),
        fetchAllFollowings()
      ]);
    } else {
      liveResult = await fetchFollowingLives();
      userStatus = cachedUserInfo;
    }

    if (!liveResult.authenticated && !liveResult.error && (!needsFullSync || !userStatus?.loggedIn)) {
      console.warn('[Chzzk Notify] User not logged in to Chzzk.');
      await setUserInfo({ loggedIn: false });
      updateActionBadge(0);
      return { authenticated: false, error: 'NOT_LOGGED_IN' };
    }

    if (liveResult.error) {
      console.warn('[Chzzk Notify] Skipping check due to live API error:', liveResult.error);
      return { authenticated: !!userStatus?.loggedIn, error: liveResult.error };
    }

    const lives = liveResult.lives || [];
    const followingsUpdated = !!(allFollowingsResult && allFollowingsResult.authenticated && !allFollowingsResult.error);
    const followings = followingsUpdated ? (allFollowingsResult.followings || []) : cachedChannels;

    // Merge all followings
    const channelMap = new Map();

    // Add lives first
    for (const live of lives) {
      channelMap.set(live.channelId, {
        ...live,
        notifyEnabled: channelSettings[live.channelId]?.notifyEnabled ?? true
      });
    }

    // Add offline followings
    for (const fol of followings) {
      if (!channelMap.has(fol.channelId)) {
        channelMap.set(fol.channelId, {
          channelId: fol.channelId,
          channelName: fol.channelName,
          channelImageUrl: fol.channelImageUrl,
          verifiedMark: fol.verifiedMark,
          isLive: false,
          notifyEnabled: channelSettings[fol.channelId]?.notifyEnabled ?? true
        });
      }
    }

    const currentChannelList = Array.from(channelMap.values());

    // 2. State difference detection
    const previousState = await getPreviousState();
    const nextState = {};

    const isStateEmpty = Object.keys(previousState).length === 0;
    const sessionSynced = await isSessionSynced();
    const intervalMs = Math.max(1, settings.pollingIntervalMinutes || 2) * 60 * 1000;
    const staleThresholdMs = Math.max(10 * 60 * 1000, intervalMs * 3);
    const isStale = !lastUpdated || (Date.now() - lastUpdated) > staleThresholdMs;

    const shouldSuppressNotifications = isFirstRun || isStateEmpty || !sessionSynced || isStale;
    if (shouldSuppressNotifications) {
      console.log('[Chzzk Notify] Notifications suppressed for this sync.', {
        isFirstRun,
        isStateEmpty,
        sessionSynced,
        isStale
      });
    }

    let soundToPlay = null;

    for (const ch of currentChannelList) {
      const prev = previousState[ch.channelId];
      const isLive = !!ch.isLive;
      const category = ch.liveCategoryValue || '';
      const liveId = ch.liveId || null;

      nextState[ch.channelId] = {
        isLive,
        liveId,
        category,
        channelName: ch.channelName,
        channelImageUrl: ch.channelImageUrl,
        liveTitle: ch.liveTitle || (prev ? prev.liveTitle : '')
      };

      // Skip triggering notifications on startup, stale sync, first run, or empty state
      if (!shouldSuppressNotifications && ch.notifyEnabled) {
        if (prev) {
          // A. Offline -> Live
          if (!prev.isLive && isLive) {
            console.log(`[Chzzk Notify] Live started: ${ch.channelName}`);
            const notified = await notifyLiveStart(ch, settings, { playSound: false });
            if (notified) {
              soundToPlay = { type: settings.selectedSound, volume: settings.soundVolume };
            }
          }
          // B. Live -> Offline
          else if (prev.isLive && !isLive) {
            console.log(`[Chzzk Notify] Live ended: ${ch.channelName}`);
            const channelWithPrevTitle = {
              ...ch,
              liveTitle: prev.liveTitle || ''
            };
            await notifyLiveEnd(channelWithPrevTitle, settings, prev.liveTitle);
          }
          // C. Category change while live
          else if (prev.isLive && isLive && prev.category && category && prev.category !== category) {
            console.log(`[Chzzk Notify] Category changed: ${ch.channelName} (${prev.category} -> ${category})`);
            const notified = await notifyCategoryChange(ch, prev.category, category, settings, { playSound: false });
            if (notified && !soundToPlay) {
              soundToPlay = { type: 'pop', volume: settings.soundVolume * 0.8 };
            }
          }
        } else if (isLive) {
          // Newly followed channel that is already live
          const notified = await notifyLiveStart(ch, settings, { playSound: false });
          if (notified) {
            soundToPlay = { type: settings.selectedSound, volume: settings.soundVolume };
          }
        }
      }
    }

    if (soundToPlay && settings.soundEnabled) {
      playNotificationAudio(soundToPlay.type, soundToPlay.volume);
    }

    // 3. Save updated state and cache
    await savePreviousState(nextState);
    await setCachedChannels(currentChannelList, userStatus, { followingsUpdated });
    await markSessionSynced();

    // 4. Update badge with current live count
    updateActionBadge(lives.length);

    return {
      authenticated: true,
      channels: currentChannelList,
      liveCount: lives.length,
      userInfo: userStatus
    };
  } catch (err) {
    console.error('[Chzzk Notify] Polling error:', err);
    return { error: err.message };
  }
}

/**
 * Handle notification clicks
 */
chrome.notifications.onClicked.addListener(async (notificationId) => {
  const target = getNotificationTarget(notificationId);
  clearNotificationTarget(notificationId);
  chrome.notifications.clear(notificationId);

  if (target && target.channelId) {
    const settings = await getSettings();
    openStream(target.channelId, settings.openInPipByDefault);
  } else {
    // Open Chzzk homepage as fallback
    chrome.tabs.create({ url: 'https://chzzk.naver.com' });
  }
});

chrome.notifications.onClosed?.addListener((notificationId) => {
  clearNotificationTarget(notificationId);
});

/**
 * Open stream in standard tab or dedicated PiP / popup window
 */
export function openStream(channelId, asPip = false) {
  if (!channelId || typeof channelId !== 'string') return;
  const safeId = encodeURIComponent(channelId);
  const streamUrl = `https://chzzk.naver.com/live/${safeId}`;
  if (asPip) {
    chrome.windows.create({
      url: streamUrl,
      type: 'popup',
      width: 900,
      height: 520,
      focused: true
    });
  } else {
    chrome.tabs.create({ url: streamUrl });
  }
}

/**
 * Handle messages from Popup or Settings
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id && sender.id !== chrome.runtime.id) return;
  if (!message || typeof message.type !== 'string') return;

  if (message.type === 'SYNC_NOW') {
    performCheck({ isFirstRun: false, forceFullSync: !!message.forceFullSync })
      .then(sendResponse)
      .catch(err => sendResponse({ error: err.message }));
    return true;
  }

  if (message.type === 'OPEN_STREAM') {
    openStream(message.channelId, !!message.asPip);
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'UPDATE_ALARM') {
    setupAlarm(message.intervalMinutes);
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'PLAY_SOUND') {
    playNotificationAudio(message.soundType, message.volume)
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'TEST_NOTIFICATION') {
    getSettings()
      .then(settings => notifyTest(settings))
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }
});
