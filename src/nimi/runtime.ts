import type { NimiSessionViewState } from './types'
import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  waitForNimiShell,
  type NimiRequireRuntimeBlockedResult,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeReason,
  type NimiRequireRuntimeResult,
  type NimiShellElement,
} from '@nimiplatform/app-shell'

export { isNimiConnectionRequiredResult, NIMI_CONNECTION_REQUIRED_REASON_CODE }

export type RequireRuntimeFn = (options?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>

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
      // Best-effort cancellation during sign-out or revocation teardown.
    }
  }
  return handlers.length
}

export function getActiveNimiOperationCount(): number {
  return activeCancelHandlers.size
}

export function formatConnectionRequiredMessage(reason: NimiRequireRuntimeReason, feature?: string, slotId?: string): string {
  if (reason === 'slot-unconfigured' || reason === 'slot-blocked') {
    const slotLabel = slotId === 'speech' ? 'AI 语音朗读 (speech)' : slotId === 'tutor' ? 'AI 词汇私教 (tutor)' : slotId ?? 'tutor'
    return `请先在 Nimi Center 中为「${slotLabel}」配置可用模型后再使用${feature ? `「${feature}」` : '该功能'}。`
  }
  if (reason === 'revoked') {
    return 'Nimi PC 授权已撤销或暂停，请重新连接 Nimi PC 后再继续。'
  }
  if (reason === 'connecting') {
    return '正在连接你的 Nimi PC，请稍候片刻再试。'
  }
  return `使用${feature ? `「${feature}」` : '该功能'}需要先在 Nimi Center 中登录并连接你的 Nimi PC。`
}

export function describeBlockedResult(result: NimiRequireRuntimeBlockedResult, feature?: string): string {
  return formatConnectionRequiredMessage(result.reason, feature, result.slotId)
}

export function readPassiveShellState(shell: NimiShellElement | null, pendingGuestImport = false): NimiSessionViewState {
  if (!shell) {
    return {
      shellReady: false,
      connected: false,
      viewKey: null,
      displayName: null,
      tutorSlot: null,
      speechSlot: null,
      pendingGuestImport: false,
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

  return {
    shellReady: Boolean(shell.ready),
    connected,
    viewKey,
    displayName,
    tutorSlot: shell.getSlotState('tutor'),
    speechSlot: shell.getSlotState('speech'),
    pendingGuestImport: connected && pendingGuestImport,
  }
}

export interface PassiveShellObserverOptions {
  readonly onStateChange: (state: NimiSessionViewState, shell: NimiShellElement | null) => void
  readonly onScopeCleared: (reason: 'scope-null' | 'revoked' | 'account-switched') => void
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
    const detail = (event as CustomEvent<{ scope: unknown; viewKey: string | null }>).detail
    const nextScope = detail?.scope ?? attachedShell?.scope ?? null
    const nextViewKey = detail?.viewKey ?? (nextScope ? attachedShell?.scope?.viewKey ?? null : null)

    if (!nextScope) {
      abortAllActiveNimiOperations()
      previousViewKey = null
      options.onScopeCleared('scope-null')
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
