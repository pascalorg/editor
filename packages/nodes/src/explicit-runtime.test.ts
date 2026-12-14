import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  buildFloorplanContext,
  type FloorplanPalette,
  type FloorplanViewState,
  type GeometryContext,
  loadPlugin,
  nodeRegistry,
  type SceneMaterial,
  useScene,
} from '@pascal-app/core'
import { AGENT_OPERATIONS } from '@pascal-app/core/agent-operations'
import {
  captureRegistryVersions,
  createSceneEnvironment,
  createSceneStore,
  type DetachedScene,
  effectIds,
  loadCanonicalSnapshot,
  openDetachedScene,
  type SceneSnapshot,
  sceneDocumentOf,
} from '@pascal-app/core/runtime'
import { builtinPlugin, registerWallObjectSceneCheck } from './index'

/**
 * Several scenes computed in one process, each on its own detached runtime, while the editor's
 * store holds yet another: two sites, and a branch of the first (same ids, other values), as a
 * simulation holds scenario branches. Everything the built-in kinds contribute to a computation —
 * the document's derived writes, the data hooks of every definition, and a scene check — must read
 * the scene it was handed and never the editor's store: each result equals the result computed
 * alone, and the editor's store is never read or written while they run.
 */

// Real scenes: an anonymised production house (roofs, skylights, solar panels, columns, a fence,
// items, openings, zones, ceilings) and a production plan with stairs and elevators.
const FIXTURES = {
  house: '../../core/src/lib/__fixtures__/plate-corpus/review/scene-24.json',
  stairs: '../../core/src/lib/__fixtures__/plate-corpus/review/scene-26.json',
} as const
type FixtureName = keyof typeof FIXTURES
type SceneName = FixtureName | 'house branch'

const PALETTE: FloorplanPalette = {
  selectedStroke: '#4f46e5',
  selectedFill: '#e0e7ff',
  selectedHatch: '#818cf8',
  wallHoverStroke: '#64748b',
  endpointHandleFill: '#ffffff',
  endpointHandleStroke: '#f97316',
  endpointHandleHoverStroke: '#fb923c',
  endpointHandleActiveFill: '#fed7aa',
  endpointHandleActiveStroke: '#ea580c',
  curveHandleFill: '#ffffff',
  curveHandleStroke: '#0d9488',
  curveHandleHoverStroke: '#14b8a6',
  measurementStroke: '#475569',
  measurementLabelBackground: '#ffffff',
  measurementLabelText: '#0f172a',
}

// A drawn sheet, and the plan while the node is selected and moving (placement dimensions).
const VIEWS: Record<string, FloorplanViewState> = {
  document: {
    purpose: 'document',
    automaticDimensions: true,
    unit: 'metric',
    selected: false,
    highlighted: false,
    hovered: false,
    moving: false,
    palette: PALETTE,
  },
  moving: {
    purpose: 'edit',
    automaticDimensions: true,
    unit: 'metric',
    selected: true,
    highlighted: false,
    hovered: false,
    moving: true,
    palette: PALETTE,
  },
}

type Nodes = Record<AnyNodeId, AnyNode>

/** A saved scene as the editor holds it after loading: migrated, on a store of its own. */
async function canonical(name: FixtureName): Promise<SceneSnapshot> {
  const raw = JSON.parse(readFileSync(new URL(FIXTURES[name], import.meta.url), 'utf8'))
  const nodes = (raw.nodes ?? raw) as Nodes
  const roots =
    (raw.rootNodeIds as AnyNodeId[] | undefined) ??
    Object.values(nodes)
      .filter((node) => !node.parentId)
      .map((node) => node.id as AnyNodeId)
  const store = createSceneStore(createSceneEnvironment(`fixture ${name}`))
  store
    .getState()
    .setScene(nodes, roots, { materials: raw.materials, collections: raw.collections })
  for (let i = 0; i < 6; i++) await Promise.resolve()
  return sceneDocumentOf(store)
}

/** The same document, same ids, with every stored height, elevation and thickness changed. */
function edited(snapshot: SceneSnapshot, by: number): SceneSnapshot {
  const copy = structuredClone(snapshot)
  for (const node of Object.values(copy.nodes) as unknown as Record<string, unknown>[])
    for (const key of ['height', 'elevation', 'thickness'])
      if (typeof node[key] === 'number') node[key] = (node[key] as number) + by
  return copy
}

