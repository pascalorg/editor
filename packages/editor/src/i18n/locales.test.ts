import { afterEach, expect, test } from 'bun:test'
import { createI18n, setLocale, translate } from '@pascal-app/core'
import { authoredLevelName, localizedLevelName } from '@pascal-app/viewer/ui'
import {
  __resetBundledLocaleStateForTests,
  isBundledLocaleLoaded,
  loadBundledLocale,
  resolveBundledLocale,
} from './lazy-locales'
import { bundledLocalePacks, registerBundledLocales } from './locales'
import { locale as frenchLocale, registerLocale as registerFrenchLocale } from './locales/fr'
import { locale as italianLocale, registerLocale as registerItalianLocale } from './locales/it'
import { registerLocale as registerRussianLocale, locale as russianLocale } from './locales/ru'
import { registerLocale as registerTurkishLocale, locale as turkishLocale } from './locales/tr'

afterEach(() => {
  setLocale('en')
  __resetBundledLocaleStateForTests()
})

test('resolveBundledLocale maps exact, script, and base locales without crossing scripts', () => {
  expect(resolveBundledLocale('fr')).toBe('fr')
  expect(resolveBundledLocale('fr-CA')).toBe('fr')
  expect(resolveBundledLocale('es-MX')).toBe('es')
  expect(resolveBundledLocale('ja-JP')).toBe('ja')
  expect(resolveBundledLocale('it-IT')).toBe('it')
  expect(resolveBundledLocale('ru')).toBe('ru')
  expect(resolveBundledLocale('ru-RU')).toBe('ru')
  expect(resolveBundledLocale('tr-TR')).toBe('tr')
  expect(resolveBundledLocale('zh-CN')).toBe('zh-CN')
  expect(resolveBundledLocale('zh-Hans')).toBe('zh-CN')
  expect(resolveBundledLocale('zh-Hans-CN')).toBe('zh-CN')
  expect(resolveBundledLocale('zh-Hant')).toBeNull()
  expect(resolveBundledLocale('zh-Hant-CN')).toBeNull()
  expect(resolveBundledLocale('zh-TW')).toBeNull()
  expect(resolveBundledLocale('en-XA')).toBeNull()
  expect(resolveBundledLocale('de')).toBeNull()
})

test('per-locale entry point and loadBundledLocale register only the requested locale and sync loaded state', async () => {
  expect(frenchLocale).toBe('fr')
  expect(isBundledLocaleLoaded('de')).toBe(true)
  expect(isBundledLocaleLoaded('en-XA')).toBe(true)
  expect(isBundledLocaleLoaded('ja-JP')).toBe(false)
  expect(isBundledLocaleLoaded('fr')).toBe(false)

  registerFrenchLocale()
  expect(isBundledLocaleLoaded('fr')).toBe(true)
  expect(isBundledLocaleLoaded('fr-CA')).toBe(true)
  setLocale('fr')
  expect(translate('viewer.display.title', 'Display settings')).toBe('Paramètres d’affichage')

  const loadedJa = await loadBundledLocale('ja-JP')
  expect(loadedJa?.locale).toBe('ja')
  expect(isBundledLocaleLoaded('ja-JP')).toBe(true)
  setLocale('ja')
  expect(translate('viewer.display.title', 'Display settings')).toBe('表示設定')

  expect(await loadBundledLocale('zh-TW')).toBeNull()
})

test('synchronous locales entry point preserves bundledLocalePacks and registerBundledLocales', () => {
  expect(Object.keys(bundledLocalePacks).sort()).toEqual([
    'en',
    'es',
    'fr',
    'it',
    'ja',
    'ru',
    'tr',
    'zh-CN',
  ])
  const ret = registerBundledLocales()
  expect(ret).toBeUndefined()

  const expectations = {
    'zh-CN': ['显示设置', '房间'],
    fr: ['Paramètres d’affichage', 'Pièces'],
    es: ['Ajustes de visualización', 'Estancias'],
    ja: ['表示設定', '部屋'],
    ru: ['Настройки отображения', 'Комнаты'],
    tr: ['Görünüm ayarları', 'Odalar'],
  } as const

  for (const [locale, [display, rooms]] of Object.entries(expectations)) {
    setLocale(locale)
    expect(translate('viewer.display.title', 'Display settings')).toBe(display)
    expect(translate('editor.buildPanel.rooms.title', 'Rooms')).toBe(rooms)
  }
})

test('the Italian entry point registers only Italian', () => {
  expect(italianLocale).toBe('it')
  expect(isBundledLocaleLoaded('it-IT')).toBe(false)
  registerItalianLocale()
  expect(isBundledLocaleLoaded('it-IT')).toBe(true)
  expect(isBundledLocaleLoaded('fr')).toBe(false)
})

