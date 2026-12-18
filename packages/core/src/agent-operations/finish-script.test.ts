import { describe, expect, test } from 'bun:test'
import { isAgentRefusal } from '../agent-tools'
import { ceilingScriptInputs, ceilingSurfaceScript } from '../lib/ceiling-surface'
import {
  type FinishScriptHost,
  type FinishScriptInputs,
  finishScriptWrites,
  refreshFinishScripts,
  staleFinishScripts,
} from '../lib/finish-script'
import type { FloorScriptInputs } from '../lib/floor-script'
import type { SceneNodes } from '../lib/structure-kernel'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import type { WallFaceScriptInputs } from '../lib/wall-face-script'
import {
  CeilingNode,
  type CompiledGeometryScript,
  GeometryArtifactManifest,
  generateId,
  LevelNode,
  WallNode,
  type ZoneNode,
} from '../schema'
import { readableScript } from './add-object'
import {
  type FinishScriptCompile,
  planFinishScript,
  type SetFinishScriptInput,
  setFinishScript,
} from './finish-script'
import { applyAgentOutcome, applySceneChanges } from './index'
import { paint } from './paint'

const LEVEL = 'level_fs'
const SOUTH = 'wall_fs_0'

let minted = 0
/**
 * An 8 × 4 m box of 0.2 m walls split by a partition at x = 3: a 3 m bathroom to the west and a
 * 5 m bedroom to the east. The south wall runs from (0, 0) to (8, 0), its face a looking into both.
 */
function flat(): { nodes: SceneNodes; bathroom: string; bedroom: string } {
  const corners: [number, number][] = [
    [0, 0],
    [8, 0],
    [8, 4],
    [0, 4],
  ]
  const walls = [
    ...corners.map((start, index) =>
      WallNode.parse({
        id: `wall_fs_${index}`,
        parentId: LEVEL,
        start,
        end: corners[(index + 1) % 4],
        thickness: 0.2,
      }),
    ),
    WallNode.parse({
      id: 'wall_fs_mid',
      parentId: LEVEL,
      start: [3, 0],
      end: [3, 4],
      thickness: 0.1,
    }),
  ]
  const level = LevelNode.parse({ id: LEVEL, children: walls.map((wall) => wall.id) })
  const nodes = {
    ...reconcileSceneStructure({
      nodes: Object.fromEntries([level, ...walls].map((node) => [node.id, node])),
      mintId: (kind) => `${kind}_fs_${minted++}`,
    }).nodes,
  } as SceneNodes
  const zones = Object.values(nodes).filter((node): node is ZoneNode => node.type === 'zone')
  const westOf = (zone: ZoneNode) => Math.max(...zone.polygon.map(([x]) => x)) < 4
  return {
    nodes,
    bathroom: zones.find(westOf)!.id,
    bedroom: zones.find((zone) => !westOf(zone))!.id,
  }
}

/** What a host would compile for each build: a GLB the size of what it was given. */
function compileAll(nodes: SceneNodes, input: SetFinishScriptInput) {
  const compiled: Record<string, FinishScriptCompile> = {}
  for (const build of planFinishScript(nodes, input).builds) {
    const outline = (build.inputs as WallFaceScriptInputs).outline ?? { x0: 0, y0: 0, x1: 1, y1: 1 }
    const script = {
      sha256: 'a'.repeat(64),
      script: 'b'.repeat(64),
      language: 'three',
      mount: 'wall-side',
      params: {},
      manifest: GeometryArtifactManifest.parse({
        bounds: { min: [outline.x0, outline.y0, 0], max: [outline.x1, outline.y1, 0.01] },
        slots: [{ id: 'tile' }],
        triangles: 12,
      }),
    } as CompiledGeometryScript
    compiled[build.key] = { script, inputs: build.inputs }
  }
  return compiled
}

