// The Internal Review panel (Optimus IR's popup, folded into the AutoSetup prototype). Moonfill's 🔎 IR
// button on an Implementation record opens it in Chrome's side panel, docked next to the page (a small
// window of its own if the side panel can't open), tied to that record's tab (?tab=<id>&mid=<MID from
// the record>). Start a review (MID + "signed in" are required), and follow
// every run step by step, like Moonfill's scan cards.
// What the prototype adds: the MID comes from the record, the Awin sign-in is checked by itself (as the
// setup does), and "Just open the IR tabs" does what the 🔎 IR button always did.
const C = window.OIRChecks;
const OIR_VERSION = "0.2.24";
const PREFIX = "oirRun_";
const DONE_VISIBLE_MS = 10 * 60 * 1000;
const ACTIVE = ["running", "applying", "salesforce"];
const BUSY = [...ACTIVE, "held"]; // held: waiting for the TC before the test transactions are deleted
const STATE = {
  running: "Reading the Awin UI…", applying: "Fixing…", salesforce: "Updating Salesforce…",
  held: "Waiting for you: check before the test transactions are deleted", waiting_sf: "Salesforce step pending", done: "Done", blocked: "Stopped", failed: "Failed", stopped: "Stopped"
};
const ICON = { running: null, ok: "✅", fail: "❌", skip: "➖", hold: "⏸️" };
const RES = { pass: "✅", fail: "❌", review: "⚠️", skipped: "➖" };

let view = "scans";
let activeTab = null;
let copied = "";
let confirmStop = ""; // the run whose Stop was clicked once: a second click within 4 s stops it
const STOPPABLE = ["running", "applying"];

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : String(kid));
  return el;
}

// ---------- start ----------
// The MID and "signed in" are on screen at once. Meanwhile the record tab is asked, in this
// order, for (1) the contract inputs: the record's marketing checklist, then the setup note and the
// "Implementation Checklist" Chatter post as backups, and (2) the record's other fields.
// The contract-input form appears only if the post is missing (or misses items).
const L = window.OIRLog;
const CONTENT_FILES = ["lib/log.js", "lib/fields.js", "lib/checks.js", "content/salesforce.js"].map((f) => "autofill/review/" + f);
const PARAMS = new URLSearchParams(location.search);
const RECORD_URL = /\/lightning\/r\/TSE__c\/([a-zA-Z0-9]{15,18})\/view/;
// The record tab this panel belongs to: the one in ?tab=, else an Implementation record in front
async function recordTab() {
  const id = Number(PARAMS.get("tab"));
  if (id) { const t = await chrome.tabs.get(id).catch(() => null); if (t) return t; }
  const tabs = await chrome.tabs.query({ active: true }).catch(() => []);
  return tabs.find((t) => RECORD_URL.test(t.url || "")) || tabs[0] || null;
}
// Signed in to Awin? The setup's own check (a classic Awin page, fetched with the browser's cookies)
const sessionCheck = (mid) => chrome.runtime.sendMessage({ action: "tcaSetupCheckSession", mid }).catch((e) => ({ signedIn: null, detail: e.message }));
async function askTab(tabId, action, extra) {
  const send = () => chrome.tabs.sendMessage(tabId, { action, ...(extra || {}) });
  try { return await send(); }
  catch (e) {
    // tab opened before the extension was (re)loaded: inject the content script once
    L.warn("popup", `${action}: no answer from the page (${e.message}); injecting the script`);
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
    return send();
  }
}

// After Run, or when a review of this record is running / just finished: no automatic Chatter
// search, only a button to start a new review (the form starts empty)
// "Start a new review" stays grey while that review is in progress: the TC stops it first (Stop review)
// or waits for it to end. renderRuns() unlocks it when the run's state changes.
function startAgainBox(text, run) {
  const box = document.getElementById("start");
  box.textContent = "";
  const btn = h("button", { class: "primary", "data-run": run ? run.id : null, onclick: () => renderStart({ force: true }) }, "Start a new review");
  box.append(h("div", { class: "box" }, h("div", {}, text), btn, h("div", { class: "muted lock-note" })));
  lockStart(run);
}
function lockStart(run) {
  const btn = document.querySelector("#start button[data-run]");
  if (!btn || !run || btn.dataset.run !== run.id) return;
  const busy = BUSY.includes(run.state);
  btn.disabled = busy;
  btn.title = busy ? "A review is in progress: stop it first, or wait for it to end" : "";
  const note = document.querySelector("#start .lock-note");
  if (note) note.textContent = busy ? (run.state === "held" ? "Choose below (carry on or stop) before starting a new review." : "Stop the review in progress (Stop review below) to start a new one.") : "";
}
const RECENT_MS = 10 * 60 * 1000;

