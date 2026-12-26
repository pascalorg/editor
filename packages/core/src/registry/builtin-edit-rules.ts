import { roofElevationRule } from '../systems/roof/roof-elevation-rule'
import { shaftRule } from '../systems/shaft-openings'
import { type EditRule, registerEditRule } from './edit-rules'

/**
 * The edit rules the built-in kinds come with. Every host that writes scenes runs them: the editor
 * apps when they start, a headless one with the bridge it writes through. A host names none of them.
 */
export const builtinEditRules: readonly EditRule[] = [roofElevationRule, shaftRule]

export function registerBuiltinEditRules(): void {
  for (const rule of builtinEditRules) registerEditRule(rule)
}
