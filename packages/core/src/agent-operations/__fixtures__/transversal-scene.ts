import { isAgentRefusal } from '../../agent-tools/refusal'
import { BuildingNode, type CompiledGeometryScript, LevelNode, SiteNode } from '../../schema'
import { designBrief } from '../design-brief'
import type { SceneNodes } from '../types'

export const codeOf = (fn: () => unknown): string | null => {
  try {
    fn()
    return null
  } catch (error) {
    if (isAgentRefusal(error)) return error.code
    throw error
  }
}

export function twoStoreyScene(): SceneNodes {
  const site = SiteNode.parse({ id: 'site_1', children: ['building_1'] })
  const building = BuildingNode.parse({
    id: 'building_1',
    parentId: 'site_1',
    children: ['level_0', 'level_1'],
  })
  const l0 = LevelNode.parse({
    id: 'level_0',
    name: 'Niveau 0',
    parentId: 'building_1',
    level: 0,
    height: 3.6,
  })
  const l1 = LevelNode.parse({
    id: 'level_1',
    name: 'Niveau 1',
    parentId: 'building_1',
    level: 1,
    height: 3.2,
  })
  return {
    site_1: site,
    building_1: building,
    level_0: l0,
    level_1: l1,
  }
}

export function compiledBox(
  size: [number, number, number],
  parts: CompiledGeometryScript['manifest']['parts'] = [],
): CompiledGeometryScript {
  const [w, h, d] = size
  return {
    sha256: 'a'.repeat(64),
    script: 'b'.repeat(64),
    mount: 'floor',
    language: 'three',
    params: {},
    manifest: {
      bounds: { min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2] },
      params: [],
      parts,
      surfaces: [],
      slots: [{ id: 'concrete', color: '#ecebe6' }],
      anchors: [],
      lights: [],
      animations: [],
      cutout: false,
      triangles: 240,
      // Only what the transversal rules and the object's record read.
    } as unknown as CompiledGeometryScript['manifest'],
  }
}

export function recordedBrief(
  transversals?: NonNullable<Parameters<typeof designBrief>[1]['transversals']>,
) {
  const out = designBrief(
    twoStoreyScene(),
    {
      axes: {
        action: { kind: 'open', design: 'Build the cliffside coastal villa shell.' },
        size: { kind: 'open', design: 'Two main levels over a cliff promontory.' },
        pieces: { kind: 'open', design: 'Structural shell and folded roof envelope.' },
        openings: { kind: 'open', design: 'Panoramic curved ocean glazing bays.' },
        style: { kind: 'open', design: 'Organic sculptural California modernism.' },
        materials: { kind: 'open', design: 'Smooth pale architectural concrete and smoked glass.' },
        dressing: { kind: 'bounded', quote: 'shell only', reading: 'Shell only, no interior.' },
      },
      source: 'open',
      vision: 'Continuous folded concrete shell linking the upper storey to the cupola.',
      beyond: {
        textiles: { none: 'shell only' },
        light: { none: 'shell only' },
        windows: { none: 'shell only' },
        walls: { none: 'shell only' },
        floor: { none: 'shell only' },
        plants: { none: 'shell only' },
        objects: { none: 'shell only' },
        smallFurniture: { none: 'shell only' },
      },
      ...(transversals ? { transversals } : {}),
    },
    { activeLevelId: 'level_0' },
  )
  return out.keep!.designBrief!
}

