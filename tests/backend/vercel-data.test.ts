import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { syntheticWorkbook } from '../domain/fixture.js';
import { readConfig } from '../../server/config.js';
import { ApiError } from '../../server/auth.js';

const id = 'HOSTED_SHEETS_SYNTHETIC';
const raw = { ...syntheticWorkbook(), source: 'google-sheets' as const, spreadsheetId: id, fetchedAt: '2026-11-25T00:00:00.000Z' };
const frontend = 'https://sidaksa.example.invalid';
const config = { ...readConfig({ APP_ORIGIN: frontend, GOOGLE_SPREADSHEET_ID: id }), sheetsConfigured: true };
const now = () => new Date('2026-11-25T00:00:00.000Z');

async function hostedModules() {
  const hosted = new URL('../../server/vercel-data.ts', import.meta.url).href;
  const storage = new URL('../../server/supabase-state.ts', import.meta.url).href;
  return { hosted: await import(/* @vite-ignore */ hosted), storage: await import(/* @vite-ignore */ storage) };
}
function fixtureStateAdapter() {
  let seq = 0;
  const objects = new Map<string, { value: string; etag: string; uploadedAt: Date }>();
  const adapter = {
    read: vi.fn(async (key: string) => objects.get(key) ?? null),
    write: vi.fn(async (key: string, value: string, expected: string | null) => {
      if ((objects.get(key)?.etag ?? null) !== expected) return null;
      const etag = `v${++seq}`;
      objects.set(key, { value, etag, uploadedAt: now() });
      return etag;
    }),
    prune: vi.fn(async () => {}),
  };
  return { adapter, objects };
}
function http(api: Parameters<typeof request>[0]) { return request(api); }
const signed = (token: string) => ['Authorization', `Bearer ${token}`] as const;
const auth = { authenticate: async (token: string) => {
  if (token !== 'admin' && token !== 'leader') throw new ApiError(401, 'INVALID_TOKEN', 'Sesi tidak valid.');
  return { id: `fixture-${token}`, email: 'fixture@example.invalid', role: token as 'admin' | 'leader' };
} };

