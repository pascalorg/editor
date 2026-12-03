import { describe, expect, test } from 'bun:test'
import { createLocaleApplier, resolveClientLangNavigation, resolveUiLocale } from './ui-locale'

describe('ui-locale', () => {
  test('resolveUiLocale canonicalizes tags and defaults empty or invalid inputs to en', () => {
    expect(resolveUiLocale(null)).toBe('en')
    expect(resolveUiLocale('   ')).toBe('en')
    expect(resolveUiLocale('zh-cn')).toBe('zh-CN')
    expect(resolveUiLocale('fr-fr')).toBe('fr-FR')
    expect(resolveUiLocale('not_a_real_locale_tag_12345')).toBe('en')
  })

  test('resolveClientLangNavigation handles mount, updates, and clearing ?lang=', () => {
    expect(resolveClientLangNavigation(undefined, null, 'en')).toBeNull()
    expect(resolveClientLangNavigation(undefined, 'fr', 'en')).toBe('fr')
    expect(resolveClientLangNavigation('fr', 'fr', 'en')).toBeNull()
    expect(resolveClientLangNavigation('fr', 'ja', 'en')).toBe('ja')
    expect(resolveClientLangNavigation('ja', null, 'en')).toBe('en')
  })

  test('createLocaleApplier waits for catalog load before calling setLocale', async () => {
    const events: string[] = []
    let resolveLoad!: () => void
    const applier = createLocaleApplier({
      isLoaded: () => false,
      loadLocale: (locale) =>
        new Promise<void>((resolve) => {
          events.push(`load:start:${locale}`)
          resolveLoad = () => {
            events.push(`load:done:${locale}`)
            resolve()
          }
        }),
      setLocale: (locale) => events.push(`set:${locale}`),
    })

    const pending = applier.apply('fr')
    expect(events).toEqual(['load:start:fr'])
    resolveLoad()
    expect(await pending).toBe('applied')
    expect(events).toEqual(['load:start:fr', 'load:done:fr', 'set:fr'])
  })

  test('createLocaleApplier switches synchronously when the locale is already loaded', async () => {
    const events: string[] = []
    const applier = createLocaleApplier({
      isLoaded: () => true,
      loadLocale: async () => {
        events.push('unexpected-load')
      },
      setLocale: (locale) => events.push(`set:${locale}`),
    })

    const result = await applier.apply('fr')
    expect(result).toBe('applied')
    expect(events).toEqual(['set:fr'])
  })

  test('createLocaleApplier distinguishes failure from supersession and retries without URL change', async () => {
    const events: string[] = []
    let failFirst = true
    const applier = createLocaleApplier({
      isLoaded: () => false,
      loadLocale: async (locale) => {
        events.push(`load:${locale}`)
        if (failFirst) {
          failFirst = false
          throw new Error('chunk load failed')
        }
      },
      setLocale: (locale) => events.push(`set:${locale}`),
    })

    expect(await applier.apply('fr')).toBe('failed')
    expect(applier.getFailedLocale()).toBe('fr')
    expect(events).toEqual(['load:fr'])

    // Retry succeeds for the still-current query without changing the URL.
    expect(await applier.retryPending()).toBe('applied')
    expect(applier.getFailedLocale()).toBeNull()
    expect(events).toEqual(['load:fr', 'load:fr', 'set:fr'])
    expect(await applier.retryPending()).toBe('none')
  })

  test('createLocaleApplier drops superseded in-flight switches and inactive mounts', async () => {
    const events: string[] = []
    const resolvers = new Map<string, () => void>()
    let active = true
    const applier = createLocaleApplier({
      isLoaded: () => false,
      isActive: () => active,
      loadLocale: (locale) =>
        new Promise<void>((resolve) => {
          events.push(`load:${locale}`)
          resolvers.set(locale, resolve)
        }),
      setLocale: (locale) => events.push(`set:${locale}`),
    })

    const first = applier.apply('fr')
    const second = applier.apply('ja')
    resolvers.get('ja')?.()
    expect(await second).toBe('applied')
    resolvers.get('fr')?.()
    expect(await first).toBe('superseded')
    expect(events).toEqual(['load:fr', 'load:ja', 'set:ja'])

    const third = applier.apply('es')
    active = false
    resolvers.get('es')?.()
    expect(await third).toBe('superseded')
    expect(events).toEqual(['load:fr', 'load:ja', 'set:ja', 'load:es'])
  })
})
