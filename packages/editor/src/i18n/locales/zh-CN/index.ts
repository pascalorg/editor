import { registerBundledCatalog } from '../../lazy-locales'
import { messages } from './messages'

export const locale = 'zh-CN' as const
export { messages }

export function registerLocale(): void {
  registerBundledCatalog({ locale, messages })
}
