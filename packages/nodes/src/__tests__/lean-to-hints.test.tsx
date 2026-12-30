import { afterEach, expect, test } from 'bun:test'
import { type AnyNode, createSceneApi, SlabNode, useScene, WallNode } from '@pascal-app/core'
import { getMovingNode, useEditor, usePlacementPreview } from '@pascal-app/editor'
import { TooltipProvider } from '@pascal-app/viewer/ui'
import { act } from '@react-three/test-renderer'
import { createRoot } from 'react-dom/client'
import { HelperManager } from '../../../editor/src/components/ui/helpers/helper-manager'
import {
  findLeanToSlabEdgePlacement,
  resolveLeanToFreestandingPlacement,
  resolveLeanToWallPlanTarget,
} from '../lean-to-extension/placement'
import type { LeanToExtensionNode } from '../lean-to-extension/schema'
import { initializeLeanToExtensionSync } from '../lean-to-extension/system'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'
import { paintFrame } from './harness'

let view: DrawnView | undefined
let unmount: (() => Promise<void>) | undefined
let stop: (() => void) | undefined
afterEach(async () => {
  await unmount?.()
  await view?.close()
  stop?.()
  unmount = view = stop = undefined
})
installEditorScene()

/** The plan with the real hints beside it, unfolded; `rows` reads each as its keys and its words. */
async function open(nodes: AnyNode[], start: () => void) {
  storey(nodes)
  stop = initializeLeanToExtensionSync(createSceneApi(useScene))
  useEditor.setState({ isFloorplanHovered: true, workspaceMode: 'edit' })
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.getState().setSnappingMode('polygon', 'grid')
  start()
  const mounted = await openView('2d')
  view = mounted
  const { document } = mounted.plan!.dom
  const card = document.body.appendChild(document.createElement('div'))
  const root = createRoot(card as never)
  unmount = async () => act(async () => root.unmount())
  await act(async () =>
    root.render(
      <TooltipProvider>
        <HelperManager />
      </TooltipProvider>,
    ),
  )
  const more = [...card.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('More shortcuts'),
  )
  await act(async () => more?.click())
  const rows = () =>
    [...card.querySelectorAll('kbd')].map((key) => {
      const row = key.parentElement!.parentElement!
      const label = row.lastElementChild!.textContent?.replace('\u00a0', ' ')
      const keys = [...row.querySelectorAll('kbd')].map((kbd) => kbd.getAttribute('aria-label'))
      return `${keys.join(' + ')}: ${label}`
    })
  return { ...mounted, rows }
}

for (const [continuation, label] of [
  ['single', 'Single canopy'],
  ['continuous', 'Continuous canopy'],
] as const)
  test(`drawing, ${continuation}: every key says what it does`, async () => {
    const { rows, click } = await open([], () => {
      useEditor.getState().setContinuation('canopy', continuation)
      useEditor.getState().armToolMode({ mode: 'build', tool: 'lean-to-extension' })
    })
    const drawing = [
      'Left click: Place canopy or set the next run point',
      'R / T: Rotate or flip the run side',
      'F: Cycle mono / gable / butterfly',
      'Shift: Snapping: Grid',
      'Ctrl: Grid: 0.50 m',
      `C: ${label}`,
      'Esc: End run / cancel',
    ]
    expect(rows()).toEqual(drawing)
    if (continuation === 'single') return
    // Nor do they go once a run is under way.
    await click([1, 1])
    expect(useEditor.getState().draftVertexCount).toBeGreaterThan(0)
    expect(rows()).toEqual(drawing)
  })

const wall = WallNode.parse({
  parentId: level.id,
  start: [0, 0],
  end: [6, 0],
  height: 3,
  thickness: 0.1,
})
const slab = SlabNode.parse({
  parentId: level.id,
  polygon: [
    [0, 0],
    [6, 0],
    [6, 5],
    [0, 5],
  ],
  elevation: 3,
  thickness: 0.2,
})
const on = (...nodes: AnyNode[]) =>
  Object.fromEntries([level, ...nodes].map((node) => [node.id, node])) as never

const chips = ['Shift: Snapping: Grid', 'Ctrl: Grid: 0.50 m']
for (const { name, host, canopy, keys, alt, turns, to } of [
  {
    name: 'free',
    host: null,
    canopy: () => resolveLeanToFreestandingPlacement(level.id, [2, 2]),
    keys: ['Alt: Free place', 'R / T: Rotate'],
    alt: true,
    turns: true,
    to: [3.13, 2.21],
  },
  {
    name: 'on a wall',
    host: wall,
    canopy: () => resolveLeanToWallPlanTarget(wall, 3, 'front', on(wall))!.node,
    keys: ['Alt: Free place'],
    alt: true,
    turns: false,
    to: [3.13, 0.05],
  },
  {
    name: 'on the edge of a slab',
    host: slab,
    canopy: () => findLeanToSlabEdgePlacement([2, 0], on(slab), level.id)!,
    keys: [],
    alt: false,
    turns: false,
    to: [3.13, 0.21],
  },
] as {
  name: string
  host: AnyNode | null
  canopy: () => LeanToExtensionNode
  keys: string[]
  alt: boolean
  turns: boolean
  to: [number, number]
}[])
  test(`moving ${name}: only the keys that do something`, async () => {
    // Short of its wall, or it has nowhere to slide.
    const node = { ...canopy(), autoSpan: false, span: 2 }
    const { rows, move, key } = await open(host ? [host, node] : [node], () =>
      useEditor.getState().setMovingNode(node as never),
    )
    expect(rows()).toEqual([...keys, ...chips, 'Esc: Cancel'])
    const shown = () => {
      const { position, rotation } = usePlacementPreview.getState().node as LeanToExtensionNode
      return { position, rotation }
    }
    await move(to)
    const gridded = shown()
    await move(to, { altKey: true })
    if (alt) expect(shown().position).not.toEqual(gridded.position)
    else expect(shown()).toEqual(gridded)
    await move(to)
    await key('r')
    await act(async () => paintFrame())
    if (turns) expect(shown().rotation).not.toEqual(gridded.rotation)
    else expect(shown()).toEqual(gridded)
    expect(rows()).toEqual([...keys, ...chips, 'Esc: Cancel'])
    await key('Escape')
    expect(getMovingNode()).toBeNull()
  })
