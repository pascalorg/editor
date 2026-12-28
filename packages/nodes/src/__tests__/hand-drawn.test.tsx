import { beforeEach, expect, jest, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  CeilingNode,
  DoorNode,
  emitter,
  getFloorStackedPosition,
  ItemNode,
  RoofNode,
  RoofSegmentNode,
  SkylightNode,
  sceneRegistry,
  shownHosted,
  shownNode,
  useDrawnOverrides,
  useInteractive,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { frame, ProceduralItemNode } from '@pascal-app/core/procedural-items'
import {
  duplicateNodeAndPickUp,
  EDITOR_LAYER,
  SelectionManager,
  useEditor,
  usePlacementPreview,
} from '@pascal-app/editor'
import { LevelSystem, useViewer } from '@pascal-app/viewer'
import { Profiler } from 'react'
import { type Color, type Mesh, type Object3D, Vector3 } from 'three'
import { hungFrom } from '../../../editor/src/lib/placement-scene'
import { whileCommitted } from '../../../editor/src/lib/while-committed'
import type { CompilerStandIn } from '../../../viewer/src/engine/compiler/stand-in'
import { createBuiltinGeometryBuilder } from '../geometry'
import { slabGeometry } from '../shared/structural-geometry'
import { carried, chair, type Held, level, type Step, slab, upstairs, wall } from './carried'
import * as stage from './editor-scene'
import { boxRecipe, LevelScene, RegisteredSystems, SceneSystems } from './harness'

stage.installEditorScene()
beforeEach(() => void Object.assign(window, { location: { search: '' } }))

const table = ItemNode.parse({
  ...chair,
  id: 'item_table',
  position: [3, 0, 0],
  asset: { ...chair.asset, id: 'table', dimensions: [2, 0.8, 1], surface: { height: 0.8 } },
})
const drawn = (
  <>
    <LevelScene level={level} />
    <LevelScene level={upstairs} />
    <SceneSystems />
    <RegisteredSystems />
    <SelectionManager />
  </>
)
const root = () => {
  let at: Object3D = sceneRegistry.nodes.get(level.id)!
  while (at.parent) at = at.parent
  return at
}
const object = (id: string) => sceneRegistry.nodes.get(id as AnyNodeId)!
/** Drawn in the red of a refused place, in pages or by its own renderer. */
const isRed = (id: string) => {
  const { nodeId, compiler } = object(id) as unknown as CompilerStandIn
  if (nodeId) {
    const { tints } = compiler as unknown as { tints: Map<string, { color: number }> }
    return [...compiler.identity.nodes.get(id)!].every((key) => tints.get(key)?.color === 0xef4444)
  }
  let red = false
  object(id).traverse((child) => {
    const { color } = ((child as Mesh).material ?? {}) as { color?: Color }
    red ||= child.visible && !!color && color.r > 2 * color.g
  })
  return red
}
const outlined = () => useViewer.getState().outliner.selectedObjects
const isOutlined = (id: string) => {
  const { nodeId, compiler } = object(id) as unknown as CompilerStandIn
  const own: Object3D[] = nodeId ? compiler.outline(id) : [object(id)]
  return (
    own.length > 0 &&
    own.every((one) => outlined().includes(one)) &&
    outlined().length === own.length
  )
}
const position = (id: string) => {
  object(id).updateWorldMatrix(true, true)
  return object(id)
    .matrixWorld.elements.slice(12, 15)
    .map((value) => Math.round(value * 1e3) / 1e3)
}

const select = (id: string) => () => {
  useEditor.setState({ phase: 'furnish' })
  useViewer.getState().setSelection({ selectedIds: [id] })
}
const onTable: Step = { over: table, at: [3, 0.8, 0], normal: [0, 1, 0] }
const inWall: Step = { over: wall, at: [1, 1, 2.05], normal: [0, 0, 1] }

test('one drawing goes to its new host, outlined in the frame that shows it there', async () => {
  const seen: string[] = []
  await carried(
    chair,
    '3d',
    [
      select(chair.id),
      () => expect(isOutlined(chair.id)).toBe(true),
      { at: [1, 0, 0] },
      onTable,
      () => {
        seen.push('table')
        expect(position(chair.id)).toEqual([3, 0.85, 0])
        expect(root().getObjectByName('placement-preview')).toBeUndefined()
        let drawn = 0
        root().traverse((at) => {
          if (at === object(chair.id)) drawn++
        })
        expect(drawn).toBe(1)
        expect(isOutlined(chair.id)).toBe(true)
        expect(isRed(chair.id)).toBe(false)
      },
      { at: [-2, 0, 0] },
      () => {
        seen.push('floor')
        expect(position(chair.id)).toEqual([-2, 0.05, 0])
        expect(isOutlined(chair.id)).toBe(true)
      },
    ],
    { others: [table], drawn },
  )
  expect(seen).toEqual(['table', 'floor'])
})

const painting = ItemNode.parse({
  ...chair,
  id: 'item_painting',
  parentId: wall.id,
  position: [2, 1, 0.1],
  asset: { ...chair.asset, id: 'painting', attachTo: 'wall', dimensions: [0.6, 0.6, 0.05] },
}) as Held
const hung = () => useScene.getState().updateNode(wall.id, { children: [painting.id] } as never)

test('where it cannot go it is the same drawing in red, and itself again where it can', async () => {
  const seen: boolean[] = []
  const look = () => {
    expect(root().getObjectByName('placement-preview')).toBeUndefined()
    expect(isRed(painting.id)).toBe(!usePlacementPreview.getState().valid)
    seen.push(isRed(painting.id))
  }
  const nowhere: Step = { at: [0, 0, -2] }
  await carried(
    painting,
    '3d',
    [select(painting.id), inWall, look, nowhere, look, inWall, look, nowhere, look],
    { drawn, first: hung },
  )
  expect(seen).toEqual([false, true, false, true])
})

const pane = WindowNode.parse({
  id: 'window_h',
  parentId: wall.id,
  position: [3, 1, 0],
  width: 1,
  height: 1,
}) as Held

test('a window that cannot be there opens no wall', async () => {
  const cutBy = () => (shownNode(wall.id) as typeof wall).children as string[]
  const nodes = await carried(
    pane,
    '3d',
    [
      { ...inWall, at: [0, 1, 2.05] },
      () => {
        expect(cutBy()).toEqual([pane.id])
        expect(isRed(pane.id)).toBe(false)
      },
      { at: [0, 0, -3] },
      () => {
        expect(usePlacementPreview.getState().valid).toBe(false)
        expect(root().getObjectByName('placement-preview')).toBeUndefined()
        expect(cutBy()).toEqual([])
        expect(isRed(pane.id)).toBe(true)
        expect(position(pane.id).filter((_, i) => i !== 1)).toEqual([0, -3])
        // The wall it stands in would hide it: it is seen through whatever covers it.
        const over = root().getObjectByName('refused-overlay')!.children
        expect(over.length).toBeGreaterThan(0)
        expect(over.every((at) => at.layers.isEnabled(EDITOR_LAYER))).toBe(true)
      },
    ],
    {
      drawn,
      first: () => useScene.getState().updateNode(wall.id, { children: [pane.id] } as never),
    },
  )
  expect(nodes[pane.id as AnyNodeId]).toMatchObject({ parentId: wall.id, position: [3, 1, 0] })
})

/** How much is drawn of a wall: an opening in it adds edges. */
const corners = (id: string) => {
  const { compiler } = object(id) as unknown as CompilerStandIn
  return compiler
    .outline(id)
    .reduce(
      (sum, at) =>
        sum + ((at as Mesh).geometry.index ?? (at as Mesh).geometry.attributes.position)!.count,
      0,
    )
}

test('a window leaves its wall whole and opens the one it goes to, and Escape undoes both', async () => {
  const other = WallNode.parse({ ...wall, id: 'wall_other', start: [-5, -2], end: [5, -2] })
  const seen: Record<string, [number, number]> = {}
  const look = (name: string) => () => {
    seen[name] = [corners(wall.id), corners(other.id)]
  }
  await carried(
    pane,
    '3d',
    [
      look('before'),
      { over: other, at: [1, 1, -1.95], normal: [0, 0, 1] },
      look('over'),
      () => emitter.emit('tool:cancel'),
      look('after'),
    ],
    {
      drawn,
      others: [other],
      first: () => useScene.getState().updateNode(wall.id, { children: [pane.id] } as never),
    },
  )
  const [cut, whole] = seen.before!
  expect(cut).toBeGreaterThan(whole)
  expect(seen.over![0]).toBe(whole)
  expect(seen.over![1]).toBeGreaterThan(whole)
  expect(seen.after).toEqual([cut, whole])
})

test('a picture shows a thing long in hand where it is stored, and the hand keeps it', async () => {
  const shot: { taken?: number[] } = {}
  let done: Promise<void>
  const nodes = await carried(
    chair,
    '3d',
    [
      onTable,
      () => {
        done = whileCommitted(async () => {
          await new Promise((end) => setTimeout(end, 100))
          shot.taken = position(chair.id)
        })
      },
      () => {
        jest.advanceTimersByTime(2_500)
        expect(position(chair.id)).toEqual([3, 0.85, 0])
        expect(shot.taken).toBeUndefined()
      },
      () => void jest.advanceTimersByTime(500),
      () => void jest.advanceTimersByTime(100),
      () => done,
      () => {
        expect(shot.taken).toEqual([0, 0.05, 0])
        expect(position(chair.id)).toEqual([3, 0.85, 0])
      },
    ],
    { others: [table], drawn },
  )
  expect(nodes[chair.id as AnyNodeId]).toMatchObject({ parentId: table.id })
})

test('a picture waits for what is in hand to be put down', async () => {
  const shot: { parentId?: string | null } = {}
  let done: Promise<void>
  await carried(
    chair,
    '3d',
    [
      onTable,
      () => {
        done = whileCommitted(async () => {
          shot.parentId = useScene.getState().nodes[chair.id as AnyNodeId]!.parentId
        })
      },
      () => expect(shot.parentId).toBeUndefined(),
    ],
    { others: [table], drawn },
  )
  await done!
  expect(shot.parentId).toBe(table.id)
})

const lamp = ProceduralItemNode.parse({
  id: 'procedural-item_lamp',
  parentId: 'ceiling_h',
  position: [0, 0, 0],
  recipe: {
    ...boxRecipe,
    version: 2,
    mounting: { attachTo: 'ceiling', reference: 'plane' },
    cuts: [{ shape: 'rect', size: [0.1, 0.1] }],
    surfaces: [{ id: 'plane', label: 'Plane', position: [0, 0, 0], size: [0.1, 0.1] }],
  },
}) as unknown as Held

test.each<[string, Held, AnyNode[], Step, number]>([
  [
    'on a floor',
    chair,
    [ItemNode.parse({ ...chair, id: 'item_other', position: [3, 0, 0] })],
    { at: [3, 0, 0] },
    0.05,
  ],
  [
    'on a table',
    chair,
    [
      table,
      ItemNode.parse({ ...chair, id: 'item_other', parentId: table.id, position: [0, 0.8, 0] }),
    ],
    onTable,
    0.85,
  ],
  [
    'in a ceiling',
    lamp,
    [CeilingNode.parse({ id: 'ceiling_h', parentId: level.id, polygon: slab.polygon })],
    { at: [3, 0, 0] },
    2.53,
  ],
])(
  'refused %s it is as high as its place is, and hangs from nothing',
  async (_, node, others, there, height) => {
    await carried(
      node,
      '3d',
      [
        { at: [1, 0, 0] },
        there,
        () => {
          expect(usePlacementPreview.getState().valid).toBe(false)
          expect(shownNode(node.id)!.parentId).toBe(level.id)
          for (const { id } of others) expect(shownHosted(id as AnyNodeId)).toEqual([])
          expect(position(node.id)[1]).toBe(height)
        },
      ],
      { drawn, others },
    )
  },
)

const swing = DoorNode.parse({
  id: 'door_h',
  parentId: wall.id,
  position: [3, 1.05, 0],
}) as Held

test('a door made another one while it is carried is drawn as the one put down', async () => {
  let shown: Record<string, unknown> = {}
  const nodes = await carried(
    swing,
    '3d',
    [
      { ...inWall, key: 'o' },
      { ...inWall, at: [0, 1, 2.05] },
      () => {
        shown = shownNode(swing.id) as never
      },
    ],
    {
      drawn,
      first: () => useScene.getState().updateNode(wall.id, { children: [swing.id] } as never),
    },
  )
  const { doorType, leafCount, width } = nodes[swing.id as AnyNodeId] as DoorNode
  expect({ doorType, leafCount, width }).not.toEqual({
    doorType: swing.doorType,
    leafCount: swing.leafCount,
    width: swing.width,
  })
  expect(shown).toMatchObject({ doorType, leafCount, width })
})

test('refused where it is pointed at, it is not lifted by the floor under it', async () => {
  const place: Held['position'] = [2, 1, 1]
  const seen: number[][] = []
  await carried(chair, '3d', [
    { at: [1, 0, 0] },
    () => {
      const { nodes } = useScene.getState()
      const node = hungFrom(level.id, { ...chair, position: place }, nodes, true)
      seen.push(getFloorStackedPosition({ node, nodes, position: node.position }))
    },
  ])
  expect(seen).toEqual([place])
})

test('a skylight goes over to another roof, and is drawn on it', async () => {
  const roofs = [-10, 10].flatMap((x) => {
    const id = `roof_${x < 0 ? 'west' : 'east'}`
    return [
      RoofNode.parse({ id, parentId: level.id, position: [x, 0, 0], children: [`rseg_${id}`] }),
      RoofSegmentNode.parse({ id: `rseg_${id}`, parentId: id, roofType: 'flat', wallHeight: 3 }),
    ]
  }) as [RoofNode, RoofSegmentNode, RoofNode, RoofSegmentNode]
  const light = SkylightNode.parse({
    id: 'skylight_h',
    parentId: roofs[1].id,
    roofSegmentId: roofs[1].id,
    position: [0, 0, 0],
  }) as unknown as Held
  const seen: Record<string, number[]> = {}
  const look = (at: string) => () => {
    seen[at] = position(light.id)
  }
  await carried(
    light,
    '3d',
    [
      { over: roofs[1], at: [-10, 3, 0], normal: [0, 1, 0] },
      look('west'),
      { over: roofs[3], at: [11, 3, 0], normal: [0, 1, 0] },
      () => expect(usePlacementPreview.getState().valid).toBe(true),
      look('east'),
      { at: [0, 0, -3] },
      () => expect(usePlacementPreview.getState().valid).toBe(false),
      look('floor'),
    ],
    {
      drawn,
      others: roofs,
      first: () => useScene.getState().updateNode(roofs[1].id, { children: [light.id] } as never),
    },
  )
  expect(seen.west![0]).toBeCloseTo(-10, 1)
  expect(seen.east![0]).toBeCloseTo(11, 1)
  expect(seen.floor).toEqual([0, 0, -3])
})

const canopy = CeilingNode.parse({
  id: 'ceiling_h',
  parentId: level.id,
  polygon: slab.polygon,
  children: [lamp.id],
})

test('a recessed lamp leaves its ceiling whole and opens the one it goes to, where it is', async () => {
  const far = CeilingNode.parse({
    id: 'ceiling_far',
    parentId: level.id,
    polygon: slab.polygon.map(([x, z]) => [x + 20, z]),
  })
  const { recipe } = lamp as unknown as ProceduralItemNode
  const surfaces = [{ ...recipe.surfaces[0]!, position: [0, 0.2, 0] }]
  const hanging = { ...lamp, recipe: { ...recipe, surfaces } } as unknown as Held
  /** Where along x a ceiling is open. */
  const opening = ({ id, polygon }: CeilingNode) => {
    const { compiler } = object(id) as unknown as CompilerStandIn
    const outline = polygon.map(([x]) => x)
    const xs = (compiler.outline(id) as Mesh[]).flatMap(({ geometry, matrixWorld }) => {
      const at = geometry.attributes.position!
      return Array.from(
        { length: at.count },
        (_, i) => new Vector3().fromBufferAttribute(at, i).applyMatrix4(matrixWorld).x,
      ).filter((x) => outline.every((corner) => Math.abs(corner - x) > 0.01))
    })
    return xs.length ? Math.round((Math.min(...xs) + Math.max(...xs)) * 50) / 100 : null
  }
  const seen: unknown[] = []
  const look = () => void seen.push([opening(canopy), opening(far)])
  const nodes = await carried(
    hanging,
    '3d',
    [
      look,
      { over: canopy, at: [2, 2.5, 0], normal: [0, -1, 0] },
      look,
      { over: far, at: [21, 2.5, 0], normal: [0, -1, 0] },
      look,
    ],
    { drawn, others: [canopy, far] },
  )
  expect(seen).toEqual([
    [0, null],
    [2, null],
    [null, 21],
  ])
  expect(nodes[lamp.id as AnyNodeId]!.parentId).toBe(far.id)
})

test('a lamp stays on wherever it is carried, and is forgotten once deleted', async () => {
  const lit = () => useInteractive.getState().procedural[lamp.id]?.lightsOn
  const seen: unknown[] = []
  await carried(
    lamp,
    '3d',
    [
      () => useInteractive.getState().setProceduralLights(lamp.id as never, true),
      { at: [1, 0, 0] },
      () => void seen.push(lit()),
      { at: [8, 0, 8] },
      () => {
        expect(usePlacementPreview.getState().valid).toBe(false)
        seen.push(lit())
      },
      () => emitter.emit('tool:cancel'),
      () => void seen.push(lit()),
      () => useScene.getState().deleteNode(lamp.id as AnyNodeId),
      () => void seen.push(lit()),
    ],
    { drawn, others: [canopy] },
  )
  expect(seen).toEqual([true, true, true, undefined])
})

test('what was switched is as it comes in another scene, drawn there already or not', async () => {
  const controls = [{ kind: 'toggle', default: true }]
  const effects = [{ kind: 'light', intensityRange: [0, 1], offset: [0, 1, 0] }]
  const interactive = { controls, effects }
  const asset = { ...table.asset, interactive }
  const standing = ItemNode.parse({ ...table, id: 'item_lamp', asset })
  const state = useInteractive.getState
  const lit = () => [
    state().procedural[lamp.id]?.lightsOn ?? state().lampDefault,
    state().items[standing.id]?.controlValues[0],
  ]
  const switched = () => {
    state().setProceduralLights(lamp.id as never, true)
    state().setControlValue(standing.id, 0, false)
  }
  // The same lamp, come switched on or off.
  const load = (on = true) => {
    const { nodes, rootNodeIds, setScene } = useScene.getState()
    const comesSo = { ...interactive, controls: [{ kind: 'toggle', default: on }] }
    const other = { ...standing, asset: { ...asset, interactive: comesSo } }
    setScene(structuredClone({ ...nodes, [standing.id]: other }) as never, rootNodeIds)
  }
  const seen: unknown[] = []
  const look = () => void seen.push(lit())
  const off = () => load(false)
  const on = () => load()
  await carried(
    lamp,
    '3d',
    [look, switched, look, off, look, on, look, switched, { at: [1, 0, 0] }],
    { drawn, others: [canopy, standing] },
  )
  look()
  load()
  look()
  const [comes, was] = [
    [false, true],
    [true, false],
  ]
  expect(seen).toEqual([comes, was, [false, false], comes, was, [false, undefined]])
})

test('what someone else takes off a thing in hand can be pointed at again', async () => {
  const box = ProceduralItemNode.parse({
    id: 'procedural-item_box',
    parentId: table.id,
    position: [0, 0.8, 0],
    recipe: boxRecipe,
  }) as unknown as Held
  const solid = () => {
    let all = true
    object(box.id).traverse((at) => {
      if ((at as Mesh).isMesh) all &&= at.raycast.toString() !== (() => {}).toString()
    })
    return all
  }
  const seen: boolean[] = []
  await carried(
    table,
    '3d',
    [
      { at: [1, 0, 0] },
      () => void seen.push(solid()),
      () =>
        void useScene.document.transact({ origin: 'remote', history: 'ignore' }, (tx) =>
          tx.updateNodes([
            {
              id: box.id as AnyNodeId,
              data: { parentId: level.id, position: [-3, 0, 0] } as never,
            },
          ]),
        ),
      () => void seen.push(solid()),
    ],
    { drawn, others: [{ ...box }], first: () => {} },
  )
  expect(seen).toEqual([false, true])
})

const lampOn = {
  ...chair,
  id: 'item_lamp',
  parentId: table.id,
  position: [0.5, 0.8, 0],
  asset: { ...chair.asset, id: 'lamp', src: '/lamp.glb', dimensions: [0.2, 0.3, 0.2] },
} as Held
const laden = { ...table, children: [lampOn.id] } as Held
/** How often a thing is in the scene. */
const times = (id: string) => {
  let count = 0
  root().traverse((at) => void (at === object(id) && count++))
  return count
}

for (const mode of ['stacked', 'solo', 'exploded'] as const)
  test(`what stands on a thing goes with it, drawn once, with the storeys ${mode}`, async () => {
    const { levelMode } = useViewer.getState()
    const seen: unknown[] = []
    const look = () => {
      const [on, under] = [position(lampOn.id), position(table.id)]
      seen.push([on.map((v, i) => Math.round((v - under[i]!) * 1e3) / 1e3), times(lampOn.id)])
      const storey = object(shownNode(table.id)!.parentId!)
      seen.push(Math.round((under[1]! - storey.matrixWorld.elements[13]!) * 1e3) / 1e3)
    }
    try {
      const nodes = await carried(
        laden,
        '3d',
        [
          () => useViewer.setState({ levelMode: mode }),
          { at: [9, 0, 0] },
          look,
          { at: [-2, 0, 0] },
          look,
          // The storeys go on moving under what is in hand.
          () => useViewer.setState({ levelMode: mode === 'exploded' ? 'stacked' : mode }),
          look,
        ],
        {
          others: [lampOn],
          drawn: (
            <>
              {drawn}
              <LevelSystem />
            </>
          ),
        },
      )
      const with_ = [[0.5, 0.8, 0], 1]
      expect(seen).toEqual([with_, 0, with_, 0.05, with_, 0.05])
      expect(nodes[lampOn.id as AnyNodeId]).toEqual(lampOn)
    } finally {
      useViewer.setState({ levelMode })
    }
  })

test('put away or left for another scene, nothing in hand stays drawn', async () => {
  const { transient } = useScene.document
  const ends: [string, () => void][] = [
    ['escape', () => emitter.emit('tool:cancel')],
    ['another tool', () => useEditor.getState().setMovingNode(null)],
    [
      'another scene',
      () => {
        const { nodes, rootNodeIds } = useScene.getState()
        const { [chair.id as AnyNodeId]: _, ...rest } = nodes
        const children = [slab.id, wall.id, table.id]
        const storey = { ...nodes[level.id as AnyNodeId], children }
        useScene.getState().setScene({ ...rest, [level.id]: storey } as never, rootNodeIds)
      },
    ],
  ]
  for (const [what, end] of ends) {
    let looked = false
    await carried(
      chair,
      '3d',
      [
        onTable,
        () => useScene.getState().updateNode(slab.id, { name: 'Floor' }),
        // What was done before it was picked up may be undone under it.
        () => useScene.temporal.getState().undo(),
        () => {
          expect(shownNode(chair.id)!.parentId, what).toBe(table.id)
          expect(useScene.getState().nodes[chair.id as AnyNodeId], what).toEqual(chair)
        },
        end,
        () => {
          looked = true
          expect([...transient.entries()], what).toEqual([])
          if (what === 'another scene') expect(object(chair.id), what).toBeUndefined()
          else expect(position(chair.id), what).toEqual([0, 0.05, 0])
        },
      ],
      { others: [table], drawn },
    )
    expect(looked).toBe(true)
  }
})

test('carried along one surface it mounts, builds and tells its renderers nothing', async () => {
  const cost = { mounts: 0, notices: 0, renders: 0, scans: 0 }
  const stops: (() => void)[] = []
  const scans = () => useScene.document.diagnostics.nodeEnumerations
  await carried(
    chair,
    '3d',
    [
      { at: [1, 0, 0] },
      { at: [1, 0, -0.1] },
      () => {
        stops.push(sceneRegistry.onMountChange(() => void cost.mounts++))
        stops.push(
          useDrawnOverrides.subscribe(({ overrides }, before) => {
            if (overrides !== before.overrides) cost.notices++
          }),
        )
        cost.renders = 0
        cost.scans = scans()
      },
      ...Array.from({ length: 12 }, (_, i): Step => ({ at: [1, 0, i / 10] })),
      () => {
        cost.scans = scans() - cost.scans
        expect(position(chair.id)).toEqual([1, 0.05, 1.1])
        expect(cost).toEqual({ mounts: 0, notices: 0, renders: 0, scans: 0 })
      },
      () => stops.forEach((stop) => void stop()),
    ],
    {
      others: [table],
      drawn: (
        <Profiler id="scene" onRender={() => void cost.renders++}>
          {drawn}
        </Profiler>
      ),
    },
  )
  expect.assertions(2)
})

test('what is made for a ceiling hangs the way it was made, new, moved or copied to another', async () => {
  const above = (id: string, x: number) =>
    CeilingNode.parse({
      id,
      parentId: level.id,
      height: 2.6,
      polygon: [
        [x - 2, -2],
        [x + 2, -2],
        [x + 2, 2],
        [x - 2, 2],
      ],
    })
  const [here, there] = [above('ceiling_here', 0), above('ceiling_there', 10)]
  const asset = { ...table.asset, attachTo: 'ceiling', dimensions: [0.5, 0.8, 0.5] }
  const bounds = { min: [-0.25, -0.8, -0.25], max: [0.25, 0, 0.25] }
  const manifest = { bounds, triangles: 12 }
  const source = { kind: 'script', script: 'a'.repeat(64), artifact: 'b'.repeat(64), manifest }
  for (const [made, y] of [
    [{ asset }, -0.8],
    [{ asset: { ...asset, recessed: true } }, 0],
    [{ asset, source }, 0],
  ] as const) {
    const lamp = ItemNode.parse({
      ...made,
      id: 'item_hung',
      parentId: here.id,
      position: [0, y, 0],
      rotation: [0, 0.5, 0],
    }) as unknown as Held
    for (const copy of [false, true])
      for (const [host, x] of [
        [here, 1],
        [there, 10],
      ] as const) {
        const nodes = await carried(
          lamp,
          '3d',
          // Its sheet looks up, and is seen from below.
          [{ over: host, at: [x, 2.6, 1], normal: [0, 1, 0] }],
          { copy, others: [here, there], down: [0, 1, 0] },
        )
        const [hung] = Object.values(nodes).filter(
          (node) => node.type === 'item' && (node.id === lamp.id) !== copy,
        ) as (typeof lamp & { rotation: number[] })[]
        expect(hung!.parentId).toBe(host.id)
        expect(hung!.position[1]).toBeCloseTo(y)
        for (const [i, turn] of [0, 0.5, 0].entries()) expect(hung!.rotation[i]).toBeCloseTo(turn)
      }
  }
})

test('what is built from a snapshot is built from it alone, whatever is in hand', async () => {
  const ring = [
    [-0.05, -0.05],
    [0.05, -0.05],
    [0.05, 0.05],
    [-0.05, 0.05],
  ]
  const manifest = {
    bounds: { min: [-0.05, 0, -0.05], max: [0.05, 0.2, 0.05] },
    triangles: 12,
    cutters: [{ host: 'mounted', polygon: ring, minY: -0.1, maxY: 0.2 }],
  }
  const source = { kind: 'script', script: 'a'.repeat(64), artifact: 'b'.repeat(64), manifest }
  const { surface: _, ...asset } = chair.asset as Record<string, unknown>
  const drain = ItemNode.parse({ ...chair, asset, source }) as unknown as Held
  let build: () => unknown
  const seen: string[] = []
  const look = () => void seen.push(JSON.stringify(build()))
  const nodes = await carried(drain, '3d', [
    () => {
      const kept = createBuiltinGeometryBuilder(structuredClone(useScene.getState().nodes))
      build = () => kept(slab)
    },
    look,
    { at: [2, 0, 0] },
    look,
  ])
  expect((nodes[drain.id as AnyNodeId] as Held).position[0]).toBe(2)
  expect(seen[1]).toBe(seen[0]!)
})

test('a fixture follows a slope over it, what hangs does not', async () => {
  const slope = Math.PI / 9
  const vault = ProceduralItemNode.parse({
    id: 'procedural-item_vault',
    parentId: level.id,
    recipe: {
      ...boxRecipe,
      surfaces: [
        {
          id: 'under',
          label: 'Under',
          position: [0, 2.6, 0],
          rotation: [Math.PI - slope, 0, 0],
          size: [4, 4],
        },
      ],
    },
  })
  const asset = { ...table.asset, attachTo: 'ceiling' }
  for (const [height, recessed, tilts] of [
    [0.8, false, false],
    [0.1, false, true],
    [0.8, true, true],
  ] as const) {
    const lamp = ItemNode.parse({
      ...chair,
      id: 'item_hung',
      parentId: vault.id,
      asset: { ...asset, recessed, dimensions: [0.5, height, 0.5] },
      surfaceBinding: {
        target: vault.id,
        feature: 'under',
        u: -1,
        v: 0,
        offset: 0,
        pose: 'normal',
      },
    }) as unknown as Held
    for (const view of ['2d', '3d'] as const)
      for (const how of [{}, { copy: true }, { fresh: true }]) {
        const at = { over: vault, at: [0.5, 2.6, 0] as Held['position'] }
        const nodes = await carried(lamp, view, [at], {
          ...how,
          first: () => useEditor.setState({ selectedItem: lamp.asset as never }),
          others: [vault],
          down: [0, 1, 0],
        })
        const hung = Object.values(nodes).findLast((node) => node.parentId === vault.id)
        const { axes } = frame(
          [0, 0, 0],
          (hung as typeof lamp & { rotation: Held['position'] }).rotation,
        )
        expect(axes[1][1]).toBeCloseTo(tilts ? Math.cos(slope) : 1)
        expect(axes[1][2]).toBeCloseTo(tilts ? -Math.sin(slope) : 0)
      }
  }
})

test('a copy of what is mounted, with what it holds, is as far off its surface', async () => {
  const ceiling = CeilingNode.parse({ id: 'ceiling_h', parentId: level.id, polygon: slab.polygon })
  for (const [host, attachTo, feature, u, v] of [
    [ceiling, 'ceiling', 'underside', 0, 0],
    [wall, 'wall', 'a', 2, 1],
    [table, undefined, 'top', 0, 0],
  ] as const)
    for (const view of ['2d', '3d'] as const) {
      const hung = ItemNode.parse({
        ...chair,
        id: 'item_hung',
        parentId: host.id,
        asset: { ...chair.asset, attachTo, dimensions: [0.5, 0.8, 0.5] },
        surfaceBinding: { target: host.id, feature, u, v, offset: 0.1, pose: 'normal' },
        children: ['item_held'],
      }) as unknown as Held
      const held = ItemNode.parse({ ...chair, id: 'item_held', parentId: hung.id })
      type Bound = Held & { surfaceBinding: { offset: number } }
      const items = () =>
        Object.values(useScene.getState().nodes).filter(
          ({ type, parentId }) => type === 'item' && parentId === host.id,
        ) as unknown as Bound[]
      let made: Bound[] = []
      await carried(hung, view, [{ at: [0, 0, 0] }], {
        others: [ceiling, table, held],
        take: () => {
          // It stands where its binding puts it.
          useScene.getState().updateNode(hung.id as AnyNodeId, { name: 'Hung' })
          duplicateNodeAndPickUp(useScene.getState().nodes[hung.id as AnyNodeId]!)
          made = items()
        },
      })
      const [stood, copy] = made
      expect(copy!.surfaceBinding.offset).toBeCloseTo(0.1)
      for (const i of [0, 1, 2]) expect(copy!.position[i]).toBeCloseTo(stood!.position[i]!)
    }
})

test('a slab is built for a consumer that names no scene, with what its context gives', () => {
  const at = { ...level, children: [slab.id] }
  const ctx = {
    resolve: (id: string) => [at, slab].find((node) => node.id === id),
    parent: at,
    children: [],
    siblings: [],
  }
  const build = { node: slab, detail: 'high', depsVersion: '1' }
  const deps = slabGeometry.dependencies(slab, ctx as never)
  expect(slabGeometry.build({ ...build, deps } as never).parts).toHaveLength(2)
})

test('what tells where a rock is shown stays public', async () => {
  expect(await import('@pascal-app/core')).toMatchObject({
    effectiveBuilding: expect.any(Function),
    effectiveRock: expect.any(Function),
  })
})