test('loading Italian on demand serves reviewed entries and keeps drafts in English', async () => {
  expect(isBundledLocaleLoaded('it-IT')).toBe(false)
  const loaded = await loadBundledLocale('it-IT')
  expect(loaded?.locale).toBe('it')
  expect(isBundledLocaleLoaded('fr')).toBe(false)
  setLocale('it-IT')

  // Entries a native reviewer approved (Review: human) are compiled; drafts stay English.
  expect(translate('editor.actionMenu.structureTools.window', 'Window')).toBe('Finestra')
  // Same English, still a draft (also “Finestra” in the PO): it must fall back, so shipping it fails here.
  expect(translate('app.lib.buildPalette.window', 'Window')).toBe('Window')
  expect(translate('editor.sidebar.panels.sitePanel.site', 'Site')).toBe('Sito')
})

test('the Turkish entry point registers only Turkish', () => {
  expect(turkishLocale).toBe('tr')
  expect(isBundledLocaleLoaded('tr-TR')).toBe(false)
  registerTurkishLocale()
  expect(isBundledLocaleLoaded('tr-TR')).toBe(true)
  expect(isBundledLocaleLoaded('fr')).toBe(false)
})

test('loading Turkish on demand serves reviewed entries and keeps drafts in English', async () => {
  expect(isBundledLocaleLoaded('tr-TR')).toBe(false)
  const loaded = await loadBundledLocale('tr-TR')
  expect(loaded?.locale).toBe('tr')
  expect(isBundledLocaleLoaded('fr')).toBe(false)
  setLocale('tr-TR')

  expect(translate('viewer.display.title', 'Display settings')).toBe('Görünüm ayarları')
  expect(translate('editor.buildPanel.rooms.title', 'Rooms')).toBe('Odalar')
  // A draft (fuzzy, Review: required; “Pascal ana sayfası” in the PO) is not compiled, so it falls back.
  expect(translate('app.appShell.pascalHome', 'Pascal home')).toBe('Pascal home')
})

test('the Russian entry point registers only Russian', () => {
  expect(russianLocale).toBe('ru')
  expect(isBundledLocaleLoaded('ru-RU')).toBe(false)
  registerRussianLocale()
  expect(isBundledLocaleLoaded('ru-RU')).toBe(true)
  expect(isBundledLocaleLoaded('fr')).toBe(false)
})

test('loading Russian on demand serves reviewed entries and keeps drafts in English', async () => {
  expect(isBundledLocaleLoaded('ru-RU')).toBe(false)
  const loaded = await loadBundledLocale('ru-RU')
  expect(loaded?.locale).toBe('ru')
  expect(isBundledLocaleLoaded('ru')).toBe(true)
  expect(isBundledLocaleLoaded('fr')).toBe(false)
  setLocale('ru-RU')

  expect(translate('viewer.display.title', 'Display settings')).toBe('Настройки отображения')
  const toolCount = '{count, plural, one {# tool} other {# tools}}'
  expect(translate('app.lib.buildPanelModel.toolCount', toolCount, { count: 1 })).toBe(
    '1 инструмент',
  )
  expect(translate('app.lib.buildPanelModel.toolCount', toolCount, { count: 2 })).toBe(
    '2 инструмента',
  )
  expect(translate('app.lib.buildPanelModel.toolCount', toolCount, { count: 5 })).toBe(
    '5 инструментов',
  )
  expect(translate('app.lib.buildPanelModel.toolCount', toolCount, { count: 21 })).toBe(
    '21 инструмент',
  )
  // A draft (fuzzy, Review: required) is not compiled, so it falls back to English.
  expect(translate('node.hedge.label', 'Hedge')).toBe('Hedge')
})

test('Simplified Chinese aliases use zh-CN without affecting Traditional Chinese', () => {
  registerBundledLocales()

  setLocale('zh-Hans')
  expect(translate('viewer.display.title', 'Display settings')).toBe('显示设置')

  setLocale('zh-Hans-CN')
  expect(translate('viewer.display.title', 'Display settings')).toBe('显示设置')

  setLocale('zh-Hant')
  expect(translate('viewer.display.title', 'Display settings')).toBe('Display settings')

  setLocale('zh-TW')
  expect(translate('viewer.display.title', 'Display settings')).toBe('Display settings')
})

test('generated stored level names localize while authored names remain unchanged', () => {
  registerBundledLocales()
  const french = createI18n({ locale: 'fr' })
  const japanese = createI18n({ locale: 'ja' })
  try {
    expect(localizedLevelName({ level: 0, name: 'Ground floor' }, french, 'fr')).toBe(
      'Rez-de-chaussée',
    )
    expect(localizedLevelName({ level: 1, name: 'Floor 1' }, french, 'fr')).toBe('Étage 1')
    expect(localizedLevelName({ level: 1, name: 'Floor 1' }, japanese, 'ja')).toBe('2階')
    expect(localizedLevelName({ level: 1, name: 'Mezzanine' }, french, 'fr')).toBe('Mezzanine')
  } finally {
    french.destroy()
    japanese.destroy()
  }
})

test('a stored default level name is not an authored name, so renaming starts empty', () => {
  expect(authoredLevelName({ level: 0, name: 'Ground floor' })).toBeUndefined()
  expect(authoredLevelName({ level: 1, name: 'Level 1' })).toBeUndefined()
  expect(authoredLevelName({ level: 1 })).toBeUndefined()
  expect(authoredLevelName({ level: 1, name: ' Mezzanine ' })).toBe('Mezzanine')
})
