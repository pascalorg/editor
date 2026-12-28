import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  emitter,
  getSurfaceProvider,
  ItemNode,
  LevelNode,
  registerNode,
  resolveSurfacePlacement,
  ShelfNode,
  SlabNode,
  sceneRegistry,
  spatialGridManager,
  useRegistry,
  useScene,
  useShownNode,
} from '@pascal-app/core'
import {
  frame,
  nodeLevelFrame,
  ProceduralItemNode,
  type Recipe,
  transformPoint,
} from '@pascal-app/core/procedural-items'
import {
  PlacementFamilyTool,
  sceneLayout,
  useEditor,
  useInteractionScope,
  useKeyboard,
  useMovingNode,
  usePlacementPreview,
} from '@pascal-app/editor'
import { NodeChildren, useViewer } from '@pascal-app/viewer'
import { extend, useFrame } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { useRef } from 'react'
import { Group, Line, type Matrix4, Path, Vector3 } from 'three'
import { FloorplanPlacementPreviewLayer } from '../../../editor/src/components/editor-2d/renderers/floorplan-placement-preview-layer'
import { FloorplanRegistryLayer } from '../../../editor/src/components/editor-2d/renderers/floorplan-registry-layer'
import { sfxEmitter } from '../../../editor/src/lib/sfx-bus'
import {
  CatalogMover,
  installMountedScene,
  mountCompiled,
  placementNode,
  placementObject,
  SceneSystems,
  settle,
} from '../__tests__/harness'
import { cabinetDefinition, cabinetModuleDefinition } from '../cabinet/definition'
import { CabinetModuleNode, CabinetNode } from '../cabinet/schema'
import { proceduralItemDefinition } from '../procedural-item/definition'
import { shelfDefinition } from '../shelf/definition'
import { itemDefinition } from './definition'
import { buildItemFloorplan } from './floorplan'

class SvgNode extends Group {
  // Keep R3F from interpreting this SVG attribute as a pierced Three.js property.
  'data-node-id': string | undefined = undefined
  'data-invalid': boolean | undefined = undefined
  'data-floorplan-placement-preview': boolean | undefined = undefined
  'data-floorplan-placement-dimensions': boolean | undefined = undefined
  setAttribute(name: string, value: unknown) {
    ;(this as unknown as Record<string, unknown>)[name] = value
  }
  removeAttribute(name: string) {
    delete (this as unknown as Record<string, unknown>)[name]
  }
}
extend({
  G: SvgNode,
  ForeignObject: SvgNode,
  Div: SvgNode,
  Rect: SvgNode,
  Polygon: SvgNode,
  Circle: SvgNode,
  Text: SvgNode,
  Image: SvgNode,
  Defs: SvgNode,
  Pattern: SvgNode,
  Polyline: SvgNode,
})
const recipe: Recipe = {
  version: 1,
  name: 'Box',
  description: '',
  parameters: [
    { id: 'width', label: 'Width', default: 0.2, min: 0.1, max: 1, step: 0.1, unit: 'm' },
  ],
  constraints: [],
  slots: [{ id: 'body', label: 'Body', color: '#ffffff' }],
  parts: [
    {
      id: 'body',
      label: 'Body',
      count: 1,
      shapes: [
        { id: 'box', primitive: 'box', size: [0.2, 0.2, 0.2], position: [0, 0.1, 0], slot: 'body' },
      ],
    },
  ],
  surfaces: [],
}
const asset = {
  id: 'box',
  name: 'Box',
  category: 'furniture',
  src: '/box.glb',
  thumbnail: '',
  dimensions: [0.2, 0.2, 0.2],
}
const hostKinds = ['shelf', 'counter', 'bar', 'item', 'named', 'generated'] as const
installMountedScene({
  nodes: [
    itemDefinition,
    proceduralItemDefinition,
    shelfDefinition,
    cabinetDefinition,
    cabinetModuleDefinition,
  ],
  modelSize: () => [0.2, 0.2, 0.2],
})
let globals: Record<string, PropertyDescriptor | undefined>
beforeEach(() => {
  extend({ Line: SvgNode, Path: SvgNode })
  useViewer.setState({ previewSelectedIds: [] })
  globals = Object.fromEntries(
    ['window', 'document', 'PointerEvent'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ]),
  )
  const svg = {
    getBoundingClientRect: () => ({ left: -100, right: 100, top: -100, bottom: 100 }),
    createSVGPoint: () => ({
      x: 0,
      y: 0,
      matrixTransform() {
        return { x: this.x, y: this.y }
      },
    }),
  }
  // The floor-plan layer and its move overlay listen on `window` and measure an SVG scene.
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), {
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
    }),
    PointerEvent: class extends Event {
      constructor(
        type: string,
        { bubbles, isTrusted: _, ...props }: EventInit & { isTrusted?: boolean },
      ) {
        super(type, { bubbles })
        Object.assign(this, props)
      }
    },
    document: Object.assign(new EventTarget(), {
      body: { style: {} },
      activeElement: null,
      querySelector: () => ({
        ownerSVGElement: svg,
        getScreenCTM: () => ({ inverse: () => ({}) }),
      }),
    }),
  })
  useInteractionScope.getState().end()
  useEditor.setState({
    viewLayouts: { edit: sceneLayout('2d') },
    mode: 'select',
    tool: 'item',
    movingNodeOrigin: '2d',
    placementDragMode: false,
  })
  useEditor.getState().setSnappingMode('item', 'off')
  useScene.temporal.getState().pause()
  useScene.temporal.getState().clear()
})
afterEach(() => {
  extend({ Line, Path })
  for (const k of Object.keys(globals)) {
    if (globals[k]) Object.defineProperty(globalThis, k, globals[k]!)
    else Reflect.deleteProperty(globalThis, k)
  }
})

