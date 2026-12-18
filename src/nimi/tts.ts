import { guardNimiRuntime, isNimiConnectionRequiredResult, isNimiSlotReady, registerActiveNimiOperation } from './runtime'
import { getNimiShell, type NimiRequireRuntimeBlockedResult } from '@nimiplatform/app-shell'
import type { NimiLocalAppScenarioJob, NimiLocalAppScenarioJobEvent } from '@nimiplatform/sdk/app'

export type NimiSpeechOutcome =
  | { readonly status: 'played'; readonly mimeType: string; readonly byteLength: number }
  | { readonly status: 'cancelled' }
  | { readonly status: 'connection-required'; readonly blocked: NimiRequireRuntimeBlockedResult }
  | { readonly status: 'failed'; readonly message: string }

export interface SynthesizeSpeechInput {
  readonly text: string
  readonly language?: string
  readonly silent?: boolean
  readonly signal?: AbortSignal
  readonly playAudio?: (bytes: Uint8Array, mimeType: string, signal?: AbortSignal) => Promise<void>
}

let activeAudioCleanup: (() => void) | null = null

export function stopActiveNimiSpeechPlayback(): void {
  activeAudioCleanup?.()
  activeAudioCleanup = null
}

async function defaultPlayAudioBytes(bytes: Uint8Array, mimeType: string, signal?: AbortSignal): Promise<void> {
  stopActiveNimiSpeechPlayback()
  if (signal?.aborted) return

  const copied = new Uint8Array(bytes.byteLength)
  copied.set(bytes)
  const blob = new Blob([copied.buffer], { type: mimeType || 'audio/mpeg' })
  const objectUrl = URL.createObjectURL(blob)
  const audio = new Audio(objectUrl)

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      audio.pause()
      audio.src = ''
      URL.revokeObjectURL(objectUrl)
      signal?.removeEventListener('abort', onAbort)
      if (activeAudioCleanup === cleanup) {
        activeAudioCleanup = null
      }
    }
    const finish = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onAbort = () => {
      finish()
    }

    activeAudioCleanup = () => {
      finish()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    audio.onended = finish
    audio.onerror = () => fail(new Error('音频播放失败，请检查系统音频输出设置。'))
    void audio.play().catch((error) => {
      fail(error instanceof Error ? error : new Error(String(error)))
    })
  })
}

function normalizeSpeechLanguage(language?: string): string {
  switch (language) {
    case 'zh':
      return 'zh-CN'
    case 'ja':
    case 'romaji':
      return 'ja-JP'
    case 'de':
      return 'de-DE'
    case 'id':
      return 'id-ID'
    default:
      return 'en-US'
  }
}

export async function synthesizeAndPlayNimiSpeech(input: SynthesizeSpeechInput): Promise<NimiSpeechOutcome> {
  const cleanedText = input.text.trim()
  if (!cleanedText) {
    return { status: 'failed', message: '朗读文本为空。' }
  }

  const guard = await guardNimiRuntime({
    feature: 'Nimi AI 语音朗读',
    action: 'ai',
    slotId: 'speech',
    ...(input.silent ? { silent: true } : {}),
  })
  if (isNimiConnectionRequiredResult(guard) || !guard.ok) {
    return { status: 'connection-required', blocked: guard }
  }

  const scope = guard.scope
  if (scope.signal.aborted || input.signal?.aborted) {
    return { status: 'cancelled' }
  }

  const controller = new AbortController()
  let activeJobId: string | null = null
  let subscriptionCancel: (() => Promise<void>) | null = null

  const cancelAll = () => {
    if (!controller.signal.aborted) {
      controller.abort()
    }
    stopActiveNimiSpeechPlayback()
    void subscriptionCancel?.().catch(() => undefined)
    if (activeJobId) {
      const jobIdToCancel = activeJobId
      activeJobId = null
      void scope.client.ai.scenarioJobs.cancel(jobIdToCancel, 'user_cancelled').catch(() => undefined)
    }
  }

  const unregister = registerActiveNimiOperation(cancelAll)
  const onCallerAbort = () => cancelAll()
  const onScopeAbort = () => cancelAll()
  input.signal?.addEventListener('abort', onCallerAbort, { once: true })
  scope.signal.addEventListener('abort', onScopeAbort, { once: true })

  try {
    const shell = getNimiShell()
    const speechSlot = shell?.getSlotState('speech')
    const voiceId = isNimiSlotReady(speechSlot) ? speechSlot?.voiceId : undefined
    const submitted = await scope.client.ai.scenarioJobs.submit(
      {
        type: 'speech-synthesize',
        text: cleanedText.slice(0, 800),
        language: normalizeSpeechLanguage(input.language),
        audioFormat: 'mp3',
        emotion: '',
        voiceRef: voiceId ? { type: 'preset', id: voiceId } : null,
        timingMode: 'none',
        voiceRenderHints: null,
      },
      {
        selection: { slotId: 'speech' },
      },
    )

    let job: NimiLocalAppScenarioJob = submitted.job
    activeJobId = job.jobId

    if (controller.signal.aborted) {
      cancelAll()
      return { status: 'cancelled' }
    }

    if (job.status !== 'completed' && job.status !== 'failed' && job.status !== 'canceled' && job.status !== 'timeout') {
      const sub = await scope.client.ai.scenarioJobs.subscribe(job.jobId)
      subscriptionCancel = () => sub.cancel()

      for await (const event of sub as AsyncIterable<NimiLocalAppScenarioJobEvent>) {
        if (controller.signal.aborted) {
          await sub.cancel().catch(() => undefined)
          return { status: 'cancelled' }
        }
        job = event.job
        if (
          event.eventType === 'completed' ||
          event.eventType === 'failed' ||
          event.eventType === 'canceled' ||
          event.eventType === 'timeout'
        ) {
          break
        }
      }
    }

    activeJobId = null

    if (controller.signal.aborted || job.status === 'canceled') {
      return { status: 'cancelled' }
    }
    if (job.status !== 'completed') {
      return {
        status: 'failed',
        message: job.reasonDetail || `语音合成未完成 (${job.reasonCode || job.status})`,
      }
    }

    const artifact = job.artifacts[0]
    if (!artifact) {
      return { status: 'failed', message: 'Nimi Runtime 未返回可播放的音频产物。' }
    }

    let bytes = artifact.bytes
    let mimeType = artifact.mimeType || 'audio/mpeg'
    if (!bytes || bytes.byteLength === 0) {
      const read = await scope.client.ai.artifacts.read(artifact.artifactId)
      bytes = read.bytes
      mimeType = read.mimeType || mimeType
    }

    if (!bytes || bytes.byteLength === 0) {
      return { status: 'failed', message: '语音合成返回了空音频数据。' }
    }

    const player = input.playAudio ?? defaultPlayAudioBytes
    await player(bytes, mimeType, controller.signal)
    if (controller.signal.aborted) {
      return { status: 'cancelled' }
    }
    return { status: 'played', mimeType, byteLength: bytes.byteLength }
  } catch (error) {
    if (controller.signal.aborted) {
      return { status: 'cancelled' }
    }
    if (isNimiConnectionRequiredResult(error)) {
      return { status: 'connection-required', blocked: error }
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    }
  } finally {
    unregister()
    input.signal?.removeEventListener('abort', onCallerAbort)
    scope.signal.removeEventListener('abort', onScopeAbort)
  }
}
