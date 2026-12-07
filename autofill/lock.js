// One writer at a time on a Salesforce record. Every tool that edits the record or posts to its Chatter
// (Moonfill, the Checklist Autofill, the setup, the Internal Review) takes this lock first: a mark on the
// page, <html data-awin-edit-lock="<tool>-<random>">. All of this extension's content scripts share one
// world on the page, so they all see the same mark. Loaded before the scripts that use it (manifest.json).
//   const token = await TCARecordLock.take('checklist');   // null if the record stayed busy
//   try { ... } finally { TCARecordLock.release(token); }
(function (root) {
  if (root.TCARecordLock) return;   // loaded twice (it's listed with two script groups): keep the first
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const html = doc => (doc || root.document).documentElement;

  // Who holds the lock now ('' if nobody), e.g. "moonfill-x1y2z3".
  const holder = doc => html(doc).dataset.awinEditLock || '';

  // Waits up to `wait` ms for the record to be free, then takes the lock. Returns its token, or null.
  async function take(name, { wait = 30000, doc } = {}) {
    const end = Date.now() + wait;
    while (holder(doc)) {
      if (Date.now() >= end) return null;
      await sleep(250);
    }
    const token = `${name}-${Math.random().toString(36).slice(2, 8)}`;
    html(doc).dataset.awinEditLock = token;
    return token;
  }

  // Lets go of the lock, if this token still holds it.
  function release(token, doc) {
    if (token && holder(doc) === token) delete html(doc).dataset.awinEditLock;
  }

  // The message for a record that stayed busy.
  const busyMessage = doc => (holder(doc).startsWith('moonfill') ? 'Moonfill is filling this record from a Moonpull scan'
    : holder(doc).includes('chatter') ? 'a post to this record\'s Chatter is still going on' : 'another tool is still working on this record');

  root.TCARecordLock = { take, release, holder, busyMessage };
})(globalThis);