// The panel reads the record (Chatter, record fields) only when asked: right after the 🔎 IR click that
// opened it, or on Start IR / Start a new review. Never by itself (e.g. after the history is cleared, or
// when Chrome shows the side panel again).
let idle = false;
const TAB_PARAM = Number(PARAMS.get("tab")) || null;
async function consumeClick() {
  const { oirPanelClick: c } = await chrome.storage.session.get("oirPanelClick").catch(() => ({}));
  if (!c || Date.now() - (c.at || 0) > 15000 || (c.tabId && TAB_PARAM && c.tabId !== TAB_PARAM)) return false;
  await chrome.storage.session.remove("oirPanelClick").catch(() => {});
  return true;
}
function idleBox() {
  const box = document.getElementById("start");
  box.textContent = "";
  idle = true;
  box.append(h("div", { class: "box" }, h("h2", {}, "Internal Review"),
    h("div", { class: "muted" }, "Nothing is read until you start: the record's checklist and fields are read when you click Start IR (or 🔎 IR on the record)."),
    h("button", { class: "primary", onclick: () => renderStart({ force: true }) }, "Start IR")));
}

async function renderStart(opts = {}) {
  const box = document.getElementById("start");
  box.textContent = "";
  idle = false;
  activeTab = await recordTab();
  const recId = ((activeTab && activeTab.url) || "").match(RECORD_URL);
  if (!opts.force && recId) {
    const all = await chrome.storage.local.get(null);
    const recent = Object.keys(all).filter((k) => k.startsWith(PREFIX)).map((k) => all[k])
      .filter((r) => r.recordId === recId[1] && (BUSY.includes(r.state) || Date.now() - (r.finishedAt || 0) < RECENT_MS))
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    if (recent) {
      startAgainBox(recent.state === "held"
        ? `A review of MID ${recent.awinId} is waiting for you below: check, then carry on or stop.`
        : recent.state === "stopped"
        ? `A review of MID ${recent.awinId} was stopped ${Math.round((Date.now() - recent.finishedAt) / 60000)} min ago for this record: see it below.`
        : ACTIVE.includes(recent.state)
        ? `A review of MID ${recent.awinId} is running for this record: follow it below.`
        : `A review of MID ${recent.awinId} finished ${Math.round((Date.now() - recent.finishedAt) / 60000)} min ago for this record: see it below.`, recent);
      return;
    }
  }
  if (!opts.force && !opts.fromClick) { idleBox(); return; }
  const draft = (await chrome.storage.session.get("oirDraft")).oirDraft || {};

  const pick = (name, opts, cur) => h("select", { name }, ...opts.map((o) => h("option", { value: o, selected: o === cur }, o)));
  const yn = (name, cur) => h("div", { class: "yn" }, ...["Yes", "No"].map((v) => h("label", {}, h("input", { type: "radio", name, value: v, checked: cur === (v === "Yes") }), " " + v)));
  const title = h("h2", {}, "Internal Review");
  const midInput = h("input", { type: "text", name: "mid", class: "mid", inputmode: "numeric", autocomplete: "off", placeholder: "MID, e.g. 131913", value: PARAMS.get("mid") || draft.mid || "" });
  const signed = h("input", { type: "checkbox", name: "signedIn", checked: !!draft.signedIn });
  const session = h("div", { class: "muted" });
  const midFrom = h("div", { class: "muted" }, PARAMS.get("mid") ? "From the record." : "");
  const clStatus = h("div", { class: "muted" });
  const clFields = h("div", {});
  const recStatus = h("div", { class: "muted" });
  const err = h("div", { class: "err" });
  // Run is never greyed out: clicked too early, it says what's missing (or starts once the record is read)
  const run = h("button", { type: "submit", class: "primary" }, "Run Internal Review");
  // For a TC who knows the details aren't on the record or in Chatter: all the fields at once, no waiting
  const byHand = h("button", { type: "button", class: "by-hand", onclick: () => openByHand() }, "Manually add information");
  const form = h("form", {}, title,
    h("label", { class: "row" }, h("span", {}, "MID of the programme to review"), midInput, midFrom),
    h("label", { class: "check" }, signed, h("span", {}, "I'm signed in to ui.awin.com in this browser")),
    session, clStatus, byHand, clFields, recStatus, err, run,
    h("button", { type: "button", class: "tabs-only", title: "What the 🔎 IR button used to do: the 11 Internal Review pages as a tab group, nothing filled or checked",
      onclick: () => { const mid = midInput.value.trim(); if (/^\d{3,}$/.test(mid)) chrome.runtime.sendMessage({ action: "openReviewTabs", mid, windowId: activeTab ? activeTab.windowId : undefined }); else err.textContent = "enter the MID"; } }, "Just open the IR tabs"),
    h("div", { class: "muted" }, "Runs in background tabs: you can keep working. Fixes are applied automatically, test transactions are deleted, Salesforce is updated and a short report is posted to Chatter."));
  box.append(h("div", { class: "box" }, form));
  midInput.focus();

  // The Awin sign-in, checked by itself: ticks the box when signed in, offers a sign-in when not.
  // (Can't tell: the box stays for the TC to tick.) Checked again when the MID changes.
  let checkedFor = "";
  async function checkSession() {
    const mid = midInput.value.trim();
    if (!/^\d{3,}$/.test(mid) || mid === checkedFor) return;
    checkedFor = mid;
    spin(session, "Checking you're signed in to Awin…");
    const a = await sessionCheck(mid);
    if (midInput.value.trim() !== mid) return;
    session.textContent = "";
    if (a && a.signedIn === true) {
      signed.checked = true;
      session.append(h("div", { class: "ok-line" }, "✅ Signed in to Awin"));
    } else if (a && a.signedIn === false) {
      signed.checked = false;
      session.append(h("div", { class: "warn-line" }, `Not signed in to Awin (${a.detail || "sign-in asked"}). `,
        h("button", { type: "button", onclick: () => chrome.tabs.create({ url: "https://ui.awin.com/", windowId: activeTab ? activeTab.windowId : undefined, active: true }) }, "Sign in to Awin"),
        h("button", { type: "button", onclick: () => { checkedFor = ""; checkSession(); } }, "Check again")));
    } else session.append(h("div", { class: "muted" }, `Couldn't check the Awin sign-in${a && a.detail ? ` (${a.detail})` : ""}: tick the box if you are signed in.`));
    validate();
  }
  midInput.addEventListener("change", checkSession);
  midInput.addEventListener("input", () => { midFrom.textContent = ""; });
  // The MID, when the 🔎 click couldn't read it: from the setup note, then the record's Awin Program ID
  // (MID 0 = the advertiser isn't created in Awin yet: never used)
  function fillMid(mid, from) {
    mid = String(mid || "").trim();
    if (midInput.value.trim() || !/^\d{3,}$/.test(mid)) return;
    midInput.value = mid;
    midFrom.textContent = `From ${from}.`;
    checkSession();
    validate();
  }

  // byHand: "Manually add information" was clicked: the automatic reading of the inputs stops, and
  // what it found is not used (the record's other fields are still read: the review needs them)
  const state = { checklist: null, record: null, missing: [], pre: {}, tabError: "", problems: [], byHand: false, pending: false, starting: false };
  const spin = (el, text) => { el.textContent = ""; el.append(h("span", { class: "spin" }), " " + text); };

  const values = () => {
    const fd = new FormData(form);
    const v = (k) => (fd.get(k) === null ? undefined : String(fd.get(k)).trim());
    const inputs = Object.assign({}, state.pre);
    if (v("commissionType") !== undefined) { inputs.commissionType = v("commissionType"); inputs.commissionValue = v("commissionValue"); }
    if (fd.get("autoApprove") !== null) inputs.autoApprove = fd.get("autoApprove") === "Yes";
    if (v("validationDays") !== undefined) inputs.validationDays = /^\d+$/.test(v("validationDays")) ? Number(v("validationDays")) : null;
    if (v("trackingFeeType") !== undefined) { inputs.trackingFeeType = v("trackingFeeType"); inputs.trackingFeeValue = v("trackingFeeValue"); }
    if (v("offerOverride") !== undefined) inputs.offerOverride = v("offerOverride");
    return { mid: v("mid") || "", signedIn: fd.get("signedIn") !== null, inputs };
  };
  const validate = () => {
    const { mid, signedIn, inputs } = values();
    chrome.storage.session.set({ oirDraft: { mid, signedIn } });
    const problems = [];
    if (!/^\d{3,}$/.test(mid)) problems.push("enter the MID");
    else if (state.record && /^\d+$/.test(String(state.record.sf.awinId || "")) && state.record.sf.awinId !== mid) problems.push(`this record's Awin Program ID is ${state.record.sf.awinId}`);
    if (!signedIn) problems.push("tick “signed in”");
    if (state.tabError) problems.push(state.tabError);
    else if (!state.checklist || !state.record) problems.push("still reading the record…");
    else { const miss = C.missingInputs(inputs); if (miss.length) problems.push("missing: " + miss.join(", ")); }
    state.problems = problems;
    err.textContent = state.pending && problems.length === 1 && problems[0] === "still reading the record…"
      ? "Starts as soon as the record is read…"
      : mid || signedIn ? problems.join(" · ") : "";
    return !problems.length;
  };
  // Run clicked while the record is still being read: it starts by itself once the reading is done
  // (unless something else is missing by then, which is shown instead)
  const startWhenRead = () => {
    if (!state.pending) return;
    const waiting = !validate() && state.problems.length === 1 && state.problems[0] === "still reading the record…";
    if (waiting) return;
    state.pending = false;
    if (validate()) start();
  };
  form.addEventListener("input", validate);
  form.addEventListener("change", validate);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (validate()) { start(); return; }
    if (state.problems.length === 1 && state.problems[0] === "still reading the record…") { state.pending = true; validate(); }
  });
  async function start() {
    if (state.starting) return;
    state.starting = true;
    const { mid, signedIn, inputs } = values();
    const cl = state.checklist;
    const collected = { recordId: state.record.recordId, recordUrl: state.record.recordUrl, sf: state.record.sf, checklist: cl };
    const res = await chrome.runtime.sendMessage({
      action: "oirStart", mid, signedIn, inputs, tabId: activeTab.id, collected,
      inputsSource: state.byHand ? "form" : [cl.recordChecklist && "record", cl.setupNote && "setup note", cl.checklistPost && "checklist", (!cl.found || state.missing.length) && "form"].filter(Boolean).join(" + ") || "form"
    });
    if (!res || !res.ok) { L.error("popup", "could not start:", res && res.error); err.textContent = (res && res.error) || "Could not start."; state.starting = false; return; }
    L.info("popup", `review started for MID ${mid}`, res.runId);
    // clear the form and its saved draft, so reopening the popup does not start over
    await chrome.storage.session.remove("oirDraft");
    form.reset();
    startAgainBox(`Review of MID ${mid} started: follow it below.`, { id: res.runId, state: "running" });
  }

  // The input fields, each added once: the ones still missing after the search, or all of them by hand.
  // Prefilled with what the record and Chatter gave so far.
  const FIELDS = ["Base commission", "Validation period in contract", "Platform Offer", "Auto-approve publishers", "Tracking fee"];
  function addField(name) {
    if (clFields.querySelector(`[data-field="${name}"]`)) return;
    const pre = state.pre;
    let el = null;
    if (name === "Base commission") el = h("label", { class: "row" }, h("span", {}, "Base commission"),
      h("div", { class: "pair" }, pick("commissionType", ["Percentage", "Fixed"], pre.commissionType || "Percentage"), h("input", { type: "text", name: "commissionValue", value: pre.commissionValue || "", placeholder: "8" })));
    else if (name === "Auto-approve publishers") el = h("div", { class: "row" }, h("span", {}, "Auto-approve publishers"), yn("autoApprove", pre.autoApprove),
      h("div", { class: "muted" }, "Neither ticked: manual approval, as the setup sets it."));
    else if (name === "Validation period in contract") el = h("label", { class: "row" }, h("span", {}, "Validation period (days)"), h("input", { type: "text", name: "validationDays", value: pre.validationDays ?? "", placeholder: "30" }));
    else if (name === "Tracking fee") el = h("label", { class: "row" }, h("span", {}, "Tracking fee"),
      h("div", { class: "pair" }, pick("trackingFeeType", ["Percentage", "Fixed"], pre.trackingFeeType || "Percentage"), h("input", { type: "text", name: "trackingFeeValue", value: pre.trackingFeeValue || "", placeholder: "30" })));
    else if (name === "Platform Offer") el = h("label", { class: "row" }, h("span", {}, "Platform Offer"),
      h("select", { name: "offerOverride" }, h("option", { value: "" }, "Choose…"), ...["Access", "Accelerate", "Advanced"].map((o) => h("option", { value: o, selected: pre.offerOverride === o }, o))));
    if (!el) return;
    el.dataset.field = name;
    clFields.append(el);
  }
  function openByHand() {
    state.byHand = true;
    byHand.hidden = true;
    state.pre = {}; // nothing from the automatic reading: only what the TC types
    for (const el of Array.from(clFields.children)) el.remove();
    for (const name of FIELDS) addField(name); // tracking fee included (optional)
    // stop the automatic reading (marketing checklist, setup note, Chatter) now; the record's other
    // fields are read straight away
    if (!state.checklist && activeTab) askTab(activeTab.id, "oirStopSearch").catch(() => {});
    clStatus.textContent = "";
    clStatus.append(h("div", { class: "muted" }, "Automatic reading stopped: fill in the details below."));
    const first = clFields.querySelector('[name="commissionValue"]');
    if (first) first.focus();
    validate();
  }
  validate();
  checkSession();

  const isRecord = activeTab && RECORD_URL.test(activeTab.url || "");
  if (!isRecord) {
    state.tabError = "open an Implementation record in Salesforce";
    clStatus.textContent = "Open an Implementation record (TSE) in Salesforce, then click the icon again.";
    validate();
    return;
  }

  // 1. Chatter first
  // the record tab stays on Chatter (loading older posts if needed) until the post is read
  const t0 = Date.now();
  spin(clStatus, "Reading the record's marketing checklist, then the setup note and “Implementation Checklist” in Chatter…");
  const tick = setInterval(() => !state.byHand && spin(clStatus, `Reading the record's marketing checklist, then the setup note and “Implementation Checklist” in Chatter… ${Math.round((Date.now() - t0) / 1000)} s (loading older posts if needed)`), 1000);
  let cl;
  const midNow = midInput.value.trim();
  try { cl = await askTab(activeTab.id, "oirChecklist", /^\d{3,}$/.test(midNow) ? { mid: midNow } : {}); } catch (e) { cl = { ok: false, error: e.message }; }
  clearInterval(tick);
  if (state.byHand && cl && cl.ok) {
    // stopped by "Manually add information": its findings are not used
    state.checklist = cl.checklist;
    state.missing = [];
    validate();
  } else if (!cl || !cl.ok) {
    L.error("popup", "reading the Chatter failed:", cl && cl.error);
    state.tabError = "could not read the record: reload the Salesforce page";
    clStatus.textContent = ""; clStatus.append(h("div", { class: "err" }, (cl && cl.error) || "Could not read the record. Reload the page and try again."));
    validate();
    startWhenRead();
    return;
  }
  if (!state.byHand) {
    state.checklist = cl.checklist;
    if (cl.checklist.setupNote) fillMid(cl.checklist.setupNote.mid, "the setup note");
    state.pre = cl.checklist.inputs || {};
    state.missing = cl.checklist.found ? cl.checklist.missing : C.missingInputs({});
    clStatus.textContent = "";
    const k = cl.checklist;
    // where the inputs come from: the record's marketing checklist, then the setup note (the backup), then
    // the checklist post (the contract's approval), then the form
    const from = k.recordChecklist
      ? `the record's marketing checklist${k.setupNote ? " (setup note as backup)" : ""}${k.checklistPost ? " (approval from “Implementation Checklist”)" : ""}`
      : k.setupNote ? (k.checklistPost ? "the setup note (approval from “Implementation Checklist”)" : "the setup note") : "“Implementation Checklist”";
    if (k.stopped && !k.found) clStatus.append(h("div", { class: "muted" }, "Chatter search stopped: enter the details below."));
    else if (!k.found) clStatus.append(h("div", { class: "warn-line" }, `Nothing on the record's marketing checklist, and no setup note and no “Implementation Checklist” in the ${k.posts || 0} post(s) of this record's Chatter. Fill in the inputs:`));
    else if (state.missing.length) clStatus.append(h("div", { class: "warn-line" }, `Read from ${from}, but some inputs are missing. Fill them in:`));
    else clStatus.append(h("div", { class: "ok-line" }, `✅ From ${from}: `, C.inputsLine(state.pre)));
    if (k.setupNote && k.setupNote.mid && midInput.value.trim() && k.setupNote.mid !== midInput.value.trim()) clStatus.append(h("div", { class: "warn-line" }, `The setup note is for MID ${k.setupNote.mid}.`));
    for (const d of k.differences || []) clStatus.append(h("div", { class: "muted" }, `${d}.`));
    for (const name of FIELDS) if (state.missing.includes(name)) addField(name);
    validate();
  }

  // 2. Record fields
  spin(recStatus, "Reading the record's fields…");
  let rec;
  try { rec = await askTab(activeTab.id, "oirRecord"); } catch (e) { rec = { ok: false, error: e.message }; }
  if (!rec || !rec.ok) {
    L.error("popup", "reading the record failed:", rec && rec.error);
    state.tabError = "could not read the record's fields";
    recStatus.textContent = ""; recStatus.append(h("div", { class: "err" }, (rec && rec.error) || "Could not read the record's fields."));
    validate();
    startWhenRead();
    return;
  }
  state.record = rec;
  fillMid(rec.sf.awinId, "the record's Awin Program ID");
  title.textContent = rec.sf.name || "Implementation record";
  recStatus.textContent = rec.sf.awinId ? `Record: Awin Program ID ${rec.sf.awinId}` : "Record read (no Awin Program ID on it)";
  validate();
  startWhenRead();
}

