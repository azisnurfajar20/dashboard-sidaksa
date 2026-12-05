
import { randomUUID } from 'node:crypto';
import { del, get, list, put } from '@vercel/blob';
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
    'Penyimpanan privat SIDAKSA tidak tersedia.'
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

export interface PrivateBlob {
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

export interface PrivateBlobCredentials {
  storeId?: string;
  token?: string;
  oidcToken?: string;
}

// Production uses its own private store; Preview must be explicitly isolated.
export function privateBlobCredentials(
  env: NodeJS.ProcessEnv,
  preview: boolean
): PrivateBlobCredentials | null {
  const storeId = (preview ? env.SIDAKSA_PREVIEW_BLOB_STORE_ID : env.BLOB_STORE_ID)?.trim();
  const token = (preview ? env.SIDAKSA_PREVIEW_BLOB_READ_WRITE_TOKEN : env.BLOB_READ_WRITE_TOKEN)?.trim();
  const oidcToken = preview ? env.SIDAKSA_PREVIEW_VERCEL_OIDC_TOKEN?.trim() : env.VERCEL_OIDC_TOKEN?.trim();
  if (storeId && (!preview || oidcToken)) return { storeId, ...(oidcToken ? { oidcToken } : {}) };
  if (token && !preview) return { token };
  return null;
}

export function createPrivateBlob(
  credentials: PrivateBlobCredentials | null
): PrivateBlob {
  const options = credentials ?? undefined;
  const pathname = (key: string) => `sidaksa-private/${key}`;

  return {
    async read(key) {
      if (!options) throw unavailable();
      try {
        const pointer = await get(pathname(key), { access: 'private', useCache: false, ...options });
        if (!pointer) return null;
        const versionUrl = (await new Response(pointer.stream).text()).trim();
        if (!versionUrl.startsWith('https://') || !versionUrl.includes('.blob.vercel-storage.com/')) throw unavailable();
        const blob = await get(versionUrl, { access: 'private', useCache: false, ...options });
        if (!blob) throw unavailable();
        if (blob.blob.size === null || blob.blob.size > maxBytes) throw unavailable();
        const value = await new Response(blob.stream).text();
        return { value, etag: blob.blob.etag };
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw unavailable();
      }
    },

    async write(key, value, expected) {
      if (!options || Buffer.byteLength(value, 'utf8') > maxBytes) throw unavailable();
      try {
        const keyPath = pathname(`${key}.versions/${randomUUID()}`);
        const result = await put(keyPath, value, {
          access: 'private',
          contentType: 'application/json',
          addRandomSuffix: false,
          allowOverwrite: false,
          ...options,
        });
        const pointer = await put(pathname(key), result.url, {
          access: 'private', contentType: 'text/plain', addRandomSuffix: false,
          allowOverwrite: false, ...options,
          ...(expected ? { ifMatch: expected } : {}),
        });
        return pointer.etag;
      } catch (error) {
        if (['BlobPreconditionFailedError', 'BlobPathnameMismatchError'].includes((error as { name?: string })?.name || '')) return null;
        throw unavailable();
      }
    },

    async prune(prefix, cutoff) {
      if (!options) throw unavailable();
      try {
        let cursor: string | undefined;
        do {
          const page = await list({ prefix: pathname(prefix), limit: 1000, cursor, ...options });
          const expired = page.blobs.filter(blob => blob.uploadedAt.getTime() < cutoff).map(blob => blob.pathname);
          if (expired.length) await del(expired, options);
          cursor = page.hasMore ? page.cursor : undefined;
        } while (cursor);
      } catch {
        throw unavailable();
      }
    },
  };
}

export async function openVercelStore({
  blob,
  config,
  now = () => new Date(),
  scope = 'test',
}: {
  blob: PrivateBlob;
  config: Config;
  now?: () => Date;
  scope?: 'test' | 'production' | 'preview';
}): Promise<Store> {
  const prefix = `sidaksa/v1/${scope}/`;
  const key = `${prefix}state.json`;

  const saved = await blob.read(key);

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

    const fresh = await blob.write(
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

      const archived = await blob.write(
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

      await blob.prune(history, cutoff).catch(() => {});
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
