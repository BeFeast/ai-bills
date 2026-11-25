// Read only the quota fields from the signed-in Meta portal, in a disposable tab.
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'https://dev.meta.ai';

async function readQuota(endpoint, teamId, email) {
  const base = new URL(endpoint);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password
      || base.pathname !== '/' || base.search || base.hash || !/^\d+$/.test(teamId) || !email) {
    throw new Error('Invalid Meta portal configuration');
  }

  const signal = AbortSignal.timeout(10_000);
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
  function send(method, params, sessionId) {
    const id = ++nextId;
    return Promise.race([closed, new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    })]);
  }
  function evaluate(sessionId, expression) {
    return send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
  }

  let targetId;
  try {
    await Promise.race([closed, new Promise(resolve => socket.addEventListener('open', resolve, { once: true }))]);
    ({ targetId } = await send('Target.createTarget', { url: 'about:blank', background: true }));
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const { errorText } = await send('Page.navigate', { url: origin + '/robots.txt' }, sessionId);
    if (errorText) throw new Error('Meta portal navigation failed');

    while (!signal.aborted) {
      const { result } = await evaluate(sessionId, 'location.origin');
      if (result?.value === origin) break;
      await delay(100, undefined, { signal });
    }

    const { result } = await evaluate(sessionId, `
      (async () => {
        if (location.origin !== ${JSON.stringify(origin)}) return null;
        const options = { credentials: 'same-origin', cache: 'no-store', redirect: 'error' };
        const identity = await fetch('/api/auth/me', options);
        if (!identity.ok) return null;
        const user = await identity.json();
        if (typeof user.email !== 'string' || user.email.trim().toLowerCase() !== ${JSON.stringify(email)}) return null;

        const response = await fetch(${JSON.stringify('/api/portal/teams/' + teamId + '/subscription-quota')}, options);
        if (!response.ok) return null;
        const quota = (await response.json()).subscription_quota;
        if (!quota || typeof quota !== 'object') return null;
        const fields = ['as_of', 'window_duration_secs', 'window_resets_at', 'weekly_resets_at',
          'window_weighted_limit', 'window_weighted_used', 'weekly_weighted_limit', 'weekly_weighted_used'];
        return Object.fromEntries(fields.map(key => {
          const value = quota[key];
          return [key, typeof value === 'number' || typeof value === 'string' && /^\\d{1,30}$/.test(value) ? value : null];
        }));
      })()
    `);
    if (!result?.value) throw new Error('Meta portal quota unavailable');
    return result.value;
  } finally {
    if (targetId && socket.readyState === WebSocket.OPEN) {
      // Send close even if the overall deadline expired. Bound the cleanup wait separately.
      await Promise.race([send('Target.closeTarget', { targetId }), delay(1000)]).catch(() => {});
    }
    socket.close();
  }
}

try {
  const [endpoint, teamId, email] = process.argv.slice(2);
  console.log(JSON.stringify(await readQuota(endpoint, teamId, email)));
} catch {
  // CDP/HTTP errors can contain private endpoint data. Emit only a fixed diagnostic.
  console.error('Meta portal quota unavailable');
  process.exitCode = 1;
}
