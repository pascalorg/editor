import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  StairNode,
  StairSegmentNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  Evaluator,
  getPendingRoofMergeCount,
  NodeRenderer,
  RoofSystem,
  StairSystem,
  useViewer,
} from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { Box3, type BufferGeometry, type Mesh, type Object3D, Vector3 } from 'three'
import { runHandleGesture } from '../../../editor/src/components/editor/handles/handle-gesture'
import { RoofEditSystem } from '../../../editor/src/components/systems/roof/roof-edit-system'
import { StairEditSystem } from '../../../editor/src/components/systems/stair/stair-edit-system'
import { builtinPlugin } from '../index'

// A size arrow publishes values as it is dragged; what it resizes is drawn at them before release.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}
globalThis.cancelAnimationFrame ??= () => {}

/**
 * Runs frames until what is on screen is up to date. A drag leaves a slow computer time between two
 * rebuilds, so how many frames that takes is not the same everywhere.
 */
async function settle(renderer: Awaited<ReturnType<typeof create>>, least = 4) {
  const waits = () => {
    const { dirtyNodes, nodes } = useScene.getState()
    return getPendingRoofMergeCount() > 0 || [...dirtyNodes].some((id) => id in nodes)
  }
  for (let i = 0; i < least || waits(); i++) {
    if (i > 2000) throw new Error('The last change is never drawn')
    await act(async () => {
      await renderer.advanceFrames(1, 1 / 60)
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
  }
}

const level = LevelNode.parse({ id: 'level_live', level: 0 })
let restore = () => {}
beforeEach(() => {
  const registry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  for (const definition of builtinPlugin.nodes) registerNode(definition)
  restore = () => {
    registry()
    useScene.setState(scene)
    useViewer.setState(viewer)
    sceneRegistry.clear()
  }
})
afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  restore()
})

const cases = [
  {
    name: 'roof',
    parent: RoofNode.parse({ id: 'roof_live', parentId: level.id }) as AnyNode,
    part: RoofSegmentNode.parse({ parentId: 'roof_live', width: 6, depth: 5 }) as AnyNode,
    from: 6,
    shown: (root: Object3D) => root.getObjectByName('merged-roof')!,
  },
  {
    name: 'stair',
    parent: StairNode.parse({ id: 'stair_live', parentId: level.id }) as AnyNode,
    part: StairSegmentNode.parse({ parentId: 'stair_live', width: 1 }) as AnyNode,
    from: 1,
    shown: (_: Object3D, part: Object3D) => part,
  },
]
for (const { name, parent, part, from, shown } of cases)
  test(`a ${name} is drawn at the width its arrow is dragged to, and back on Escape`, async () => {
    useScene.getState().setScene(
      {
        [level.id]: { ...level, children: [parent.id] },
        [parent.id]: { ...parent, children: [part.id] },
        [part.id]: part,
      } as unknown as Record<AnyNodeId, AnyNode>,
      [level.id],
    )
    const renderer = await create(
      <>
        <NodeRenderer nodeId={parent.id as AnyNodeId} />
        <RoofSystem />
        <StairSystem />
        <RoofEditSystem />
        <StairEditSystem />
      </>,
    )
    const frames = () => settle(renderer, 6)
    const width = () => {
      const mesh = shown(
        sceneRegistry.nodes.get(parent.id)!,
        sceneRegistry.nodes.get(part.id)!,
      ) as Mesh
      const box = new Box3().setFromBufferAttribute(mesh.geometry.getAttribute('position') as never)
      return box.max.x - box.min.x
    }
    await frames()
    await act(async () => useViewer.getState().setSelection({ selectedIds: [part.id as never] }))
    await frames()
    const rest = width()
    const drag = runHandleGesture<number>(
      { overrideId: part.id as AnyNodeId, move: (value) => ({ width: value }) as never },
      { nodeId: part.id as AnyNodeId, onEnd() {} },
    )
    try {
      for (const more of [1, 2]) {
        await act(async () => drag.preview(from + more))
        await frames()
        expect(width() - rest).toBeCloseTo(more, 1)
      }
      expect(useScene.document.get(part.id)).toMatchObject({ width: from })
      await act(async () => drag.cancel('cancel'))
      await frames()
      expect(width()).toBeCloseTo(rest)
    } finally {
      await renderer.unmount()
    }
  })