// ---------- runs ----------
function stepList(run) {
  return h("ul", { class: "steps" }, ...(run.steps || []).map((s) =>
    h("li", { class: s.status }, h("span", { class: "ic" }, s.status === "running" ? h("span", { class: "spin" }) : ICON[s.status] || ""),
      h("span", {}, s.label, s.detail ? h("span", { class: "d" }, s.detail) : null))));
}

// A held run: what needs a look, the test transactions kept, and the TC's two choices
function holdBox(run) {
  const box = h("div", { class: "hold" });
  const go = (choice, btn) => {
    box.querySelectorAll("button").forEach((b) => { b.disabled = true; });
    btn.textContent = choice === "delete" ? "Deleting…" : "Finishing…";
    chrome.runtime.sendMessage({ action: "oirResume", runId: run.id, choice });
  };
  // To check the test transactions: Tracking diagnosis, where they show up (not the page that deletes them).
  const wizard = window.OIRFields.PAGES.find((p) => p.key === "wizard");
  const diagnosis = (run.pages && run.pages.wizard) || (wizard && wizard.url(run.loc || "us", run.awinId));
  box.append(
    h("div", {}, h("b", {}, "Test transactions kept: "), run.hold.refs || "—"),
    h("div", {}, "Check these first (they'll also be in the Chatter report):"),
    h("ul", {}, ...run.hold.look.map((l) => h("li", {}, l))));
  const del = h("button", { class: "primary", onclick: () => go("delete", del) }, "Carry on and delete test transactions");
  const keep = h("button", { onclick: () => go("keep", keep) }, "Stop: keep them");
  const row = h("div", {}, del, keep);
  if (diagnosis) row.append(h("button", { onclick: () => chrome.tabs.create({ url: diagnosis, active: true }) }, "Open Tracking diagnosis"));
  box.append(row, h("div", { class: "muted" }, "Either way, the review then updates Salesforce and posts its report. Stop leaves the test transactions in place and says so in the report."));
  return box;
}

