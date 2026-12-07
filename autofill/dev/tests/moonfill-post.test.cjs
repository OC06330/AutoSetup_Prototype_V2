// Moonfill's Chatter post (../../../salesforce.js): it takes the shared record lock (autofill/lock.js) before
// typing, so it never types into the Chatter box while another tool is posting or editing the record.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const root = path.join(__dirname, "..", "..", "..");   // the extension's folder
const REC = "a0CTr0000E880fGMQQ";

// A record page with a Chatter box whose Share button empties the box, as Salesforce's does.
function recordPage() {
  const dom = new JSDOM(`<html><body><div class="oneContent active">
    <a data-tab-value="collaborateTab" aria-selected="true">Chatter</a>
    <div class="forceChatterMessageBodyInputRichTextEditor"><div class="ql-editor" contenteditable="true"></div></div>
    <button class="cuf-publisherShareButton qe-textPostDesktop">Share</button></div></body></html>`,
  { runScripts: "outside-only", pretendToBeVisual: true, url: `https://awin.lightning.force.com/lightning/r/TSE__c/${REC}/view` });
  const w = dom.window;
  w.eval("HTMLElement.prototype.getClientRects = function(){return [1]};");
  w.document.execCommand = () => false;   // jsdom can't type: Moonfill falls back to writing the text in
  const listeners = [];
  w.chrome = { runtime: { onMessage: { addListener: (f) => listeners.push(f) }, sendMessage: async () => ({}) } };
  w.console.log = () => {}; w.console.warn = () => {};
  w.eval(fs.readFileSync(path.join(root, "autofill/lock.js"), "utf8"));
  w.eval(fs.readFileSync(path.join(root, "salesforce.js"), "utf8"));
  const box = w.document.querySelector(".ql-editor");
  w.document.querySelector("button").addEventListener("click", () => { w.posted = box.textContent; box.innerHTML = ""; });
  const post = (text) => new Promise((resolve) => {
    for (const f of listeners) f({ action: "moonfillPost", text, recordId: REC, share: true, fast: true }, {}, resolve);
  });
  return { w, post };
}

test("Moonfill post: waits while another tool holds the record, posts once it's free, then lets go", async (t) => {
  const { w, post } = recordPage();
  t.after(() => w.close());
  const html = w.document.documentElement;
  html.dataset.awinEditLock = "internal-review-chatter-abcd";   // the review's report is being posted
  const seen = [];
  const watch = setInterval(() => seen.push(html.dataset.awinEditLock || ""), 50);
  setTimeout(() => { delete html.dataset.awinEditLock; }, 400);
  const res = await post("Pasted via Moonfill\nAdvertiser ID: 123456");
  clearInterval(watch);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(seen.slice(0, 5).every((t) => t === "internal-review-chatter-abcd"), "nothing typed while the other tool held the lock");
  assert.ok(seen.some((t) => /^moonfill-chatter-/.test(t)), "held the lock while posting");
  assert.match(w.posted, /Advertiser ID: 123456/);
  assert.equal(html.dataset.awinEditLock, undefined, "and let go of it afterwards");
});

test("Moonfill post: a record that stays busy is reported (to be tried again), and nothing is typed", async (t) => {
  const { w, post } = recordPage();
  t.after(() => w.close());
  w.TCARecordLock.take = async () => null;   // stays busy past the wait
  w.document.documentElement.dataset.awinEditLock = "checklist-abcd";
  const res = await post("Pasted via Moonfill");
  assert.equal(res.ok, false);
  assert.equal(res.retry, true);
  assert.match(res.error, /another tool is still working on this record, so nothing was posted yet/);
  assert.equal(w.document.querySelector(".ql-editor").textContent, "");
});

test("stored.js: reads only the stored items with the asked-for prefix when the browser can list names", async () => {
  const vm = require("vm");
  const store = { moonfillJob_1: { id: 1 }, oirRun_a: { id: "a", log: ["…"] }, oirRun_b: { id: "b" }, tcaUsageQueue: [] };
  const asked = [];
  const chrome = { storage: { local: {
    getKeys: async () => Object.keys(store),
    get: async (keys) => { asked.push(keys); return Object.fromEntries((keys || Object.keys(store)).map((k) => [k, store[k]])); }
  } } };
  const ctx = vm.createContext({ chrome });
  vm.runInContext(fs.readFileSync(path.join(root, "autofill/stored.js"), "utf8"), ctx);
  assert.deepEqual(Object.keys(await ctx.TCAStored("oirRun_")), ["oirRun_a", "oirRun_b"]);
  assert.deepEqual(asked.at(-1), ["oirRun_a", "oirRun_b"], "only those were read");
  delete chrome.storage.local.getKeys;   // an older browser: everything is read, the answer is the same
  assert.deepEqual(Object.keys(await ctx.TCAStored("moonfillJob_")), ["moonfillJob_1"]);
  assert.equal(asked.at(-1), null);
});
