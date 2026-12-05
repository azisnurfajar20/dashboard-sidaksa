
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { createApp } from './app.js';
import { ApiError, type Authenticator } from './auth.js';
import { readConfig, type Config } from './config.js';
import { createGoogleSource, type SourceLoader } from './google.js';
import {
  assertMappingSource,
  emptyStoredState,
  rawWorkbookSchema,
  type Store,
  type StoredState,
} from './store.js';
import { normalizeWorkbook, REQUIRED_TABS, SchemaError } from './domain/normalize.js';
import type { RawWorkbook, Snapshot, SyncState } from '../shared/contracts.js';

import {
  createSupabaseStateAdapter,
  openSupabaseState,
  supabaseStateCredentials,
  type PrivateStateAdapter,
} from './supabase-state.js';

import {
  dataRoutes,
  routeKey,
  idKey,
  dataEntry as entry,
} from '../shared/vercel-routes.js';

type Handler = (
  req: IncomingMessage,
  res: ServerResponse
) => void | Promise<void>;

function fail(res: ServerResponse, error: unknown) {
  const e =
    error instanceof ApiError
      ? error
      : new ApiError(
          503,
          'HOSTED_DATA_UNCONFIGURED',
          'API data SIDAKSA belum dikonfigurasi dengan benar.'
        );

  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Type',
    'application/json; charset=utf-8'
  );

  res.statusCode = e.status;

  res.end(
    JSON.stringify({
      error: {
        code: e.code,
        message: e.message,
      },
    })
  );
}

export function resolveDataRequest(url: string) {
  if (!url.startsWith('/api/') || url.length > 8192) {
    return null;
  }

  const query = url.indexOf('?');

  const pathname =
    query < 0 ? url : url.slice(0, query);

  const search =
    query < 0 ? '' : url.slice(query + 1);

  const pairs = search.split('&');
  const params = new URLSearchParams(search);

  const hasRouting =
    params.has(routeKey) || params.has(idKey);

  const accepted = (p: string) =>
    dataRoutes.some(route =>
      new RegExp(
        `^/api/${route.replace(':id', '[^/?#\\\\]+')}/?$`
      ).test(p)
    );

  if (pathname !== entry) {
    if (!accepted(pathname)) return null;
    if (!hasRouting) return url;
  }

  const routes = params.getAll(routeKey);
  const ids = params.getAll(idKey);

  const route = dataRoutes[Number(routes[0])];

  if (
    routes.length !== 1 ||
    !/^(0|[1-9][0-9]?)$/.test(routes[0]!) ||
    !route
  ) {
    return null;
  }

  let resolved = `/api/${route}`;

  if (route.includes(':id')) {
    if (
      ids.length !== 1 ||
      !ids[0] ||
      ids[0].length > 200 ||
      /[\u0000-\u001f\u007f]/.test(ids[0])
    ) {
      return null;
    }

    resolved = resolved.replace(
      ':id',
      () => encodeURIComponent(ids[0]!)
    );
  } else if (ids.length) {
    return null;
  }

  if (
    pathname !== entry &&
    pathname !== resolved &&
    pathname !== `${resolved}/`
  ) {
    return null;
  }

  const remaining = pairs
    .filter(pair => {
      const key =
        new URLSearchParams(pair).keys().next().value;

      return key !== routeKey && key !== idKey;
    })
    .join('&');

  return remaining
    ? `${resolved}?${remaining}`
    : resolved;
}

export interface VercelDataOptions {
  config: Config;

  stateStore: PrivateStateAdapter;

  loader: SourceLoader;
  authenticate?: Authenticator;
  now?: () => Date;
  scope?: 'test' | 'production' | 'preview';
  cronSecret?: string;
  vercelProxy?: boolean;
  persistenceConfigured?: boolean;
}