// Every kind that cuts the roof it stands on, whatever it is; one that draws on it cuts nothing.
const CUTS_ROOF = builtinPlugin.nodes.filter(({ capabilities }) => {
  const accessory = capabilities?.roofAccessory
  return (
    accessory && (capabilities.cuts || accessory.buildCut) && !accessory.dirtyHandledByOwnSystem
  )
})

test('something cuts roofs', () => expect(CUTS_ROOF.length).toBeGreaterThan(1))
for (const definition of CUTS_ROOF)
  for (const painted of [false, true])
    test(`the hole of a ${definition.kind} follows its drag in a ${painted ? 'painted' : 'plain'} roof, and the release builds it whole`, async () => {
      const segment = {
        ...RoofSegmentNode.parse({ parentId: 'roof_live', width: 10, depth: 6, pitch: 30 }),
        ...(painted ? { materialPreset: 'metal-dark' } : {}),
      } as unknown as AnyNode
      const opening = (definition.schema as { parse(value: unknown): AnyNode }).parse({
        ...definition.defaults?.(),
        type: definition.kind,
        parentId: segment.id,
        roofSegmentId: segment.id,
        position: [-2, 1.4, 1.4],
        width: 1,
      })
      useScene.getState().setScene(
        {
          [level.id]: { ...level, children: ['roof_live'] },
          roof_live: {
            ...RoofNode.parse({ id: 'roof_live', parentId: level.id }),
            children: [segment.id],
          },
          [segment.id]: { ...segment, children: [opening.id] },
          [opening.id]: opening,
        } as unknown as Record<AnyNodeId, AnyNode>,
        [level.id],
      )
      const renderer = await create(
        <>
          <NodeRenderer nodeId={'roof_live' as AnyNodeId} />
          <RoofSystem />
        </>,
      )
      const frames = (least?: number) => settle(renderer, least)
      const shell = () =>
        (painted
          ? sceneRegistry.nodes.get(segment.id)!
          : sceneRegistry.nodes.get('roof_live')!.getObjectByName('merged-roof')!) as Mesh
      /** How much of the roof is still covered. */
      const covered = () => {
        const { geometry } = shell()
        const corner = (i: number) =>
          new Vector3().fromBufferAttribute(
            geometry.getAttribute('position') as never,
            geometry.index ? geometry.index.getX(i) : i,
          )
        let area = 0
        for (const { start, count, materialIndex } of geometry.groups)
          for (let i = start; materialIndex === 3 && i < start + count; i += 3) {
            const [a, b, c] = [corner(i), corner(i + 1), corner(i + 2)]
            area += b.sub(a).cross(c.sub(a)).length() / 2
          }
        return area
      }
      const drag = async (width: number) => {
        const cuts = spyOn(Evaluator.prototype, 'evaluate')
        await act(async () => useLiveNodeOverrides.getState().set(opening.id, { width } as never))
        await frames()
        // Cuts in something as long as the roof: a kind cuts its own parts too.
        const count = cuts.mock.calls.filter(([{ geometry }]) => {
          const box = new Box3().setFromBufferAttribute(geometry.getAttribute('position') as never)
          return box.max.x - box.min.x > 9
        }).length
        cuts.mockRestore()
        return count
      }
      try {
        await frames(8)
        const rest = covered()
        const scene = useScene.document.get(opening.id)
        const first = await drag(3)
        const wide = covered()
        expect(wide).toBeLessThan(rest - 1)
        // The next steps cut the one opening and put the segment together: no more than the first,
        // and nothing is written.
        for (const width of [2.6, 2.2]) expect(await drag(width)).toBeLessThanOrEqual(first)
        expect(covered()).toBeGreaterThan(wide)
        expect(useScene.document.get(opening.id)).toBe(scene)
        await act(async () => {
          useScene.getState().updateNode(opening.id, { width: 3 } as never)
          useLiveNodeOverrides.getState().clear(opening.id)
        })
        await frames()
        expect(covered() / wide).toBeCloseTo(1, 1)
      } finally {
        await renderer.unmount()
      }
    })

