export const PASCAL_LOCALE_HEADER = 'x-pascal-locale'

export function resolveUiLocale(value: string | null | undefined): string {
  const requested = value?.trim()
  if (!requested) return 'en'
  try {
    return Intl.getCanonicalLocales(requested)[0] ?? 'en'
  } catch {
    return 'en'
  }
}

/**
 * Computes the next locale when the `?lang=` query parameter changes during a
 * client-side navigation. Returns `null` when no change should occur.
 */
export function resolveClientLangNavigation(
  previousLangParam: string | null | undefined,
  nextLangParam: string | null,
  defaultLocale: string,
): string | null {
  if (previousLangParam === undefined) {
    return nextLangParam !== null ? resolveUiLocale(nextLangParam) : null
  }
  if (previousLangParam === nextLangParam) return null
  return nextLangParam === null ? defaultLocale : resolveUiLocale(nextLangParam)
}

export type LocaleApplyResult = 'applied' | 'superseded' | 'failed'

/**
 * Coordinates locale switches so bundled catalogs finish loading before the
 * active i18n locale flips, stale in-flight switches are ignored, and rejected
 * loads leave the active locale untouched while preserving the failed target
 * for retry.
 */
export function createLocaleApplier({
  isLoaded,
  isActive = () => true,
  loadLocale,
  setLocale,
}: {
  isLoaded?: (locale: string) => boolean
  isActive?: () => boolean
  loadLocale: (locale: string) => Promise<unknown>
  setLocale: (locale: string) => void
}): {
  apply: (nextLocale: string, source?: string) => Promise<LocaleApplyResult>
  cancelPending: (source?: string) => void
  retryPending: (source?: string) => Promise<LocaleApplyResult | 'none'>
  getFailedLocale: () => string | null
  getFailedSource: () => string | undefined
} {
  let requestId = 0
  let activeSource: string | undefined
  let failedLocale: string | null = null
  let failedSource: string | undefined

  const apply = async (nextLocale: string, source?: string): Promise<LocaleApplyResult> => {
    const currentRequest = ++requestId
    activeSource = source
    failedLocale = null
    failedSource = undefined
    if (isLoaded?.(nextLocale)) {
      if (!isActive()) return 'superseded'
      failedLocale = null
      failedSource = undefined
      setLocale(nextLocale)
      return 'applied'
    }
    try {
      await loadLocale(nextLocale)
    } catch {
      if (currentRequest !== requestId || !isActive()) return 'superseded'
      failedLocale = nextLocale
      failedSource = source
      return 'failed'
    }
    if (currentRequest !== requestId || !isActive()) return 'superseded'
    failedLocale = null
    failedSource = undefined
    setLocale(nextLocale)
    return 'applied'
  }

  return {
    apply,
    cancelPending(source?: string): void {
      if (source !== undefined && activeSource !== source && failedSource !== source) return
      if (source === undefined || activeSource === source) {
        requestId++
        activeSource = undefined
      }
      if (source === undefined || failedSource === source) {
        failedLocale = null
        failedSource = undefined
      }
    },
    getFailedLocale: () => failedLocale,
    getFailedSource: () => failedSource,
    async retryPending(source?: string): Promise<LocaleApplyResult | 'none'> {
      if (!failedLocale || !isActive()) return 'none'
      if (source !== undefined && failedSource !== source) return 'none'
      return apply(failedLocale, failedSource)
    },
  }
}
