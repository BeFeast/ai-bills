// Read billing emails from a signed-in Gmail tab (Renewals PR 2): one JSON line per thread,
// {id, date, from, subject, text}, for ai-billing-evidence. Read-only: it searches and opens print views,
// never marks, moves or sends anything. Runs in a disposable background tab of the resident CDP profile.
//
// Usage: node ai-gmail-receipts.mjs --stdin, with {endpoint, account_index, query, max_threads, profile_id} as JSON on
// stdin (ai-gmail-receipts-refresh does this), so the query never shows in the process list.
// The query comes from operator config (e.g. a newer_than window and billing words); nothing is hardcoded.
// With AI_BILLS_BROWSER_LIFECYCLE_URL/_TOKEN and a profile id, the read holds a lease of the browser lifecycle owner
// (the same one Zecori's quota reads use), so it never races another automatic read on the profile.
// Any failure (lease, sign-in, a thread that cannot be read) exits non-zero with no output: a partial list is never
// passed off as the whole mailbox.
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const origin = 'https://mail.google.com';

async function lease(profileId) {
  const base = process.env.AI_BILLS_BROWSER_LIFECYCLE_URL; const token = process.env.AI_BILLS_BROWSER_LIFECYCLE_TOKEN;
  if (!base) return null;
  // A configured lifecycle is never bypassed: an account without a profile id is a configuration error.
  if (!profileId || !token || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(profileId)) throw new Error('Incomplete browser lifecycle configuration');
  const root = base.replace(/\/$/, '');
  const deadline = Date.now() + 90_000;
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    const response = await fetch(`${root}/leases`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ profile_id: profileId, purpose: 'quota' }) });
    if (response.ok) {
      const value = await response.json();
      if (typeof value?.lease_id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value.lease_id)) throw new Error('Invalid lease');
      return { release: () => fetch(`${root}/leases/${encodeURIComponent(value.lease_id)}`, { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Authorization: `Bearer ${token}` } }).catch(() => {}) };
    }
    if (response.status !== 409) throw new Error('Lease refused');
    await delay(Math.min(5000, 250 * 2 ** attempt) * (0.5 + Math.random() / 2));
  }
  throw new Error('Browser busy');
}