test('on a slow computer a hole still follows its drag, and the rebuilds leave it time to move', async () => {
  const definition = CUTS_ROOF[0]!
  const segment = RoofSegmentNode.parse({ parentId: 'roof_slow', width: 10, depth: 6, pitch: 30 })
  const opening = (definition.schema as { parse(value: unknown): AnyNode }).parse({
    ...definition.defaults?.(),
    type: definition.kind,
    parentId: segment.id,
    position: [-3, 1.4, 1.4],
  })
  useScene.getState().setScene(
    {
      [level.id]: { ...level, children: ['roof_slow'] },
      roof_slow: {
        ...RoofNode.parse({ id: 'roof_slow', parentId: level.id }),
        children: [segment.id],
      },
      [segment.id]: { ...segment, children: [opening.id] },
      [opening.id]: opening,
    } as unknown as Record<AnyNodeId, AnyNode>,
    [level.id],
  )
  const renderer = await create(
    <>
      <NodeRenderer nodeId={'roof_slow' as AnyNodeId} />
      <RoofSystem />
    </>,
  )
  await settle(renderer)
  // Every cut takes 25 ms here, and nothing else takes any time.
  let now = 0
  let cutting = 0
  const evaluate = Evaluator.prototype.evaluate
  const cut = spyOn(Evaluator.prototype, 'evaluate').mockImplementation(function (
    this: Evaluator,
    ...args: never
  ) {
    now += 25
    cutting += 25
    return (evaluate as (...args: never) => never).apply(this, args)
  } as never)
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const shell = () =>
    (sceneRegistry.nodes.get('roof_slow')!.getObjectByName('merged-roof') as Mesh).geometry
  try {
    const shown = new Set([shell()])
    // The pointer moves for four seconds, a little on every frame.
    while (now < 4000) {
      now += 16
      const position = [-3 + now / 1000, 1.4, 1.4]
      await act(async () => {
        useLiveNodeOverrides.getState().set(opening.id, { position } as never)
        await renderer.advanceFrames(1, 1 / 60)
      })
      shown.add(shell())
    }
    expect(shown.size).toBeGreaterThan(3)
    expect(cutting / now).toBeLessThan(0.5)
  } finally {
    clock.mockRestore()
    cut.mockRestore()
    await renderer.unmount()
  }
})

for (const gone of ['deleted', 'taken off the screen'] as const)
  test(`a roof ${gone} in the middle of a drag leaves nothing it built behind`, async () => {
    const segment = RoofSegmentNode.parse({ parentId: 'roof_gone', width: 10, depth: 6, pitch: 30 })
    const definition = CUTS_ROOF[0]!
    const opening = (definition.schema as { parse(value: unknown): AnyNode }).parse({
      ...definition.defaults?.(),
      type: definition.kind,
      parentId: segment.id,
      position: [-2, 1.4, 1.4],
    })
    useScene.getState().setScene(
      {
        [level.id]: { ...level, children: ['roof_gone'] },
        roof_gone: {
          ...RoofNode.parse({ id: 'roof_gone', parentId: level.id }),
          children: [segment.id],
        },
        [segment.id]: { ...segment, children: [opening.id] },
        [opening.id]: opening,
      } as unknown as Record<AnyNodeId, AnyNode>,
      [level.id],
    )
    const alive = new Set<BufferGeometry>()
    const evaluate = Evaluator.prototype.evaluate
    const watched = spyOn(Evaluator.prototype, 'evaluate').mockImplementation(function (
      this: Evaluator,
      ...args: never
    ) {
      const result = (evaluate as (...args: never) => Mesh).apply(this, args)
      alive.add(result.geometry)
      result.geometry.addEventListener('dispose', () => alive.delete(result.geometry))
      return result as never
    } as never)
    function Shown() {
      const there = useScene((state) => !!state.nodes['roof_gone' as AnyNodeId])
      return there ? <NodeRenderer nodeId={'roof_gone' as AnyNodeId} /> : null
    }
    const renderer = await create(
      <>
        <Shown />
        <RoofSystem />
      </>,
    )
    const frames = () => settle(renderer, 6)
    try {
      await frames()
      await act(async () => useLiveNodeOverrides.getState().set(opening.id, { width: 2 } as never))
      await frames()
      expect(alive.size).toBeGreaterThan(0)
      if (gone === 'deleted') {
        await act(async () => useScene.getState().deleteNode('roof_gone' as AnyNodeId))
        await frames()
      } else await renderer.unmount()
      expect(alive.size).toBe(0)
    } finally {
      watched.mockRestore()
      useLiveNodeOverrides.getState().clearAll()
      await renderer.unmount()
    }
  })

