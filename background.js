const PLAYER_PAGE = 'player.html';
const CONTEXT_MENU_ID = 'play-in-hevc-player';

async function openOrFocusPlayerTab(queryUrl = null) {
  const baseUrl = chrome.runtime.getURL(PLAYER_PAGE);
  const targetUrl = queryUrl
    ? `${baseUrl}?url=${encodeURIComponent(queryUrl)}`
    : baseUrl;

  if (!queryUrl) {
    const existingTabs = await chrome.tabs.query({ url: `${baseUrl}*` });
    if (existingTabs.length > 0) {
      const tab = existingTabs[0];
      await chrome.tabs.update(tab.id, { active: true });
      if (typeof tab.windowId === 'number') {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return;
    }
  }

  await chrome.tabs.create({ url: targetUrl });
}

chrome.action.onClicked.addListener(() => {
  openOrFocusPlayerTab().catch((err) => {
    console.error('Failed to open HEVC Stream Player tab:', err);
  });
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: 'Play in HEVC Stream Player',
      contexts: ['link', 'video'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;
  const mediaUrl = info.srcUrl || info.linkUrl;
  if (mediaUrl) {
    openOrFocusPlayerTab(mediaUrl).catch((err) => {
      console.error('Failed to open media URL in HEVC Stream Player:', err);
    });
  }
});