/** Plain data for comparison: functions reduced to a marker. */
function plain(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, v) => {
      if (typeof v === 'function') return '[function]'
      if (v instanceof Map) return [...v.entries()]
      if (v instanceof Set) return [...v.values()]
      if (typeof v === 'number' && !Number.isFinite(v)) return String(v)
      return v
    }),
  )
}

type Object3DLike = {
  traverse: (visit: (object: Object3DLike) => void) => void
  geometry?: { attributes?: { position?: { array: ArrayLike<number> } } }
}

/** What a built object shows: its meshes and their vertices (ids and materials aside). */
function shapeOf(root: Object3DLike | undefined) {
  if (!root) return null
  const meshes: { count: number; sum: number }[] = []
  root.traverse((object) => {
    const positions = object.geometry?.attributes?.position?.array
    if (!positions) return
    let sum = 0
    for (let i = 0; i < positions.length; i++) sum += positions[i]!
    meshes.push({ count: positions.length, sum: Math.round(sum * 1e4) / 1e4 })
  })
  return meshes
}

/** Runs `run`, recording what it returns or the message it throws. */
function outcome(run: () => unknown): unknown {
  try {
    return plain(run() ?? null)
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) }
  }
}

/** The level-batch data a dispatcher computes once per kind and parent, as plan and viewer do. */
function levelData(nodes: Nodes) {
  const batches = new Map<string, { floorplan: unknown; geometry: unknown }>()
  return (def: AnyNodeDefinition, node: AnyNode) => {
    const key = `${node.type} ${node.parentId}`
    let batch = batches.get(key)
    if (!batch) {
      const siblings = Object.values(nodes).filter(
        (other) => other.type === node.type && other.parentId === node.parentId,
      )
      batch = {
        floorplan: def.computeFloorplanLevelData?.({ siblings, nodes }),
        geometry: def.computeLevelData?.(siblings),
      }
      batches.set(key, batch)
    }
    return batch
  }
}

/**
 * Every data hook a built-in definition contributes, called on every node of `nodes` with the
 * scene it belongs to: plan and documentation builders, 3D builders, measurements, surfaces,
 * paint resolution, ports, cuts, footprints, notices, tree shape, quick actions and parametric
 * companions.
 */
