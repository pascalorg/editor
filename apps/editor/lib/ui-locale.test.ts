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

test('createLocaleApplier cancelPending aborts an in-flight switch and clears failed retry state', async () => {
  const applied: string[] = []
  let resolveSlow!: () => void
  let shouldFail = false
  const applier = createLocaleApplier({
    loadLocale: (locale) => {
      if (shouldFail) return Promise.reject(new Error(`offline: ${locale}`))
      return new Promise<void>((resolve) => {
        resolveSlow = resolve
      })
    },
    setLocale: (locale) => {
      applied.push(locale)
    },
  })

  // 1. Navigating back while a switch is in-flight cancels the pending apply
  const inFlight = applier.apply('fr')
  applier.cancelPending()
  resolveSlow()
  expect(await inFlight).toBe('superseded')
  expect(applied).toEqual([])

  // 2. Navigating back after a failed switch clears retry state
  shouldFail = true
  expect(await applier.apply('ja')).toBe('failed')
  expect(applier.getFailedLocale()).toBe('ja')
  applier.cancelPending()
  expect(applier.getFailedLocale()).toBeNull()
  expect(await applier.retryPending()).toBe('none')
  expect(applied).toEqual([])
})

test('createLocaleApplier isolates query cancelPending and retryPending from imperative switches', async () => {
  const applied: string[] = []
  let resolveImperative!: () => void
  const applier = createLocaleApplier({
    loadLocale: (locale) => {
      if (locale === 'ja') return Promise.reject(new Error('offline'))
      return new Promise<void>((resolve) => {
        resolveImperative = resolve
      })
    },
    setLocale: (locale) => {
      applied.push(locale)
    },
  })

  // Offline query failure followed by an in-flight imperative switch:
  expect(await applier.apply('ja', 'query')).toBe('failed')
  const imperative = applier.apply('fr', 'imperative')

  // Query back-navigation cancels only query state, not the in-flight imperative switch
  applier.cancelPending('query')
  resolveImperative()
  expect(await imperative).toBe('applied')
  expect(applied).toEqual(['fr'])
  expect(await applier.retryPending('query')).toBe('none')
})

test('createLocaleApplier clears stale failed locale when a newer switch starts so retryPending cannot supersede it', async () => {
  const applied: string[] = []
  let resolveEs!: () => void
  const applier = createLocaleApplier({
    loadLocale: (locale) => {
      if (locale === 'ja') return Promise.reject(new Error('offline'))
      return new Promise<void>((resolve) => {
        resolveEs = resolve
      })
    },
    setLocale: (locale) => {
      applied.push(locale)
    },
  })

  expect(await applier.apply('ja', 'query')).toBe('failed')
  expect(applier.getFailedLocale()).toBe('ja')

  const inFlightEs = applier.apply('es', 'query')
  expect(applier.getFailedLocale()).toBeNull()
  expect(await applier.retryPending()).toBe('none')

  resolveEs()
  expect(await inFlightEs).toBe('applied')
  expect(applied).toEqual(['es'])
})
