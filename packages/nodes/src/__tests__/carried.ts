import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  type GridEvent,
  ItemNode,
  initSpatialGridSync,
  LevelNode,
  SiteNode,
  SlabNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { duplicateNodeAndPickUp, PlacementFamilyTool, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { createElement, Fragment, type ReactNode } from 'react'
import { mount, mountCompiled, settle } from './harness'

export type Held = AnyNode & { position: [number, number, number] }
export type Pointer = {
  over?: AnyNode
  at: [number, number, number]
  ctrl?: number
  key?: string
  alt?: true
  /** The way the face looks that it is over. */
  normal?: [number, number, number]
  /** Put down there without a move before it, as a finger does. */
  tap?: true
}
/** The pointer goes somewhere, or something else happens meanwhile. */
export type Step = Pointer | (() => void)

export const level = LevelNode.parse({ id: 'level_h', parentId: 'building_h' })
export const upstairs = LevelNode.parse({ id: 'level_up', parentId: 'building_h', level: 1 })
export const slab = SlabNode.parse({
  id: 'slab_h',
  parentId: level.id,
  elevation: 0.05,
  polygon: [
    [-5, -5],
    [5, -5],
    [5, 5],
    [-5, 5],
  ],
})
export const wall = WallNode.parse({
  id: 'wall_h',
  parentId: level.id,
  start: [-5, 2],
  end: [5, 2],
})

export const chair = ItemNode.parse({
  id: 'item_h',
  parentId: level.id,
  position: [0, 0, 0],
  asset: {
    id: 'chair',
    category: 'furniture',
    name: 'Chair',
    thumbnail: '',
    src: '/chair.glb',
    dimensions: [0.5, 1, 0.5],
  },
}) as Held

const PX = 100
/** The plan on the page, for the tool to read a pointer of the browser on. */
const plan = {
  getScreenCTM: () => ({ inverse: () => null }),
  ownerSVGElement: {
    getBoundingClientRect: () => ({ left: -1e6, right: 1e6, top: -1e6, bottom: 1e6 }),
    createSVGPoint: () => ({
      x: 0,
      y: 0,
      matrixTransform() {
        return { x: this.x / PX, y: this.y / PX }
      },
    }),
  },
}
const inPlan = ({ at, ctrl, alt }: Pointer) => ({
  clientX: at[0] * PX,
  // While it lifts, the pointer only goes up or down.
  clientY: ctrl ?? at[2] * PX,
  ctrlKey: ctrl !== undefined,
  altKey: !!alt,
})

/** What `node` becomes when it is carried through `steps` and put down: moved, copied, or new of its kind. */
export async function carried(
  node: Held,
  view: '2d' | '3d',
  steps: Step[],
  {
    copy = false,
    fresh = false,
    others = [] as AnyNode[],
    snapping = 'off' as 'off' | 'lines',
    takenAt = null as Pointer['at'] | null,
    /** The way the view looks. */
    down = [0, -1, 0] as Pointer['at'],
    /** What is done to the scene before it is taken in hand. */
    first = () => {},
    /** The storey worked on when it is taken in hand. */
    on = level.id as string,
    /** Takes it in hand another way than by its move or its duplicate. */
    take = undefined as (() => unknown) | undefined,
    /** The scene drawn around the tool: what a step mounts is in the second frame. */
    drawn = undefined as ReactNode,
  } = {},
) {
  const site = SiteNode.parse({ id: 'site_h', children: ['building_h'] })
  const building = BuildingNode.parse({
    id: 'building_h',
    parentId: site.id,
    children: [level.id, upstairs.id],
  })
  const placed = [slab, wall, ...(fresh ? [] : [node]), ...others]
  const storey = (on: typeof level) => ({
    ...on,
    children: placed.filter(({ parentId }) => parentId === on.id).map(({ id }) => id),
  })
  const all = [site, building, storey(level), storey(upstairs), ...placed]
  const stopSync = initSpatialGridSync()
  useScene
    .getState()
    .setScene(Object.fromEntries(all.map((n) => [n.id, n])) as never, [site.id as AnyNodeId])
  first()
  useScene.temporal.getState().clear()
  useViewer
    .getState()
    .setSelection({ buildingId: building.id, levelId: on as never, selectedIds: [] })
  for (const context of ['item', 'structural', 'polygon'] as const)
    useEditor.getState().setSnappingMode(context, snapping)
  useEditor.setState({ mode: 'select', tool: null, placementDragMode: false })
  if (fresh) useEditor.setState({ mode: 'build', tool: node.type as never })
  else if (take) await act(async () => void (await take()))
  else if (copy) await act(async () => duplicateNodeAndPickUp(node))
  else useEditor.getState().setMovingNode(useScene.getState().nodes[node.id as AnyNodeId] as never)
  if (takenAt)
    useEditor.setState({
      placementDragPointer:
        view === '2d'
          ? {
              ...inPlan({ at: takenAt }),
              target: { closest: (at: string) => at === '[data-pascal-floorplan-2d]' },
            }
          : { ray: { origin: takenAt.map((v, i) => v - 10 * down[i]!), direction: down } },
    } as never)
  const page = document as unknown as { querySelector?: unknown }
  const { querySelector } = page
  // A press on the plan names what it is on, which is how a new node knows the plan.
  class InSvg {
    closest = (at: string) => (at === 'svg' ? this : null)
  }
  const globals = globalThis as { Element?: unknown }
  const { Element } = globals
  if (view === '2d' && fresh) globals.Element = InSvg
  if (view === '2d') page.querySelector = () => plan
  const tool = createElement(PlacementFamilyTool)
  const renderer = drawn
    ? await mountCompiled(createElement(Fragment, null, drawn, tool))
    : await mount(tool)
  if (drawn) await settle(renderer)
  const send = async (type: 'move' | 'click', { over, at, ctrl, alt, normal, tap }: Pointer) => {
    if (tap)
      await act(async () => {
        window.dispatchEvent(
          Object.assign(new Event('pointerdown'), { ...inPlan({ at }), button: 0 }),
        )
      })
    if (view === '2d' && fresh)
      return act(async () => {
        const position = [at[0], 0, at[2]]
        const nativeEvent = { target: new InSvg(), altKey: !!alt }
        emitter.emit(`grid:${type}`, { position, localPosition: position, nativeEvent } as never)
      })
    if (view === '2d')
      return act(async () => {
        window.dispatchEvent(
          Object.assign(new Event(type === 'move' ? 'pointermove' : 'pointerup'), {
            ...inPlan({ at, alt, ctrl: type === 'move' ? ctrl : undefined }),
            button: type === 'move' ? -1 : 0,
          }),
        )
      })
    const native = { ctrlKey: ctrl !== undefined, clientY: ctrl ?? 0, altKey: !!alt }
    const event = {
      position: at,
      localPosition: at,
      nativeEvent: native,
      stopPropagation() {},
      localRay: { origin: at.map((v, i) => v - 10 * down[i]!), direction: down },
      localFrameId: level.id,
    }
    await act(async () => {
      if (over) emitter.emit(`node:${type}`, { ...event, normal, node: over } as never)
      const surfaceHit = over && { hostId: over.id }
      emitter.emit(`grid:${type}`, {
        ...event,
        surfaceHit,
        surfaceNormal: normal,
      } as unknown as GridEvent)
    })
  }
  try {
    for (const step of steps) {
      if (typeof step === 'function') {
        await act(async () => step())
        if (drawn) await settle(renderer, 2)
        continue
      }
      if (!step.tap) await send('move', step)
      if (drawn) await settle(renderer, 2)
      if (step.key)
        await act(async () => {
          window.dispatchEvent(
            Object.assign(new Event('keydown', { bubbles: true }), { key: step.key }),
          )
        })
    }
    await send('click', steps.findLast((step) => typeof step !== 'function') as Pointer)
  } finally {
    await renderer.unmount()
    stopSync()
    page.querySelector = querySelector
    globals.Element = Element
    useEditor.getState().setMovingNode(null)
  }
  return useScene.getState().nodes
}