function definitionHooks(nodes: Nodes, materials: Record<string, SceneMaterial>) {
  const results: Record<string, unknown> = {}
  const pending = new Set<AnyNodeId>()
  const batchOf = levelData(nodes)
  for (const node of Object.values(nodes)) {
    const def = nodeRegistry.get(node.type)
    if (!def) continue
    const at = (hook: string, run: () => unknown) => {
      results[`${node.id} ${hook}`] = outcome(run)
    }
    const batch = batchOf(def, node)
    for (const [view, state] of Object.entries(VIEWS)) {
      const ctx = buildFloorplanContext(node, nodes, state, batch.floorplan)
      at(`floorplan:${view}`, () => def.floorplan?.(node, ctx))
    }
    const ctx: GeometryContext = {
      ...buildFloorplanContext(node, nodes, VIEWS.document!, undefined),
      viewState: undefined,
      extensions: undefined,
      materials: materials as GeometryContext['materials'],
      levelData: batch.geometry,
    }
    at('geometry', () => shapeOf(def.geometry?.(node, ctx) as Object3DLike | undefined))
    at('bakeGeometry', () => shapeOf(def.bakeGeometry?.(node, ctx) as Object3DLike | undefined))
    at('measurement.features', () => def.measurement?.features(node, ctx))
    at('measurement.quickMeasure', () => def.measurement?.quickMeasure?.(node, ctx))
    at('floorplanLinkedLevelIds', () => def.floorplanLinkedLevelIds?.(node))
    const capabilities = def.capabilities
    const top = capabilities.surfaces?.top
    const [x = 0, , z = 0] = ((node as { position?: number[] }).position ?? []) as number[]
    at('surfaces.top', () => [
      typeof top?.height === 'function' ? top.height(node, { nodes }) : top?.height,
      top?.supportHeight?.(node, x, z, { nodes }),
      top?.boundary?.(node),
      capabilities.surfaces?.custom?.(node),
    ])
    at('roofs', () => [capabilities.roofs?.outline(node), capabilities.roofs?.heightAt(node, x, z)])
    at('ceilingCut', () => [
      capabilities.ceilingCut?.buildCeilingHole(node),
      capabilities.ceilingCut?.holesFor?.(node),
    ])
    const position = (node as { position?: unknown }).position
    if (Array.isArray(position) && position.length === 3)
      at('movable.resolvePosition', () =>
        capabilities.movable?.resolvePosition?.({
          node,
          position: position as [number, number, number],
          nodes,
        }),
      )
    for (const slot of capabilities.slots?.(node) ?? [])
      at(`paint:${slot.slotId}`, () =>
        capabilities.paint?.getEffectiveMaterial?.({
          node,
          role: slot.slotId,
          nodes,
          materials: materials as never,
        }),
      )
    at('ports', () => def.ports?.(node, { revision: 0, nodes }))
    at('cuts', () => capabilities.cuts?.(node, { nodes }))
    at('floorPlaced', () => [
      capabilities.floorPlaced?.footprint?.(node, { nodes }),
      capabilities.floorPlaced?.footprints?.(node, { nodes }),
    ])
    at('alignmentFootprint', () => capabilities.alignmentFootprint?.(node, nodes))
    at('dragBounds', () => capabilities.dragBounds?.(node, nodes))
    at('placementNotice', () => def.placementNotice?.(node, { nodes }))
    at('floorplanDependencies', () => def.floorplanDependencies?.(node, nodes))
    at('tree', () => [
      def.tree?.hidden?.(node, nodes),
      def.tree?.label?.(node, nodes),
      def.tree?.childIds?.(node, nodes),
    ])
    at('quickActions', () =>
      def.quickActions?.({ node, nodes }).map(({ id, label, disabled }) => ({
        id,
        label,
        disabled,
      })),
    )
    at('connectedMove', () => def.connectedMove?.(node, node, nodes))
    const parametrics = def.parametrics
    pending.clear()
    pending.add(node.id as AnyNodeId)
    at('parametrics', () => [
      parametrics?.invariants?.map((check) => check(node)),
      parametrics?.derive?.(node, {}, node),
      parametrics?.reconcile?.(node, node, nodes),
      parametrics?.onDelete?.(node, nodes, pending, pending),
      parametrics?.onDeleteCascade?.(node, nodes, pending, pending),
    ])
  }
  return results
}

function open(name: SceneName, snapshot: SceneSnapshot): DetachedScene {
  return openDetachedScene(snapshot, {
    base: { kind: 'draft', id: name, updatedAt: '2026-11-29T00:00:00.000Z' },
    context: {
      activeLevelId: null,
      selection: [],
      units: 'metric',
      catalogVersion: 'fixture',
      registryVersions: captureRegistryVersions(),
    },
    ids: effectIds(`explicit-runtime:${name}`),
  })
}

/** A computation in steps, so two scenes can run them in turn. Each step returns plain data. */
const STEPS: Record<string, (scene: DetachedScene) => Record<string, unknown>> = {
  // Every derived write the document owes, on every level.
  reconcile: (scene) => {
    scene.host().reconcile()
    return { patch: plain(scene.patch()) }
  },
  definitionHooks: (scene) =>
    scene.run(() => {
      const { nodes, materials } = scene.store.getState()
      return definitionHooks(nodes as Nodes, materials)
    }),
  verifyScene: (scene) => ({
    result: plain(
      scene.execute(AGENT_OPERATIONS.verify_scene, {} as never, { activeLevelId: null }),
    ),
  }),
}

/** The entries of two step results that differ, the first few named. */
function differences(expected: Record<string, unknown>, received: Record<string, unknown>) {
  const keys = [...new Set([...Object.keys(expected), ...Object.keys(received)])]
  const differing = keys.filter(
    (key) => JSON.stringify(expected[key]) !== JSON.stringify(received[key]),
  )
  return { count: differing.length, first: differing.slice(0, 12) }
}

type Access = { member: string; at: string }

