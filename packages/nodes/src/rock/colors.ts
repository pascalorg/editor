import type { RockNode } from '@pascal-app/core'

/** sRGB authoring colours for each rock geology preset. */
export const ROCK_BASE_COLORS: Record<RockNode['rockType'], string> = {
  boulder: '#89847b',
  fjord: '#7c8384',
  granite: '#b1a39b',
  volcanic: '#514c48',
  river: '#8a8980',
  stacked: '#978c79',
  stepping: '#92958d',
}
