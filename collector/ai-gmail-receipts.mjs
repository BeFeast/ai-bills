// Read billing emails from a signed-in Gmail tab (Renewals PR 2): one JSON line per thread,
// {id, date, from, subject, text}, for ai-billing-evidence. Read-only: it searches and opens print views,
// never marks, moves or sends anything. Runs in a disposable background tab of the resident CDP profile.
//
// Usage: node ai-gmail-receipts.mjs <cdp-endpoint> <account-index> <gmail-query> [max-threads]
// The query comes from operator config (e.g. a newer_than window and billing words); nothing is hardcoded.
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'https://mail.google.com';

async function readReceipts(endpoint, accountIndex, query, maxThreads) {
  const base = new URL(endpoint);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/'
      || base.search || base.hash || !/^\d{1,2}$/.test(accountIndex) || !query || query.length > 500) {
    throw new Error('Invalid Gmail reader configuration');
  }
  const limit = Math.min(Math.max(Number(maxThreads) || 50, 1), 200);
  const signal = AbortSignal.timeout(120_000);
  const version = await fetch(new URL('/json/version', base), { signal, redirect: 'error' });
  if (!version.ok) throw new Error('CDP discovery failed');
  const path = new URL((await version.json()).webSocketDebuggerUrl).pathname;
  if (!/^\/devtools\/browser\/[\w-]+$/.test(path)) throw new Error('Invalid CDP browser path');
  const socketUrl = new URL(path, base);
  socketUrl.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(socketUrl);

  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    let response;
    try { response = JSON.parse(data); } catch { return; }
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    if (response.error) request.reject(new Error('CDP command failed'));
    else request.resolve(response.result);
  });
  const closed = new Promise((_, reject) => {
    const fail = () => reject(new Error('CDP connection closed'));
    socket.addEventListener('error', fail, { once: true });
    socket.addEventListener('close', fail, { once: true });
    signal.addEventListener('abort', fail, { once: true });
  });
  const send = (method, params, sessionId) => {
    const id = ++nextId;
    return Promise.race([closed, new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    })]);
  };
  const evaluate = (sessionId, expression) => send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);

  let targetId;
  try {
    await Promise.race([closed, new Promise(resolve => socket.addEventListener('open', resolve, { once: true }))]);
    ({ targetId } = await send('Target.createTarget', { url: 'about:blank', background: true }));
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const inbox = `${origin}/mail/u/${accountIndex}/#search/${encodeURIComponent(query)}`;
    const { errorText } = await send('Page.navigate', { url: inbox }, sessionId);
    if (errorText) throw new Error('Gmail navigation failed');

    // Wait for the signed-in app (GLOBALS carries the `ik` key the print view needs) and the result rows.
    let ready = null;
    while (!signal.aborted) {
      const { result } = await evaluate(sessionId, `(() => {
        if (location.origin !== ${JSON.stringify(origin)} || typeof GLOBALS === 'undefined') return null;
        const rows = [...document.querySelectorAll('tr.zA')];
        const empty = document.querySelector('td.TC');
        return rows.length || empty ? { ik: GLOBALS[9], rows: rows.length } : null;
      })()`);
      if (result?.value) { ready = result.value; break; }
      await delay(500, undefined, { signal });
    }
    if (!ready || typeof ready.ik !== 'string') throw new Error('Gmail not signed in');

    const { result } = await evaluate(sessionId, `(async () => {
      const ids = [...document.querySelectorAll('tr.zA [data-legacy-thread-id]')].map(node => node.getAttribute('data-legacy-thread-id'))
        .filter(id => /^[0-9a-f]{8,24}$/.test(id || '')).slice(0, ${limit});
      const out = [];
      for (const id of [...new Set(ids)]) {
        const url = '/mail/u/${accountIndex}/?ik=' + ${JSON.stringify(ready.ik)} + '&view=pt&search=all&th=' + id;
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
        if (!response.ok) continue;
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        // A print view holds every message of the thread; each one is a .message table.
        const messages = [...doc.querySelectorAll('.message')];
        const subject = (doc.querySelector('.maincontent .hP, .maincontent font b, title')?.textContent || '').trim();
        for (const [index, node] of messages.entries()) {
          const header = node.querySelector('table')?.innerText || '';
          const sender = (node.querySelector('b + span, td b')?.parentElement?.innerText || header).split('\\n')[0];
          const when = (header.match(/\\w{3}, \\w{3} \\d{1,2}, \\d{4}|\\d{1,2} \\w{3} \\d{4}|\\w{3} \\d{1,2}, \\d{4}/) || [''])[0];
          const parsed = when ? new Date(when + ' 12:00 UTC') : null;
          out.push({ id: id + ':' + index, date: parsed && !isNaN(parsed) ? parsed.toISOString().slice(0, 10) : '',
            from: sender.slice(0, 200), subject: subject.slice(0, 300), text: (node.innerText || '').slice(0, 6000) });
        }
      }
      return out;
    })()`);
    return Array.isArray(result?.value) ? result.value : [];
  } finally {
    if (targetId && socket.readyState === WebSocket.OPEN) await Promise.race([send('Target.closeTarget', { targetId }), delay(1000)]).catch(() => {});
    socket.close();
  }
}

try {
  const [endpoint, accountIndex, query, maxThreads] = process.argv.slice(2);
  for (const message of await readReceipts(endpoint, accountIndex, query, maxThreads)) console.log(JSON.stringify(message));
} catch {
  // CDP and mailbox errors can carry private data. Emit only a fixed diagnostic.
  console.error('Gmail receipts unavailable');
  process.exitCode = 1;
}
