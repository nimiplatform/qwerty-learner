import type { LanguageCategoryType, LanguageType, Word } from '@/typings'
import type { NimiShellSlotState } from '@nimiplatform/app-shell'

export const CUSTOM_WORDBOOK_ID_PREFIX = 'nimi-custom:'
export const CUSTOM_WORDBOOK_URL_PREFIX = 'nimi-custom:'

export type NimiTutorMode = 'comprehensive' | 'etymology' | 'confusing' | 'examples'

export interface CustomWordbook {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly language: LanguageType
  readonly languageCategory: LanguageCategoryType
  readonly sourceTopic?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly words: Word[]
}

export interface ErrorBookSnapshotEntry {
  readonly word: string
  readonly dict: string
  readonly chapter: number | null
  readonly timeStamp: number
  readonly timing: number[]
  readonly wrongCount: number
  readonly mistakes: Record<number, string[]>
}

export interface NimiSyncSnapshotV1 {
  readonly format: 'qwerty-learner.nimi-sync/v1'
  readonly updatedAt: string
  readonly customWordbooks: CustomWordbook[]
  readonly errorRecords: ErrorBookSnapshotEntry[]
}

export interface NimiSyncMetaV1 {
  readonly format: 'qwerty-learner.nimi-sync-meta/v1'
  readonly updatedAt: string
  readonly storageKind: 'json' | 'asset'
  readonly snapshotPath: string
  readonly customWordbookCount: number
  readonly errorRecordCount: number
  readonly sizeBytes: number
}

export interface NimiSessionViewState {
  readonly shellReady: boolean
  readonly connected: boolean
  readonly revoked: boolean
  readonly viewKey: string | null
  readonly displayName: string | null
  readonly tutorSlot: NimiShellSlotState | null
  readonly speechSlot: NimiShellSlotState | null
  readonly tutorSlotReady: boolean
  readonly speechSlotReady: boolean
}

export interface NimiTutorWordTarget {
  readonly name: string
  readonly trans: string[]
  readonly usphone?: string
  readonly ukphone?: string
  readonly dictName?: string
  readonly language?: LanguageType
}

export type NimiDrawerTab = 'tutor' | 'wordbook' | 'sync'

export interface NimiTutorDrawerState {
  readonly open: boolean
  readonly tab: NimiDrawerTab
  readonly targetWord: NimiTutorWordTarget | null
}
