import { extractExampleSentences, generateCustomWordbook, streamWordExplanation } from './ai-tutor'
import { setNimiDrawerOpenFlag } from './keyboard-guard'
import { importVocabularyFromLute } from './lute-integration'
import { NimiSyncCard } from './NimiSyncCard'
import { isDesktopCarrier } from './runtime'
import { stopActiveNimiSpeechPlayback, synthesizeAndPlayNimiSpeech } from './tts'
import type { CustomWordbook, NimiDrawerTab, NimiTutorMode, NimiTutorWordTarget } from './types'
import {
  accountCustomWordbooksAtom,
  activeCustomWordbooksAtom,
  guestCustomWordbooksAtom,
  mergeWordbookLists,
  nimiLastSyncMetaAtom,
  nimiSessionAtom,
  nimiTutorCacheAtom,
  nimiTutorDrawerAtom,
  syncCustomWordbooksRegistry,
} from './wordbooks'
import { currentChapterAtom, currentDictIdAtom, reviewModeInfoAtom } from '@/store'
import type { LanguageType } from '@/typings'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import IconBook from '~icons/tabler/book-2'
import IconCloud from '~icons/tabler/cloud'
import IconPlayerPlay from '~icons/tabler/player-play'
import IconPlayerStop from '~icons/tabler/player-stop'
import IconSparkles from '~icons/tabler/sparkles'
import IconTrash from '~icons/tabler/trash'
import IconVolume from '~icons/tabler/volume'
import IconX from '~icons/tabler/x'

export interface NimiTutorDrawerProps {
  readonly fallbackWord?: NimiTutorWordTarget | null
}

function renderTutorMarkdown(text: string) {
  const lines = text.split(/\r?\n/)
  return lines.map((rawLine, index) => {
    const line = rawLine.trim()
    if (!line) return <div key={index} className="h-2" />
    if (line.startsWith('### ')) {
      return (
        <h5 key={index} className="mt-3 text-sm font-semibold text-indigo-600 dark:text-indigo-300">
          {line.slice(4)}
        </h5>
      )
    }
    if (line.startsWith('## ')) {
      return (
        <h4 key={index} className="mt-3 text-base font-semibold text-gray-900 dark:text-gray-100">
          {line.slice(3)}
        </h4>
      )
    }
    const parts = line.split(/(\*\*[^*]+\*\*)/g)
    return (
      <p key={index} className="text-sm leading-relaxed text-gray-700 dark:text-gray-200">
        {parts.map((part, pIdx) =>
          part.startsWith('**') && part.endsWith('**') ? (
            <strong key={pIdx} className="font-semibold text-gray-900 dark:text-white">
              {part.slice(2, -2)}
            </strong>
          ) : (
            <span key={pIdx}>{part}</span>
          ),
        )}
      </p>
    )
  })
}

