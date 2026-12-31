import { LAWN_LIMITS, type PascalI18n } from '@pascal-app/core'
import type { LawnBrushRefusal } from './brush'

/** Every reason a lawn edit is refused: a brush stroke's, or an outline that cannot be built. */
export type LawnRefusal = LawnBrushRefusal | 'outline' | 'outline-empty' | 'outline-budget'

/** The one wording of each lawn refusal, shared by the brush, outline drawing, handles and moves. */
export function lawnRefusalMessage(code: LawnRefusal, i18n: PascalI18n): string {
  switch (code) {
    case 'outline':
      return i18n._({
        id: 'node.lawn.outline.invalid',
        message:
          'This outline cannot make a lawn. Keep its edges from crossing and give it some area.',
      })
    case 'outline-empty':
      return i18n._({
        id: 'node.lawn.outline.empty',
        message:
          'No lawn ground remains inside this outline. Keep it clear of buildings, paving and other ground.',
      })
    case 'outline-budget':
      return i18n._({
        id: 'node.lawn.outline.budget',
        message:
          'This lawn is too large or detailed to build here. Use a smaller outline or fewer strokes.',
      })
    case 'target':
      return i18n._({
        id: 'node.lawn.brush.target',
        message: 'Start inside one lawn area. Overlapping lawns must be edited separately.',
      })
    case 'point-budget':
      return i18n._({
        id: 'node.lawn.brush.full',
        message:
          'This lawn’s {pointBudget}-point budget is full. Remove older strokes to paint again.',
        values: { pointBudget: LAWN_LIMITS.maxStrokePoints.toLocaleString(i18n.getLocale()) },
      })
    case 'flowers-required':
      return i18n._({
        id: 'node.lawn.brush.chooseFlowers',
        message:
          'Choose a flower species and a positive flower density before painting more flowers.',
      })
    case 'lawn_work_budget':
      return i18n._({
        id: 'node.lawn.brush.workBudget',
        message:
          'Lawn work budget reached (32M stroke visits / 250k cells). Use fewer points or a smaller lawn.',
      })
    case 'lawn_terrain_budget':
      return i18n._({
        id: 'node.lawn.brush.terrainBudget',
        message:
          'This lawn exceeds the terrain detail budget. Reduce its outline or simplify the terrain before painting.',
      })
    case 'lawn_empty':
      return i18n._({
        id: 'node.lawn.brush.empty',
        message:
          'No lawn ground remains here. Check the outline and ground owners before painting.',
      })
    case 'changed':
      return i18n._({
        id: 'node.lawn.brush.changed',
        message: 'The lawn changed during this stroke. Start a new stroke on the updated lawn.',
      })
    case 'no_site':
      return i18n._({
        id: 'node.lawn.brush.noSite',
        message: 'This lawn has no owning Site. Restore its Site before painting.',
      })
    case 'invalid-stroke':
      return i18n._({
        id: 'node.lawn.brush.invalid',
        message:
          'This stroke has invalid coordinates or settings. Check the brush settings and try again.',
      })
  }
}

export const lawnNearBudgetMessage = (i18n: PascalI18n): string =>
  i18n._({
    id: 'node.lawn.brush.nearBudget',
    message: 'Near this lawn’s {pointBudget}-point budget. Remove older strokes to make room.',
    values: { pointBudget: LAWN_LIMITS.maxStrokePoints.toLocaleString(i18n.getLocale()) },
  })
