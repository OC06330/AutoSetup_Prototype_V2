// Ported from Optimus IR's own test/run.sim.js (autofill/review/). Run by `npm test` with the prototype's tests.
// Simulates one whole run of background.js with a fake Chrome and fake Awin pages
// (each with its own delay), to check ordering, parallelism and that the run always ends.
// node test/run.sim.js            (shop answers /meta.json)
// SIM_SLOW_SHOP=1 node test/run.sim.js   (the shop never answers: *.myshopify.com after 25 s)
const SLOW = !!process.env.SIM_SLOW_SHOP;
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const root = path.join(__dirname, "..", "..", ".."); // the extension root: importScripts paths start there
const T0 = Date.now();
const t = () => Date.now() - T0;
const events = [];
const ev = (e) => events.push([t(), e]);

// ---- fake Awin pages: delay (ms) and state ----
const state = {
  main: { website: "https://breggz.com/nl", landingPage: "https://breggz.com/nl", append: "source=aw", awc: true, linkBuilder: true, acceptedDomains: ["breggz.com"] },
  mobile: { strategy: false },
  migrated: { validationDays: "30", manualApproval: true },
  prejoin: { formFound: true, publishers: [{ id: "111", status: "Active" }, { id: "45628", status: "Pending" }] },
  testtx: { rows: [{ ref: "T1" }, { ref: "T2" }] }
};
const DELAY = { main: 400, commission: 300, plugins: 200, fees: 500, validate: 600, wizard: 700, mobile: 150, prejoin: 250, migrated: 200, testtx: 300 };
const keyOf = (url) =>
  /main-settings/.test(url) ? "main" : /commission-groups/.test(url) ? "commission" : /plugins/.test(url) ? "plugins" :
  /fee-manager/.test(url) ? "fees" : /validate-pending/.test(url) ? "validate" : /trackingwizard/.test(url) ? "wizard" :
  /mobile-tracking/.test(url) ? "mobile" : /pre-join/.test(url) ? "prejoin" :
  /migrated-advertiser/.test(url) ? "migrated" : /test-transactions/.test(url) ? "testtx" : /lightning/.test(url) ? "sf" : "site";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let signedOut = false; // Awin's session ran out: Fee manager shows the sign-in until the TC signs in
function fields(k) {
  switch (k) {
    case "commission": return { groups: [{ name: "DEFAULT", type: "Percentage", value: 8 }] };
    case "plugins": return { plugins: [{ name: "R.O.EYE - Consent - SingleView", enabled: true }] };
    case "fees": return { feeValue: "30", fees: [] };
    case "validate": return { transactions: [{ ref: "T1", voucher: true, params: ["shopifyApp_5.6.02"] }] };
    case "wizard": return { transactionDetails: 1 };
    default: return JSON.parse(JSON.stringify(state[k]));
  }
}
async function page(url, method, a) {
  const k = keyOf(url);
  if (method === "pageReady" || method === "pageErrors") return method === "pageErrors" ? [] : undefined;
  if (method === "signinShown") return false;
  if (method === "scrape" && signedOut && k === "fees") { ev("SIGNIN asked on fees"); return { ok: false, signin: true, url }; }
  if (method === "scrape") { await sleep(DELAY[k]); ev(`read ${k}`); return { ok: true, idConfirmed: true, url, errors: [], fields: fields(k) }; }
  if (method === "ttSearch") return { ok: true, submitted: true };
  if (method === "saveStatus") return { state: "confirmed", how: "sim" };
  if (method === "ttRead") { await sleep(DELAY.testtx); ev("read testtx"); return { searched: true, rows: state.testtx.rows.slice() }; }
  if (method === "ttDelete") { ev("DELETE test transactions"); const refs = state.testtx.rows.map((r) => r.ref); state.testtx.rows = []; return { ok: true, refs }; }
  if (method === "domainState") { const host = a[0]; const tagged = state.main.acceptedDomains.includes(host); return { host, tagged, listed: tagged, inputFound: true, tags: state.main.acceptedDomains.slice() }; }
  if (method === "domainClickAdd") { ev("FIX main: + for " + a[0]); if (a[1] === 0) state.main.acceptedDomains.push(a[0]); return { ok: true, clicked: "<i.fa-plus>", targets: 3 }; }
  if (method === "mainSetFields") { ev("FIX main fields: " + a[0].map((c) => c.target).join(",")); for (const c of a[0]) if (c.target === "append") state.main.append = c.to; return { results: a[0].map((c) => ({ id: c.id, ok: true, changed: true })) }; }
  if (method === "mainClickSave") { ev("FIX main (one submit): acceptedDomains + Save"); return { ok: true, clicked: { text: "Save", index: 2, type: "submit" } }; }
  if (method === "applyMain") {
    ev("FIX main (one submit): " + a[0].map((c) => c.target).join(","));
    for (const c of a[0]) {
      if (c.target === "append") state.main.append = c.to;
      if (c.target === "acceptedDomains") state.main.acceptedDomains.push(c.to);
    }
    return { ok: true, scheduled: true, clicked: { text: "Save", index: 2, type: "submit" }, results: a[0].map((c) => ({ id: c.id, ok: true })) };
  }
  if (method === "apply") {
    const c = a[0];
    await sleep(100);
    ev(`FIX ${c.pageKey}.${c.target}`);
    if (c.target === "strategy") state.mobile.strategy = true;
    if (c.target === "validationDays") state.migrated.validationDays = c.to;
    if (c.target === "manualApproval") state.migrated.manualApproval = /on/i.test(c.to);
    if (c.target === "publisher") state.prejoin.publishers.forEach((p) => (p.status = "Active"));
    return { ok: true, navigating: true };
  }
  throw new Error("unknown method " + method);
}

