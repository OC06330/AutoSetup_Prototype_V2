// Moonfill's 🔎 IR button on an Implementation record (TSE__c) opens the Internal Review panel instead of
// only opening the IR tabs. The click is caught first, in the capture phase, as the setup form does for 🚀,
// so Moonfill's own code stays unchanged. Shift-click (or "Just open the IR tabs" in the panel) still opens
// the tabs as before. Elsewhere (the Case page's IR button) nothing changes.
(function () {
  if (globalThis.__oirHook) return;
  globalThis.__oirHook = true;
  const RECORD = /\/lightning\/r\/TSE__c\/[a-zA-Z0-9]{15,18}\/view/;
  const visible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));

  // The MID from the record's Awin dashboard link, as Moonfill and the setup read it: a visible link first,
  // then one not on screen. The panel also takes it from the setup note or the record's Awin Program ID.
  function readMid() {
    const scope = document.querySelector('.oneContent.active') || document;
    const links = Array.from(scope.querySelectorAll('a[href*="ui.awin.com/dashboard/awin/advertiser/"]'));
    const link = links.find(visible) || links[0];
    const mid = link ? ((link.getAttribute('href').match(/advertiser\/(\d+)/) || [])[1] || '') : '';
    return mid === '0' ? '' : mid;
  }

  // Where the panel opens (Settings → Where the tools open): Chrome's side panel (the default) or a small
  // window of its own ('window'). Kept here, read once, so the click's message goes out at once: Chrome
  // opens the side panel only in answer to a click.
  let view = 'sidepanel';
  const setView = (settings) => { view = settings && settings.reviewView === 'window' ? 'window' : 'sidepanel'; };
  try {
    chrome.storage.sync.get('tcaSettings').then((saved) => setView(saved.tcaSettings), () => {});
    chrome.storage.onChanged.addListener((changes, area) => { if (area === 'sync' && changes.tcaSettings) setView(changes.tcaSettings.newValue); });
  } catch (e) { /* no extension storage (tests) */ }

  window.addEventListener('click', (event) => {
    const button = event.target && event.target.closest && event.target.closest('button.mf-ir');
    if (!button || button.disabled || event.shiftKey || !RECORD.test(location.pathname)) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    try {
      chrome.runtime.sendMessage({ action: 'oirOpenPanel', mid: readMid(), view }).catch(() => {});
    } catch (e) { /* extension reloaded: the page needs a refresh */ }
  }, true);

  // Opens the review panel for this record without Moonfill's button (the floating button's 🔎 IR).
  // false when this isn't an Implementation record.
  function open() {
    if (!RECORD.test(location.pathname)) return false;
    try { chrome.runtime.sendMessage({ action: 'oirOpenPanel', mid: readMid(), view }).catch(() => {}); } catch (e) { return false; }
    return true;
  }

  // Awin asked to sign in during a review: a box at the top right of the record page, so the TC sees it
  // even with the panel closed. "Sign in to Awin" brings up the tab that asked. Gone once signed in.
  function signinToast(msg) {
    const old = document.getElementById('oir-signin-toast');
    if (old) old.remove();
    if (!msg.show) return;
    const box = document.createElement('div');
    box.id = 'oir-signin-toast';
    box.setAttribute('role', 'alert');
    box.style.cssText = 'position:fixed;top:72px;right:16px;z-index:2147483647;max-width:340px;background:#fff4e5;color:#5c3200;' +
      'border-left:4px solid #d97706;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.25);padding:10px 12px;' +
      'font:13px/1.45 -apple-system,"Segoe UI",system-ui,sans-serif';
    const title = document.createElement('b');
    title.textContent = `🔎 Internal Review · MID ${msg.mid}`;
    const text = document.createElement('div');
    text.textContent = `Awin asked you to sign in. The review waits ${msg.minutes} min and goes on by itself once you're signed in.`;
    const go = document.createElement('a');
    go.href = '#';
    go.textContent = 'Sign in to Awin';
    go.style.cssText = 'color:#014486;font-weight:600;cursor:pointer;margin-right:12px';
    go.addEventListener('click', (e) => { e.preventDefault(); try { chrome.runtime.sendMessage({ action: 'oirShowSignin', runId: msg.runId }).catch(() => {}); } catch (err) { /* reloaded */ } });
    const close = document.createElement('a');
    close.href = '#';
    close.textContent = 'Hide';
    close.style.cssText = 'color:#666;cursor:pointer';
    close.addEventListener('click', (e) => { e.preventDefault(); box.remove(); });
    const row = document.createElement('div');
    row.style.marginTop = '6px';
    row.append(go, close);
    box.append(title, text, row);
    document.body.append(box);
  }
  try {
    chrome.runtime.onMessage.addListener((msg) => { if (msg && msg.action === 'oirSigninToast') signinToast(msg); });
  } catch (e) { /* extension reloaded */ }

  globalThis.OIRHook = { readMid, open, signinToast };
})();
