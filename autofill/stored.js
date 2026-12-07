// Reads only the stored items whose names start with a prefix ("moonfillJob_" for scans, "oirRun_" for
// reviews), so a check doesn't load everything else that's stored: each review keeps its log and page
// data. Listing the names first needs Chrome or Edge 130 or later; older versions read everything.
// Loaded in the background service worker by autofill/background.js.
globalThis.TCAStored = async function (prefix) {
  const store = chrome.storage.local;
  const names = typeof store.getKeys === 'function' ? await store.getKeys() : null;
  const all = await store.get(Array.isArray(names) ? names.filter(name => name.startsWith(prefix)) : null);
  return Object.fromEntries(Object.entries(all || {}).filter(([name]) => name.startsWith(prefix)));
};
