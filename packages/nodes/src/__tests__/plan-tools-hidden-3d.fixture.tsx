import { expect, mock, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  FenceNode,
  GutterNode,
  LevelNode,
  placementNeeds,
  RoofNode,
  RoofSegmentNode,
  SiteNode,
  SlabNode,
  standsOnGround,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { ToolManager, useEditor, useInteractionScope } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { createRoot } from 'react-dom/client'
import { createTestRenderer, testEngineOptions } from '../../../../fixtures/test-renderer'
import { sceneLayout } from '../../../editor/src/store/view-layout'
import { builtinPlugin } from '../index'
import { FloorplanRegisteredToolLayer } from './editor-scene'
import { advance, boxAsset, installMountedScene } from './harness'

// The editor's real canvas host with its pane hidden (`display: none` measures as nothing), as
// a project opened in plan has it. Only the GPU is replaced.
const engineModule = await import('../../../viewer/src/engine')
let widths: number[] = []
mock.module('../../../viewer/src/engine', () => ({
  ...engineModule,
  ViewerEngine: class extends engineModule.ViewerEngine {
    constructor(options: ConstructorParameters<typeof engineModule.ViewerEngine>[0]) {
      super({ ...options, ...testEngineOptions(createTestRenderer()), canvas: options.canvas })
    }
    override resize(...args: Parameters<InstanceType<typeof engineModule.ViewerEngine>['resize']>) {
      widths.push(args[0])
      super.resize(...args)
    }
  },
}))
Object.assign(globalThis, { ProgressEvent: class extends Event {} })
const { ViewerCanvas } = await import('../../../viewer/src/components/viewer/viewer-canvas')

installMountedScene()

const site = SiteNode.parse({ id: 'site_plan', children: ['building_plan'] })
const building = BuildingNode.parse({
  id: 'building_plan',
  parentId: site.id,
  children: ['level_plan'],
})
const level = LevelNode.parse({
  id: 'level_plan',
  parentId: building.id,
  children: ['wall_plan', 'slab_plan', 'roof_plan', 'fence_plan'],
})
const wall = WallNode.parse({
  id: 'wall_plan',
  parentId: level.id,
  start: [0, 0],
  end: [6, 0],
  height: 2.6,
})
const slab = SlabNode.parse({
  id: 'slab_plan',
  parentId: level.id,
  polygon: [
    [0, 0],
    [6, 0],
    [6, 6],
    [0, 6],
  ],
})
const roof = RoofNode.parse({
  id: 'roof_plan',
  parentId: level.id,
  position: [20, 0, 0],
  children: ['rseg_plan'],
})
const segment = RoofSegmentNode.parse({
  id: 'rseg_plan',
  children: ['gutter_plan'],
  parentId: roof.id,
  width: 8,
  depth: 6,
})

const gutter = GutterNode.parse({
  id: 'gutter_plan',
  parentId: segment.id,
  roofSegmentId: segment.id,
  position: [0, 0, 3.4],
  length: 6,
})
const fence = FenceNode.parse({
  id: 'fence_plan',
  parentId: level.id,
  start: [0, 10],
  end: [6, 10],
})

// Where each surface is in the plan. Every kind that is placed is here through its definition.
const ON_SLAB: [number, number, number] = [3, 0, 3]
const ON_WALL: [number, number, number] = [3, 0, 0.02]
const ON_ROOF: [number, number, number] = [21, 0, 1.5]
const ON_FENCE: [number, number, number] = [3, 0, 10.02]
const ON_GUTTER: [number, number, number] = [20.5, 0, 3.4]
const OUTSIDE: [number, number, number] = [-6, 0, -6]
const cases = builtinPlugin.nodes!.flatMap((definition) => {
  const placement = definition.placement
  if (!placement || placement.family) return []
  const needs = placementNeeds(placement, definition.defaults() as AnyNode)
  const at = standsOnGround(needs)
    ? definition.floorplanScope === 'site'
      ? OUTSIDE
      : ON_SLAB
    : needs.some(({ facing }) => facing === 'side')
      ? ON_WALL
      : needs.some(({ dim, facing }) => dim === 'curve' && !facing)
        ? ON_FENCE
        : definition.kind === 'downspout'
          ? ON_GUTTER
          : ON_ROOF
  return [[definition.kind, at] as const]
})
for (const [kind, at] of cases)
  test(`${kind}: placed in plan before 3D was ever shown`, async () => {
    const dom = new Window()
    const stubbed = globalThis.document
    const target = globalThis.window
    Object.assign(target, { innerWidth: 1600, innerHeight: 900, devicePixelRatio: 1 })
    const element = globalThis.Element
    Object.assign(globalThis, { document: dom.document, Element: dom.Element })
    const container = dom.document.createElement('div')
    const plan = dom.document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    dom.document.body.append(container, plan)
    useScene
      .getState()
      .setScene(
        Object.fromEntries(
          [site, building, level, wall, slab, roof, segment, gutter, fence].map((node) => [
            node.id,
            node,
          ]),
        ) as Record<AnyNodeId, AnyNode>,
        [site.id],
      )
    useInteractionScope.getState().end()
    useEditor.setState({
      mode: 'build',
      tool: kind,
      selectedItem: kind === 'item' ? boxAsset : null,
      viewLayouts: { edit: sceneLayout('2d') },
      movingNodeOrigin: null,
    })
    useViewer
      .getState()
      .setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
    widths = []
    const before = useScene.document.byKind(kind as AnyNode['type']).length
    const root = createRoot(container as unknown as HTMLElement)
    try {
      await act(async () =>
        root.render(
          <>
            <svg>
              <FloorplanRegisteredToolLayer />
            </svg>
            <ViewerCanvas
              backend="auto"
              events={() => ({ enabled: false, priority: 0, compute() {} }) as never}
              externalLoop={false}
              maxDpr={1}
              maxFps={50}
              mountHidden
              paused
              pendingWork={() => 0}
              renderMode="on-demand"
              shadows={{ enabled: false, type: 0 as never }}
            >
              <ToolManager />
            </ViewerCanvas>
          </>,
        ),
      )
      for (let i = 0; i < 4; i++) await advance()
      const event = {
        position: at,
        localPosition: at,
        nativeEvent: { target: plan, clientX: 0, clientY: 0, button: 0 },
      } as never
      await act(async () => emitter.emit('grid:move', event))
      await advance()
      await act(async () => emitter.emit('grid:click', event))
      await advance()
      expect(useScene.document.byKind(kind as AnyNode['type'])).toHaveLength(before + 1)
      expect(widths).toEqual([320])
    } finally {
      await act(async () => root.unmount())
      await advance()
      Object.assign(globalThis, { document: stubbed, Element: element })
      await dom.happyDOM.close()
    }
  })
