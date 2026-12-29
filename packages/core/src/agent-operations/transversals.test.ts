import { describe, expect, test } from 'bun:test'
import { isAgentRefusal } from '../agent-tools/refusal'
import { BuildingNode, type CompiledGeometryScript, LevelNode, SiteNode } from '../schema'
import { addObject } from './add-object'
import { designBrief, furnishingRefusal } from './design-brief'
import { listLevels } from './list-levels'
import type { AgentContext, AgentOperationOutcome, SceneNodes } from './types'
import { verifyScene } from './verify-scene'

function applyCreates(nodes: SceneNodes, outcome: AgentOperationOutcome): SceneNodes {
  const next: Record<string, any> = { ...nodes }
  for (const entry of outcome.changes?.create ?? []) {
    next[entry.node.id] = entry.node
    if (entry.parentId && next[entry.parentId]) {
      const parent = next[entry.parentId]
      next[entry.parentId] = {
        ...parent,
        children: [...(parent.children ?? []), entry.node.id],
      }
    }
  }
  return next
}

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn()
    return null
  } catch (error) {
    if (isAgentRefusal(error)) return error.code
    throw error
  }
}

function twoStoreyScene(): SceneNodes {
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

function compiledBox(
  size: [number, number, number],
  parts: CompiledGeometryScript['manifest']['parts'] = [],
): CompiledGeometryScript {
  const [w, h, d] = size
  return {
    sha256: 'a'.repeat(64),
    script: 'b'.repeat(64),
    mount: 'floor',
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
    },
  }
}

