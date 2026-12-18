import { startPassiveNimiShellObserver } from './runtime'
import { loadSnapshotFromNimiPc } from './storage-sync'
import { stopActiveNimiSpeechPlayback } from './tts'
import {
  accountCustomWordbooksAtom,
  guestCustomWordbooksAtom,
  mergeWordbookLists,
  nimiLastSyncMetaAtom,
  nimiSessionAtom,
  nimiTutorCacheAtom,
  syncCustomWordbooksRegistry,
} from './wordbooks'
import { useAtomValue, useSetAtom } from 'jotai'
import { useEffect, useRef } from 'react'

/**
 * Passive lifecycle bridge for `<nimi-shell>`.
 *
 * - Cold visits remain completely silent without auto-connect or nag prompts.
 * - Never calls `requireNimiRuntime({ silent: false })` or `openCenter()`.
 * - Transient disconnects (`retained: true` / `reason: 'transient-disconnect'`)
 *   only abort in-flight AI/TTS operations and NEVER wipe active practice
 *   progress, Dexie records, or working custom wordbooks.
 * - Explicit sign-out, revocation, or account switch clears private in-memory
 *   Nimi PC snapshot caches while preserving local browser data.
 */
export function NimiRuntimeBridge() {
  const setSession = useSetAtom(nimiSessionAtom)
  const setAccountWordbooks = useSetAtom(accountCustomWordbooksAtom)
  const setLastSyncMeta = useSetAtom(nimiLastSyncMetaAtom)
  const setTutorCache = useSetAtom(nimiTutorCacheAtom)

  const guestWordbooks = useAtomValue(guestCustomWordbooksAtom)
  const guestWordbooksRef = useRef(guestWordbooks)
  guestWordbooksRef.current = guestWordbooks

  useEffect(() => {
    let hydratedViewKey: string | null = null

    const stop = startPassiveNimiShellObserver({
      onStateChange: (state) => {
        setSession(state)
      },
      onAccountConnected: (viewKey) => {
        if (hydratedViewKey === viewKey) return
        hydratedViewKey = viewKey

        // Passively hydrate account custom wordbooks into in-memory cache if a
        // confirmed Nimi PC snapshot exists. Never mutates local IndexedDB or
        // localStorage automatically.
        void loadSnapshotFromNimiPc({ silent: true }).then((result) => {
          if (hydratedViewKey !== viewKey) return
          if (result.status === 'loaded') {
            setAccountWordbooks((prev) => mergeWordbookLists(prev, result.snapshot.customWordbooks))
            setLastSyncMeta({
              updatedAt: result.meta.updatedAt,
              customWordbookCount: result.meta.customWordbookCount,
              errorRecordCount: result.meta.errorRecordCount,
              sizeBytes: result.meta.sizeBytes,
              status: 'synced',
            })
          }
        })
      },
      onTransientDisconnect: () => {
        stopActiveNimiSpeechPlayback()
      },
      onScopeCleared: () => {
        hydratedViewKey = null
        stopActiveNimiSpeechPlayback()
        setAccountWordbooks([])
        setLastSyncMeta(null)
        setTutorCache({})
        syncCustomWordbooksRegistry(guestWordbooksRef.current)
      },
    })

    return stop
  }, [setAccountWordbooks, setLastSyncMeta, setSession, setTutorCache])

  return null
}
