import { guardNimiRuntime, isNimiConnectionRequiredResult } from './runtime'
import type { CustomWordbook, ErrorBookSnapshotEntry, NimiSyncMetaV1, NimiSyncSnapshotV1 } from './types'
import { sanitizeCustomWordbook } from './wordbooks'
import { db } from '@/utils/db'
import { WordRecord } from '@/utils/db/record'
import type { NimiAppScope, NimiRequireRuntimeBlockedResult } from '@nimiplatform/app-shell'
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts'

export const NIMI_SYNC_META_PATH = 'qwerty-learner/v1/meta.json'
export const NIMI_SYNC_JSON_SNAPSHOT_PATH = 'qwerty-learner/v1/snapshot.json'
export const NIMI_SYNC_ASSET_SNAPSHOT_PATH = 'qwerty-learner/v1/snapshot-asset.json'

// Stay safely below Nimi Runtime's 256 KiB single JSON document limit.
const JSON_DOC_MAX_SAFE_BYTES = 200 * 1024

type RuntimeStorageClient = NimiAppScope['client']['storage']

export type NimiSyncSaveResult =
  | { readonly status: 'saved'; readonly meta: NimiSyncMetaV1 }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string }

export type NimiSyncLoadResult =
  | { readonly status: 'loaded'; readonly snapshot: NimiSyncSnapshotV1; readonly meta: NimiSyncMetaV1 }
  | { readonly status: 'empty' }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string }

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const rec = error as { status?: unknown; code?: unknown; reasonCode?: unknown; message?: unknown }
  const text = `${String(rec.code ?? '')} ${String(rec.reasonCode ?? '')} ${String(rec.message ?? '')}`.toLowerCase()
  return rec.status === 404 || text.includes('not-found') || text.includes('not_found') || text.includes('not found') || text.includes('enoent') || text.includes('missing')
}

async function readAssetText(storage: RuntimeStorageClient, relativePath: string): Promise<{ text: string; sizeBytes: number }> {
  const result = await storage.assets.read({ relativePath })
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of result.body) {
    chunks.push(chunk)
    total += chunk.byteLength
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return {
    text: new TextDecoder().decode(merged),
    sizeBytes: merged.byteLength,
  }
}

export async function collectLocalErrorBookSnapshot(): Promise<ErrorBookSnapshotEntry[]> {
  const records = await db.wordRecords.where('wrongCount').above(0).toArray()
  return records.map((rec) => ({
    word: rec.word,
    dict: rec.dict,
    chapter: rec.chapter,
    timeStamp: rec.timeStamp,
    timing: Array.isArray(rec.timing) ? [...rec.timing] : [],
    wrongCount: rec.wrongCount,
    mistakes: rec.mistakes ? { ...rec.mistakes } : {},
  }))
}

export async function applyErrorBookSnapshotToLocalDb(entries: ErrorBookSnapshotEntry[]): Promise<number> {
  if (entries.length === 0) return 0
  const existing = await db.wordRecords.where('wrongCount').above(0).toArray()
  const existingKeys = new Set(existing.map((r) => `${r.dict}|${r.word}|${r.timeStamp}|${r.wrongCount}`))
  let inserted = 0

  for (const entry of entries) {
    const key = `${entry.dict}|${entry.word}|${entry.timeStamp}|${entry.wrongCount}`
    if (existingKeys.has(key)) continue
    const rec = new WordRecord(entry.word, entry.dict, entry.chapter, entry.timing, entry.wrongCount, entry.mistakes)
    rec.timeStamp = entry.timeStamp
    await db.wordRecords.add(rec)
    existingKeys.add(key)
    inserted += 1
  }
  return inserted
}

function sanitizeErrorRecordEntry(raw: unknown): ErrorBookSnapshotEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<ErrorBookSnapshotEntry>
  if (typeof r.word !== 'string' || !r.word.trim() || typeof r.dict !== 'string' || !r.dict.trim()) return null
  if (typeof r.wrongCount !== 'number' || !Number.isFinite(r.wrongCount) || r.wrongCount <= 0) return null
  return {
    word: r.word,
    dict: r.dict,
    chapter: typeof r.chapter === 'number' ? r.chapter : null,
    timeStamp: typeof r.timeStamp === 'number' && Number.isFinite(r.timeStamp) ? r.timeStamp : Math.floor(Date.now() / 1000),
    timing: Array.isArray(r.timing) ? r.timing.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)) : [],
    wrongCount: Math.floor(r.wrongCount),
    mistakes: r.mistakes && typeof r.mistakes === 'object' ? (r.mistakes as Record<number, string[]>) : {},
  }
}

