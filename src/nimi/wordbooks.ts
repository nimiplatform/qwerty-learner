import {
  CUSTOM_WORDBOOK_ID_PREFIX,
  CUSTOM_WORDBOOK_URL_PREFIX,
  type CustomWordbook,
  type NimiSessionViewState,
  type NimiTutorDrawerState,
} from './types'
import { idDictionaryMap } from '@/resources/dictionary'
import type { Dictionary, LanguageCategoryType, LanguageType, Word } from '@/typings'
import { calcChapterCount } from '@/utils'
import { atom } from 'jotai'

export const GUEST_CUSTOM_WORDBOOKS_STORAGE_KEY = 'qwerty-learner:guest:custom-wordbooks:v1'
const GUEST_IMPORT_DECISIONS_KEY = 'qwerty-learner:guest-import-decisions:v1'

function isValidWord(entry: unknown): entry is Word {
  if (!entry || typeof entry !== 'object') return false
  const record = entry as Partial<Word>
  return typeof record.name === 'string' && record.name.trim().length > 0 && Array.isArray(record.trans)
}

export function sanitizeCustomWordbook(input: unknown): CustomWordbook | null {
  if (!input || typeof input !== 'object') return null
  const raw = input as Partial<CustomWordbook>
  if (typeof raw.id !== 'string' || !raw.id.startsWith(CUSTOM_WORDBOOK_ID_PREFIX)) return null
  if (typeof raw.name !== 'string' || !raw.name.trim()) return null
  if (!Array.isArray(raw.words)) return null

  const words: Word[] = []
  const seen = new Set<string>()
  for (const item of raw.words) {
    if (!isValidWord(item)) continue
    const name = item.name.trim()
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const trans = item.trans.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())
    if (trans.length === 0) continue
    words.push({
      name,
      trans,
      usphone: typeof item.usphone === 'string' ? item.usphone.trim() : '',
      ukphone: typeof item.ukphone === 'string' ? item.ukphone.trim() : '',
      ...(typeof item.notation === 'string' && item.notation.trim() ? { notation: item.notation.trim() } : {}),
    })
  }
  if (words.length === 0) return null

  const language: LanguageType = raw.language ?? 'en'
  const languageCategory: LanguageCategoryType =
    raw.languageCategory ??
    (language === 'ja' || language === 'romaji'
      ? 'ja'
      : language === 'de'
      ? 'de'
      : language === 'code'
      ? 'code'
      : language === 'kk' || language === 'hapin'
      ? 'kk'
      : language === 'id'
      ? 'id'
      : 'en')

  const now = new Date().toISOString()
  return {
    id: raw.id,
    name: raw.name.trim(),
    description: typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : 'AI 生成自定义词库',
    language,
    languageCategory,
    ...(typeof raw.sourceTopic === 'string' && raw.sourceTopic.trim() ? { sourceTopic: raw.sourceTopic.trim() } : {}),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
    words,
  }
}

export function loadGuestCustomWordbooks(): CustomWordbook[] {
  if (typeof window === 'undefined' || !window.localStorage) return []
  try {
    const raw = window.localStorage.getItem(GUEST_CUSTOM_WORDBOOKS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.map(sanitizeCustomWordbook).filter((wb): wb is CustomWordbook => wb !== null)
  } catch {
    return []
  }
}

export function saveGuestCustomWordbooks(wordbooks: CustomWordbook[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(GUEST_CUSTOM_WORDBOOKS_STORAGE_KEY, JSON.stringify(wordbooks))
  } catch {
    // Ignore storage quota errors in restricted private browsing modes.
  }
}

function readGuestImportDecisions(): Record<string, 'imported' | 'dismissed'> {
  if (typeof window === 'undefined' || !window.sessionStorage) return {}
  try {
    const raw = window.sessionStorage.getItem(GUEST_IMPORT_DECISIONS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, 'imported' | 'dismissed'>) : {}
  } catch {
    return {}
  }
}

export function hasGuestImportDecision(viewKey: string): boolean {
  return viewKey in readGuestImportDecisions()
}

export function recordGuestImportDecision(viewKey: string, decision: 'imported' | 'dismissed'): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return
  try {
    const current = readGuestImportDecisions()
    current[viewKey] = decision
    window.sessionStorage.setItem(GUEST_IMPORT_DECISIONS_KEY, JSON.stringify(current))
  } catch {
    // Best-effort session storage only.
  }
}

export function customWordbookToDictionary(wordbook: CustomWordbook): Dictionary {
  return {
    id: wordbook.id,
    name: wordbook.name,
    description: wordbook.description,
    category: 'AI 自定义词库',
    tags: ['AI 词库'],
    url: `${CUSTOM_WORDBOOK_URL_PREFIX}${wordbook.id.slice(CUSTOM_WORDBOOK_ID_PREFIX.length)}`,
    length: wordbook.words.length,
    language: wordbook.language,
    languageCategory: wordbook.languageCategory,
    chapterCount: calcChapterCount(wordbook.words.length),
  }
}

export function isCustomWordbookId(id: string): boolean {
  return id.startsWith(CUSTOM_WORDBOOK_ID_PREFIX)
}

