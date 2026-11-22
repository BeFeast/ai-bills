import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '../src/app/api/devctl/[...path]/route';
import { normalizeT3State } from '../src/lib/t3-state';

const { requireTenant, readSnapshot, fetchMock } = vi.hoisted(() => ({
  requireTenant: vi.fn(), readSnapshot: vi.fn(), fetchMock: vi.fn(),
}));
vi.mock('../src/lib/tenant', () => ({ requireTenant }));
vi.mock('../src/lib/storage', () => ({ readSnapshot }));

const tenant = { slug: 'default', access: 'session', role: 'admin' };
const context = (...path: string[]) => ({ params: Promise.resolve({ path }) });
const post = (origin = 'https://dashboard.example.test', body = '{"threadId":"thread-a","force":true}') =>
  new Request('https://dashboard.example.test/api/devctl/t3/switch', { method: 'POST', headers: { origin }, body });
const get = new Request('https://dashboard.example.test/api/devctl/t3/state');

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('AI_BILLS_AUTH', 'clerk');
  vi.stubEnv('AI_BILLS_TENANT', 'default');
  vi.stubEnv('AI_BILLS_PUBLIC_ORIGIN', 'https://dashboard.example.test');
  vi.stubEnv('DEVCTL_CONTROL_URL', 'https://control.example.test/');
  vi.stubEnv('DEVCTL_CONTROL_TOKEN', 'test-token');
  vi.stubGlobal('fetch', fetchMock);
  requireTenant.mockResolvedValue({ tenant });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('devctl proxy', () => {
  it('requires the default tenant operator session before forwarding', async () => {
    requireTenant.mockResolvedValueOnce({ forbidden: new Response(null, { status: 401 }) });
    expect((await GET(get, context('t3', 'state'))).status).toBe(401);
    for (const override of [{ role: 'member' }, { access: 'ingest' }, { access: 'device' }, { slug: 'another' }]) {
      requireTenant.mockResolvedValueOnce({ tenant: { ...tenant, ...override } });
      expect((await GET(get, context('t3', 'state'))).status).toBe(403);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unknown paths, wrong methods, foreign origins and malformed JSON', async () => {
    expect((await GET(get, context('t3', 'switch'))).status).toBe(404);
    expect((await GET(get, context('t3/state'))).status).toBe(404);
    expect((await POST(post(), context('t3', 'state'))).status).toBe(404);
    expect((await POST(post('https://other.example.test'), context('t3', 'switch'))).status).toBe(403);
    expect((await POST(post(undefined, '[]'), context('t3', 'switch'))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports missing configuration without connecting to upstream', async () => {
    vi.stubEnv('DEVCTL_CONTROL_URL', '');
    const response = await GET(get, context('t3', 'state'));
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses to proxy control when dashboard authentication is disabled', async () => {
    vi.stubEnv('AI_BILLS_AUTH', 'none');
    expect((await GET(get, context('t3', 'state'))).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes force and uses the server credential on allowlisted operations', async () => {
    for (const path of [['t3', 'switch'], ['t3', 'restore'], ['failover', 'mode']]) {
      fetchMock.mockResolvedValueOnce(Response.json({ ok: true }, { headers: { 'x-internal': 'test' } }));
      const response = await POST(post(), context(...path));
      expect(response.status).toBe(200);
      expect(response.headers.has('x-internal')).toBe(false);
      const [url, options] = fetchMock.mock.lastCall!;
      expect(url.href).toBe(`https://control.example.test/control/${path.join('/')}`);
      expect(options).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'error', headers: { Authorization: 'Bearer test-token' } });
      expect(JSON.parse(options.body)).toEqual({ threadId: 'thread-a', force: true });
    }
  });

  it('gives T3 mutations longer to complete while keeping reads bounded', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockImplementation(async () => Response.json({ ok: true }));
    try {
      await GET(get, context('t3', 'state'));
      await POST(post(), context('t3', 'switch'));
      await POST(post(), context('t3', 'restore'));
      await POST(post(), context('failover', 'mode'));
      expect(timeout.mock.calls).toEqual([[8_000], [45_000], [45_000], [8_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it('falls back to the collector snapshot only for state reads', async () => {
    fetchMock.mockRejectedValue(new Error('upstream failed'));
    readSnapshot.mockResolvedValue({ body: { t3_orchestration: { threads: [] } } });
    const response = await GET(get, context('t3', 'state'));
    expect(response.headers.get('x-zecori-state-source')).toBe('snapshot');
    expect(await response.json()).toEqual({ threads: [] });
    expect((await POST(post(), context('t3', 'switch'))).status).toBe(502);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
  });

  it('preserves busy status on normalized T3 threads', () => {
    const state = normalizeT3State({
      t3_orchestration: {
        threads: [
          { thread: 't-busy', busy: true, status: 'running', model: { instanceId: 'codex', model: 'gpt-6.1-sol' } },
          { thread: 't-idle', busy: false, status: 'completed', model: { instanceId: 'codex', model: 'gpt-6.1-sol' } },
        ],
      },
    });
    expect(state?.threads.map(t => ({ id: t.threadId, busy: t.busy }))).toEqual([
      { id: 't-busy', busy: true },
      { id: 't-idle', busy: false },
    ]);
  });
});
