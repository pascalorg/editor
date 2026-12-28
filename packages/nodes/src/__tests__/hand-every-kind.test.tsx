/**
 * Every kind that is put down by hand, moved everywhere it goes: what is shown in hand is what the
 * release writes, drawn where it is then drawn. Refused, it is still drawn, where it is pointed.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  getEffectiveNode,
  isRegistryMovable,
  nodeRegistry,
  nodeType,
  objectId,
  registerNode,
  type SiteNode,
  sceneRegistry,
  useLiveTransforms,
  useScene,
  useShownNode,
  worldPoses,
} from '@pascal-app/core'
import {
  duplicateNodeAndPickUp,
  PlacementFamilyTool,
  sceneLayout,
  useEditor,
  usePlacementPreview,
} from '@pascal-app/editor'
import { NodeRenderer, withLiveTransform } from '@pascal-app/viewer'
import { cameraPoseStore } from '@pascal-app/viewer/ui'
import { act } from '@react-three/test-renderer'
import { Box3, type Mesh, type Object3D, Vector3 } from 'three'
import type { CompilerStandIn } from '../../../viewer/src/engine/compiler/stand-in'
import {
  boxAsset,
  boxRecipe,
  installMountedScene,
  LevelScene,
  mount,
  mountCompiled,
  preloadItemModels,
  RegisteredSystems,
  SceneSystems,
  settle,
} from './harness'
import {
  building,
  HOSTS,
  isDrawn,
  level,
  nodes,
  openScene,
  PLACED,
  PLACES,
  point,
  takes,
} from './placement-table'

installMountedScene()
const seenFrom = cameraPoseStore.getState()
const { Element } = globalThis
afterEach(() => {
  cameraPoseStore.setState(seenFrom, true)
  Object.assign(globalThis, { Element })
})
beforeEach(() => {
  Object.assign(window, { location: { search: '' } })
  Object.assign(globalThis, {
    Element: class {
      closest() {
        return null
      }
    },
  })
})

const round = (v: number) => Math.round(v * 1e3) / 1e3 + 0
type Root = { scene: { findAll(is: (at: { instance?: { name?: string } }) => boolean): unknown[] } }
/** The box in the world of what is drawn of a node, whoever draws it. */
function drawnBox(id: string, renderer: Root) {
  const box = new Box3()
  const add = (mesh: Mesh) => {
    mesh.geometry.computeBoundingBox()
    if (mesh.geometry.boundingBox && mesh.name !== 'cutout')
      box.union(mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld))
  }
  // What has no position of its own is shown by a preview.
  const [preview] = renderer.scene.findAll((at) => at.instance?.name === 'placement-preview')
  const own =
    (preview as { instance: Object3D } | undefined)?.instance ??
    sceneRegistry.nodes.get(id as AnyNodeId)
  if (!own) return 'not drawn'
  const { nodeId, compiler } = own as unknown as CompilerStandIn
  if (nodeId) for (const mesh of compiler.outline(id)) add(mesh)
  else {
    own.updateWorldMatrix(true, true)
    own.traverseVisible((at) => void ((at as Mesh).isMesh && add(at as Mesh)))
  }
  if (box.isEmpty()) return 'empty'
  return [...box.min.toArray(), ...box.max.toArray()].map(round)
}
/** How much is drawn of every host, and where: a hole in one, or one filled, changes that. */
const hostsDrawn = () =>
  HOSTS.map(({ id }) => {
    const own = sceneRegistry.nodes.get(id as AnyNodeId) as (Object3D & CompilerStandIn) | undefined
    const meshes: Mesh[] = []
    if (own?.nodeId) meshes.push(...(own.compiler.outline(id) as Mesh[]))
    else {
      // What hangs on it is not of it.
      const others = new Set([...sceneRegistry.nodes.values()].filter((at) => at !== own))
      const visit = (at: Object3D) => {
        if (!at.visible || others.has(at)) return
        if ((at as Mesh).isMesh) meshes.push(at as Mesh)
        for (const child of at.children) visit(child)
      }
      if (own) visit(own)
    }
    let sum = 0
    const [p, q, r] = [new Vector3(), new Vector3(), new Vector3()]
    for (const { geometry } of meshes) {
      const { position } = geometry.attributes
      const { index } = geometry
      const corner = (i: number, to: Vector3) =>
        to.fromBufferAttribute(position!, index ? index.getX(i) : i)
      for (let i = 0; i < (index ?? position)!.count; i += 3) {
        corner(i, p)
        const [middle, u, v] = [p.clone(), corner(i + 1, q).clone(), corner(i + 2, r).clone()]
        middle.add(u).add(v)
        const area = u.sub(p).cross(v.sub(p)).length()
        sum += area * (100 + middle.x + 2 * middle.y + 3 * middle.z)
      }
    }
    return `${id} ${Math.round(sum * 10) / 10}`
  })