// A short sound when a review starts waiting for a sign-in (once per wait). Chrome may keep an extension
// page silent until it has been clicked: then the notification and the box on the record page remain.
const beeped = new Set();
function beep() {
  try {
    const ctx = new AudioContext();
    [[880, 0], [660, 0.18]].forEach(([f, t]) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.2, ctx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.16);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.17);
    });
    setTimeout(() => ctx.close().catch(() => {}), 800);
  } catch (e) { /* no sound here */ }
}

// Awin asked to sign in during the review: a link to the tab that asked. The review waits, and goes on
// by itself from that page once the TC is signed in.
function signinBox(run) {
  const link = h("a", { href: "#", onclick: (e) => { e.preventDefault(); chrome.runtime.sendMessage({ action: "oirShowSignin", runId: run.id }).catch(() => {}); } }, "Sign in to Awin");
  return h("div", { class: "warn-line signin" }, "Awin asked you to sign in (the session ran out). ", link,
    h("div", { class: "muted" }, "Sign in there: the review goes on by itself from the page where it stopped."));
}

// Stop a review that is reading or fixing. Two clicks, so a stray one doesn't stop it.
function stopButton(run) {
  const sure = confirmStop === run.id;
  const b = h("button", { class: "stop", title: "Stops the review: no new read or fix starts. Fixes already made stay made; test transactions are kept; Salesforce and Chatter are not updated",
    onclick: async () => {
      if (!sure) {
        confirmStop = run.id; renderRuns();
        setTimeout(() => { if (confirmStop === run.id) { confirmStop = ""; renderRuns(); } }, 4000);
        return;
      }
      confirmStop = "";
      b.disabled = true; b.textContent = "Stopping…";
      const r = await chrome.runtime.sendMessage({ action: "oirStop", runId: run.id }).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) { L.warn("popup", "stop:", r && r.error); b.textContent = (r && r.error) || "Could not stop"; }
    } }, sure ? "Click again to stop" : "Stop review");
  return b;
}

