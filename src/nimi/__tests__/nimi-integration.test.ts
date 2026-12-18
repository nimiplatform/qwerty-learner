import {
  extractExampleSentences,
  generateCustomWordbook,
  parseGeneratedWordbookJson,
  streamWordExplanation,
} from '../ai-tutor'
import { setNimiDrawerOpenFlag, shouldIgnoreGlobalTypingKey } from '../keyboard-guard'
import {
  abortAllActiveNimiOperations,
  getActiveNimiOperationCount,
  isNimiConnectionRequiredResult,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  registerActiveNimiOperation,
  setRequireRuntimeOverride,
  startPassiveNimiShellObserver,
} from '../runtime'
import {
  loadSnapshotFromNimiPc,
  NIMI_SYNC_ASSET_SNAPSHOT_PATH,
  NIMI_SYNC_JSON_SNAPSHOT_PATH,
  NIMI_SYNC_META_PATH,
  saveSnapshotToNimiPc,
} from '../storage-sync'
import { synthesizeAndPlayNimiSpeech } from '../tts'
import {
  customWordbookToDictionary,
  resolveDictionaryById,
  syncCustomWordbooksRegistry,
} from '../wordbooks'
import { wordListFetcher } from '@/utils/wordListFetcher'
import type { NimiAppScope, NimiShellElement } from '@nimiplatform/app-shell'
import type { NimiLocalAppScenarioJobEvent, NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app'
import { afterEach, describe, expect, it, vi } from 'vitest'

function createFakeShell(initial: { ready?: boolean; scope?: NimiAppScope | null } = {}) {
  const listeners = new Map<string, Set<EventListener>>()
  const openCenter = vi.fn()
  const requireRuntime = vi.fn()
  const shell = {
    ready: initial.ready ?? true,
    scope: initial.scope ?? null,
    snapshot: initial.scope
      ? {
          identity: {
            status: 'signed-in',
            user: { displayName: 'Alice' },
            viewKey: initial.scope.viewKey,
            signal: initial.scope.signal,
          },
          runtime: {
            status: 'connected',
            scope: initial.scope,
            displayName: 'Alice PC',
          },
          busy: 'none',
          issue: null,
          pendingRevocation: false,
          webView: { viewKey: initial.scope.viewKey, scope: initial.scope },
        }
      : {
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected' },
          busy: 'none',
          issue: null,
          pendingRevocation: false,
          webView: null,
        },
    getSlotState: vi.fn(() => null),
    openCenter,
    requireRuntime,
    addEventListener(type: string, cb: EventListener) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(cb)
    },
    removeEventListener(type: string, cb: EventListener) {
      listeners.get(type)?.delete(cb)
    },
    dispatch(type: string, detail?: unknown) {
      const event = { type, detail } as unknown as Event
      for (const cb of listeners.get(type) ?? []) {
        cb(event)
      }
    },
  }
  return { shell: shell as unknown as NimiShellElement, raw: shell, openCenter, requireRuntime }
}

function createFakeScope(overrides: {
  streamTurn?: (input: unknown) => Promise<AsyncIterable<NimiLocalAppTextTurnEvent> & { cancel: () => Promise<void> }>
  submitJob?: (spec: unknown, options: unknown) => Promise<{ job: unknown }>
  subscribeJob?: (jobId: string) => Promise<AsyncIterable<NimiLocalAppScenarioJobEvent> & { cancel: () => Promise<void> }>
  cancelJob?: (jobId: string, reason?: string) => Promise<{ job: unknown }>
  readArtifact?: (artifactId: string) => Promise<{ bytes: Uint8Array; mimeType: string; sizeBytes: number }>
  storage?: {
    readJson: (path: string) => Promise<{ value: unknown; sizeBytes: number }>
    writeJson: (path: string, value: unknown) => Promise<{ value: unknown; sizeBytes: number }>
    removeJson: (path: string) => Promise<{ removed: boolean }>
    assets: {
      write: (input: { relativePath: string; body: Uint8Array; mediaType?: string; overwrite?: boolean }) => Promise<{
        relativePath: string
        sizeBytes: number
        sha256: string
        createdAt: string
        updatedAt: string
      }>
      read: (input: { relativePath: string }) => Promise<{
        asset: { relativePath: string; sizeBytes: number; sha256: string; createdAt: string; updatedAt: string }
        range: { offset: number; length: number; totalSize: number }
        body: AsyncIterable<Uint8Array>
      }>
    }
  }
  viewKey?: string
  controller?: AbortController
} = {}) {
  const controller = overrides.controller ?? new AbortController()
  const scope = {
    viewKey: overrides.viewKey ?? 'acct:alice',
    signal: controller.signal,
    features: {},
    client: {
      ai: {
        text: {
          streamTurn: overrides.streamTurn ?? vi.fn(),
        },
        scenarioJobs: {
          submit: overrides.submitJob ?? vi.fn(),
          subscribe: overrides.subscribeJob ?? vi.fn(),
          cancel: overrides.cancelJob ?? vi.fn(async () => ({ job: {} })),
        },
        artifacts: {
          read: overrides.readArtifact ?? vi.fn(),
        },
      },
      storage: overrides.storage ?? {
        readJson: vi.fn(),
        writeJson: vi.fn(),
        removeJson: vi.fn(),
        assets: {
          write: vi.fn(),
          read: vi.fn(),
        },
      },
    },
  } as unknown as NimiAppScope
  return { scope, controller }
}

