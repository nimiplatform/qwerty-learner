import { guardNimiRuntime, isNimiConnectionRequiredResult, registerActiveNimiOperation } from './runtime'
import type { CustomWordbook, NimiTutorMode, NimiTutorWordTarget } from './types'
import { createCustomWordbookId, sanitizeCustomWordbook } from './wordbooks'
import type { LanguageType, Word } from '@/typings'
import type { NimiRequireRuntimeBlockedResult } from '@nimiplatform/app-shell'
import type { NimiLocalAppTextMessage, NimiLocalAppTextTurnEvent, NimiLocalAppTextTurnInput } from '@nimiplatform/sdk/app'

export type NimiStreamOutcome =
  | { readonly status: 'completed'; readonly text: string }
  | { readonly status: 'cancelled'; readonly partialText: string }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string; readonly code?: string; readonly partialText: string }

export interface StreamWordExplanationInput {
  readonly target: NimiTutorWordTarget
  readonly mode: NimiTutorMode
  readonly signal?: AbortSignal
  readonly onDelta?: (delta: string, accumulated: string) => void
}

export function buildWordExplanationMessages(target: NimiTutorWordTarget, mode: NimiTutorMode): NimiLocalAppTextMessage[] {
  const phonetic = target.usphone || target.ukphone || ''
  const translations = target.trans.filter(Boolean).join('；')
  const dictLabel = target.dictName ? `（来源词库：${target.dictName}）` : ''

  const systemPrompt = [
    '你是 Qwerty Learner 的 AI 词汇私教，帮助学习者结合打字肌肉记忆高效掌握词汇。',
    '请使用简洁清晰的中文讲解，英文例句务必自然地道，避免冗长空话。',
    '每条英文例句请使用格式：`- **Example:** <英文例句>`，下一行给出中文翻译，便于学习者一键语音朗读例句。',
  ].join('\n')

  const wordHeader = [
    `目标词条：${target.name}${dictLabel}`,
    phonetic ? `音标：/${phonetic}/` : '',
    translations ? `已有释义：${translations}` : '',
  ]
    .filter(Boolean)
    .join('\n')

  let taskInstruction: string
  switch (mode) {
    case 'etymology':
      taskInstruction = '请重点拆解该词的词根、词缀、词源故事，并提供 1-2 个形象易记的助记法与拼写易错点提示。'
      break
    case 'confusing':
      taskInstruction = '请列出 2-4 个最容易混淆的近义词或形近词，用清晰对比说明它们在语境、语气和搭配上的区别，并附简短例句。'
      break
    case 'examples':
      taskInstruction = '请提供 3 个覆盖不同真实场景（职场/学术/日常）的地道例句，每个例句标注核心搭配并附自然中文译文。'
      break
    case 'comprehensive':
    default:
      taskInstruction = [
        '请按以下三个简明小节输出讲解：',
        '### 1. 语境例句',
        '给出 2-3 个地道实用例句（严格使用 `- **Example:** <英文原句>` 格式并附中文译文）。',
        '### 2. 词根词源与助记',
        '拆解词根词缀或拼写结构，给出高效记忆钩子。',
        '### 3. 易混词与高频搭配',
        '对比 2 个易混词或给出 2-3 个最常用短语搭配。',
      ].join('\n')
      break
  }

  return [
    { role: 'system', text: systemPrompt },
    { role: 'user', text: `${wordHeader}\n\n${taskInstruction}` },
  ]
}

/**
 * Extracts English example sentences from Tutor markdown so users can play
 * any example sentence with optional Nimi TTS (`speech` slot).
 */