function fixture(
  kind: (typeof hostKinds)[number],
  childKind: 'item' | 'procedural-item',
  nested: boolean,
) {
  const level = LevelNode.parse({ id: 'level_f1' })
  const slab = SlabNode.parse({
    id: 'slab_f1',
    parentId: level.id,
    elevation: 0.6,
    polygon: [
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, 10],
    ],
  })
  const lower = SlabNode.parse({ ...slab, id: 'slab_lower', elevation: 0.2 })
  const ancestor = ItemNode.parse({
    id: 'item_ancestor',
    parentId: level.id,
    asset: { ...asset, dimensions: [8, 1, 8] },
    position: [1, 0, 1],
    rotation: [0, 0.3, 0],
    supportSlabId: slab.id,
  })
  const common = {
    parentId: nested ? ancestor.id : level.id,
    position: [2, nested ? 1 : 0, 3],
    supportSlabId: nested ? undefined : slab.id,
  }
  const module = CabinetModuleNode.parse({
    id: 'cabinet-module_f1',
    width: 2,
    depth: 1,
    position: [0, 0.1, 0],
  })
  let host: AnyNode
  if (kind === 'shelf')
    host = ShelfNode.parse({
      ...common,
      width: 2,
      depth: 1,
      height: 2,
      rows: 3,
      rotation: [0, 0.6, 0],
    })
  else if (kind === 'counter' || kind === 'bar')
    host = CabinetNode.parse({
      ...common,
      rotation: 0.6,
      children: [module.id],
      withCountertop: true,
      barLedge: kind === 'bar' ? { edge: 'back', height: 1.2, depth: 0.4 } : undefined,
    })
  else if (kind === 'item')
    host = ItemNode.parse({
      ...common,
      asset: { ...asset, dimensions: [2, 1, 2] },
      rotation: [0, 0.6, 0],
    })
  else
    host = ProceduralItemNode.parse({
      ...common,
      rotation: [0, 0.6, 0],
      recipe: {
        ...recipe,
        parts: [
          {
            ...recipe.parts[0]!,
            shapes: [{ ...recipe.parts[0]!.shapes[0]!, size: [3, 1, 3], position: [0, 0.5, 0] }],
          },
        ],
        surfaces:
          kind === 'named'
            ? [
                {
                  id: 'top',
                  label: 'Top',
                  position: [0.2, 1, 0.1],
                  rotation: [0, 0.4, 0],
                  size: [2, 2],
                },
              ]
            : [],
      },
    })
  const child =
    childKind === 'item'
      ? ItemNode.parse({ asset, parentId: host.id, rotation: [0, 0.2, 0] })
      : ProceduralItemNode.parse({ recipe, parentId: host.id, rotation: [0, 0.2, 0] })
  const nodes: Record<AnyNodeId, AnyNode> = {
    [level.id]: { ...level, children: [slab.id, lower.id, nested ? ancestor.id : host.id] },
    [slab.id]: slab,
    [lower.id]: lower,
    [host.id]: host,
    [child.id]: child,
  }
  if (nested) nodes[ancestor.id] = { ...ancestor, children: [host.id] }
  if (host.type === 'cabinet') nodes[module.id] = { ...module, parentId: host.id }
  useScene.setState({ nodes, rootNodeIds: [level.id], dirtyNodes: new Set(), readOnly: false })
  const scene = createSceneApi(useScene)
  const surfaces = getSurfaceProvider(host).surfaces?.(host, { scene }) ?? []
  const surface = kind === 'bar' ? surfaces.find((s) => s.label === 'Bar ledge')! : surfaces.at(-1)
  const center = surface?.region.center ?? [0, 0]
  const hit = surface
    ? transformPoint(frame([...surface.position], [...(surface.rotation ?? [0, 0, 0])]), [
        center[0],
        0,
        center[1],
      ])
    : ([0, 1, 0] as [number, number, number])
  const pose = resolveSurfacePlacement({
    host,
    childKind,
    childFootprint: { size: [0.2, 0.2, 0.2], rotationY: 0.2 },
    hit: { point: hit, normalWorldY: 1 },
    scene,
  })!
  expect(pose).not.toBeNull()
  const stored = pose.childFrame === 'surface-local' ? pose.surfaceLocal! : pose
  nodes[child.id] = { ...child, position: [...stored.position], rotation: [0, stored.rotationY, 0] }
  nodes[host.id] = {
    ...host,
    children: [...('children' in host ? host.children : []), child.id],
    ...(host.type === 'procedural-item'
      ? { attachments: pose.surfaceId ? { [child.id]: pose.surfaceId } : {} }
      : {}),
  } as AnyNode
  useScene.setState({ nodes })
  spatialGridManager.handleNodeCreated(slab, level.id)
  spatialGridManager.handleNodeCreated(lower, level.id)
  useViewer.setState({
    selection: { levelId: level.id, buildingId: null, zoneId: null, selectedIds: [child.id] },
  })
  useScene.temporal.getState().resume()
  useScene.temporal.getState().clear()
  return {
    child: nodes[child.id] as ItemNode | ProceduralItemNode,
    host,
    level,
    slab,
    baseline: structuredClone(nodes),
  }
}
async function pointer(type: string, p: readonly number[]) {
  await act(async () => {
    window.dispatchEvent(
      Object.assign(new Event(type), {
        clientX: p[0],
        clientY: p[1],
        button: 0,
        pointerId: 1,
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
      }),
    )
  })
}
function RenderedScene({ levelId }: { levelId: AnyNodeId }) {
  const active = useMovingNode()
  useKeyboard()
  const level = useShownNode(levelId) as LevelNode
  const ref = useRef<Group>(null!)
  useRegistry(levelId, 'level', ref)
  return (
    <>
      <group position={[10, 2, -3]} rotation-y={0.4}>
        <group ref={ref}>
          <NodeChildren ids={level.children} />
        </group>
        {active && <PlacementFamilyTool />}
      </group>
      <SceneSystems />
      <FloorplanRegistryLayer />
      <FloorplanPlacementPreviewLayer />
    </>
  )
}
function worldMatrix(id: AnyNodeId) {
  const mesh = sceneRegistry.nodes.get(id)!
  expect(mesh).toBeDefined()
  mesh.updateWorldMatrix(true, false)
  return mesh.matrixWorld.clone()
}
function expectMatrix(actual: Matrix4, expected: Matrix4) {
  actual.elements.forEach((v, i) => {
    expect(v).toBeCloseTo(expected.elements[i]!, 6)
  })
}
function svgPose(renderer: Awaited<ReturnType<typeof create>>, id: AnyNodeId) {
  const entries = renderer.scene.findAll((n) =>
    usePlacementPreview.getState().node?.id === id
      ? n.props['data-floorplan-placement-preview'] !== undefined
      : n.props['data-node-id'] === id,
  )
  expect(entries.length).toBeGreaterThan(0)
  const shapes = entries.flatMap((entry) =>
    entry
      .findAll(
        (n) =>
          n.props.points !== undefined ||
          (n.props.width !== undefined && n.props.height !== undefined),
      )
      .map((n) => ({
        points: n.props.points,
        x: n.props.x,
        y: n.props.y,
        width: n.props.width,
        height: n.props.height,
        transform: n.props.transform,
      })),
  )
  expect(shapes.length).toBeGreaterThan(0)
  return shapes
}
async function spatial(type: 'grid:move' | 'grid:click', point: readonly number[]) {
  await act(async () =>
    emitter.emit(type, {
      position: [point[0], 0, point[1]],
      localPosition: [point[0], 0, point[1]],
      nativeEvent: {},
    } as never),
  )
}
function previewMatrix(renderer: Awaited<ReturnType<typeof create>>) {
  const object = placementObject(renderer)
  object.updateWorldMatrix(true, false)
  return object.matrixWorld.clone()
}
async function moving(child: AnyNode) {
  await act(async () => {
    useEditor.getState().setMovingNode(child)
    useEditor.getState().setMovingNodeOrigin('2d')
  })
}
for (const kind of hostKinds)
  for (const childKind of ['item', 'procedural-item'] as const)
    for (const nested of [false, true]) {
      test(`rendered exit ${kind} ${childKind} nested=${nested}`, async () => {
        const { child, level } = fixture(kind, childKind, nested)
        const renderer = await create(<RenderedScene levelId={level.id} />)
        try {
          await settle(renderer)
          const initial = sceneRegistry.nodes
            .get(level.id)!
            .worldToLocal(new Vector3().setFromMatrixPosition(worldMatrix(child.id)))
          await moving(child)
          await pointer('pointermove', [initial.x, initial.z])
          await pointer('pointermove', [8, 8])
          await settle(renderer)
          expect(usePlacementPreview.getState().valid).toBe(false)
          await spatial('grid:move', [8, 8])
          await settle(renderer)
          const preview = previewMatrix(renderer)
          const plan = svgPose(renderer, child.id)
          await spatial('grid:click', [8, 8])
          await settle(renderer)
          expectMatrix(preview, worldMatrix(child.id))
          expect(svgPose(renderer, child.id)).toEqual(plan)
        } finally {
          await renderer.unmount()
        }
      })
    }