afterEach(() => {
  setRequireRuntimeOverride(null)
  setNimiDrawerOpenFlag(false)
  abortAllActiveNimiOperations()
  syncCustomWordbooksRegistry([])
})

describe('Guest-preview passive startup & revocation cleanup', () => {
  it('stays completely silent on cold open and never triggers requireRuntime or openCenter', async () => {
    const { shell, openCenter, requireRuntime } = createFakeShell({ ready: true, scope: null })
    const observedStates: Array<{ connected: boolean; viewKey: string | null }> = []
    const clearedReasons: string[] = []

    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: (state) => observedStates.push({ connected: state.connected, viewKey: state.viewKey }),
      onScopeCleared: (reason) => clearedReasons.push(reason),
    })

    await Promise.resolve()
    await Promise.resolve()

    expect(observedStates.length).toBeGreaterThan(0)
    expect(observedStates[observedStates.length - 1]).toEqual({ connected: false, viewKey: null })
    expect(openCenter).not.toHaveBeenCalled()
    expect(requireRuntime).not.toHaveBeenCalled()
    expect(clearedReasons).toEqual([])
    stop()
  })

  it('aborts active AI operations and clears account caches on nimi:revoked and scope:null', async () => {
    const { scope } = createFakeScope({ viewKey: 'acct:alice' })
    const { shell, raw } = createFakeShell({ ready: true, scope })
    const clearedReasons: string[] = []
    const cancelSpy = vi.fn()
    registerActiveNimiOperation(cancelSpy)

    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: () => undefined,
      onScopeCleared: (reason) => clearedReasons.push(reason),
    })

    await Promise.resolve()
    await Promise.resolve()

    expect(getActiveNimiOperationCount()).toBe(1)
    raw.dispatch('nimi:revoked', { reasonCode: 'AUTH_REVOKED' })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(getActiveNimiOperationCount()).toBe(0)
    expect(clearedReasons).toEqual(['revoked'])

    const secondCancel = vi.fn()
    registerActiveNimiOperation(secondCancel)
    raw.scope = null
    raw.dispatch('nimi:scope-change', { scope: null, viewKey: null })
    expect(secondCancel).toHaveBeenCalledTimes(1)
    expect(clearedReasons).toEqual(['revoked', 'scope-null'])

    stop()
  })

  it('prevents global typing key handler from hijacking Nimi drawer and input fields', () => {
    const normalKey = { target: { tagName: 'BODY' }, composedPath: () => [] } as unknown as KeyboardEvent
    expect(shouldIgnoreGlobalTypingKey(normalKey)).toBe(false)

    setNimiDrawerOpenFlag(true)
    expect(shouldIgnoreGlobalTypingKey(normalKey)).toBe(true)
    setNimiDrawerOpenFlag(false)

    const textareaKey = { target: { tagName: 'TEXTAREA' }, composedPath: () => [] } as unknown as KeyboardEvent
    expect(shouldIgnoreGlobalTypingKey(textareaKey)).toBe(true)

    const shellKey = {
      target: { tagName: 'DIV' },
      composedPath: () => [{ tagName: 'NIMI-SHELL' }],
    } as unknown as KeyboardEvent
    expect(shouldIgnoreGlobalTypingKey(shellKey)).toBe(true)
  })
})