// ---- fake chrome ----
const store = {};
const created = [], groupTitles = [];
const tabs = new Map();
let nextTab = 1;
const listeners = { msg: [], updated: [], alarm: [], removed: [] };
const sidePanelCalls = [];
const sessionStore = {}; // chrome.storage.session: the 🔎 IR click that lets the panel read the record
let sidePanelFails = false, windowsCreated = 0;
const chrome = {
  runtime: {
    getManifest: () => JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")),
    onMessage: { addListener: (f) => listeners.msg.push(f) },
    onStartup: { addListener: () => {} },
    getPlatformInfo: (cb) => cb && cb({}),
    getURL: (p) => "chrome-extension://x/" + p,
    lastError: null
  },
  storage: { local: {
    get: async (k) => (k === null ? JSON.parse(JSON.stringify(store)) : typeof k === "string" ? (k in store ? { [k]: JSON.parse(JSON.stringify(store[k])) } : {}) : {}),
    set: async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); },
    remove: async (k) => { [].concat(k).forEach((x) => delete store[x]); }
  }, session: { set: async (o) => { Object.assign(sessionStore, o); } } },
  tabs: {
    create: async ({ url, windowId }) => { created.push({ url, windowId }); const tab = { id: nextTab++, url, status: "complete", windowId: windowId || 9 }; tabs.set(tab.id, tab); return tab; },
    get: async (id) => { if (!tabs.has(id)) throw new Error("No tab with id: " + id); return tabs.get(id); },
    remove: async (id) => { tabs.delete(id); listeners.removed.slice().forEach((f) => f(id)); },
    update: async (id) => tabs.get(id),
    reload: async (id) => { setTimeout(() => listeners.updated.slice().forEach((f) => f(id, { status: "loading" })), 20); },
    query: async () => [],
    group: async () => 1,
    sendMessage: async (id, msg) => { await sleep(50); ev("SF " + msg.action); return msg.action === "oirSfUpdate" ? { ok: true, set: msg.updates.map((u) => u.field), same: [], notfound: [], problem: [] } : { ok: true, mentioned: true }; },
    onUpdated: { addListener: (f) => listeners.updated.push(f), removeListener: (f) => { const i = listeners.updated.indexOf(f); if (i >= 0) listeners.updated.splice(i, 1); } },
    onRemoved: { addListener: (f) => listeners.removed.push(f), removeListener: (f) => { const i = listeners.removed.indexOf(f); if (i >= 0) listeners.removed.splice(i, 1); } }
  },
  tabGroups: { update: async (g, o) => { groupTitles.push(o); } },
  windows: { update: async () => {}, get: async () => null, create: async () => { windowsCreated++; return { id: 5 }; }, onFocusChanged: { addListener: () => {} }, onRemoved: { addListener: () => {} }, WINDOW_ID_NONE: -1 },
  scripting: {
    executeScript: async ({ target, files, func, args }) => {
      const tab = tabs.get(target.tabId);
      if (!tab) throw new Error("No tab with id: " + target.tabId);
      if (files) return [{}];
      if (args && args.length === 2 && typeof args[0] === "string") return [{ result: await page(tab.url, args[0], args[1]) }];
      if (String(func).includes("OIRPlatforms")) { if (SLOW) await sleep(120000); return [{ result: { platform: null, evidence: [], others: [], domains: [] } }]; }
      return [{ result: undefined }];
    }
  },
  permissions: { contains: async () => true },
  notifications: { create: (id, o) => ev("NOTIFY " + o.title), clear: () => {}, onClicked: { addListener: () => {} } },
  alarms: { create: () => {}, clear: () => {}, onAlarm: { addListener: (f) => listeners.alarm.push(f) } },
  // the side panel: open() fails when sidePanelFails is set (Chrome didn't see the click)
  sidePanel: {
    setOptions: async (o) => { sidePanelCalls.push(["setOptions", o]); },
    open: (o) => { sidePanelCalls.push(["open", o]); return sidePanelFails ? Promise.reject(new Error("may only be called in response to a user gesture")) : Promise.resolve(); }
  },
  action: {}
};
const ctx = {
  chrome, console: { ...console, debug: () => {}, info: () => {}, log: () => {} }, setTimeout, clearTimeout, setInterval, clearInterval,
  crypto: require("crypto").webcrypto, URL, fetch: async (u) => {
    if (/migrated-advertiser-settings/.test(u)) return { url: u, ok: true, status: 200, text: async () => (signedOut ? '<form><input type="password"></form>' : "<html>settings</html>") }; if (SLOW) await new Promise(() => {}); await sleep(100); ev("fetch " + u); return { ok: true, json: async () => ({ myshopify_domain: "breggz-dc0shy6m.myshopify.com" }) }; },
  Promise, Date, JSON, Math, Object, Array, String, Number, RegExp, Error, Set, Map
};
ctx.self = ctx; ctx.globalThis = ctx;
ctx.importScripts = (...files) => files.forEach((f) => vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), ctx, { filename: f }));
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, "autofill/review/background.js"), "utf8"), ctx, { filename: "autofill/review/background.js" });

