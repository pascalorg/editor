import { createContext, type ReactNode } from 'react'

export type IntentPanelContextValue = {
  renderSectionTopRow?: (sectionId: string) => ReactNode
}

export const IntentPanelContext = createContext<IntentPanelContextValue | null>(null)