function run(nodes: SceneNodes, input: SetFinishScriptInput) {
  const outcome = setFinishScript(nodes, { ...input, compiled: compileAll(nodes, input) })
  if (!outcome.afterReconcile) {
    return {
      result: outcome.result as Record<string, unknown>,
      nodes: applySceneChanges(nodes, outcome.changes) as SceneNodes,
    }
  }
  let current = nodes
  const result = applyAgentOutcome(outcome, {
    getNodes: () => current,
    applyChanges: (changes) => {
      current = applySceneChanges(current, changes) as SceneNodes
    },
    reconcile: () => {
      current = reconcileSceneStructure({ nodes: current, mintId: generateId }).nodes as SceneNodes
    },
  })
  return {
    result: result as Record<string, unknown>,
    nodes: current,
  }
}

function refusal(action: () => unknown): string {
  try {
    action()
  } catch (error) {
    if (isAgentRefusal(error)) return error.code
    throw error
  }
  throw new Error('expected a refusal')
}

const tile = 'export default () => null'
const south = (nodes: SceneNodes) => (nodes[SOUTH] as WallNode).finishScripts?.a

describe('set_finish_script', () => {
  test("a room's walls are built on the room's own stretch of each face, to a height", () => {
    const { nodes, bathroom } = flat()
    const plan = planFinishScript(nodes, {
      targetId: bathroom,
      surface: 'walls',
      code: tile,
      toHeight: 2.1,
    })
    // Four faces look into the bathroom: its west wall whole, and stretches of the long walls.
    expect(plan.builds).toHaveLength(4)
    const outline = (
      plan.builds.find((build) => build.nodeId === SOUTH)!.inputs as WallFaceScriptInputs
    ).outline
    expect(outline.x1).toBeLessThan(3.1)
    expect(outline.y1).toBe(2.1)

    const { result, nodes: built } = run(nodes, {
      targetId: bathroom,
      surface: 'walls',
      code: tile,
      toHeight: 2.1,
    })
    expect(south(built)).toMatchObject({ toHeight: 2.1 })
    expect(south(built)?.u0).toBeUndefined()
    expect(south(built)?.u1).toBeCloseTo(3, 1)
    expect(result.built).toHaveLength(4)
  })

  test("the next room's walls skip a face another room's script already covers", () => {
    const { nodes, bathroom, bedroom } = flat()
    const tiled = run(nodes, { targetId: bathroom, surface: 'walls', code: tile }).nodes
    const plan = planFinishScript(tiled, { targetId: bedroom, surface: 'walls', code: tile })
    // Both long walls run past the partition: the bathroom's tile holds their faces.
    expect(plan.skipped.map((skip) => [skip.wallId, skip.code]).sort()).toEqual([
      [SOUTH, 'face_taken'],
      ['wall_fs_2', 'face_taken'],
    ])
    expect(plan.builds.some((build) => build.nodeId === SOUTH)).toBe(false)
  })

  test("remove takes off only the room's own scripts", () => {
    const { nodes, bathroom } = flat()
    const tiled = run(nodes, { targetId: bathroom, surface: 'walls', code: tile }).nodes
    const { result, nodes: bare } = run(tiled, {
      targetId: bathroom,
      surface: 'walls',
      remove: true,
    })
    expect(result.removed).toBe(4)
    expect(south(bare)).toBeUndefined()
  })

  test('a wall face, a floor and the refusals', () => {
    const { nodes, bathroom } = flat()
    const whole = run(nodes, { targetId: SOUTH, face: 'a', code: tile }).nodes
    expect(south(whole)?.u0).toBeUndefined()
    expect(south(whole)?.u1).toBeUndefined()

    const floor = planFinishScript(nodes, { targetId: bathroom, surface: 'floor', code: tile })
    expect(
      (floor.builds[0]!.inputs as FinishScriptInputs & { polygon: unknown[] }).polygon.length,
    ).toBeGreaterThan(2)

    expect(refusal(() => planFinishScript(nodes, { targetId: SOUTH, code: tile }))).toBe(
      'face_required',
    )
    expect(refusal(() => planFinishScript(nodes, { targetId: bathroom, code: tile }))).toBe(
      'surface_required',
    )
    expect(refusal(() => planFinishScript(nodes, { targetId: SOUTH, face: 'a' }))).toBe(
      'code_required',
    )
    expect(
      refusal(() =>
        planFinishScript(nodes, { targetId: bathroom, surface: 'floor', code: tile, toHeight: 1 }),
      ),
    ).toBe('invalid_height')
    expect(refusal(() => setFinishScript(nodes, { targetId: SOUTH, face: 'a', code: tile }))).toBe(
      'not_compiled',
    )
  })

  test('a surface that changed while its module compiled is refused, not built stale', () => {
    const { nodes, bathroom } = flat()
    const input = { targetId: bathroom, surface: 'walls' as const, code: tile }
    const compiled = compileAll(nodes, input)
    // The south wall is lengthened while the compile runs: its stretch is no longer what was built.
    const moved = {
      ...nodes,
      [SOUTH]: { ...(nodes[SOUTH] as WallNode), start: [-1, 0] as [number, number] },
    } as SceneNodes
    expect(refusal(() => setFinishScript(moved, { ...input, compiled }))).toBe('scene_changed')
  })

  test('ceiling finish script on a room (auto-creating missing ceiling) and on a manual ceiling', async () => {
    const { nodes, bathroom } = flat()
    // Strip bathroom's ceiling to verify auto-creation on set_finish_script surface: 'ceiling'.
    const withoutCeiling = Object.fromEntries(
      Object.entries(nodes).filter(
        ([, node]) => !(node.type === 'ceiling' && node.zoneId === bathroom),
      ),
    ) as SceneNodes
    const plan = planFinishScript(withoutCeiling, {
      targetId: bathroom,
      surface: 'ceiling',
      code: tile,
    })
    expect(plan.kind).toBe('room-ceiling')
    expect((plan.builds[0]!.inputs as FloorScriptInputs).polygon.length).toBeGreaterThan(2)

    const { nodes: built } = run(withoutCeiling, {
      targetId: bathroom,
      surface: 'ceiling',
      code: tile,
    })
    const createdCeiling = Object.values(built).find(
      (node): node is CeilingNode => node.type === 'ceiling' && node.zoneId === bathroom,
    )
    expect(createdCeiling).toBeDefined()
    expect(ceilingSurfaceScript(createdCeiling!, built)).toBeDefined()
    expect(readableScript(built, bathroom)).toMatchObject({
      id: bathroom,
      type: 'zone',
      surface: 'ceiling',
    })
    expect(readableScript(built, createdCeiling!.id)).toMatchObject({
      id: createdCeiling!.id,
      type: 'ceiling',
      surface: 'ceiling',
    })
    // Painting the scripted ceiling underside is refused until removed.
    expect(
      refusal(() =>
        paint(built, { targets: [createdCeiling!.id], color: '#ffffff' }, { activeLevelId: LEVEL }),
      ),
    ).toBe('surface_built_by_script')

    // Cutting a hole in the ceiling makes its finish script stale and refreshFinishScripts rebuilds it.
    const holed: SceneNodes = {
      ...built,
      [createdCeiling!.id]: {
        ...createdCeiling!,
        holes: [
          [
            [1, 1],
            [2, 1],
            [2, 2],
            [1, 2],
          ],
        ],
      },
    }
    expect(staleFinishScripts(holed)).toEqual([
      expect.objectContaining({ nodeId: bathroom, surface: 'ceiling' }),
    ])
    const host: FinishScriptHost = {
      readScript: async () => tile,
      build: async ({ inputs }) => ({
        sha256: 'c'.repeat(64),
        script: 'b'.repeat(64),
        language: 'three',
        mount: 'ceiling',
        params: {},
        manifest: GeometryArtifactManifest.parse({
          bounds: { min: [0, -0.05, 0], max: [3, 0, 4] },
          slots: [{ id: 'oak' }],
          triangles: 24,
        }),
      }),
    }
    const refresh = await refreshFinishScripts(holed, host)
    expect(refresh.failed).toEqual([])
    const updated = applySceneChanges(holed, {
      update: finishScriptWrites(holed, refresh.rebuilt),
    }) as SceneNodes
    expect((updated[bathroom] as ZoneNode).ceiling?.script?.artifact).toBe('c'.repeat(64))
    expect(staleFinishScripts(updated)).toEqual([])

    // Removing the ceiling script restores paintability.
    const removed = run(updated, { targetId: bathroom, surface: 'ceiling', remove: true }).nodes
    expect((removed[bathroom] as ZoneNode).ceiling?.script).toBeUndefined()
    expect(
      paint(removed, { targets: [createdCeiling!.id], color: '#ffffff' }, { activeLevelId: LEVEL })
        .changes?.update,
    ).toHaveLength(1)

    // Manual ceiling node directly
    const manualId = 'ceiling_manual_test'
    const withManual: SceneNodes = {
      ...nodes,
      [manualId]: CeilingNode.parse({
        id: manualId,
        parentId: LEVEL,
        name: 'Manual Canopy',
        polygon: [
          [10, 0],
          [14, 0],
          [14, 3],
          [10, 3],
        ],
      }),
    }
    expect(ceilingScriptInputs(withManual, manualId)?.polygon).toHaveLength(4)
    const manualBuilt = run(withManual, { targetId: manualId, code: tile }).nodes
    expect((manualBuilt[manualId] as CeilingNode).surfaceScript).toBeDefined()
    expect(readableScript(manualBuilt, manualId)).toMatchObject({
      id: manualId,
      type: 'ceiling',
      surface: 'ceiling',
    })
    const manualRemoved = run(manualBuilt, { targetId: manualId, remove: true }).nodes
    expect((manualRemoved[manualId] as CeilingNode).surfaceScript).toBeUndefined()
  })

  test('refuses ceiling finish script with no_ceiling when the room cannot derive a ceiling', () => {
    const level = LevelNode.parse({ id: 'level_open', children: ['zone_open'] })
    const openZone: ZoneNode = {
      id: 'zone_open',
      type: 'zone',
      parentId: level.id,
      name: 'Open',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      holes: [],
      spaceRole: 'room',
      metadata: {},
    } as ZoneNode
    const sceneNodes: SceneNodes = { [level.id]: level, [openZone.id]: openZone }
    const before = structuredClone(sceneNodes)
    expect(
      refusal(() => run(sceneNodes, { targetId: openZone.id, surface: 'ceiling', code: tile })),
    ).toBe('no_ceiling')
    expect(sceneNodes).toEqual(before)
  })

  test('refreshFinishScripts + finishScriptWrites discards stale rebuilds when script or params changed', async () => {
    const { nodes, bathroom } = flat()
    const built = run(nodes, { targetId: bathroom, surface: 'ceiling', code: tile }).nodes
    const ceiling = Object.values(built).find(
      (node): node is CeilingNode => node.type === 'ceiling' && node.zoneId === bathroom,
    )!
    const holed: SceneNodes = {
      ...built,
      [ceiling.id]: {
        ...ceiling,
        holes: [
          [
            [1, 1],
            [2, 1],
            [2, 2],
            [1, 2],
          ],
        ],
      },
    }
    const staleRefresh = await refreshFinishScripts(holed, {
      readScript: async () => tile,
      build: async () => ({
        sha256: 'c'.repeat(64),
        script: 'b'.repeat(64),
        language: 'three',
        mount: 'ceiling',
        params: {},
        manifest: GeometryArtifactManifest.parse({
          bounds: { min: [0, -0.05, 0], max: [3, 0, 4] },
          slots: [{ id: 'oak' }],
          triangles: 24,
        }),
      }),
    })
    expect(staleRefresh.rebuilt).toHaveLength(1)

    // Meanwhile the user replaced the ceiling script with a newer module sharing the same inputs key.
    const replacedZone: ZoneNode = {
      ...(holed[bathroom] as ZoneNode),
      ceiling: {
        ...(holed[bathroom] as ZoneNode).ceiling,
        script: {
          ...(holed[bathroom] as ZoneNode).ceiling!.script!,
          script: 'd'.repeat(64),
          artifact: 'e'.repeat(64),
        },
      },
    }
    const withNewerScript: SceneNodes = { ...holed, [bathroom]: replacedZone }
    expect(finishScriptWrites(withNewerScript, staleRefresh.rebuilt)).toEqual([])
  })
})