function card(run) {
  const el = h("div", { class: `box run ${run.state}` });
  el.append(h("div", {}, h("b", {}, run.name || "Programme"), ` · MID ${run.awinId}`));
  el.append(h("div", { class: "status" }, run.signin && STOPPABLE.includes(run.state) ? "Waiting for you: sign in to Awin" : STATE[run.state] || run.state, run.error ? `: ${run.error}` : ""));
  if (run.signin && STOPPABLE.includes(run.state)) {
    el.append(signinBox(run));
    const k = run.id + "|" + run.signin.at;
    if (!beeped.has(k)) { beeped.add(k); beep(); }
  }
  el.append(h("div", { class: "muted" }, `Inputs (${run.inputsSource || "form"}): ${C.inputsLine(run.inputs)}`));
  if (view === "history") el.append(h("div", { class: "muted" }, new Date(run.startedAt).toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })));

  if (run.result && !ACTIVE.includes(run.state)) {
    const n = (k) => run.result.checks.filter((c) => c.result === k).length;
    el.append(h("div", { class: "counts" }, ...["pass", "fail", "review", "skipped"].map((k) => h("span", { class: k }, `${n(k)} ${k}`))));
  }
  const showSteps = ACTIVE.includes(run.state) || view === "history" || run.state !== "done";
  if (showSteps) el.append(stepList(run));
  if (run.state === "held" && run.hold) el.append(holdBox(run));
  else el.append(h("details", {}, h("summary", {}, "Steps"), stepList(run)));

  if (run.result) {
    const list = h("ul", { class: "checks" });
    let area = null;
    for (const c of run.result.checks) {
      if (c.area !== area) { area = c.area; list.append(h("li", { class: "area" }, area)); }
      list.append(h("li", {}, `${RES[c.result] || ""} ${c.check}: ${c.ui}${c.expected ? ` (expected ${c.expected})` : ""}${c.note ? ` · ${c.note}` : ""}`));
    }
    el.append(h("details", {}, h("summary", {}, "All checks"), list));
  }
  if (run.chatterText) el.append(h("details", {}, h("summary", {}, "Chatter comment"), h("pre", {}, run.chatterText)));

  const btns = h("div", {});
  if (STOPPABLE.includes(run.state)) btns.append(stopButton(run));
  if (["waiting_sf", "done"].includes(run.state) && (!(run.sfUpdate && run.sfUpdate.ok) || !(run.chatter && run.chatter.ok))) {
    btns.append(h("button", { class: "primary", onclick: () => chrome.runtime.sendMessage({ action: "oirRetrySf", runId: run.id }) }, "Retry Salesforce + Chatter"));
  }
  if (run.result) btns.append(h("button", { onclick: async () => {
    const r = await chrome.runtime.sendMessage({ action: "oirChatterText", runId: run.id });
    if (r && r.ok) { await navigator.clipboard.writeText(r.text); copied = run.id + "c"; renderRuns(); setTimeout(() => { copied = ""; renderRuns(); }, 2500); }
  } }, copied === run.id + "c" ? "Copied ✓" : "Copy Chatter text"));
  btns.append(h("button", { title: "Steps, warnings and errors of this run (also in the console, filter “[Optimus IR]”)", onclick: async () => {
    const log = [`Optimus IR v${run.version} · MID ${run.awinId} · ${run.state}${run.error ? " · " + run.error : ""}`,
      ...(run.steps || []).map((x) => `${x.status.toUpperCase()} ${x.label}${x.detail ? " · " + x.detail : ""}`), "", ...(run.log || [])].join("\n");
    await navigator.clipboard.writeText(log); copied = run.id + "l"; renderRuns(); setTimeout(() => { copied = ""; renderRuns(); }, 2500);
  } }, copied === run.id + "l" ? "Copied ✓" : "Copy debug log"));
  if (!BUSY.includes(run.state)) {
    btns.append(h("button", { title: "Opens the Awin pages again and records their structure (labels, ids, columns; no values)",
      onclick: () => chrome.runtime.sendMessage({ action: "oirDescribe", runId: run.id }) }, "Describe pages"));
  }
  if (run.diagnostics) btns.append(h("button", { onclick: async () => {
    await navigator.clipboard.writeText(JSON.stringify(run.diagnostics, null, 2)); copied = run.id + "d"; renderRuns(); setTimeout(() => { copied = ""; renderRuns(); }, 2500);
  } }, copied === run.id + "d" ? "Copied ✓" : "Copy page structure"));
  el.append(btns);
  if (!BUSY.includes(run.state)) el.append(h("button", { class: "x", title: "Remove", onclick: () => chrome.storage.local.remove(PREFIX + run.id) }, "×"));
  return el;
}

