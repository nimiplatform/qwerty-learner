import { findCustomWordbookByUrl, isCustomWordbookUrl } from '@/nimi/wordbooks'
import type { Word } from '@/typings'

function resolveDictionaryAssetUrl(url: string): string {
  if (typeof REACT_APP_DEPLOY_ENV !== 'undefined' && REACT_APP_DEPLOY_ENV === 'pages') {
    return '/qwerty-learner' + url
  }
  if (/^https?:\/\//i.test(url)) {
    return url
  }
  const base = import.meta.env?.BASE_URL ?? './'
  const normalizedPath = url.replace(/^\/+/, '')
  if (base === './' || base === '.') {
    return `./${normalizedPath}`
  }
  return `${base.replace(/\/+$/, '')}/${normalizedPath}`
}

export async function wordListFetcher(url: string): Promise<Word[]> {
  if (isCustomWordbookUrl(url)) {
    const wordbook = findCustomWordbookByUrl(url)
    return wordbook ? [...wordbook.words] : []
  }

  const response = await fetch(resolveDictionaryAssetUrl(url))
  const words: Word[] = await response.json()
  return words
}
