import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {JSDOM} from 'jsdom';

const root = new URL('../../', import.meta.url);      // autofill/
const read = path => readFileSync(new URL(path, root), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

const VALUES = {
  websiteUrl: 'https://fictional-shop.myshopify.com', landingPage: 'https://www.fictional-shop.example/',
  platformOffer: 'Advanced', transactionType: 'Sale', commissionType: 'Percentage', publisherCommission: '7.5',
  approval: 'Auto Approval', validationDays: '30', assignedTc: 'Alex Mock-Person'
};

// A fictional Awin page at the given path. `script` runs in the page (for its own behaviour).
function awin(path, body, script = '') {
  const dom = new JSDOM(`<!doctype html><body>
    <form class="switcher"><input name="switchId" type="text"><button type="submit">Submit</button></form>
    ${body}<script>${script}</script></body>`, {url: `https://ui.awin.com${path}`, runScripts: 'dangerously', pretendToBeVisual: true});
  const {window} = dom;
  for (const f of ['config.js', 'engine.js', 'setup/fill.js']) window.eval(read(f));
  Object.assign(window.TCASetupFill.T, {quiet: 30, quietMax: 1500, recheck: 60});
  return window;
}
const fill = (w, values = VALUES, save = false) => w.TCASetupFill.fillPage(values, save);

// ---------- Pages ----------

test('tracking settings: URLs, the query string by Platform Offer, three tick boxes (awc too); Save is enabled by the changes', async () => {
  const body = `<input id="MainWebsiteURL" value="old"><input id="GlobalClickThroughPage" value="old"><input id="ClickAppend">
    <input type="checkbox" id="AppendAWC"><input type="checkbox" id="DeeplinkEnabled"><input type="checkbox" id="NoDomainDeeplink" checked>
    <button type="submit" class="btn btn-disabled" disabled id="save">Save</button>`;
  const enableOnInput = `document.addEventListener('input', () => { const b = document.getElementById('save'); b.disabled = false; b.classList.remove('btn-disabled'); });
    document.getElementById('save').addEventListener('click', () => { window.saved = (window.saved || 0) + 1; });`;
  let w = awin('/tracking-settings/us/awin/advertiser/123456/main-settings', body, enableOnInput);
  assert.equal((await fill(w)).status, 'filled');
  const $ = id => w.document.getElementById(id);
  assert.deepEqual([$('MainWebsiteURL').value, $('GlobalClickThroughPage').value, $('ClickAppend').value], [VALUES.websiteUrl, VALUES.landingPage, 'source=aw&utm_source=awin&sv1=affiliate&sv_campaign_id=!!!id!!!']);
  assert.deepEqual([$('DeeplinkEnabled').checked, $('NoDomainDeeplink').checked, $('AppendAWC').checked], [true, true, true], 'awc and Link Builder ticked; an already ticked box stays ticked');
  assert.equal(w.saved, undefined, 'Fill only never saves');

  w = awin('/tracking-settings/us/awin/advertiser/123456/main-settings', body, enableOnInput);
  const result = await fill(w, {...VALUES, platformOffer: 'Access'}, true);
  assert.equal(result.status, 'saving');
  assert.equal(w.document.getElementById('ClickAppend').value, 'source=aw');
  await tick(150);
  assert.equal(w.saved, 1);
  assert.equal((await w.TCASetupFill.verifyPage({...VALUES, platformOffer: 'Access'})).status, 'saved');
});

test('tracking settings: for Access, the query string follows the site check: utm_source=awin with no e-commerce platform', async () => {
  const body = '<input id="MainWebsiteURL"><input id="GlobalClickThroughPage"><input id="ClickAppend"><input type="checkbox" id="AppendAWC"><input type="checkbox" id="DeeplinkEnabled"><input type="checkbox" id="NoDomainDeeplink"><button>Save</button>';
  const appendFor = async values => {
    const w = awin('/tracking-settings/us/awin/advertiser/123456/main-settings', body);
    assert.equal((await fill(w, {...VALUES, ...values})).status, 'filled');
    return w.document.getElementById('ClickAppend').value;
  };
  assert.equal(await appendFor({platformOffer: 'Access', ecommerce: false}), 'utm_source=awin', 'no supported platform found');
  assert.equal(await appendFor({platformOffer: 'Access', ecommerce: true}), 'source=aw', 'a supported platform');
  assert.equal(await appendFor({platformOffer: 'Access'}), 'source=aw', 'not checked: as before');
  assert.equal(await appendFor({platformOffer: 'Accelerate', ecommerce: false}), 'source=aw&utm_source=awin&sv1=affiliate&sv_campaign_id=!!!id!!!', 'other offers unchanged');
});

async function siteCheck(answer, scenario = 'success') {
  const chrome = fakeChrome(answer);
  const window = await record(chrome, scenario);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  await tick(60);
  const run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  return {run, note: ui.querySelector('.shopify').textContent, reads: chrome.messages.filter(m => m.action === 'tcaReadSite').map(m => m.via), window};
}

test('form: for Access, the site check says whether the site runs on a supported e-commerce platform', async () => {
  const woo = await siteCheck(() => ({ok: true, status: 200, text: '<link href="/wp-content/plugins/woocommerce/x.css"><body class="woocommerce-no-js">'}));
  assert.equal(woo.run.values.ecommerce, true);
  assert.match(woo.note, /E-commerce platform: WooCommerce, so the query string is source=aw\./);
  assert.deepEqual(woo.reads, ['fetch'], 'found at once: no background tab');

  const plain_ = await siteCheck(() => ({ok: true, status: 200, text: '<html><body>A brochure site</body></html>'}));
  assert.equal(plain_.run.values.ecommerce, false);
  assert.match(plain_.note, /No supported e-commerce platform found on the site, so the query string is utm_source=awin\./);
  assert.deepEqual(plain_.reads, ['fetch', 'tab'], 'checked again in a background tab before deciding');

  const late = await siteCheck(m => (m.via === 'fetch' ? {ok: true, status: 200, text: '<html></html>'} : {ok: true, status: 200, text: 'window.Shopify cdn.shopify.com'}));
  assert.equal(late.run.values.ecommerce, true, 'signs only the page\'s scripts add count too');

  const two = await siteCheck(() => ({ok: true, status: 200, text: 'cdn.shopify.com static.wixstatic.com'}));
  assert.equal(two.run.values.ecommerce, true, 'signs of two platforms is still an e-commerce site');

  const blocked = await siteCheck(() => ({error: 'permission'}));
  assert.equal(blocked.run.values.ecommerce, undefined, 'not checked: page 1 keeps source=aw');
  assert.match(blocked.note, /wasn't checked: the query string is source=aw as usual/);

  const down = await siteCheck(() => ({error: 'failed to fetch'}));
  assert.equal(down.run.values.ecommerce, undefined);
  assert.match(down.note, /couldn't be read .* source=aw as usual/);

  const advanced = await siteCheck(() => ({ok: true, status: 200, text: '<html></html>'}), 'advanced');
  assert.equal(advanced.run.values.ecommerce, undefined, 'only Access uses it');
  assert.deepEqual(advanced.reads, ['fetch'], 'no extra background tab for other offers');
  for (const r of [woo, plain_, late, two, blocked, down, advanced]) r.window.close();
});

test('tracking settings: waits for a new programme\'s form to appear, and finds boxes by label if their ids differ', async () => {
  const w = awin('/tracking-settings/us/awin/advertiser/123456/main-settings', '<div id="app">Loading…</div>',
    `setTimeout(() => { document.getElementById('app').innerHTML =
      '<label for="w">Website URL</label><input id="w" type="text">' +
      '<label for="l">Landing Page</label><input id="l" type="text">' +
      '<label for="q">Default Query String Append</label><input id="q" type="text">' +
      '<div class="row"><div>Awin Click ID (awc)</div><label><input type="checkbox" id="a"> Automatically append awc to all links</label></div>' +
      '<label><input type="checkbox" id="d"> Enable Link Builder for publishers</label>' +
      '<label><input type="checkbox" id="r"> Use relative URLs for deep links</label>'; }, 400);`);
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  const $ = id => w.document.getElementById(id);
  assert.deepEqual([$('w').value, $('l').value, $('q').value, $('a').checked, $('d').checked, $('r').checked],
    [VALUES.websiteUrl, VALUES.landingPage, 'source=aw&utm_source=awin&sv1=affiliate&sv_campaign_id=!!!id!!!', true, true, true]);
});

test('tracking settings: if the page loads its saved settings over the typed values, they are typed again', async () => {
  const w = awin('/tracking-settings/us/awin/advertiser/123456/main-settings', `<input id="MainWebsiteURL"><input id="GlobalClickThroughPage"><input id="ClickAppend">
    <input type="checkbox" id="AppendAWC"><input type="checkbox" id="DeeplinkEnabled"><input type="checkbox" id="NoDomainDeeplink">`,
  `let late = true; document.addEventListener('input', () => {
     if (!late) return; late = false;
     setTimeout(() => { for (const id of ['MainWebsiteURL', 'GlobalClickThroughPage', 'ClickAppend']) document.getElementById(id).value = 'from the server'; }, 20);
   });`);
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.equal(w.document.getElementById('MainWebsiteURL').value, VALUES.websiteUrl);
  assert.equal(w.document.getElementById('ClickAppend').value, 'source=aw&utm_source=awin&sv1=affiliate&sv_campaign_id=!!!id!!!');
});

test('tracking settings: every "Add to Accepted Domains" prompt under a new address is clicked before saving', async () => {
  const w = awin('/tracking-settings/us/awin/advertiser/123456/main-settings', `<div><input id="MainWebsiteURL"><div class="warn" id="warn1" hidden>⚠ <span class="link">Add to Accepted Domains</span></div></div>
    <div><input id="GlobalClickThroughPage"><div class="warn" id="warn2" hidden>⚠ <span class="link">Add to Accepted Domains</span></div></div>
    <input id="ClickAppend"><input type="checkbox" id="AppendAWC"><input type="checkbox" id="DeeplinkEnabled"><input type="checkbox" id="NoDomainDeeplink"><button id="save">Save</button>`,
  `document.getElementById('MainWebsiteURL').addEventListener('change', () => { document.getElementById('warn1').hidden = false; });
   document.getElementById('GlobalClickThroughPage').addEventListener('change', () => { document.getElementById('warn2').hidden = false; });
   window.accepted = 0;
   document.addEventListener('click', e => { const w = e.target.closest('.warn'); if (w) { w.remove(); window.accepted++; } });
   document.getElementById('save').addEventListener('click', () => { window.savedWith = window.accepted; });`);
  const result = await fill(w, VALUES, true);
  assert.equal(result.status, 'saving', result.message);
  assert.equal(w.accepted, 2);
  assert.equal(result.note, 'Added to Accepted Domains 2 times.');
  await tick(150);
  assert.equal(w.savedWith, 2, 'both were added before Save was clicked');
});

test('commission groups: if the row can\'t be found, the result describes the page (structure only)', async () => {
  const w = awin('/commission-manager/us/awin/merchant/123456/commission-groups', `
    <button type="button" id="add">Add Default Commission Group</button>
    <div class="grid"><span class="h">Transaction Type</span><span class="h">Commission Type</span>
      <div class="cells" id="cells" hidden><input type="text" value="Secret group 98765"><div class="ng-select"></div></div></div>`,
  `document.getElementById('add').addEventListener('click', () => { document.getElementById('cells').hidden = false; });`);
  Object.assign(w.TCASetupFill.T, {quietMax: 200});
  const result = await fill(w);
  assert.equal(result.status, 'failed');
  assert.match(result.diagnostics, /clicked "Add Default Commission Group" \(button\)/);
  assert.match(result.diagnostics, /"Transaction Type" heading: span\.h < div\.grid/);
  assert.match(result.diagnostics, /2 box\(es\) outside any row: input:text in div\.cells < div\.grid \| div\.ng-select in div\.cells < div\.grid/);
  assert.doesNotMatch(result.diagnostics, /Secret|98765/, 'no values');
});

test('a greyed-out Save is fine when the page already shows every value (nothing to save)', async () => {
  const body = `<input id="MainWebsiteURL" value="${VALUES.websiteUrl}"><input id="GlobalClickThroughPage" value="${VALUES.landingPage}">
    <input id="ClickAppend" value="source=aw&amp;utm_source=awin&amp;sv1=affiliate&amp;sv_campaign_id=!!!id!!!">
    <input type="checkbox" id="AppendAWC" checked><input type="checkbox" id="DeeplinkEnabled" checked><input type="checkbox" id="NoDomainDeeplink" checked><button class="btn btn-disabled" disabled>Save</button>`;
  const w = awin('/tracking-settings/us/awin/advertiser/123456/main-settings', body);
  const result = await fill(w, VALUES, true);
  assert.deepEqual([result.status, result.message], ['saved', 'Already up to date: nothing needed saving.']);
});

test('pages that come pre-filled are skipped, and the plugin is skipped for Access', async () => {
  assert.equal((await fill(awin('/awin/merchant/123456/settings/invite-user', '<input id="email">'))).status, 'skipped');
  assert.equal((await fill(awin('/provider/finance/fee-manager/en/123456', ''))).status, 'skipped');
  const plugin = await fill(awin('/advertiser-mastertag/us/awin/123456/plugins', ''), {...VALUES, platformOffer: 'Access'});
  assert.deepEqual([plugin.status, plugin.message], ['skipped', 'Skipped: not needed for Access.']);
});

// A dropdown built from plain elements, opened by a click, as on newer Awin pages.
const customDropdown = (label, options) => `<div class="field"><span class="field-title">${label}</span>
  <div class="ng-select" tabindex="0"><div class="ng-value">Choose</div></div>
  <ul class="ng-dropdown" hidden>${options.map(o => `<li role="option" class="ng-option">${o}</li>`).join('')}</ul></div>`;
const dropdownScript = `document.addEventListener('click', e => {
  const trigger = e.target.closest('.ng-select');
  if (trigger) { trigger.nextElementSibling.hidden = false; return; }
  const option = e.target.closest('.ng-option');
  if (option) { const list = option.parentElement; list.previousElementSibling.querySelector('.ng-value').textContent = option.textContent; list.hidden = true; }
});`;

test('plugin store: a single-line text box in the plugin menu takes the code, and the result says which box', async () => {
  const w = awin('/advertiser-mastertag/us/awin/123456/plugins', `
    <input type="text" placeholder="Search plugins" class="search">
    <a class="btn" id="add">Add Plugin</a>
    <form class="modal" id="menu" hidden><select><option>Choose…</option><option>R.O.EYE - Consent - SingleView</option></select>
      <label for="snippet">Custom code</label><input type="text" id="snippet"><button type="button" id="save">Save</button></form>`,
  `document.getElementById('add').addEventListener('click', () => { document.getElementById('menu').hidden = false; });`);
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.equal(w.document.getElementById('snippet').value, 'AWIN.Tracking.RoEye = AWIN.Tracking.RoEye || {};');
  assert.equal(w.document.querySelector('.search').value, '', 'the search box is left alone');
  assert.match(result.message, /Code typed into: single-line text box input#snippet "Custom code"\./);
});

// Commission groups as on Awin: a table with column headings and, once "Add Default Commission Group"
// is clicked, a row of six boxes: three left alone, then Transaction Type, Commission Type, Publisher Commission.
const box = (kind, options = []) => kind === 'text' ? '<input type="text">'
  : `<div class="ng-select" tabindex="0"><div class="ng-value">Choose</div></div><ul class="ng-dropdown" hidden>${options.map(o => `<li role="option" class="ng-option">${o}</li>`).join('')}</ul>`;
function commissionPage({headings = ['Name', 'Description', 'Group code', 'Transaction Type', 'Commission Type', 'Publisher Commission'], add = '<button type="button" id="add">Add Default Commission Group</button>', transaction = ['Sale', 'Lead'], grid = false, cost = null} = {}) {
  const cells = [box('text'), box('text'), box('text'), box('select', transaction), box('select', ['Fixed', 'Percentage']), box('text')];
  if (cost !== null) { headings = [...headings, cost]; cells.push(box('text')); }   // LATAM's Advertiser cost, right of Publisher Commission
  const table = grid
    ? `<div role="grid"><div role="row">${headings.map(h => `<div role="columnheader">${h}</div>`).join('')}</div><div role="row" id="new" hidden>${cells.map(c => `<div role="gridcell">${c}</div>`).join('')}</div></div>`
    : `<table><thead><tr>${headings.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody><tr id="new" hidden>${cells.map(c => `<td>${c}</td>`).join('')}</tr></tbody></table>`;
  return awin('/commission-manager/us/awin/merchant/123456/commission-groups', `${add}${table}<button type="button" onclick="window.saved = true">Save</button>`,
    `${dropdownScript} document.getElementById('add').addEventListener('click', e => { e.preventDefault(); document.getElementById('new').hidden = false; window.added = (window.added || 0) + 1; });`);
}
const rowValues = w => [...w.document.querySelectorAll('#new input[type="text"]')].map(i => i.value).concat([...w.document.querySelectorAll('#new .ng-value')].map(v => v.textContent));

test('commission groups: clicks Add Default Commission Group (even though the headings already show), then fills boxes 4, 5 and 6', async () => {
  const w = commissionPage();
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.equal(w.added, 1);
  assert.deepEqual(rowValues(w), ['', '', '', '7.5', 'Sale', 'Percentage'], 'boxes 1–3 left alone');
});

test('commission groups: works by position when the headings are named differently, in a grid made of divs, with a "+" link', async () => {
  const w = commissionPage({headings: ['A', 'B', 'C', 'Type', 'Kind', 'Rate'], grid: true, add: '<a href="#" id="add">+ Add Default Commission Group</a>'});
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual(rowValues(w), ['', '', '', '7.5', 'Sale', 'Percentage']);
});

test('a missing option stops the page with a clear message, and nothing is saved', async () => {
  const w = commissionPage({transaction: ['Lead']});
  const result = await fill(w, VALUES, true);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /"Transaction Type": option "Sale" didn't appear/);
  assert.match(result.diagnostics, /visible controls/);
  await tick(150);
  assert.equal(w.saved, undefined);
});

test('plugin store: dismisses the new-Awin prompt, adds the R.O.EYE plugin with its code line, saves in the plugin menu', async () => {
  const w = awin('/advertiser-mastertag/us/awin/123456/plugins', `
    <div class="prompt"><a class="button button--primary">Open Plugin Store in New Awin</a><button class="button button--ghost" onclick="this.parentElement.remove()">Stay here for now</button></div>
    <a class="btn btn-sm btn-icon" id="add">Add Plugin</a>
    <div class="modal" id="menu" hidden><select><option>Choose…</option><option>Google Tag</option><option>R.O.EYE - Consent - SingleView</option></select>
      <textarea></textarea><button type="button" id="save">Save</button></div>`,
  `document.getElementById('add').addEventListener('click', () => { document.getElementById('menu').hidden = false; });
   document.getElementById('save').addEventListener('click', () => { window.saved = true; });`);
  const result = await fill(w, VALUES, true);
  assert.equal(result.status, 'saving', result.message);
  assert.equal(w.document.querySelector('.prompt'), null);
  assert.equal(w.document.querySelector('#menu select').selectedOptions[0].text, 'R.O.EYE - Consent - SingleView');
  assert.equal(w.document.querySelector('#menu textarea').value, 'AWIN.Tracking.RoEye = AWIN.Tracking.RoEye || {};');
  await tick(150);
  assert.equal(w.saved, true);
});

test('plugin store: the code goes into a code editor (CodeMirror-style), and is retyped if the page redraws the form', async () => {
  const w = awin('/advertiser-mastertag/us/awin/123456/plugins', `
    <a class="btn btn-sm btn-icon" id="add">Add Plugin</a>
    <div class="modal" id="menu" hidden><select id="pick"><option>Choose…</option><option>R.O.EYE - Consent - SingleView</option></select>
      <div id="config"></div><button type="button" id="save">Save</button></div>`,
  `const draw = () => { document.getElementById('config').innerHTML = '<div class="CodeMirror"><textarea style="position:absolute"></textarea><div class="CodeMirror-code"></div></div>'; };
   document.addEventListener('input', e => { const cm = e.target.closest('.CodeMirror'); if (cm) cm.querySelector('.CodeMirror-code').textContent = e.target.value; });
   document.getElementById('add').addEventListener('click', () => { document.getElementById('menu').hidden = false; });
   // Choosing the plugin draws its settings, then redraws them once a little later (clearing what was typed).
   document.getElementById('pick').addEventListener('change', () => { draw(); setTimeout(draw, 1500); });`);
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.equal(w.document.querySelector('.CodeMirror-code').textContent, 'AWIN.Tracking.RoEye = AWIN.Tracking.RoEye || {};');
});

test('plugin store: the code goes into the box titled "Set-up", not another box in the menu', async () => {
  const w = awin('/advertiser-mastertag/us/awin/123456/plugins', `
    <a class="btn" id="add">Add Plugin</a>
    <div class="modal" id="menu" hidden><select><option>Choose…</option><option>R.O.EYE - Consent - SingleView</option></select>
      <div class="block"><h4>Set-up</h4><div class="CodeMirror"><textarea></textarea><div class="CodeMirror-code"></div></div></div>
      <div class="block"><h4>Notes</h4><textarea class="notes"></textarea></div>
      <button type="button">Save</button></div>`,
  `document.addEventListener('input', e => { const cm = e.target.closest('.CodeMirror'); if (cm) cm.querySelector('.CodeMirror-code').textContent = e.target.value; });
   document.getElementById('add').addEventListener('click', () => { document.getElementById('menu').hidden = false; });`);
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.equal(w.document.querySelector('.CodeMirror-code').textContent, 'AWIN.Tracking.RoEye = AWIN.Tracking.RoEye || {};');
  assert.equal(w.document.querySelector('.notes').value, '', 'the other box is left alone');
  assert.match(result.message, /Code typed into: "Set-up" CodeMirror editor/);
});

// A CodeMirror 5-style editor that ignores typing in a background tab (as on Awin): only its own
// setValue changes it. The page's side is simulated by running setEditorInPage in the page.
function unfocusedEditorPage() {
  const w = awin('/advertiser-mastertag/us/awin/123456/plugins', `
    <a class="btn" id="add">Add Plugin</a>
    <div class="modal" id="menu" hidden><select><option>Choose…</option><option>R.O.EYE - Consent - SingleView</option></select>
      <div class="block"><h4>Set-up</h4><div class="CodeMirror" id="cm"><textarea></textarea><div class="CodeMirror-code"></div></div></div>
      <button type="button">Save</button></div>`,
  `document.getElementById('add').addEventListener('click', () => { document.getElementById('menu').hidden = false; });
   const cm = document.getElementById('cm');
   cm.CodeMirror = { value: '', setValue(v) { this.value = v; cm.querySelector('.CodeMirror-code').textContent = v; }, save() {} };`);
  return w;
}

test('plugin store: when the code editor ignores typing, the code is set through the editor itself', async () => {
  const w = unfocusedEditorPage();
  const {context} = runner(() => ({ok: true}));
  const inPage = w.eval(`(${context.TCASetupRunner.setEditorInPage.toString()})`);
  const asked = [];
  w.chrome = {runtime: {sendMessage: async m => { asked.push(m.action); return inPage(m.code); }}};
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual(asked, ['tcaSetupSetEditor']);
  assert.equal(w.document.querySelector('.CodeMirror-code').textContent, 'AWIN.Tracking.RoEye = AWIN.Tracking.RoEye || {};');
  assert.equal(w.document.getElementById('cm').CodeMirror.value, 'AWIN.Tracking.RoEye = AWIN.Tracking.RoEye || {};');
  assert.equal(w.document.querySelector('[data-tca-code-target]'), null, 'the marker is removed afterwards');
  assert.match(result.message, /Code set through the editor \(CodeMirror\) in: "Set-up" CodeMirror editor/);
});

test('plugin store: if the editor can\'t be set either, the page stops before saving and says why', async () => {
  const w = unfocusedEditorPage();
  w.chrome = {runtime: {sendMessage: async () => ({error: 'no editor controls found'})}};
  const result = await fill(w, VALUES, true);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /The plugin code didn't stay in the "Set-up" CodeMirror editor/);
});

test('background: sets an editor from the page side only for Awin pages, in the page\'s own world', async () => {
  const {context} = runner(() => ({ok: true}));
  const listeners = [];
  const calls = [];
  const ctx = vm.createContext({console, setTimeout, clearTimeout, setInterval, clearInterval, URL});
  ctx.chrome = {runtime: {onMessage: {addListener: l => listeners.push(l)}}, scripting: {executeScript: async o => { calls.push(o); return [{result: {editor: 'CodeMirror'}}]; }}};
  vm.runInContext(read('setup/background.js'), ctx);
  const ask = (message, sender) => new Promise(resolve => { for (const l of listeners) if (l(message, sender, resolve) === true) return; resolve('unanswered'); });
  const ok = await ask({action: 'tcaSetupSetEditor', code: 'x'}, {tab: {id: 9}, frameId: 0, url: 'https://ui.awin.com/advertiser-mastertag/us/awin/1/plugins'});
  assert.deepEqual(plain(ok), {editor: 'CodeMirror'});
  assert.equal(calls[0].world, 'MAIN');
  assert.deepEqual(plain(calls[0].target), {tabId: 9, frameIds: [0]});
  assert.deepEqual(plain(calls[0].args), ['x']);
  const refused = await ask({action: 'tcaSetupSetEditor', code: 'x'}, {tab: {id: 9}, url: 'https://example.com/'});
  assert.deepEqual(plain(refused), {error: 'not an Awin page'});
  assert.equal(calls.length, 1);
  void context;
});

test('tracking tag settings: the dropdown offering "Conversion Tag and Image Pixel integrated" is set', async () => {
  const w = awin('/advertiser-mastertag/us/awin/123456/trackingtagsettings', `${customDropdown('Integration', ['Conversion Tag only', 'Conversion Tag and Image Pixel integrated'])}<button type="button">Save</button>`, dropdownScript);
  assert.equal((await fill(w)).status, 'filled');
  assert.equal(w.document.querySelector('.ng-value').textContent, 'Conversion Tag and Image Pixel integrated');
});

test('account details, mobile tracking and advertiser settings: the agreed fields only', async () => {
  let w = awin('/provider/merchant-settings/123456/account-details/network/awin', `<input type="checkbox" id="crossDevice">
    <input type="checkbox" id="ipTrackingEnabled"><input type="checkbox" id="referer_truncation_isDomainIncludeInvalid"><button id="tracking-masterdata-submit">Save</button>`);
  assert.equal((await fill(w)).status, 'filled');
  assert.deepEqual(['crossDevice', 'ipTrackingEnabled', 'referer_truncation_isDomainIncludeInvalid'].map(id => w.document.getElementById(id).checked), [false, true, true]);

  w = awin('/provider/merchant-settings/123456/mobile-tracking/network/awin', `
    <label><input type="radio" name="strategy" value="a" checked> Redirect solution<span>Tracking is not implemented on mobile site, however…</span></label>
    <label><input type="radio" name="strategy" value="b"> Tracking is implemented on mobile site<span>The advertiser…</span></label>
    <button id="updateChanges" type="submit">Update Changes</button>`);
  assert.equal((await fill(w)).status, 'filled');
  assert.equal(w.document.querySelector('input[name="strategy"]:checked').value, 'b');

  w = awin('/provider/migrated-advertiser-settings/123456', `
    <label for="a1">Approval of Publishers Joining</label><select id="a1"><option value="0">Manual Approval</option><option value="1">Auto Approval</option></select>
    <label for="d1">Validation Period Days</label><input type="number" id="d1" value="45">
    <label for="n1">Name</label><input id="n1" value="Fictional Ltd"><button id="migrated_advertiser_settings_save">Save</button>`);
  assert.equal((await fill(w)).status, 'filled');
  assert.deepEqual([w.document.getElementById('a1').value, w.document.getElementById('d1').value, w.document.getElementById('n1').value], ['1', '30', 'Fictional Ltd']);
  assert.equal((await w.TCASetupFill.verifyPage(VALUES)).status, 'saved');
});

const prejoin = rows => awin('/provider/pre-join-publishers', `<form id="list"><table>
  ${rows.map(id => `<tr><td><input type="checkbox" name="publishers[]"></td><td>${id}</td><td>Publisher name</td></tr>`).join('')}
  </table><button type="submit" class="btn" onclick="event.preventDefault(); window.submitted = (window.submitted || 0) + 1">Submit</button></form>`);

test('pre-join publishers: ticks exactly 45628 and 111 (not 1111) and submits their form', async () => {
  const w = prejoin(['1111', '45628', '111']);
  const result = await fill(w, VALUES, true);
  assert.equal(result.status, 'saving', result.message);
  assert.deepEqual([...w.document.querySelectorAll('input[type="checkbox"]')].map(b => b.checked), [false, true, true]);
  await tick(150);
  assert.equal(w.submitted, 1);
  assert.equal(w.document.querySelector('.switcher input').value, '', 'the account switcher is never touched');
});

test('pre-join publishers: none listed means probably already done; one missing is a failure', async () => {
  const done = await fill(prejoin(['999']));
  assert.deepEqual([done.status, done.message], ['skipped', 'Already pre-joined: publishers 45628 and 111 have no tick box.']);
  const one = await fill(prejoin(['45628']));
  assert.deepEqual([one.status, one.message], ['failed', 'Publisher 111 not found with a tick box.']);
});

test('after Save, an error on the page is reported as failed', async () => {
  const w = awin('/provider/pre-join-publishers', '<div class="alert alert-danger">Something went wrong, please try again</div>');
  const result = await w.TCASetupFill.verifyPage(VALUES);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /Something went wrong/);
});

// An ag-Grid like Awin's commission groups: headings with col-ids; cells only become editable after
// "Edit Commission Groups", and then open an editor on double-click: a popup list for the two
// dropdown columns, an inline box for Publisher Commission (Enter commits).
// dropdown: 'popup' (a list shows at once), 'picker' (ag-Grid's select editor: a dropdown field in the cell,
// its list shows only when clicked; Enter closes it unchanged), 'rich' (a popup with a search box, its
// options drawn a moment later). start: what the dropdown cells show first, e.g. {type: 'Fixed'}.
function agGridPage({add = false, rows = 1, commitKey = 'Enter', till = false, cost = false, dropdown = 'popup', start = {}} = {}) {
  const cols = [['name', 'Name'], ['desc', 'Description'], ['code', 'Group code'], ['txn', 'Transaction Type'], ['type', 'Commission Type'], ['rate', 'Publisher Commission']];
  if (cost) cols.push(['cost', 'Advertiser Cost']);
  const row = i => `<div class="ag-row" role="row" row-index="${i}">${cols.map(([id], c) => `<div class="ag-cell" role="gridcell" col-id="${id}" aria-colindex="${c + 1}">${id === 'name' ? 'Default' : start[id] || ''}</div>`).join('')}</div>`;
  return awin('/commission-manager/us/awin/merchant/123456/commission-groups', `
    ${add ? '<button type="button" class="btn btn-add" id="add">Add Default Commission Group</button>' : '<button type="button" class="btn btn-add" id="edit">Edit Commission Groups</button>'}
    <div class="ag-root-wrapper"><div class="ag-root">
      <div class="ag-header-row" role="row">${cols.map(([id, t]) => `<div class="ag-header-cell" role="columnheader" col-id="${id}"><span class="ag-header-cell-text">${t}</span></div>`).join('')}</div>
      <div class="ag-center-cols-container" id="body">${Array.from({length: add ? 0 : rows}, (_, i) => row(i)).join('')}</div>
    </div></div><button type="button" onclick="window.saved = true">Save</button>`,
  `window.editable = false; const options = {txn: ['Sale', 'Lead'], type: ['Fixed', 'Percentage']};
   const editBtn = document.getElementById('edit'); if (editBtn) editBtn.addEventListener('click', () => { window.editable = true; });
   const addBtn = document.getElementById('add'); if (addBtn) addBtn.addEventListener('click', () => { window.editable = true; document.getElementById('body').insertAdjacentHTML('beforeend', ${JSON.stringify(row(0))}); });
   const dropdown = ${JSON.stringify(dropdown)};
   const stopEdit = (cell, value) => { cell.classList.remove('ag-cell-inline-editing', 'ag-cell-popup-editing'); cell.textContent = value; document.querySelectorAll('.ag-popup').forEach(p => p.remove()); };
   const optionList = id => options[id].map(o => '<div class="ag-list-item ag-select-list-item" role="option"><span>' + o + '</span></div>').join('');
   // While a dropdown is open for editing, Enter closes it and keeps what it had.
   document.addEventListener('keydown', e => {
     const cell = e.target.closest && e.target.closest('.ag-cell.ag-cell-inline-editing, .ag-cell.ag-cell-popup-editing');
     if (cell && e.key === 'Enter' && cell.dataset.was !== undefined && dropdown !== 'popup') stopEdit(cell, cell.dataset.was);
   });
   document.addEventListener('dblclick', e => {
     const cell = e.target.closest('.ag-cell'); if (!cell || !window.editable) return;
     const id = cell.getAttribute('col-id');
     if (options[id] && dropdown === 'picker') {
       if (cell.classList.contains('ag-cell-inline-editing')) return;
       cell.dataset.was = cell.textContent;
       cell.classList.add('ag-cell-inline-editing');
       cell.innerHTML = '<div class="ag-cell-edit-wrapper"><div class="ag-cell-editor ag-select"><div class="ag-picker-field-wrapper" role="combobox" tabindex="0"><div class="ag-picker-field-display">' + cell.dataset.was + '</div></div></div></div>';
       cell.querySelector('.ag-picker-field-wrapper').addEventListener('click', () => {
         if (document.querySelector('.ag-popup')) return;
         document.body.insertAdjacentHTML('beforeend', '<div class="ag-popup"><div class="ag-select-list" role="listbox">' + optionList(id) + '</div></div>');
         document.querySelector('.ag-select-list').addEventListener('click', ev => { const item = ev.target.closest('.ag-list-item'); if (item) stopEdit(cell, item.textContent); });
       });
     } else if (options[id] && dropdown === 'rich') {
       if (cell.classList.contains('ag-cell-popup-editing')) return;
       cell.dataset.was = cell.textContent;
       cell.classList.add('ag-cell-popup-editing');
       document.body.insertAdjacentHTML('beforeend', '<div class="ag-popup"><div class="ag-popup-editor"><div class="ag-rich-select"><div class="ag-rich-select-value"><input type="text" class="ag-input-field-input"></div><div class="ag-rich-select-list"></div></div></div></div>');
       const list = document.querySelector('.ag-rich-select-list');
       setTimeout(() => { list.innerHTML = options[id].map(o => '<div class="ag-rich-select-row" role="option">' + o + '</div>').join(''); }, 300);
       list.addEventListener('click', ev => { const item = ev.target.closest('.ag-rich-select-row'); if (item) stopEdit(cell, item.textContent); });
     } else if (options[id]) {
       cell.classList.add('ag-cell-popup-editing');
       document.body.insertAdjacentHTML('beforeend', '<div class="ag-popup-editor">' + options[id].map(o => '<div class="ag-list-item">' + o + '</div>').join('') + '</div>');
       document.querySelector('.ag-popup-editor').addEventListener('click', ev => { const item = ev.target.closest('.ag-list-item'); if (!item) return; cell.textContent = item.textContent; cell.classList.remove('ag-cell-popup-editing'); ev.currentTarget.remove(); });
     } else if (id === 'rate' || id === 'cost') {
       cell.classList.add('ag-cell-inline-editing'); cell.innerHTML = '<input type="text" class="ag-input-field-input">';
       // Awin's box fills in from the right like a till: the digits typed, divided by 100, as a percentage.
       if (${till}) cell.querySelector('input').addEventListener('input', ev => { const d = ev.target.value.replace(/\D/g, ''); ev.target.value = d ? (d / 100).toFixed(2) + '%' : ''; });
       cell.querySelector('input').addEventListener('keydown', ev => { if (ev.key === ${JSON.stringify(commitKey)}) { const v = ev.target.value.replace(/%$/, ''); cell.classList.remove('ag-cell-inline-editing'); cell.textContent = v + '%'; } });
     }
   });`);
}
const agValues = w => ['txn', 'type', 'rate'].map(id => w.document.querySelector(`.ag-row .ag-cell[col-id="${id}"]`).textContent);

test('commission groups (ag-Grid): Edit Commission Groups, then each cell is opened, filled and committed', async () => {
  const w = agGridPage();
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual(agValues(w), ['Sale', 'Percentage', '7.50%']);
  assert.match(result.message, /Transaction Type set to "Sale", Commission Type set to "Percentage", Publisher commission set to "7\.5"/);
  assert.deepEqual([...w.document.querySelectorAll('.ag-cell')].slice(0, 3).map(c => c.textContent), ['Default', '', ''], 'the first three cells are left alone');
});

test('commission groups (ag-Grid): a row on Fixed / Lead is changed by double-clicking each cell and picking from its dropdown', async () => {
  for (const dropdown of ['picker', 'rich', 'popup']) {
    const w = agGridPage({dropdown, start: {txn: 'Lead', type: 'Fixed'}});
    const result = await fill(w);
    assert.equal(result.status, 'filled', `${dropdown}: ${result.message} ${result.diagnostics || ''}`);
    assert.deepEqual(agValues(w), ['Sale', 'Percentage', '7.50%'], dropdown);
    assert.match(result.message, /Transaction Type set to "Sale", Commission Type set to "Percentage"/, dropdown);
    assert.equal(w.document.querySelector('.ag-popup'), null, `${dropdown}: the dropdown is closed`);
    assert.equal(w.document.querySelector('.ag-cell-inline-editing, .ag-cell-popup-editing'), null, `${dropdown}: no cell left editing`);
  }
});

test('commission groups (ag-Grid): a dropdown without the wanted option says which options it has', async () => {
  const w = agGridPage({dropdown: 'picker', start: {type: 'Fixed'}});
  const result = await fill(w, {...VALUES, transactionType: 'Sale', commissionType: 'Tiered'});
  assert.equal(result.status, 'failed');
  assert.match(result.message, /"Commission Type": the dropdown has no "Tiered" option\. Options shown: Fixed, Percentage\./);
});

test('commission groups (ag-Grid): on a new programme, Add Default Commission Group adds the row that is filled', async () => {
  const w = agGridPage({add: true});
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual(agValues(w), ['Sale', 'Percentage', '7.50%']);
});

test('commission groups (ag-Grid): if the cells already show these values, there is nothing to save, and that is not a failure', async () => {
  const w = agGridPage();
  for (const [id, v] of [['txn', 'Sale'], ['type', 'Percentage'], ['rate', '7.50%']]) w.document.querySelector(`.ag-cell[col-id="${id}"]`).textContent = v;
  const result = await fill(w, VALUES, true);
  assert.deepEqual([result.status, result.message], ['skipped', 'Already set to these values: nothing to save.']);
});

test('tracking tag settings: no confirmation after Save, but no error either, counts as saved', async () => {
  const w = awin('/advertiser-mastertag/us/awin/123456/trackingtagsettings', '<p>Saved settings page</p>');
  assert.equal((await w.TCASetupFill.verifyPage(VALUES)).status, 'saved');
});

test('plugin store: no confirmation after Save, but no error either, counts as saved', async () => {
  const w = awin('/advertiser-mastertag/us/awin/123456/plugins', '<p>Plugins</p>');
  const result = await w.TCASetupFill.verifyPage(VALUES);
  assert.deepEqual([result.status, result.message], ['saved', 'Saved (this page shows no confirmation; no error was shown).']);
});

test('plugin store: an error shown after Save is still a failure', async () => {
  const w = awin('/advertiser-mastertag/us/awin/123456/plugins', '<div class="alert alert-danger">Plugin could not be added</div>');
  assert.equal((await w.TCASetupFill.verifyPage(VALUES)).status, 'failed');
});

test('commission groups (ag-Grid): a till-style number box (5 → 0.05%) is given 5.00 so it holds 5%', async () => {
  const w = agGridPage({till: true});
  const result = await fill(w, {...VALUES, publisherCommission: '5'});
  assert.equal(result.status, 'filled', result.message);
  assert.equal(agValues(w)[2], '5.00%');
  assert.match(result.message, /Publisher commission set to "5" \(Enter\)/);
});

test('commission groups (ag-Grid): if Enter doesn\'t finish the edit, Tab is tried', async () => {
  const w = agGridPage({commitKey: 'Tab'});
  const result = await fill(w);
  assert.equal(result.status, 'filled', result.message);
  assert.equal(agValues(w)[2], '7.50%');
  assert.match(result.message, /Publisher commission set to "7\.5" \(Tab\)/);
});

test('commission groups (ag-Grid): if no way of finishing the edit works, the report says what each try left', async () => {
  const w = agGridPage({commitKey: 'none'});
  Object.assign(w.TCASetupFill.T, {quietMax: 200});
  const result = await fill(w);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /"Publisher commission" doesn't show "7\.5"/);
  assert.match(result.diagnostics, /Publisher commission: Enter in input\.ag-input-field-input\[type=text\] \(box held "7\.50"\): cell shows ""; Tab in /);
});

test('Awin\'s OIDC sign-in callbacks count as sign-in pages, so the run waits for them', async () => {
  for (const path of ['/tracking-settings/en/awin/oidc', '/advertiser-mastertag/en/awin/oidc', '/backend/idpbackend/authorize']) {
    assert.equal((await fill(awin(path, ''))).status, 'signin', path);
  }
});

// ---------- Background runner ----------

function runner(answers) {
  const sent = [];
  const created = [];
  const context = vm.createContext({console, setTimeout, clearTimeout, setInterval, clearInterval, URL});
  const listeners = [];
  context.chrome = {
    runtime: {onMessage: {addListener: l => listeners.push(l)}},
    tabs: {
      create: async o => { const tab = {id: 100 + created.length, ...o}; created.push(tab); return tab; },
      get: async id => ({id, status: 'complete'}),
      group: async () => 1,
      reload: async id => { context.reloaded.push(id); },
      update: async (id, o) => { context.navigated.push([id, o]); return {id, ...o}; },
      sendMessage: async (tabId, m) => { sent.push([tabId, m.action, m.symbol || m.status || m.index]); return answers(tabId - 100, m); },
      onUpdated: {addListener: () => {}, removeListener: () => {}}
    },
    tabGroups: {update: async () => {}},
    notifications: {create: (id, o) => { context.notified = o; }}
  };
  context.usage = [];
  context.reloaded = [];
  context.navigated = [];
  context.TCAUsageWorker = {add: e => context.usage.push(e)};
  vm.runInContext('globalThis.TCAPages = { setupUrls: mid => Array.from({length: 10}, (_, i) => `https://ui.awin.com/page${i}/${mid}`) };', context);
  vm.runInContext(read('setup/background.js'), context);
  Object.assign(context.TCASetupRunner.T, {settle: 1, reloadStart: 5, answer: 50, retryWait: 1, reloadDelay: 1, signinWaits: 4});
  const start = (message, tab = 7) => new Promise(resolve => { for (const l of listeners) l(message, {tab: {id: tab}}, resolve); });
  return {context, sent, created, start, listeners};
}

test('runner: opens the 10 pages, does them one at a time, retries pre-join, carries on after a failure', async () => {
  let prejoinTries = 0;
  const {context, sent, created, start} = runner((index, m) => {
    if (m.action === 'tcaSetupMark') return {ok: true};
    if (m.action === 'tcaSetupFill') {
      if ([1, 6].includes(index)) return {status: 'skipped', message: 'Skipped.'};
      if (index === 2) return {status: 'failed', message: '"Transaction Type" not found on the page.'};
      return {status: 'saving', page: index === 9 ? 'prejoin' : `p${index}`};
    }
    if (m.action === 'tcaSetupVerify') {
      if (index === 9 && ++prejoinTries < 3) return {status: 'failed', message: 'The page shows an error'};
      return {status: 'saved', message: 'Saved.'};
    }
    return undefined;
  });
  assert.deepEqual(plain(await start({action: 'tcaSetupRun', mid: '123456', values: VALUES, save: true})), {ok: true});
  for (let i = 0; i < 200 && !context.notified; i++) await tick(10);
  assert.equal(created.length, 10);
  assert.deepEqual(plain(context.reloaded), [104], 'Tracking tag settings (page 5) is reloaded before filling, and only it');
  assert.ok(created.every(t => t.active === false), 'tabs open in the background');
  const order = sent.filter(([, action]) => action === 'tcaSetupFill').map(([tab]) => tab);
  assert.deepEqual(order, [100, 102, 103, 104, 105, 107, 108, 109, 109, 109], 'one page at a time; pre-filled pages not touched; pre-join tried 3 times');
  const progress = sent.filter(([, action]) => action === 'tcaSetupProgress');
  assert.ok(progress.length >= 21 && progress.every(([tab]) => tab === 7), 'progress (working + result per page, then done) goes to the record tab');
  const marks = sent.filter(([, action]) => action === 'tcaSetupMark').map(([tab, , symbol]) => [tab, symbol]);
  assert.deepEqual(marks.map(m => m[1]), ['✓', '⏭', '⚠', '✓', '✓', '✓', '⏭', '✓', '✓', '✓']);
  assert.match(context.notified.title, /Setup for MID 123456: needs a look/);
  assert.match(context.notified.message, /7 saved, 2 skipped, 1 need a look/);
  assert.match(context.notified.message, /Commission groups: "Transaction Type" not found/);
  assert.deepEqual(plain(context.usage), [{tool: 'New Implementation', action: 'setup', outcome: 'failed', reason: 'setup-page-failed', tc: 'Alex Mock-Person'}]);
});

test('runner: tabs open one at a time, and a page still on Awin\'s sign-in redirect is waited for', async () => {
  const signin = {2: 2, 3: 99};   // page 3 comes back after 2 sign-in answers; page 4 never does (needs a login)
  const openedBeforeFill = [];
  let created;
  const r = runner((index, m) => {
    if (m.action === 'tcaSetupFill') {
      openedBeforeFill.push([index, created.length]);
      if (signin[index] > 0) { signin[index]--; return {status: 'signin', message: 'Awin\'s sign-in page is showing.', login: index === 3}; }
      return {status: 'filled', message: 'Filled.'};
    }
    return {ok: true};
  });
  created = r.created;
  await r.start({action: 'tcaSetupRun', mid: '1', values: {...VALUES, platformOffer: 'Advanced'}, save: false});
  for (let i = 0; i < 300 && !r.context.notified; i++) await tick(10);
  assert.ok(openedBeforeFill.every(([index, n]) => n <= index + 2), 'never more than one page opened ahead of the one being filled');
  assert.equal(openedBeforeFill.filter(([index]) => index === 2).length, 3, 'asked again after each sign-in redirect');
  assert.match(r.context.notified.message, /Plugin store: Awin asked to sign in again in this tab/);
  assert.match(r.context.notified.message, /7 filled \(not saved\), 2 skipped, 1 need a look/);
});

test('runner: a page that never answers is given up on after the time limit, and the run carries on', async () => {
  const r = runner((index, m) => {
    if (m.action === 'tcaSetupFill') return index === 8 ? new Promise(() => {}) : {status: 'filled', message: 'Filled.'};
    return {ok: true};
  });
  r.context.TCASetupRunner.T.pageLimit = 50;
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: false});
  for (let i = 0; i < 300 && !r.context.notified; i++) await tick(10);
  assert.match(r.context.notified.message, /Advertiser settings: No result after 0 s\. If your Awin session has expired, sign in/);
  assert.equal(r.created.length, 10, 'the last page was still done');
});

test('runner: for Access, the Plugin store page is skipped without being touched', async () => {
  const asked = [];
  const r = runner((index, m) => { if (m.action === 'tcaSetupFill') { asked.push(index); return {status: 'filled', message: 'Filled.'}; } return {ok: true}; });
  await r.start({action: 'tcaSetupRun', mid: '1', values: {...VALUES, platformOffer: 'Access'}, save: false});
  for (let i = 0; i < 300 && !r.context.notified; i++) await tick(10);
  assert.deepEqual(asked, [0, 2, 4, 5, 7, 8, 9]);
  assert.match(r.context.notified.message, /7 filled \(not saved\), 3 skipped/);
});

test('runner: keeps the background script awake during a run, and stops afterwards', async () => {
  const r = runner((index, m) => (m.action === 'tcaSetupFill' ? new Promise(res => setTimeout(() => res({status: 'filled', message: 'Filled.'}), 30)) : {ok: true}));
  let pings = 0;
  r.context.chrome.runtime.getPlatformInfo = async () => { pings++; };
  r.context.TCASetupRunner.T.keepAlive = 20;
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: false});
  for (let i = 0; i < 300 && !r.context.notified; i++) await tick(10);
  const during = pings;
  await tick(100);
  assert.ok(during >= 3, `pinged ${during} times`);
  assert.equal(pings, during, 'no more pings after the run');
});

