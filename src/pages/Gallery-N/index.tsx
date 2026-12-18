import DictionaryGroup from './CategoryDicts'
import DictRequest from './DictRequest'
import { LanguageTabSwitcher } from './LanguageTabSwitcher'
import Layout from '@/components/Layout'
import { isNimiDrawerOpen } from '@/nimi/keyboard-guard'
import { NimiTutorButton } from '@/nimi/NimiTutorButton'
import { activeCustomWordbooksAtom, syncCustomWordbooksRegistry } from '@/nimi/wordbooks'
import { dictionaries } from '@/resources/dictionary'
import { currentChapterAtom, currentDictIdAtom, currentDictInfoAtom, reviewModeInfoAtom } from '@/store'
import type { Dictionary, LanguageCategoryType } from '@/typings'
import groupBy, { groupByDictTags } from '@/utils/groupBy'
import * as ScrollArea from '@radix-ui/react-scroll-area'
import { useAtomValue, useSetAtom } from 'jotai'
import { createContext, useCallback, useEffect, useMemo } from 'react'
import { useHotkeys } from 'react-hotkeys-hook'
import { useNavigate } from 'react-router-dom'
import type { Updater } from 'use-immer'
import { useImmer } from 'use-immer'
import IconInfo from '~icons/ic/outline-info'
import IconX from '~icons/tabler/x'

export type GalleryState = {
  currentLanguageTab: LanguageCategoryType
}

const initialGalleryState: GalleryState = {
  currentLanguageTab: 'en',
}

export const GalleryContext = createContext<{
  state: GalleryState
  setState: Updater<GalleryState>
} | null>(null)

