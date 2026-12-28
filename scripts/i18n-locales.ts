/**
 * The bundled locales, in a side-effect-free module shared by the i18n
 * scripts, their tests and the Lingui config.
 */
export const TARGET_LOCALES = ['zh-CN', 'fr', 'es', 'ja', 'it', 'ru', 'tr'] as const
export type TargetLocale = (typeof TARGET_LOCALES)[number]
export const ALL_LOCALES = ['en', ...TARGET_LOCALES] as const

/**
 * Extracted, compiled and checked like every target, but outside the
 * reviewed-release gate until a person has reviewed them. Their drafts are
 * still kept out of the compiled pack, so the UI shows English.
 */
export const PREVIEW_LOCALES: readonly TargetLocale[] = ['it', 'ru', 'tr']

/** The targets that `check --reviewed` holds to human review. */
export const RELEASE_LOCALES: readonly TargetLocale[] = TARGET_LOCALES.filter(
  (locale) => !PREVIEW_LOCALES.includes(locale),
)