test('runner: Account details is checked again in the background: the tab isn\'t reloaded or brought forward', async () => {
  const {context, start} = runner((index, m) => {
    if (m.action === 'tcaSetupFill') return index === 5 ? {status: 'saving', page: 'account'} : {status: 'skipped', message: 'Skipped.'};
    if (m.action === 'tcaSetupVerify') return {status: 'saved', message: 'Saved and checked.', page: 'account'};
    if (m.action === 'tcaSetupRecheck') { assert.equal(m.url, 'https://ui.awin.com/page5/1'); return {saved: true}; }
    return {ok: true};
  });
  await start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: true});
  for (let i = 0; i < 300 && !context.notified; i++) await tick(10);
  assert.match(context.notified.message, /^1 saved/);
  assert.deepEqual([context.reloaded.filter(id => id === 105), context.navigated], [[], []]);
});

test('runner: if Strip path information didn\'t stick, Account details is opened afresh in the background, filled and saved again', async () => {
  let fills = 0, rechecks = 0;
  const {context, start} = runner((index, m) => {
    if (m.action === 'tcaSetupFill') { if (index !== 5) return {status: 'skipped', message: 'Skipped.'}; fills++; return {status: 'saving', page: 'account'}; }
    if (m.action === 'tcaSetupVerify') return context.navigated.length === 1 && fills === 1
      ? {status: 'unconfirmed', message: 'Saved, but the page doesn\'t show every value afterwards: check it.', page: 'account'}
      : {status: 'saved', message: 'Saved and checked.', page: 'account'};
    if (m.action === 'tcaSetupRecheck') return {saved: ++rechecks === 2};
    return {ok: true};
  });
  await start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: true});
  for (let i = 0; i < 300 && !context.notified; i++) await tick(10);
  assert.deepEqual([fills, rechecks], [2, 2]);
  assert.deepEqual(plain(context.navigated), [[105, {url: 'https://ui.awin.com/page5/1'}]], 'never made the active tab');
  assert.deepEqual(context.reloaded.filter(id => id === 105), []);
  assert.match(context.notified.message, /^1 saved/);
});

