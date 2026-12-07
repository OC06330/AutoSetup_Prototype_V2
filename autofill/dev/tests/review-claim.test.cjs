// The Internal Review and the setup share a list of which tool is working on which programme (MID).
// A review that gets stuck never finishes, so the watchdog that stops it must also let go of its MID;
// otherwise the setup would refuse that programme until the extension restarts.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..", "..", "..");   // the extension's folder

// A background worker where storage works and every other Chrome call never answers, so a review that
// starts gets stuck at its first step, as a real one does when a page never answers.
function worker() {
  const store = {};
  const listeners = { msg: [], alarm: [] };
  const never = () => new Promise(() => {});
  const stuck = new Proxy(function () {}, { get: (t, k) => (k === "then" ? undefined : stuck), apply: never });
  const chrome = {
    runtime: { getManifest: () => ({ version: "9.9.9" }), onMessage: { addListener: (f) => listeners.msg.push(f) }, onStartup: { addListener() {} }, getPlatformInfo() {} },
    storage: { local: {
      get: async (k) => (k === null ? { ...store } : typeof k === "string" ? (k in store ? { [k]: structuredClone(store[k]) } : {}) : {}),
      set: async (o) => { for (const [k, v] of Object.entries(o)) store[k] = structuredClone(v); },
      remove: async (k) => { delete store[k]; }
    } },
    alarms: { create() {}, clear() {}, onAlarm: { addListener: (f) => listeners.alarm.push(f) } },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener() {} }, onRemoved: { addListener() {} }, update: never },
    notifications: { create() {}, onClicked: { addListener() {} }, clear() {} },
    tabs: stuck, tabGroups: stuck, scripting: stuck
  };
  // The review's timers are recorded, so the test can stop them: a stuck review keeps its keep-awake
  // timer going, which would keep the test run from ever ending.
  const timers = [];
  const track = (start) => (...args) => { const t = start(...args); timers.push(t); return t; };
  const stop = () => timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
  const ctx = vm.createContext({ chrome, console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout: track(setTimeout), clearTimeout, setInterval: track(setInterval), clearInterval,
    URL, crypto, structuredClone, Promise, Date, JSON, Math, Object, Array, String, Number, RegExp, Error, Set, Map });
  ctx.self = ctx; ctx.globalThis = ctx;
  ctx.importScripts = (...files) => files.forEach((f) => vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), ctx, { filename: f }));
  ctx.importScripts("autofill/setup/background.js", "autofill/review/background.js");   // the shared list comes from the setup's file
  const send = (msg) => new Promise((res) => { for (const f of listeners.msg) if (f(msg, {}, res) === true) return; });
  return { ctx, store, send, stop, alarm: () => Promise.all(listeners.alarm.map((f) => f({ name: "oirWatchdog" }))) };
}

test("review: a stuck review's MID is let go of when the watchdog stops it, so the setup can start", async (t) => {
  const w = worker();
  t.after(w.stop);
  const inputs = { commissionType: "Percentage", commissionValue: "8", autoApprove: false, validationDays: 45, trackingFeeType: "Percentage", trackingFeeValue: "30", offerOverride: "Accelerate" };
  const res = await w.send({ action: "oirStart", mid: "131530", signedIn: true, inputs, tabId: 99,
    collected: { recordId: "a0CTr0000E880fGMQQ", recordUrl: "https://awin.lightning.force.com/lightning/r/TSE__c/a0CTr0000E880fGMQQ/view", sf: { awinId: "131530" } } });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.ctx.TCABusy.holder("131530"), "review", "claimed while it works");

  // seven minutes without progress
  const key = "oirRun_" + res.runId;
  for (let i = 0; i < 50 && !w.store[key]; i++) await new Promise((r) => setTimeout(r, 10));
  w.store[key].updatedAt = w.store[key].startedAt = Date.now() - 7 * 60 * 1000;
  await w.alarm();
  assert.equal(w.store[key].state, "failed");
  assert.equal(w.ctx.TCABusy.holder("131530"), null, "let go of, though its run never ended");
});
