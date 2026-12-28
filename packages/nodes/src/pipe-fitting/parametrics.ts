import type { AnyNode, AnyNodeId, ParametricDescriptor, PipeSegmentNode } from '@pascal-app/core'
import { linkedPortLinks } from '@pascal-app/core'
import { collarActions } from '../shared/collar-actions'
import { isPortKind } from '../shared/linked-port'
import { PIPE_MATERIAL_LABELS, PIPE_MATERIALS } from '../shared/pipe-materials'
import type { PipeFittingNode } from './schema'

type Point = [number, number, number]
type PipeMate = { pipe: PipeSegmentNode; endIndex: number }

function matedPipes(
  fitting: PipeFittingNode,
  nodes: Record<AnyNodeId, AnyNode>,
): Map<string, PipeMate> {
  const mates = new Map<string, PipeMate>()
  for (const link of linkedPortLinks(fitting, (id) => nodes[id as AnyNodeId])) {
    const node = nodes[link.target as AnyNodeId]
    if (!isPortKind(node, 'pipe-segment')) continue
    const endIndex = link.targetPort === 'start' ? 0 : node.path.length - 1
    mates.set(link.port, { pipe: node, endIndex })
  }
  return mates
}

export const pipeFittingParametrics: ParametricDescriptor<PipeFittingNode> = {
  // Deleting an auto-inserted DWV bend restores the corner it replaced.
  // The connected pipe endpoints were pulled back onto the bend collars;
  // send those endpoints back to the junction so the L-shape regains its
  // original length.
  onDelete: (fitting, nodes) => {
    if (fitting.fittingType !== 'elbow') return []
    const updates: Array<{ id: AnyNodeId; data: Partial<AnyNode> }> = []
    for (const mate of matedPipes(fitting, nodes).values()) {
      const end = mate.pipe.path[mate.endIndex]
      if (!end) continue
      const target = fitting.position
      const dx = end[0] - target[0]
      const dy = end[1] - target[1]
      const dz = end[2] - target[2]
      if (dx * dx + dy * dy + dz * dz < 1e-12) continue
      const path = mate.pipe.path.map((p) => [...p] as Point)
      path[mate.endIndex] = [...target]
      updates.push({ id: mate.pipe.id, data: { path } as Partial<PipeSegmentNode> })
    }
    return updates
  },

  target: { actions: collarActions },
  groups: [
    {
      label: 'Fitting',
      fields: [
        {
          key: 'fittingType',
          kind: 'enum',
          options: [
            'elbow',
            'wye',
            'sanitary-tee',
            'cross',
            'end-cap',
            'cleanout',
            'reducer',
            'coupling',
          ],
        },
        {
          key: 'cleanoutStyle',
          kind: 'enum',
          options: ['end', 'inline'],
          visibleIf: (n) => n.fittingType === 'cleanout',
        },
        {
          key: 'angle',
          kind: 'number',
          unit: '°',
          min: 0,
          max: 90,
          step: 7.5,
          visibleIf: (n) => n.fittingType === 'elbow',
        },
        {
          key: 'system',
          kind: 'enum',
          options: ['waste', 'vent'],
          display: 'segmented',
        },
      ],
    },
    {
      label: 'Connections',
      fields: [
        {
          key: 'diameter',
          kind: 'number',
          unit: 'in',
          min: 1.25 * 0.0254,
          max: 6 * 0.0254,
          step: 0.25 * 0.0254,
        },
        {
          key: 'diameter2',
          kind: 'number',
          unit: 'in',
          min: 1.25 * 0.0254,
          max: 6 * 0.0254,
          step: 0.25 * 0.0254,
          visibleIf: (n) => ['wye', 'sanitary-tee', 'cross', 'reducer'].includes(n.fittingType),
        },
        {
          key: 'pipeMaterial',
          kind: 'enum',
          options: PIPE_MATERIALS,
          optionLabels: PIPE_MATERIAL_LABELS,
        },
      ],
    },
    {
      label: 'Placement',
      fields: [
        { key: 'position', kind: 'vec3' },
        { key: 'rotation', kind: 'vec3', unit: 'rad' },
      ],
    },
  ],
}
