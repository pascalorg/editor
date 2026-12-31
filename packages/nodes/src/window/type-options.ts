import type { WindowNode } from '@pascal-app/core'
export const windowTypeOptions: Array<{ label: string; value: WindowNode['windowType'] }> = [
  { label: 'Fixed', value: 'fixed' },
  { label: 'Sliding', value: 'sliding' },
  { label: 'Casement', value: 'casement' },
  { label: 'Awning', value: 'awning' },
  { label: 'Tilt and turn', value: 'tilt-turn' },
  { label: 'Single hung', value: 'single-hung' },
  { label: 'Double hung', value: 'double-hung' },
  { label: 'Bay', value: 'bay' },
  { label: 'Bow', value: 'bow' },
  { label: 'Louvered', value: 'louvered' },
]

/** What a placed window can be turned into: the tool's choices, and the slatted louver of a vent or a belfry. */
export const inspectorWindowTypes: WindowNode['windowType'][] = [
  ...windowTypeOptions.map(({ value }) => value),
  'louver',
]