export default function GalleryPage() {
  const [galleryState, setGalleryState] = useImmer<GalleryState>(initialGalleryState)
  const navigate = useNavigate()
  const currentDictInfo = useAtomValue(currentDictInfoAtom)
  const activeCustomWordbooks = useAtomValue(activeCustomWordbooksAtom)
  const setCurrentDictId = useSetAtom(currentDictIdAtom)
  const setCurrentChapter = useSetAtom(currentChapterAtom)
  const setReviewModeInfo = useSetAtom(reviewModeInfoAtom)

  const { groupedByCategoryAndTag } = useMemo(() => {
    const currentLanguageCategoryDicts = dictionaries.filter((dict) => dict.languageCategory === galleryState.currentLanguageTab)
    const groupedByCategory = Object.entries(groupBy(currentLanguageCategoryDicts, (dict) => dict.category))
    const groupedByCategoryAndTag = groupedByCategory.map(
      ([category, dicts]) => [category, groupByDictTags(dicts)] as [string, Record<string, Dictionary[]>],
    )

    return {
      groupedByCategoryAndTag,
    }
  }, [galleryState.currentLanguageTab])

  const onBack = useCallback(() => {
    navigate('/')
  }, [navigate])

  useHotkeys(
    'enter,esc',
    () => {
      if (isNimiDrawerOpen()) return
      onBack()
    },
    { preventDefault: true },
  )

  useEffect(() => {
    if (currentDictInfo) {
      setGalleryState((state) => {
        state.currentLanguageTab = currentDictInfo.languageCategory
      })
    }
  }, [currentDictInfo, setGalleryState])

  return (
    <Layout>
      <GalleryContext.Provider value={{ state: galleryState, setState: setGalleryState }}>
        <div className="relative mb-auto mt-auto flex w-full flex-1 flex-col overflow-y-auto pl-20">
          <IconX className="absolute right-20 top-10 mr-2 h-7 w-7 cursor-pointer text-gray-400" onClick={onBack} />
          <div className="mt-20 flex w-full flex-1 flex-col items-center justify-center overflow-y-auto">
            <div className="flex h-full flex-col overflow-y-auto">
              <div className="flex h-20 w-full items-center justify-between pb-6 pr-20">
                <LanguageTabSwitcher />
                <div className="flex items-center gap-3">
                  <NimiTutorButton compact={false} tab="wordbook" label="AI 生成自定义词库" />
                  <DictRequest />
                </div>
              </div>
              <ScrollArea.Root className="flex-1 overflow-y-auto">
                <ScrollArea.Viewport className="h-full w-full ">
                  {activeCustomWordbooks.length > 0 && (
                    <div className="mb-10 mr-4 rounded-2xl border border-indigo-200/80 bg-indigo-50/40 p-5 dark:border-indigo-900/70 dark:bg-indigo-950/30">
                      <div className="mb-3 flex items-center justify-between">
                        <h2 className="text-lg font-bold text-indigo-700 dark:text-indigo-300">
                          AI 自定义词库 ({activeCustomWordbooks.length})
                        </h2>
                      </div>
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                        {activeCustomWordbooks.map((wb) => (
                          <button
                            key={wb.id}
                            type="button"
                            onClick={() => {
                              syncCustomWordbooksRegistry(activeCustomWordbooks)
                              setReviewModeInfo({ isReviewMode: false, reviewRecord: undefined })
                              setCurrentDictId(wb.id)
                              setCurrentChapter(0)
                              navigate('/')
                            }}
                            className={`flex flex-col items-start rounded-xl border p-4 text-left shadow-sm transition hover:border-indigo-400 hover:shadow dark:bg-gray-800 ${
                              currentDictInfo.id === wb.id
                                ? 'border-indigo-500 bg-white ring-2 ring-indigo-300/60 dark:border-indigo-400'
                                : 'border-gray-200 bg-white dark:border-gray-700'
                            }`}
                          >
                            <span className="font-semibold text-gray-900 dark:text-gray-100">{wb.name}</span>
                            <span className="mt-1 line-clamp-2 text-xs text-gray-500 dark:text-gray-400">{wb.description}</span>
                            <span className="mt-2 text-xs font-medium text-indigo-600 dark:text-indigo-300">
                              共 {wb.words.length} 词 · 点击立即练习
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="mr-4 flex flex-1 flex-col items-start justify-start gap-14 overflow-y-auto">
                    {groupedByCategoryAndTag.map(([category, groupeByTag]) => (
                      <DictionaryGroup key={category} groupedDictsByTag={groupeByTag} />
                    ))}
                  </div>
                  <div className="flex items-center justify-center pb-10 pt-[20rem] text-gray-500">
                    <IconInfo className="mr-1 h-5 w-5" />
                    <p className="mr-5 w-10/12 text-xs">
                      本项目的词典数据来自多个开源项目以及社区贡献者的无偿提供。我们深感感激并尊重每一位贡献者的知识产权。
                      这些数据仅供个人学习和研究使用，严禁用于任何商业目的。如果你是数据的版权所有者，并且认为我们的使用方式侵犯了你的权利，请通过网站底部的电子邮件与我们联系。一旦收到有效的版权投诉，我们将在最短的时间内删除相关内容或寻求必要的许可。
                      同时，我们也鼓励所有使用这些数据的人尊重版权所有者的权利，并且在使用这些数据时遵守所有相关的法律和规定。
                      请注意，虽然我们尽力确保所有数据的合法性和准确性，但我们不能对任何数据的准确性、完整性、合法性或可靠性做出任何保证。使用这些数据的风险完全由用户自己承担。
                    </p>
                  </div>
                </ScrollArea.Viewport>
                <ScrollArea.Scrollbar className="flex touch-none select-none bg-transparent " orientation="vertical"></ScrollArea.Scrollbar>
              </ScrollArea.Root>
              {/* todo: 增加导航 */}
              {/* <div className="mt-20 h-40 w-40 text-center ">
                <CategoryNavigation />
              </div> */}
            </div>
          </div>
        </div>
      </GalleryContext.Provider>
    </Layout>
  )
}
