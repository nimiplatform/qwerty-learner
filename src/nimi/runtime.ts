import type { NimiSessionViewState } from './types'
import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  waitForNimiShell,
  type NimiAppSessionSnapshot,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
} from '@nimiplatform/app-shell'

export { isNimiConnectionRequiredResult, isNimiSlotReady, NIMI_CONNECTION_REQUIRED_REASON_CODE }

export type RequireRuntimeFn = (options?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>

export type NimiScopeClearReason = 'signed-out' | 'revoked' | 'session-changed' | 'account-switched'

export interface NimiScopeChangeDetailLike {
  readonly scope?: unknown
  readonly viewKey?: string | null
  readonly retained?: boolean
  readonly reason?: NimiScopeChangeReason
}

const REVOCATION_REASON_CODES = new Set([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
])

let customRequireRuntime: RequireRuntimeFn | null = null
const activeCancelHandlers = new Set<() => void>()

export function setRequireRuntimeOverride(fn: RequireRuntimeFn | null): void {
  customRequireRuntime = fn
}

export function isNimiRuntimeBuild(): boolean {
  if (
    typeof globalThis !== 'undefined' &&
    Boolean((globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__)
  ) {
    return true
  }
  if (typeof document !== 'undefined' && document.querySelector('nimi-shell') !== null) {
    return true
  }
  return import.meta.env?.VITE_NIMI_MODE === '1'
}

/**
 * Returns true only when running on a Desktop Nimi carrier (`managed-web` or `native`),
 * and false on Hosted Web (`hosted-web` / `web`) or mobile carriers.
 */
export function isDesktopCarrier(shell?: Pick<NimiShellElement, 'bootstrap'> | null): boolean {
  const carrier =
    shell?.bootstrap?.carrier ??
    getNimiShell()?.bootstrap?.carrier ??
    (typeof globalThis !== 'undefined'
      ? (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: { readonly carrier?: string } }).__NIMI_APP_SHELL_BOOTSTRAP__?.carrier
      : undefined)
  if (carrier === 'managed-web' || carrier === 'native') {
    return true
  }
  if (carrier === 'hosted-web' || carrier === 'mobile') {
    return false
  }
  if (import.meta.env?.VITE_NIMI_CARRIER === 'web') {
    return false
  }
  if (import.meta.env?.VITE_NIMI_CARRIER === 'managed-web') {
    return true
  }
  return false
}

export async function guardNimiRuntime(options: NimiRequireRuntimeOptions): Promise<NimiRequireRuntimeResult> {
  const fn = customRequireRuntime ?? requireNimiRuntime
  return fn(options)
}

export function registerActiveNimiOperation(cancel: () => void): () => void {
  activeCancelHandlers.add(cancel)
  return () => {
    activeCancelHandlers.delete(cancel)
  }
}

export function abortAllActiveNimiOperations(): number {
  const handlers = [...activeCancelHandlers]
  activeCancelHandlers.clear()
  for (const cancel of handlers) {
    try {
      cancel()
    } catch {
      // Best-effort cancellation during disconnect, sign-out, or revocation teardown.
    }
  }
  return handlers.length
}

export function getActiveNimiOperationCount(): number {
  return activeCancelHandlers.size
}

/**
 * Decides whether a `nimi:scope-change` event with `scope === null` represents
 * an explicit sign-out, revocation, or non-retained session loss that must clear
 * private in-memory Nimi PC account caches.
 *
 * Transient disconnects (`retained === true` or `reason === 'transient-disconnect'`)
 * and manual disconnects never clear user workspace state or retained caches.
 */
export function shouldClearPrivateNimiAccountCaches(detail?: NimiScopeChangeDetailLike | null): NimiScopeClearReason | null {
  if (!detail) return null
  if (detail.reason === 'signed-out') return 'signed-out'
  if (detail.reason === 'revoked') return 'revoked'
  if (detail.retained === true || detail.reason === 'transient-disconnect' || detail.reason === 'manual-disconnect') {
    return null
  }
  if (detail.reason === 'session-changed' || detail.retained === false) {
    return 'session-changed'
  }
  return null
}

/**
 * Resolves the canonical stable view key from `<nimi-shell>` following
 * `@nimiplatform/app-shell@0.27+` strict precedence:
 * `explicitViewKey ?? matchingWebViewViewKey ?? scope?.viewKey ?? null`.
 *
 * In `@nimiplatform/app-shell@0.27+`, `snapshot.webView.viewKey` is stable across
 * transient disconnects and reconnects on Hosted Web (`web-N-M`), whereas
 * `scope.viewKey` is per-connection (`connection-N`, used on Desktop where
 * `webView === null`). Never falls back to `snapshot.identity.viewKey`
 * (`identity-N`), which belongs to a separate pre-connection identity namespace.
 */
export function resolveStableShellViewKey(
  shell: NimiShellElement | null,
  explicitViewKey?: string | null,
  snapshotOverride?: NimiAppSessionSnapshot | null,
  scopeOverride?: { readonly viewKey?: string } | null,
): string | null {
  if (typeof explicitViewKey === 'string' && explicitViewKey.length > 0) {
    return explicitViewKey
  }
  const snapshot = snapshotOverride !== undefined ? snapshotOverride : shell?.snapshot ?? null
  const scope =
    scopeOverride !== undefined
      ? scopeOverride
      : snapshotOverride !== undefined
        ? snapshot?.runtime?.status === 'connected'
          ? snapshot.runtime.scope
          : snapshot?.webView?.scope ?? null
        : shell?.scope ?? null

  const webView = snapshot?.webView ?? null
  const matchingWebViewViewKey =
    webView &&
    typeof webView.viewKey === 'string' &&
    webView.viewKey.length > 0 &&
    webView.scope === (scope ?? null)
      ? webView.viewKey
      : null

  if (matchingWebViewViewKey) {
    return matchingWebViewViewKey
  }
  if (typeof scope?.viewKey === 'string' && scope.viewKey.length > 0) {
    return scope.viewKey
  }
  return null
}

function readViewKeyNamespace(viewKey: string): string {
  if (viewKey.startsWith('web-')) return 'web'
  if (viewKey.startsWith('connection-')) return 'connection'
  if (viewKey.startsWith('identity-')) return 'identity'
  return 'other'
}

function hasAccountSwitched(params: {
  readonly previousAccountId: string | null
  readonly nextAccountId: string | null
  readonly previousViewKey: string | null
  readonly nextViewKey: string | null
}): boolean {
  const { previousAccountId, nextAccountId, previousViewKey, nextViewKey } = params
  if (previousAccountId && nextAccountId) {
    return previousAccountId !== nextAccountId
  }
  if (!previousViewKey || !nextViewKey || previousViewKey === nextViewKey) {
    return false
  }
  return readViewKeyNamespace(previousViewKey) === readViewKeyNamespace(nextViewKey)
}

function isSnapshotRevoked(snapshot: NimiAppSessionSnapshot | null | undefined): boolean {
  if (!snapshot) return false
  if (snapshot.pendingRevocation) return true
  return Boolean(snapshot.issue?.reasonCode && REVOCATION_REASON_CODES.has(snapshot.issue.reasonCode))
}

function isSnapshotExplicitlySignedOut(snapshot: NimiAppSessionSnapshot | null | undefined): boolean {
  if (!snapshot) return false
  if (snapshot.pendingRevocation) return false
  if (snapshot.issue?.reasonCode && REVOCATION_REASON_CODES.has(snapshot.issue.reasonCode)) return false
  return (
    snapshot.identity?.status === 'signed-out' &&
    snapshot.runtime?.status === 'disconnected' &&
    snapshot.runtime?.reason === 'signed-out'
  )
}

function readSnapshotAccountId(snapshot: NimiAppSessionSnapshot | null | undefined): string | null {
  if (snapshot?.identity?.status !== 'signed-in') return null
  return snapshot.identity.user?.accountId ?? null
}

export function readPassiveShellState(
  shell: NimiShellElement | null,
  snapshotOverride?: NimiAppSessionSnapshot | null,
): NimiSessionViewState {
  if (!shell) {
    return {
      shellReady: false,
      connected: false,
      revoked: false,
      viewKey: null,
      displayName: null,
      tutorSlot: null,
      speechSlot: null,
      tutorSlotReady: false,
      speechSlotReady: false,
    }
  }
  const snapshot = snapshotOverride !== undefined ? snapshotOverride : shell.snapshot
  const scope =
    snapshotOverride !== undefined
      ? snapshot?.runtime?.status === 'connected'
        ? snapshot.runtime.scope
        : snapshot?.webView?.scope ?? null
      : shell.scope
  const revoked = isSnapshotRevoked(snapshot)
  const connected = Boolean(scope && snapshot?.runtime?.status === 'connected' && !revoked)
  const viewKey = resolveStableShellViewKey(shell, null, snapshot, scope)
  const displayName =
    snapshot?.identity?.status === 'signed-in'
      ? snapshot.identity.user?.displayName ?? snapshot.runtime?.displayName ?? null
      : null
  const tutorSlot = shell.getSlotState('tutor')
  const speechSlot = shell.getSlotState('speech')

  return {
    shellReady: Boolean(shell.ready),
    connected,
    revoked,
    viewKey,
    displayName,
    tutorSlot,
    speechSlot,
    tutorSlotReady: isNimiSlotReady(tutorSlot),
    speechSlotReady: isNimiSlotReady(speechSlot),
  }
}

export interface PassiveShellObserverOptions {
  readonly onStateChange: (state: NimiSessionViewState, shell: NimiShellElement | null) => void
  readonly onScopeCleared: (reason: NimiScopeClearReason) => void
  readonly onTransientDisconnect?: () => void
  readonly onAccountConnected?: (viewKey: string) => void
  readonly resolveShell?: () => Promise<NimiShellElement | null>
}

/**
 * Observes `<nimi-shell>` completely passively on startup.
 * NEVER calls `requireNimiRuntime({ silent: false })` or `openCenter()`.
 */
export function startPassiveNimiShellObserver(options: PassiveShellObserverOptions): () => void {
  let disposed = false
  let attachedShell: NimiShellElement | null = null
  let previousViewKey: string | null = null
  let previousAccountId: string | null = null
  let hadPrivateSession = false
  let revokedSticky = false

  const emitState = (snapshotOverride?: NimiAppSessionSnapshot | null) => {
    if (disposed) return
    const base = readPassiveShellState(attachedShell, snapshotOverride)
    const revoked = revokedSticky || base.revoked
    options.onStateChange(
      revoked === base.revoked ? base : { ...base, connected: revoked ? false : base.connected, revoked },
      attachedShell,
    )
  }

  const clearPrivateState = (reason: NimiScopeClearReason) => {
    abortAllActiveNimiOperations()
    previousViewKey = null
    previousAccountId = null
    hadPrivateSession = false
    revokedSticky = reason === 'revoked'
    options.onScopeCleared(reason)
  }

  const handleScopeChange = (event: Event) => {
    const detail = (event as CustomEvent<NimiScopeChangeDetailLike | undefined>).detail
    const snapshot = attachedShell?.snapshot ?? null
    const nextScope =
      detail && 'scope' in detail
        ? ((detail.scope as { readonly viewKey?: string } | null | undefined) ?? null)
        : attachedShell?.scope ?? null
    const nextViewKey = resolveStableShellViewKey(attachedShell, detail?.viewKey, snapshot, nextScope)
    const nextAccountId = readSnapshotAccountId(snapshot)

    if (!nextScope) {
      abortAllActiveNimiOperations()
      const clearReason = shouldClearPrivateNimiAccountCaches(detail)
      if (clearReason) {
        clearPrivateState(clearReason)
      } else {
        if (detail?.reason === 'manual-disconnect') {
          // Clear per-connection / ended admission viewKey on manual disconnect so
          // Desktop (`connection-1 -> connection-2`) and Web same-account reconnects
          // never fire a bogus `account-switched`, while retaining `previousAccountId`
          // and `hadPrivateSession` so a different-account reconnect or later explicit
          // sign-out still clears private caches.
          previousViewKey = null
        } else if (nextViewKey) {
          previousViewKey = nextViewKey
        }
        options.onTransientDisconnect?.()
      }
      emitState()
      return
    }

    revokedSticky = isSnapshotRevoked(snapshot)
    const switched = hasAccountSwitched({
      previousAccountId,
      nextAccountId,
      previousViewKey,
      nextViewKey,
    })
    if (switched) {
      abortAllActiveNimiOperations()
      options.onScopeCleared('account-switched')
      previousAccountId = nextAccountId
    }
    hadPrivateSession = true
    previousViewKey = nextViewKey
    if (nextAccountId) {
      previousAccountId = nextAccountId
    }
    if (nextViewKey && !revokedSticky) {
      options.onAccountConnected?.(nextViewKey)
    }
    emitState()
  }

  const handleRevoked = () => {
    clearPrivateState('revoked')
    emitState()
  }

  const handleDisconnected = () => {
    abortAllActiveNimiOperations()
    options.onTransientDisconnect?.()
    emitState()
  }

  const handleStateChange = (event: Event) => {
    const detail = (event as CustomEvent<{ readonly snapshot?: NimiAppSessionSnapshot } | undefined>).detail
    const snapshot = detail?.snapshot ?? attachedShell?.snapshot ?? null
    if (isSnapshotRevoked(snapshot)) {
      revokedSticky = true
    } else if (isSnapshotExplicitlySignedOut(snapshot)) {
      const hadPriorPrivate = hadPrivateSession || previousViewKey !== null || previousAccountId !== null
      revokedSticky = false
      if (hadPriorPrivate) {
        clearPrivateState('signed-out')
      }
    } else if (snapshot?.runtime?.status === 'disconnected' && snapshot.runtime.reason === 'manual-disconnect') {
      previousViewKey = null
    } else if (snapshot?.runtime?.status === 'connected') {
      revokedSticky = false
      const nextScope = snapshot.runtime.status === 'connected' ? snapshot.runtime.scope : null
      const nextViewKey = resolveStableShellViewKey(attachedShell, null, snapshot, nextScope)
      const nextAccountId = readSnapshotAccountId(snapshot)
      const switched = hasAccountSwitched({
        previousAccountId,
        nextAccountId,
        previousViewKey,
        nextViewKey,
      })
      const shouldNotifyConnected = Boolean(
        nextViewKey && (!hadPrivateSession || switched || previousViewKey !== nextViewKey),
      )
      if (switched) {
        abortAllActiveNimiOperations()
        options.onScopeCleared('account-switched')
        previousAccountId = nextAccountId
      }
      hadPrivateSession = true
      previousViewKey = nextViewKey
      if (nextAccountId) {
        previousAccountId = nextAccountId
      }
      if (shouldNotifyConnected && nextViewKey) {
        options.onAccountConnected?.(nextViewKey)
      }
    }
    emitState(detail?.snapshot)
  }

  const handleGenericChange = () => {
    emitState()
  }

  const attach = (shell: NimiShellElement) => {
    if (disposed) return
    attachedShell = shell
    const initialViewKey = resolveStableShellViewKey(shell)
    previousViewKey = initialViewKey
    previousAccountId = readSnapshotAccountId(shell.snapshot)
    hadPrivateSession = Boolean(shell.scope || shell.snapshot?.webView)
    revokedSticky = isSnapshotRevoked(shell.snapshot)

    shell.addEventListener('nimi:ready', handleGenericChange)
    shell.addEventListener('nimi:state-change', handleStateChange)
    shell.addEventListener('nimi:slot-change', handleGenericChange)
    shell.addEventListener('nimi:scope-change', handleScopeChange)
    shell.addEventListener('nimi:revoked', handleRevoked)
    shell.addEventListener('nimi:disconnected', handleDisconnected)

    if (shell.scope && initialViewKey && !revokedSticky) {
      options.onAccountConnected?.(initialViewKey)
    }
    emitState()
  }

  const immediateShell = getNimiShell()
  if (immediateShell) {
    attach(immediateShell)
  } else {
    const resolver =
      options.resolveShell ??
      (() =>
        waitForNimiShell({ timeoutMs: 4000 }).catch(() => {
          return null
        }))
    void resolver().then((shell) => {
      if (disposed) return
      if (shell) {
        attach(shell)
      } else {
        emitState()
      }
    })
  }

  return () => {
    disposed = true
    if (attachedShell) {
      attachedShell.removeEventListener('nimi:ready', handleGenericChange)
      attachedShell.removeEventListener('nimi:state-change', handleStateChange)
      attachedShell.removeEventListener('nimi:slot-change', handleGenericChange)
      attachedShell.removeEventListener('nimi:scope-change', handleScopeChange)
      attachedShell.removeEventListener('nimi:revoked', handleRevoked)
      attachedShell.removeEventListener('nimi:disconnected', handleDisconnected)
    }
  }
}
