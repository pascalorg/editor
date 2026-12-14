import type { ParamField, ParamGroup } from '../registry/types'

type CabinetFields = { id: `cabinet_${string}`; type: 'cabinet'; width: number }
type VanityFields = { id: `vanity_${string}`; type: 'vanity'; width: number; basin: boolean }
type SharedFields = CabinetFields | VanityFields
type SharedGroup = {
  label: string
  fields: Exclude<ParamField<SharedFields>, { kind: 'custom' }>[]
}

// Plugins reuse generated groups across a union of kinds with distinct identities.
export const sharedPresetGroups = (groups: SharedGroup[]): ParamGroup<CabinetFields>[] => groups