test('page: the background check reads the saved copy; only both boxes ticked counts, and errors or a sign-in page don\'t', async () => {
  const w = awin('/provider/merchant-settings/123456/account-details/network/awin', '<input type="checkbox" id="ipTrackingEnabled" checked><input type="checkbox" id="referer_truncation_isDomainIncludeInvalid" checked>');
  const says = async (text, ok = true) => { w.fetch = async () => ({ok, text: async () => text}); return (await w.TCASetupFill.recheck('https://ui.awin.com/x')).saved; };
  const page = strip => `<input type="checkbox" id="ipTrackingEnabled" checked="checked"><input type="checkbox" id="referer_truncation_isDomainIncludeInvalid" ${strip}>`;
  assert.equal(await says(page('checked')), true);
  assert.equal(await says(page('')), false, 'ticked on screen, not saved');
  assert.equal(await says(page('checked'), false), false);
  assert.equal(await says('<form><input type="password"></form>'), false);
  w.fetch = async () => { throw new Error('network'); };
  assert.equal((await w.TCASetupFill.recheck('https://ui.awin.com/x')).saved, false);
});

test('runner: Account details gives up after 3 tries and says so; other pages aren\'t reloaded or retried', async () => {
  let fills = 0;
  const {context, start} = runner((index, m) => {
    if (m.action === 'tcaSetupFill') { if (index === 5) fills++; return {status: 'saving', page: index === 5 ? 'account' : `p${index}`}; }
    if (m.action === 'tcaSetupVerify') return index === 5 ? {status: 'unconfirmed', message: 'Saved, but the page doesn\'t show every value afterwards: check it.'} : {status: 'unconfirmed', message: 'Unconfirmed.'};
    return {ok: true};
  });
  await start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: true});
  for (let i = 0; i < 300 && !context.notified; i++) await tick(10);
  assert.equal(fills, 3);
  assert.match(context.notified.message, /Account details: Saved, but the page doesn't show every value afterwards: check it\. \(tried 3 times\)/);
  assert.deepEqual(context.reloaded.filter(id => id !== 104), [], 'only Tracking tag settings is reloaded (before filling), as before');
});

