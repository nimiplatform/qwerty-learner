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
  isDesktopCarrier,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  readPassiveShellState,
  registerActiveNimiOperation,
  resolveStableShellViewKey,
  setRequireRuntimeOverride,
  shouldClearPrivateNimiAccountCaches,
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
  accountCustomWordbooksAtom,
  activeCustomWordbooksAtom,
  customWordbookToDictionary,
  guestCustomWordbooksAtom,
  nimiLastSyncMetaAtom,
  nimiTutorCacheAtom,
  resolveDictionaryById,
  syncCustomWordbooksRegistry,
} from '../wordbooks'
import { wordListFetcher } from '@/utils/wordListFetcher'
import type { NimiAppScope, NimiAppSessionSnapshot, NimiShellElement, NimiShellSlotState } from '@nimiplatform/app-shell'
import type { NimiLocalAppScenarioJobEvent, NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app'
import { createStore } from 'jotai'
import { afterEach, describe, expect, it, vi } from 'vitest'

function createFakeShell(
  initial: {
    ready?: boolean
    scope?: NimiAppScope | null
    slots?: Record<string, NimiShellSlotState | null>
    webViewKey?: string | null
    accountId?: string
    carrier?: 'managed-web' | 'hosted-web' | 'native' | 'mobile'
    snapshot?: NimiAppSessionSnapshot
  } = {},
) {
  const listeners = new Map<string, Set<EventListener>>()
  const openCenter = vi.fn()
  const requireRuntime = vi.fn()
  const slots: Record<string, NimiShellSlotState | null> = { ...(initial.slots ?? {}) }
  const effectiveWebViewKey = initial.webViewKey !== undefined ? initial.webViewKey : initial.scope?.viewKey ?? null
  const snapshot: NimiAppSessionSnapshot =
    initial.snapshot ??
    (initial.scope
      ? {
          webView: null,
          pendingRevocation: false,
          identity: {
            status: 'signed-in',
            user: { displayName: 'Alice', ...(initial.accountId ? { accountId: initial.accountId } : {}) },
            viewKey: effectiveWebViewKey ?? initial.scope.viewKey,
            signal: initial.scope.signal,
          },
          runtime: {
            status: 'connected',
            scope: initial.scope,
            displayName: 'Alice PC',
          },
          busy: 'none',
          issue: null,
          revoked: false,
          view: effectiveWebViewKey ? { viewKey: effectiveWebViewKey, scope: initial.scope } : null,
        }
      : {
          webView: null,
          pendingRevocation: false,
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected' },
          busy: 'none',
          issue: null,
          revoked: false,
          view: null,
        })
  const shell = {
    ready: initial.ready ?? true,
    bootstrap: initial.carrier ? { carrier: initial.carrier } : {},
    scope: initial.scope ?? null,
    snapshot,
    getSlotState: vi.fn((slotId: string) => slots[slotId] ?? null),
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
  return { shell: shell as unknown as NimiShellElement, raw: shell, openCenter, requireRuntime, slots }
}

function createFakeScope(
  overrides: {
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
  } = {},
) {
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

describe('Guest-preview passive startup, transient disconnect safety & revocation cleanup', () => {
  it('stays completely silent on cold open and never triggers requireRuntime or openCenter', async () => {
    const { shell, openCenter, requireRuntime } = createFakeShell({ ready: true, scope: null })
    const observedStates: Array<{ connected: boolean; viewKey: string | null; tutorSlotReady: boolean; speechSlotReady: boolean }> = []
    const clearedReasons: string[] = []

    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: (state) =>
        observedStates.push({
          connected: state.connected,
          viewKey: state.viewKey,
          tutorSlotReady: state.tutorSlotReady,
          speechSlotReady: state.speechSlotReady,
        }),
      onScopeCleared: (reason) => clearedReasons.push(reason),
    })

    await Promise.resolve()
    await Promise.resolve()

    expect(observedStates.length).toBeGreaterThan(0)
    expect(observedStates[observedStates.length - 1]).toEqual({
      connected: false,
      viewKey: null,
      tutorSlotReady: false,
      speechSlotReady: false,
    })
    expect(openCenter).not.toHaveBeenCalled()
    expect(requireRuntime).not.toHaveBeenCalled()
    expect(clearedReasons).toEqual([])
    stop()
  })

  it('preserves user state and caches on transient nimi:scope-change disconnect, aborting only active AI ops', async () => {
    const { scope } = createFakeScope({ viewKey: 'acct:alice' })
    const { shell, raw } = createFakeShell({ ready: true, scope })
    const store = createStore()
    const cloudWordbook = parseGeneratedWordbookJson(
      JSON.stringify({
        title: 'Alice Cloud Deck',
        words: [{ name: 'ephemeral', trans: ['adj. 短暂的'], usphone: 'ɪˈfɛmərəl' }],
      }),
    )
    const localWordbook = parseGeneratedWordbookJson(
      JSON.stringify({
        title: 'Local Practice Deck',
        words: [{ name: 'resilient', trans: ['adj. 有韧性的'], usphone: 'rɪˈzɪljənt' }],
      }),
    )

    store.set(guestCustomWordbooksAtom, [localWordbook])
    store.set(accountCustomWordbooksAtom, [cloudWordbook])
    store.set(nimiTutorCacheAtom, { 'ephemeral::comprehensive': 'cached explanation' })
    store.set(nimiLastSyncMetaAtom, {
      updatedAt: '2026-12-18T10:00:00Z',
      customWordbookCount: 1,
      errorRecordCount: 2,
      sizeBytes: 512,
      status: 'synced',
    })

    const clearedReasons: string[] = []
    const transientDisconnects = vi.fn()
    const connectedViews: string[] = []
    const cancelSpy = vi.fn()
    registerActiveNimiOperation(cancelSpy)

    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: () => undefined,
      onAccountConnected: (viewKey) => connectedViews.push(viewKey),
      onTransientDisconnect: transientDisconnects,
      onScopeCleared: (reason) => {
        clearedReasons.push(reason)
        store.set(accountCustomWordbooksAtom, [])
        store.set(nimiLastSyncMetaAtom, null)
        store.set(nimiTutorCacheAtom, {})
      },
    })

    await Promise.resolve()
    await Promise.resolve()

    // Simulate transient disconnect (retained: true, reason: 'transient-disconnect')
    raw.scope = null
    raw.snapshot = {
      ...raw.snapshot,
      runtime: { status: 'recovering', displayName: 'Alice PC' },
    }
    raw.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: 'acct:alice',
      retained: true,
      reason: 'transient-disconnect',
    })

    // In-flight AI operations MUST be aborted, but user workspace & caches MUST remain intact
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(getActiveNimiOperationCount()).toBe(0)
    expect(transientDisconnects).toHaveBeenCalledTimes(1)
    expect(clearedReasons).toEqual([])
    expect(store.get(accountCustomWordbooksAtom)).toHaveLength(1)
    expect(store.get(activeCustomWordbooksAtom).map((wb) => wb.name).sort()).toEqual([
      'Alice Cloud Deck',
      'Local Practice Deck',
    ])
    expect(store.get(nimiLastSyncMetaAtom)?.status).toBe('synced')
    expect(store.get(nimiTutorCacheAtom)['ephemeral::comprehensive']).toBe('cached explanation')

    // Reconnecting with the same viewKey must not trigger account-switched clear
    const { scope: reconnectedScope } = createFakeScope({ viewKey: 'acct:alice' })
    raw.scope = reconnectedScope
    raw.dispatch('nimi:scope-change', {
      scope: reconnectedScope,
      viewKey: 'acct:alice',
      retained: true,
      reason: 'connected',
    })
    expect(clearedReasons).toEqual([])
    expect(store.get(accountCustomWordbooksAtom)).toHaveLength(1)

    // Explicit sign-out MUST clear private in-memory Nimi PC caches while preserving local wordbooks
    raw.scope = null
    raw.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'signed-out',
    })
    expect(clearedReasons).toEqual(['signed-out'])
    expect(store.get(accountCustomWordbooksAtom)).toEqual([])
    expect(store.get(nimiLastSyncMetaAtom)).toBeNull()
    expect(store.get(nimiTutorCacheAtom)).toEqual({})
    expect(store.get(guestCustomWordbooksAtom)).toHaveLength(1)
    expect(store.get(activeCustomWordbooksAtom).map((wb) => wb.name)).toEqual(['Local Practice Deck'])

    stop()
  })

  it('aborts active AI operations and clears private caches on nimi:revoked and explicit revocation scope-change', async () => {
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
    raw.dispatch('nimi:scope-change', { scope: null, viewKey: null, retained: false, reason: 'revoked' })
    expect(secondCancel).toHaveBeenCalledTimes(1)
    expect(clearedReasons).toEqual(['revoked', 'revoked'])

    stop()
  })

  it('classifies retained vs non-retained scope-change details accurately', () => {
    expect(shouldClearPrivateNimiAccountCaches({ retained: true, reason: 'transient-disconnect' })).toBeNull()
    expect(shouldClearPrivateNimiAccountCaches({ retained: false, reason: 'manual-disconnect' })).toBeNull()
    expect(shouldClearPrivateNimiAccountCaches({})).toBeNull()
    expect(shouldClearPrivateNimiAccountCaches(null)).toBeNull()
    expect(shouldClearPrivateNimiAccountCaches({ retained: false, reason: 'signed-out' })).toBe('signed-out')
    expect(shouldClearPrivateNimiAccountCaches({ retained: false, reason: 'revoked' })).toBe('revoked')
    expect(shouldClearPrivateNimiAccountCaches({ retained: false, reason: 'session-changed' })).toBe('session-changed')
    expect(shouldClearPrivateNimiAccountCaches({ reason: 'session-changed' })).toBe('session-changed')
  })

  it('prefers stable view.viewKey over per-connection scope.viewKey across reconnects and cleans up on cross-account switch', async () => {
    const { scope: conn1 } = createFakeScope({ viewKey: 'connection-1' })
    const { shell, raw } = createFakeShell({
      ready: true,
      scope: conn1,
      webViewKey: 'web-1-1',
      accountId: 'acct-alice',
    })

    expect(resolveStableShellViewKey(shell)).toBe('web-1-1')
    expect(readPassiveShellState(shell).viewKey).toBe('web-1-1')

    const clearedReasons: string[] = []
    const connectedKeys: string[] = []
    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: () => undefined,
      onAccountConnected: (viewKey) => connectedKeys.push(viewKey),
      onScopeCleared: (reason) => clearedReasons.push(reason),
    })

    await Promise.resolve()
    await Promise.resolve()

    expect(connectedKeys).toEqual(['web-1-1'])

    // Transient disconnect preserves view.viewKey
    raw.scope = null
    raw.snapshot = {
      ...raw.snapshot,
      runtime: { status: 'recovering', displayName: 'Alice PC' },
      view: { viewKey: 'web-1-1', scope: null },
    }
    raw.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: 'web-1-1',
      retained: true,
      reason: 'transient-disconnect',
    })
    expect(clearedReasons).toEqual([])

    // Reconnect on same account gives a new per-connection scope.viewKey ('connection-2')
    // while view.viewKey remains 'web-1-1' -> must NOT trigger account-switched cleanup.
    const { scope: conn2 } = createFakeScope({ viewKey: 'connection-2' })
    raw.scope = conn2
    raw.snapshot = {
      ...raw.snapshot,
      runtime: { status: 'connected', scope: conn2, displayName: 'Alice PC' },
      view: { viewKey: 'web-1-1', scope: conn2 },
    }
    raw.dispatch('nimi:scope-change', {
      scope: conn2,
      retained: true,
      reason: 'connected',
    })
    expect(clearedReasons).toEqual([])
    expect(readPassiveShellState(shell).viewKey).toBe('web-1-1')

    // Cross-account switch to Bob ('web-2-1') MUST abort in-flight ops and clear Alice's private caches.
    const cancelSpy = vi.fn()
    registerActiveNimiOperation(cancelSpy)
    const { scope: bobScope } = createFakeScope({ viewKey: 'connection-3' })
    raw.scope = bobScope
    raw.snapshot = {
      ...raw.snapshot,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Bob', accountId: 'acct-bob' },
        viewKey: 'identity-2',
        signal: bobScope.signal,
      },
      runtime: { status: 'connected', scope: bobScope, displayName: 'Bob PC' },
      view: { viewKey: 'web-2-1', scope: bobScope },
    }
    raw.dispatch('nimi:scope-change', {
      scope: bobScope,
      viewKey: 'web-2-1',
      retained: false,
      reason: 'connected',
    })

    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(clearedReasons).toEqual(['account-switched'])
    expect(connectedKeys[connectedKeys.length - 1]).toBe('web-2-1')
    stop()
  })

  it('clears revocation state and prior private caches on explicit signed-out state-change', async () => {
    const { scope } = createFakeScope({ viewKey: 'connection-1' })
    const { shell, raw } = createFakeShell({ ready: true, scope, webViewKey: 'web-1-1' })
    const observedRevoked: boolean[] = []
    const clearedReasons: string[] = []

    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: (state) => observedRevoked.push(state.revoked),
      onScopeCleared: (reason) => clearedReasons.push(reason),
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(observedRevoked[observedRevoked.length - 1]).toBe(false)

    // Revocation marks session revoked and clears private caches.
    raw.scope = null
    raw.snapshot = {
      ...raw.snapshot,
      runtime: { status: 'disconnected' },
      revoked: true,
      view: null,
    }
    raw.dispatch('nimi:revoked', { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' })
    expect(observedRevoked[observedRevoked.length - 1]).toBe(true)
    expect(clearedReasons).toEqual(['revoked'])

    // Explicit sign-out clears revocation lock without leaving stale revoked state.
    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })
    expect(observedRevoked[observedRevoked.length - 1]).toBe(false)
    expect(readPassiveShellState(shell).revoked).toBe(false)

    // Manual disconnect followed by explicit sign-out (no second nimi:scope-change) still clears caches.
    const { scope: s2 } = createFakeScope({ viewKey: 'connection-2' })
    raw.scope = s2
    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-in', user: { displayName: 'Alice' }, viewKey: 'identity-2', signal: s2.signal },
      runtime: { status: 'connected', scope: s2, displayName: 'Alice PC' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-2-1', scope: s2 },
    }
    raw.dispatch('nimi:scope-change', { scope: s2, viewKey: 'web-2-1', retained: false, reason: 'connected' })

    raw.scope = null
    raw.snapshot = { ...raw.snapshot, runtime: { status: 'disconnected', reason: 'manual-disconnect' }, view: null }
    raw.dispatch('nimi:scope-change', { scope: null, viewKey: null, retained: false, reason: 'manual-disconnect' })
    expect(clearedReasons).toEqual(['revoked'])

    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })
    expect(clearedReasons).toEqual(['revoked', 'signed-out'])
    stop()
  })

  it('never leaks identity-1 viewKey on signed-in-before-connect attach and enforces strict viewKey precedence on connect', async () => {
    const identityController = new AbortController()
    const signedInBeforeConnect: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice', accountId: 'acct-alice' },
        viewKey: 'identity-1',
        signal: identityController.signal,
      },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }

    // Hosted Web: attach while signed-in before connect, then connect to web-1-1
    const { shell: webShell, raw: webRaw } = createFakeShell({
      ready: true,
      carrier: 'hosted-web',
      scope: null,
      snapshot: signedInBeforeConnect,
    })

    expect(resolveStableShellViewKey(webShell)).toBeNull()
    expect(readPassiveShellState(webShell)).toMatchObject({
      connected: false,
      revoked: false,
      viewKey: null,
      displayName: 'Alice',
    })

    const webClearedReasons: string[] = []
    const webConnectedKeys: string[] = []
    const stopWeb = startPassiveNimiShellObserver({
      resolveShell: async () => webShell,
      onStateChange: () => undefined,
      onAccountConnected: (viewKey) => webConnectedKeys.push(viewKey),
      onScopeCleared: (reason) => webClearedReasons.push(reason),
    })

    await Promise.resolve()
    await Promise.resolve()

    const { scope: webConn1 } = createFakeScope({ viewKey: 'connection-1' })
    webRaw.scope = webConn1
    webRaw.snapshot = {
      ...signedInBeforeConnect,
      runtime: { status: 'connected', scope: webConn1, displayName: 'Alice PC' },
      view: { viewKey: 'web-1-1', scope: webConn1 },
    }
    // Even when detail.viewKey is null on a live scope, strict precedence falls through to matchingWebViewViewKey
    expect(resolveStableShellViewKey(webShell, null, webRaw.snapshot, webConn1)).toBe('web-1-1')
    // A stale view whose scope does not match the live scope must NOT shadow scope.viewKey
    const { scope: otherScope } = createFakeScope({ viewKey: 'connection-9' })
    expect(resolveStableShellViewKey(webShell, null, webRaw.snapshot, otherScope)).toBe('connection-9')

    webRaw.dispatch('nimi:scope-change', {
      scope: webConn1,
      viewKey: null,
      retained: false,
      reason: 'connected',
    })
    webRaw.dispatch('nimi:state-change', { snapshot: webRaw.snapshot })

    expect(webClearedReasons).toEqual([])
    expect(webConnectedKeys).toEqual(['web-1-1'])
    expect(readPassiveShellState(webShell).viewKey).toBe('web-1-1')
    stopWeb()

    // Desktop: attach while signed-in before connect (no accountId), then connect to connection-1 with view === null
    const desktopSignedInBeforeConnect: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice' },
        viewKey: 'identity-1',
        signal: identityController.signal,
      },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    const { shell: desktopShell, raw: desktopRaw } = createFakeShell({
      ready: true,
      carrier: 'managed-web',
      scope: null,
      snapshot: desktopSignedInBeforeConnect,
    })

    expect(resolveStableShellViewKey(desktopShell)).toBeNull()
    expect(readPassiveShellState(desktopShell).viewKey).toBeNull()

    const desktopClearedReasons: string[] = []
    const desktopConnectedKeys: string[] = []
    const stopDesktop = startPassiveNimiShellObserver({
      resolveShell: async () => desktopShell,
      onStateChange: () => undefined,
      onAccountConnected: (viewKey) => desktopConnectedKeys.push(viewKey),
      onScopeCleared: (reason) => desktopClearedReasons.push(reason),
    })

    await Promise.resolve()
    await Promise.resolve()

    const { scope: desktopConn1 } = createFakeScope({ viewKey: 'connection-1' })
    desktopRaw.scope = desktopConn1
    desktopRaw.snapshot = {
      ...desktopSignedInBeforeConnect,
      runtime: { status: 'connected', scope: desktopConn1, displayName: 'Alice PC' },
      view: { viewKey: desktopConn1.viewKey, scope: desktopConn1 },
    }
    desktopRaw.dispatch('nimi:scope-change', {
      scope: desktopConn1,
      viewKey: null,
      retained: false,
      reason: 'connected',
    })
    desktopRaw.dispatch('nimi:state-change', { snapshot: desktopRaw.snapshot })

    expect(desktopClearedReasons).toEqual([])
    expect(desktopConnectedKeys).toEqual(['connection-1'])
    expect(readPassiveShellState(desktopShell).viewKey).toBe('connection-1')
    stopDesktop()
  })

  it('handles Desktop (scope-backed view) connect, same-tick state-change, manual-disconnect, and same-account reconnect without false account-switched', async () => {
    for (const includeAccountId of [true, false]) {
      const { shell, raw } = createFakeShell({
        ready: true,
        carrier: 'managed-web',
        scope: null,
      })
      const clearedReasons: string[] = []
      const connectedKeys: string[] = []
      const observedViews: Array<{ connected: boolean; viewKey: string | null }> = []

      const stop = startPassiveNimiShellObserver({
        resolveShell: async () => shell,
        onStateChange: (state) => observedViews.push({ connected: state.connected, viewKey: state.viewKey }),
        onAccountConnected: (viewKey) => connectedKeys.push(viewKey),
        onScopeCleared: (reason) => clearedReasons.push(reason),
      })

      await Promise.resolve()
      await Promise.resolve()

      const { scope: conn1 } = createFakeScope({ viewKey: 'connection-1' })
      const identityController = new AbortController()
      const user = includeAccountId ? { displayName: 'Alice', accountId: 'acct-alice' } : { displayName: 'Alice' }

      // Connect 1 on Desktop (scope-backed view) + same-tick nimi:state-change
      raw.scope = conn1
      raw.snapshot = {
        webView: null,
        pendingRevocation: false,
        identity: { status: 'signed-in', user, viewKey: 'identity-1', signal: identityController.signal },
        runtime: { status: 'connected', scope: conn1, displayName: 'Alice PC' },
        busy: 'none',
        issue: null,
        revoked: false,
        view: { viewKey: conn1.viewKey, scope: conn1 },
      }
      raw.dispatch('nimi:scope-change', {
        scope: conn1,
        viewKey: 'connection-1',
        retained: false,
        reason: 'connected',
      })
      raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })

      expect(clearedReasons).toEqual([])
      expect(connectedKeys).toEqual(['connection-1'])
      expect(observedViews[observedViews.length - 1]).toEqual({ connected: true, viewKey: 'connection-1' })

      // Manual disconnect on Desktop (scope-backed view)
      raw.scope = null
      raw.snapshot = {
        ...raw.snapshot,
        runtime: { status: 'disconnected', reason: 'manual-disconnect', displayName: 'Alice PC' },
        view: null,
      }
      raw.dispatch('nimi:scope-change', {
        scope: null,
        viewKey: null,
        retained: false,
        reason: 'manual-disconnect',
      })
      raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })
      expect(clearedReasons).toEqual([])
      expect(observedViews[observedViews.length - 1]).toEqual({ connected: false, viewKey: null })

      // Same-account reconnect (connection-2) + same-tick nimi:state-change: ZERO false account-switched
      const { scope: conn2 } = createFakeScope({ viewKey: 'connection-2' })
      raw.scope = conn2
      raw.snapshot = {
        ...raw.snapshot,
        runtime: { status: 'connected', scope: conn2, displayName: 'Alice PC' },
        view: { viewKey: conn2.viewKey, scope: conn2 },
      }
      raw.dispatch('nimi:scope-change', {
        scope: conn2,
        viewKey: 'connection-2',
        retained: false,
        reason: 'connected',
      })
      raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })

      expect(clearedReasons).toEqual([])
      expect(connectedKeys).toEqual(['connection-1', 'connection-2'])
      expect(observedViews[observedViews.length - 1]).toEqual({ connected: true, viewKey: 'connection-2' })

      if (includeAccountId) {
        // Reconnecting directly on Desktop with a different accountId MUST still trigger account-switched
        const { scope: bobConn } = createFakeScope({ viewKey: 'connection-3' })
        raw.scope = bobConn
        raw.snapshot = {
          webView: null,
          pendingRevocation: false,
          identity: {
            status: 'signed-in',
            user: { displayName: 'Bob', accountId: 'acct-bob' },
            viewKey: 'identity-2',
            signal: bobConn.signal,
          },
          runtime: { status: 'connected', scope: bobConn, displayName: 'Bob PC' },
          busy: 'none',
          issue: null,
          revoked: false,
          view: { viewKey: bobConn.viewKey, scope: bobConn },
        }
        raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })
        expect(clearedReasons).toEqual(['account-switched'])
        expect(connectedKeys).toEqual(['connection-1', 'connection-2', 'connection-3'])
      }

      stop()
    }

    // Desktop state-change-only initial connect (even before shell.scope mutates) initializes viewKey cleanly
    const { shell: stateOnlyShell, raw: stateOnlyRaw } = createFakeShell({
      ready: true,
      carrier: 'managed-web',
      scope: null,
    })
    const stateOnlyCleared: string[] = []
    const stateOnlyConnected: string[] = []
    const stateOnlyViews: Array<string | null> = []
    const stopStateOnly = startPassiveNimiShellObserver({
      resolveShell: async () => stateOnlyShell,
      onStateChange: (state) => stateOnlyViews.push(state.viewKey),
      onAccountConnected: (viewKey) => stateOnlyConnected.push(viewKey),
      onScopeCleared: (reason) => stateOnlyCleared.push(reason),
    })

    await Promise.resolve()
    await Promise.resolve()

    const { scope: desktopConn1 } = createFakeScope({ viewKey: 'connection-1' })
    const desktopConnectedSnapshot: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice', accountId: 'acct-alice' },
        viewKey: 'identity-1',
        signal: desktopConn1.signal,
      },
      runtime: { status: 'connected', scope: desktopConn1, displayName: 'Alice PC' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: desktopConn1.viewKey, scope: desktopConn1 },
    }
    stateOnlyRaw.dispatch('nimi:state-change', { snapshot: desktopConnectedSnapshot })
    expect(stateOnlyCleared).toEqual([])
    expect(stateOnlyConnected).toEqual(['connection-1'])
    expect(stateOnlyViews[stateOnlyViews.length - 1]).toBe('connection-1')

    // Direct same-account Desktop reconnect (connection-2) via state-change with matching accountId: ZERO false account-switched
    const { scope: desktopConn2 } = createFakeScope({ viewKey: 'connection-2' })
    stateOnlyRaw.dispatch('nimi:state-change', {
      snapshot: {
        ...desktopConnectedSnapshot,
        runtime: { status: 'connected', scope: desktopConn2, displayName: 'Alice PC' },
      },
    })
    expect(stateOnlyCleared).toEqual([])
    expect(stateOnlyViews[stateOnlyViews.length - 1]).toBe('connection-2')
    stopStateOnly()
  })

  it('keeps revokedSticky on unexpected sign-out state-change (reason undefined) and clears it only on explicit signed-out state-change', async () => {
    const { scope: conn1 } = createFakeScope({ viewKey: 'connection-1' })
    const { shell, raw } = createFakeShell({
      ready: true,
      carrier: 'hosted-web',
      scope: conn1,
      webViewKey: 'web-1-1',
      accountId: 'acct-alice',
    })
    raw.snapshot = {
      ...raw.snapshot,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice', accountId: 'acct-alice' },
        viewKey: 'identity-1',
        signal: conn1.signal,
      },
    }

    const store = createStore()
    const cloudWordbook = parseGeneratedWordbookJson(
      JSON.stringify({
        title: 'Alice Revocation Deck',
        words: [{ name: 'tenacious', trans: ['adj. 坚韧不拔的'], usphone: 'təˈneɪʃəs' }],
      }),
    )
    store.set(accountCustomWordbooksAtom, [cloudWordbook])
    store.set(nimiTutorCacheAtom, { 'tenacious::comprehensive': 'cached tutor note' })

    const observedRevoked: boolean[] = []
    const clearedReasons: string[] = []
    const stop = startPassiveNimiShellObserver({
      resolveShell: async () => shell,
      onStateChange: (state) => observedRevoked.push(state.revoked),
      onScopeCleared: (reason) => {
        clearedReasons.push(reason)
        store.set(accountCustomWordbooksAtom, [])
        store.set(nimiTutorCacheAtom, {})
      },
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(observedRevoked[observedRevoked.length - 1]).toBe(false)

    // Unexpected sign-out / revocation as emitted by <nimi-shell>:
    // nimi:revoked + nimi:scope-change (revoked) + same-tick nimi:state-change with identity:'signed-out' & runtime.reason: undefined
    raw.scope = null
    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    raw.dispatch('nimi:revoked', { reasonCode: undefined })
    raw.dispatch('nimi:scope-change', { scope: null, viewKey: null, retained: false, reason: 'revoked' })
    raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })

    expect(observedRevoked[observedRevoked.length - 1]).toBe(true)
    expect(store.get(accountCustomWordbooksAtom)).toEqual([])
    expect(store.get(nimiTutorCacheAtom)).toEqual({})
    expect(clearedReasons).toEqual(['revoked', 'revoked'])

    // A signed-out snapshot with revoked:true or revocation issue.reasonCode must STILL stay revoked
    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: true,
      view: null,
    }
    raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })
    expect(observedRevoked[observedRevoked.length - 1]).toBe(true)

    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: { area: 'runtime', message: 'Paused', reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' },
      revoked: true,
      view: null,
    }
    raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })
    expect(observedRevoked[observedRevoked.length - 1]).toBe(true)

    // Explicit user sign-out state-change (runtime.reason === 'signed-out', no revocation) clears revokedSticky cleanly
    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })
    expect(observedRevoked[observedRevoked.length - 1]).toBe(false)
    expect(readPassiveShellState(shell).revoked).toBe(false)

    // Also verify state-change-only revoked followed by explicit signed-out clears BOTH revokedSticky and private state
    const { scope: conn2 } = createFakeScope({ viewKey: 'connection-2' })
    raw.scope = conn2
    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice', accountId: 'acct-alice' },
        viewKey: 'identity-2',
        signal: conn2.signal,
      },
      runtime: { status: 'connected', scope: conn2, displayName: 'Alice PC' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-2-1', scope: conn2 },
    }
    raw.dispatch('nimi:scope-change', { scope: conn2, viewKey: 'web-2-1', retained: false, reason: 'connected' })
    store.set(accountCustomWordbooksAtom, [cloudWordbook])

    raw.scope = null
    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: true,
      view: null,
    }
    raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })
    expect(observedRevoked[observedRevoked.length - 1]).toBe(true)

    raw.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    raw.dispatch('nimi:state-change', { snapshot: raw.snapshot })
    expect(observedRevoked[observedRevoked.length - 1]).toBe(false)
    expect(clearedReasons).toEqual(['revoked', 'revoked', 'signed-out'])
    expect(store.get(accountCustomWordbooksAtom)).toEqual([])
    stop()
  })

  it('detects Desktop vs Hosted Web carrier accurately via isDesktopCarrier', () => {
    const desktopShell = createFakeShell({ carrier: 'managed-web' }).shell
    const nativeShell = createFakeShell({ carrier: 'native' }).shell
    const webShell = createFakeShell({ carrier: 'hosted-web' }).shell
    const mobileShell = createFakeShell({ carrier: 'mobile' }).shell

    expect(isDesktopCarrier(desktopShell)).toBe(true)
    expect(isDesktopCarrier(nativeShell)).toBe(true)
    expect(isDesktopCarrier(webShell)).toBe(false)
    expect(isDesktopCarrier(mobileShell)).toBe(false)
  })

  it('uses official isNimiSlotReady to evaluate tutor and speech slot readiness', () => {
    const readyTutorSlot: NimiShellSlotState = {
      slotId: 'tutor',
      capabilityContract: 'text.generate',
      label: 'AI Vocabulary Tutor',
      modelName: 'gpt-4o-mini',
      source: 'cloud',
      posture: 'cloud-configured',
      ready: true,
    }
    const unsetSpeechSlot: NimiShellSlotState = {
      slotId: 'speech',
      capabilityContract: 'audio.synthesize',
      label: 'AI Pronunciation Speech',
      modelName: '',
      source: 'unset',
      posture: 'unset',
      ready: false,
    }
    const { scope } = createFakeScope({ viewKey: 'acct:alice' })
    const { shell } = createFakeShell({
      ready: true,
      scope,
      slots: { tutor: readyTutorSlot, speech: unsetSpeechSlot },
    })

    expect(isNimiSlotReady(readyTutorSlot)).toBe(true)
    expect(isNimiSlotReady(unsetSpeechSlot)).toBe(false)
    expect(isNimiSlotReady(null)).toBe(false)

    const viewState = readPassiveShellState(shell)
    expect(viewState.tutorSlotReady).toBe(true)
    expect(viewState.speechSlotReady).toBe(false)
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
  it('returns connection-required cleanly when tutor slot is unconfigured', async () => {
    setRequireRuntimeOverride(async (options) => {
      expect(options?.slotId).toBe('tutor')
      expect(options?.action).toBe('ai')
      return {
        ok: false,
        reason: 'slot-unconfigured',
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: true,
        slotId: 'tutor',
      }
    })

    const outcome = await generateCustomWordbook({
      promptOrText: 'Distributed systems vocabulary',
      wordCount: 10,
      language: 'en',
    })

    expect(outcome.status).toBe('connection-required')
    if (outcome.status === 'connection-required') {
      expect(isNimiConnectionRequiredResult(outcome.blocked)).toBe(true)
    }
  })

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
  it('returns connection-required quietly when speech slot is unavailable', async () => {
    setRequireRuntimeOverride(async (options) => {
      expect(options?.slotId).toBe('speech')
      expect(options?.action).toBe('ai')
      return {
        ok: false,
        reason: 'slot-unconfigured',
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: true,
        slotId: 'speech',
      }
    })

    const result = await synthesizeAndPlayNimiSpeech({
      text: 'Resilient teams adapt quickly.',
      language: 'en',
    })

    expect(result.status).toBe('connection-required')
    if (result.status === 'connection-required') {
      expect(isNimiConnectionRequiredResult(result.blocked)).toBe(true)
    }
  })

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
  function createInMemoryStorage(
    notFoundFactory: () => Error = () =>
      Object.assign(new Error('Storage entry not found'), { reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND' }),
  ) {
    const jsonDocs = new Map<string, unknown>()
    const assetDocs = new Map<string, Uint8Array>()
    return {
      jsonDocs,
      assetDocs,
      storage: {
        readJson: async (relativePath: string) => {
          if (!jsonDocs.has(relativePath)) {
            throw notFoundFactory()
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
              throw notFoundFactory()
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

  it('returns connection-required quietly for storage save/load when disconnected', async () => {
    setRequireRuntimeOverride(async (options) => {
      expect(options?.action).toBe('storage')
      return {
        ok: false,
        reason: 'disconnected',
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: true,
      }
    })

    const saveResult = await saveSnapshotToNimiPc({ customWordbooks: [], errorRecords: [] })
    expect(saveResult.status).toBe('connection-required')
    if (saveResult.status === 'connection-required') {
      expect(isNimiConnectionRequiredResult(saveResult.blocked)).toBe(true)
    }

    const loadResult = await loadSnapshotFromNimiPc()
    expect(loadResult.status).toBe('connection-required')
    if (loadResult.status === 'connection-required') {
      expect(isNimiConnectionRequiredResult(loadResult.blocked)).toBe(true)
    }
  })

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

  it('uses isNimiStorageNotFoundError across carrier error codes and surfaces unexpected errors', async () => {
    const notFoundVariants = [
      () => Object.assign(new Error('not found'), { reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND' }),
      () => Object.assign(new Error('bridge not-found'), { code: 'not-found' }),
      () => Object.assign(new Error('grpc not found'), { grpcCode: 5 }),
    ]

    for (const makeError of notFoundVariants) {
      const mem = createInMemoryStorage(makeError)
      const { scope } = createFakeScope({ storage: mem.storage })
      setRequireRuntimeOverride(async () => ({ ok: true, scope }))

      const loaded = await loadSnapshotFromNimiPc()
      expect(loaded).toEqual({ status: 'empty' })
    }

    const failingMem = createInMemoryStorage(() =>
      Object.assign(new Error('Storage backend unavailable'), { reasonCode: 'RUNTIME_GRPC_INTERNAL', grpcCode: 13 }),
    )
    const { scope: failingScope } = createFakeScope({ storage: failingMem.storage })
    setRequireRuntimeOverride(async () => ({ ok: true, scope: failingScope }))

    const failed = await loadSnapshotFromNimiPc()
    expect(failed.status).toBe('failed')
    if (failed.status === 'failed') {
      expect(failed.message).toContain('Storage backend unavailable')
    }
  })
})
