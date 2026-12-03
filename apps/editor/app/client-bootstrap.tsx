'use client'

// Loads `@pascal-app/nodes`' built-in plugin into the node registry on the
// client. Mounted from `layout.tsx` so every page in the standalone
// editor gets the registry populated before its first `<Viewer>` /
// `<Editor>` mounts — without this the registry is empty on the client
// (the server registers in its own module instance, which is unreachable
// from hydrated pages) and every `NodeRenderer` resolves to `null`. The
// `loaded` guard inside `../lib/bootstrap` keeps the side effect
// idempotent under HMR.
import '../lib/bootstrap'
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
  onCancelPending,
  onLocaleChange,
  onRetryPending,
}: {
  defaultLocale: string
  onCancelPending: () => void
  onLocaleChange: (nextLocale: string) => Promise<LocaleApplyResult>
  onRetryPending: () => Promise<{ result: LocaleApplyResult | 'none'; source?: string }>
}) {
  const searchParams = useSearchParams()
  const langParam = searchParams.get('lang')
  const committedLangRef = useRef<string | null | undefined>(undefined)
  const latestLangRef = useRef<string | null>(langParam)
  const hasUncommittedQueryRef = useRef(false)
  const lastApplierRef = useRef(onLocaleChange)

  useIsomorphicLayoutEffect(() => {
    latestLangRef.current = langParam
  }, [langParam])

  useEffect(() => {
    if (lastApplierRef.current !== onLocaleChange) {
      lastApplierRef.current = onLocaleChange
      committedLangRef.current = undefined
      hasUncommittedQueryRef.current = false
    }
    const previousLang = committedLangRef.current
    const nextLocale = resolveClientLangNavigation(previousLang, langParam, defaultLocale)
    if (nextLocale === null) {
      if (hasUncommittedQueryRef.current) {
        hasUncommittedQueryRef.current = false
        onCancelPending()
      }
      committedLangRef.current = langParam
      return
    }
    hasUncommittedQueryRef.current = true
    let cancelled = false
    void onLocaleChange(nextLocale).then((result) => {
      if (cancelled || latestLangRef.current !== langParam) return
      if (result === 'applied') {
        hasUncommittedQueryRef.current = false
        committedLangRef.current = langParam
      }
    })
    return () => {
      cancelled = true
    }
  }, [langParam, defaultLocale, onLocaleChange, onCancelPending])

  useEffect(() => {
    const retry = () => {
      void onRetryPending().then(({ result, source }) => {
        if (result === 'applied' && source === 'query') {
          hasUncommittedQueryRef.current = false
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

  const applyQueryLocale = useCallback(
    (nextLocale: string) => localeApplier.apply(nextLocale, 'query'),
    [localeApplier],
  )

  const applyImperativeLocale = useCallback(
    (nextLocale: string) => localeApplier.apply(nextLocale, 'imperative'),
    [localeApplier],
  )

  const cancelPendingQueryLocale = useCallback(
    () => localeApplier.cancelPending('query'),
    [localeApplier],
  )

  const retryPendingLocale = useCallback(async () => {
    const source = localeApplier.getFailedSource()
    const result = await localeApplier.retryPending()
    return { result, source }
  }, [localeApplier])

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
      void applyImperativeLocale(nextLocale)
    })
  }, [applyImperativeLocale])

  return (
    <PascalI18nProvider i18n={i18n}>
      <Suspense fallback={null}>
        <LocaleQuerySync
          defaultLocale={locale}
          onCancelPending={cancelPendingQueryLocale}
          onLocaleChange={applyQueryLocale}
          onRetryPending={retryPendingLocale}
        />
      </Suspense>
      {children}
    </PascalI18nProvider>
  )
}
