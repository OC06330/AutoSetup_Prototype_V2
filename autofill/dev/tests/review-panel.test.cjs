// Ported from Optimus IR's own test/popup.smoke.js (autofill/review/). Run by `npm test` with the prototype's tests.
// popup.html/popup.js are panel.html/panel.js here.
// Popup: no automatic Chatter search when this record has a running/recent review; form cleared after Run.
// (needs jsdom: npm i -D jsdom) node test/popup.smoke.js
const { JSDOM } = require("jsdom");
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..", "..", "review");
const ok = (c, m) => { if (!c) { console.error("FAIL", m); process.exitCode = 1; } else console.log("ok  ", m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REC = "a0CTr0000E880fGMQQ";

function popup(runs) {
  const html = fs.readFileSync(path.join(root, "panel.html"), "utf8").replace(/<script[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "chrome-extension://x/popup.html" });
  const w = dom.window;
  const local = Object.assign({}, runs), session = { oirPanelClick: { at: Date.now() } }, sent = [], msgs = [];
  w.chrome = {
    runtime: { getManifest: () => ({ version: "test" }), sendMessage: async (m) => { sent.push(m.action); msgs.push(m); return { ok: true, runId: "r2" }; }, openOptionsPage: () => {} },
    tabs: {
      query: async () => [{ id: 7, url: `https://awin.lightning.force.com/lightning/r/TSE__c/${REC}/view` }],
      sendMessage: async (id, m) => {
        sent.push(m.action);
        if (m.action === "oirChecklist") return { ok: true, checklist: { found: true, inputs: { commissionType: "Percentage", commissionValue: "8", autoApprove: false, validationDays: 30, trackingFeeType: "Percentage", trackingFeeValue: "30", offerOverride: "Accelerate" }, missing: [] } };
        return { ok: true, recordId: REC, recordUrl: "u", sf: { awinId: "131530", name: "Breggz" } };
      }
    },
    storage: {
      local: { get: async (k) => (k === null ? JSON.parse(JSON.stringify(local)) : {}) },
      session: { get: async (k) => (k in session ? { [k]: session[k] } : {}), set: async (o) => Object.assign(session, o), remove: async (k) => { delete session[k]; } },
      onChanged: { addListener: () => {} }
    },
    scripting: { executeScript: async () => [] }
  };
  w.chrome.tabs.create = async (o) => { msgs.push({ action: "tabs.create", url: o.url }); };
  w.navigator.clipboard = { writeText: async () => {} };
  for (const f of ["lib/log.js", "lib/fields.js", "lib/checks.js", "panel.js"]) w.eval(fs.readFileSync(path.join(root, f), "utf8"));
  w.console.info = () => {};
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { w, sent, session, msgs };
}
const running = { [`oirRun_r1`]: { id: "r1", recordId: REC, awinId: "131530", state: "applying", startedAt: Date.now(), steps: [], inputs: {}, log: [] } };

(async () => {
  // 1. a review is running for this record: no Chatter search on open
  let p = popup(running);
  await sleep(300);
  const startText = p.w.document.getElementById("start").textContent;
  ok(!p.sent.includes("oirChecklist") && /is running for this record/.test(startText), "running review: popup does not search Chatter again");
  const again = Array.from(p.w.document.querySelectorAll("#start button")).find((b) => /Start a new review/.test(b.textContent));
  ok(again && again.disabled && /Stop the review in progress/.test(startText), "running review: Start a new review is grey until it is stopped");
  again.disabled = false; // as once the review has stopped
  // ... until "Start a new review"
  Array.from(p.w.document.querySelectorAll("#start button")).find((b) => /Start a new review/.test(b.textContent)).click();
  await sleep(300);
  ok(p.sent.includes("oirChecklist") && p.sent.includes("oirRecord"), "Start a new review: searches Chatter, then reads the record");

  // 2. no recent review: search, fill MID + signed in, Run -> form cleared, draft removed
  p = popup({});
  await sleep(300);
  const d = p.w.document;
  const mid = d.querySelector('input[name="mid"]'); mid.value = "131530"; mid.dispatchEvent(new p.w.Event("input", { bubbles: true }));
  const cb = d.querySelector('input[name="signedIn"]'); cb.checked = true; cb.dispatchEvent(new p.w.Event("change", { bubbles: true }));
  ok(p.session.oirDraft && p.session.oirDraft.mid === "131530", "while typing, the MID is kept as a draft");
  d.querySelector("#start form").dispatchEvent(new p.w.Event("submit", { cancelable: true }));
  await sleep(300);
  ok(p.sent.includes("oirStart") && !p.session.oirDraft && !d.querySelector('input[name="mid"]') && /started/.test(d.getElementById("start").textContent),
    "after Run: draft removed, form replaced by 'started' + Start a new review");

  // 3. a review held before deleting the test transactions: what to check, and the two choices
  for (const [label, choice] of [["Carry on and delete test transactions", "delete"], ["Stop: keep them", "keep"]]) {
    const held = { oirRun_r3: { id: "r3", recordId: REC, awinId: "131530", state: "held", startedAt: Date.now(), inputs: {}, log: [],
      steps: [{ key: "hold", label: "Test transactions: kept until you choose", status: "hold", detail: "1 thing(s) to check first" }],
      hold: { refs: "T1, T2", look: ["To check: Tracking fee 30 (expected 25 (checklist))"], at: Date.now() } } };
    p = popup(held);
    await sleep(300);
    const doc = p.w.document, card = doc.querySelector(".run.held");
    ok(card && /Waiting for you/.test(card.textContent) && /T1, T2/.test(card.textContent) && /To check: Tracking fee 30/.test(card.textContent),
      `held (${choice}): the card shows the kept test transactions and what to check`);
    ok(/waiting for you below/.test(doc.getElementById("start").textContent) && !p.sent.includes("oirChecklist"), `held (${choice}): no new review offered on top of it`);
    ok(!card.querySelector("button.x") && !Array.from(card.querySelectorAll("button")).some((b) => /Describe pages/.test(b.textContent)), `held (${choice}): can't be removed or re-described while waiting`);
    const btn = Array.from(card.querySelectorAll(".hold button")).find((b) => b.textContent === label);
    btn.click();
    await sleep(50);
    const m = p.msgs.find((x) => x.action === "oirResume");
    ok(m && m.runId === "r3" && m.choice === choice && Array.from(card.querySelectorAll(".hold button")).every((b) => b.disabled), `held: "${label}" sends ${choice} once and disables the buttons`);
  }

  // 4. checking the kept test transactions opens Tracking diagnosis (where they show up), not the page that deletes them
  for (const [pages, want] of [[{ wizard: "https://ui.awin.com/advertiser-integration-tool/trackingwizard/gb/awin/merchant/131530" }, "https://ui.awin.com/advertiser-integration-tool/trackingwizard/gb/awin/merchant/131530"],
    [{}, "https://ui.awin.com/advertiser-integration-tool/trackingwizard/us/awin/merchant/131530"]]) {
    p = popup({ oirRun_r4: { id: "r4", recordId: REC, awinId: "131530", state: "held", startedAt: Date.now(), inputs: {}, log: [], pages,
      steps: [], hold: { refs: "T1", look: ["Test transaction not found in Tracking diagnosis | CHECK"], at: Date.now() } } });
    await sleep(300);
    const card = p.w.document.querySelector(".run.held");
    const open = Array.from(card.querySelectorAll(".hold button")).find((b) => b.textContent === "Open Tracking diagnosis");
    ok(open && !Array.from(card.querySelectorAll(".hold button")).some((b) => /Open Test transactions/.test(b.textContent)), "held: the check button is Open Tracking diagnosis");
    open.click();
    await sleep(20);
    const made = p.msgs.find((x) => x.action === "tabs.create");
    ok(made && made.url === want && !/test-transactions/.test(made.url), `held: it opens ${want}`);
  }

  // 5. Stop review: on a review that reads or fixes, two clicks (the first only asks to click again)
  p = popup(running);
  await sleep(300);
  const stopBtn = () => Array.from(p.w.document.querySelectorAll(".run.applying button")).find((b) => /stop/i.test(b.textContent));
  ok(stopBtn() && stopBtn().textContent === "Stop review", "running review: its card has Stop review");
  stopBtn().click();
  await sleep(100);
  ok(!p.msgs.some((x) => x.action === "oirStop") && stopBtn().textContent === "Click again to stop", "stop: the first click only asks to click again");
  stopBtn().click();
  await sleep(50);
  const stop = p.msgs.filter((x) => x.action === "oirStop");
  ok(stop.length === 1 && stop[0].runId === "r1", "stop: the second click sends oirStop for that review");
  for (const st of ["salesforce", "held", "done", "stopped"]) {
    p = popup({ oirRun_r5: { id: "r5", recordId: REC, awinId: "131530", state: st, startedAt: Date.now(), finishedAt: Date.now(), steps: [], inputs: {}, log: [],
      hold: { refs: "T1", look: ["x"], at: Date.now() }, error: st === "stopped" ? "stopped by you" : undefined } });
    await sleep(300);
    const card = p.w.document.querySelector(".run");
    ok(card && !Array.from(card.querySelectorAll("button")).some((b) => /Stop review/.test(b.textContent)), `${st}: no Stop review`);
    if (st === "stopped") ok(/Stopped: stopped by you/.test(card.textContent) && /was stopped/.test(p.w.document.getElementById("start").textContent), "stopped: the card and the panel say so");
  }
})();
