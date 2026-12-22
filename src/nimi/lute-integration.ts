import { isDesktopCarrier } from './runtime'
import { CUSTOM_WORDBOOK_ID_PREFIX, type CustomWordbook } from './types'
import { sanitizeCustomWordbook } from './wordbooks'
import type { LanguageCategoryType, LanguageType, Word } from '@/typings'
import {
  isNimiConnectionRequiredResult,
  requireNimiRuntime,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeResult,
} from '@nimiplatform/app-shell'

export const LUTE_VOCABULARY_INTEGRATION_ID = 'io.github.nimiplatform.lute-v3.vocabulary.v1'
export const LUTE_LIST_LEARNING_TERMS_OP = 'vocabulary.list_learning_terms'

export interface LuteExportedTermPayload {
  readonly id: string
  readonly text: string
  readonly translation: string
  readonly pronunciation?: string
  readonly languageId: string
  readonly languageName: string
  readonly status: number
  readonly notes?: string
  readonly tags?: readonly string[]
}

export interface LuteVocabularyPayload {
  readonly languageId: string
  readonly languageName: string
  readonly activeBookTitle?: string
  readonly terms: readonly LuteExportedTermPayload[]
}

export type ImportFromLuteOutcome =
  | { readonly status: 'completed'; readonly wordbook: CustomWordbook; readonly sourceBookTitle: string }
  | { readonly status: 'connection-required' }
  | { readonly status: 'provider-unavailable'; readonly message: string }
  | { readonly status: 'permission-required'; readonly message: string }
  | { readonly status: 'empty'; readonly message: string }
  | { readonly status: 'failed'; readonly message: string }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function toQwertyTypableWord(term: LuteExportedTermPayload): { name: string; original: string } {
  const original = term.text.trim()
  if (term.languageId === 'ja' && term.pronunciation && /^[a-zA-Z\s'-]+$/.test(term.pronunciation.trim())) {
    return { name: term.pronunciation.trim(), original }
  }
  const stripped = original
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss')
    .trim()
  return { name: stripped || original, original }
}

function mapLanguage(languageId: string): { language: LanguageType; languageCategory: LanguageCategoryType } {
  if (languageId === 'de') return { language: 'de', languageCategory: 'de' }
  if (languageId === 'ja') return { language: 'romaji', languageCategory: 'ja' }
  return { language: 'en', languageCategory: 'en' }
}

export function buildWordbookFromLutePayload(payload: LuteVocabularyPayload): CustomWordbook | null {
  const words: Word[] = []
  for (const term of payload.terms) {
    const { name, original } = toQwertyTypableWord(term)
    if (!name) continue
    const baseTrans = (term.translation || '').trim() || `LUTE 学习词 (Lv.${term.status})`
    const transText = name.toLowerCase() !== original.toLowerCase() ? `${original} — ${baseTrans}` : baseTrans
    words.push({
      name,
      trans: [transText],
      usphone: (term.pronunciation || '').trim(),
      ukphone: '',
      ...(name.toLowerCase() !== original.toLowerCase() ? { notation: original } : {}),
    })
  }
  if (words.length === 0) return null

  const { language, languageCategory } = mapLanguage(payload.languageId)
  const safeLang = (payload.languageId || 'vocab').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'vocab'
  const langLabel = payload.languageName?.trim() || payload.languageId.toUpperCase()
  const now = new Date().toISOString()

  return sanitizeCustomWordbook({
    id: `${CUSTOM_WORDBOOK_ID_PREFIX}lute-${safeLang}`,
    name: `LUTE v3 · ${langLabel} 生词本`,
    description: payload.activeBookTitle
      ? `来自 LUTE v3《${payload.activeBookTitle}》的在学生词（跨应用集成导入）`
      : `来自 LUTE v3 的 ${langLabel} 在学生词（跨应用集成导入）`,
    language,
    languageCategory,
    sourceTopic: 'LUTE v3 Graded Reading',
    createdAt: now,
    updatedAt: now,
    words,
  })
}

export async function importVocabularyFromLute(
  options: {
    readonly languageId?: string
    readonly includeKnown?: boolean
    readonly limit?: number
    readonly signal?: AbortSignal
    readonly desktopCarrier?: boolean
    readonly requireRuntimeFn?: (opts?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>
  } = {},
): Promise<ImportFromLuteOutcome> {
  const desktopAvailable = options.desktopCarrier ?? isDesktopCarrier()
  if (!desktopAvailable) {
    return {
      status: 'provider-unavailable',
      message: '从 LUTE v3 导入生词本仅在 Nimi Desktop 桌面端集成环境中可用。',
    }
  }

  const requireFn = options.requireRuntimeFn ?? requireNimiRuntime
  const guard = await requireFn({
    feature: '从 LUTE v3 导入生词本',
    signal: options.signal,
  })

  if (isNimiConnectionRequiredResult(guard) || !guard.ok) {
    return { status: 'connection-required' }
  }

  const { scope } = guard
  if (options.signal?.aborted || scope.signal.aborted) {
    return { status: 'failed', message: '导入已取消。' }
  }

  try {
    const targets = await scope.client.integration.listCatalog()
    const candidates = targets.filter(
      (t) =>
        t.integrationId === LUTE_VOCABULARY_INTEGRATION_ID ||
        t.operations.some((op) => op.name === LUTE_LIST_LEARNING_TERMS_OP),
    )
    const liveTarget =
      candidates.find((t) => t.available && t.permittedOperations.includes(LUTE_LIST_LEARNING_TERMS_OP)) ??
      candidates.find((t) => t.available) ??
      candidates[0]

    if (!liveTarget || !liveTarget.available) {
      return {
        status: 'provider-unavailable',
        message: '请先在 Nimi 中打开 LUTE v3，使其在线提供生词本读取服务。',
      }
    }

    if (!liveTarget.permittedOperations.includes(LUTE_LIST_LEARNING_TERMS_OP)) {
      return {
        status: 'permission-required',
        message: '请在 Nimi Home「集成 → 应用提供的集成 → LUTE v3」中允许 Qwerty Learner 读取在学生词。',
      }
    }

    const inputPayload: Record<string, unknown> = { limit: options.limit ?? 50 }
    if (options.languageId) inputPayload.languageId = options.languageId
    if (typeof options.includeKnown === 'boolean') inputPayload.includeKnown = options.includeKnown

    let call = await scope.client.integration.invoke({
      targetRef: liveTarget.targetRef,
      operation: LUTE_LIST_LEARNING_TERMS_OP,
      inputJson: JSON.stringify(inputPayload),
    })

    const deadline = Date.now() + 15_000
    while (call.status === 'accepted' && Date.now() < deadline) {
      if (options.signal?.aborted || scope.signal.aborted) {
        return { status: 'failed', message: '导入已取消。' }
      }
      await sleep(250)
      call = await scope.client.integration.getCall({ callId: call.callId })
    }

    if (call.status !== 'completed') {
      return {
        status: 'failed',
        message: call.errorCode
          ? `LUTE v3 返回错误（${call.errorCode}）。`
          : `调用状态异常（${call.status}）。`,
      }
    }

    const parsed = JSON.parse(call.resultJson || '{}') as LuteVocabularyPayload
    const wordbook = buildWordbookFromLutePayload(parsed)
    if (!wordbook) {
      return {
        status: 'empty',
        message: 'LUTE v3 当前语言下没有可导入的在学生词（状态 1–4）。',
      }
    }

    return {
      status: 'completed',
      wordbook,
      sourceBookTitle: parsed.activeBookTitle ?? '',
    }
  } catch (error) {
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : '从 LUTE v3 导入生词失败。',
    }
  }
}