for (const childKind of ['item', 'procedural-item'] as const) {
  test(`pitched named retention renders and commits ${childKind}`, async () => {
    const { child, host, level } = fixture('named', childKind, true)
    const nodes = useScene.getState().nodes
    const generated = structuredClone(nodes[host.id]) as ProceduralItemNode
    generated.recipe.surfaces[0]!.rotation = [0.2, 0.4, 0]
    if (child.type === 'procedural-item') {
      child.recipe = structuredClone(child.recipe)
      child.recipe.parts[0]!.shapes.push({
        id: 'wing',
        primitive: 'box',
        size: [0.15, 0.1, 0.3],
        position: [0.12, 0.05, -0.05],
        slot: 'body',
      })
    }
    useScene.setState({ nodes: { ...nodes, [generated.id]: generated, [child.id]: child } })
    const attachments = structuredClone(generated.attachments)
    const renderer = await create(<RenderedScene levelId={level.id} />)
    try {
      await settle(renderer)
      const initial = sceneRegistry.nodes
        .get(level.id)!
        .worldToLocal(new Vector3().setFromMatrixPosition(worldMatrix(child.id)))
      await moving(child)
      await pointer('pointermove', [initial.x, initial.z])
      await pointer('pointermove', [initial.x, initial.z + 0.1])
      await settle(renderer)
      expect(placementNode().parentId).toBe(host.id)
      const preview = previewMatrix(renderer),
        plan = svgPose(renderer, child.id)
      await pointer('pointerup', [initial.x, initial.z + 0.1])
      await settle(renderer)
      expectMatrix(preview, worldMatrix(child.id))
      expect(svgPose(renderer, child.id)).toEqual(plan)
      expect(useScene.document.get(child.id)).toMatchObject({ surfaceBinding: { target: host.id } })
      expect(
        (useScene.document.get(host.id) as ProceduralItemNode).attachments[child.id],
      ).toBeUndefined()
    } finally {
      await renderer.unmount()
    }
  })
}
for (const yaw of [0.5, 1.77, 3, -2.2])
  test(`canonical exit yaw ${yaw}`, async () => {
    const { child, host, level } = fixture('item', 'item', false)
    const nodes = useScene.getState().nodes
    useScene.setState({
      nodes: { ...nodes, [host.id]: { ...nodes[host.id], rotation: [0, yaw - 0.2, 0] } as AnyNode },
    })
    const renderer = await create(<RenderedScene levelId={level.id} />)
    try {
      await settle(renderer)
      const origin = sceneRegistry.nodes
        .get(level.id)!
        .worldToLocal(new Vector3().setFromMatrixPosition(worldMatrix(child.id)))
      await moving(child)
      await pointer('pointermove', [origin.x, origin.z])
      await pointer('pointermove', [8, 8])
      expect(usePlacementPreview.getState().valid).toBe(false)
      await spatial('grid:move', [8, 8])
      await spatial('grid:click', [8, 8])
      await settle(renderer)
      const committed = useScene.getState().nodes[child.id] as ItemNode
      const levelMatrix = sceneRegistry.nodes.get(level.id)!.matrixWorld
      const rendered = levelMatrix.clone().invert().multiply(worldMatrix(child.id))
      expect(Math.atan2(rendered.elements[8]!, rendered.elements[10]!)).toBeCloseTo(yaw)
      expect(committed.rotation[0]).toBe(0)
      expect(committed.rotation[1]).toBeCloseTo(yaw)
      expect(committed.rotation[2]).toBe(0)
      const geometry = buildItemFloorplan(committed, {
        resolve: (id) => useScene.getState().nodes[id],
      } as never)!
      expect(geometry.kind).toBe('group')
      if (geometry.kind !== 'group') throw new Error('Expected item group')
      const polygon = geometry.children[0]!
      if (polygon.kind !== 'polygon') throw new Error('Expected item footprint')
      const [a, b] = polygon.points
      expect(Math.atan2(-(b![1] - a![1]), b![0] - a![0])).toBeCloseTo(yaw)
    } finally {
      await renderer.unmount()
    }
  })
