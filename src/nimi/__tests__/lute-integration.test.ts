import { buildWordbookFromLutePayload, importVocabularyFromLute, LUTE_LIST_LEARNING_TERMS_OP, LUTE_VOCABULARY_INTEGRATION_ID } from '../lute-integration'
import { resolveDictionaryById } from '../wordbooks'
import { describe, expect, it, vi } from 'vitest'

describe('Qwerty Learner LUTE v3 integration consumer', () => {
  it('builds a QWERTY-typable custom wordbook preserving accented spellings in translations', () => {
    const wb = buildWordbookFromLutePayload({
      languageId: 'es',
      languageName: 'Spanish',
      activeBookTitle: 'Un café en Madrid',
      terms: [
        {
          id: 'es:estación',
          text: 'estación',
          translation: 'station / season',
          pronunciation: 'es-ta-SYON',
          languageId: 'es',
          languageName: 'Spanish',
          status: 2,
        },
        {
          id: 'es:cuaderno',
          text: 'cuaderno',
          translation: 'notebook',
          languageId: 'es',
          languageName: 'Spanish',
          status: 1,
        },
      ],
    })

    expect(wb).not.toBeNull()
    expect(wb?.id).toBe('nimi-custom:lute-es')
    expect(wb?.words[0]?.name).toBe('estacion')
    expect(wb?.words[0]?.trans[0]).toContain('estación')
    expect(wb?.words[1]?.name).toBe('cuaderno')
  })

  it('guards LUTE v3 cross-app import cleanly on Web carrier without prompting Nimi Runtime', async () => {
    const requireRuntimeFn = vi.fn()
    const outcome = await importVocabularyFromLute({
      desktopCarrier: false,
      requireRuntimeFn,
    })

    expect(outcome.status).toBe('provider-unavailable')
    expect(requireRuntimeFn).not.toHaveBeenCalled()
    // Built-in dictionaries remain completely independent and available offline.
    expect(resolveDictionaryById('cet4')?.id).toBe('cet4')
  })

  it('returns provider-unavailable gracefully on Desktop when LUTE v3 is absent while built-in dictionaries keep working', async () => {
    const controller = new AbortController()
    const outcome = await importVocabularyFromLute({
      desktopCarrier: true,
      requireRuntimeFn: async () =>
        ({
          ok: true,
          scope: {
            signal: controller.signal,
            client: {
              integration: {
                listCatalog: async () => [],
              },
            },
          },
        } as never),
    })

    expect(outcome.status).toBe('provider-unavailable')
    expect(resolveDictionaryById('cet4')?.name).toBeTruthy()
  })

  it('imports vocabulary via Nimi Runtime integration.consume on Desktop when LUTE v3 is online and permitted', async () => {
    const controller = new AbortController()
    const invoke = vi.fn(async () => ({
      callId: 'call-lute-1',
      status: 'completed' as const,
      resultJson: JSON.stringify({
        languageId: 'es',
        languageName: 'Spanish',
        activeBookTitle: 'Un café en Madrid',
        terms: [
          {
            id: 'es:amanecer',
            text: 'amanecer',
            translation: 'dawn / daybreak',
            languageId: 'es',
            languageName: 'Spanish',
            status: 1,
          },
        ],
      }),
      errorCode: '',
    }))

    const outcome = await importVocabularyFromLute({
      desktopCarrier: true,
      requireRuntimeFn: async () =>
        ({
          ok: true,
          scope: {
            signal: controller.signal,
            client: {
              integration: {
                listCatalog: async () => [
                  {
                    targetRef: 'iap_lute_live',
                    integrationId: LUTE_VOCABULARY_INTEGRATION_ID,
                    displayName: 'LUTE v3 · Graded Reading Vocabulary',
                    available: true,
                    operations: [{ name: LUTE_LIST_LEARNING_TERMS_OP }],
                    permittedOperations: [LUTE_LIST_LEARNING_TERMS_OP],
                  },
                ],
                invoke,
                getCall: vi.fn(),
              },
            },
          },
        } as never),
    })

    expect(outcome.status).toBe('completed')
    if (outcome.status === 'completed') {
      expect(outcome.wordbook.words).toHaveLength(1)
      expect(outcome.wordbook.words[0]?.name).toBe('amanecer')
      expect(outcome.sourceBookTitle).toBe('Un café en Madrid')
    }
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it('returns permission-required when LUTE v3 is online on Desktop but not yet authorized in Nimi Home', async () => {
    const controller = new AbortController()
    const outcome = await importVocabularyFromLute({
      desktopCarrier: true,
      requireRuntimeFn: async () =>
        ({
          ok: true,
          scope: {
            signal: controller.signal,
            client: {
              integration: {
                listCatalog: async () => [
                  {
                    targetRef: 'iap_lute_live',
                    integrationId: LUTE_VOCABULARY_INTEGRATION_ID,
                    displayName: 'LUTE v3 · Graded Reading Vocabulary',
                    available: true,
                    operations: [{ name: LUTE_LIST_LEARNING_TERMS_OP }],
                    permittedOperations: [],
                  },
                ],
              },
            },
          },
        } as never),
    })

    expect(outcome.status).toBe('permission-required')
  })
})