test('runner: the tab group is named after the Signed Product, or "<MID> setup" without one', async () => {
  for (const [group, title] of [['Fictional Retailer UK - Access', 'Fictional Retailer UK - Access'], ['', '123456 setup'], [undefined, '123456 setup']]) {
    const {context, start} = runner(() => ({status: 'skipped', message: 'Skipped.'}));
    const titles = [];
    context.chrome.tabGroups.update = async (id, o) => { titles.push(o.title); };
    await start({action: 'tcaSetupRun', mid: '123456', values: VALUES, save: false, group});
    for (let i = 0; i < 300 && !context.notified; i++) await tick(10);
    assert.deepEqual(titles, [title]);
  }
});

test('runner: gives up on pre-join after 5 attempts and says so', async () => {
  const {context, start} = runner((index, m) => {
    if (m.action === 'tcaSetupFill') return index === 9 ? {status: 'saving', page: 'prejoin'} : {status: 'skipped', message: 'Skipped.'};
    if (m.action === 'tcaSetupVerify') return {status: 'failed', message: 'The page shows an error'};
    return {ok: true};
  });
  await start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: true});
  for (let i = 0; i < 200 && !context.notified; i++) await tick(10);
  assert.match(context.notified.message, /Pre-join publishers: The page shows an error \(tried 5 times\)/);
});

// ---------- The form on the Salesforce record ----------

async function record(chrome, scenario = 'success') {
  const path = 'dev/mock/lightning-record.html';
  const dom = await JSDOM.fromFile(fileURLToPath(new URL(path, root)), {url: new URL(`${path}?scenario=${scenario}`, root).href, runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true});
  await new Promise(resolve => dom.window.addEventListener('load', resolve));
  const {window} = dom;
  window.chrome = chrome;
  window.goTo = url => dom.reconfigure({url});   // the tests' way to move the page to another address
  for (const f of ['lock.js', 'fields.js', 'config.js', 'settings.js', 'templates.js', 'engine.js', 'setup/form.js']) window.eval(read(f));
  return window;
}
function fakeChrome(site = () => ({error: 'permission'}), session = () => ({signedIn: true})) {
  const chrome = {
    messages: [], local: {},
    runtime: {sendMessage: async m => { chrome.messages.push(m); return m.action === 'tcaReadSite' ? site(m) : m.action === 'tcaSetupCheckSession' ? session(m) : {ok: true}; }, onMessage: {addListener: l => { chrome.listener = l; }}},
    storage: {local: {get: async k => ({[k]: chrome.local[k]}), set: async o => Object.assign(chrome.local, o)}}
  };
  return chrome;
}
const formRoot = window => window.document.getElementById('tca-setup-form').shadowRoot;

test('form: 🚀 reads everything from the record and only asks about saving (Moonfill\'s own click doesn\'t run)', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  window.document.querySelector('button.mf-impl').click();
  await tick(30);
  assert.equal(window.moonfillNIClicks, undefined, "Moonfill's own click handler didn't run");
  const ui = formRoot(window);
  assert.equal(ui.querySelector('.backdrop').hidden, false);
  assert.equal(ui.querySelector('form.manual').hidden, true, 'no form to fill in');
  assert.equal(ui.querySelector('.warn').hidden, true, 'nothing missing from the record');
  assert.equal(ui.querySelector('.mid').textContent, 'MID 123456 · Access');
  assert.deepEqual([...ui.querySelectorAll('.ask .row button')].map(b => b.textContent), ['Just open the tabs', 'Cancel', 'Fill only', 'Run and save']);
  assert.equal(ui.querySelector('.session-text').textContent, 'Signed in to Awin ✓');
  assert.equal(ui.querySelector('.run').disabled, false);
  assert.deepEqual(plain(window.TCASetupForm.readRecord()), {missing: [], core: false, note: '', signedProduct: 'Fictional Retailer UK - Access', country: 'United Kingdom', latam: false, values: {
    websiteUrl: 'https://shop.example.com/', landingPage: 'https://shop.example.com/', platformOffer: 'Access',
    transactionType: 'Sale', commissionType: 'Percentage', publisherCommission: '5',
    approval: 'Manual Approval', validationDays: '30', assignedTc: 'Alex Mock-Person'}});
});

// Settings → Where the tools open → Sidebar: the box shows in Chrome's side panel (setup/panel.html) and
// keeps running in the record tab. The two talk through a port.
function sidebarChrome(panel = {ok: true}) {
  const chrome = fakeChrome();
  const send = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = m => (m.action === 'tcaSetupPanel' ? (chrome.messages.push(m), Promise.resolve(panel)) : send(m));
  chrome.runtime.onConnect = {addListener: l => { chrome.connect = l; }};
  chrome.storage.sync = {get: async () => ({tcaSettings: {setupView: 'sidebar'}})};
  chrome.storage.onChanged = {addListener: l => { chrome.changed = l; }};
  return chrome;
}
function portPair(name = 'tcaSetupPanel') {
  const make = () => {
    const p = {name, heard: [], gone: [], onMessage: {addListener: l => p.heard.push(l)}, onDisconnect: {addListener: l => p.gone.push(l)},
      postMessage: m => setTimeout(() => p.other.heard.forEach(l => l(plain(m)))), disconnect: () => p.other.gone.forEach(l => l())};
    return p;
  };
  const a = make(), b = make();
  a.other = b; b.other = a;
  return [a, b];
}
async function setupPanel(recordChrome) {
  const opened = [];
  const path = 'setup/panel.html';
  const dom = await JSDOM.fromFile(fileURLToPath(new URL(path, root)), {
    url: new URL(`${path}?tab=7`, root).href, runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true,
    beforeParse(w) {
      w.chrome = {runtime: {getManifest: () => ({version: '9.9.9'}), getURL: p => `chrome-extension://test/${p}`}, tabs: {
        connect: (tabId, o) => { const [mine, theirs] = portPair(o.name); recordChrome.connect(theirs); w.port = mine; return mine; },
        create: o => { opened.push(o.url); return Promise.resolve({}); }
      }};
      w.shut = w.close.bind(w);   // the real close, for the end of the test
      w.close = () => { w.closed = true; };
    }
  });
  await new Promise(resolve => dom.window.addEventListener('load', resolve));
  await tick(100);
  return {window: dom.window, ui: dom.window.document.getElementById('host').shadowRoot, opened};
}

test('form: with Sidebar, 🚀 asks for Chrome\'s side panel and keeps the box off the record page', async () => {
  const chrome = sidebarChrome();
  const window = await record(chrome);
  await tick();
  window.document.querySelector('button.mf-impl').click();
  await tick(30);
  const ui = formRoot(window);
  assert.ok(chrome.messages.some(m => m.action === 'tcaSetupPanel'), 'the side panel was asked for');
  assert.ok(ui.querySelector('.backdrop').classList.contains('remote'), 'not shown on the page');
  assert.equal(ui.querySelector('.dialog').getAttribute('aria-modal'), 'false');
  chrome.changed({tcaSettings: {newValue: {}}}, 'sync');   // back to the box on the settings page
  await window.TCASetupForm.open();
  assert.ok(!ui.querySelector('.backdrop').classList.contains('remote'), 'the box in the middle again');
  assert.equal(ui.querySelector('.dialog').getAttribute('aria-modal'), 'true');
  window.close();
});

test('form: with Sidebar, if Chrome won\'t open its side panel, the box docks on the right of the record', async () => {
  const chrome = sidebarChrome({ok: false, error: 'may only be called in response to a user gesture'});
  const window = await record(chrome);
  await tick();
  await window.TCASetupForm.open();
  await tick(30);
  const backdrop = formRoot(window).querySelector('.backdrop');
  assert.ok(!backdrop.classList.contains('remote'));
  assert.ok(backdrop.classList.contains('side'), 'docked on the right instead');
  assert.equal(backdrop.hidden, false);
  window.close();
});

test('side panel: shows the record tab\'s box, passes typing and clicks back, and Run starts the setup', async () => {
  const chrome = sidebarChrome();
  const window = await record(chrome);
  await tick();
  await window.TCASetupForm.open();
  const panel = await setupPanel(chrome);
  const ui = panel.ui;
  assert.equal(ui.querySelector('.dialog header').textContent, '🚀 New Implementation setup');
  // In the Internal Review panel's look: its own header with the version and Settings, the box as a card
  const page = panel.window.document;
  assert.match(page.querySelector('header h1').textContent, /🚀 New Implementation v9\.9\.9/);
  page.getElementById('opts').click();
  assert.equal(panel.opened.pop(), 'chrome-extension://test/autofill/options.html#setup');
  assert.ok(ui.querySelector('style').textContent.includes('.dialog > header { display: none; }'), 'the box\'s own title is left to the header');
  assert.equal(ui.querySelector('.mid').textContent, 'MID 123456 · Access');
  assert.equal(ui.querySelector('.session-text').textContent, 'Signed in to Awin ✓');
  // Enter the details by hand: the form opens in the panel; what's typed there reaches the record tab
  ui.querySelector('.manual-open').click();
  await tick(100);
  assert.equal(ui.querySelector('form.manual').hidden, false);
  const site = ui.querySelector('input[name="websiteUrl"]');
  assert.equal(site.value, 'https://shop.example.com/', 'filled in from the record');
  site.value = 'https://other.example.com/';
  site.dispatchEvent(new panel.window.Event('input', {bubbles: true}));
  await tick(100);
  assert.equal(formRoot(window).querySelector('input[name="websiteUrl"]').value, 'https://other.example.com/');
  ui.querySelector('.back').click();
  await tick(100);
  // Open Awin is opened from the panel itself (it needs the click)
  ui.querySelector('.signin').click();
  assert.deepEqual(panel.opened, ['https://ui.awin.com/']);
  ui.querySelector('.run').click();
  await tick(150);
  const run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  assert.ok(run, 'the run started from the panel');
  assert.equal(run.values.websiteUrl, 'https://shop.example.com/');
  assert.equal(ui.querySelector('.progress').hidden, false, 'the panel shows the progress');
  chrome.listener({action: 'tcaSetupProgress', index: 0, status: 'saved'});
  await tick(100);
  assert.equal(ui.querySelector('li[data-index="0"]').dataset.status, 'saved');
  assert.equal(ui.querySelector('.count').textContent, '1 / 10');
  panel.window.shut();
  window.close();
});

test('side panel: closing it during a run leaves the small box on the record; Hide in the panel closes it', async () => {
  const chrome = sidebarChrome();
  const window = await record(chrome);
  await tick();
  await window.TCASetupForm.open();
  let panel = await setupPanel(chrome);
  const first = panel.window;
  panel.ui.querySelector('.run').click();
  await tick(150);
  const page = formRoot(window);
  panel.window.port.disconnect();   // the TC closes Chrome's side panel
  await tick(700);
  assert.equal(page.querySelector('.backdrop').hidden, true);
  assert.equal(page.querySelector('.mini').hidden, false, 'the run goes on, shown in the small box');
  page.querySelector('.mini').click();   // brings the panel back
  assert.equal(chrome.messages.filter(m => m.action === 'tcaSetupPanel').length, 2);
  panel = await setupPanel(chrome);
  assert.equal(panel.ui.querySelector('.progress').hidden, false);
  panel.ui.querySelector('.close').click();   // Hide
  await tick(150);
  assert.equal(panel.window.closed, true, 'the side panel closes');
  assert.equal(page.querySelector('.mini').hidden, false);
  first.shut();
  panel.window.shut();
  window.close();
});

test('background: tcaSetupPanel opens Chrome\'s side panel on this record tab\'s setup (or says it couldn\'t)', async () => {
  const {context, listeners} = runner(() => ({}));
  const calls = [];
  let refuse = false;
  context.chrome.sidePanel = {
    setOptions: async o => { calls.push(['setOptions', o]); },
    open: o => { calls.push(['open', o]); return refuse ? Promise.reject(new Error('may only be called in response to a user gesture')) : Promise.resolve(); }
  };
  const ask = tab => new Promise(resolve => { for (const l of listeners) l({action: 'tcaSetupPanel'}, {tab}, resolve); });
  assert.deepEqual(plain(await ask({id: 7, windowId: 3})), {ok: true});
  assert.deepEqual(plain(calls), [['setOptions', {path: 'autofill/setup/panel.html?tab=7', enabled: true}], ['open', {windowId: 3}]]);
  refuse = true;
  const no = await ask({id: 7, windowId: 3});
  assert.equal(no.ok, false);
  assert.match(no.error, /user gesture/);
  delete context.chrome.sidePanel;
  assert.equal((await ask({id: 7, windowId: 3})).ok, false, 'no side panel in this browser');
});

test('form: Run and save starts the run with the record\'s values; Fill only starts it without saving', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome, 'advanced');
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  await tick(30);
  const run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  assert.equal(run.save, true);
  assert.equal(run.mid, '123456');
  assert.equal(run.values.platformOffer, 'Advanced');
  assert.equal(ui.querySelector('.progress').hidden, false);
  assert.equal(ui.querySelector('.ask').hidden, true);

  await window.TCASetupForm.open();
  ui.querySelector('.fill-only').click();
  await tick(30);
  assert.equal(chrome.messages.filter(m => m.action === 'tcaSetupRun').at(-1).save, false);
});

async function singleViewNote(ui) {
  for (let i = 0; i < 300; i++) {
    const text = ui.querySelector('.sv').textContent;
    if (/^[✓✎⚠]/.test(text)) return text;
    await tick(20);
  }
  throw new Error(`SingleView note never finished: "${ui.querySelector('.sv').textContent}"`);
}
const sv = (window, label) => window.mockRecord[`SV::${label}`];

test('form: for Advanced, Run and save sets and saves SingleView Setup on the record as the setup starts', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome, 'advanced');
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  const checklist = () => JSON.stringify(Object.entries(window.mockRecord).filter(([k]) => !k.startsWith('SV::')));
  const before = checklist();
  ui.querySelector('.run').click();
  const note = await singleViewNote(ui);
  assert.equal(note, '✓ SingleView Setup saved on the record (MasterTag Enabled, New).');
  assert.equal(sv(window, 'SingleView Setup Type'), 'MasterTag Enabled');
  assert.equal(sv(window, 'SingleView Integration Status'), 'New');
  assert.ok(chrome.messages.some(m => m.action === 'tcaSetupRun'), 'the setup pages still run');
  assert.equal(checklist(), before, 'nothing else on the record is changed');
});

test('form: for Advanced, Fill only fills SingleView Setup without saving it', async () => {
  const window = await record(fakeChrome(), 'advanced');
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.fill-only').click();
  assert.match(await singleViewNote(ui), /^✎ SingleView Setup filled on the record, not saved/);
  assert.ok(!sv(window, 'SingleView Setup Type'), 'nothing saved');
});

test('form: for Access, Run and save sets SingleView Setup Type to "SV not activated" and leaves the status alone', async () => {
  const window = await record(fakeChrome());
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  assert.equal(await singleViewNote(ui), '✓ SingleView Setup saved on the record (SV not activated).');
  assert.equal(sv(window, 'SingleView Setup Type'), 'SV not activated');
  assert.ok(!sv(window, 'SingleView Integration Status'), 'Integration Status left alone');
});

test('form: the run names its tab group after the record\'s Signed Product (none when it\'s empty), and a retry keeps it', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  await window.TCASetupForm.open();
  formRoot(window).querySelector('.fill-only').click();
  await tick(30);
  assert.equal(chrome.messages.find(m => m.action === 'tcaSetupRun').group, 'Fictional Retailer UK - Access');

  const empty = fakeChrome();
  const w2 = await record(empty, 'no-product');
  await w2.TCASetupForm.open();
  formRoot(w2).querySelector('.fill-only').click();
  await tick(30);
  assert.equal(empty.messages.find(m => m.action === 'tcaSetupRun').group, '');
});

test('form: a non-Percentage commission is left for the TC; a missing amount is flagged', async () => {
  const fixed = await record(fakeChrome(), 'fixed');
  const v = fixed.TCASetupForm.readRecord().values;
  assert.equal(v.commissionSkip, 'Commission type is "Fixed": set the commission group by hand');
  assert.equal(v.transactionType, undefined);
  const empty = await record(fakeChrome(), 'no-amount');
  assert.match(empty.TCASetupForm.readRecord().values.commissionProblem, /"Commission Amount" is empty on the record/);
});

test('form: the progress bar fills as pages finish; the red ✕ cancels; the end shows the summary', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  await tick(30);
  chrome.listener({action: 'tcaSetupProgress', index: 0, status: 'working'});
  assert.match(ui.querySelector('.current').textContent, /^Tracking settings…/);
  chrome.listener({action: 'tcaSetupProgress', index: 0, status: 'saved'});
  chrome.listener({action: 'tcaSetupProgress', index: 1, status: 'skipped', message: 'Skipped: comes pre-filled.'});
  assert.equal(ui.querySelector('.count').textContent, '2 / 10');
  assert.equal(ui.querySelector('.fill').style.width, '20%');
  const stop = ui.querySelector('.stop');
  assert.equal(stop.textContent, '✕');
  stop.click();
  await tick();
  assert.equal(chrome.messages.at(-1).action, 'tcaSetupCancel');
  assert.match(ui.querySelector('.current').textContent, /^Stopping…$/);
  chrome.listener({action: 'tcaSetupProgress', done: true, cancelled: true, summary: '1 saved, 1 skipped, 8 not started'});
  assert.equal(ui.querySelector('.current').textContent, 'Cancelled: 1 saved, 1 skipped, 8 not started.');
  assert.equal(ui.querySelector('.stop').hidden, true);
  assert.equal(ui.querySelector('.close').textContent, 'Close');
});