for (const kind of ['shelf', 'counter', 'bar', 'item', 'named'] as const)
  test(`registry pointer picks up procedural ${kind}`, async () => {
    const { child, level } = fixture(kind, 'procedural-item', false)
    const renderer = await create(<RenderedScene levelId={level.id} />)
    try {
      await settle(renderer)
      const entry = renderer.scene.findAll(
        (n) => n.props['data-node-id'] === child.id && typeof n.props.onPointerDown === 'function',
      )[0]!
      expect(entry).toBeDefined()
      const origin = nodeLevelFrame(child.id, useScene.getState().nodes).position
      await act(async () =>
        entry.props.onPointerDown({
          button: 0,
          clientX: origin[0],
          clientY: origin[2],
          pointerId: 1,
          preventDefault() {},
          stopPropagation() {},
        }),
      )
      await pointer('pointermove', [origin[0] + 6, origin[2]])
      expect(useInteractionScope.getState().scope.kind).toBe('moving')
      await pointer('pointermove', [origin[0] + 6, origin[2]])
      await pointer('pointermove', [25, 25])
      await pointer('pointerup', [25, 25])
      expect(useScene.document.get(child.id)?.parentId).toBe(child.parentId)
      expect(usePlacementPreview.getState().valid).toBe(false)
      await spatial('grid:move', [25, 25])
      await spatial('grid:click', [25, 25])
      await settle(renderer)
      expect(useScene.getState().nodes[child.id]?.parentId).toBe(level.id)
    } finally {
      await renderer.unmount()
    }
  })