export function isCustomWordbookUrl(url: string): boolean {
  return url.startsWith(CUSTOM_WORDBOOK_URL_PREFIX)
}

export function createCustomWordbookId(seed?: string): string {
  const slug = (seed ?? 'set')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  const suffix = Math.random().toString(36).slice(2, 8)
  return `${CUSTOM_WORDBOOK_ID_PREFIX}${slug || 'set'}-${Date.now().toString(36)}-${suffix}`
}

// Runtime in-memory lookup mirror so synchronous/SWR fetchers can resolve active
// custom wordbooks without leaking authenticated wordbooks into guest storage.
let activeCustomWordbooksRegistry: CustomWordbook[] = loadGuestCustomWordbooks()

export function syncCustomWordbooksRegistry(wordbooks: CustomWordbook[]): void {
  activeCustomWordbooksRegistry = wordbooks
}

export function getActiveCustomWordbooksFromRegistry(): CustomWordbook[] {
  return activeCustomWordbooksRegistry
}

export function findCustomWordbookById(id: string): CustomWordbook | undefined {
  return activeCustomWordbooksRegistry.find((wb) => wb.id === id)
}

export function findCustomWordbookByUrl(url: string): CustomWordbook | undefined {
  if (!isCustomWordbookUrl(url)) return undefined
  const id = `${CUSTOM_WORDBOOK_ID_PREFIX}${url.slice(CUSTOM_WORDBOOK_URL_PREFIX.length)}`
  return findCustomWordbookById(id)
}

export function resolveDictionaryById(id: string, customWordbooks?: CustomWordbook[]): Dictionary | undefined {
  const builtIn = idDictionaryMap[id]
  if (builtIn) return builtIn
  const pool = customWordbooks ?? activeCustomWordbooksRegistry
  const custom = pool.find((wb) => wb.id === id)
  return custom ? customWordbookToDictionary(custom) : undefined
}

// --- Isolated Jotai Atoms ---

export const nimiSessionAtom = atom<NimiSessionViewState>({
  shellReady: false,
  connected: false,
  viewKey: null,
  displayName: null,
  tutorSlot: null,
  speechSlot: null,
  pendingGuestImport: false,
})

/** Guest-only custom wordbooks (persisted locally in browser localStorage). */
const guestWordbooksBaseAtom = atom<CustomWordbook[]>(loadGuestCustomWordbooks())

export const guestCustomWordbooksAtom = atom(
  (get) => get(guestWordbooksBaseAtom),
  (get, set, next: CustomWordbook[] | ((prev: CustomWordbook[]) => CustomWordbook[])) => {
    const resolved = typeof next === 'function' ? next(get(guestWordbooksBaseAtom)) : next
    set(guestWordbooksBaseAtom, resolved)
    saveGuestCustomWordbooks(resolved)
    if (!get(nimiSessionAtom).connected) {
      syncCustomWordbooksRegistry(resolved)
    }
  },
)

/**
 * Authenticated Nimi account custom wordbooks.
 * Kept strictly in memory (never written into guest localStorage) and purged
 * immediately on sign-out, account switch, or `nimi:revoked`.
 */
const accountWordbooksBaseAtom = atom<CustomWordbook[]>([])

export const accountCustomWordbooksAtom = atom(
  (get) => get(accountWordbooksBaseAtom),
  (get, set, next: CustomWordbook[] | ((prev: CustomWordbook[]) => CustomWordbook[])) => {
    const resolved = typeof next === 'function' ? next(get(accountWordbooksBaseAtom)) : next
    set(accountWordbooksBaseAtom, resolved)
    if (get(nimiSessionAtom).connected) {
      syncCustomWordbooksRegistry(resolved)
    }
  },
)

/** Active visible custom wordbooks strictly scoped to the current session posture. */
export const activeCustomWordbooksAtom = atom<CustomWordbook[]>((get) => {
  const session = get(nimiSessionAtom)
  return session.connected ? get(accountCustomWordbooksAtom) : get(guestCustomWordbooksAtom)
})

export const activeCustomDictionariesAtom = atom<Dictionary[]>((get) => {
  return get(activeCustomWordbooksAtom).map(customWordbookToDictionary)
})

/** Last confirmed Nimi PC sync metadata (in-memory only; cleared on disconnect/revoke). */
export const nimiLastSyncMetaAtom = atom<{
  readonly updatedAt: string
  readonly customWordbookCount: number
  readonly errorRecordCount: number
  readonly sizeBytes: number
  readonly status: 'synced' | 'unsaved' | 'idle'
} | null>(null)

/** In-memory cache of AI Tutor explanations (cleared on sign-out/revocation). */
export const nimiTutorCacheAtom = atom<Record<string, string>>({})

export const nimiTutorDrawerAtom = atom<NimiTutorDrawerState>({
  open: false,
  tab: 'tutor',
  targetWord: null,
})

/** Merge custom wordbooks by id without losing distinct entries. */
export function mergeWordbookLists(existing: CustomWordbook[], incoming: CustomWordbook[]): CustomWordbook[] {
  const byId = new Map<string, CustomWordbook>()
  for (const wb of existing) {
    byId.set(wb.id, wb)
  }
  for (const wb of incoming) {
    byId.set(wb.id, wb)
  }
  return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}