test('form: Hide leaves a small box above the panel; clicking it brings back the full box as it was', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  await tick(30);
  chrome.listener({action: 'tcaSetupProgress', index: 0, status: 'saved'});
  chrome.listener({action: 'tcaSetupProgress', index: 1, status: 'skipped', message: 'Skipped: comes pre-filled.'});
  chrome.listener({action: 'tcaSetupProgress', index: 2, status: 'working'});
  const mini = ui.querySelector('.mini');
  assert.equal(mini.hidden, true, 'not shown while the full box is open');

  ui.querySelector('.close').click();                       // Hide
  assert.equal(ui.querySelector('.backdrop').hidden, true);
  assert.equal(mini.hidden, false, 'the small box stays on screen');
  assert.match(mini.querySelector('.label').textContent, /Setup: Commission groups…/);
  assert.equal(mini.querySelector('.mini-count').textContent, '2 / 10');
  chrome.listener({action: 'tcaSetupProgress', index: 2, status: 'saved'});
  assert.equal(mini.querySelector('.mini-count').textContent, '3 / 10', 'it keeps updating');

  mini.click();                                             // back to the full box, as it was
  assert.equal(mini.hidden, true);
  assert.equal(ui.querySelector('.backdrop').hidden, false);
  assert.equal(ui.querySelector('.progress').hidden, false);
  assert.equal(ui.querySelector('.ask').hidden, true);
  assert.equal(ui.querySelector('.count').textContent, '3 / 10');
  assert.deepEqual([...ui.querySelectorAll('li')].slice(0, 3).map(li => li.dataset.status), ['saved', 'skipped', 'saved']);

  ui.querySelector('.close').click();
  for (let index = 3; index < 10; index++) chrome.listener({action: 'tcaSetupProgress', index, status: index === 6 ? 'skipped' : 'saved', message: index === 6 ? 'Skipped: comes pre-filled.' : 'Saved.'});
  chrome.listener({action: 'tcaSetupProgress', done: true, summary: '8 saved, 2 skipped', needsLook: 0});
  assert.equal(mini.hidden, false, 'the result stays until dismissed');
  assert.match(mini.querySelector('.label').textContent, /Setup finished: 8 saved, 2 skipped/);
  assert.equal(mini.querySelector('.mini-stop').hidden, true);
  mini.querySelector('.dismiss').click();
  assert.equal(mini.hidden, true);
  assert.equal(ui.querySelector('.backdrop').hidden, true, 'dismissing doesn\'t reopen the box');
  window.close();
});

test('form: the Awin logo rides at the front of both bars as a pixel fire, flickering while the setup runs, then still', async () => {
  const chrome = fakeChrome();
  chrome.runtime.getURL = path => `chrome-extension://test/${path}`;
  const window = await record(chrome);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  const logos = [...ui.querySelectorAll('.logo')];
  const src = () => logos.map(l => l.getAttribute('src').replace('chrome-extension://test/assets/', ''));
  assert.equal(logos.length, 2, 'one on the full box, one on the small box');
  assert.deepEqual(src(), ['awin-fire-still.png', 'awin-fire-still.png'], 'still before a run');
  ui.querySelector('.run').click();
  await tick(60);
  assert.deepEqual(src(), ['awin-fire.gif', 'awin-fire.gif'], 'flickering while it works');
  assert.deepEqual(logos.map(l => l.dataset.state), ['fire', 'fire']);
  for (let index = 0; index < 5; index++) chrome.listener({action: 'tcaSetupProgress', index, status: 'saved'});
  assert.match(logos[0].style.left, /50%/, 'at the front of the bar (5 of 10)');
  chrome.listener({action: 'tcaSetupProgress', done: true, summary: 'x', needsLook: 0});
  assert.deepEqual(src(), ['awin-fire-still.png', 'awin-fire-still.png'], 'still at the end');
  assert.equal(ui.querySelector('.runner'), null, 'the old pixel runner is gone');
  window.close();
});

async function peekRun(random, hide) {
  const chrome = fakeChrome();
  chrome.runtime.getURL = path => `chrome-extension://test/${path}`;
  const window = await record(chrome);
  window.Math.random = () => random;
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  await tick(30);
  if (hide) ui.querySelector('.close').click();
  for (let i = 0; i < 3; i++) chrome.listener({action: 'tcaSetupProgress', index: i, status: 'saved'});
  return {window, peek: ui.querySelector('.peek')};
}

test('form: the hidden guy peeks over the small box\'s bar about one run in 20, only while the box is hidden away', async () => {
  const seen = await peekRun(0, true);   // this run is the one (random < 1/20); he peeks after page 3
  assert.equal(seen.peek.hidden, false);
  assert.ok(seen.peek.classList.contains('up'));
  assert.equal(seen.peek.querySelector('img').getAttribute('src'), 'chrome-extension://test/assets/runner-peek.gif');
  assert.ok(seen.peek.closest('.mini'), 'only ever in the small box');
  seen.window.close();

  const full = await peekRun(0, false);  // the full box is open: he stays hidden
  assert.equal(full.peek.hidden, true);
  full.window.close();

  const usual = await peekRun(0.5, true); // most runs: no peek
  assert.equal(usual.peek.hidden, true);
  usual.window.close();
});