export async function createVercelDataHandler(
  options: VercelDataOptions
): Promise<Handler> {
  const {
    config,
    stateStore,
    scope,
    loader,
    authenticate,
    cronSecret,
    vercelProxy,
  } = options;

  const now = options.now ?? (() => new Date());

  const open = () =>
    openSupabaseState({
      stateAdapter: stateStore,
      config,
      now,
      scope,
    });

  const active = new AsyncLocalStorage<Store>();

  const current = () => {
    const store = active.getStore();

    if (!store) throw new ApiError(503, 'DIRECT_DATA_UNAVAILABLE', 'Sumber Google Sheets belum dimuat untuk permintaan ini.');

    return store;
  };

  const workbookCache = new Map<string, { raw: RawWorkbook; loadedAt: number; lastFailureAt?: number }>();
  const workbookInFlight = new Map<string, Promise<{ raw: RawWorkbook; stale: boolean }>>();
  let persistenceFailureUntil = 0;
  let requestRevision = 0;

  const sourceFailure = (error: unknown): ApiError => {
    if (error instanceof ApiError) return error;
    if (error instanceof SchemaError) return new ApiError(503, 'SOURCE_SCHEMA', 'Struktur tab atau header Google Sheets tidak sesuai dengan SIDAKSA.');
    return new ApiError(503, 'SOURCE_UNAVAILABLE', 'Google Sheets tidak dapat dibaca. Periksa akses spreadsheet dan kredensial server.');
  };

  const readWorkbook = async (referenceTabs: string[], force = false): Promise<{ raw: RawWorkbook; stale: boolean }> => {
    const key = JSON.stringify([...referenceTabs].sort());
    const cached = workbookCache.get(key);
    if (!force && cached && now().getTime() - cached.loadedAt < 60_000) return { raw: structuredClone(cached.raw), stale: cached.lastFailureAt !== undefined && cached.lastFailureAt >= cached.loadedAt };
    let task = workbookInFlight.get(key);
    if (!task) {
      task = (async () => {
        try {
          const raw = rawWorkbookSchema.parse(await loader(referenceTabs));
          if (raw.source !== 'google-sheets' || raw.spreadsheetId !== config.spreadsheetId) throw new ApiError(503, 'SOURCE_MISMATCH', 'Respons sumber tidak cocok dengan spreadsheet SIDAKSA.');
          const availableReferences = referenceTabs.filter(name => raw.sheets.some(sheet => sheet.name === name));
          normalizeWorkbook(raw, { referenceTabs: availableReferences, mappings: [], stableSnapshotId: true });
          workbookCache.set(key, { raw, loadedAt: now().getTime() });
          return { raw, stale: false };
        } catch (error) {
          const previous = workbookCache.get(key);
          if (previous) previous.lastFailureAt = now().getTime();
          throw sourceFailure(error);
        } finally {
          workbookInFlight.delete(key);
        }
      })();
      workbookInFlight.set(key, task);
    }
    try {
      const result = await task;
      return { raw: structuredClone(result.raw), stale: false };
    } catch (error) {
      if (error instanceof ApiError && error.code === 'REFERENCE_TAB_UNAVAILABLE') throw error;
      const previous = workbookCache.get(key);
      if (!force && previous && now().getTime() - previous.loadedAt < 10 * 60_000) return { raw: structuredClone(previous.raw), stale: true };
      throw error;
    }
  };

  const readConfiguredWorkbook = async (referenceTabs: string[], force = false): Promise<{ raw: RawWorkbook; stale: boolean; unavailableReferences: string[] }> => {
    try {
      const result = await readWorkbook(referenceTabs, force);
      const missing = referenceTabs.filter(name => !result.raw.sheets.some(sheet => sheet.name === name));
      return { ...result, unavailableReferences: missing };
    } catch (error) {
      if (referenceTabs.length && error instanceof ApiError && error.code === 'REFERENCE_TAB_UNAVAILABLE') {
        const requiredOnly = await readWorkbook([], force);
        return { ...requiredOnly, unavailableReferences: [...referenceTabs] };
      }
      throw error;
    }
  };

  const optionalPersistentStore = async (): Promise<Store | null> => {
    if (Date.now() < persistenceFailureUntil) return null;
    return new Promise(resolve => {
      const timer = setTimeout(() => { persistenceFailureUntil = Date.now() + 10_000; resolve(null); }, 900);
      open().then(value => { clearTimeout(timer); persistenceFailureUntil = 0; resolve(value); }).catch(() => {
        clearTimeout(timer);
        persistenceFailureUntil = Date.now() + 10_000;
        resolve(null);
      });
    });
  };

  const createRequestStore = (initial: StoredState, persistent: Store | null): Store => {
    let value = structuredClone(initial);
    let revision = ++requestRevision;
    let queue = Promise.resolve();
    const update: Store['update'] = fn => {
      const task = queue.then(async () => {
        const next = structuredClone(value);
        await fn(next);
        next.mappingSource = next.mappings.length && next.raw
          ? { source: next.raw.source, spreadsheetId: next.raw.spreadsheetId }
          : next.mappings.length ? next.mappingSource ?? null : null;
        if (persistent) {
          try {
            await persistent.update(saved => {
              saved.settings = structuredClone(next.settings);
              saved.mappings = structuredClone(next.mappings);
              saved.reviews = structuredClone(next.reviews);
              saved.audit = structuredClone(next.audit);
              saved.sync = structuredClone(next.sync);
              saved.mappingSource = structuredClone(next.mappingSource ?? null);
              if (saved.raw && saved.snapshot) {
                saved.snapshot = normalizeWorkbook(saved.raw, {
                  referenceTabs: saved.snapshot.referenceStats.approvedReferenceTabs,
                  mappings: saved.mappings,
                });
              }
            });
          } catch (error) {
            if (error instanceof ApiError && ['STORE_CONFLICT', 'SYNC_RUNNING'].includes(error.code)) throw error;
            throw new ApiError(503, 'PERSISTENCE_UNAVAILABLE', 'Penyimpanan perubahan SIDAKSA belum tersedia. Data Google Sheets tetap dapat dibaca.');
          }
        }
        value = next;
        revision = ++requestRevision;
      });
      queue = task.catch(() => {});
      return task;
    };
    return {
      directory: '',
      read: () => structuredClone(value),
      revision: () => revision,
      update,
      async publish(raw, snapshot, actor = 'scheduler') {
        await update(state => {
          state.raw = raw;
          state.snapshot = snapshot;
          state.sync = { ...state.sync, state: 'ok', lastSuccessAt: snapshot.createdAt, message: null };
          state.audit.push({ id: randomUUID(), at: now().toISOString(), actorId: actor, action: 'snapshot.publish', result: 'ok', details: { snapshotId: snapshot.id, applications: snapshot.counts.applications, source: snapshot.source } });
        });
      },
      async backup() { throw new ApiError(405, 'BACKUP_LOCAL_ONLY', 'Backup lokal tidak digunakan pada runtime Vercel.'); },
      async restore() { throw new ApiError(405, 'RESTORE_LOCAL_ONLY', 'Pemulihan lokal tidak digunakan pada runtime Vercel.'); },
    };
  };

  const store: Store = {
    directory: '',

    read: () => current().read(),

    revision: () => current().revision?.() ?? 0,

    update: fn => current().update(fn),

    publish: (...args) =>
      current().publish(...args),

    backup: p => current().backup(p),

    restore: p => current().restore(p),
  };

  const sync = {
    async refresh(actor = 'scheduler'): Promise<SyncState> {
      const before = current().read();
      const references = before.settings.referenceTabs;
      const loaded = await readConfiguredWorkbook(references, true);
      assertMappingSource(before, loaded.raw);
      const availableReferences = references.filter(name => loaded.raw.sheets.some(sheet => sheet.name === name));
      const snapshot = normalizeWorkbook(loaded.raw, { referenceTabs: availableReferences, mappings: before.mappings, stableSnapshotId: true });
      const at = now().toISOString();
      await current().update(state => {
        state.raw = loaded.raw;
        state.snapshot = snapshot;
        state.sync = loaded.unavailableReferences.length
          ? { state: 'failed', lastAttemptAt: at, lastSuccessAt: snapshot.createdAt, nextRunAt: null, message: `Tab referensi ${loaded.unavailableReferences.join(', ')} tidak tersedia. Data utama tetap dibaca dari Google Sheets.` }
          : { state: 'ok', lastAttemptAt: at, lastSuccessAt: snapshot.createdAt, nextRunAt: null, message: null };
        state.audit.push({ id: randomUUID(), at, actorId: actor, action: 'sync.refresh', result: 'ok', details: { snapshotId: snapshot.id, source: 'google-sheets' } });
      });
      return current().read().sync;
    },
    async start() {},
    async stop() {},
    async idle() {},
    async reschedule() {},
  };

  const app = await createApp({
    config,
    store,
    now,

    authenticator: authenticate,

    hostedData: cronSecret
      ? 'vercel-cron'
      : 'manual',

    vercelProxy,

    prepareDataRequest: async (req, res, next) => {
      const persistent = await optionalPersistentStore();
      const saved = persistent?.read();
      const mountedPath = new URL(req.url || '/', 'https://sidaksa.invalid').pathname;
      const pathname = mountedPath.startsWith('/api/') ? mountedPath : `/api${mountedPath}`;
      const sourceFree = req.method === 'GET' && ['/api/settings', '/api/mappings', '/api/audit'].includes(pathname)
        || req.method === 'PUT' && pathname === '/api/settings'
        || req.method === 'POST' && pathname === '/api/sync';
      if (sourceFree) {
        const base = saved ?? emptyStoredState({ referenceTabs: config.referenceTabs, syncIntervalMinutes: config.syncIntervalMinutes, retentionDays: config.retentionDays });
        const requestStore = createRequestStore(base, persistent);
        res.locals.sidaksaPersistenceConfigured = options.persistenceConfigured === true;
        res.locals.sidaksaPersistenceAvailable = Boolean(persistent);
        active.run(requestStore, next);
        return;
      }
      let persistenceAvailable = Boolean(persistent);
      if (saved) {
        try { assertMappingSource(saved, { source: 'google-sheets', spreadsheetId: config.spreadsheetId }); }
        catch { persistenceAvailable = false; }
      }
      const references = persistenceAvailable && saved ? saved.settings.referenceTabs : config.referenceTabs;
      const loaded = await readConfiguredWorkbook(references);
      const base = persistenceAvailable && saved
        ? saved
        : emptyStoredState({ referenceTabs: config.referenceTabs, syncIntervalMinutes: config.syncIntervalMinutes, retentionDays: config.retentionDays });
      const availableReferences = base.settings.referenceTabs.filter(name => loaded.raw.sheets.some(sheet => sheet.name === name));
      const snapshot: Snapshot = normalizeWorkbook(loaded.raw, {
        referenceTabs: availableReferences,
        mappings: base.mappings,
        stableSnapshotId: true,
      });
      const attemptedAt = loaded.stale || loaded.unavailableReferences.length ? now().toISOString() : loaded.raw.fetchedAt;
      const directSync: SyncState = loaded.stale || loaded.unavailableReferences.length
        ? { state: 'failed', lastAttemptAt: attemptedAt, lastSuccessAt: loaded.raw.fetchedAt, nextRunAt: null, message: loaded.unavailableReferences.length ? `Tab referensi ${loaded.unavailableReferences.join(', ')} tidak tersedia. Data utama tetap dibaca dari Google Sheets.` : 'Pembaruan Google Sheets gagal. Data terakhir yang berhasil dibaca tetap ditampilkan.' }
        : { state: 'ok', lastAttemptAt: loaded.raw.fetchedAt, lastSuccessAt: loaded.raw.fetchedAt, nextRunAt: null, message: null };
      const state = { ...structuredClone(base), raw: loaded.raw, snapshot, sync: directSync };
      const requestStore = createRequestStore(state, persistenceAvailable ? persistent : null);
      res.locals.sidaksaPersistenceConfigured = options.persistenceConfigured === true;
      res.locals.sidaksaPersistenceAvailable = persistenceAvailable;
      active.run(requestStore, next);
    },

    sync,
  });

  const secretDigest = (value: string) =>
    createHash('sha256')
      .update(value)
      .digest();

  let lastCronAt: number | null = null;
  const cronProof = cronSecret
    ? secretDigest(`Bearer ${cronSecret}`)
    : null;

  return async (req, res) => {
    if (req.url === '/api/sidaksa-cron') {
      if (!cronProof || req.method !== 'GET') {
        fail(
          res,
          new ApiError(
            404,
            'NOT_FOUND',
            'Endpoint tidak ditemukan.'
          )
        );

        return;
      }

      if (
        !req.headers.authorization ||
        !timingSafeEqual(
          cronProof,
          secretDigest(req.headers.authorization)
        )
      ) {
        fail(
          res,
          new ApiError(
            401,
            'AUTH_REQUIRED',
            'Otorisasi penjadwal diperlukan.'
          )
        );

        return;
      }

      try {
        const elapsed = lastCronAt === null ? Infinity : now().getTime() - lastCronAt;
        if (elapsed >= config.syncIntervalMinutes * 60_000) {
          await readWorkbook(config.referenceTabs, true);
          lastCronAt = now().getTime();
        }

        res.setHeader(
          'Cache-Control',
          'private, no-store'
        );

        res.statusCode = 204;
        res.end();
      } catch (error) {
        fail(res, error);
      }

      return;
    }

    let path: string | null;

    try {
      path = resolveDataRequest(req.url || '');
    } catch {
      path = null;
    }

    if (!path) {
      fail(
        res,
        new ApiError(
          404,
          'NOT_FOUND',
          'Endpoint tidak ditemukan.'
        )
      );

      return;
    }

    req.url = path;

    for (const key of [
      'query',
      'body',
      'cookies',
    ] as const) {
      if (
        Object.getOwnPropertyDescriptor(
          req,
          key
        )?.configurable
      ) {
        Reflect.deleteProperty(req, key);
      }
    }

    app(req, res);
  };
}

