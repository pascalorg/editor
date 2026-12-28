import type { ParametricDescriptor } from '@pascal-app/core'
import { doorInspector } from './inspector'
import type { DoorNode } from './schema'

/** `groups` are the fields several doors share; one door shows the `target` rows. */
export const doorParametrics: ParametricDescriptor<DoorNode> = {
  groups: [
    {
      label: 'Dimensions',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.5, max: 1000, step: 0.05 },
        { key: 'height', kind: 'number', unit: 'm', min: 1.0, max: 1000, step: 0.05 },
      ],
    },
    {
      label: 'Frame',
      fields: [
        { key: 'frameThickness', kind: 'number', unit: 'm', min: 0.01, max: 0.2, step: 0.005 },
        { key: 'frameDepth', kind: 'number', unit: 'm', min: 0.01, max: 0.5, step: 0.005 },
      ],
    },
  ],
  target: doorInspector,
}