// A setup run that reports `updates`, then `done`. If pages didn't work, the summary is held until a
// retry (2026-12-08): with `anyway` (the default) the helper clicks Retry failed pages, the retried pages
// report the same again, and it clicks Post anyway?, so the summary is posted as before.
async function chatterRun({save = true, scenario = 'success', updates, done = {summary: '3 saved, 2 skipped, 5 not started', needsLook: 0}, hidden = false, cost = '', anyway = true} = {}) {
  const chrome = fakeChrome();
  const window = await record(chrome, scenario);
  if (hidden) Object.defineProperty(window.document, 'visibilityState', {value: 'hidden', configurable: true});
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.latam-cost').value = cost;
  ui.querySelector(save ? '.run' : '.fill-only').click();
  await tick(30);
  updates = updates || [
    {index: 0, status: 'saved', message: 'Saved and checked.'},
    {index: 1, status: 'skipped', message: 'Skipped: comes pre-filled.'},
    {index: 2, status: 'saved', message: 'Saved and checked.'},
    {index: 3, status: 'failed', message: 'The Add Plugin button wasn\'t found.', diagnostics: 'structure'},
    {index: 4, status: 'saved', message: 'Saved.'}
  ];
  for (const u of updates) chrome.listener({action: 'tcaSetupProgress', ...u});
  chrome.listener({action: 'tcaSetupProgress', done: true, ...done});
  await tick(30);
  // Implementation Status is marked first (a few hundred ms on the mock), then the summary is posted.
  // SingleView Setup is set on the record first (Access too), and the end of the run waits for it.
  const chatter = () => ui.querySelector('.chatter').textContent;
  const svBusy = () => /setting it/.test(ui.querySelector('.sv').textContent);
  const settled = () => !svBusy() && (/^[✓⚠]|come back/.test(chatter()) || (!chatter() && !ui.querySelector('.status').textContent));
  for (let i = 0; i < 300 && !settled(); i++) await tick(20);
  if (anyway && /hasn't been posted to Chatter yet/.test(chatter())) {
    ui.querySelector('.retry').click();
    for (let i = 0; i < 100 && !/^Retrying/.test(ui.querySelector('.current').textContent); i++) await tick(10);
    const only = chrome.messages.filter(m => m.action === 'tcaSetupRun').at(-1).only;
    for (const u of updates.filter(u => only.includes(u.index))) chrome.listener({action: 'tcaSetupProgress', ...u});
    chrome.listener({action: 'tcaSetupProgress', done: true, ...done});
    await tick(30);
    if (!ui.querySelector('.post-anyway').hidden) {
      ui.querySelector('.post-anyway').click();
      for (let i = 0; i < 300 && !/^✓|^⚠ The summary wasn't|come back|go back/.test(chatter()); i++) await tick(20);
    }
  }
  return {chrome, window, ui, posts: () => chrome.messages.filter(m => m.action === 'tcaSetupChatter')};
}

// The ten pages, all done: the summary is posted straight away.
const ALL_DONE = Array.from({length: 10}, (x, index) => index === 1 || index === 6
  ? {index, status: 'skipped', message: 'Skipped: opened only.'} : {index, status: 'saved', message: 'Saved and checked.'});

test('form: a run where every page worked posts its summary straight away', async () => {
  const {window, ui, posts} = await chatterRun({updates: ALL_DONE, done: {summary: '8 saved, 2 skipped', needsLook: 0}});
  assert.equal(posts().length, 1);
  assert.match(posts()[0].text, /^New Implementation setup for MID 123456 \(Access\)\n/);
  assert.match(posts()[0].text, /\nPages: 8 saved, 2 skipped\.\n/);
  assert.equal(ui.querySelector('.post-anyway').hidden, true);
  assert.equal(window.mockStatus(), 'Consultation');
  window.close();
});

test('form: when pages fail, nothing is posted until a retry; if they still fail, Post anyway? posts it', async () => {
  const failing = [...ALL_DONE.slice(0, 3), {index: 3, status: 'failed', message: 'The Add Plugin button wasn\'t found.'}, ...ALL_DONE.slice(4)];
  const {chrome, window, ui, posts} = await chatterRun({updates: failing, done: {summary: '7 saved, 2 skipped, 1 needs a look', needsLook: 1}, anyway: false});
  assert.equal(posts().length, 0, 'held');
  assert.match(ui.querySelector('.chatter').textContent, /Some pages didn't work, so the summary hasn't been posted to Chatter yet\. Click Retry failed pages/);
  assert.equal(ui.querySelector('.post-anyway').hidden, true, 'no Post anyway? before a retry');
  assert.equal(ui.querySelector('.retry').hidden, false);
  assert.equal(window.mockStatus(), 'Not Started', 'Implementation Status waits too');

  // The retry fails again: still nothing posted, and Post anyway? is offered.
  const again = async update => {
    ui.querySelector('.retry').click();
    for (let i = 0; i < 100 && !/^Retrying/.test(ui.querySelector('.current').textContent); i++) await tick(10);
    assert.deepEqual(plain(chrome.messages.filter(m => m.action === 'tcaSetupRun').at(-1).only), [3]);
    chrome.listener({action: 'tcaSetupProgress', ...update});
    chrome.listener({action: 'tcaSetupProgress', done: true});
    await tick(30);
  };
  await again(failing[3]);
  assert.equal(posts().length, 0);
  assert.match(ui.querySelector('.chatter').textContent, /still didn't work after the retry.*Post anyway\?/);
  assert.equal(ui.querySelector('.post-anyway').hidden, false);
  assert.equal(ui.querySelector('.post-anyway').textContent, 'Post anyway?');
  ui.querySelector('.post-anyway').click();
  for (let i = 0; i < 300 && !posts().length; i++) await tick(20);
  assert.equal(posts().length, 1);
  assert.match(posts()[0].text, /, after a retry\n/);
  assert.match(posts()[0].text, /\nNeeds a look: Plugin store/);
  assert.equal(ui.querySelector('.post-anyway').hidden, true);
  window.close();

  // A retry that gets every page working posts by itself.
  const fixed = await chatterRun({updates: failing, done: {needsLook: 1}, anyway: false});
  fixed.ui.querySelector('.retry').click();
  for (let i = 0; i < 100 && !/^Retrying/.test(fixed.ui.querySelector('.current').textContent); i++) await tick(10);
  fixed.chrome.listener({action: 'tcaSetupProgress', index: 3, status: 'saved', message: 'Saved and checked.'});
  fixed.chrome.listener({action: 'tcaSetupProgress', done: true});
  for (let i = 0; i < 300 && !fixed.posts().length; i++) await tick(20);
  assert.equal(fixed.posts().length, 1);
  assert.match(fixed.posts()[0].text, /, after a retry\n[\s\S]*\nPages: 8 saved, 2 skipped\.\n/);
  assert.equal(fixed.ui.querySelector('.post-anyway').hidden, true);
  fixed.window.close();
});

test('form: after Run and save, a summary of what was done is posted to the record\'s Chatter', async () => {
  const {window, ui, posts} = await chatterRun();
  assert.equal(posts().length, 1);
  const lines = posts()[0].text.split('\n');
  // Plain and short: the commission group and validation period first, then only what needs a look.
  assert.deepEqual(lines.slice(0, -1), [
    'New Implementation setup for MID 123456 (Access), after a retry',
    '',
    'Default commission group: Sale, Percentage, 5%',
    'Validation period: not set (Advertiser settings wasn\'t done)',
    '',
    'Pages: 3 saved, 1 skipped, 1 needs a look, 5 not started.',
    'Needs a look: Plugin store (The Add Plugin button wasn\'t found).',
    'Not started: Account details, Fee manager, Mobile tracking, Advertiser settings, Pre-join publishers.',
    'SingleView Setup: SV not activated.',
    'Implementation Status: Consultation (was Not Started).',
    ''
  ]);
  assert.match(lines.at(-1), /^Posted by /);
  assert.doesNotMatch(posts()[0].text, /[✓⚠⏭🚀]/u, 'no symbols');
  assert.doesNotMatch(posts()[0].text, /structure/, 'no diagnostics in Chatter');
  assert.equal(ui.querySelector('.chatter').textContent, '✓ Summary posted to the record\'s Chatter.');
  window.close();
});

test('form: no Chatter post after Fill only, or when nothing was saved', async () => {
  const fill = await chatterRun({save: false, updates: [{index: 0, status: 'filled', message: 'Filled, not saved.'}]});
  assert.equal(fill.posts().length, 0);
  fill.window.close();
  const none = await chatterRun({updates: [{index: 0, status: 'failed', message: 'Nope.'}], done: {summary: '1 need a look', needsLook: 1}});
  assert.equal(none.posts().length, 0);
  none.window.close();
});

test('form: after Run and save, Implementation Status goes from Not Started to Consultation on the record\'s status path', async () => {
  const {window, ui, posts} = await chatterRun();
  assert.equal(window.mockStatus(), 'Consultation');
  assert.equal(ui.querySelector('.status').textContent, '✓ Implementation Status changed from Not Started to Consultation.');
  assert.match(posts()[0].text, /\nImplementation Status: Consultation \(was Not Started\)\.\n/);
  window.close();
});

test('form: Implementation Status is left alone after Fill only, a cancelled run, or when it isn\'t Not Started', async () => {
  const fill = await chatterRun({save: false, updates: [{index: 0, status: 'filled', message: 'Filled, not saved.'}]});
  assert.equal(fill.window.mockStatus(), 'Not Started');
  assert.equal(fill.ui.querySelector('.status').textContent, '');
  fill.window.close();

  const cancelled = await chatterRun({done: {summary: '3 saved', cancelled: true}});
  assert.equal(cancelled.window.mockStatus(), 'Not Started');
  assert.equal(cancelled.posts().length, 1, 'the summary is still posted');
  assert.doesNotMatch(cancelled.posts()[0].text, /Implementation Status/);
  cancelled.window.close();

  const already = await chatterRun({scenario: 'consultation'});
  assert.equal(already.window.mockStatus(), 'Consultation');
  assert.equal(already.ui.querySelector('.status').textContent, '✓ Implementation Status is already Consultation.');
  assert.match(already.posts()[0].text, /Implementation Status: Consultation, left as it was\./);
  already.window.close();
});

test('form: with no status path on the record, the setup says to mark Consultation by hand, and still posts its summary', async () => {
  const {window, ui, posts} = await chatterRun({scenario: 'no-path'});
  assert.match(ui.querySelector('.status').textContent, /^⚠ Implementation Status wasn't changed: the status path wasn't found on the record\. Mark Consultation on the status path at the top of the record by hand\.$/);
  assert.equal(posts().length, 1);
  assert.match(posts()[0].text, /Implementation Status: not changed \(the status path wasn't found on the record\)\./);
  window.close();
});

test('form: with the record tab in the background, the summary waits and is posted when the TC comes back', async () => {
  const {window, ui, posts} = await chatterRun({hidden: true});
  assert.equal(posts().length, 0);
  assert.match(ui.querySelector('.chatter').textContent, /will be posted .*, and Implementation Status set to Consultation, when you come back to this tab/);
  assert.equal(window.mockStatus(), 'Not Started');
  Object.defineProperty(window.document, 'visibilityState', {value: 'visible', configurable: true});
  window.document.dispatchEvent(new window.Event('visibilitychange'));
  for (let i = 0; i < 100 && !posts().length; i++) await tick(20);
  assert.equal(posts().length, 1);
  assert.equal(window.mockStatus(), 'Consultation');
  window.close();
});

test('background: the summary is handed to Moonfill\'s Chatter code in the record tab that asked', async () => {
  const listeners = [];
  const sent = [];
  const ctx = vm.createContext({console, setTimeout, clearTimeout, setInterval, clearInterval, URL});
  ctx.chrome = {runtime: {onMessage: {addListener: l => listeners.push(l)}}, tabs: {sendMessage: async (tabId, m) => { sent.push([tabId, m]); return {ok: true}; }}};
  vm.runInContext(read('setup/background.js'), ctx);
  const ask = (message, sender) => new Promise(resolve => { for (const l of listeners) if (l(message, sender, resolve) === true) return; resolve('unanswered'); });
  const answer = await ask({action: 'tcaSetupChatter', text: 'hello', recordId: 'a0X1'}, {tab: {id: 42}});
  assert.deepEqual(plain(answer), {ok: true});
  assert.equal(sent[0][0], 42);
  assert.deepEqual(plain(sent[0][1]), {action: 'moonfillPost', text: 'hello', recordId: 'a0X1', share: true, fast: false, activated: false});
  assert.deepEqual(plain(await ask({action: 'tcaSetupChatter', text: 'x'}, {})), {ok: false, error: 'no record tab or text'});
});

test('form: the small box\'s ✕ cancels the run', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  await tick(30);
  ui.querySelector('.close').click();
  ui.querySelector('.mini-stop').click();
  await tick();
  assert.equal(chrome.messages.at(-1).action, 'tcaSetupCancel');
  assert.match(ui.querySelector('.mini .label').textContent, /Stopping…/);
  assert.equal(ui.querySelector('.backdrop').hidden, true, 'cancelling from the small box doesn\'t reopen the full one');
  window.close();
});

test('form: signed out of Awin, the run can\'t start; Check again unlocks it once signed in', async () => {
  let signedIn = false;
  const chrome = fakeChrome(undefined, () => ({signedIn}));
  const window = await record(chrome);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  assert.match(ui.querySelector('.session-text').textContent, /not signed in to Awin/);
  assert.equal(ui.querySelector('.session-actions').hidden, false);
  assert.equal(ui.querySelector('.run').disabled, true);
  assert.equal(ui.querySelector('.fill-only').disabled, true);
  signedIn = true;
  ui.querySelector('.recheck').click();
  await tick(30);
  assert.equal(ui.querySelector('.session-text').textContent, 'Signed in to Awin ✓');
  assert.equal(ui.querySelector('.run').disabled, false);
  assert.equal(chrome.messages.filter(m => m.action === 'tcaSetupCheckSession').length, 2);
});

test('form: if the sign-in can\'t be checked, the run is still allowed and says so', async () => {
  const window = await record(fakeChrome(undefined, () => ({signedIn: null, detail: 'Failed to fetch'})));
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  assert.match(ui.querySelector('.session-text').textContent, /Couldn't check the Awin sign-in \(Failed to fetch\)/);
  assert.equal(ui.querySelector('.run').disabled, false);
});

test('form: a missing marketing checklist value is warned about, with the details-by-hand form as a way round', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome, 'no-amount');
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  assert.equal(ui.querySelector('.warn').hidden, false);
  assert.match(ui.querySelector('.warn-text').textContent, /missing details the setup needs:\n• Commission Amount\nThe pages that need them will be flagged, or enter them by hand\./);
  assert.equal(ui.querySelector('.run').disabled, false, 'other pages can still run');

  ui.querySelector('.manual-open').click();
  const f = ui.querySelector('form.manual').elements;
  assert.equal(ui.querySelector('form.manual').hidden, false);
  assert.deepEqual([f.websiteUrl.value, f.landingPage.value, f.platformOffer.value, f.approval.value, f.validationDays.value], ['https://shop.example.com/', 'https://shop.example.com/', 'Access', 'Manual Approval', '30'], 'what the record had is filled in');
  ui.querySelector('.manual-run').click();
  await tick();
  assert.match(ui.querySelector('.manual-error').textContent, /Please fill in: Transaction Type, Commission Type, Publisher commission/);
  f.transactionType.value = 'Lead'; f.commissionType.value = 'Fixed'; f.publisherCommission.value = '£2.50';
  ui.querySelector('.manual-run').click();
  await tick(30);
  const run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  assert.equal(run.save, true);
  assert.deepEqual([run.values.transactionType, run.values.commissionType, run.values.publisherCommission, run.values.commissionProblem], ['Lead', 'Fixed', '2.50', undefined]);
  assert.equal(ui.querySelector('.progress').hidden, false);
});

test('form: without a Landing Page URL or Platform Offer, only the details-by-hand form can run it', async () => {
  const window = await record(fakeChrome(), 'no-landing');
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  assert.match(ui.querySelector('.warn-text').textContent, /• Landing Page URL\n• Platform Offer[\s\S]*can run with them entered by hand/);
  assert.equal(ui.querySelector('.run').disabled, true);
  assert.equal(ui.querySelector('.manual-open').disabled, false);
  ui.querySelector('.manual-open').click();
  assert.equal(ui.querySelector('.manual-run').disabled, false);
  ui.querySelector('.back').click();
  assert.equal(ui.querySelector('.ask').hidden, false);
});

test('form: a non-Percentage commission type is mentioned, with the by-hand form offered', async () => {
  const window = await record(fakeChrome(), 'fixed');
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  assert.equal(ui.querySelector('.warn').hidden, false);
  assert.match(ui.querySelector('.warn-text').textContent, /Commission type is "Fixed", so the commission group will be left for you \(or enter it by hand\)\./);
  assert.equal(ui.querySelector('.run').disabled, false);
});

test('background: the Awin sign-in check reads where a classic page ends up', async () => {
  const run = async answer => {
    const ctx = vm.createContext({console, setTimeout, clearTimeout, setInterval, clearInterval, URL});
    ctx.chrome = {runtime: {onMessage: {addListener: () => {}}}};
    ctx.fetch = async (url, o) => { ctx.asked = [url, o.credentials]; if (answer instanceof Error) throw answer; return answer; };
    vm.runInContext(read('setup/background.js'), ctx);
    return {result: plain(await ctx.TCASetupRunner.checkSession('123456')), asked: plain(ctx.asked)};
  };
  const ok = await run({ok: true, status: 200, url: 'https://ui.awin.com/provider/migrated-advertiser-settings/123456'});
  assert.deepEqual(ok.result, {signedIn: true});
  assert.deepEqual(ok.asked, ['https://ui.awin.com/provider/migrated-advertiser-settings/123456', 'include']);
  assert.equal((await run({ok: true, status: 200, url: 'https://ui.awin.com/idp/en/awin/login/prelogin'})).result.signedIn, false);
  assert.equal((await run({ok: true, status: 200, url: 'https://id.awin.com/authorize?x'})).result.signedIn, false);
  assert.deepEqual((await run(new Error('Failed to fetch'))).result, {signedIn: null, detail: 'Failed to fetch'});
});

test('form: a MID of 0, or a record without a Landing Page URL, can\'t be run', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  window.document.querySelector('a[href*="ui.awin.com/dashboard/awin/advertiser/"]').setAttribute('href', 'https://ui.awin.com/dashboard/awin/advertiser/0');
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  assert.match(ui.querySelector('.error').textContent, /hasn't been created in Awin yet \(the MID is 0\)/);
  assert.equal(ui.querySelector('.run').disabled, true);
  assert.equal(ui.querySelector('.fill-only').disabled, true);
  assert.equal(ui.querySelector('.tabs-only').disabled, true);
  ui.querySelector('.run').click();
  await tick();
  assert.equal(chrome.messages.filter(m => m.action === 'tcaSetupRun').length, 0);

  const noLanding = await record(fakeChrome(), 'no-landing');
  await noLanding.TCASetupForm.open();
  assert.match(formRoot(noLanding).querySelector('.warn-text').textContent, /Landing Page URL[\s\S]*Platform Offer/);
  assert.equal(formRoot(noLanding).querySelector('.run').disabled, true);

  const {start, created} = runner(() => ({ok: true}));
  assert.deepEqual(plain(await start({action: 'tcaSetupRun', mid: '0', values: VALUES})), {ok: false, error: "the MID is 0: the advertiser hasn't been created in Awin yet."});
  assert.equal(created.length, 0, 'no tabs opened');
});

test('form: Shopify stores get their myshopify address as the Website URL (from the store\'s meta.json)', async () => {
  const asked = [];
  const chrome = fakeChrome(m => {
    asked.push(m.url);
    return /\/meta\.json$/.test(m.url)
      ? {ok: true, status: 200, text: 'content-type: application/json\n{"id":1,"name":"Fictional","myshopify_domain":"fictional-shop.myshopify.com"}'}
      : {ok: true, status: 200, text: '<link href="https://cdn.shopify.com/s/files/x.css">'};
  });
  const window = await record(chrome);
  await window.TCASetupForm.open();
  formRoot(window).querySelector('.run').click();
  await tick(50);
  const run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  assert.equal(run.values.websiteUrl, 'https://fictional-shop.myshopify.com');
  assert.equal(run.values.landingPage, 'https://shop.example.com/');
  assert.ok(asked.includes('https://shop.example.com/meta.json'), JSON.stringify(asked));
});

test('form: a site that isn\'t Shopify is never asked for meta.json; a Shopify store without one keeps the Landing Page URL', async () => {
  let asked = [];
  let chrome = fakeChrome(m => { asked.push(m.url); return {ok: true, status: 200, text: '<script src="/wp-content/plugins/woocommerce/x.js"></script> woocommerce'}; });
  let window = await record(chrome);
  await window.TCASetupForm.open();
  formRoot(window).querySelector('.run').click();
  await tick(50);
  assert.ok(!asked.some(u => /meta\.json/.test(u)), JSON.stringify(asked));
  window.close();
  asked = [];
  chrome = fakeChrome(m => { asked.push(m.url); return /meta\.json$/.test(m.url) ? {ok: false, status: 404, text: ''} : {ok: true, status: 200, text: 'cdn.shopify.com'}; });
  window = await record(chrome);
  await window.TCASetupForm.open();
  formRoot(window).querySelector('.run').click();
  await tick(50);
  const run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  assert.equal(run.values.websiteUrl, 'https://shop.example.com/');
  window.close();
});

test('form: Just open the tabs is Moonfill\'s old behaviour, with the group named after the Signed Product', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  await window.TCASetupForm.open();
  formRoot(window).querySelector('.tabs-only').click();
  await tick();
  assert.deepEqual(plain(chrome.messages.at(-1)), {action: 'openSetupTabs', mid: '123456', group: 'Fictional Retailer UK - Access'});
});

// ---------- Advertiser settings (page 9) and commission rules ----------

const advertiserPage = days => awin('/provider/migrated-advertiser-settings/123456', `
  <label for="a1">Approval of Publishers Joining</label><select id="a1"><option value="0">Manual Approval</option><option value="1" selected>Auto Approval</option></select>
  <label for="d1">Validation Period Days</label><input type="number" id="d1" value="${days}"><button id="migrated_advertiser_settings_save">Save</button>`);

test('advertiser settings: Manual Approval always; Validation Period Days from the record\'s Auto validation period', async () => {
  const w = advertiserPage('45');
  const result = await fill(w, {...VALUES, platformOffer: 'Advanced', approval: 'Manual Approval', validationDays: '30'});
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual([w.document.getElementById('a1').value, w.document.getElementById('d1').value], ['0', '30']);
});

test('advertiser settings, Access: a set Validation Period Days is left; empty or -1 becomes the period + 7', async () => {
  const access = {...VALUES, platformOffer: 'Access', approval: 'Manual Approval', validationDays: '30'};
  let w = advertiserPage('60');
  let result = await fill(w, access);
  assert.equal(w.document.getElementById('d1').value, '60');
  assert.match(result.message, /already set \(60\): left as it is/);
  assert.equal(w.document.getElementById('a1').value, '0', 'approval still set to Manual');
  for (const unset of ['', '-1']) {
    w = advertiserPage(unset);
    result = await fill(w, access);
    assert.equal(w.document.getElementById('d1').value, '37', `"${unset}" → 30 + 7`);
    assert.match(result.message, /was empty: set to 30 \+ 7 = 37/);
    assert.equal((await w.TCASetupFill.verifyPage(access)).status, 'saved');
  }
});

test('runner: a non-Percentage commission skips page 3 without touching it; a missing amount flags it', async () => {
  const asked = [];
  const r = runner((index, m) => { if (m.action === 'tcaSetupFill') { asked.push(index); return {status: 'filled', message: 'Filled.'}; } return {ok: true}; });
  const values = {...VALUES, platformOffer: 'Advanced', transactionType: undefined, commissionSkip: 'Commission type is "Fixed": set the commission group by hand'};
  await r.start({action: 'tcaSetupRun', mid: '1', values, save: false});
  for (let i = 0; i < 300 && !r.context.notified; i++) await tick(10);
  assert.ok(!asked.includes(2));
  assert.match(r.context.notified.message, /3 skipped/);

  const r2 = runner((index, m) => (m.action === 'tcaSetupFill' ? {status: 'filled', message: 'Filled.'} : {ok: true}));
  await r2.start({action: 'tcaSetupRun', mid: '1', values: {...VALUES, commissionProblem: '"Commission Amount" is empty on the record, so the commission group wasn\'t set.'}, save: false});
  for (let i = 0; i < 300 && !r2.context.notified; i++) await tick(10);
  assert.match(r2.context.notified.message, /Commission groups: "Commission Amount" is empty on the record/);
});

test('runner: ✕ stops at once, partway through a page: the page is told to stop, and nothing more is sent or opened', async () => {
  const r = fullRunner((index, m) => {
    if (m.action === 'tcaSetupFill' && index === 2) { setTimeout(() => r.start({action: 'tcaSetupCancel'}), 5); return new Promise(() => {}); }   // never finishes
    if (m.action === 'tcaSetupStop') return {ok: true, saved: false, saveStopped: false};
    return m.action === 'tcaSetupFill' ? {status: 'filled', message: 'Filled.'} : {ok: true};
  });
  await r.start({action: 'tcaSetupRun', mid: '1', values: {...VALUES, platformOffer: 'Advanced'}, save: true});
  const from = Date.now();
  const notified = await r.done();
  assert.ok(Date.now() - from < 1500, 'didn\'t wait for the page');
  assert.match(notified.title, /cancelled/);
  assert.match(notified.message, /1 filled \(not saved\), 1 skipped, 1 need a look, 7 not started.*Commission groups: Stopped partway: this page wasn't saved\./);
  assert.ok(r.created.length <= 4, 'nothing opened beyond the one page ahead');
  const [messages, opened] = [r.full.length, r.created.length];
  await tick(150);
  assert.deepEqual([r.full.length, r.created.length], [messages, opened], 'nothing happens afterwards');
  assert.equal(r.full.filter(m => m.action === 'tcaSetupStop').length, 1);
  assert.equal(r.context.usage.at(-1).reason, 'setup-cancelled');
});

test('runner: ✕ after Save was clicked says to check the page; ✕ while a page loads leaves it not started', async () => {
  for (const [saveStopped, says] of [[false, /Stopped after Save was clicked, before it was checked/], [true, /Stopped partway: this page wasn't saved/]]) {
    const r = fullRunner((index, m) => {
      if (m.action === 'tcaSetupFill') { setTimeout(() => r.start({action: 'tcaSetupCancel'}), 20); return {status: 'saving', page: 'tracking'}; }
      return m.action === 'tcaSetupStop' ? {ok: true, saved: false, saveStopped} : {ok: true};
    });
    r.context.TCASetupRunner.T.reloadStart = 100000;
    await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: true});
    assert.match((await r.done()).message, says);
    assert.ok(!r.full.some(m => m.action === 'tcaSetupVerify'));
  }
  const r = fullRunner(() => ({ok: true}));
  r.context.TCASetupRunner.T.settle = 100000;
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: true});
  await tick(20);
  await r.start({action: 'tcaSetupCancel'});
  assert.match((await r.done()).message, /^10 not started/);
  assert.ok(!r.full.some(m => m.action === 'tcaSetupFill' || m.action === 'tcaSetupStop'));
});

test('runner: ✕ stops a retry, and only the run of the record it was clicked on; a new run then works', async () => {
  let tries = 0;
  const r = fullRunner((index, m) => {
    if (m.action === 'tcaSetupFill') return index === 9 ? {status: 'saving', page: 'prejoin'} : {status: 'skipped', message: 'Skipped.'};
    if (m.action === 'tcaSetupVerify') { if (++tries === 2) setTimeout(() => r.start({action: 'tcaSetupCancel'}), 10); return {status: 'failed', message: 'The page shows an error'}; }
    return {ok: true};
  });
  r.context.TCASetupRunner.T.retryWait = 60;
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: true});
  assert.match((await r.done()).title, /cancelled/);
  assert.equal(tries, 2, 'not tried again');
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: true, only: [0]});
  const again = await r.done();
  assert.match(again.title, /done/);
  assert.match(again.message, /1 skipped/);

  const other = runner((index, m) => (m.action === 'tcaSetupFill' ? {status: 'filled', message: 'Filled.'} : {ok: true}));
  await other.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: false});
  await other.start({action: 'tcaSetupCancel'}, 8);   // another record's tab
  for (let i = 0; i < 300 && !other.context.notified; i++) await tick(10);
  assert.match(other.context.notified.title, /done/);
});

test('page: stopped while filling, nothing more is typed or saved; a Save about to be clicked isn\'t; a new fill works', async () => {
  const body = `<input id="MainWebsiteURL"><input id="GlobalClickThroughPage"><input id="ClickAppend"><input type="checkbox" id="AppendAWC">
    <input type="checkbox" id="DeeplinkEnabled"><input type="checkbox" id="NoDomainDeeplink"><button id="save">Save</button>`;
  const script = 'window.saved = 0; document.getElementById("save").addEventListener("click", () => { window.saved++; });';
  const path = '/tracking-settings/us/awin/advertiser/123456/main-settings';

  // while the page is still settling: nothing is typed at all
  let w = awin(path, body, script);
  let going = fill(w, VALUES, true);
  await tick(5);
  assert.deepEqual(plain(w.TCASetupFill.stopFill()), {ok: true, saved: false, saveStopped: false});
  assert.equal((await going).status, 'cancelled');
  assert.equal(w.document.getElementById('MainWebsiteURL').value, '');

  // after Save was decided on, before its click
  w = awin(path, body, script);
  assert.equal((await fill(w, VALUES, true)).status, 'saving');
  assert.deepEqual(plain(w.TCASetupFill.stopFill()), {ok: true, saved: false, saveStopped: true});
  await tick(200);
  assert.equal(w.saved, 0, 'Save not clicked');

  // a fill straight after a stop waits for the stopped one, then works
  w = awin(path, body, script);
  going = fill(w, VALUES, true);
  await tick(5);
  w.TCASetupFill.stopFill();
  const again = fill(w, VALUES, true);
  assert.equal((await going).status, 'cancelled');
  assert.equal((await again).status, 'saving');
  await tick(200);
  assert.equal(w.saved, 1);
  assert.equal(w.TCASetupFill.stopFill().saved, true, 'too late: Save had been clicked');
});

