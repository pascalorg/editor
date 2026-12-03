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
  apply: (nextLocale: string) => Promise<LocaleApplyResult>
  retryPending: () => Promise<LocaleApplyResult | 'none'>
  getFailedLocale: () => string | null
} {
  let requestId = 0
  let failedLocale: string | null = null

  const apply = async (nextLocale: string): Promise<LocaleApplyResult> => {
    const currentRequest = ++requestId
    if (isLoaded?.(nextLocale)) {
      if (!isActive()) return 'superseded'
      failedLocale = null
      setLocale(nextLocale)
      return 'applied'
    }
    try {
      await loadLocale(nextLocale)
    } catch {
      if (currentRequest !== requestId || !isActive()) return 'superseded'
      failedLocale = nextLocale
      return 'failed'
    }
    if (currentRequest !== requestId || !isActive()) return 'superseded'
    failedLocale = null
    setLocale(nextLocale)
    return 'applied'
  }

  return {
    apply,
    getFailedLocale: () => failedLocale,
    async retryPending(): Promise<LocaleApplyResult | 'none'> {
      if (!failedLocale || !isActive()) return 'none'
      return apply(failedLocale)
    },
  }
}
