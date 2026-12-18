import { startPassiveNimiShellObserver } from './runtime'
import { loadSnapshotFromNimiPc } from './storage-sync'
import { stopActiveNimiSpeechPlayback } from './tts'
import {
  accountCustomWordbooksAtom,
  guestCustomWordbooksAtom,
  hasGuestImportDecision,
  isCustomWordbookId,
  nimiLastSyncMetaAtom,
  nimiSessionAtom,
  nimiTutorCacheAtom,
  syncCustomWordbooksRegistry,
} from './wordbooks'
import { currentChapterAtom, currentDictIdAtom } from '@/store'
import { useAtomValue, useSetAtom } from 'jotai'
import { useEffect, useRef } from 'react'

/**
 * Passive lifecycle bridge for `<nimi-shell>`.
 *
 * - Cold visits remain completely silent in Guest Preview mode.
 * - Never calls `requireNimiRuntime({ silent: false })` or `openCenter()`.
 * - Strictly isolates guest local custom wordbooks from authenticated account
 *   memory and purges authenticated caches immediately on sign-out, account
 *   switch, or `nimi:revoked`.
 */
export function NimiRuntimeBridge() {
  const setSession = useSetAtom(nimiSessionAtom)
  const setAccountWordbooks = useSetAtom(accountCustomWordbooksAtom)
  const setLastSyncMeta = useSetAtom(nimiLastSyncMetaAtom)
  const setTutorCache = useSetAtom(nimiTutorCacheAtom)
  const setCurrentDictId = useSetAtom(currentDictIdAtom)
  const setCurrentChapter = useSetAtom(currentChapterAtom)

  const guestWordbooks = useAtomValue(guestCustomWordbooksAtom)
  const currentDictId = useAtomValue(currentDictIdAtom)

  const guestWordbooksRef = useRef(guestWordbooks)
  guestWordbooksRef.current = guestWordbooks
  const currentDictIdRef = useRef(currentDictId)
  currentDictIdRef.current = currentDictId

  useEffect(() => {
    let hydratedViewKey: string | null = null

    const stop = startPassiveNimiShellObserver({
      onStateChange: (state) => {
        const guestHasDrafts = guestWordbooksRef.current.length > 0
        const pendingGuestImport =
          state.connected && state.viewKey !== null && guestHasDrafts && !hasGuestImportDecision(state.viewKey)
        setSession({
          ...state,
          pendingGuestImport,
        })
      },
      onAccountConnected: (viewKey) => {
        if (hydratedViewKey === viewKey) return
        hydratedViewKey = viewKey
        syncCustomWordbooksRegistry([])
        setAccountWordbooks([])

        // Passively hydrate account custom wordbooks into isolated memory if a
        // confirmed Nimi PC snapshot exists. Never mutates guest IndexedDB or
        // guest localStorage automatically.
        void loadSnapshotFromNimiPc({ silent: true }).then((result) => {
          if (hydratedViewKey !== viewKey) return
          if (result.status === 'loaded') {
            setAccountWordbooks(result.snapshot.customWordbooks)
            syncCustomWordbooksRegistry(result.snapshot.customWordbooks)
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
      onScopeCleared: () => {
        hydratedViewKey = null
        stopActiveNimiSpeechPlayback()
        setAccountWordbooks([])
        setLastSyncMeta(null)
        setTutorCache({})
        syncCustomWordbooksRegistry(guestWordbooksRef.current)

        const activeId = currentDictIdRef.current
        if (isCustomWordbookId(activeId) && !guestWordbooksRef.current.some((wb) => wb.id === activeId)) {
          setCurrentDictId('cet4')
          setCurrentChapter(0)
        }
      },
    })

    return stop
  }, [setAccountWordbooks, setCurrentChapter, setCurrentDictId, setLastSyncMeta, setSession, setTutorCache])

  return null
}