describe('SIDAKSA on Vercel without a separate server', () => {
  it('reads server-only Supabase database credentials from runtime env', async () => {
    const { storage } = await hostedModules();
    expect(storage.supabaseStateCredentials({ SUPABASE_URL: 'https://project.example.invalid', SUPABASE_SECRET_KEY: 'server-secret' }, false)).toEqual({ url: 'https://project.example.invalid', key: 'server-secret' });
    expect(storage.supabaseStateCredentials({ SIDAKSA_PREVIEW_SUPABASE_URL: 'https://preview.example.invalid', SIDAKSA_PREVIEW_SUPABASE_SECRET_KEY: 'preview-server-secret' }, true)).toEqual({ url: 'https://preview.example.invalid', key: 'preview-server-secret' });
    expect(storage.supabaseStateCredentials({ SUPABASE_URL: 'https://project.example.invalid' }, false)).toBeNull();
    const absent = storage.createSupabaseStateAdapter(null);
    await expect(absent.read('fixture')).rejects.toMatchObject({ code: 'STORE_UNAVAILABLE' });
  });
  it('reads private state and commits it with the database compare-and-swap RPC', async () => {
    const { storage } = await hostedModules();
    const rpc = vi.fn(async () => ({ data: { updated: true, etag: 'next-etag' }, error: null }));
    const maybeSingle = vi.fn(async () => ({ data: { value: '{"private":true}', etag: 'current-etag' }, error: null }));
    const eq = vi.fn(() => ({ maybeSingle }));
    const select = vi.fn(() => ({ eq }));
    const client = { from: vi.fn(() => ({ select })), rpc };
    const adapter = storage.createSupabaseStateAdapter(null, client);
    await expect(adapter.read('sidaksa/v1/production/state.json')).resolves.toEqual({ value: '{"private":true}', etag: 'current-etag' });
    await expect(adapter.write('sidaksa/v1/production/state.json', '{"next":true}', 'current-etag')).resolves.toBe('next-etag');
    expect(rpc).toHaveBeenCalledWith('sidaksa_private_state_cas', { p_key: 'sidaksa/v1/production/state.json', p_value: '{"next":true}', p_expected_etag: 'current-etag' });
  });
  it('preserves settings and a Google snapshot across cold starts; keeps data behind Supabase roles', async () => {
    const { hosted } = await hostedModules(); const { adapter } = fixtureStateAdapter();
    let time = now().getTime();
    const loader = vi.fn(async () => ({ ...raw, fetchedAt: new Date(time++).toISOString() }));
    const create = () => hosted.createVercelDataHandler({ ...auth, config, stateStore: adapter, loader, now });
    const api = http(await create());
    await api.get('/api/health').expect(200, {status:'ok'});
    await api.get('/api/overview').expect(401);
    expect(adapter.read).not.toHaveBeenCalled();
    await api.get('/api/settings').set(...signed('leader')).expect(403);
    expect(loader).not.toHaveBeenCalled();
    const setup = await api.get('/api/settings').set(...signed('admin')).expect(200);
    expect(setup.body.sheetsConfigured).toBe(true);
    await api.put('/api/settings').set('Origin', 'https://untrusted.invalid').set(...signed('admin')).send({ referenceTabs: [], syncIntervalMinutes: 25, retentionDays: 30 }).expect(403);
    await api.put('/api/settings').set('Origin', frontend).set(...signed('admin')).send({ referenceTabs: [], syncIntervalMinutes: 25, retentionDays: 30 }).expect(200);
    const sync = await api.post('/api/sync').set('Origin', frontend).set(...signed('admin')).send({}).expect(200);
    expect(sync.body.snapshot.source).toBe('google-sheets');
    const otherInstance = http(await create());
    await otherInstance.get('/api/settings').set(...signed('admin')).expect(200).expect(r => expect(r.body.syncIntervalMinutes).toBe(25));
    const status = await otherInstance.get('/api/status').set(...signed('leader')).expect('Cache-Control', 'private, no-store').expect(200);
    expect(status.body.snapshot.id).toBe(sync.body.snapshot.id);
    await otherInstance.get(`/api/overview?snapshotId=${sync.body.snapshot.id}`).set(...signed('leader')).expect(200);
    await otherInstance.get('/api/candidates?limit=1').set(...signed('leader')).expect(200).expect(r => expect(r.body.rows[0]).not.toHaveProperty('phone'));
    await otherInstance.get('/api/overview?snapshotId=stale').set(...signed('leader')).expect(409);
    await otherInstance.get('/api/departures').set(...signed('leader')).expect(503);
    expect(loader).toHaveBeenCalledTimes(2);
    await otherInstance.get('/api/audit').set(...signed('admin')).expect(200).expect(r => expect(r.body.rows.map((x: { action: string }) => x.action)).toContain('sync.refresh'));
  });

  it('serves the last valid snapshot with a failed status when a forced Sheets refresh fails', async () => {
    const { hosted } = await hostedModules(); const { adapter } = fixtureStateAdapter();
    const loader = vi.fn<() => Promise<typeof raw>>().mockResolvedValueOnce(raw).mockRejectedValueOnce(new Error('fixture-private-text'));
    const create = () => hosted.createVercelDataHandler({ ...auth, config, stateStore: adapter, loader, now });
    const api = http(await create());
    const initial = await api.post('/api/sync').set(...signed('admin')).send({}).expect(200);
    const failed = await api.post('/api/sync').set(...signed('admin')).send({}).expect(503);
    expect(failed.text).not.toContain('fixture-private-text');
    const status = await api.get('/api/status').set(...signed('admin')).expect(200);
    expect(status.body.snapshot.id).toBe(initial.body.snapshot.id);
    expect(status.body.sync.state).toBe('failed');
    await api.get('/api/overview').set(...signed('admin')).expect(200);
  });

  it('rejects competing writes rather than replacing a committed settings update', async () => {
    const { storage } = await hostedModules(); const { adapter } = fixtureStateAdapter();
    const a = await storage.openSupabaseState({ stateAdapter: adapter, config, now });
    const b = await storage.openSupabaseState({ stateAdapter: adapter, config, now });
    await a.update((s: {settings:{retentionDays:number}}) => { s.settings.retentionDays = 60; });
    await expect(b.update((s: {settings:{retentionDays:number}}) => { s.settings.retentionDays = 1; })).rejects.toMatchObject({ code: 'STORE_CONFLICT' });
    const c = await storage.openSupabaseState({ stateAdapter: adapter, config, now });
    expect(c.read().settings.retentionDays).toBe(60);
  });

  it('deduplicates concurrent cold-start reads without a database or a synchronization lock', async () => {
    const { hosted, storage } = await hostedModules();
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const loader = vi.fn(async () => { started(); await hold; return raw; });
    const api = http(await hosted.createVercelDataHandler({
      ...auth, config, stateStore: storage.createSupabaseStateAdapter(null), loader, now,
      persistenceConfigured: false,
    }));
    const status = api.get('/api/status').set(...signed('admin')).then(response => response);
    try {
      await entered;
      const dictionaries = api.get('/api/dictionaries').set(...signed('admin')).then(response => response);
      release();
      const [statusResponse, dictionaryResponse] = await Promise.all([status, dictionaries]);
      expect(statusResponse.status).toBe(200);
      expect(dictionaryResponse.status).toBe(200);
      expect(statusResponse.body.snapshot.id).toBeTruthy();
      expect(loader).toHaveBeenCalledOnce();
    } finally { release(); }
  });

  it('serves every operational read directly from Sheets when private persistence is absent', async () => {
    const { hosted, storage } = await hostedModules();
    const sourceConfig = { ...config, referenceTabs: ['Crew List Departure'] };
    const loader = vi.fn(async () => raw);
    const create = () => hosted.createVercelDataHandler({
      ...auth, config: sourceConfig, stateStore: storage.createSupabaseStateAdapter(null), loader, now,
      persistenceConfigured: false,
    });
    const api = http(await create());
    const unauthenticatedLoader = vi.fn(async () => raw);
    const unauthenticated = http(await hosted.createVercelDataHandler({
      ...auth, config: sourceConfig, stateStore: storage.createSupabaseStateAdapter(null), loader: unauthenticatedLoader, now,
      persistenceConfigured: false,
    }));
    await unauthenticated.get('/api/status').expect(401);
    expect(unauthenticatedLoader).not.toHaveBeenCalled();
    await api.post('/api/sync').set(...signed('leader')).send({}).expect(403);
    await api.post('/api/sync').set(...signed('admin')).send({ unexpected: true }).expect(400);
    expect(loader).not.toHaveBeenCalled();

    const status = await api.get('/api/status').set(...signed('admin')).expect(200);
    expect(status.body).toMatchObject({ persistenceAvailable: false, snapshot: { source: 'google-sheets' } });
    await api.get('/api/dictionaries').set(...signed('admin')).expect(200);
    await api.get('/api/overview').set(...signed('leader')).expect(200);
    const applications = await api.get('/api/applications?limit=1').set(...signed('leader')).expect(200);
    expect(applications.body.pagination.total).toBeGreaterThan(0);
    expect(applications.body.rows[0]).not.toHaveProperty('notes');
    await api.get(`/api/applications/${encodeURIComponent(applications.body.rows[0].id)}`).set(...signed('leader')).expect(200);
    const candidates = await api.get('/api/candidates?limit=1').set(...signed('leader')).expect(200);
    await api.get(`/api/candidates/${encodeURIComponent(candidates.body.rows[0].id)}`).set(...signed('leader')).expect(200);
    await api.get('/api/partners?kind=agents').set(...signed('leader')).expect(200);
    await api.get('/api/partners?kind=companies').set(...signed('leader')).expect(200);
    await api.get('/api/departures').set(...signed('leader')).expect(200);
    await api.get('/api/issues?reviewStatus=open').set(...signed('leader')).expect(200);
    const exported = await api.get('/api/export?kind=applications').set(...signed('admin')).expect(200);
    expect(exported.headers['content-type']).toContain('text/csv');

    for (const endpoint of ['/api/mappings', '/api/audit']) {
      const failure = await api.get(endpoint).set(...signed('admin')).expect(503);
      expect(failure.body.error.code).toBe('PERSISTENCE_UNAVAILABLE');
    }
    const settings = await api.get('/api/settings').set(...signed('admin')).expect(200);
    await api.put('/api/settings').set('Origin', frontend).set(...signed('admin')).send({ referenceTabs: [], syncIntervalMinutes: 25, retentionDays: 30 }).expect(503);
    expect(settings.body.persistenceAvailable).toBe(false);
    expect(loader).toHaveBeenCalledOnce();
  });

  it('persists explicit mapping metadata without requiring a stored Sheets snapshot', async () => {
    const { hosted } = await hostedModules(); const { adapter, objects } = fixtureStateAdapter();
    const mappingRaw = structuredClone(raw);
    mappingRaw.sheets.find(sheet => sheet.name === 'Proses Rekrutment')!.rows[1]!.cells[4]!.value = 'Unmapped Agent';
    const loader = vi.fn(async () => mappingRaw);
    const api = http(await hosted.createVercelDataHandler({ ...auth, config, stateStore: adapter, loader, now, persistenceConfigured: true }));
    const status = await api.get('/api/status').set(...signed('admin')).expect(200);
    const response = await api.post('/api/mappings').set('Origin', frontend).set(...signed('admin')).send({
      kind: 'agent', alias: 'Unmapped Agent', targetId: 'AG_1', reason: 'Alias ditinjau terhadap ID master.', snapshotId: status.body.snapshot.id,
    }).expect(201);
    expect(response.body.snapshotId).not.toBe(status.body.snapshot.id);
    const saved = await api.get('/api/mappings').set(...signed('admin')).expect(200);
    expect(saved.body.rows).toMatchObject([{ kind: 'agent', alias: 'Unmapped Agent', targetId: 'AG_1' }]);
    const applications = await api.get('/api/applications').set(...signed('admin')).expect(200);
    expect(applications.body.rows[0].agentId).toBe('AG_1');
    const privateState = JSON.parse(objects.values().next().value!.value);
    expect(privateState.raw).toBeNull();
    expect(privateState.mappingSource).toEqual({ source: 'google-sheets', spreadsheetId: id });
  });

  it('returns a CAS conflict instead of overwriting a settings write from a concurrent request', async () => {
    const { hosted } = await hostedModules(); const { adapter } = fixtureStateAdapter();
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const loader = vi.fn(async () => { started(); await hold; return raw; });
    const api = http(await hosted.createVercelDataHandler({ ...auth, config, stateStore: adapter, loader, now, persistenceConfigured: true }));
    const exportRequest = api.get('/api/export?kind=aggregate').set(...signed('admin')).then(response => response);
    try {
      await entered;
      await api.put('/api/settings').set('Origin', frontend).set(...signed('admin')).send({ referenceTabs: [], syncIntervalMinutes: 37, retentionDays: 30 }).expect(200);
      release();
      expect((await exportRequest).status).toBe(409);
      const settings = await api.get('/api/settings').set(...signed('admin')).expect(200);
      expect(settings.body.syncIntervalMinutes).toBe(37);
      const audit = await api.get('/api/audit').set(...signed('admin')).expect(200);
      expect(audit.body.rows.map((row: { action: string }) => row.action)).toContain('settings.update');
    } finally { release(); }
  });

  it('ignores mappings from a different spreadsheet and reads only configured reference tabs', async () => {
    const { hosted, storage } = await hostedModules(); const { adapter } = fixtureStateAdapter();
    const oldState = await storage.openSupabaseState({ stateAdapter: adapter, config, now });
    await oldState.update((state: any) => {
      state.mappingSource = { source: 'google-sheets', spreadsheetId: 'OLD_SPREADSHEET_ID' };
      state.mappings = [{ id: 'legacy', kind: 'agent', alias: 'Legacy alias', targetId: 'AG_1', reason: 'Old source', createdAt: now().toISOString(), createdBy: 'admin' }];
    });
    const sourceConfig = { ...config, referenceTabs: ['Crew List Departure'] };
    const loader = vi.fn(async () => raw);
    const api = http(await hosted.createVercelDataHandler({ ...auth, config: sourceConfig, stateStore: adapter, loader, now, persistenceConfigured: true }));
    const status = await api.get('/api/status').set(...signed('admin')).expect(200);
    expect(status.body.persistenceAvailable).toBe(false);
    expect(status.body.referenceTabs).toEqual(['Crew List Departure']);
    await api.get('/api/overview').set(...signed('admin')).expect(200);
    expect(loader).toHaveBeenCalledWith(['Crew List Departure']);
  });

  it('keeps required Sheets data readable when an approved optional reference tab disappears', async () => {
    const { hosted, storage } = await hostedModules();
    const sourceConfig = { ...config, referenceTabs: ['Crew List Departure'] };
    const requiredOnly = { ...raw, sheets: raw.sheets.filter(sheet => sheet.name !== 'Crew List Departure') };
    const loader = vi.fn(async (references: string[]) => {
      if (references.includes('Crew List Departure')) throw new ApiError(503, 'REFERENCE_TAB_UNAVAILABLE', 'Optional source tab missing.');
      return requiredOnly;
    });
    const api = http(await hosted.createVercelDataHandler({
      ...auth, config: sourceConfig, stateStore: storage.createSupabaseStateAdapter(null), loader, now, persistenceConfigured: false,
    }));
    const status = await api.get('/api/status').set(...signed('admin')).expect(200);
    expect(status.body.snapshot.counts.crewRows).toBeNull();
    expect(status.body.sync).toMatchObject({ state: 'failed', message: expect.stringContaining('Crew List Departure') });
    await api.get('/api/overview').set(...signed('leader')).expect(200);
    await api.get('/api/applications').set(...signed('leader')).expect(200);
    await api.get('/api/departures').set(...signed('leader')).expect(503).expect(r => expect(r.body.error.code).toBe('REFERENCE_UNAVAILABLE'));
  });

  it('keeps another approved reference tab when one of several disappears and caches that partial read', async () => {
    const { hosted, storage } = await hostedModules();
    const sourceConfig = { ...config, referenceTabs: ['Crew List Departure', 'Funnel Rekap'] };
    const partial = { ...raw, sheets: raw.sheets.filter(sheet => sheet.name !== 'Funnel Rekap') };
    const loader = vi.fn(async () => partial);
    const api = http(await hosted.createVercelDataHandler({
      ...auth, config: sourceConfig, stateStore: storage.createSupabaseStateAdapter(null), loader, now, persistenceConfigured: false,
    }));
    const first = await api.get('/api/status').set(...signed('admin')).expect(200);
    expect(first.body.snapshot.counts.crewRows).not.toBeNull();
    expect(first.body.snapshot.counts.funnelRows).toBeNull();
    expect(first.body.sync).toMatchObject({ state: 'failed', message: expect.stringContaining('Funnel Rekap') });
    await api.get('/api/departures').set(...signed('leader')).expect(200);
    await api.get('/api/status').set(...signed('admin')).expect(200);
    expect(loader).toHaveBeenCalledOnce();
  });

  it('does not serve stale optional-tab data after Google confirms that the tab was removed', async () => {
    const { hosted, storage } = await hostedModules();
    const sourceConfig = { ...config, referenceTabs: ['Crew List Departure'] };
    let time = now().getTime();
    const withoutCrew = { ...raw, sheets: raw.sheets.filter(sheet => sheet.name !== 'Crew List Departure') };
    const loader = vi.fn<() => Promise<typeof raw>>().mockResolvedValueOnce(raw).mockResolvedValueOnce(withoutCrew);
    const api = http(await hosted.createVercelDataHandler({
      ...auth, config: sourceConfig, stateStore: storage.createSupabaseStateAdapter(null), loader,
      now: () => new Date(time), persistenceConfigured: false,
    }));
    await api.get('/api/status').set(...signed('admin')).expect(200);
    time += 61_000;
    const changed = await api.get('/api/status').set(...signed('admin')).expect(200);
    expect(changed.body.snapshot.counts.crewRows).toBeNull();
    expect(changed.body.sync).toMatchObject({ state: 'failed', message: expect.stringContaining('Crew List Departure') });
    await api.get('/api/departures').set(...signed('leader')).expect(503).expect(r => expect(r.body.error.code).toBe('REFERENCE_UNAVAILABLE'));
    await api.get('/api/status').set(...signed('admin')).expect(200);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('requires scheduler authorization and applies the minimum refresh interval', async () => {
    const { hosted } = await hostedModules(); const { adapter } = fixtureStateAdapter();
    const loader = vi.fn(async () => raw);
    const api = http(await hosted.createVercelDataHandler({ ...auth, config, stateStore: adapter, loader, now, cronSecret: 'synthetic-cron-authorization' }));
    await api.get('/api/sidaksa-data?__sidaksa_route=3').expect(401);
    await api.get('/api/sidaksa-cron').set(...signed('admin')).expect(401);
    await api.post('/api/sidaksa-cron').set('Authorization', 'Bearer synthetic-cron-authorization').expect(404);
    expect(adapter.read).not.toHaveBeenCalled();
    await api.get('/api/sidaksa-cron').set('Authorization', 'Bearer synthetic-cron-authorization').expect(204);
    await api.get('/api/sidaksa-cron').set('Authorization', 'Bearer synthetic-cron-authorization').expect(204);
    expect(loader).toHaveBeenCalledOnce();
    await api.get('/api/sidaksa-data?__sidaksa_route=3').set(...signed('leader')).expect(200);
  });
});