test('preview ticks and descendant invalidation survive dirty drains; Escape preserves persisted scene', async () => {
  const { child, level } = fixture('named', 'item', false)
  const lamp = ItemNode.parse({ asset, parentId: child.id, position: [0, 0.2, 0] })
  const nodes = useScene.getState().nodes
  useScene.setState({
    nodes: { ...nodes, [child.id]: { ...child, children: [lamp.id] }, [lamp.id]: lamp },
  })
  const baselineNodes = useScene.getState().nodes
  const baseline = JSON.stringify(baselineNodes)
  let sounds = 0
  const tick = () => {
    sounds++
  }
  sfxEmitter.on('sfx:grid-snap', tick)
  const renderer = await create(<RenderedScene levelId={level.id} />)
  try {
    await settle(renderer)
    await moving(useScene.getState().nodes[child.id]!)
    const origin = nodeLevelFrame(child.id, useScene.getState().nodes).position
    await pointer('pointermove', [origin[0], origin[2]])
    sounds = 0
    for (const p of [
      [8, 8],
      [9, 9],
      [10, 10],
    ]) {
      useScene.getState().dirtyNodes.clear()
      await spatial('grid:move', p)
      expect(useScene.getState().nodes).toBe(baselineNodes)
      expect((placementNode() as ItemNode).position[0]).toBe(p[0])
      await settle(renderer)
    }
    expect(sounds).toBe(2)
    useScene.getState().dirtyNodes.clear()
    await act(async () =>
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })),
    )
    expect(useScene.document.get(lamp.id)).toEqual(lamp)
    expect(JSON.stringify(useScene.getState().nodes)).toBe(baseline)
    expect(useScene.getState().nodes).toBe(baselineNodes)
  } finally {
    sfxEmitter.off('sfx:grid-snap', tick)
    await renderer.unmount()
  }
})

