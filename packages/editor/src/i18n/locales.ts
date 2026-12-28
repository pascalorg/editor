import { type BundledLocale, type LocaleCatalog, registerBundledCatalog } from './lazy-locales'
import { messages as en } from './locales/en/messages'
import { messages as es } from './locales/es/messages'
import { messages as fr } from './locales/fr/messages'
import { messages as it } from './locales/it/messages'
import { messages as ja } from './locales/ja/messages'
import { messages as ru } from './locales/ru/messages'
import { messages as tr } from './locales/tr/messages'
import { messages as zhCN } from './locales/zh-CN/messages'

export type { BundledLocale, LocaleCatalog }

export const bundledLocalePacks: Record<BundledLocale, LocaleCatalog> = {
  en: { locale: 'en', messages: en },
  'zh-CN': { locale: 'zh-CN', messages: zhCN },
  fr: { locale: 'fr', messages: fr },
  es: { locale: 'es', messages: es },
  ja: { locale: 'ja', messages: ja },
  it: { locale: 'it', messages: it },
  ru: { locale: 'ru', messages: ru },
  tr: { locale: 'tr', messages: tr },
}

export function registerBundledLocales(): void {
  for (const catalog of Object.values(bundledLocalePacks)) {
    registerBundledCatalog(catalog)
  }
}