export function parseNimiSyncSnapshot(raw: unknown): NimiSyncSnapshotV1 {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Nimi PC 快照格式无效。')
  }
  const obj = raw as Partial<NimiSyncSnapshotV1>
  if (obj.format !== 'qwerty-learner.nimi-sync/v1') {
    throw new Error('不支持的 Nimi PC 快照版本。')
  }
  const customWordbooks = Array.isArray(obj.customWordbooks)
    ? obj.customWordbooks.map(sanitizeCustomWordbook).filter((wb): wb is CustomWordbook => wb !== null)
    : []
  const errorRecords = Array.isArray(obj.errorRecords)
    ? obj.errorRecords.map(sanitizeErrorRecordEntry).filter((entry): entry is ErrorBookSnapshotEntry => entry !== null)
    : []

  return {
    format: 'qwerty-learner.nimi-sync/v1',
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    customWordbooks,
    errorRecords,
  }
}

export async function saveSnapshotToNimiPc(input: {
  readonly customWordbooks: CustomWordbook[]
  readonly errorRecords?: ErrorBookSnapshotEntry[]
  readonly now?: string
}): Promise<NimiSyncSaveResult> {
  const guard = await guardNimiRuntime({
    feature: 'Nimi PC 同步保存',
    action: 'storage',
  })
  if (!guard.ok) {
    return { status: 'connection-required', blocked: guard }
  }

  try {
    const storage = guard.scope.client.storage
    const errorRecords = input.errorRecords ?? (await collectLocalErrorBookSnapshot())
    const updatedAt = input.now ?? new Date().toISOString()
    const snapshot: NimiSyncSnapshotV1 = {
      format: 'qwerty-learner.nimi-sync/v1',
      updatedAt,
      customWordbooks: input.customWordbooks,
      errorRecords,
    }

    const encodedBytes = new TextEncoder().encode(JSON.stringify(snapshot))
    let storageKind: 'json' | 'asset'
    let snapshotPath: string
    let sizeBytes: number

    if (encodedBytes.byteLength <= JSON_DOC_MAX_SAFE_BYTES) {
      const writeRes = await storage.writeJson(NIMI_SYNC_JSON_SNAPSHOT_PATH, snapshot as unknown as NimiJsonValue)
      storageKind = 'json'
      snapshotPath = NIMI_SYNC_JSON_SNAPSHOT_PATH
      sizeBytes = writeRes.sizeBytes || encodedBytes.byteLength
    } else {
      const assetRes = await storage.assets.write({
        relativePath: NIMI_SYNC_ASSET_SNAPSHOT_PATH,
        body: encodedBytes,
        mediaType: 'application/json',
        overwrite: true,
      })
      storageKind = 'asset'
      snapshotPath = NIMI_SYNC_ASSET_SNAPSHOT_PATH
      sizeBytes = assetRes.sizeBytes || encodedBytes.byteLength
    }

    const meta: NimiSyncMetaV1 = {
      format: 'qwerty-learner.nimi-sync-meta/v1',
      updatedAt,
      storageKind,
      snapshotPath,
      customWordbookCount: snapshot.customWordbooks.length,
      errorRecordCount: snapshot.errorRecords.length,
      sizeBytes,
    }

    await storage.writeJson(NIMI_SYNC_META_PATH, meta as unknown as NimiJsonValue)
    return { status: 'saved', meta }
  } catch (error) {
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function loadSnapshotFromNimiPc(options: { readonly silent?: boolean } = {}): Promise<NimiSyncLoadResult> {
  const guard = await guardNimiRuntime({
    feature: 'Nimi PC 同步恢复',
    action: 'storage',
    ...(options.silent ? { silent: true } : {}),
  })
  if (!guard.ok) {
    return { status: 'connection-required', blocked: guard }
  }

  try {
    const storage = guard.scope.client.storage
    let meta: NimiSyncMetaV1 | null = null
    try {
      const metaDoc = await storage.readJson(NIMI_SYNC_META_PATH)
      if (metaDoc.value && typeof metaDoc.value === 'object') {
        const candidate = metaDoc.value as Partial<NimiSyncMetaV1>
        if (candidate.format === 'qwerty-learner.nimi-sync-meta/v1' && typeof candidate.snapshotPath === 'string') {
          meta = candidate as NimiSyncMetaV1
        }
      }
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw error
      }
      return { status: 'empty' }
    }

    if (!meta) {
      return { status: 'empty' }
    }

    let rawSnapshot: unknown
    if (meta.storageKind === 'asset') {
      const assetRead = await readAssetText(storage, meta.snapshotPath)
      rawSnapshot = JSON.parse(assetRead.text)
    } else {
      const snapDoc = await storage.readJson(meta.snapshotPath)
      rawSnapshot = snapDoc.value
    }

    const snapshot = parseNimiSyncSnapshot(rawSnapshot)
    return { status: 'loaded', snapshot, meta }
  } catch (error) {
    if (isNotFoundError(error)) {
      return { status: 'empty' }
    }
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}
