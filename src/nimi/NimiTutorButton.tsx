import type { NimiDrawerTab, NimiTutorWordTarget } from './types'
import { nimiTutorDrawerAtom } from './wordbooks'
import { TypingContext, TypingStateActionType } from '@/pages/Typing/store'
import { currentDictInfoAtom } from '@/store'
import { useAtomValue, useSetAtom } from 'jotai'
import { useContext } from 'react'
import IconSparkles from '~icons/tabler/sparkles'

export interface NimiTutorButtonProps {
  readonly tab?: NimiDrawerTab
  readonly targetWord?: NimiTutorWordTarget | null
  readonly label?: string
  readonly compact?: boolean
}

/**
 * Toolbar / inline action trigger for the Nimi AI Vocabulary Tutor & Custom
 * Wordbook drawer. Intentionally shows NO connection status badge (owned solely
 * by `<nimi-shell>` edge handle).
 */
export function NimiTutorButton({ tab = 'tutor', targetWord, label, compact = true }: NimiTutorButtonProps) {
  const setDrawer = useSetAtom(nimiTutorDrawerAtom)
  const typingContext = useContext(TypingContext)
  const currentDict = useAtomValue(currentDictInfoAtom)

  const handleOpen = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    typingContext?.dispatch({ type: TypingStateActionType.SET_IS_TYPING, payload: false })

    const activeWord =
      targetWord ??
      (() => {
        const word = typingContext?.state.chapterData.words[typingContext.state.chapterData.index]
        if (!word) return null
        return {
          name: word.name,
          trans: word.trans,
          usphone: word.usphone,
          ukphone: word.ukphone,
          dictName: currentDict.name,
          language: currentDict.language,
        }
      })()

    setDrawer({
      open: true,
      tab,
      targetWord: activeWord,
    })
  }

  if (!compact) {
    return (
      <button
        type="button"
        onClick={handleOpen}
        className="flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-600 focus:outline-none"
      >
        <IconSparkles className="h-4 w-4" />
        <span>{label ?? 'AI 精讲'}</span>
      </button>
    )
  }

  return (
    <button
      type="button"
      onClick={handleOpen}
      aria-label="打开 Nimi AI 词汇私教与自定义词库"
      className="flex items-center gap-1 rounded-lg bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-600 transition-colors duration-200 hover:bg-indigo-500 hover:text-white focus:outline-none dark:bg-indigo-950/70 dark:text-indigo-300 dark:hover:bg-indigo-500 dark:hover:text-white"
    >
      <IconSparkles className="h-4 w-4" />
      <span>{label ?? 'AI 私教'}</span>
    </button>
  )
}