test('nested catalog plan footprint and pickup agree with the mounted mesh', async () => {
  const { child, level } = fixture('shelf', 'item', true)
  const renderer = await create(<RenderedScene levelId={level.id} />)
  try {
    await settle(renderer)
    const local = sceneRegistry.nodes
      .get(level.id)!
      .worldToLocal(new Vector3().setFromMatrixPosition(worldMatrix(child.id)))
    const plan = buildItemFloorplan(
      child as ItemNode,
      { resolve: (id) => useScene.getState().nodes[id] } as never,
    )!
    if (plan.kind !== 'group' || plan.children[0]?.kind !== 'polygon')
      throw new Error('Missing polygon')
    const points = plan.children[0].points
    expect(points.reduce((s, p) => s + p[0], 0) / points.length).toBeCloseTo(local.x)
    expect(points.reduce((s, p) => s + p[1], 0) / points.length).toBeCloseTo(local.z)
    const before = worldMatrix(child.id)
    await moving(child)
    await pointer('pointermove', [local.x, local.z])
    await settle(renderer)
    expectMatrix(worldMatrix(child.id), before)
  } finally {
    await renderer.unmount()
  }
})

test('movement sound follows preview steps rather than the unchanged committed node', async () => {
  const { child, level } = fixture('named', 'item', false)
  let count = 0
  const tick = () => {
    count++
  }
  sfxEmitter.on('sfx:grid-snap', tick)
  const renderer = await create(<RenderedScene levelId={level.id} />)
  try {
    await settle(renderer)
    await moving(child)
    await pointer('pointermove', [0, 0])
    count = 0
    await spatial('grid:move', [8, 8])
    await settle(renderer)
    count = 0
    await spatial('grid:move', [9, 9])
    await settle(renderer)
    await spatial('grid:move', [9, 9])
    await settle(renderer)
    await spatial('grid:move', [10, 10])
    await settle(renderer)
    expect(count).toBe(2)
  } finally {
    sfxEmitter.off('sfx:grid-snap', tick)
    await renderer.unmount()
  }
})

test('fresh procedural preset subtree remains on floor and commits remapped attachment IDs', async () => {
  const { host, child, level, slab } = fixture('named', 'procedural-item', false)
  const nodes = useScene.getState().nodes
  const fresh = { ...nodes[host.id]!, metadata: { isNew: true } }
  // Only what comes into the scene with the mark is placed.
  const { [host.id]: _host, [child.id]: _child, ...before } = nodes
  useScene.setState({ nodes: before })
  useScene.getState().applyNodeChanges({
    create: [fresh, nodes[child.id]!].map((node) => ({
      node: node as AnyNode,
      parentId: node.parentId as AnyNodeId,
    })),
  })
  useScene.temporal.getState().clear()
  const renderer = await create(<RenderedScene levelId={level.id} />)
  try {
    await settle(renderer)
    await moving(fresh)
    await pointer('pointermove', [8, 8])
    await settle(renderer)
    const preview = previewMatrix(renderer)
    await pointer('pointerup', [8, 8])
    await settle(renderer)
    expect(useScene.getState().nodes[host.id]).toBeUndefined()
    expect(useScene.getState().nodes[child.id]).toBeUndefined()
    const committed = Object.values(useScene.getState().nodes).find(
      (n) => n.type === 'procedural-item' && n.parentId === level.id,
    ) as ProceduralItemNode
    expect(committed).toBeDefined()
    expect(committed.position).toEqual([8, slab.elevation, 8])
    expect(committed.children).toHaveLength(1)
    const nested = useScene.getState().nodes[committed.children[0]!]!
    expect(nested.parentId).toBe(committed.id)
    expect(committed.attachments[nested.id]).toBe('top')
    expect(Object.keys(committed.attachments)).toEqual([nested.id])
    expectMatrix(worldMatrix(committed.id), preview)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[committed.id]).toBeUndefined()
    expect(useScene.getState().nodes[nested.id]).toBeUndefined()
  } finally {
    await renderer.unmount()
  }
})