export function extractExampleSentences(markdown: string): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  const lines = markdown.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    const match =
      line.match(/^(?:[-*]|\d+\.)\s*\*\*Example(?:\s*\d+)?:\*\*\s*(.+)$/i) ??
      line.match(/^Example(?:\s*\d+)?:\s*(.+)$/i)
    if (!match) continue
    const sentence = match[1].replace(/[*_`]/g, '').trim()
    if (sentence.length >= 6 && !seen.has(sentence.toLowerCase())) {
      seen.add(sentence.toLowerCase())
      results.push(sentence)
    }
  }
  return results.slice(0, 5)
}

async function runTutorTextStream(
  input: {
    readonly feature: string
    readonly messages: NimiLocalAppTextMessage[]
    readonly temperature?: number
    readonly maxTokens?: number
    readonly responseFormat?: NimiLocalAppTextTurnInput['responseFormat']
    readonly signal?: AbortSignal
    readonly onDelta?: (delta: string, accumulated: string) => void
  },
): Promise<NimiStreamOutcome> {
  const guard = await guardNimiRuntime({
    feature: input.feature,
    action: 'ai',
    slotId: 'tutor',
  })
  if (isNimiConnectionRequiredResult(guard) || !guard.ok) {
    return { status: 'connection-required', blocked: guard }
  }

  const scope = guard.scope
  if (scope.signal.aborted || input.signal?.aborted) {
    return { status: 'cancelled', partialText: '' }
  }

  let cancelled = false
  let streamCancel: (() => Promise<void>) | null = null
  const triggerCancel = () => {
    if (cancelled) return
    cancelled = true
    void streamCancel?.().catch(() => undefined)
  }

  const unregister = registerActiveNimiOperation(triggerCancel)
  const onCallerAbort = () => triggerCancel()
  const onScopeAbort = () => triggerCancel()
  input.signal?.addEventListener('abort', onCallerAbort, { once: true })
  scope.signal.addEventListener('abort', onScopeAbort, { once: true })

  let accumulated = ''
  let sawTerminal = false

  try {
    const turnInput: NimiLocalAppTextTurnInput = {
      selection: { slotId: 'tutor' },
      messages: input.messages,
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.responseFormat ? { responseFormat: input.responseFormat } : {}),
    }

    const stream = await scope.client.ai.text.streamTurn(turnInput)
    streamCancel = () => stream.cancel()

    if (cancelled || scope.signal.aborted || input.signal?.aborted) {
      await stream.cancel().catch(() => undefined)
      return { status: 'cancelled', partialText: accumulated }
    }

    for await (const event of stream as AsyncIterable<NimiLocalAppTextTurnEvent>) {
      if (cancelled || scope.signal.aborted || input.signal?.aborted) {
        await stream.cancel().catch(() => undefined)
        return { status: 'cancelled', partialText: accumulated }
      }

      if (event.type === 'delta') {
        accumulated += event.text
        input.onDelta?.(event.text, accumulated)
      } else if (event.type === 'completed') {
        sawTerminal = true
        return { status: 'completed', text: accumulated }
      } else if (event.type === 'failed') {
        sawTerminal = true
        const msg = event.actionHint ? `${event.reasonCode}: ${event.actionHint}` : `AI 执行失败 (${event.reasonCode})`
        return {
          status: 'failed',
          code: event.reasonCode,
          message: msg,
          partialText: accumulated,
        }
      }
    }

    if (!sawTerminal) {
      if (cancelled) {
        return { status: 'cancelled', partialText: accumulated }
      }
      if (accumulated.trim().length > 0) {
        return { status: 'completed', text: accumulated }
      }
      return {
        status: 'failed',
        message: 'Nimi Runtime 流式响应在完成前中断。',
        partialText: accumulated,
      }
    }
    return { status: 'completed', text: accumulated }
  } catch (error) {
    if (cancelled || scope.signal.aborted || input.signal?.aborted) {
      return { status: 'cancelled', partialText: accumulated }
    }
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
      partialText: accumulated,
    }
  } finally {
    unregister()
    input.signal?.removeEventListener('abort', onCallerAbort)
    scope.signal.removeEventListener('abort', onScopeAbort)
  }
}

export async function streamWordExplanation(input: StreamWordExplanationInput): Promise<NimiStreamOutcome> {
  const messages = buildWordExplanationMessages(input.target, input.mode)
  return runTutorTextStream({
    feature: 'AI 词汇私教',
    messages,
    temperature: 0.4,
    maxTokens: 900,
    signal: input.signal,
    onDelta: input.onDelta,
  })
}

export interface GenerateWordbookInput {
  readonly promptOrText: string
  readonly title?: string
  readonly wordCount?: number
  readonly language?: LanguageType
  readonly signal?: AbortSignal
  readonly onDelta?: (delta: string, accumulated: string) => void
}

export type GenerateWordbookOutcome =
  | { readonly status: 'completed'; readonly wordbook: CustomWordbook }
  | { readonly status: 'cancelled' }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string }

export function buildCustomWordbookMessages(input: {
  readonly promptOrText: string
  readonly title?: string
  readonly wordCount: number
  readonly language: LanguageType
}): NimiLocalAppTextMessage[] {
  const clampedCount = Math.max(5, Math.min(40, Math.floor(input.wordCount)))
  const langLabel =
    input.language === 'code'
      ? '编程/技术英语术语或常见 API 词条'
      : input.language === 'de'
      ? '德语词汇'
      : input.language === 'romaji'
      ? '日语词汇（name 字段使用罗马音方便键盘打字，notation 可放假名/汉字）'
      : '英语核心词汇或实用短语'

  const systemPrompt = [
    '你是 Qwerty Learner 的 AI 自定义词库生成器。',
    '你必须只输出合法 JSON 对象，不要包含额外解释文字。',
    'JSON 结构必须严格如下：',
    '{',
    '  "title": "简短词库名称（中英文皆可，不超过 24 字）",',
    '  "description": "一句话说明词库适用场景",',
    '  "words": [',
    '    {',
    '      "name": "word",',
    '      "trans": ["n. 中文释义1", "v. 中文释义2"],',
    '      "usphone": "美式音标（不含斜杠）",',
    '      "ukphone": "英式音标（不含斜杠）"',
    '    }',
    '  ]',
    '}',
    '要求：name 适合键盘打字练习（避免过长句子），词条去重且有学习价值，trans 必须为非空中文字符串数组。',
  ].join('\n')

  const userPrompt = [
    `目标语种/类型：${langLabel}`,
    `目标词条数量：约 ${clampedCount} 个`,
    input.title?.trim() ? `期望词库标题：${input.title.trim()}` : '',
    '用户输入主题或文章内容如下：',
    '---',
    input.promptOrText.trim().slice(0, 6000),
    '---',
  ]
    .filter(Boolean)
    .join('\n')

  return [
    { role: 'system', text: systemPrompt },
    { role: 'user', text: userPrompt },
  ]
}

function extractJsonObjectText(raw: string): string {
  const trimmed = raw.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return candidate.slice(firstBrace, lastBrace + 1)
  }
  const firstBracket = candidate.indexOf('[')
  const lastBracket = candidate.lastIndexOf(']')
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    return candidate.slice(firstBracket, lastBracket + 1)
  }
  return candidate
}

export function parseGeneratedWordbookJson(
  rawText: string,
  options: { readonly fallbackTitle?: string; readonly sourceTopic?: string; readonly language?: LanguageType } = {},
): CustomWordbook {
  const jsonText = extractJsonObjectText(rawText)
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (error) {
    throw new Error(`无法解析 AI 返回的词库 JSON：${error instanceof Error ? error.message : String(error)}`)
  }

  let title = options.fallbackTitle?.trim() || 'AI 自定义词库'
  let description = options.sourceTopic ? `根据「${options.sourceTopic.slice(0, 36)}」生成` : 'AI 生成自定义练习词库'
  let rawWords: unknown[] = []

  if (Array.isArray(parsed)) {
    rawWords = parsed
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as { title?: unknown; name?: unknown; description?: unknown; words?: unknown }
    if (typeof obj.title === 'string' && obj.title.trim()) title = obj.title.trim()
    else if (typeof obj.name === 'string' && obj.name.trim()) title = obj.name.trim()
    if (typeof obj.description === 'string' && obj.description.trim()) description = obj.description.trim()
    if (Array.isArray(obj.words)) rawWords = obj.words
  }

  const words: Word[] = []
  for (const item of rawWords) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawName = typeof rec.name === 'string' ? rec.name : typeof rec.word === 'string' ? rec.word : ''
    const name = rawName.trim()
    if (!name) continue

    let trans: string[] = []
    if (Array.isArray(rec.trans)) {
      trans = rec.trans.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())
    } else if (typeof rec.trans === 'string' && rec.trans.trim()) {
      trans = [rec.trans.trim()]
    } else if (typeof rec.translation === 'string' && rec.translation.trim()) {
      trans = [rec.translation.trim()]
    } else if (typeof rec.meaning === 'string' && rec.meaning.trim()) {
      trans = [rec.meaning.trim()]
    }
    if (trans.length === 0) continue

    const usphone = typeof rec.usphone === 'string' ? rec.usphone.replace(/^\/|\/$/g, '').trim() : ''
    const ukphone = typeof rec.ukphone === 'string' ? rec.ukphone.replace(/^\/|\/$/g, '').trim() : usphone
    const notation = typeof rec.notation === 'string' && rec.notation.trim() ? rec.notation.trim() : undefined

    words.push({
      name,
      trans,
      usphone,
      ukphone,
      ...(notation ? { notation } : {}),
    })
  }

  const language: LanguageType = options.language ?? 'en'
  const now = new Date().toISOString()
  const sanitized = sanitizeCustomWordbook({
    id: createCustomWordbookId(title),
    name: title,
    description,
    language,
    sourceTopic: options.sourceTopic?.trim().slice(0, 120),
    createdAt: now,
    updatedAt: now,
    words,
  })

  if (!sanitized) {
    throw new Error('AI 未返回有效的单词条目（至少需要 1 个带中文释义的词条）。')
  }
  return sanitized
}

export async function generateCustomWordbook(input: GenerateWordbookInput): Promise<GenerateWordbookOutcome> {
  const promptOrText = input.promptOrText.trim()
  if (!promptOrText) {
    return { status: 'failed', message: '请输入主题关键词或粘贴英文文章段落。' }
  }

  const wordCount = input.wordCount ?? 15
  const language: LanguageType = input.language ?? 'en'
  const messages = buildCustomWordbookMessages({
    promptOrText,
    title: input.title,
    wordCount,
    language,
  })

  const streamResult = await runTutorTextStream({
    feature: 'AI 自定义词库生成',
    messages,
    temperature: 0.3,
    maxTokens: 2000,
    responseFormat: { type: 'json-object' },
    signal: input.signal,
    onDelta: input.onDelta,
  })

  if (streamResult.status === 'connection-required') {
    return { status: 'connection-required', blocked: streamResult.blocked }
  }
  if (streamResult.status === 'cancelled') {
    return { status: 'cancelled' }
  }
  if (streamResult.status === 'failed') {
    return { status: 'failed', message: streamResult.message }
  }

  try {
    const wordbook = parseGeneratedWordbookJson(streamResult.text, {
      fallbackTitle: input.title || promptOrText.slice(0, 20),
      sourceTopic: promptOrText.slice(0, 80),
      language,
    })
    return { status: 'completed', wordbook }
  } catch (error) {
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}
