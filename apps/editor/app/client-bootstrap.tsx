'use client'

import { createI18n, defaultI18n, PascalI18nProvider } from '@pascal-app/core'
import {
  isBundledLocaleLoaded,
  type LocaleCatalog,
  loadBundledLocale,
  registerBundledCatalog,
} from '@pascal-app/editor/locales/lazy'
import { useSearchParams } from 'next/navigation'
import {
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react'
import { registerDevLocales } from '@/lib/dev-locales'
import {
  createLocaleApplier,
  type LocaleApplyResult,
  resolveClientLangNavigation,
} from '@/lib/ui-locale'

registerDevLocales()

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

function LocaleQuerySync({
  defaultLocale,
  onLocaleChange,
  onRetryPending,
}: {
  defaultLocale: string
  onLocaleChange: (nextLocale: string) => Promise<LocaleApplyResult>
  onRetryPending: () => Promise<LocaleApplyResult | 'none'>
}) {
  const searchParams = useSearchParams()
  const langParam = searchParams.get('lang')
  const committedLangRef = useRef<string | null | undefined>(undefined)
  const latestLangRef = useRef<string | null>(langParam)
  latestLangRef.current = langParam

  useEffect(() => {
    const previousLang = committedLangRef.current
    const nextLocale = resolveClientLangNavigation(previousLang, langParam, defaultLocale)
    if (nextLocale === null) {
      committedLangRef.current = langParam
      return
    }
    let cancelled = false
    void onLocaleChange(nextLocale).then((result) => {
      if (cancelled || latestLangRef.current !== langParam) return
      if (result === 'applied') {
        committedLangRef.current = langParam
      }
    })
    return () => {
      cancelled = true
    }
  }, [langParam, defaultLocale, onLocaleChange])

  useEffect(() => {
    const retry = () => {
      void onRetryPending().then((result) => {
        if (result === 'applied') {
          committedLangRef.current = latestLangRef.current
        }
      })
    }
    window.addEventListener('online', retry)
    window.addEventListener('focus', retry)
    return () => {
      window.removeEventListener('online', retry)
      window.removeEventListener('focus', retry)
    }
  }, [onRetryPending])

  return null
}

export function ClientBootstrap({
  children,
  enableDevDiagnostics,
  initialCatalog = null,
  locale,
}: {
  children: ReactNode
  enableDevDiagnostics: boolean
  initialCatalog?: LocaleCatalog | null
  locale: string
}) {
  const initialCatalogRef = useRef(initialCatalog)
  initialCatalogRef.current = initialCatalog

  const i18n = useMemo(() => {
    if (initialCatalogRef.current) registerBundledCatalog(initialCatalogRef.current)
    return createI18n({ locale })
  }, [locale])

  const activeI18nRef = useRef<typeof i18n | null>(null)

  useIsomorphicLayoutEffect(() => {
    activeI18nRef.current = i18n
    return () => {
      if (activeI18nRef.current === i18n) {
        activeI18nRef.current = null
      }
    }
  }, [i18n])

  const localeApplier = useMemo(
    () =>
      createLocaleApplier({
        isLoaded: isBundledLocaleLoaded,
        isActive: () => activeI18nRef.current === i18n,
        loadLocale: loadBundledLocale,
        setLocale: (nextLocale) => i18n.setLocale(nextLocale),
      }),
    [i18n],
  )

  const applyLocale = useCallback(
    (nextLocale: string) => localeApplier.apply(nextLocale),
    [localeApplier],
  )

  const retryPendingLocale = useCallback(() => localeApplier.retryPending(), [localeApplier])

  useEffect(() => {
    if (!enableDevDiagnostics) return
    import('react-scan').then(({ scan }) => scan({ enabled: true }))
  }, [enableDevDiagnostics])

  useEffect(() => {
    const syncDocumentLocale = () => {
      document.documentElement.lang = i18n.getLocale()
    }
    syncDocumentLocale()
    return i18n.subscribe(syncDocumentLocale)
  }, [i18n])

  useEffect(() => {
    return defaultI18n.subscribeLocale((nextLocale) => {
      void applyLocale(nextLocale)
    })
  }, [applyLocale])

  return (
    <PascalI18nProvider i18n={i18n}>
      <Suspense fallback={null}>
        <LocaleQuerySync
          defaultLocale={locale}
          onLocaleChange={applyLocale}
          onRetryPending={retryPendingLocale}
        />
      </Suspense>
      {children}
    </PascalI18nProvider>
  )
}
