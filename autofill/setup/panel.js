// The 🚀 setup box in Chrome's side panel (Settings → Where the tools open → Sidebar), as the Internal
// Review's panel is. The box still runs in the record tab (setup/form.js): this page connects to that tab
// (?tab=<id>), shows a copy of the box each time it changes, and sends back what the TC does here. So a
// run, its retry and its Chatter summary carry on in the record tab if this panel is closed.
(function () {
  const tabId = Number(new URLSearchParams(location.search).get('tab'));
  const shadow = document.getElementById('host').attachShadow({ mode: 'open' });
  // The box as it looks on the record (its own style comes with each copy), only as wide as the panel,
  // with a softer shadow. The panel is narrower than the box, so the buttons share each row's width,
  // and "Just open the tabs" gets a row of its own. The idle card is styled here, as it sits in the shadow.
  const fit = document.createElement('style');
  fit.textContent = `
    .dialog { width: auto !important; max-width: none !important; box-shadow: 0 4px 16px rgba(0,0,0,.18) !important; }
    .dialog .row > button { flex: 1 0 auto; }
    .dialog .row > button.link { flex: 1 0 100%; text-align: left; }
    .idle { background: #fff; color: #5c5c5c; border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,.18); padding: 16px 18px;
      font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: flex; gap: 12px; align-items: center; }
    .idle img { width: 40px; height: 40px; flex: none; border-radius: 10px; }
    .idle strong { display: block; color: #181818; font-size: 16px; font-weight: 600; margin-bottom: 2px; }`;
  const view = document.createElement('div');
  shadow.append(fit, view);
  let port = null;
  let wasOpen = false;

  const manifest = chrome.runtime.getManifest ? chrome.runtime.getManifest() : null;
  if (manifest) document.getElementById('v').textContent = `UI AutoSetup v${manifest.version}`;
  document.getElementById('opts').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('autofill/options.html#setup') }));

  function idle(title, text = '') {
    view.textContent = '';
    const box = document.createElement('div');
    box.className = 'idle';
    // Headed like the box, with the mascot
    box.innerHTML = '<img src="../../assets/autosetup128.png" alt=""><div><strong>🚀 New Implementation setup</strong></div>';
    box.lastChild.append(text ? `${title}. ${text}` : title);
    view.append(box);
  }

  // Updates the shown box in place, so a field being typed in keeps its focus and the logo keeps moving
  function morph(from, to) {
    if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName) { from.replaceWith(to.cloneNode(true)); return; }
    if (from.nodeType === Node.TEXT_NODE || from.nodeType === Node.COMMENT_NODE) { if (from.data !== to.data) from.data = to.data; return; }
    if (from.nodeType !== Node.ELEMENT_NODE) return;
    for (const a of [...from.attributes]) if (!to.hasAttribute(a.name)) from.removeAttribute(a.name);
    for (const a of [...to.attributes]) if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
    const was = [...from.childNodes];
    const now = [...to.childNodes];
    now.forEach((node, i) => { if (was[i]) morph(was[i], node); else from.append(node.cloneNode(true)); });
    for (let i = now.length; i < was.length; i++) was[i].remove();
  }
  const dialog = () => view.querySelector('.dialog');
  const parts = () => (dialog() ? [...dialog().querySelectorAll('*')] : []);
  const isField = el => el.matches('input, select, textarea');

  function render(state) {
    if (!state.open) {
      if (wasOpen) { wasOpen = false; window.close(); }   // closed on the record (Cancel, Close, Hide)
      idle('Nothing open', 'Click 🚀 New Implementation on an Implementation record to start a setup.');
      return;
    }
    wasOpen = true;
    const next = document.createElement('div');
    next.innerHTML = state.html;
    if (dialog()) morph(view, next); else { view.textContent = ''; view.append(...next.childNodes); }
    parts().forEach((el, i) => {
      const v = state.values[i];
      if (!v || !isField(el) || el === shadow.activeElement) return;
      if ('checked' in v) el.checked = v.checked; else if (el.value !== v.value) el.value = v.value;
    });
  }

  const send = message => { try { port.postMessage(message); } catch { /* the record tab is gone */ } };
  view.addEventListener('click', event => {
    const el = event.target.closest && event.target.closest('button, summary');
    if (!el || !dialog() || !dialog().contains(el)) return;
    event.preventDefault();
    if (el.disabled) return;
    // Opening Awin and copying to the clipboard need this click itself, so they're done here
    if (el.matches('.signin')) { chrome.tabs.create({ url: 'https://ui.awin.com/', active: true }); return; }
    if (el.matches('.copy')) { send({ type: 'copy' }); return; }
    send({ type: 'click', index: parts().indexOf(el) });
  });
  const forward = event => {
    const el = event.target;
    if (!isField(el)) return;
    send({ type: 'input', event: event.type, index: parts().indexOf(el), ...(el.type === 'checkbox' ? { checked: el.checked } : { value: el.value }) });
  };
  view.addEventListener('input', forward);
  view.addEventListener('change', forward);
  view.addEventListener('submit', event => event.preventDefault());
  view.addEventListener('keydown', event => { if (event.key === 'Escape') send({ type: 'escape' }); });

  if (!tabId) { idle('Nothing open', 'Click 🚀 New Implementation on an Implementation record to start a setup.'); return; }
  idle('Opening the setup…');
  port = chrome.tabs.connect(tabId, { name: 'tcaSetupPanel', frameId: 0 });
  port.onMessage.addListener(message => {
    if (message && 'copy' in message) { navigator.clipboard.writeText(message.copy).catch(() => {}); return; }
    if (message) render(message);
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    wasOpen = false;
    idle('The record tab was closed or reloaded', 'Click 🚀 New Implementation on the record to open the setup again.');
  });
  globalThis.TCASetupPanel = { render, morph };   // for tests
})();
