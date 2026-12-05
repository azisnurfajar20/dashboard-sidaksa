
import { randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { ApiError } from './auth.js';
import type { Config } from './config.js';
import { normalizeWorkbook } from './domain/normalize.js';
import {
  assertMappingSource,
  emptyStoredState,
  validateStoredState,
  type Store,
} from './store.js';

const maxBytes = 24 * 1024 * 1024;

export const syncLeaseMs = 90_000;

const unavailable = () =>
  new ApiError(
    503,
    'STORE_UNAVAILABLE',
    'Database privat SIDAKSA tidak tersedia.'
  );

const conflict = () =>
  new ApiError(
    409,
    'STORE_CONFLICT',
    'Data berubah bersamaan. Muat ulang sebelum mencoba lagi.'
  );

const busy = () =>
  new ApiError(
    409,
    'SYNC_RUNNING',
    'Sinkronisasi sedang berjalan.'
  );

export interface PrivateStateAdapter {
  read(
    key: string
  ): Promise<{ value: string; etag: string } | null>;

  write(
    key: string,
    value: string,
    expected: string | null
  ): Promise<string | null>;

  prune(
    prefix: string,
    cutoff: number
  ): Promise<void>;
}

export interface SupabaseStateCredentials {
  url: string;
  key: string;
}

export function supabaseStateCredentials(
  env: NodeJS.ProcessEnv,
  preview: boolean
): SupabaseStateCredentials | null {
  const url = (preview ? env.SIDAKSA_PREVIEW_SUPABASE_URL : env.SUPABASE_URL)?.trim();
  const key = (preview
    ? env.SIDAKSA_PREVIEW_SUPABASE_SECRET_KEY
    : env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!url || !key) return null;
  try { if (new URL(url).protocol !== 'https:') return null; } catch { return null; }
  return { url, key };
}

export function createSupabaseStateAdapter(
  credentials: SupabaseStateCredentials | null,
  injected?: SupabaseClient
): PrivateStateAdapter {
  const client = injected || (credentials ? createClient(credentials.url, credentials.key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (input, init = {}) => {
      const timeout = AbortSignal.timeout(4000);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return fetch(input, { ...init, signal });
    } },
  }) : null);
  const unavailableStore = () => unavailable();

  return {
    async read(key) {
      if (!client) throw unavailableStore();
      const { data, error } = await client.from('sidaksa_private_state').select('value,etag').eq('object_key', key).maybeSingle();
      if (error) throw unavailableStore();
      if (!data) return null;
      if (typeof data.value !== 'string' || Buffer.byteLength(data.value, 'utf8') > maxBytes) throw unavailableStore();
      return { value: data.value, etag: data.etag };
    },

    async write(key, value, expected) {
      if (!client || Buffer.byteLength(value, 'utf8') > maxBytes) throw unavailableStore();
      const { data, error } = await client.rpc('sidaksa_private_state_cas', { p_key: key, p_value: value, p_expected_etag: expected });
      if (error) throw unavailableStore();
      if (!data?.updated) return null;
      return data.etag;
    },

    async prune(prefix, cutoff) {
      if (!client) throw unavailableStore();
      const { error } = await client.from('sidaksa_private_state').delete().like('object_key', `${prefix}%`).lt('updated_at', new Date(cutoff).toISOString());
      if (error) throw unavailableStore();
    },
  };
}

export async function openSupabaseState({
  stateAdapter,
  config,
  now = () => new Date(),
  scope = 'test',
}: {
  stateAdapter: PrivateStateAdapter;
  config: Config;
  now?: () => Date;
  scope?: 'test' | 'production' | 'preview';
}): Promise<Store> {
  const prefix = `sidaksa/v1/${scope}/`;
  const key = `${prefix}state.json`;

  const saved = await stateAdapter.read(key);

  let etag = saved?.etag ?? null;
  let ownsSync = false;

  const defaults = {
    referenceTabs: config.referenceTabs,
    syncIntervalMinutes: config.syncIntervalMinutes,
    retentionDays: config.retentionDays,
  };

  let current = emptyStoredState(defaults);

  if (saved) {
    try {
      current = validateStoredState(
        JSON.parse(saved.value)
      );
    } catch {
      throw new ApiError(
        503,
        'STORE_INVALID',
        'Penyimpanan Google Sheets tidak valid; pemulihan diperlukan.'
      );
    }
  }

  const attemptAt = Date.parse(
    current.sync.lastAttemptAt || ''
  );

  if (
    current.sync.state === 'running' &&
    (
      !Number.isFinite(attemptAt) ||
      now().getTime() - attemptAt >= syncLeaseMs
    )
  ) {
    current.sync = {
      ...current.sync,
      state: 'failed',
      message:
        'Percobaan sinkronisasi terhenti. Jalankan kembali dari Pengaturan.',
    };
  }

  const update = async (
    mutate: Parameters<Store['update']>[0]
  ) => {
    if (
      current.sync.state === 'running' &&
      !ownsSync
    ) {
      throw busy();
    }

    const next = structuredClone(current);

    await mutate(next);

    const checked = validateStoredState(next);

    const fresh = await stateAdapter.write(
      key,
      JSON.stringify(checked),
      etag
    );

    if (!fresh) throw conflict();

    ownsSync =
      checked.sync.state === 'running' &&
      (
        ownsSync ||
        current.sync.state !== 'running'
      );

    current = checked;
    etag = fresh;
  };

  return {
    directory: '',

    read: () => structuredClone(current),

    update,

    async publish(
      raw,
      snapshot,
      actor = 'scheduler'
    ) {
      if (!ownsSync) throw busy();

      assertMappingSource(current, raw);

      const canonical = normalizeWorkbook(raw, {
        referenceTabs:
          snapshot.referenceStats.approvedReferenceTabs,
        mappings: current.mappings,
      });

      if (
        JSON.stringify(canonical) !==
        JSON.stringify(snapshot)
      ) {
        throw unavailable();
      }

      const history = `${prefix}history/`;

      const archive =
        `${history}${snapshot.id}-${randomUUID()}.json`;

      const archived = await stateAdapter.write(
        archive,
        JSON.stringify({
          version: 1,
          raw,
          snapshot,
          mappings: current.mappings,
        }),
        null
      );

      if (!archived) throw conflict();

      const at = now();

      const cutoff =
        at.getTime() -
        current.settings.retentionDays * 86_400_000;

      await update(state => {
        state.raw = raw;
        state.snapshot = snapshot;

        state.sync = {
          ...state.sync,
          state: 'ok',
          lastSuccessAt: snapshot.createdAt,
          message: null,
        };

        state.audit.push({
          id: randomUUID(),
          at: at.toISOString(),
          actorId: actor,
          action: 'snapshot.publish',
          result: 'ok',
          details: {
            snapshotId: snapshot.id,
            applications: snapshot.counts.applications,
            source: snapshot.source,
          },
        });

        state.audit = state.audit.filter(
          event => Date.parse(event.at) >= cutoff
        );

        state.reviews = state.reviews.filter(
          event => Date.parse(event.at) >= cutoff
        );
      });

      await stateAdapter.prune(history, cutoff).catch(() => {});
    },

    async backup() {
      throw new ApiError(
        405,
        'BACKUP_LOCAL_ONLY',
        'CLI backup hanya berlaku untuk penyimpanan lokal.'
      );
    },

    async restore() {
      throw new ApiError(
        405,
        'RESTORE_LOCAL_ONLY',
        'CLI restore hanya berlaku untuk penyimpanan lokal.'
      );
    },
  };
}