test('an opening carried to the next segment is cut there as it goes', async () => {
  const definition = CUTS_ROOF[0]!
  const parts = [0, 1].map((i) =>
    RoofSegmentNode.parse({
      id: `rseg_carry_${i}`,
      parentId: 'roof_carry',
      width: 10,
      depth: 6,
      pitch: 30,
      position: [i * 12, 0, 0],
    }),
  )
  const [from, to] = parts as [RoofSegmentNode, RoofSegmentNode]
  const [still, carried] = [-2, 2].map((x) =>
    (definition.schema as { parse(value: unknown): AnyNode }).parse({
      ...definition.defaults?.(),
      type: definition.kind,
      parentId: from.id,
      position: [x, 1.4, 1.4],
    }),
  ) as [AnyNode, AnyNode]
  useScene.getState().setScene(
    {
      [level.id]: { ...level, children: ['roof_carry'] },
      roof_carry: {
        ...RoofNode.parse({ id: 'roof_carry', parentId: level.id }),
        children: [from.id, to.id],
      },
      [from.id]: { ...from, children: [still.id, carried.id] },
      [to.id]: to,
      [still.id]: still,
      [carried.id]: carried,
    } as unknown as Record<AnyNodeId, AnyNode>,
    [level.id],
  )
  const { capabilities } = nodeRegistry.forNode(still)!
  const built = spyOn(capabilities as Required<typeof capabilities>, 'cuts')
  const renderer = await create(
    <>
      <NodeRenderer nodeId={'roof_carry' as AnyNodeId} />
      <RoofSystem />
    </>,
  )
  const frames = () => settle(renderer)
  const faces = () =>
    (
      sceneRegistry.nodes.get('roof_carry')!.getObjectByName('merged-roof') as Mesh
    ).geometry.getAttribute('position').count
  const { set, clearAll } = useLiveNodeOverrides.getState()
  const moved = { parentId: to.id, position: [1, 1.4, 1.4] }
  const carry = (position: number[]) =>
    act(async () => {
      set(from.id, { children: [still.id] } as never)
      set(to.id, { children: [carried.id] } as never)
      set(carried.id, { ...moved, position } as never)
    })
  try {
    await frames()
    const rest = faces()
    await carry([0, 1.4, 1.4])
    await frames()
    built.mockClear()
    await carry(moved.position)
    await frames()
    expect(built.mock.calls.map(([{ id }]) => id)).toContain(carried.id)
    const held = faces()
    expect(held).not.toBe(rest)
    await act(async () => {
      const { updateNode } = useScene.getState()
      updateNode(from.id, { children: [still.id] } as never)
      updateNode(to.id, { children: [carried.id] } as never)
      updateNode(carried.id, moved as never)
      clearAll()
    })
    await frames()
    expect(faces()).toBe(held)
  } finally {
    built.mockRestore()
    clearAll()
    await renderer.unmount()
  }
})

/** A steady stream of numbers from 0 to 1. */
function random(seed: number) {
  let state = seed
  return () => {
    state = (state * 16807) % 2147483647
    return state / 2147483647
  }
}

/** The faces of the merged roof on screen, in the order they were cut. */
function mergedFaces(roofId: string) {
  const { geometry } = sceneRegistry.nodes.get(roofId)!.getObjectByName('merged-roof') as Mesh
  return {
    groups: geometry.groups.map(({ start, count, materialIndex }) => [start, count, materialIndex]),
    index: geometry.index && Array.from(geometry.index.array),
    ...Object.fromEntries(
      ['position', 'normal', 'uv'].map((name) => [
        name,
        Array.from(geometry.getAttribute(name).array),
      ]),
    ),
  }
}