function recordedBrief(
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

describe('building- and site-hosted transversal assemblies', () => {
  test('refuses hosting on building or site without transversal kind, or transversal on a level', () => {
    const nodes = twoStoreyScene()
    const brief = recordedBrief([
      {
        name: 'Folded S-ribbon roof shell',
        kind: 'envelope',
        host: 'building',
        spans: 'Niveau 0 -> Niveau 1',
        why: 'Continuous folded concrete roof-to-cupola ribbon.',
      },
    ])
    const ctx: AgentContext = { activeLevelId: 'level_0', designBrief: brief }

    expect(
      codeOf(() =>
        addObject(
          nodes,
          {
            parentId: 'building_1',
            position: [0, 3.0, 0],
            name: 'Folded shell',
            category: 'roof-shell',
            reason: 'Continuous folded canopy linking L1 to L0',
            compiled: compiledBox([12, 4.2, 8]),
          },
          ctx,
        ),
      ),
    ).toBe('transversal_required')

    expect(
      codeOf(() =>
        addObject(
          nodes,
          {
            parentId: 'level_0',
            transversal: 'envelope',
            position: [0, 0, 0],
            name: 'Folded shell',
            category: 'roof-shell',
            reason: 'Test wrong host',
            compiled: compiledBox([12, 4.2, 8]),
          },
          ctx,
        ),
      ),
    ).toBe('transversal_wrong_host')
  })

  test('refuses undeclared transversal in both pre-compile gate and addObject', () => {
    const nodes = twoStoreyScene()
    const emptyBrief = recordedBrief()

    const preGate = furnishingRefusal(
      'add_object',
      { parentId: 'building_1', transversal: 'envelope', code: 'x' },
      emptyBrief,
    )
    expect(preGate?.code).toBe('transversal_not_in_brief')

    expect(
      codeOf(() =>
        addObject(
          nodes,
          {
            parentId: 'building_1',
            transversal: 'envelope',
            position: [0, 2.8, 0],
            name: 'Folded shell',
            category: 'roof-shell',
            reason: 'Not declared in brief',
            compiled: compiledBox([12, 4.2, 8]),
          },
          { activeLevelId: 'level_0', designBrief: emptyBrief },
        ),
      ),
    ).toBe('transversal_not_in_brief')
  })

  test('enforces per-hat trade restrictions (ensemblier blocked; fluides shaft-only on building)', () => {
    const brief = recordedBrief([
      {
        name: 'Chimney flue',
        kind: 'shaft',
        host: 'building',
        spans: 'Niveau 0 -> Niveau 1',
        why: 'Unbroken masonry flue.',
      },
      {
        name: 'Folded shell',
        kind: 'envelope',
        host: 'building',
        spans: 'Niveau 0 -> Niveau 1',
        why: 'Continuous roof shell.',
      },
    ])

    // Ensemblier / Painter: {} -> zero transversals allowed
    expect(
      furnishingRefusal(
        'add_object',
        { parentId: 'building_1', transversal: 'envelope', code: 'x' },
        brief,
        { allowedTransversals: {} },
      )?.code,
    ).toBe('transversal_not_allowed_for_trade')

    // Fluides: { building: ['shaft'] } -> shaft ok, envelope blocked, site shaft blocked
    expect(
      furnishingRefusal(
        'add_object',
        { parentId: 'building_1', transversal: 'shaft', code: 'x' },
        brief,
        { allowedTransversals: { building: ['shaft'] } },
      ),
    ).toBeNull()
    expect(
      furnishingRefusal(
        'add_object',
        { parentId: 'building_1', transversal: 'envelope', code: 'x' },
        brief,
        { allowedTransversals: { building: ['shaft'] } },
      )?.code,
    ).toBe('transversal_not_allowed_for_trade')
    expect(
      furnishingRefusal(
        'add_object',
        { parentId: 'site_1', transversal: 'shaft', code: 'x' },
        brief,
        { allowedTransversals: { building: ['shaft'] } },
      )?.code,
    ).toBe('transversal_wrong_host')
  })

  test('blocks interior furniture/trims, single-storey objects, and disconnected stacked parts', () => {
    const nodes = twoStoreyScene()
    const brief = recordedBrief([
      {
        name: 'Folded shell',
        kind: 'envelope',
        host: 'building',
        spans: 'Niveau 0 -> Niveau 1',
        why: 'Continuous shell.',
      },
    ])
    const ctx: AgentContext = { activeLevelId: 'level_0', designBrief: brief }

    // 1. Forbidden interior/trim category
    expect(
      codeOf(() =>
        addObject(
          nodes,
          {
            parentId: 'building_1',
            transversal: 'envelope',
            position: [0, 1.0, 0],
            name: 'Both floors window casing',
            category: 'trim',
            reason: 'Trying to sneak window trim onto building',
            compiled: compiledBox([2, 5.0, 0.2]),
          },
          ctx,
        ),
      ),
    ).toBe('transversal_invalid_category')

    // 2. Wholly inside one single level (0..2.4 m inside Niveau 0 0..3.6 m)
    expect(
      codeOf(() =>
        addObject(
          nodes,
          {
            parentId: 'building_1',
            transversal: 'envelope',
            position: [0, 0, 0],
            name: 'Single-floor canopy',
            category: 'canopy',
            reason: 'Only sits on L0',
            compiled: compiledBox([4, 2.4, 2]),
          },
          ctx,
        ),
      ),
    ).toBe('not_transversal')

    // 3. Disconnected stacked per-storey parts with empty vertical air gap > 0.25 m
    expect(
      codeOf(() =>
        addObject(
          nodes,
          {
            parentId: 'building_1',
            transversal: 'envelope',
            position: [0, 0.5, 0],
            name: 'Stacked facade bands',
            category: 'facade-band',
            reason: 'Disconnected bands on L0 and L1',
            compiled: compiledBox(
              [6, 5.0, 0.2],
              [
                { id: 'lower', bounds: { min: [-3, 0, -0.1], max: [3, 1.5, 0.1] } },
                { id: 'upper', bounds: { min: [-3, 3.6, -0.1], max: [3, 5.0, 0.1] } },
              ],
            ),
          },
          ctx,
        ),
      ),
    ).toBe('disconnected_storeys')
  })

  test('accepts continuous multi-storey envelope, below-grade structure, and site dome, and reports them in list_levels + verify_scene', () => {
    let nodes = twoStoreyScene()
    const brief = recordedBrief([
      {
        name: 'Folded S-ribbon shell',
        kind: 'envelope',
        host: 'building',
        spans: 'Niveau 0 -> Niveau 1',
        why: 'Continuous folded roof-to-cupola ribbon.',
      },
      {
        name: 'Cliff buttresses',
        kind: 'structure',
        host: 'building',
        spans: 'Below Niveau 0 into cliff',
        why: 'Concave structural fins anchored below the lowest slab.',
      },
      {
        name: 'Subterranean forge shaft',
        kind: 'shaft',
        host: 'building',
        spans: '12 m below lowest floor',
        why: 'Deep vertical cylindrical silo beneath the lowest floor.',
      },
      {
        name: 'Louvre Abu Dhabi monumental dome',
        kind: 'envelope',
        host: 'site',
        spans: 'All pavilions and water plaza',
        why: 'Single overarching perforated dome across the site.',
      },
    ])

    // 1. Multi-storey folded S-ribbon shell (y = 2.8..7.0 spanning Niveau 0 and Niveau 1)
    const shellOut = addObject(
      nodes,
      {
        parentId: 'building_1',
        transversal: 'envelope',
        position: [0, 2.8, 0],
        name: 'Coque ruban en S',
        category: 'roof-shell',
        reason: 'Continuous folded concrete shell linking L1 to L0 cupola',
        compiled: compiledBox([14, 4.2, 10]),
      },
      {
        activeLevelId: 'level_0',
        designBrief: brief,
        allowedTransversals: { building: ['envelope'], site: ['envelope'] },
      },
    )
    expect(shellOut.result).toMatchObject({
      transversal: 'envelope',
      hostType: 'building',
      yRange: [2.8, 7],
      spannedLevels: ['Niveau 0', 'Niveau 1'],
    })
    nodes = applyCreates(nodes, shellOut)

    // 2. Cliff buttresses extending below lowest occupied floor (y = -4.5..0.0)
    const buttressOut = addObject(
      nodes,
      {
        parentId: 'building_1',
        transversal: 'structure',
        position: [0, -4.5, 12],
        name: 'Contreforts falaise',
        category: 'buttress',
        reason: 'Curved concrete structural fins anchored into the cliff below L0',
        compiled: compiledBox([18, 4.5, 6]),
      },
      {
        activeLevelId: 'level_0',
        designBrief: brief,
        allowedTransversals: { building: ['structure', 'shaft'], site: ['structure'] },
      },
    )
    expect(buttressOut.result).toMatchObject({
      transversal: 'structure',
      hostType: 'building',
      yRange: [-4.5, 0],
    })
    nodes = applyCreates(nodes, buttressOut)

    // 2b. Deep subterranean shaft extending below lowest occupied floor (y = -12.8..1.1)
    const shaftOut = addObject(
      nodes,
      {
        parentId: 'building_1',
        transversal: 'shaft',
        position: [-8, -12.8, 6],
        name: 'Subterranean Forge Shaft',
        category: 'shaft',
        reason: 'Deep subterranean vertical Hall of Armor silo below lowest floor',
        compiled: compiledBox([7, 13.9, 7]),
      },
      {
        activeLevelId: 'level_0',
        designBrief: brief,
        allowedTransversals: { building: ['structure', 'shaft'], site: ['structure'] },
      },
    )
    expect(shaftOut.result).toMatchObject({
      transversal: 'shaft',
      hostType: 'building',
      yRange: [-12.8, 1.1],
    })
    nodes = applyCreates(nodes, shaftOut)

    // 3. Site-hosted monumental dome
    const domeOut = addObject(
      nodes,
      {
        parentId: 'site_1',
        transversal: 'envelope',
        position: [0, 6, 0],
        name: 'Coupole monumentale',
        category: 'dome',
        reason: 'Single perforated dome spanning all museum pavilions and water channels',
        compiled: compiledBox([55, 18, 55]),
      },
      {
        activeLevelId: 'level_0',
        designBrief: brief,
        allowedTransversals: { building: ['envelope'], site: ['envelope'] },
      },
    )
    expect(domeOut.result).toMatchObject({
      transversal: 'envelope',
      hostType: 'site',
      yRange: [6, 24],
    })
    nodes = applyCreates(nodes, domeOut)

    // BuildingNode schema & verify_scene stay 100% valid
    const verified = verifyScene(nodes, {}, { activeLevelId: 'level_0' })
    expect(verified.result.valid).toBe(true)

    // list_levels exposes siteId, buildings, baseY, and all 3 transversals
    const listed = listLevels(nodes, {}, { activeLevelId: 'level_0' }).result as {
      siteId: string
      buildings: Array<{ id: string }>
      levels: Array<{ id: string; baseY: number }>
      transversals: Array<{ name: string; transversal: string; hostType: string }>
    }
    expect(listed.siteId).toBe('site_1')
    expect(listed.buildings.map((b) => b.id)).toEqual(['building_1'])
    expect(listed.levels.map((l) => l.baseY)).toEqual([0, 3.6])
    expect(listed.transversals).toHaveLength(4)
    expect(listed.transversals.map((t) => `${t.hostType}:${t.transversal}`)).toEqual([
      'building:envelope',
      'building:structure',
      'building:shaft',
      'site:envelope',
    ])
  })
})