test('manifest: the setup filler runs on ui.awin.com only, top frame, with no panel of its own', async () => {
  const manifest = JSON.parse(read('../manifest.json'));
  const entry = manifest.content_scripts.find(c => c.js.includes('autofill/setup/fill.js'));
  assert.deepEqual(plain(entry.matches), ['https://ui.awin.com/*']);
  assert.deepEqual(plain(entry.js), ['autofill/config.js', 'autofill/engine.js', 'autofill/setup/fill.js']);
  assert.equal(entry.all_frames, undefined);
  const w = awin('/tracking-settings/us/awin/advertiser/1/main-settings', '');
  assert.equal(w.document.querySelector('[id^="tca-"]'), null, 'nothing is added to Awin pages');
});


// ---------- SingleView Setup: found even when not drawn yet, or named differently ----------

test('form: SingleView Setup is set when its section is named differently, not drawn yet, or drawn only in edit mode', async () => {
  for (const scenario of ['advanced+sv-renamed', 'advanced+lazy', 'advanced+lazy-edit']) {
    const window = await record(fakeChrome(), scenario);
    await window.TCASetupForm.open();
    const ui = formRoot(window);
    ui.querySelector('.run').click();
    assert.equal(await singleViewNote(ui), '✓ SingleView Setup saved on the record (MasterTag Enabled, New).', scenario);
    assert.equal(sv(window, 'SingleView Setup Type'), 'MasterTag Enabled', scenario);
    assert.equal(sv(window, 'SingleView Integration Status'), 'New', scenario);
    window.close();
  }
});

// ---------- Signed out of Awin: sign in, and retry the pages that didn't work ----------

// The runner, recording every message it sends in full.
function fullRunner(answers) {
  const r = runner(answers);
  r.full = [];
  const send = r.context.chrome.tabs.sendMessage;
  r.context.chrome.tabs.sendMessage = async (tabId, m) => { r.full.push(m); return send(tabId, m); };
  r.done = async () => { for (let i = 0; i < 300 && !r.context.notified; i++) await tick(10); const n = r.context.notified; r.context.notified = null; return n; };
  return r;
}

test('runner: a page on Awin\'s sign-in while signed out stops the run; the pages after it wait for a retry', async () => {
  const r = fullRunner((index, m) => {
    if (m.action === 'tcaSetupFill') return index === 3 ? {status: 'signin', message: 'Awin\'s sign-in page is showing.', login: true} : {status: 'filled', message: 'Filled.'};
    return {ok: true};
  });
  r.context.fetch = async () => ({url: 'https://id.awin.com/authorize?client=x', status: 200, ok: true});
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: false});
  const notified = await r.done();
  const progress = r.full.filter(m => m.action === 'tcaSetupProgress');
  const plugin = progress.find(m => m.index === 3 && m.status === 'failed');
  assert.equal(plugin.signin, true);
  assert.match(plugin.message, /Awin asked to sign in again in this tab/);
  const waiting = progress.filter(m => m.status === 'cancelled');
  assert.deepEqual(waiting.map(m => m.index), [4, 5, 6, 7, 8, 9]);
  assert.ok(waiting.every(m => m.message === 'not started: signed out of Awin'));
  assert.equal(progress.at(-1).signedOut, true);
  assert.match(notified.title, /signed out of Awin/);
  assert.equal(r.created.length, 5, 'nothing opened beyond the one page ahead');
  assert.equal(r.context.usage[0].reason, 'setup-signed-out');
});

test('runner: a failed page that ended on Awin\'s sign-in (the address says so) is flagged for signing in', async () => {
  const r = fullRunner((index, m) => (m.action === 'tcaSetupFill' ? (index === 5 ? {status: 'failed', message: 'The page didn\'t respond.'} : {status: 'filled', message: 'Filled.'}) : {ok: true}));
  r.context.chrome.tabs.get = async id => ({id, status: 'complete', url: id === 105 ? 'https://id.awin.com/login' : `https://ui.awin.com/page${id - 100}/1`});
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: false});
  await r.done();
  const page = r.full.find(m => m.action === 'tcaSetupProgress' && m.index === 5 && m.status === 'failed');
  assert.equal(page.signin, true);
  assert.equal(page.message, 'Awin showed its sign-in page in this tab.');
  assert.ok(r.full.some(m => m.action === 'tcaSetupProgress' && m.index === 9 && m.status === 'filled'), 'still signed in: the run carried on');
});

test('runner: Retry failed pages does only those pages, in their tabs from the run, and isn\'t counted as another setup', async () => {
  const fills = [];
  const r = fullRunner((index, m) => { if (m.action === 'tcaSetupFill') { fills.push(index); return {status: 'filled', message: 'Filled.'}; } return {ok: true}; });
  const updated = [];
  r.context.chrome.tabs.update = async (id, o) => { updated.push([id, o.url]); return {id, ...o}; };
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: false});
  await r.done();
  fills.length = 0;
  r.full.length = 0;
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: false, only: [8, 3]});
  const notified = await r.done();
  assert.deepEqual(fills, [3, 8]);
  assert.deepEqual(updated, [[103, 'https://ui.awin.com/page3/1'], [108, 'https://ui.awin.com/page8/1']], 'their tabs, loaded again');
  assert.equal(r.created.length, 10, 'no new tabs');
  assert.deepEqual([...new Set(r.full.filter(m => m.action === 'tcaSetupProgress' && !m.done).map(m => m.index))], [3, 8], 'progress only for those pages');
  assert.deepEqual(plain(r.full.at(-1).retried), [3, 8]);
  assert.match(notified.message, /^2 filled \(not saved\)/);
  assert.equal(r.context.usage.length, 1, 'only the first run is counted');
});

test('runner: Sign in brings the tab showing Awin\'s sign-in to the front; without one, Awin opens in a new tab', async () => {
  const r = fullRunner((index, m) => (m.action === 'tcaSetupFill' ? {status: 'filled', message: 'Filled.'} : {ok: true}));
  const shown = [];
  r.context.chrome.tabs.update = async (id, o) => { shown.push([id, o.active]); return {id, windowId: 3}; };
  r.context.chrome.windows = {update: async (id, o) => { shown.push(['window', id, o.focused]); }};
  await r.start({action: 'tcaSetupRun', mid: '1', values: VALUES, save: false});
  await r.done();
  assert.deepEqual(plain(await r.start({action: 'tcaSetupShowTab', mid: '1', index: 4})), {ok: true});
  assert.deepEqual(shown, [[104, true], ['window', 3, true]]);
  assert.deepEqual(plain(await r.start({action: 'tcaSetupShowTab', mid: '1', index: 99})), {ok: true, opened: true});
  assert.equal(r.created.at(-1).url, 'https://ui.awin.com/');
  assert.equal(r.created.at(-1).active, true);
});

test('runner: the sign-in check also reads the page: a sign-in form served as a normal page means signed out', async () => {
  const {context} = runner(() => ({ok: true}));
  const page = html => async () => ({url: 'https://ui.awin.com/provider/migrated-advertiser-settings/1', status: 200, ok: true, text: async () => html});
  context.fetch = page('<html><body><form action="/idp/login" method="post"><input name="u"><input type="password" name="p"></form></body></html>');
  assert.deepEqual(plain(await context.TCASetupRunner.checkSession('1')), {signedIn: false, detail: 'Awin showed its sign-in form'});
  context.fetch = page('<html><body><h1>Advertiser settings</h1><form action="/provider/save"><input name="days"></form></body></html>');
  assert.deepEqual(plain(await context.TCASetupRunner.checkSession('1')), {signedIn: true});
  context.fetch = async () => ({url: 'https://ui.awin.com/idp/awin/prelogin', status: 200, ok: true, text: async () => ''});
  assert.equal((await context.TCASetupRunner.checkSession('1')).signedIn, false);
});

test('page: a sign-in form showing where a setup page should be is reported as a sign-in, not a failure', async () => {
  const w = awin('/tracking-settings/en/awin/main-settings', '<form action="/login"><input name="user"><input type="password" name="pass"><button>Sign in</button></form>');
  const r = await fill(w);
  assert.equal(r.status, 'signin');
  assert.equal(r.login, true);
});

test('form: with a stale sign-in check, Run and save checks again first; signed out, nothing starts', async () => {
  let signedIn = true;
  const chrome = fakeChrome(undefined, () => ({signedIn}));
  const window = await record(chrome);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  signedIn = false;
  const now = window.Date.now;
  window.Date.now = () => now() + 120000;   // the box has been open two minutes
  ui.querySelector('.run').click();
  await tick(30);
  assert.equal(chrome.messages.filter(m => m.action === 'tcaSetupRun').length, 0);
  assert.match(ui.querySelector('.session-text').textContent, /not signed in to Awin/);
  assert.equal(ui.querySelector('.run').disabled, true);
  window.close();
});

test('form: after failed pages, Sign in shows the sign-in tab and Retry failed pages redoes only those; the summary covers all ten', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  await tick(30);
  const send = u => chrome.listener({action: 'tcaSetupProgress', ...u});
  const statuses = ['saved', 'skipped', 'saved', 'failed', 'saved', 'saved', 'skipped', 'saved', 'unconfirmed', 'saved'];
  statuses.forEach((status, index) => send({index, status, message: status === 'failed' ? 'Awin asked to sign in again in this tab.' : `${status}.`, signin: index === 3}));
  send({done: true, summary: 'ignored', needsLook: 2});
  await tick(30);
  assert.equal(ui.querySelector('.current').textContent, 'Finished: 6 saved, 2 skipped, 2 need a look.');
  assert.equal(ui.querySelector('.retry').hidden, false);
  assert.equal(ui.querySelector('.retry').textContent, 'Retry failed pages (2)');
  assert.equal(ui.querySelector('.signin-page').hidden, false);
  assert.match(ui.querySelector('.signin-text').textContent, /sign in on Plugin store/);

  ui.querySelector('.signin-page').click();
  await tick();
  assert.deepEqual(plain(chrome.messages.at(-1)), {action: 'tcaSetupShowTab', mid: '123456', index: 3});

  const checks = chrome.messages.filter(m => m.action === 'tcaSetupCheckSession').length;
  ui.querySelector('.retry').click();
  await tick(30);
  assert.equal(chrome.messages.filter(m => m.action === 'tcaSetupCheckSession').length, checks + 1, 'signed in? checked first');
  const retry = chrome.messages.filter(m => m.action === 'tcaSetupRun').at(-1);
  assert.deepEqual(plain(retry.only), [3, 8]);
  assert.equal(retry.save, true);
  assert.equal(ui.querySelector('.count').textContent, '8 / 10');
  assert.equal(ui.querySelector('li[data-index="3"]').dataset.status, undefined, 'the retried pages start again');
  assert.equal(ui.querySelector('li[data-index="0"]').dataset.status, 'saved', 'the others keep their result');
  assert.equal(ui.querySelector('.retry').hidden, true);

  send({index: 3, status: 'saved', message: 'Saved.'});
  send({index: 8, status: 'saved', message: 'Saved and checked.'});
  send({done: true, summary: '2 saved', needsLook: 0, retried: [3, 8]});
  for (let i = 0; i < 100 && chrome.messages.filter(m => m.action === 'tcaSetupChatter').length < 2; i++) await tick(20);
  assert.equal(ui.querySelector('.current').textContent, 'Finished: 8 saved, 2 skipped.');
  assert.equal(ui.querySelector('.retry').hidden, true, 'nothing left to retry');
  const post = chrome.messages.filter(m => m.action === 'tcaSetupChatter').at(-1).text;
  assert.match(post, /^New Implementation setup for MID 123456 \(Access\), after a retry\n/);
  assert.match(post, /\nValidation period: 37 days \(30 \+ 7 for Access\)\n/);
  assert.match(post, /\nPages: 8 saved, 2 skipped\.\n/);
  assert.doesNotMatch(post, /Needs a look|Not started/);
  window.close();
});

test('form: stopped because Awin signed out: says so, and offers Sign in and Retry for the pages not done', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  await tick(30);
  const send = u => chrome.listener({action: 'tcaSetupProgress', ...u});
  send({index: 0, status: 'saved', message: 'Saved.'});
  send({index: 1, status: 'skipped', message: 'Skipped: comes pre-filled.'});
  send({index: 2, status: 'failed', message: 'Awin asked to sign in again in this tab.', signin: true});
  for (let index = 3; index < 10; index++) send({index, status: 'cancelled', message: 'not started: signed out of Awin'});
  send({done: true, summary: 'x', signedOut: true, needsLook: 1});
  await tick(30);
  assert.match(ui.querySelector('.current').textContent, /^Stopped: Awin signed you out\. 1 saved, 1 skipped, 1 needs a look, 7 not started\.$/);
  assert.match(ui.querySelector('.signin-text').textContent, /signed you out during the setup/);
  assert.equal(ui.querySelector('.retry').textContent, 'Retry failed pages (8)');
  assert.match(ui.querySelector('.mini .label').textContent, /stopped: sign in to Awin/);
  window.close();
});

test('form: the Chatter summary puts the commission group and validation period first, kept or set', async () => {
  const {window, posts} = await chatterRun({scenario: 'advanced', updates: [
    {index: 2, status: 'saved', message: 'Saved and checked.'},
    {index: 8, status: 'saved', message: 'Saved and checked.'}
  ]});
  const lines = posts()[0].text.split('\n');
  assert.equal(lines[0], 'New Implementation setup for MID 123456 (Advanced), after a retry');
  assert.equal(lines[2], 'Default commission group: Sale, Percentage, 5%');
  assert.equal(lines[3], 'Validation period: 30 days');
  window.close();
  const access = await chatterRun({updates: [
    {index: 2, status: 'failed', message: 'The commission table wasn\'t found.'},
    {index: 8, status: 'saved', message: 'Saved and checked. Validation Period Days already set (45): left as it is.', note: 'Validation Period Days already set (45): left as it is.'}
  ]});
  const text = access.posts()[0].text;
  assert.match(text, /\nDefault commission group: Sale, Percentage, 5%, but Commission groups needs a look\n/);
  assert.match(text, /\nValidation period: 45 days \(already set, kept\)\n/);
  access.window.close();
});

// ---------- 0 days in the contract (the user's rule, 2026-11-19) and the Internal Review reading the note ----------

test('advertiser settings, not Access: 0 days in the contract is set as -1 (as the Internal Review expects)', async () => {
  const zero = {...VALUES, platformOffer: 'Advanced', approval: 'Manual Approval', validationDays: '0'};
  const w = advertiserPage('');
  const result = await fill(w, zero);
  assert.equal(result.status, 'filled', result.message);
  assert.equal(w.document.getElementById('d1').value, '-1');
  assert.equal((await w.TCASetupFill.verifyPage(zero)).status, 'saved');
});

test('form: the Chatter note is what the Internal Review reads as its source of truth', async () => {
  const {createRequire} = await import('node:module');
  const require = createRequire(import.meta.url);
  require('../../review/lib/fields.js');
  const C = require('../../review/lib/checks.js');
  const {window, posts} = await chatterRun({scenario: 'advanced+zero-days', updates: [
    {index: 2, status: 'saved', message: 'Saved and checked.'},
    {index: 6, status: 'failed', message: 'x'},
    {index: 8, status: 'saved', message: 'Saved and checked.'}
  ]});
  const text = posts()[0].text;
  assert.match(text, /\nValidation period: -1 \(0 days in the contract\)\n/);
  const note = C.parseSetupNote(text);
  assert.deepEqual(note.inputs, {setupNote: true, offerOverride: 'Advanced', commissionType: 'Percentage', commissionValue: '5',
    validationTarget: -1, validationDays: 0, setupNeedsLook: ['Fee manager'],
    setupNotStarted: ['Tracking settings', 'Invite user', 'Plugin store', 'Tracking tag settings', 'Account details', 'Mobile tracking', 'Pre-join publishers']});
  assert.equal(note.mid, '123456');
  assert.deepEqual(C.missingInputs(note.inputs), [], 'the note alone is enough to start a review');
  window.close();
});

// ---------- LATAM programmes (2026-12-07) ----------

const LATAM_VALUES = {...VALUES, latam: true, advertiserCost: '2.5'};

test('LATAM, commission groups: the Advertiser cost goes in the box right of Publisher Commission, by heading or by position', async () => {
  let w = commissionPage({cost: 'Advertiser Cost'});
  let result = await fill(w, LATAM_VALUES);
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual(rowValues(w), ['', '', '', '7.5', '2.5', 'Sale', 'Percentage']);

  w = commissionPage({cost: 'Cost', headings: ['A', 'B', 'C', 'Type', 'Kind', 'Rate'], grid: true});
  result = await fill(w, LATAM_VALUES);
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual(rowValues(w), ['', '', '', '7.5', '2.5', 'Sale', 'Percentage'], 'by position: the box after Publisher Commission');

  w = commissionPage({cost: 'Advertiser Cost'});
  result = await fill(w, VALUES);
  assert.deepEqual(rowValues(w), ['', '', '', '7.5', '', 'Sale', 'Percentage'], 'not LATAM: left alone');
});

test('LATAM, commission groups: with no Advertiser cost entered, the page is filled without it and the result says so', async () => {
  const w = commissionPage({cost: 'Advertiser Cost'});
  const result = await fill(w, {...LATAM_VALUES, advertiserCost: ''});
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual(rowValues(w), ['', '', '', '7.5', '', 'Sale', 'Percentage']);
  assert.match(result.message, /no Advertiser cost was entered/);
});