for (const mounting of ['wall', 'roof', 'ceiling'] as const)
  test(`shared frame preserves ${mounting}-mounted item ancestry`, async () => {
    const { WallNode, RoofNode, RoofSegmentNode, CeilingNode } = await import('@pascal-app/core')
    const definitions = await Promise.all([
      import('../wall/definition'),
      import('../roof/definition'),
      import('../roof-segment/definition'),
      import('../ceiling/definition'),
    ])
    for (const def of [
      definitions[0].wallDefinition,
      definitions[1].roofDefinition,
      definitions[2].roofSegmentDefinition,
      definitions[3].ceilingDefinition,
    ]) {
      if (def.renderer?.kind === 'parametric') await def.renderer.module()
      registerNode({ ...def, renderer: def.renderer && { ...def.renderer } } as never)
    }
    const { child, host, level } = fixture('item', 'item', false)
    const nodes = useScene.getState().nodes
    const wall = WallNode.parse({
      parentId: level.id,
      start: [2, 3],
      end: [6, 5],
      thickness: 0.4,
      children: [host.id],
    })
    const roof = RoofNode.parse({ parentId: level.id, position: [2, 0, 3], rotation: 0.3 })
    const segment = RoofSegmentNode.parse({
      parentId: roof.id,
      position: [1, 2, 1],
      rotation: 0.2,
      children: [host.id],
    })
    const ceiling = CeilingNode.parse({
      parentId: level.id,
      polygon: [
        [-20, -20],
        [20, -20],
        [20, 20],
        [-20, 20],
      ],
      children: [host.id],
    })
    const parent = mounting === 'wall' ? wall : mounting === 'roof' ? segment : ceiling
    const mounted = ItemNode.parse({
      ...host,
      parentId: parent.id,
      position: [1, 0.5, 0],
      rotation: [0, 0.2, 0],
      asset: {
        ...(host as ItemNode).asset,
        attachTo: mounting === 'ceiling' ? 'ceiling' : 'wall-side',
      },
      side: 'front',
      ...(mounting === 'roof' ? { roofSegmentId: segment.id, roofFace: 'front' } : {}),
    })
    useScene.setState({
      nodes: {
        ...nodes,
        [host.id]: { ...mounted, children: [child.id] },
        [parent.id]: parent,
        ...(mounting === 'roof' ? { [roof.id]: { ...roof, children: [segment.id] } } : {}),
        [level.id]: { ...level, children: [mounting === 'roof' ? roof.id : parent.id] },
      },
    })
    const renderer = await mountCompiled(<RenderedScene levelId={level.id} />)
    try {
      await settle(renderer)
      const graph = useScene.getState().nodes
      const plan = buildItemFloorplan(child as ItemNode, { resolve: (id) => graph[id] } as never)!
      if (plan.kind !== 'group' || plan.children[0]?.kind !== 'polygon')
        throw new Error('Missing plan footprint')
      const points = plan.children[0].points
      const center = [
        points.reduce((s, p) => s + p[0], 0) / 4,
        points.reduce((s, p) => s + p[1], 0) / 4,
      ]
      const actual = sceneRegistry.nodes
        .get(level.id)!
        .worldToLocal(new Vector3().setFromMatrixPosition(worldMatrix(child.id)))
      expect(center[0]).toBeCloseTo(actual.x)
      expect(center[1]).toBeCloseTo(actual.z)
      const beforeDrag = worldMatrix(child.id)
      await moving(child)
      await pointer('pointermove', center)
      await settle(renderer)
      if (mounting !== 'ceiling') expectMatrix(worldMatrix(child.id), beforeDrag)
      expect(placementNode().parentId).toBe(host.id)
      await pointer('pointermove', [8, 8])
      expect(usePlacementPreview.getState().valid).toBe(false)
      await spatial('grid:move', [8, 8])
      const exit = placementNode() as ItemNode
      expect(exit.parentId).toBe(level.id)
      expect(exit.position[0]).toBeCloseTo(8)
      expect(exit.position[2]).toBeCloseTo(8)
      await settle(renderer)
      const preview = previewMatrix(renderer),
        planPreview = svgPose(renderer, child.id)
      await spatial('grid:click', [8, 8])
      await settle(renderer)
      expectMatrix(worldMatrix(child.id), preview)
      expect(svgPose(renderer, child.id)).toEqual(planPreview)
    } finally {
      await renderer.unmount()
    }
  })

for (const phase of ['retained', 'exited', 'floor'])
  for (const key of ['r', 't'])
    test(`2D family ${key} rotation remains transient until a valid drop ${phase}`, async () => {
      const hosted = phase !== 'floor'
      const { child, host, level } = fixture('item', 'item', false)
      let source = child as ItemNode
      if (!hosted) {
        source = { ...source, parentId: level.id, position: [2, 0, 3] }
        useScene.setState({
          nodes: {
            ...useScene.getState().nodes,
            [source.id]: source,
            [host.id]: { ...host, children: [] } as AnyNode,
            [level.id]: { ...level, children: [source.id] },
          },
        })
      }
      useScene.temporal.getState().clear()
      const renderer = await create(<RenderedScene levelId={level.id} />)
      try {
        await settle(renderer)
        await moving(source)
        const origin = nodeLevelFrame(source.id, useScene.getState().nodes).position
        const point = phase === 'retained' ? [origin[0], origin[2]] : [8, 8]
        await pointer('pointermove', point)
        await pointer('pointermove', point)
        const stored = useScene.document.get(source.id)
        const angle =
          (placementNode() as ItemNode).surfaceRotation ?? (placementNode() as ItemNode).rotation[1]
        await act(async () => window.dispatchEvent(Object.assign(new Event('keydown'), { key })))
        expect(useScene.document.get(source.id)).toBe(stored)
        if (phase !== 'exited') {
          const turned = placementNode() as ItemNode
          expect(turned.surfaceRotation ?? turned.rotation[1]).toBeCloseTo(
            ((Math.round(angle / (Math.PI / 4)) + (key === 'r' ? 1 : -1)) * Math.PI) / 4,
          )
        }
        await pointer('pointermove', [point[0]! + 0.01, point[1]!])
        await pointer('pointerup', [point[0]! + 0.01, point[1]!])
        await settle(renderer)
        if (phase === 'exited') expect(useScene.document.get(source.id)).toBe(stored)
        else expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      } finally {
        await renderer.unmount()
      }
    })