const send = (msg, sender = {}) => new Promise((res) => { for (const f of listeners.msg) if (f(msg, sender, res) === true) return; });
const RECORD = "https://awin.lightning.force.com/lightning/r/TSE__c/a0CTr0000E880fGMQQ/view";
const baseInputs = { commissionType: "Percentage", commissionValue: "8",
  autoApprove: false, validationDays: 45, trackingFeeType: "Percentage", trackingFeeValue: "30", offerOverride: "Accelerate" };
async function start(inputs) {
  state.testtx.rows = [{ ref: "T1" }, { ref: "T2" }];
  const res = await send({ action: "oirStart", mid: "131530", signedIn: true, inputs, tabId: 99, inputsSource: "checklist",
    collected: { recordId: "a0CTr0000E880fGMQQ", recordUrl: RECORD, sf: { awinId: "131530", name: "Breggz - NL", integrator: "Claudio Valdes" } } });
  if (!res.ok) { console.error("start failed", res); process.exit(1); }
  tabs.set(99, { id: 99, url: RECORD, windowId: 1 });
  return "oirRun_" + res.runId;
}
async function until(key, states) {
  let run;
  for (let i = 0; i < 900; i++) { await sleep(100); run = store[key]; if (run && states.includes(run.state)) break; }
  return run;
}
const ENDED = ["done", "failed", "waiting_sf", "blocked"];
(async () => {
  const key = await start(baseInputs);
  const run = await until(key, ENDED);
  const at = (e) => (events.find(([, x]) => x.startsWith(e)) || [Infinity])[0];
  const lastFix = Math.max(...events.filter(([, e]) => /^FIX /.test(e)).map(([ms]) => ms));
  const checks = [
    ["run ended", ["done", "waiting_sf"].includes(run.state), run.state + (run.error ? ": " + run.error : "")],
    ["nothing to check: test transactions deleted without stopping", !run.hold && at("DELETE") < Infinity, ""],
    ["test transactions deleted last, after every read and fix", at("DELETE") > at("read validate") && at("DELETE") > at("read wizard") && at("DELETE") > lastFix, `delete ${at("DELETE")} ms, validate ${at("read validate")}, wizard ${at("read wizard")}, last fix ${lastFix}`],
    ["a fix starts before the slowest read ends (parallel)", Math.min(at("FIX mobile"), at("FIX migrated"), at("FIX prejoin")) < at("read wizard"), `first fix ${Math.min(at("FIX mobile"), at("FIX migrated"), at("FIX prejoin"))} ms, wizard read ${at("read wizard")} ms`],
    ["Main settings: one submit with the Shopify domain", events.some(([, e]) => /FIX main \(one submit\): .*acceptedDomains/.test(e)), ""],
    ["Shopify domain: " + (SLOW ? "*.myshopify.com after the wait" : "the internal domain"),
      (run.applied || []).some((a) => a.to === (SLOW ? "*.myshopify.com" : "breggz-dc0shy6m.myshopify.com") && a.verified), ""],
    ["all fixes verified", (run.applied || []).every((a) => a.verified), JSON.stringify((run.applied || []).filter((a) => !a.verified))],
    ["Chatter posted", events.some(([, e]) => e === "SF oirPostChatter"), ""],
    // each Awin tab is closed as soon as its read or fix is done (the user's preference), in a collapsed
    // "IR <MID>" group, opened in the record's window
    ["tabs opened in the record's window", created.length > 0 && created.every((c) => c.windowId === 1), JSON.stringify(created.filter((c) => c.windowId !== 1).slice(0, 2))],
    ["group named \"IR 131530\", collapsed", groupTitles.some((o) => o.title === "IR 131530" && o.collapsed === true), JSON.stringify(groupTitles)],
    ["every Awin tab closed after the run", ![...tabs.values()].some((t) => /ui\.awin\.com/.test(t.url || "")), JSON.stringify([...tabs.values()].filter((t) => /ui\.awin\.com/.test(t.url || "")).map((t) => t.url))]
  ];
  if (!/^Internal Review \| MID 131530 \| Optimus IR v0\.2\.24 \(/.test(run.chatterText || "")) checks.push(["Chatter report names the IR version and the build", false, ""]);
  console.log(run.chatterText);

  // something needs a look (the Fee manager's tracking fee differs, which the review never changes):
  // the run holds the test transactions until the TC chooses
  const count = (e) => events.filter(([, x]) => x === e).length;
  for (const choice of ["delete", "keep"]) {
    const deletes = count("DELETE test transactions"), posts = count("SF oirPostChatter");
    const k = await start({ ...baseInputs, trackingFeeValue: "25" });
    const held = await until(k, ["held", ...ENDED]);
    checks.push(
      [`${choice}: held before deleting`, held.state === "held" && held.hold && held.hold.refs === "T1, T2" && held.hold.look.some((l) => /Tracking fee/.test(l)), held.state + " " + JSON.stringify(held.hold)],
      [`${choice}: nothing deleted or posted while held`, count("DELETE test transactions") === deletes && count("SF oirPostChatter") === posts && state.testtx.rows.length === 2, ""],
      [`${choice}: no Awin tab left open while held`, ![...tabs.values()].some((t) => /ui\.awin\.com/.test(t.url || "")), ""]);
    const again = await send({ action: "oirStart", mid: "131530", signedIn: true, inputs: baseInputs, tabId: 99,
      collected: { recordId: "a0CTr0000E880fGMQQ", recordUrl: RECORD, sf: { awinId: "131530" } } });
    checks.push([`${choice}: no second review of the MID while one is held`, again.ok === false && /waiting for you/.test(again.error), JSON.stringify(again)]);
    const r = await send({ action: "oirResume", runId: k.slice(7), choice });
    const end = await until(k, ENDED);
    const deleted = count("DELETE test transactions") > deletes;
    checks.push(
      [`${choice}: resumed and finished`, r.ok && ["done", "waiting_sf"].includes(end.state), end.state],
      [`${choice}: test transactions ${choice === "delete" ? "deleted" : "kept"}`, choice === "delete" ? deleted && state.testtx.rows.length === 0 : !deleted && state.testtx.rows.length === 2, ""],
      [`${choice}: report says so`, choice === "delete" ? /Test transactions deleted \[T1, T2\] \| OK/.test(end.chatterText) : /Test transactions kept for a manual check \[T1, T2\] \| CHECK/.test(end.chatterText), end.chatterText],
      [`${choice}: report lists what needed a look`, /To check: Tracking fee/.test(end.chatterText), ""]);
    const second = await send({ action: "oirResume", runId: k.slice(7), choice });
    checks.push([`${choice}: a second click does nothing`, second.ok === false, JSON.stringify(second)]);
  }

  // Stop: the TC stops a review while it reads. No fix, deletion or Salesforce step starts after that,
  // the run stays "stopped", its Awin tabs close and the MID is free for a new review.
  {
    const fixes = () => events.filter(([, e]) => /^FIX /.test(e)).length;
    const deletes = count("DELETE test transactions"), posts = count("SF oirPostChatter"), sfUpdates = count("SF oirSfUpdate");
    const k = await start(baseInputs);
    await sleep(120); // reads under way, no fix yet (the first page takes 150 ms)
    const fixesBefore = fixes();
    const r = await send({ action: "oirStop", runId: k.slice(7) });
    const right = store[k];
    const awinOpen = () => [...tabs.values()].filter((t) => /ui\.awin\.com/.test(t.url || "")).length;
    const openRightAway = awinOpen(), createdAtStop = created.length;
    await sleep(2500); // the run ends
    const end = store[k];
    checks.push(
      ["stop: accepted while reading", r.ok === true && right.state === "stopped", JSON.stringify(r) + " " + right.state],
      ["stop: stays stopped", end.state === "stopped" && /stopped by you/.test(end.error || ""), end.state + " " + end.error],
      ["stop: no fix starts after Stop", fixes() === fixesBefore, `${fixes() - fixesBefore} fix(es) after Stop`],
      ["stop: the review's Awin tabs close at once", openRightAway === 0, `${openRightAway} still open`],
      ["stop: no tab opens after Stop", created.length === createdAtStop, `${created.length - createdAtStop} opened after Stop`],
      ["stop: test transactions kept, Salesforce and Chatter untouched",
        count("DELETE test transactions") === deletes && count("SF oirPostChatter") === posts && count("SF oirSfUpdate") === sfUpdates && state.testtx.rows.length === 2, ""],
      ["stop: no step shown as failed because of Stop", !(end.steps || []).some((st) => st.status === "fail" && /stopped by you/.test(st.detail || "")), JSON.stringify(end.steps)],
      ["stop: no step left running", !(end.steps || []).some((st) => st.status === "running"), ""],
      ["stop: every Awin tab closed", ![...tabs.values()].some((t) => /ui\.awin\.com/.test(t.url || "")), JSON.stringify([...tabs.values()].map((t) => t.url))]);
    const again = await send({ action: "oirStop", runId: k.slice(7) });
    checks.push(["stop: a second Stop does nothing", again.ok === false, JSON.stringify(again)]);
    const done = Object.values(store).find((x) => x && x.state === "done" || x && x.state === "waiting_sf");
    const late = done ? await send({ action: "oirStop", runId: done.id }) : { ok: false };
    checks.push(["stop: a finished review can't be stopped", late.ok === false, JSON.stringify(late)]);
    const next = await start(baseInputs);
    checks.push(["stop: the MID is free for a new review", !!next, ""]);
    await send({ action: "oirStop", runId: next.slice(7) });
    await sleep(2500);
  }

  // Awin asks to sign in during the review: it waits (run.signin, for the panel's link), and once the
  // TC is signed in it reads that page again and goes on to the end
  {
    signedOut = true;
    const k = await start(baseInputs);
    let waiting = null;
    for (let i = 0; i < 100 && !waiting; i++) { await sleep(100); if (store[k] && store[k].signin) waiting = store[k]; }
    const show = waiting ? await send({ action: "oirShowSignin", runId: k.slice(7) }) : null;
    await sleep(1000);
    const stillWaiting = !!(store[k] && store[k].signin) && !["done", "waiting_sf"].includes(store[k].state);
    signedOut = false; // the TC signs in
    const end = await until(k, ENDED);
    checks.push(
      ["sign-in: the review waits, with the tab that asked", !!waiting && waiting.signin.tabId != null, JSON.stringify(waiting && waiting.signin)],
      ["sign-in: the panel's link brings that tab up", !!show && show.ok === true, JSON.stringify(show)],
      ["sign-in: nothing finishes while waiting", stillWaiting, store[k] && store[k].state],
      ["sign-in: goes on after the sign-in and ends", ["done", "waiting_sf"].includes(end.state) && !end.signin, end.state + " " + end.error],
      ["sign-in: Fee manager read again after the sign-in", end.ui.fees && end.ui.fees.ok === true, JSON.stringify(end.ui.fees)]);
  }

  // the panel opens docked in Chrome's side panel of the record's window, straight from the click;
  // if Chrome refuses, in a small window as before
  {
    const tab = { id: 99, windowId: 1 };
    const r = await send({ action: "oirOpenPanel", mid: "131530" }, { tab });
    const opts = sidePanelCalls.find(([n]) => n === "setOptions");
    const open = sidePanelCalls.find(([n]) => n === "open");
    checks.push(
      ["panel: docked in the side panel", r.ok && r.docked === true && windowsCreated === 0, JSON.stringify(r)],
      ["panel: the side panel shows this record's panel", opts && opts[1].path === "autofill/review/panel.html?tab=99&mid=131530" && opts[1].enabled === true, JSON.stringify(opts)],
      ["panel: opened in the record's window", open && open[1].windowId === 1, JSON.stringify(open)],
      ["panel: the click is noted, so the panel reads the record", sessionStore.oirPanelClick && sessionStore.oirPanelClick.tabId === 99, JSON.stringify(sessionStore)]);
    sidePanelFails = true;
    const f = await send({ action: "oirOpenPanel", mid: "131530" }, { tab });
    checks.push(["panel: a window when the side panel won't open", f.ok && f.opened === true && windowsCreated === 1, JSON.stringify(f)]);
    sidePanelFails = false;
    // Settings → Where the tools open → Floating window: straight to a window, the side panel not tried
    const opens = sidePanelCalls.filter(([n]) => n === "open").length;
    const w = await send({ action: "oirOpenPanel", mid: "131530", view: "window" }, { tab: { id: 98, windowId: 1 } });
    checks.push(["panel: the floating window when chosen in Settings", w.ok && w.opened === true && windowsCreated === 2 && sidePanelCalls.filter(([n]) => n === "open").length === opens, JSON.stringify(w)]);
  }

  // one tool per programme: no review while the 🚀 setup works on the same MID (its list, shared in the worker)
  ctx.TCABusy = { claim: (mid) => (mid === "131530" ? null : { mid }), holder: () => "setup", release() {} };
  const blockedBySetup = await send({ action: "oirStart", mid: "131530", signedIn: true, inputs: baseInputs, tabId: 99,
    collected: { recordId: "a0CTr0000E880fGMQQ", recordUrl: RECORD, sf: { awinId: "131530" } } });
  checks.push(["no review while the setup runs on the same MID", blockedBySetup.ok === false && /setup is running on MID 131530/.test(blockedBySetup.error), JSON.stringify(blockedBySetup)]);
  delete ctx.TCABusy;

  let failed = 0;
  for (const [name, okk, detail] of checks) { console.log(`${okk ? "ok  " : "FAIL"} ${name}${detail && !okk ? " · " + detail : ""}`); if (!okk) failed++; }
  console.log(`total ${t()} ms`);
  process.exit(failed ? 1 : 0);
})();