test('LATAM, commission groups (ag-Grid): the Advertiser Cost cell is filled too', async () => {
  const w = agGridPage({cost: true});
  const result = await fill(w, LATAM_VALUES);
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual(agValues(w), ['Sale', 'Percentage', '7.50%']);
  assert.equal(w.document.querySelector('.ag-row .ag-cell[col-id="cost"]').textContent, '2.50%');
  assert.match(result.message, /Advertiser cost set to "2\.5"/);
});

const accountPage = ({auto = true, label = 'Enable Transaction Query Autovalidation'} = {}) => awin('/provider/merchant-settings/123456/account-details/network/awin', `
  <input type="checkbox" id="ipTrackingEnabled"><input type="checkbox" id="referer_truncation_isDomainIncludeInvalid">
  <label for="tqa">${label}</label><input type="checkbox" id="tqa" ${auto ? 'checked' : ''}>
  <button id="tracking-masterdata-submit">Save</button>`);

test('LATAM, account details: Enable Transaction Query Autovalidation is unticked; other programmes leave it alone', async () => {
  let w = accountPage();
  let result = await fill(w, LATAM_VALUES);
  assert.equal(result.status, 'filled', result.message);
  assert.deepEqual(['ipTrackingEnabled', 'referer_truncation_isDomainIncludeInvalid', 'tqa'].map(id => w.document.getElementById(id).checked), [true, true, false]);
  assert.equal((await w.TCASetupFill.verifyPage(LATAM_VALUES)).status, 'saved');

  w = accountPage();
  await fill(w, VALUES);
  assert.equal(w.document.getElementById('tqa').checked, true, 'not LATAM: left ticked');

  w = accountPage({auto: false});
  assert.equal((await fill(w, LATAM_VALUES)).status, 'filled', 'already unticked is fine');

  w = accountPage({label: 'Something else'});
  result = await fill(w, LATAM_VALUES);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /Enable Transaction Query Autovalidation" not found/);
});

test('LATAM, account details: the background check also needs Transaction Query Autovalidation saved unticked', async () => {
  const w = accountPage();
  const page = auto => `<input type="checkbox" id="ipTrackingEnabled" checked><input type="checkbox" id="referer_truncation_isDomainIncludeInvalid" checked>
    <label for="x9">Enable Transaction Query Autovalidation</label><input type="checkbox" id="x9" ${auto ? 'checked' : ''}>`;
  const says = async (text, values) => { w.fetch = async () => ({ok: true, text: async () => text}); return (await w.TCASetupFill.recheck('https://ui.awin.com/x', values)).saved; };
  assert.equal(await says(page(false), LATAM_VALUES), true);
  assert.equal(await says(page(true), LATAM_VALUES), false, 'still ticked once saved');
  assert.equal(await says(page(true), VALUES), true, 'not LATAM: not looked at');
});

test('LATAM, advertiser settings: Validation Period Days is always -1, whatever was there', async () => {
  for (const [offer, was] of [['Advanced', '45'], ['Accelerate', '60'], ['Advanced', ''], ['Accelerate', '-1']]) {
    const values = {...LATAM_VALUES, platformOffer: offer, approval: 'Manual Approval', validationDays: '30'};
    const w = advertiserPage(was);
    const result = await fill(w, values);
    assert.equal(result.status, 'filled', result.message);
    assert.deepEqual([w.document.getElementById('a1').value, w.document.getElementById('d1').value], ['0', '-1'], `${offer}, was "${was}"`);
    assert.equal((await w.TCASetupFill.verifyPage(values)).status, 'saved');
  }
  const w = advertiserPage('-1');
  await fill(w, {...LATAM_VALUES, validationDays: ''});
  assert.equal(w.document.getElementById('d1').value, '-1', 'no Auto validation period needed');
});

test('LATAM, form: a Mexican programme is ticked as LATAM, its Advertiser cost box shows, and both go to the run', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome, 'latam+advanced');
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  assert.equal(ui.querySelector('.latam').hidden, false);
  assert.equal(ui.querySelector('.latam-tick').checked, true);
  assert.equal(ui.querySelector('.latam-why').textContent, 'Country of the program: Mexico (LATAM).');
  assert.equal(ui.querySelector('.latam .cost').hidden, false);
  assert.equal(ui.querySelector('.latam-rules').hidden, false);
  ui.querySelector('.latam-cost').value = '2,5';
  ui.querySelector('.run').click();
  await tick(30);
  const run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  assert.equal(run.values.latam, true);
  assert.equal(run.values.advertiserCost, '2.5');
  assert.equal(ui.querySelector('.latam').hidden, true, 'hidden once the run starts');
});

test('LATAM, form: other countries aren\'t ticked; the tick box can be changed either way before starting', async () => {
  let chrome = fakeChrome();
  let window = await record(chrome, 'advanced');
  await window.TCASetupForm.open();
  let ui = formRoot(window);
  assert.equal(ui.querySelector('.latam-tick').checked, false);
  assert.equal(ui.querySelector('.latam-why').textContent, 'Country of the program: United Kingdom.');
  assert.equal(ui.querySelector('.latam .cost').hidden, true);
  const tickIt = ui.querySelector('.latam-tick');
  tickIt.checked = true;
  tickIt.dispatchEvent(new window.Event('change'));
  assert.equal(ui.querySelector('.latam .cost').hidden, false);
  ui.querySelector('.run').click();
  await tick(30);
  let run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  assert.deepEqual([run.values.latam, run.values.advertiserCost], [true, ''], 'LATAM with no cost entered');

  chrome = fakeChrome();
  window = await record(chrome, 'latam+advanced');
  await window.TCASetupForm.open();
  ui = formRoot(window);
  ui.querySelector('.latam-cost').value = '3';
  ui.querySelector('.latam-tick').checked = false;
  ui.querySelector('.latam-tick').dispatchEvent(new window.Event('change'));
  ui.querySelector('.run').click();
  await tick(30);
  run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  assert.deepEqual([run.values.latam, run.values.advertiserCost], [false, ''], 'unticked: not LATAM, cost dropped');

  window = await record(fakeChrome(), 'no-country+advanced');
  await window.TCASetupForm.open();
  assert.match(formRoot(window).querySelector('.latam-why').textContent, /Country of the program is empty/);
});

test('LATAM, form: the country is read as Moonfill reads it: names with or without accents, long forms, or codes; mainland only', async () => {
  const window = await record(fakeChrome(), 'advanced');
  const label = [...window.document.querySelectorAll('.test-id__field-label')].find(l => l.textContent === 'Country of the program');
  const value = label.closest('records-record-layout-item').querySelector('.test-id__field-value');
  const latam = country => { value.textContent = country; return window.TCASetupForm.readRecord().latam; };
  for (const yes of ['Mexico', 'México', 'brazil', 'Brasil', 'Bolivia, Plurinational State of', 'Venezuela (Bolivarian Republic of)', 'Costa Rica', 'Perú', 'AR', 'French Guiana'])
    assert.equal(latam(yes), true, yes);
  for (const no of ['United States', 'Jamaica', 'Dominican Republic', 'Puerto Rico', 'Spain', 'Portugal', 'New Mexico Trading', ''])
    assert.equal(latam(no), false, no);
});

test('LATAM, form: Auto validation period isn\'t needed from the record (it\'s always -1)', async () => {
  const window = await record(fakeChrome(), 'latam+advanced');
  const label = [...window.document.querySelectorAll('.test-id__field-label')].find(l => l.textContent === 'Auto validation period');
  label.closest('records-record-layout-item').querySelector('.test-id__field-value').textContent = '';
  assert.deepEqual(plain(window.TCASetupForm.readRecord().missing), []);
});

test('LATAM, form: the Chatter summary gives the Advertiser cost, -1 and the autovalidation box; the Internal Review reads -1', async () => {
  const {createRequire} = await import('node:module');
  const require = createRequire(import.meta.url);
  require('../../review/lib/fields.js');
  const C = require('../../review/lib/checks.js');
  const {window, posts} = await chatterRun({scenario: 'latam+advanced', cost: '2.5', updates: [
    {index: 2, status: 'saved', message: 'Saved and checked.'},
    {index: 5, status: 'saved', message: 'Saved and checked.'},
    {index: 8, status: 'saved', message: 'Saved and checked.'}
  ]});
  const text = posts()[0].text;
  assert.match(text, /\nDefault commission group: Sale, Percentage, 5%, advertiser cost 2\.5\n/);
  assert.match(text, /\nValidation period: -1 \(LATAM programme\)\n/);
  assert.match(text, /\nLATAM programme: Transaction Query Autovalidation unticked\.\n/);
  const note = C.parseSetupNote(text);
  assert.equal(note.inputs.validationTarget, -1);
  assert.equal(note.inputs.commissionValue, '5');
  window.close();

  const empty = await chatterRun({scenario: 'latam+advanced', updates: [{index: 2, status: 'saved', message: 'Saved and checked.'}]});
  assert.match(empty.posts()[0].text, /\nDefault commission group: Sale, Percentage, 5%, no advertiser cost entered\n/);
  empty.window.close();
});

test('LATAM, form: an Access programme in Mexico is set up as usual (the LATAM steps are for Accelerate and Advanced only)', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome, 'latam');   // Access, Country of the program: Mexico
  assert.equal(window.TCASetupForm.readRecord().latam, false);
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  assert.equal(ui.querySelector('.latam').hidden, false, 'the box says why');
  assert.equal(ui.querySelector('.latam .tick').hidden, true, 'no tickbox');
  assert.equal(ui.querySelector('.latam-tick').checked, false);
  assert.equal(ui.querySelector('.latam .cost').hidden, true);
  assert.equal(ui.querySelector('.latam-why').textContent, 'Country of the program: Mexico. This is an Access programme, so it\'s set up as usual: the LATAM steps are only for Accelerate and Advanced.');
  ui.querySelector('.latam-tick').checked = true;   // even if it were ticked, Access is never LATAM
  ui.querySelector('.run').click();
  await tick(30);
  const run = chrome.messages.find(m => m.action === 'tcaSetupRun');
  assert.deepEqual([run.values.latam, run.values.advertiserCost, run.values.validationDays], [false, '', '30']);
  // Its Auto validation period is needed, as for any Access programme.
  const label = [...window.document.querySelectorAll('.test-id__field-label')].find(l => l.textContent === 'Auto validation period');
  label.closest('records-record-layout-item').querySelector('.test-id__field-value').textContent = '';
  assert.deepEqual(plain(window.TCASetupForm.readRecord().missing), ['Auto validation period']);
  // An Access programme outside LATAM shows no LATAM box at all.
  const uk = await record(fakeChrome());
  await uk.TCASetupForm.open();
  assert.equal(formRoot(uk).querySelector('.latam').hidden, true);
});

// ---------- One tool per programme, and each setup keeps to its own tabs and record (2026-12-07) ----------

test('runner: no setup while the Internal Review works on, or waits on, the same MID; another MID is fine', async () => {
  for (const [state, says] of [['running', /Internal Review is working on MID 123456/], ['applying', /Internal Review is working on MID 123456/], ['held', /waiting for you in its panel/]]) {
    const r = runner(() => ({status: 'saved', message: 'Saved.'}));
    r.context.chrome.storage = {local: {get: async () => ({oirRun_1: {id: '1', awinId: '123456', state}, other: {awinId: '123456', state: 'running'}})}};
    const answer = plain(await r.start({action: 'tcaSetupRun', mid: '123456', values: VALUES, save: true}));
    assert.equal(answer.ok, false, state);
    assert.match(answer.error, says);
    assert.equal(r.created.length, 0, 'no tab opened');
    const other = plain(await r.start({action: 'tcaSetupRun', mid: '654321', values: VALUES, save: true}));
    assert.equal(other.ok, true, 'another programme can run');
  }
  const r = runner(() => ({status: 'saved', message: 'Saved.'}));
  r.context.chrome.storage = {local: {get: async () => ({oirRun_1: {id: '1', awinId: '123456', state: 'done'}})}};
  assert.equal(plain(await r.start({action: 'tcaSetupRun', mid: '123456', values: VALUES, save: true})).ok, true, 'a finished review doesn\'t count');
});

test('runner: a review starting on the MID, or a second setup on it, is refused until the first setup ends', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const r = runner(async () => { await held; return {status: 'saved', message: 'Saved.'}; });
  assert.equal(plain(await r.start({action: 'tcaSetupRun', mid: '123456', values: VALUES, save: true})).ok, true);
  const busy = r.context.TCABusy;
  assert.equal(busy.holder('123456'), 'setup');
  assert.equal(busy.claim('123456', 'review'), null, 'the review can\'t claim it');
  const second = plain(await r.start({action: 'tcaSetupRun', mid: '123456', values: VALUES, save: true}));
  assert.equal(second.ok, false);
  assert.match(second.error, /a setup is already running on MID 123456/);
  release();
  for (let i = 0; i < 300 && busy.holder('123456'); i++) await tick(10);
  assert.equal(busy.holder('123456'), null, 'let go when the run ended');

  const review = busy.claim('222222', 'review');
  const refused = plain(await r.start({action: 'tcaSetupRun', mid: '222222', values: VALUES, save: true}));
  assert.match(refused.error, /Internal Review is working on MID 222222/);
  busy.release(review);
});

test('runner: two setups at once on different programmes keep their own tab groups', async () => {
  const r = runner(async () => { await tick(5); return {status: 'saved', message: 'Saved.'}; });
  let groups = 0;
  const into = {};   // group id → the MIDs of the tabs put in it
  r.context.chrome.tabs.group = async ({groupId, tabIds}) => {
    const id = groupId || ++groups;
    for (const t of tabIds) (into[id] = into[id] || new Set()).add(r.created.find(c => c.id === t).url.split('/').pop());
    return id;
  };
  await r.start({action: 'tcaSetupRun', mid: '111111', values: VALUES, save: true}, 7);
  await r.start({action: 'tcaSetupRun', mid: '222222', values: VALUES, save: true}, 8);
  for (let i = 0; i < 500 && r.created.length < 20; i++) await tick(10);
  assert.equal(r.created.length, 20);
  assert.deepEqual(Object.values(into).map(m => [...m]).sort(), [['111111'], ['222222']], 'each group holds one programme\'s tabs only');
});

test('page: a tab showing another programme\'s page is neither filled nor saved', async () => {
  const w = advertiserPage('45');
  let result = await w.TCASetupFill.fillPage({...VALUES, platformOffer: 'Advanced', validationDays: '30'}, true, '999999');
  assert.equal(result.status, 'failed');
  assert.match(result.message, /another programme's page .* not MID 999999's, so nothing was filled/);
  assert.equal(w.document.getElementById('d1').value, '45', 'left as it was');
  result = await w.TCASetupFill.fillPage({...VALUES, platformOffer: 'Advanced', validationDays: '30'}, false, '123456');
  assert.equal(result.status, 'filled', result.message);
  assert.equal(w.document.getElementById('d1').value, '30');
  assert.equal(await prejoinOn('123456'), true, 'the MID as advertiserId= counts too');
  assert.equal(await prejoinOn('1234567'), false, 'a longer MID that only starts the same doesn\'t');
  assert.equal(await prejoinOn('123456', '/provider/pre-join-publishers'), true, 'no number at all (where Submit lands): let through');
});
async function prejoinOn(mid, at = '/provider/pre-join-publishers?advertiserId=123456') {
  const w = awin(at, '<form><table><tr><td>45628</td><td><input type="checkbox"></td></tr><tr><td>111</td><td><input type="checkbox"></td></tr></table><button type="submit">Submit</button></form>');
  return (await w.TCASetupFill.fillPage(VALUES, false, mid)).status !== 'failed';
}

test('form: moved to another record, the setup\'s status change and summary wait until the tab is back on its own record', async () => {
  const chrome = fakeChrome();
  const window = await record(chrome);
  // The mock is a local file: its address is changed to a record's, as Salesforce's would be.
  const go = id => window.goTo(`https://awin.lightning.force.com/lightning/r/TSE__c/${id}/view`);
  go('a0COWNRECORD0001');
  await window.TCASetupForm.open();
  const ui = formRoot(window);
  ui.querySelector('.run').click();
  await tick(30);
  go('a0COTHERRECORD01');
  for (const u of ALL_DONE) chrome.listener({action: 'tcaSetupProgress', ...u});   // every page worked
  chrome.listener({action: 'tcaSetupProgress', done: true, summary: '8 saved, 2 skipped', needsLook: 0});
  for (let i = 0; i < 100 && !/go back to this setup's record/.test(ui.querySelector('.chatter').textContent); i++) await tick(20);
  assert.match(ui.querySelector('.chatter').textContent, /when you go back to this setup's record \(MID 123456\)/);
  await tick(1200);
  assert.equal(chrome.messages.filter(m => m.action === 'tcaSetupChatter').length, 0, 'nothing posted on the other record');
  assert.equal(ui.querySelector('.status').textContent, '', 'the status wasn\'t touched either');
  // Retry failed pages ends while still away: its summary replaces the one waiting, so only one is posted.
  chrome.listener({action: 'tcaSetupProgress', done: true, summary: '8 saved, 2 skipped', needsLook: 0});
  await tick(50);
  go('a0COWNRECORD0001');
  for (let i = 0; i < 400 && !chrome.messages.some(m => m.action === 'tcaSetupChatter'); i++) await tick(20);
  await tick(1500);
  assert.equal(chrome.messages.filter(m => m.action === 'tcaSetupChatter').length, 1, 'posted once back, and only once');
  assert.equal(chrome.messages.find(m => m.action === 'tcaSetupChatter').recordId, 'a0COWNRECORD0001');
  window.close();
});