/** What it says of itself, as it is shown and as it is stored. */
const said = (id: string) => {
  const node = nodes()[id]!
  if (!('position' in node)) return {}
  const pose = useLiveTransforms.getState().get(id as AnyNodeId)
  // No turn and one of nothing are the same.
  return plain({ rotation: 0, ...withLiveTransform(getEffectiveNode(node), pose) } as AnyNode)
}
const TURN = (3 * Math.PI) / 4
/** The way it looks in the world, where it stands upright. */
const facing = (node: AnyNode) => {
  const [side, up] = worldPoses({ ...nodes(), [node.id]: node }, { explicitParents: true }).pose(
    node.id,
  )!.axes
  return up[1] > 0.99 && side.map((v) => Math.round(v * 100) + 0)
}
const plain = (node: AnyNode) =>
  JSON.parse(
    JSON.stringify({ ...node, metadata: undefined }, (_, v) =>
      typeof v === 'number' ? round(v) : (v ?? undefined),
    ),
  )

function OnSite() {
  const held = (useShownNode(building.parentId) as SiteNode).children
  return held.filter((id) => id !== building.id).map((id) => <NodeRenderer key={id} nodeId={id} />)
}

/** A box that hangs by a plane off its middle. */
const hung = (attachTo: 'wall-side' | 'ceiling', position: number[], rotation = [0, 0, 0]) => ({
  recipe: {
    ...boxRecipe,
    version: 2,
    mounting: { attachTo, reference: 'plane' },
    surfaces: [{ id: 'plane', label: 'Plane', position, rotation, size: [0.1, 0.1] }],
  },
})
const [design] = PLACED.filter(({ kind }) => kind === 'procedural-item')
const { recipe: hangs } = hung('ceiling', [0, 0, 0])
const recessed = { ...hangs, cuts: [{ shape: 'rect', size: [0.1, 0.1] }] }
const [item] = PLACED.filter(({ kind }) => kind === 'item')
const onCeiling = { ...boxAsset, attachTo: 'ceiling' }
const cutter = {
  kind: 'script',
  script: 'a'.repeat(64),
  artifact: 'b'.repeat(64),
  manifest: {
    bounds: { min: [-0.05, 0, -0.05], max: [0.05, 0.2, 0.05] },
    triangles: 12,
    cutters: [
      {
        host: 'mounted',
        polygon: [
          [-0.05, -0.05],
          [0.05, -0.05],
          [0.05, 0.05],
          [-0.05, 0.05],
        ],
        minY: -0.1,
        maxY: 0.2,
      },
    ],
  },
}
const [shelf] = PLACED.filter(({ kind }) => kind === 'shelf')
const KINDS = [
  ...PLACED.filter((each) => !isDrawn(each)),
  {
    ...design!,
    name: 'design for a wall',
    content: hung('wall-side', [0, 0.1, -0.05], [-Math.PI / 2, 0, 0]),
  },
  { ...design!, name: 'design for a ceiling', content: hung('ceiling', [0, 0.2, 0]) },
  { ...design!, name: 'recessed design', content: { recipe: recessed } },
  { ...item!, name: 'recessed item', content: { asset: { ...onCeiling, recessed: true } } },
  { ...item!, name: 'item let into a ceiling', content: { asset: onCeiling, source: cutter } },
  { ...item!, name: 'item let into a floor', content: { asset: boxAsset, source: cutter } },
  { ...shelf!, name: 'a kind of a plugin', kind: 'sample:shelf' },
]
beforeEach(() => {
  if (nodeRegistry.has('sample:shelf')) return
  const { defaults, ...definition } = nodeRegistry.get('shelf')!
  registerNode({
    ...definition,
    kind: 'sample:shelf',
    defaults,
    schema: definition.schema.extend({
      id: objectId('sample:shelf'),
      type: nodeType('sample:shelf'),
    }),
  } as never)
})

