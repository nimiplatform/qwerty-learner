import { describeBlockedResult } from './runtime'
import {
  applyErrorBookSnapshotToLocalDb,
  collectLocalErrorBookSnapshot,
  loadSnapshotFromNimiPc,
  saveSnapshotToNimiPc,
} from './storage-sync'
import {
  accountCustomWordbooksAtom,
  activeCustomWordbooksAtom,
  mergeWordbookLists,
  nimiLastSyncMetaAtom,
  nimiSessionAtom,
  syncCustomWordbooksRegistry,
} from './wordbooks'
import { useAtom, useAtomValue } from 'jotai'
import { useCallback, useEffect, useState } from 'react'

export interface NimiSyncCardProps {
  readonly compact?: boolean
}

export function NimiSyncCard({ compact = false }: NimiSyncCardProps) {
  const session = useAtomValue(nimiSessionAtom)
  const activeWordbooks = useAtomValue(activeCustomWordbooksAtom)
  const [accountWordbooks, setAccountWordbooks] = useAtom(accountCustomWordbooksAtom)
  const [lastSyncMeta, setLastSyncMeta] = useAtom(nimiLastSyncMetaAtom)

  const [localErrorCount, setLocalErrorCount] = useState<number | null>(null)
  const [busyAction, setBusyAction] = useState<'save' | 'load' | null>(null)
  const [statusMessage, setStatusMessage] = useState<{ kind: 'success' | 'info' | 'error'; text: string } | null>(null)

  const refreshLocalErrorCount = useCallback(async () => {
    try {
      const entries = await collectLocalErrorBookSnapshot()
      setLocalErrorCount(entries.length)
    } catch {
      setLocalErrorCount(null)
    }
  }, [])

  useEffect(() => {
    void refreshLocalErrorCount()
  }, [refreshLocalErrorCount])

  const handleSaveToPc = useCallback(async () => {
    setBusyAction('save')
    setStatusMessage(null)
    try {
      const wordbooksToSave = session.connected ? accountWordbooks : activeWordbooks
      const result = await saveSnapshotToNimiPc({ customWordbooks: wordbooksToSave })
      if (result.status === 'connection-required') {
        setStatusMessage({
          kind: 'info',
          text: describeBlockedResult(result.blocked, 'Nimi PC 同步保存'),
        })
        return
      }
      if (result.status === 'failed') {
        setStatusMessage({ kind: 'error', text: `同步保存失败：${result.message}` })
        return
      }
      setLastSyncMeta({
        updatedAt: result.meta.updatedAt,
        customWordbookCount: result.meta.customWordbookCount,
        errorRecordCount: result.meta.errorRecordCount,
        sizeBytes: result.meta.sizeBytes,
        status: 'synced',
      })
      setLocalErrorCount(result.meta.errorRecordCount)
      setStatusMessage({
        kind: 'success',
        text: `已保存至 Nimi PC（${result.meta.customWordbookCount} 个自定义词库，${result.meta.errorRecordCount} 条错题记录）。`,
      })
    } finally {
      setBusyAction(null)
    }
  }, [accountWordbooks, activeWordbooks, session.connected, setLastSyncMeta])

  const handleRestoreFromPc = useCallback(async () => {
    setBusyAction('load')
    setStatusMessage(null)
    try {
      const result = await loadSnapshotFromNimiPc()
      if (result.status === 'connection-required') {
        setStatusMessage({
          kind: 'info',
          text: describeBlockedResult(result.blocked, 'Nimi PC 同步恢复'),
        })
        return
      }
      if (result.status === 'empty') {
        setStatusMessage({ kind: 'info', text: '你的 Nimi PC 中暂无 Qwerty Learner 同步快照。' })
        return
      }
      if (result.status === 'failed') {
        setStatusMessage({ kind: 'error', text: `恢复失败：${result.message}` })
        return
      }

      const mergedWordbooks = mergeWordbookLists(accountWordbooks, result.snapshot.customWordbooks)
      setAccountWordbooks(mergedWordbooks)
      syncCustomWordbooksRegistry(mergedWordbooks)

      const insertedErrors = await applyErrorBookSnapshotToLocalDb(result.snapshot.errorRecords)
      await refreshLocalErrorCount()

      setLastSyncMeta({
        updatedAt: result.meta.updatedAt,
        customWordbookCount: result.meta.customWordbookCount,
        errorRecordCount: result.meta.errorRecordCount,
        sizeBytes: result.meta.sizeBytes,
        status: 'synced',
      })

      setStatusMessage({
        kind: 'success',
        text: `已从 Nimi PC 恢复 ${result.snapshot.customWordbooks.length} 个自定义词库，并导入 ${insertedErrors} 条新错题记录。`,
      })
    } finally {
      setBusyAction(null)
    }
  }, [accountWordbooks, refreshLocalErrorCount, setAccountWordbooks, setLastSyncMeta])

  const formattedTime = lastSyncMeta?.updatedAt ? new Date(lastSyncMeta.updatedAt).toLocaleString() : null

  return (
    <div
      className={`rounded-xl border border-indigo-100 bg-indigo-50/40 dark:border-gray-700 dark:bg-gray-800/70 ${
        compact ? 'p-4' : 'p-5'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-base font-semibold text-gray-800 dark:text-gray-100">Nimi PC 托管存储同步</h4>
          <p className="mt-1 text-xs leading-relaxed text-gray-600 dark:text-gray-300">
            {session.connected
              ? `当前已连接 Nimi PC${session.displayName ? `（${session.displayName}）` : ''}。自定义词库与错题本快照仅在点击下方按钮时显式写入或恢复。`
              : '当前处于访客预览模式，自定义词库与错题本仅保留在本地浏览器，未同步至 Nimi PC。'}
          </p>
        </div>
        <span
          className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${
            !session.connected
              ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200'
              : lastSyncMeta?.status === 'synced'
              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200'
              : 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/50 dark:text-indigo-200'
          }`}
        >
          {!session.connected ? '未同步（访客）' : lastSyncMeta?.status === 'synced' ? '已确认同步' : '待手动同步'}
        </span>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2.5 text-xs">
        <div className="rounded-lg bg-white/90 px-3 py-2 dark:bg-gray-900/70">
          <div className="text-gray-500 dark:text-gray-400">当前自定义词库</div>
          <div className="mt-0.5 text-sm font-semibold text-gray-800 dark:text-gray-100">{activeWordbooks.length} 个</div>
        </div>
        <div className="rounded-lg bg-white/90 px-3 py-2 dark:bg-gray-900/70">
          <div className="text-gray-500 dark:text-gray-400">本地错题记录</div>
          <div className="mt-0.5 text-sm font-semibold text-gray-800 dark:text-gray-100">
            {localErrorCount === null ? '—' : `${localErrorCount} 条`}
          </div>
        </div>
      </div>

      {formattedTime && (
        <p className="mt-2.5 text-xs text-gray-500 dark:text-gray-400">
          上次 Nimi PC 同步：{formattedTime}（{lastSyncMeta?.customWordbookCount ?? 0} 个词库 / {lastSyncMeta?.errorRecordCount ?? 0}{' '}
          条错题）
        </p>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void handleSaveToPc()}
          disabled={busyAction !== null}
          className="rounded-lg bg-indigo-500 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-indigo-600 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busyAction === 'save' ? '正在保存到 Nimi PC...' : '保存快照到 Nimi PC'}
        </button>
        <button
          type="button"
          onClick={() => void handleRestoreFromPc()}
          disabled={busyAction !== null}
          className="rounded-lg border border-indigo-200 bg-white px-3.5 py-2 text-xs font-medium text-indigo-600 transition hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-gray-900 dark:text-indigo-300 dark:hover:bg-gray-800"
        >
          {busyAction === 'load' ? '正在从 Nimi PC 恢复...' : '从 Nimi PC 恢复快照'}
        </button>
      </div>

      {statusMessage && (
        <div
          className={`mt-3 rounded-lg px-3 py-2 text-xs leading-relaxed ${
            statusMessage.kind === 'success'
              ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-200'
              : statusMessage.kind === 'error'
              ? 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-200'
              : 'bg-blue-50 text-blue-800 dark:bg-blue-950/60 dark:text-blue-200'
          }`}
        >
          {statusMessage.text}
        </div>
      )}
    </div>
  )
}