describe('AI Vocabulary Tutor streaming & cancellation', () => {
  it('returns connection-required cleanly without throwing when disconnected', async () => {
    setRequireRuntimeOverride(async (options) => {
      expect(options?.slotId).toBe('tutor')
      expect(options?.action).toBe('ai')
      return {
        ok: false,
        reason: 'signed-out',
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: true,
        slotId: 'tutor',
      }
    })

    const result = await streamWordExplanation({
      target: { name: 'resilient', trans: ['有弹性的；适应力强的'] },
      mode: 'comprehensive',
    })

    expect(result.status).toBe('connection-required')
    if (result.status === 'connection-required') {
      expect(isNimiConnectionRequiredResult(result.blocked)).toBe(true)
      expect(result.blocked.prompted).toBe(true)
    }
  })

  it('streams deltas and extracts playable English example sentences', async () => {
    const chunks = [
      '### 1. 语境例句\n',
      '- **Example:** Resilient teams adapt quickly when requirements change.\n',
      '有韧性的团队在需求变化时能迅速适应。\n',
      '- **Example:** Local ecosystems proved remarkably resilient after the storm.\n',
      '风暴过后，当地生态系统展现出惊人的恢复力。\n',
    ]
    const cancelSpy = vi.fn(async () => undefined)
    const { scope } = createFakeScope({
      streamTurn: async (input) => {
        expect((input as { selection: { slotId: string } }).selection.slotId).toBe('tutor')
        return {
          cancel: cancelSpy,
          async *[Symbol.asyncIterator]() {
            for (const [idx, text] of chunks.entries()) {
              yield { type: 'delta', sequence: String(idx), traceId: 't1', itemIndex: 0, text }
            }
            yield { type: 'completed', sequence: '99', traceId: 't1', finishReason: 'stop' }
          },
        }
      },
    })

    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const deltas: string[] = []
    const result = await streamWordExplanation({
      target: { name: 'resilient', trans: ['有韧性的'] },
      mode: 'comprehensive',
      onDelta: (delta) => deltas.push(delta),
    })

    expect(result.status).toBe('completed')
    expect(deltas).toHaveLength(chunks.length)
    if (result.status === 'completed') {
      const examples = extractExampleSentences(result.text)
      expect(examples).toEqual([
        'Resilient teams adapt quickly when requirements change.',
        'Local ecosystems proved remarkably resilient after the storm.',
      ])
    }
  })

  it('cancels an active stream cleanly on caller AbortController abort', async () => {
    const abortController = new AbortController()
    const cancelSpy = vi.fn(async () => undefined)
    const { scope } = createFakeScope({
      streamTurn: async () => ({
        cancel: cancelSpy,
        async *[Symbol.asyncIterator]() {
          yield { type: 'delta', sequence: '1', traceId: 't2', itemIndex: 0, text: 'Partial ' }
          abortController.abort()
          yield { type: 'delta', sequence: '2', traceId: 't2', itemIndex: 0, text: 'ignored' }
        },
      }),
    })

    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const result = await streamWordExplanation({
      target: { name: 'ephemeral', trans: ['短暂的'] },
      mode: 'etymology',
      signal: abortController.signal,
    })

    expect(result.status).toBe('cancelled')
    expect(cancelSpy).toHaveBeenCalled()
    if (result.status === 'cancelled') {
      expect(result.partialText).toBe('Partial ')
    }
  })
})

describe('AI Custom Wordbook generation & typing dictionary wiring', () => {
  it('parses fenced JSON, deduplicates words, and integrates with wordListFetcher', async () => {
    const raw = [
      '```json',
      JSON.stringify({
        title: 'Distributed Systems Core',
        description: 'Key consensus and reliability terms',
        words: [
          { name: 'idempotent', trans: ['adj. 幂等的'], usphone: '/ˌaɪdɛmˈpoʊtənt/', ukphone: '/ˌaɪdɛmˈpəʊtənt/' },
          { name: 'IDEMPOTENT', trans: ['重复词条应去重'], usphone: '', ukphone: '' },
          { name: 'quorum', trans: ['n. 法定人数；仲裁集合'], usphone: 'ˈkwɔːrəm', ukphone: 'ˈkwɔːrəm' },
          { name: '', trans: ['无效空词'], usphone: '', ukphone: '' },
        ],
      }),
      '```',
    ].join('\n')

    const wb = parseGeneratedWordbookJson(raw, { sourceTopic: 'Distributed Systems', language: 'en' })
    expect(wb.name).toBe('Distributed Systems Core')
    expect(wb.words).toHaveLength(2)
    expect(wb.words[0].usphone).toBe('ˌaɪdɛmˈpoʊtənt')

    syncCustomWordbooksRegistry([wb])
    const dict = customWordbookToDictionary(wb)
    expect(dict.chapterCount).toBe(1)
    expect(resolveDictionaryById(wb.id)?.name).toBe('Distributed Systems Core')

    const fetched = await wordListFetcher(dict.url)
    expect(fetched.map((w) => w.name)).toEqual(['idempotent', 'quorum'])
  })

  it('generates a structured custom wordbook through tutor slot', async () => {
    const payload = JSON.stringify({
      title: 'Frontend Interview',
      description: 'Core browser & React vocabulary',
      words: [
        { name: 'hydration', trans: ['n. 水合（服务端渲染激活）'], usphone: 'haɪˈdreɪʃən', ukphone: 'haɪˈdreɪʃən' },
        { name: 'memoization', trans: ['n. 记忆化缓存'], usphone: 'ˌmɛmoʊaɪˈzeɪʃən', ukphone: 'ˌmɛməʊaɪˈzeɪʃən' },
      ],
    })
    const { scope } = createFakeScope({
      streamTurn: async () => ({
        cancel: async () => undefined,
        async *[Symbol.asyncIterator]() {
          yield { type: 'delta', sequence: '1', traceId: 'wb1', itemIndex: 0, text: payload }
          yield { type: 'completed', sequence: '2', traceId: 'wb1', finishReason: 'stop' }
        },
      }),
    })
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const outcome = await generateCustomWordbook({
      promptOrText: 'React hydration and memoization patterns',
      wordCount: 10,
      language: 'code',
    })

    expect(outcome.status).toBe('completed')
    if (outcome.status === 'completed') {
      expect(outcome.wordbook.name).toBe('Frontend Interview')
      expect(outcome.wordbook.words).toHaveLength(2)
      expect(outcome.wordbook.language).toBe('code')
    }
  })
})

