import {
  type AnyNodeDefinition,
  isNativeConstruction,
  type RoofVentNode,
  type ToolOption,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { boxVentDefinition } from '../box-vent/definition'
import { boxVentEditContribution } from '../box-vent/definition.edit'
import type { NodeEditContribution } from '../definition-contributions'
import { eyebrowVentDefinition } from '../eyebrow-vent/definition'
import { ridgeVentDefinition } from '../ridge-vent/definition'
import { turbineVentDefinition } from '../turbine-vent/definition'

const nativeRecipes = {
  'box-vent': boxVentDefinition,
  'eyebrow-vent': eyebrowVentDefinition,
  'ridge-vent': ridgeVentDefinition,
  'turbine-vent': turbineVentDefinition,
}

const typePicker: ToolOption = {
  id: 'roof-vent-type',
  label: 'Type',
  choices: [
    { value: 'box-vent', label: 'Box' },
    { value: 'eyebrow-vent', label: 'Eyebrow' },
    { value: 'ridge-vent', label: 'Ridge' },
    { value: 'turbine-vent', label: 'Turbine' },
  ],
  subscribe: (notify) => useEditor.subscribe(notify),
  value: () => {
    const seed = useEditor.getState().toolDefaults['roof-vent']
    return isNativeConstruction(seed) ? seed.shapeSource.recipeId : 'box-vent'
  },
  set: (recipeId) => {
    if (Object.hasOwn(nativeRecipes, recipeId))
      useEditor
        .getState()
        .setToolDefaults('roof-vent', { shapeSource: { kind: 'native', recipeId } })
  },
}
export const roofVentEditContribution: NodeEditContribution<typeof RoofVentNode> = {
  ...boxVentEditContribution,
  nativeRecipes: nativeRecipes as unknown as Record<string, AnyNodeDefinition>,
  toolOptions: [typePicker],
} as NodeEditContribution<typeof RoofVentNode>