let production: Promise<Handler> | undefined;

async function makeRuntimeHandler(
  env: NodeJS.ProcessEnv
) {
  const preview =
    env.VERCEL_ENV !== 'production';

  const appOrigin =
    env.SIDAKSA_WEB_ORIGIN?.trim() ||
    (
      preview && env.VERCEL_URL
        ? `https://${env.VERCEL_URL}`
        : 'https://dashboard-sidaksa.vercel.app'
    );

  if (!appOrigin.startsWith('https://')) {
    throw new ApiError(
      503,
      'HOSTED_DATA_UNCONFIGURED',
      'Origin frontend Vercel harus menggunakan HTTPS.'
    );
  }

  const config = readConfig({
    ...env,
    APP_ORIGIN: appOrigin,
    HOST: undefined,
    PORT: undefined,
    GOOGLE_APPLICATION_CREDENTIALS: undefined,
    GOOGLE_USE_ADC: 'false',
    SIDAKSA_DATA_DIR: undefined,
  });

  const serviceAccountJson =
    env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();

  config.credentialConfigured =
    Boolean(serviceAccountJson);

  config.sheetsConfigured = Boolean(
    config.spreadsheetId &&
    config.credentialConfigured
  );

  // Validasi sumber Google Sheets utama.
  if (!config.sheetsConfigured) {
    throw new ApiError(
      503,
      'SHEETS_UNCONFIGURED',
      'Spreadsheet ID atau kredensial Google Sheets belum dikonfigurasi.'
    );
  }

  // The private state store is distinct from the read-only Google Sheets source.
  const credentials =
    supabaseStateCredentials(env, preview);

  const privateState = createSupabaseStateAdapter(credentials);

  const cronSecret =
    !preview &&
    env.SIDAKSA_CRON_ENABLED === 'true' &&
    (env.CRON_SECRET?.length ?? 0) >= 24
      ? env.CRON_SECRET
      : undefined;

  return createVercelDataHandler({
    config,

    stateStore: privateState,

    persistenceConfigured: credentials !== null,

    loader: createGoogleSource(config, {
      serviceAccountJson,
    }),

    scope: preview
      ? 'preview'
      : 'production',

    cronSecret,

    vercelProxy: env.VERCEL === '1',
  });
}

export async function vercelData(
  req: IncomingMessage,
  res: ServerResponse
) {
  try {
    production ??=
      makeRuntimeHandler(process.env)
        .catch(error => {
          production = undefined;
          throw error;
        });

    await (await production)(req, res);
  } catch (error) {
    if (!res.headersSent) {
      fail(res, error);
    } else {
      res.destroy();
    }
  }
}