type RoofCase = {
  parts: Record<string, unknown>[]
  openings: [number, number[]][]
  moved: number
  /** Every opening cuts as wide as the one that is moved, which is resized instead. */
  linked?: boolean
}
const twoSkylights: RoofCase = {
  parts: [{ width: 10, depth: 6, pitch: 30, roofType: 'gable' }],
  openings: [
    [0, [-3, 1.4, 1.4]],
    [0, [2, 1.4, 1.4]],
  ],
  moved: 0,
}
const FORMS = ['gable', 'shed', 'hip', 'gambrel']
function anyRoof(seed: number): RoofCase {
  const next = random(seed * 7919)
  const pick = (count: number) => Math.floor(next() * count)
  const parts = Array.from({ length: 1 + pick(3) }, (_, i) => ({
    width: 7 + next() * 3,
    depth: 4 + next() * 2,
    pitch: 25 + next() * 20,
    roofType: FORMS[pick(FORMS.length)],
    position: [i * (3 + next() * 3), 0, next() * 2],
    rotation: (pick(4) * Math.PI) / 2,
  }))
  const openings = Array.from({ length: 1 + pick(4) }, (): [number, number[]] => [
    pick(parts.length),
    [next() * 6 - 3, 1.4, 0.8 + next()],
  ])
  return { parts, openings, moved: pick(openings.length) }
}
const roofs: [string, RoofCase][] = [
  ['the first of two skylights', twoSkylights],
  ['the first of two whose cuts follow the second', { ...twoSkylights, moved: 1, linked: true }],
  ...Array.from({ length: 16 }, (_, i): [string, RoofCase] => [
    `any roof ${i + 1}`,
    anyRoof(i + 1),
  ]),
]
for (const [name, { parts, openings, moved, linked }] of roofs)
  test(`what a drag shows is what the release builds, face for face: ${name}`, async () => {
    const segments = parts.map((part, i) =>
      RoofSegmentNode.parse({ id: `rseg_any_${i}`, parentId: 'roof_any', ...part }),
    )
    const accessories = openings.map(([host, position], i) => {
      const definition = CUTS_ROOF[i % CUTS_ROOF.length]!
      return (definition.schema as { parse(value: unknown): AnyNode }).parse({
        ...definition.defaults?.(),
        type: definition.kind,
        parentId: segments[host]!.id,
        roofSegmentId: segments[host]!.id,
        position,
        width: 1,
      })
    })
    useScene.getState().setScene(
      Object.fromEntries(
        [
          { ...level, children: ['roof_any'] },
          {
            ...RoofNode.parse({ id: 'roof_any', parentId: level.id }),
            children: segments.map(({ id }) => id),
          },
          ...segments.map((segment) => ({
            ...segment,
            children: accessories.filter((it) => it.parentId === segment.id).map(({ id }) => id),
          })),
          ...accessories,
        ].map((node) => [node.id, node]),
      ) as unknown as Record<AnyNodeId, AnyNode>,
      [level.id],
    )
    const mount = async () => {
      const renderer = await create(
        <>
          <NodeRenderer nodeId={'roof_any' as AnyNodeId} />
          <RoofSystem />
        </>,
      )
      await settle(renderer)
      return renderer
    }
    const { id, position } = accessories[moved] as AnyNode & { position: number[] }
    const change = (
      linked ? { width: 3 } : { position: [position[0]! + 1, position[1], position[2]] }
    ) as never
    const { capabilities } = CUTS_ROOF[0]!
    const publish = capabilities!.cuts!
    const cutting =
      linked &&
      spyOn(capabilities as { cuts: typeof publish }, 'cuts').mockImplementation((node, ctx) => {
        const { width } = ctx.nodes[id] as { width?: number }
        return publish({ ...node, width } as never, ctx)
      })
    const dragged = await mount()
    const before = mergedFaces('roof_any')
    await act(async () => useLiveNodeOverrides.getState().set(id, change))
    await settle(dragged)
    const shown = mergedFaces('roof_any')
    await act(async () => {
      useScene.getState().updateNode(id, change)
      useLiveNodeOverrides.getState().clear(id)
    })
    await dragged.unmount()
    const released = await mount()
    try {
      expect(shown).toEqual(mergedFaces('roof_any'))
      if (name.startsWith('the first')) expect(shown).not.toEqual(before)
    } finally {
      if (cutting) cutting.mockRestore()
      await released.unmount()
    }
  })