describe('Optional Nimi TTS synthesis (speech slot)', () => {
  it('submits speech-synthesize scenario job, reads artifact fallback, and plays audio', async () => {
    const audioBytes = new Uint8Array([0x49, 0x44, 0x33, 0x03])
    const playSpy = vi.fn(async () => undefined)
    const { scope } = createFakeScope({
      submitJob: async (spec, opts) => {
        expect((spec as { type: string }).type).toBe('speech-synthesize')
        expect((opts as { selection: { slotId: string } }).selection.slotId).toBe('speech')
        return {
          job: {
            jobId: 'job-tts-1',
            scenarioType: 'speech-synthesize',
            status: 'running',
            artifacts: [],
          },
        }
      },
      subscribeJob: async (jobId) => {
        expect(jobId).toBe('job-tts-1')
        return {
          cancel: async () => undefined,
          async *[Symbol.asyncIterator]() {
            yield {
              eventType: 'completed',
              sequence: '1',
              traceId: 'tts1',
              timestamp: null,
              job: {
                jobId: 'job-tts-1',
                scenarioType: 'speech-synthesize',
                status: 'completed',
                progressPercent: 100,
                progressCurrentStep: 1,
                progressTotalSteps: 1,
                reasonCode: '',
                reasonDetail: '',
                traceId: 'tts1',
                createdAt: null,
                updatedAt: null,
                artifacts: [
                  {
                    artifactId: 'art-1',
                    mimeType: 'audio/mpeg',
                    bytes: new Uint8Array(0),
                    sizeBytes: audioBytes.byteLength,
                    sha256: 'sha256:test',
                    durationMs: 900,
                    width: 0,
                    height: 0,
                    sampleRateHz: 24000,
                    channels: 1,
                  },
                ],
              },
            } as NimiLocalAppScenarioJobEvent
          },
        }
      },
      readArtifact: async (artifactId) => {
        expect(artifactId).toBe('art-1')
        return { bytes: audioBytes, mimeType: 'audio/mpeg', sizeBytes: audioBytes.byteLength }
      },
    })

    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const result = await synthesizeAndPlayNimiSpeech({
      text: 'Resilient teams adapt quickly.',
      language: 'en',
      playAudio: playSpy,
    })

    expect(result).toEqual({ status: 'played', mimeType: 'audio/mpeg', byteLength: 4 })
    expect(playSpy).toHaveBeenCalledTimes(1)
  })
})

