import { create } from 'zustand'

/**
 * The inspector row the pointer or the keyboard is on, so a kind can light the part it sets
 * (`inspectionSystem`). Never saved, and empty while no row is pointed at.
 */
export const useInspectedField = create<{ field: { nodeId: string; key: string } | null }>(() => ({
  field: null,
}))

/** Leaves the row, unless another one took over meanwhile. */
export function leaveInspectedField(nodeId: string, key: string) {
  const { field } = useInspectedField.getState()
  if (field?.nodeId === nodeId && field.key === key) useInspectedField.setState({ field: null })
}