async function renderRuns() {
  const all = await chrome.storage.local.get(null);
  const now = Date.now();
  let runs = Object.keys(all).filter((k) => k.startsWith(PREFIX)).map((k) => all[k]).sort((a, b) => b.startedAt - a.startedAt);
  if (view === "scans") runs = runs.filter((r) => BUSY.includes(r.state) || r.state === "waiting_sf" || now - (r.finishedAt || now) < DONE_VISIBLE_MS);
  const box = document.getElementById("runs");
  // keep open <details> open across re-renders
  const openKeys = new Set(Array.from(box.querySelectorAll("details[open]")).map((d) => d.dataset.k));
  box.textContent = "";
  runs.forEach((r) => {
    const c = card(r);
    c.querySelectorAll("details").forEach((d, i) => { d.dataset.k = r.id + i; if (openKeys.has(d.dataset.k)) d.open = true; });
    box.append(c);
  });
  const lockId = (document.querySelector("#start button[data-run]") || {}).dataset;
  if (lockId && lockId.run && all[PREFIX + lockId.run]) lockStart(all[PREFIX + lockId.run]);
  document.getElementById("historyBtn").textContent = view === "history" ? "← Back" : "History";
  const empty = document.getElementById("empty");
  empty.textContent = runs.length ? "" : view === "history" ? "No reviews yet." : "";
}

document.addEventListener("DOMContentLoaded", () => {
  const m = chrome.runtime.getManifest();
  document.getElementById("v").textContent = `v${OIR_VERSION} · ${m.version_name || m.version}`;
  document.getElementById("opts").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("autofill/options.html#review") }));
  document.getElementById("historyBtn").addEventListener("click", () => { view = view === "history" ? "scans" : "history"; renderRuns(); });
  consumeClick().then((fromClick) => renderStart({ fromClick }));
  renderRuns();
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === "local" && Object.keys(c).some((k) => k.startsWith(PREFIX))) renderRuns();
    // 🔎 IR clicked again while this panel waits for a start: that click starts it
    if (area === "session" && c.oirPanelClick && c.oirPanelClick.newValue && idle) consumeClick().then((ok) => { if (ok && idle) renderStart({ fromClick: true }); });
  });
});