for (const kind of hostKinds)
  for (const childKind of ['item', 'procedural-item'] as const)
    test(`rendered retention ${kind} ${childKind}`, async () => {
      const { child, host, level } = fixture(kind, childKind, true)
      const renderer = await create(<RenderedScene levelId={level.id} />)
      try {
        await settle(renderer)
        const local = sceneRegistry.nodes
          .get(level.id)!
          .worldToLocal(new Vector3().setFromMatrixPosition(worldMatrix(child.id)))
        await moving(child)
        await pointer('pointermove', [local.x, local.z])
        await pointer('pointermove', [local.x + 0.02, local.z])
        await settle(renderer)
        const preview = previewMatrix(renderer),
          plan = svgPose(renderer, child.id)
        expect(placementNode().parentId).toBe(host.id)
        await pointer('pointerup', [local.x + 0.02, local.z])
        await settle(renderer)
        expectMatrix(worldMatrix(child.id), preview)
        expect(svgPose(renderer, child.id)).toEqual(plan)
      } finally {
        await renderer.unmount()
      }
    })

test('Escape is a persistence no-op after an exit preview', async () => {
  const { child, level } = fixture('named', 'procedural-item', false)
  const renderer = await create(<RenderedScene levelId={level.id} />)
  try {
    await settle(renderer)
    const baseline = useScene.getState().nodes
    const baselinePose = worldMatrix(child.id),
      baselinePlan = svgPose(renderer, child.id)
    await moving(child)
    await pointer('pointermove', [0, 0])
    await pointer('pointermove', [8, 8])
    await act(async () =>
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })),
    )
    expect(useScene.getState().nodes).toBe(baseline)
    await settle(renderer)
    expectMatrix(worldMatrix(child.id), baselinePose)
    expect(svgPose(renderer, child.id)).toEqual(baselinePlan)
  } finally {
    await renderer.unmount()
  }
})

function DrawProbe({ draw }: { draw: () => void }) {
  useFrame(draw, 1)
  return null
}
test('exit preview is corrected before the priority-1 draw', async () => {
  const { child, level } = fixture('named', 'procedural-item', true)
  let drawn: Matrix4 | undefined
  const renderer = await create(
    <>
      <RenderedScene levelId={level.id} />
      <DrawProbe
        draw={() => {
          if (sceneRegistry.nodes.has(child.id)) drawn = worldMatrix(child.id)
        }}
      />
    </>,
  )
  try {
    await settle(renderer)
    await moving(child)
    await pointer('pointermove', [0, 0])
    await pointer('pointermove', [8, 8])
    await renderer.advanceFrames(1, 1 / 60)
    const preview = drawn!.clone()
    await pointer('pointerup', [8, 8])
    await settle(renderer)
    expectMatrix(preview, worldMatrix(child.id))
  } finally {
    await renderer.unmount()
  }
})

function MovingCatalog({ source }: { source: ItemNode }) {
  const moving = useInteractionScope((s) => s.scope.kind === 'moving')
  return moving ? <CatalogMover source={source} /> : null
}
test('concurrent catalog cancel restores serialized scene', async () => {
  const { child, level } = fixture('named', 'item', false)
  const renderer = await create(
    <>
      <RenderedScene levelId={level.id} />
      <MovingCatalog source={child as ItemNode} />
    </>,
  )
  try {
    await settle(renderer)
    const baseline = useScene.getState().nodes
    await moving(child)
    await pointer('pointermove', [0, 0])
    await pointer('pointermove', [8, 8])
    await act(async () =>
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })),
    )
    await settle(renderer)
    expect(JSON.stringify(useScene.getState().nodes)).toBe(JSON.stringify(baseline))
  } finally {
    await renderer.unmount()
  }
})