export function parsePrintView(html, id) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  // A print view holds every message of the thread; each one is a .message table.
  const messages = [...doc.querySelectorAll('.message')];
  // A print view without messages is not an empty thread: the page changed or did not load. Fail the read.
  if (!messages.length) throw new Error('empty print view');
  const subject = (doc.querySelector('.maincontent .hP, .maincontent font b, title')?.textContent || '').trim();
  return messages.map((node, index) => {
    // Current print views use the message table's first row for sender and date.
    // Older wrapper markup keeps the header in a nested table.
    const headerRow = node.querySelector(':scope > tbody > tr');
    const header = headerRow?.cells[1]?.textContent || node.querySelector('table')?.textContent || '';
    const sender = (headerRow?.cells[0]?.textContent ||
      node.querySelector('b + span, td b')?.parentElement?.textContent || header).trim().split('\n')[0];
    const when = (header.match(/\w{3}, \w{3} \d{1,2}, \d{4}|\d{1,2} \w{3} \d{4}|\w{3} \d{1,2}, \d{4}/) || [''])[0];
    const time = (header.match(/at (\d{1,2}:\d{2}\s?[AP]M)|\b(\d{1,2}:\d{2})\b/i) || []).slice(1).find(Boolean);
    // The print view shows the profile's local time; the date is what matters, the time only orders events of one day.
    const parsed = when ? new Date(when + ' 12:00 UTC') : null;
    const stamped = when && time ? new Date(when + ' ' + time) : null;
    const date = parsed && !isNaN(parsed) ? parsed.toISOString().slice(0, 10) : '';
    if (!date) throw new Error('unreadable message date');
    const at = stamped && !isNaN(stamped) && date ? date + 'T' + String(stamped.getHours()).padStart(2, '0') + ':' + String(stamped.getMinutes()).padStart(2, '0') + ':00Z' : null;
    // The message's own text: quoted earlier messages (Gmail's .gmail_quote, any blockquote) are removed, and every
    // block ends with a line break, because innerText of a detached DOM runs blocks together ('ThanksOn Fri …').
    const body = node.cloneNode(true);
    body.querySelectorAll('.gmail_quote, blockquote').forEach(quote => quote.remove());
    body.querySelectorAll('div, p, br, tr, li, h1, h2, h3, h4, table').forEach(block => block.after('\n'));
    return { id: id + ':' + index, date, at,
      from: sender.slice(0, 200), subject: subject.slice(0, 300), text: (body.innerText || body.textContent || '').slice(0, 6000) };
  });
}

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
  const evaluate = async (sessionId, expression) => {
    const answer = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (answer.exceptionDetails) throw new Error('Page script failed');
    return answer;
  };

  let targetId;
  let parserTargetId;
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

    const { result } = await evaluate(sessionId, `(() => {
      // Every result row must carry a readable thread id: a row without one means the page changed, and a partial
      // list would replace the previous receipts file with fewer messages. Fail instead.
      const rows = [...document.querySelectorAll('tr.zA')];
      // The list redrew between the two reads: what was seen is not what is read now.
      if (rows.length !== ${ready.rows}) throw new Error('result list changed');
      const ids = rows.map(row => row.querySelector('[data-legacy-thread-id]')?.getAttribute('data-legacy-thread-id') || '');
      if (ids.some(id => !/^[0-9a-f]{8,24}$/.test(id))) throw new Error('thread ids unreadable');
      return [...new Set(ids.slice(0, ${limit}))];
    })()`);
    if (!Array.isArray(result?.value)) throw new Error('Gmail read failed');
    if (!result.value.length) return [];

    // Gmail enforces TrustedHTML for DOMParser. Fetch with the signed-in session, then parse the
    // HTML in a separate blank target with all network requests blocked.
    ({ targetId: parserTargetId } = await send('Target.createTarget', { url: 'about:blank', background: true }));
    const { sessionId: parserSessionId } = await send('Target.attachToTarget', { targetId: parserTargetId, flatten: true });
    await send('Network.enable', {}, parserSessionId);
    await send('Network.setBlockedURLs', { urls: ['*'] }, parserSessionId);

    const out = [];
    for (const id of result.value) {
      const url = `/mail/u/${accountIndex}/?ik=${encodeURIComponent(ready.ik)}&view=pt&search=all&th=${id}`;
      const { result: print } = await evaluate(sessionId, `(async () => {
        const response = await fetch(${JSON.stringify(url)}, { credentials: 'same-origin', cache: 'no-store', redirect: 'follow' });
        if (!response.ok || new URL(response.url).origin !== location.origin) throw new Error('thread unreadable');
        return response.text();
      })()`);
      if (typeof print?.value !== 'string') throw new Error('Gmail print response missing');
      const { result: parsed } = await evaluate(parserSessionId, `(() => {
        return (${parsePrintView.toString()})(${JSON.stringify(print.value)}, ${JSON.stringify(id)});
      })()`);
      if (!Array.isArray(parsed?.value)) throw new Error('Gmail read failed');
      out.push(...parsed.value);
    }
    return out;
  } finally {
    if (socket.readyState === WebSocket.OPEN) {
      const closing = [targetId, parserTargetId].filter(Boolean).map(targetId => send('Target.closeTarget', { targetId }));
      await Promise.race([Promise.allSettled(closing), delay(1000)]);
    }
    socket.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let held = null;
  try {
    // `--stdin`: settings as JSON on stdin, so the query, endpoint and profile never appear in the process list.
    let [endpoint, accountIndex, query, maxThreads, profileId] = process.argv.slice(2);
    if (endpoint === '--stdin') {
      let text = ''; for await (const chunk of process.stdin) text += chunk;
      const settings = JSON.parse(text);
      [endpoint, accountIndex, query, maxThreads, profileId] = [settings.endpoint, String(settings.account_index ?? 0), settings.query, settings.max_threads, settings.profile_id ?? undefined];
    }
    held = await lease(profileId);
    const messages = await readReceipts(endpoint, accountIndex, query, maxThreads);
    process.stdout.write(messages.map(message => JSON.stringify(message) + '\n').join(''));
  } catch {
    // CDP and mailbox errors can carry private data. Emit only a fixed diagnostic.
    console.error('Gmail receipts unavailable');
    process.exitCode = 1;
  } finally {
    await held?.release();
  }
}