describe('Nimi PC Storage Sync (JSON + large asset fallback)', () => {
  function createInMemoryStorage() {
    const jsonDocs = new Map<string, unknown>()
    const assetDocs = new Map<string, Uint8Array>()
    return {
      jsonDocs,
      assetDocs,
      storage: {
        readJson: async (relativePath: string) => {
          if (!jsonDocs.has(relativePath)) {
            throw Object.assign(new Error('Not found'), { status: 404, code: 'NOT_FOUND' })
          }
          const value = jsonDocs.get(relativePath)
          return { value, sizeBytes: Buffer.byteLength(JSON.stringify(value), 'utf8') }
        },
        writeJson: async (relativePath: string, value: unknown) => {
          jsonDocs.set(relativePath, value)
          return { value, sizeBytes: Buffer.byteLength(JSON.stringify(value), 'utf8') }
        },
        removeJson: async (relativePath: string) => ({ removed: jsonDocs.delete(relativePath) }),
        assets: {
          write: async (input: { relativePath: string; body: Uint8Array }) => {
            assetDocs.set(input.relativePath, new Uint8Array(input.body))
            return {
              relativePath: input.relativePath,
              sizeBytes: input.body.byteLength,
              sha256: 'sha256:mock',
              createdAt: '2026-12-18T00:00:00Z',
              updatedAt: '2026-12-18T00:00:00Z',
            }
          },
          read: async (input: { relativePath: string }) => {
            const bytes = assetDocs.get(input.relativePath)
            if (!bytes) {
              throw Object.assign(new Error('Not found'), { status: 404, code: 'NOT_FOUND' })
            }
            return {
              asset: {
                relativePath: input.relativePath,
                sizeBytes: bytes.byteLength,
                sha256: 'sha256:mock',
                createdAt: '2026-12-18T00:00:00Z',
                updatedAt: '2026-12-18T00:00:00Z',
              },
              range: { offset: 0, length: bytes.byteLength, totalSize: bytes.byteLength },
              body: {
                async *[Symbol.asyncIterator]() {
                  yield bytes
                },
              },
            }
          },
        },
      },
    }
  }

  it('round-trips compact snapshots via storage.writeJson / readJson', async () => {
    const mem = createInMemoryStorage()
    const { scope } = createFakeScope({ storage: mem.storage })
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const wb = parseGeneratedWordbookJson(
      JSON.stringify({
        title: 'My Cloud Set',
        words: [{ name: 'ubiquitous', trans: ['adj. 无处不在的'], usphone: 'juːˈbɪkwɪtəs' }],
      }),
    )

    const saved = await saveSnapshotToNimiPc({
      customWordbooks: [wb],
      errorRecords: [
        {
          word: 'ubiquitous',
          dict: wb.id,
          chapter: 0,
          timeStamp: 1734480000,
          timing: [120, 95],
          wrongCount: 2,
          mistakes: { 3: ['e'] },
        },
      ],
    })

    expect(saved.status).toBe('saved')
    expect(mem.jsonDocs.has(NIMI_SYNC_JSON_SNAPSHOT_PATH)).toBe(true)
    expect(mem.jsonDocs.has(NIMI_SYNC_META_PATH)).toBe(true)

    const loaded = await loadSnapshotFromNimiPc()
    expect(loaded.status).toBe('loaded')
    if (loaded.status === 'loaded') {
      expect(loaded.snapshot.customWordbooks).toHaveLength(1)
      expect(loaded.snapshot.customWordbooks[0].name).toBe('My Cloud Set')
      expect(loaded.snapshot.errorRecords).toHaveLength(1)
      expect(loaded.snapshot.errorRecords[0].wrongCount).toBe(2)
    }
  })

  it('automatically uses storage.assets for snapshots exceeding 200 KiB', async () => {
    const mem = createInMemoryStorage()
    const { scope } = createFakeScope({ storage: mem.storage })
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const manyWords = Array.from({ length: 1800 }, (_, i) => ({
      name: `vocabword${i}`,
      trans: [`第 ${i} 个高频词汇的完整中文释义说明与常见搭配示例`],
      usphone: `ˈvəʊkæb${i}`,
      ukphone: `ˈvəʊkæb${i}`,
    }))
    const largeWb = parseGeneratedWordbookJson(JSON.stringify({ title: 'Large Deck', words: manyWords }))

    const saved = await saveSnapshotToNimiPc({
      customWordbooks: [largeWb],
      errorRecords: [],
    })

    expect(saved.status).toBe('saved')
    if (saved.status === 'saved') {
      expect(saved.meta.storageKind).toBe('asset')
      expect(saved.meta.snapshotPath).toBe(NIMI_SYNC_ASSET_SNAPSHOT_PATH)
    }
    expect(mem.assetDocs.has(NIMI_SYNC_ASSET_SNAPSHOT_PATH)).toBe(true)

    const loaded = await loadSnapshotFromNimiPc()
    expect(loaded.status).toBe('loaded')
    if (loaded.status === 'loaded') {
      expect(loaded.snapshot.customWordbooks[0].words).toHaveLength(1800)
    }
  })

  it('returns empty cleanly when Nimi PC has no prior snapshot', async () => {
    const mem = createInMemoryStorage()
    const { scope } = createFakeScope({ storage: mem.storage })
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const loaded = await loadSnapshotFromNimiPc()
    expect(loaded).toEqual({ status: 'empty' })
  })
})
