import { expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeDefinition, nodeRegistry, sceneRegistry } from '@pascal-app/core'
import type { AssetTierLevel, AssetTiers } from '@pascal-app/core/registry'
import { Group, Matrix4, PerspectiveCamera, Sphere, Vector3 } from 'three'
import type { ViewerEngine } from '../../engine'
import { VisualTiers } from './visual-tiers'

type Statue = AnyNode & { model: string }

const statue = (id: string, model = 'bronze') =>
  ({ id, type: 'lot:statue', parentId: 'level_park', model }) as unknown as Statue

/** Levels made of the kind's own fields. Nothing here is an item or has its asset. */
const tiers = ({ model }: Statue): AssetTiers<Statue> => ({
  bounds: () => ({ min: [-1, 0, -1], max: [1, 2, 1] }),
  standIns: () => ({ direct: true, mid: false, far: null }),
  mesh: (level: AssetTierLevel) =>
    level === 2
      ? null
      : {
          key: `${model}:${level}`,
          file: `/${model}-${level}.glb`,
          load: (placed) => ({ ...placed, model: `${model}-${level}` }),
        },
})

function fixture() {
  const camera = new PerspectiveCamera(50, 1, 0.1, 2000)
  camera.position.set(0, 1, 5)
  camera.updateMatrixWorld()
  const at = new Matrix4()
  const engine = {
    camera,
    renderer: {},
    viewportSize: { width: 800, height: 800 },
    compiler: { storeys: new Map(), identity: { nodes: new Map() } },
    onFrame: () => () => {},
    requestFrame() {},
    invalidateShadows() {},
  } as unknown as ViewerEngine
  const levels = new VisualTiers(engine, {
    world: () => at,
    storeyOf: () => 'level_park',
    madeLevel: () => undefined,
  })
  return { at, levels }
}

test('any kind whose adapter says its levels is tiered: chosen here, loaded by the kind', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const parents: unknown[] = []
  const loads: string[] = []
  const root = new Group()
  const compiledAsset = {
    eligible: () => true,
    tiers: (node: Statue) => (node.model === 'plain' ? null : tiers(node)),
    loadSphere: ({ id }: Statue, parent?: Matrix4) => {
      parents.push(parent)
      return new Sphere(new Vector3(0, 0, id === 'near' ? 0 : -200), 1)
    },
    load: async ({ model }: Statue) => {
      loads.push(model)
      return { root, release() {} }
    },
  }
  nodeRegistry._register({
    kind: 'lot:statue',
    schemaVersion: 1,
    capabilities: {},
    compiledAsset,
  } as unknown as AnyNodeDefinition)
  const park = new Group()
  sceneRegistry.nodes.set('level_park', park)
  const { at, levels } = fixture()
  try {
    const node = statue('near')
    const near = levels.select(node)!
    expect(near).toMatchObject({ level: 0, mesh: 'bronze:0' })
    expect(levels.selected(node)).toEqual({ level: 0, mesh: 'bronze:0' })

    let started = 0
    const leave = near.turn!(() => started++)!
    await Promise.resolve()
    expect(started).toBe(1)
    expect(parents).toEqual([park.matrixWorld])
    const loaded = await near.load(compiledAsset as never, node, {} as never)
    expect(loaded!.root).toBe(root)
    expect(loads).toEqual(['bronze-0'])
    leave()

    // Far off this kind draws nothing, and a model with one mesh is not tiered at all.
    at.makeTranslation(0, 0, -1500)
    expect(levels.select(statue('far'))).toMatchObject({ level: 2, mesh: null })
    expect(levels.select(statue('single', 'plain'))).toBeUndefined()
    expect(levels.selected(statue('single', 'plain'))).toBeUndefined()
  } finally {
    levels.dispose()
    sceneRegistry.nodes.delete('level_park')
    restoreRegistry()
  }
})