for (const compiled of [false, true])
  for (const placed of KINDS)
    test(`${placed.name}, ${compiled ? 'compiled' : 'by its renderer'}`, async () => {
      openScene()
      // Seen straight on: what is new faces the way it is looked at.
      cameraPoseStore.setState({ pose: { position: [1, 0, 0], target: [0, 0, 0] } } as never)
      await preloadItemModels()
      useEditor.setState({
        mode: 'build',
        tool: placed.kind,
        toolDefaults: { [placed.kind]: placed.content },
        selectedItem: (placed.content.asset as never) ?? null,
        phase: 'structure',
        workspaceMode: 'edit',
        viewLayouts: { edit: sceneLayout('3d') },
        gridSnapStep: 0.5,
      } as never)
      const renderer = await (compiled ? mountCompiled : mount)(
        <>
          <LevelScene building={building} level={level} posed />
          <SceneSystems />
          <RegisteredSystems />
          <OnSite />
          <group position={building.position} rotation={building.rotation}>
            <PlacementFamilyTool />
          </group>
        </>,
      )
      await settle(renderer)
      const valid = () => usePlacementPreview.getState().valid
      const before = nodes()
      for (const place of PLACES) {
        await point('move', place, '3d')
        if (!valid()) continue
        await point('click', place, '3d')
        if (nodes() !== before) break
      }
      const id = takes(before, placed.kind)
      useEditor.setState({ mode: 'select', tool: null } as never)
      if (!isRegistryMovable(nodes()[id]!)) return
      // Past a quarter turn, where a turn has two names in angles about three axes.
      const { rotation } = nodes()[id] as { rotation?: number | number[] }
      const turn = Array.isArray(rotation) ? [0, TURN, 0] : TURN
      if (rotation !== undefined && nodes()[id]!.parentId === level.id)
        await act(async () => useScene.getState().updateNode(id as AnyNodeId, { rotation: turn }))
      await settle(renderer)
      // Some kinds are drawn compiled or not at all.
      if (drawnBox(id, renderer) === 'not drawn' && !compiled) return
      const wrong: string[] = []
      const see = (what: string, a: unknown, b: unknown) => {
        if (JSON.stringify(a) !== JSON.stringify(b))
          wrong.push(`${what}: ${JSON.stringify(a)} | ${JSON.stringify(b)}`)
      }
      const compare = (what: string, held: string[], down: string[]) =>
        held.forEach((host, i) => {
          // A fence that is only stood by is fitted to it once it is put down, and a curtain wall
          // is given its fine parts then.
          if (host.startsWith('fence') && !placed.kind.startsWith('fence')) return
          if (host.startsWith('wall_glass') && compiled) return
          see(what, host, down[i])
        })
      for (const place of PLACES) {
        const stands = drawnBox(id, renderer)
        await act(async () => useEditor.getState().setMovingNode(nodes()[id]! as never))
        await point('move', place, '3d')
        await settle(renderer)
        const [box, words, hosts] = [drawnBox(id, renderer), said(id), hostsDrawn()]
        const { node: asked } = usePlacementPreview.getState()
        if (!valid() && 'position' in words && asked && facing(asked))
          see(`${place.name} refused, turned`, facing(words), facing(asked))
        if (!valid()) {
          // A door as low as a railing has nothing to draw, in hand or not.
          if (typeof box === 'string' && box !== stands)
            wrong.push(`${place.name}: refused, ${box}`)
          // It is under the pointer, or right by it: on the ground if that was found through the
          // face, and a window as far above as its sill is high.
          const [x, y, z] = new Vector3(...place.at).applyMatrix4(
            sceneRegistry.nodes.get(level.id)!.matrixWorld,
          )
          if (typeof box !== 'string') {
            const off = (at: number, i: number) => Math.max(box[i]! - at, at - box[i + 3]!, 0)
            if (off(x, 0) > 1.1 || off(z, 2) > 1.1 || box[1]! > y + 1.45)
              wrong.push(`${place.name}: refused, ${box} for ${[x, y, z].map(round)}`)
          }
          await act(async () => useEditor.getState().setMovingNode(null as never))
          await settle(renderer)
          continue
        }
        await point('click', place, '3d')
        await settle(renderer)
        see(`${place.name} drawn`, box, drawnBox(id, renderer))
        compare(`${place.name} opened`, hosts, hostsDrawn())
        const written = said(id)
        for (const field of new Set([...Object.keys(words), ...Object.keys(written)]))
          see(`${place.name} ${field}`, words[field], written[field])
      }
      // A copy opens what it is held on as it will once it is put down, and leaves its own as it is.
      for (const { at, ...on } of PLACES) {
        // Beside its own: two openings in one place are none.
        const place = { ...on, at: [at[0] - 0.4, at[1], at[2]] as typeof at }
        const before = nodes()
        await act(async () => void duplicateNodeAndPickUp(before[id]! as never))
        await settle(renderer)
        await point('move', place, '3d')
        await settle(renderer)
        const held = hostsDrawn()
        const takesIt = valid()
        if (takesIt) await point('click', place, '3d')
        await act(async () => useEditor.getState().setMovingNode(null as never))
        await settle(renderer)
        compare(`${place.name} copied${takesIt ? '' : ', refused'}`, held, hostsDrawn())
        const made = Object.keys(nodes()).filter((one) => !before[one])
        await act(async () => useScene.getState().deleteNodes(made as AnyNodeId[]))
        await settle(renderer)
      }
      expect(wrong).toEqual([])
    }, 60_000)
