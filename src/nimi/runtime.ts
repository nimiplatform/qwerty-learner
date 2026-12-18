import type { NimiSessionViewState } from './types'
import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  waitForNimiShell,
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
  if (detail.retained === false) {
    return 'session-changed'
  }
  return null
}

export function readPassiveShellState(shell: NimiShellElement | null): NimiSessionViewState {
  if (!shell) {
    return {
      shellReady: false,
      connected: false,
      viewKey: null,
      displayName: null,
      tutorSlot: null,
      speechSlot: null,
      tutorSlotReady: false,
      speechSlotReady: false,
    }
  }
  const scope = shell.scope
  const snapshot = shell.snapshot
  const connected = Boolean(scope && snapshot?.runtime?.status === 'connected')
  const viewKey = scope?.viewKey ?? (snapshot?.identity?.status === 'signed-in' ? snapshot.identity.viewKey : null)
  const displayName =
    snapshot?.identity?.status === 'signed-in'
      ? snapshot.identity.user?.displayName ?? snapshot.runtime?.displayName ?? null
      : null
  const tutorSlot = shell.getSlotState('tutor')
  const speechSlot = shell.getSlotState('speech')

  return {
    shellReady: Boolean(shell.ready),
    connected,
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

  const emitState = () => {
    if (disposed) return
    options.onStateChange(readPassiveShellState(attachedShell), attachedShell)
  }

  const handleScopeChange = (event: Event) => {
    const detail = (event as CustomEvent<NimiScopeChangeDetailLike | undefined>).detail
    const nextScope = detail && 'scope' in detail ? detail.scope ?? null : attachedShell?.scope ?? null
    const nextViewKey = detail?.viewKey ?? (nextScope ? attachedShell?.scope?.viewKey ?? null : null)

    if (!nextScope) {
      abortAllActiveNimiOperations()
      const clearReason = shouldClearPrivateNimiAccountCaches(detail)
      if (clearReason) {
        previousViewKey = null
        options.onScopeCleared(clearReason)
      } else {
        options.onTransientDisconnect?.()
      }
      emitState()
      return
    }

    if (previousViewKey && nextViewKey && previousViewKey !== nextViewKey) {
      abortAllActiveNimiOperations()
      options.onScopeCleared('account-switched')
    }
    previousViewKey = nextViewKey
    if (nextViewKey) {
      options.onAccountConnected?.(nextViewKey)
    }
    emitState()
  }

  const handleRevoked = () => {
    abortAllActiveNimiOperations()
    previousViewKey = null
    options.onScopeCleared('revoked')
    emitState()
  }

  const handleDisconnected = () => {
    abortAllActiveNimiOperations()
    options.onTransientDisconnect?.()
    emitState()
  }

  const handleGenericChange = () => {
    emitState()
  }

  const attach = (shell: NimiShellElement) => {
    if (disposed) return
    attachedShell = shell
    previousViewKey = shell.scope?.viewKey ?? null
    shell.addEventListener('nimi:ready', handleGenericChange)
    shell.addEventListener('nimi:state-change', handleGenericChange)
    shell.addEventListener('nimi:slot-change', handleGenericChange)
    shell.addEventListener('nimi:scope-change', handleScopeChange)
    shell.addEventListener('nimi:revoked', handleRevoked)
    shell.addEventListener('nimi:disconnected', handleDisconnected)

    if (previousViewKey) {
      options.onAccountConnected?.(previousViewKey)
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
      attachedShell.removeEventListener('nimi:state-change', handleGenericChange)
      attachedShell.removeEventListener('nimi:slot-change', handleGenericChange)
      attachedShell.removeEventListener('nimi:scope-change', handleScopeChange)
      attachedShell.removeEventListener('nimi:revoked', handleRevoked)
      attachedShell.removeEventListener('nimi:disconnected', handleDisconnected)
    }
  }
}
