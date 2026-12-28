import { createContext, useContext, useState } from 'react'
import type { EditDraft } from './object-details'

// Search and Systems unmount as the user switches views. Keep pending edits
// on the site panel, scoped to the current project, never in the saved graph.
export const ObjectDrafts = createContext<Map<string, EditDraft> | null>(null)

export function useObjectDrafts() {
  const shared = useContext(ObjectDrafts)
  const [local] = useState(() => new Map<string, EditDraft>())
  return shared ?? local
}
