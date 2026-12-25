import { DEFAULT_WALL_THICKNESS, type ParametricDescriptor } from '@pascal-app/core'
import { wallInspector } from './inspector'
import type { WallNode } from './schema'

/** `groups` are the fields several walls share; one wall shows the `target` rows. */
export const wallParametrics: ParametricDescriptor<WallNode> = {
  groups: [
    {
      label: 'Dimensions',
      fields: [
        // Reference is not a raw field: its labels depend on each wall's rooms
        // (`wallReferenceModel` in panel-model), so generic inspectors never
        // show the stored a / b value.
        // An assembly owns the thickness (the sum of its layers), so the field
        // edits only walls without one; those read it from the panel model's
        // readout instead of typing over it. A railing's posts set its thickness.
        {
          key: 'thickness',
          kind: 'number',
          unit: 'm',
          min: 0.05,
          max: 1000,
          step: 0.01,
          default: DEFAULT_WALL_THICKNESS,
          appliesTo: (wall) =>
            wall.wallType !== 'railing' && (!wall.assembly || wall.wallType === 'curtain'),
        },
        { key: 'height', kind: 'number', unit: 'm', min: 0.1, max: 1000, step: 0.05 },
        { key: 'curveOffset', kind: 'number', unit: 'm', min: -3, max: 3, step: 0.05 },
      ],
    },
  ],
  target: wallInspector,
}