export function NimiTutorDrawer({ fallbackWord }: NimiTutorDrawerProps) {
  const [drawerState, setDrawerState] = useAtom(nimiTutorDrawerAtom)
  const session = useAtomValue(nimiSessionAtom)
  const [guestWordbooks, setGuestWordbooks] = useAtom(guestCustomWordbooksAtom)
  const [accountWordbooks, setAccountWordbooks] = useAtom(accountCustomWordbooksAtom)
  const activeWordbooks = useAtomValue(activeCustomWordbooksAtom)
  const [tutorCache, setTutorCache] = useAtom(nimiTutorCacheAtom)
  const setLastSyncMeta = useSetAtom(nimiLastSyncMetaAtom)
  const [currentDictId, setCurrentDictId] = useAtom(currentDictIdAtom)
  const setCurrentChapter = useSetAtom(currentChapterAtom)
  const setReviewModeInfo = useSetAtom(reviewModeInfoAtom)
  const navigate = useNavigate()

  const activeWord = drawerState.targetWord ?? fallbackWord ?? null
  const [tutorMode, setTutorMode] = useState<NimiTutorMode>('comprehensive')
  const [tutorText, setTutorText] = useState('')
  const [tutorBusy, setTutorBusy] = useState(false)
  const [tutorNotice, setTutorNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null)
  const tutorAbortRef = useRef<AbortController | null>(null)

  const [speakingText, setSpeakingText] = useState<string | null>(null)
  const speechAbortRef = useRef<AbortController | null>(null)

  const [topicInput, setTopicInput] = useState('')
  const [customTitle, setCustomTitle] = useState('')
  const [wordCount, setWordCount] = useState(15)
  const [wordbookLang, setWordbookLang] = useState<LanguageType>('en')
  const [genBusy, setGenBusy] = useState(false)
  const [luteImportBusy, setLuteImportBusy] = useState(false)
  const [genPreviewChars, setGenPreviewChars] = useState(0)
  const [genNotice, setGenNotice] = useState<{ kind: 'success' | 'info' | 'error'; text: string } | null>(null)
  const [expandedWordbookId, setExpandedWordbookId] = useState<string | null>(null)
  const genAbortRef = useRef<AbortController | null>(null)
  const canImportFromLute = useMemo(() => {
    void session.shellReady
    return isDesktopCarrier()
  }, [session.shellReady])

  useEffect(() => {
    setNimiDrawerOpenFlag(drawerState.open)
    return () => {
      setNimiDrawerOpenFlag(false)
    }
  }, [drawerState.open])

  const closeDrawer = useCallback(() => {
    setDrawerState((prev) => ({ ...prev, open: false }))
  }, [setDrawerState])

  useEffect(() => {
    if (!drawerState.open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // Do not close if focus is currently inside <nimi-shell> (Nimi Center).
      if (document.activeElement?.tagName.toUpperCase() === 'NIMI-SHELL') return
      closeDrawer()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [closeDrawer, drawerState.open])

  const cacheKey = activeWord ? `${activeWord.name.toLowerCase()}::${tutorMode}` : ''

  useEffect(() => {
    if (!cacheKey) {
      setTutorText('')
      return
    }
    setTutorText(tutorCache[cacheKey] ?? '')
    setTutorNotice(null)
  }, [cacheKey, tutorCache])

  const setActiveTab = useCallback(
    (tab: NimiDrawerTab) => {
      setDrawerState((prev) => ({ ...prev, tab }))
    },
    [setDrawerState],
  )

  const cancelTutorStream = useCallback(() => {
    tutorAbortRef.current?.abort()
    tutorAbortRef.current = null
    setTutorBusy(false)
  }, [])

  const runTutorExplanation = useCallback(
    async (mode: NimiTutorMode) => {
      if (!activeWord) return
      tutorAbortRef.current?.abort()
      const controller = new AbortController()
      tutorAbortRef.current = controller
      setTutorMode(mode)
      setTutorBusy(true)
      setTutorNotice(null)
      setTutorText('')

      const result = await streamWordExplanation({
        target: activeWord,
        mode,
        signal: controller.signal,
        onDelta: (_delta, accumulated) => {
          setTutorText(accumulated)
        },
      })

      if (tutorAbortRef.current === controller) {
        tutorAbortRef.current = null
      }
      setTutorBusy(false)

      if (result.status === 'completed') {
        setTutorText(result.text)
        const key = `${activeWord.name.toLowerCase()}::${mode}`
        setTutorCache((prev) => ({ ...prev, [key]: result.text }))
      } else if (result.status === 'connection-required') {
        return
      } else if (result.status === 'cancelled') {
        if (result.partialText) {
          setTutorText(result.partialText)
        }
        setTutorNotice({ kind: 'info', text: '已停止生成。' })
      } else {
        setTutorNotice({ kind: 'error', text: result.message })
      }
    },
    [activeWord, setTutorCache],
  )

  const handlePlayNimiSpeech = useCallback(
    async (text: string, language?: string) => {
      if (speakingText === text) {
        speechAbortRef.current?.abort()
        speechAbortRef.current = null
        stopActiveNimiSpeechPlayback()
        setSpeakingText(null)
        return
      }
      speechAbortRef.current?.abort()
      const controller = new AbortController()
      speechAbortRef.current = controller
      setSpeakingText(text)
      setTutorNotice(null)

      const result = await synthesizeAndPlayNimiSpeech({
        text,
        language: language ?? activeWord?.language ?? 'en',
        signal: controller.signal,
      })

      if (speechAbortRef.current === controller) {
        speechAbortRef.current = null
      }
      setSpeakingText(null)

      if (result.status === 'connection-required') {
        return
      } else if (result.status === 'failed') {
        setTutorNotice({ kind: 'error', text: `语音合成失败：${result.message}` })
      }
    },
    [activeWord?.language, speakingText],
  )

  const handleGenerateWordbook = useCallback(async () => {
    if (!topicInput.trim()) {
      setGenNotice({ kind: 'error', text: '请输入主题关键词或粘贴一段学习文本。' })
      return
    }
    genAbortRef.current?.abort()
    const controller = new AbortController()
    genAbortRef.current = controller
    setGenBusy(true)
    setGenPreviewChars(0)
    setGenNotice(null)

    const result = await generateCustomWordbook({
      promptOrText: topicInput,
      title: customTitle.trim() || undefined,
      wordCount,
      language: wordbookLang,
      signal: controller.signal,
      onDelta: (_delta, acc) => setGenPreviewChars(acc.length),
    })

    if (genAbortRef.current === controller) {
      genAbortRef.current = null
    }
    setGenBusy(false)

    if (result.status === 'connection-required') {
      return
    }
    if (result.status === 'cancelled') {
      setGenNotice({ kind: 'info', text: '已取消词库生成。' })
      return
    }
    if (result.status === 'failed') {
      setGenNotice({ kind: 'error', text: result.message })
      return
    }

    const wb = result.wordbook
    if (session.connected) {
      const next = mergeWordbookLists(accountWordbooks, [wb])
      setAccountWordbooks(next)
      setLastSyncMeta((prev) => (prev ? { ...prev, status: 'unsaved' } : null))
    } else {
      const next = mergeWordbookLists(guestWordbooks, [wb])
      setGuestWordbooks(next)
    }

    setExpandedWordbookId(wb.id)
    setGenNotice({
      kind: 'success',
      text: `已生成「${wb.name}」（共 ${wb.words.length} 词），点击「立即练习」即可进入打字训练！`,
    })
  }, [
    accountWordbooks,
    customTitle,
    guestWordbooks,
    session.connected,
    setAccountWordbooks,
    setGuestWordbooks,
    setLastSyncMeta,
    topicInput,
    wordCount,
    wordbookLang,
  ])

  const cancelWordbookGen = useCallback(() => {
    genAbortRef.current?.abort()
    genAbortRef.current = null
    setGenBusy(false)
  }, [])

  const handleImportFromLute = useCallback(async () => {
    setLuteImportBusy(true)
    setGenNotice(null)
    const outcome = await importVocabularyFromLute({ limit: 50 })
    setLuteImportBusy(false)

    if (outcome.status === 'connection-required') {
      return
    }
    if (outcome.status !== 'completed') {
      setGenNotice({
        kind: outcome.status === 'failed' ? 'error' : 'info',
        text: outcome.message,
      })
      return
    }

    const wb = outcome.wordbook
    const nextList = session.connected
      ? mergeWordbookLists(accountWordbooks, [wb])
      : mergeWordbookLists(guestWordbooks, [wb])
    if (session.connected) {
      setAccountWordbooks(nextList)
      setLastSyncMeta((prev) => (prev ? { ...prev, status: 'unsaved' } : null))
    } else {
      setGuestWordbooks(nextList)
    }
    setExpandedWordbookId(wb.id)
    setGenNotice({
      kind: 'success',
      text: `已从 LUTE v3 导入「${wb.name}」（共 ${wb.words.length} 词），点击「立即练习」即可进入打字训练！`,
    })
  }, [accountWordbooks, guestWordbooks, session.connected, setAccountWordbooks, setGuestWordbooks, setLastSyncMeta])

  const startPracticingWordbook = useCallback(
    (wb: CustomWordbook) => {
      syncCustomWordbooksRegistry(activeWordbooks)
      setReviewModeInfo({ isReviewMode: false, reviewRecord: undefined })
      setCurrentDictId(wb.id)
      setCurrentChapter(0)
      closeDrawer()
      navigate('/')
    },
    [activeWordbooks, closeDrawer, navigate, setCurrentChapter, setCurrentDictId, setReviewModeInfo],
  )

  const handleDeleteWordbook = useCallback(
    (id: string) => {
      if (accountWordbooks.some((wb) => wb.id === id)) {
        setAccountWordbooks(accountWordbooks.filter((wb) => wb.id !== id))
        setLastSyncMeta((prev) => (prev ? { ...prev, status: 'unsaved' } : null))
      }
      if (guestWordbooks.some((wb) => wb.id === id)) {
        setGuestWordbooks(guestWordbooks.filter((wb) => wb.id !== id))
      }
      if (currentDictId === id) {
        setCurrentDictId('cet4')
        setCurrentChapter(0)
      }
    },
    [
      accountWordbooks,
      currentDictId,
      guestWordbooks,
      setAccountWordbooks,
      setCurrentChapter,
      setCurrentDictId,
      setGuestWordbooks,
      setLastSyncMeta,
    ],
  )

  const exampleSentences = useMemo(() => extractExampleSentences(tutorText), [tutorText])

  if (!drawerState.open) {
    return null
  }

  return (
    <div className="fixed inset-0 z-30 flex justify-end">
      <div
        className="fixed inset-0 bg-black/25 backdrop-blur-[1px] transition-opacity"
        onClick={closeDrawer}
        aria-hidden="true"
      />
      <aside
        role="complementary"
        aria-label="Nimi AI 词汇私教与词库"
        className="relative z-10 flex h-full w-[28rem] max-w-[92vw] flex-col border-l border-gray-200 bg-stone-50 shadow-2xl dark:border-gray-800 dark:bg-gray-900"
      >
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-4 dark:border-gray-800">
          <div className="flex items-center gap-2">
            <IconSparkles className="h-5 w-5 text-indigo-500" />
            <h3 className="text-base font-semibold text-gray-900 dark:text-gray-50">Nimi AI 词汇私教与词库</h3>
          </div>
          <button
            type="button"
            onClick={closeDrawer}
            aria-label="关闭 Nimi AI 抽屉"
            className="rounded-lg p-1 text-gray-400 transition hover:bg-gray-200/70 hover:text-gray-700 dark:hover:bg-gray-800 dark:hover:text-gray-200"
          >
            <IconX className="h-5 w-5" />
          </button>
        </div>

        {/* Native Nimi Model Pills for declared ai_slots */}
        <div className="flex flex-wrap items-center gap-2 border-b border-gray-200/80 bg-white/70 px-5 py-2.5 dark:border-gray-800 dark:bg-gray-900/60">
          <div className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
            <span>私教模型</span>
            <nimi-model-pill slot-id="tutor" />
          </div>
          <div className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
            <span>语音朗读</span>
            <nimi-model-pill slot-id="speech" />
          </div>
        </div>

        {/* Navigation tabs */}
        <div className="grid grid-cols-3 gap-1 border-b border-gray-200 bg-gray-100/70 p-1.5 dark:border-gray-800 dark:bg-gray-800/60">
          {(
            [
              { id: 'tutor', label: '单词精讲', icon: IconSparkles },
              { id: 'wordbook', label: 'AI 词库', icon: IconBook },
              { id: 'sync', label: 'PC 同步', icon: IconCloud },
            ] as const
          ).map(({ id, label, icon: Icon }) => {
            const active = drawerState.tab === id
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-medium transition ${
                  active
                    ? 'bg-white text-indigo-600 shadow-sm dark:bg-gray-900 dark:text-indigo-300'
                    : 'text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100'
                }`}
              >
                <Icon className="h-4 w-4" />
                <span>{label}</span>
              </button>
            )
          })}
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {drawerState.tab === 'tutor' && (
            <div className="space-y-4">
              {activeWord ? (
                <>
                  <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="break-words font-mono text-2xl font-bold text-indigo-600 dark:text-indigo-300">
                          {activeWord.name}
                        </div>
                        {(activeWord.usphone || activeWord.ukphone) && (
                          <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                            {activeWord.usphone ? `US /${activeWord.usphone}/` : ''}
                            {activeWord.usphone && activeWord.ukphone ? '  ·  ' : ''}
                            {activeWord.ukphone ? `UK /${activeWord.ukphone}/` : ''}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handlePlayNimiSpeech(activeWord.name, activeWord.language)}
                        className="flex shrink-0 items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-medium text-indigo-600 transition hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
                        title="使用 Nimi AI 语音槽位朗读该单词"
                      >
                        {speakingText === activeWord.name ? (
                          <>
                            <IconPlayerStop className="h-3.5 w-3.5" />
                            <span>停止</span>
                          </>
                        ) : (
                          <>
                            <IconVolume className="h-3.5 w-3.5" />
                            <span>Nimi 朗读</span>
                          </>
                        )}
                      </button>
                    </div>
                    {activeWord.trans.length > 0 && (
                      <p className="mt-2 text-sm text-gray-700 dark:text-gray-200">{activeWord.trans.join('；')}</p>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        { mode: 'comprehensive', label: 'AI 综合精讲' },
                        { mode: 'examples', label: '地道例句' },
                        { mode: 'etymology', label: '词根与助记' },
                        { mode: 'confusing', label: '易混词辨析' },
                      ] as const
                    ).map(({ mode, label }) => (
                      <button
                        key={mode}
                        type="button"
                        disabled={tutorBusy}
                        onClick={() => void runTutorExplanation(mode)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
                          tutorMode === mode
                            ? 'bg-indigo-500 text-white hover:bg-indigo-600'
                            : 'border border-gray-200 bg-white text-gray-700 hover:border-indigo-300 hover:text-indigo-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                    {tutorBusy && (
                      <button
                        type="button"
                        onClick={cancelTutorStream}
                        className="flex items-center gap-1 rounded-lg bg-rose-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-rose-600"
                      >
                        <IconPlayerStop className="h-3.5 w-3.5" />
                        <span>取消生成</span>
                      </button>
                    )}
                  </div>

                  {tutorNotice && (
                    <div
                      className={`rounded-lg px-3.5 py-2.5 text-xs leading-relaxed ${
                        tutorNotice.kind === 'error'
                          ? 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-200'
                          : 'bg-blue-50 text-blue-800 dark:bg-blue-950/60 dark:text-blue-200'
                      }`}
                    >
                      {tutorNotice.text}
                    </div>
                  )}

                  {tutorText ? (
                    <div className="space-y-3 rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800">
                      <div className="space-y-1">{renderTutorMarkdown(tutorText)}</div>
                      {tutorBusy && (
                        <div className="text-xs text-indigo-500 dark:text-indigo-300">正在流式生成中...</div>
                      )}
                      {exampleSentences.length > 0 && !tutorBusy && (
                        <div className="border-t border-gray-100 pt-3 dark:border-gray-700">
                          <div className="mb-2 text-xs font-medium text-gray-500 dark:text-gray-400">
                            例句 Nimi AI 朗读（可选语音槽位）
                          </div>
                          <div className="space-y-1.5">
                            {exampleSentences.map((sentence, idx) => (
                              <button
                                key={idx}
                                type="button"
                                onClick={() => void handlePlayNimiSpeech(sentence, activeWord.language)}
                                className="flex w-full items-center justify-between gap-2 rounded-lg bg-stone-50 px-2.5 py-1.5 text-left text-xs text-gray-700 transition hover:bg-indigo-50 hover:text-indigo-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-indigo-950/50"
                              >
                                <span className="line-clamp-2">{sentence}</span>
                                <span className="shrink-0 text-indigo-500">
                                  {speakingText === sentence ? <IconPlayerStop className="h-4 w-4" /> : <IconVolume className="h-4 w-4" />}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="rounded-xl border border-dashed border-gray-300 bg-white/60 p-5 text-center text-xs text-gray-500 dark:border-gray-700 dark:bg-gray-800/40 dark:text-gray-400">
                      点击上方按钮即可通过你的 Nimi PC 流式获取「{activeWord.name}」的语境例句、词根助记与易混词辨析。
                    </div>
                  )}
                </>
              ) : (
                <div className="rounded-xl border border-dashed border-gray-300 bg-white/60 p-6 text-center text-sm text-gray-500 dark:border-gray-700 dark:bg-gray-800/40 dark:text-gray-400">
                  请先在打字练习界面加载词库，或在错题本中点击任意单词详情即可唤起 AI 精讲。
                </div>
              )}
            </div>
          )}

          {drawerState.tab === 'wordbook' && (
            <div className="space-y-4">
              <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800">
                <h4 className="text-sm font-semibold text-gray-800 dark:text-gray-100">从主题或文章生成自定义词库</h4>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  输入任意主题（如“前端面试高频词”“气候变化雅思核心词”）或直接粘贴英文文章，AI 将提取结构化词表并可立即打字练习。
                </p>

                <div className="mt-3 space-y-2.5">
                  <input
                    type="text"
                    value={customTitle}
                    onChange={(e) => setCustomTitle(e.target.value)}
                    placeholder="词库名称（可选，留空由 AI 自动命名）"
                    className="w-full rounded-lg border border-gray-200 bg-stone-50 px-3 py-2 text-xs text-gray-800 focus:border-indigo-400 focus:outline-none dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
                  />
                  <textarea
                    rows={4}
                    value={topicInput}
                    onChange={(e) => setTopicInput(e.target.value)}
                    placeholder="输入学习主题，或粘贴英文文章/技术文档段落..."
                    className="w-full resize-y rounded-lg border border-gray-200 bg-stone-50 px-3 py-2 text-xs leading-relaxed text-gray-800 focus:border-indigo-400 focus:outline-none dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
                  />

                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1 text-xs text-gray-600 dark:text-gray-300">
                      <span>词汇数量</span>
                      <select
                        value={wordCount}
                        onChange={(e) => setWordCount(Number(e.target.value))}
                        className="rounded-lg border border-gray-200 bg-stone-50 px-2.5 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900"
                      >
                        <option value={10}>10 词</option>
                        <option value={15}>15 词</option>
                        <option value={20}>20 词</option>
                        <option value={30}>30 词</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-gray-600 dark:text-gray-300">
                      <span>词库类型</span>
                      <select
                        value={wordbookLang}
                        onChange={(e) => setWordbookLang(e.target.value as LanguageType)}
                        className="rounded-lg border border-gray-200 bg-stone-50 px-2.5 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900"
                      >
                        <option value="en">英语词汇</option>
                        <option value="code">编程 / 技术术语</option>
                        <option value="de">德语词汇</option>
                        <option value="romaji">日语（罗马音）</option>
                      </select>
                    </label>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={genBusy}
                      onClick={() => void handleGenerateWordbook()}
                      className="flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-indigo-600 disabled:opacity-50"
                    >
                      <IconSparkles className="h-4 w-4" />
                      <span>{genBusy ? `正在生成 (${genPreviewChars} 字符)...` : 'AI 生成自定义词库'}</span>
                    </button>
                    {genBusy && (
                      <button
                        type="button"
                        onClick={cancelWordbookGen}
                        className="rounded-lg bg-rose-500 px-3 py-2 text-xs font-medium text-white hover:bg-rose-600"
                      >
                        取消
                      </button>
                    )}
                  </div>
                </div>

                {genNotice && (
                  <div
                    className={`mt-3 rounded-lg px-3 py-2 text-xs leading-relaxed ${
                      genNotice.kind === 'success'
                        ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-200'
                        : genNotice.kind === 'error'
                        ? 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-200'
                        : 'bg-blue-50 text-blue-800 dark:bg-blue-950/60 dark:text-blue-200'
                    }`}
                  >
                    {genNotice.text}
                  </div>
                )}
              </div>

              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                    自定义词库 ({activeWordbooks.length})
                  </h4>
                  {canImportFromLute && (
                    <button
                      type="button"
                      data-testid="qwerty-import-lute-btn"
                      disabled={luteImportBusy}
                      onClick={() => void handleImportFromLute()}
                      className="flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300"
                    >
                      <IconBook className="h-3.5 w-3.5" />
                      <span>{luteImportBusy ? '正在导入...' : '从 LUTE v3 导入生词'}</span>
                    </button>
                  )}
                </div>

                {activeWordbooks.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-gray-300 p-4 text-center text-xs text-gray-500 dark:border-gray-700 dark:text-gray-400">
                    还没有自定义词库。试试在上方输入主题或粘贴段落生成第一份专属词表。
                  </div>
                ) : (
                  activeWordbooks.map((wb) => {
                    const expanded = expandedWordbookId === wb.id
                    const isCurrent = currentDictId === wb.id
                    return (
                      <div
                        key={wb.id}
                        className={`rounded-xl border bg-white p-3.5 shadow-sm transition dark:bg-gray-800 ${
                          isCurrent ? 'border-indigo-400 dark:border-indigo-500' : 'border-gray-200 dark:border-gray-700'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-sm font-semibold text-gray-800 dark:text-gray-100">{wb.name}</span>
                              {isCurrent && (
                                <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-900 dark:text-indigo-200">
                                  练习中
                                </span>
                              )}
                            </div>
                            <p className="mt-0.5 line-clamp-2 text-xs text-gray-500 dark:text-gray-400">
                              {wb.description} · {wb.words.length} 词
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleDeleteWordbook(wb.id)}
                            title="删除词库"
                            className="rounded p-1 text-gray-400 transition hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-950/50"
                          >
                            <IconTrash className="h-4 w-4" />
                          </button>
                        </div>

                        <div className="mt-2.5 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => startPracticingWordbook(wb)}
                            className="flex items-center gap-1 rounded-lg bg-indigo-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-600"
                          >
                            <IconPlayerPlay className="h-3.5 w-3.5" />
                            <span>立即练习</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setExpandedWordbookId(expanded ? null : wb.id)}
                            className="rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs text-gray-600 transition hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-700"
                          >
                            {expanded ? '收起词表' : '预览词表'}
                          </button>
                        </div>

                        {expanded && (
                          <ul className="mt-3 max-h-48 space-y-1.5 overflow-y-auto border-t border-gray-100 pt-2.5 text-xs dark:border-gray-700">
                            {wb.words.map((word) => (
                              <li key={word.name} className="flex items-baseline justify-between gap-2">
                                <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-300">{word.name}</span>
                                <span className="truncate text-gray-600 dark:text-gray-300">{word.trans.join('；')}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            </div>
          )}

          {drawerState.tab === 'sync' && <NimiSyncCard />}
        </div>
      </aside>
    </div>
  )
}