/** Records every call on the editor's store, with the frame that made it. */
function watchEditorStore() {
  const accesses: Access[] = []
  const store = useScene as unknown as Record<string, (...args: unknown[]) => unknown>
  const members = ['getState', 'setState', 'subscribe'] as const
  const originals = members.map((member) => store[member]!)
  members.forEach((member, index) => {
    const original = originals[index]!
    store[member] = (...args: unknown[]) => {
      accesses.push({ member, at: callerOf(new Error().stack ?? '') })
      return original.apply(useScene, args)
    }
  })
  return {
    accesses,
    stop: () => {
      members.forEach((member, index) => {
        store[member] = originals[index]!
      })
    },
  }
}

const SELF = new URL(import.meta.url).pathname

/** The nearest frame in this package's source, else the nearest frame outside this file. */
function callerOf(stack: string): string {
  const frames = stack
    .split('\n')
    .slice(1)
    .map((line) => line.match(/\(?(\/[^():]+):(\d+):\d+\)?$/))
    .filter((match): match is RegExpMatchArray => Boolean(match) && match![1] !== SELF)
    .map((match) => `${match[1]!.replace(/^.*\/packages\//, '')}:${match[2]}`)
  return frames.find((frame) => frame.startsWith('nodes/src/')) ?? frames[0] ?? 'unknown'
}

function countBySite(accesses: Access[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const { member, at } of accesses) {
    const key = `useScene.${member}() from ${at}`
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

describe('built-in kinds compute on the scene they are handed', () => {
  const fixtures = Object.keys(FIXTURES) as FixtureName[]
  const names: SceneName[] = [...fixtures, 'house branch']
  const snapshots = {} as Record<SceneName, SceneSnapshot>
  const alone = {} as Record<SceneName, Record<string, Record<string, unknown>>>
  const together = {} as Record<SceneName, Record<string, Record<string, unknown>>>
  for (const name of names) {
    alone[name] = {}
    together[name] = {}
  }
  let editorStoreAccesses: Access[] = []
  let restoreRegistry: () => void = () => {}
  let editorDocument: SceneSnapshot

  beforeAll(async () => {
    restoreRegistry = nodeRegistry._snapshot()
    nodeRegistry._reset()
    await loadPlugin(builtinPlugin)
    // A process whose viewer has mounted the item system has this check registered.
    registerWallObjectSceneCheck()
    for (const name of fixtures) snapshots[name] = await canonical(name)
    snapshots['house branch'] = edited(snapshots.house, 0.21)
    editorDocument = sceneDocumentOf(useScene)

    // Alone: the editor's store holds the very scene being computed, as in a one-scene process.
    for (const name of names) {
      loadCanonicalSnapshot(useScene, snapshots[name])
      const scene = open(name, snapshots[name])
      try {
        for (const [step, run] of Object.entries(STEPS)) alone[name][step] = run(scene)
      } finally {
        scene.dispose()
      }
    }

    // Together: every scene open at once and stepped in turn, while the editor's store holds
    // another edit of the house.
    loadCanonicalSnapshot(useScene, edited(snapshots.house, 0.37))
    const watch = watchEditorStore()
    const scenes = names.map((name) => [name, open(name, snapshots[name])] as const)
    try {
      for (const [step, run] of Object.entries(STEPS))
        for (const [name, scene] of scenes) together[name][step] = run(scene)
    } finally {
      watch.stop()
      for (const [, scene] of scenes) scene.dispose()
    }
    editorStoreAccesses = watch.accesses
  }, 300_000)

  afterAll(() => {
    loadCanonicalSnapshot(useScene, editorDocument)
    restoreRegistry()
  })

  test('the fixtures hold the kinds whose hooks are computed', () => {
    const kinds = names.flatMap((name) =>
      Object.values(snapshots[name].nodes).map((node): string => node.type),
    )
    expect([...new Set(kinds)]).toEqual(
      expect.arrayContaining([
        'ceiling',
        'door',
        'item',
        'roof',
        'slab',
        'stair',
        'wall',
        'window',
      ]),
    )
  })

  for (const name of names)
    for (const step of Object.keys(STEPS))
      test(`${name}: ${step} gives what it gives alone`, () => {
        expect(differences(alone[name][step]!, together[name][step]!)).toEqual({
          count: 0,
          first: [],
        })
      })

  test("no computation reads or writes the editor's store", () => {
    expect(countBySite(editorStoreAccesses)).toEqual({})
  })
})
