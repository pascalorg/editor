import { afterEach, describe, expect, test } from 'bun:test'
import {
  DoorNode,
  getEffectiveNode,
  getWallCurveFrameAt,
  getWallCurveLength,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { clampDoorToWall, clampWindowToWall, slidingStyleChange } from '@pascal-app/core/building'
import { openingWorldPosition } from '../__tests__/opening-world-position'
import { constrainCurtainOpening, curtainOpeningLimits } from './curtain-opening-limits'
import { createOpeningPropertyPreview } from './opening-property-preview'
import { openingPropertyPreviewHost } from './opening-property-preview-host'
import { resolveWallAttachmentAtPlanPoint } from './wall-attach-target'

globalThis.requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}
globalThis.cancelAnimationFrame ??= () => {}
const initial = useScene.getState()
afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  useScene.setState(initial)
  useScene.temporal.getState().clear()
})

const wall = WallNode.parse({ start: [0, 0], end: [10, 0], height: 2.5, wallType: 'curtain' })
const door = DoorNode.parse({
  parentId: wall.id,
  wallId: wall.id,
  hostedBy: { hostId: wall.id, surfaceId: 'a', cutMode: 'through' },
  position: [1.07, 1.05, 0],
})
const nodes = { [wall.id]: wall, [door.id]: door }

test('door dimensions leave room for its surround and preserve its floor anchor', () => {
  const result = constrainCurtainOpening(door, { width: 3, height: 3.5 }, nodes)
  expect(result.width).toBeCloseTo(2.04)
  expect(result.height).toBeCloseTo(2.45)
  expect(result.position?.[1]).toBeCloseTo(1.225)
})

test('window grows about its center and position edits keep all four surrounds inside', () => {
  const window = WindowNode.parse({ parentId: wall.id, position: [5, 1.5, 0], width: 1, height: 1 })
  expect(curtainOpeningLimits(window, nodes)?.height).toBeCloseTo(1.9)
  const result = constrainCurtainOpening(window, { position: [-5, 4, 0] }, nodes)
  expect(result.position).toEqual([0.55, 1.9500000000000002, 0])
  expect(result.width).toBe(1)
  expect(result.height).toBe(1)
})

test('door and window placement keep the curtain perimeter surround clear', () => {
  const doorPosition = clampDoorToWall(wall, 0, 1, 2, undefined, nodes)
  const windowPosition = clampWindowToWall(wall, 0, 0, 1, 1, nodes)
  expect(doorPosition).toEqual({ clampedX: 0.55, clampedY: 1, fits: true })
  expect(windowPosition).toEqual({ clampedX: 0.55, clampedY: 0.55, fits: true })
})

test('placement uses curved curtain arc length at the far perimeter', () => {
  const curvedWall = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    curveOffset: 1,
    height: 2.5,
    wallType: 'curtain',
  })
  const curvedNodes = { [curvedWall.id]: curvedWall }
  const expectedX = getWallCurveLength(curvedWall) - 0.55
  expect(clampDoorToWall(curvedWall, 100, 1, 2).clampedX).toBeCloseTo(expectedX)
  expect(clampWindowToWall(curvedWall, 100, 1, 1, 1, curvedNodes).clampedX).toBeCloseTo(expectedX)
  const pointer = getWallCurveFrameAt(curvedWall, 0.75).point
  expect(resolveWallAttachmentAtPlanPoint(curvedWall, [pointer.x, pointer.y])?.localX).toBeCloseTo(
    getWallCurveLength(curvedWall) * 0.75,
  )
  const localX = getWallCurveLength(curvedWall) * 0.75
  const props = { parentId: curvedWall.id, position: [localX, 1, 0] }
  expect(openingWorldPosition(curvedWall, DoorNode.parse(props), 2, 0.2)).toEqual([
    pointer.x,
    3.2,
    pointer.y,
  ])
  expect(openingWorldPosition(curvedWall, WindowNode.parse(props), 2, 0.2)).toEqual([
    pointer.x,
    3.2,
    pointer.y,
  ])
})

test('non-curtain hosts retain their existing sizing policy', () => {
  const patch = { width: 20 }
  expect(
    constrainCurtainOpening(door, patch, {
      ...nodes,
      [wall.id]: { ...wall, wallType: 'standard' },
    }),
  ).toBe(patch)
})

test('door drag writes no scene history until commit and undoes in one step', () => {
  useScene.setState({ nodes, dirtyNodes: new Set() })
  useScene.temporal.getState().resume()
  useScene.temporal.getState().clear()
  const preview = createOpeningPropertyPreview<DoorNode>(door.id, openingPropertyPreviewHost)
  for (const width of [1.2, 1.5, 3]) preview.preview({ width })
  expect(useScene.getState().nodes[door.id]).toEqual(door)
  expect(getEffectiveNode(door).width).toBeCloseTo(2.04)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  preview.commit({ width: 3 })
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  expect((useScene.getState().nodes[door.id] as DoorNode).width).toBeCloseTo(2.04)
  useScene.temporal.getState().undo()
  expect((useScene.getState().nodes[door.id] as DoorNode).width).toBe(door.width)
  useScene.temporal.getState().redo()
  expect((useScene.getState().nodes[door.id] as DoorNode).width).toBeCloseTo(2.04)
})

test('a second property preview constrains against the in-flight opening', () => {
  const window = WindowNode.parse({
    parentId: wall.id,
    position: [5, 1.25, 0],
    width: 1,
    height: 1,
  })
  useScene.setState({ nodes: { ...nodes, [window.id]: window }, dirtyNodes: new Set() })
  const preview = createOpeningPropertyPreview<WindowNode>(window.id, openingPropertyPreviewHost)
  preview.preview({ width: 1.8 })
  preview.preview({ height: 1.4 })
  expect(getEffectiveNode(window)).toMatchObject({ width: 1.8, height: 1.4 })
  preview.commit()
  expect(useScene.getState().nodes[window.id]).toMatchObject({ width: 1.8, height: 1.4 })
})

test('editing an opening inside the perimeter moves it back into a legal position', () => {
  const flushDoor = DoorNode.parse({
    parentId: wall.id,
    position: [0, 1.05, 0],
    width: 0.9,
  })
  // This predates span validation. Editing must still bring it back inside.
  useScene.getState().setScene({ ...nodes, [flushDoor.id]: flushDoor }, [wall.id])
  const preview = createOpeningPropertyPreview<DoorNode>(flushDoor.id, openingPropertyPreviewHost)
  preview.preview({ width: 1 })
  expect(getEffectiveNode(flushDoor)).toMatchObject({ position: [0.55, 1.05, 0], width: 1 })
  preview.commit()
  expect(useScene.getState().nodes[flushDoor.id]).toMatchObject({
    position: [0.55, 1.05, 0],
    width: 1,
  })
})

test('cancel and a history-cleared preview cannot be committed by a stale release', () => {
  useScene.setState({ nodes, dirtyNodes: new Set() })
  const preview = createOpeningPropertyPreview<DoorNode>(door.id, openingPropertyPreviewHost)
  preview.preview({ height: 2.4 })
  preview.cancel()
  expect(getEffectiveNode(door).height).toBe(door.height)
  preview.preview({ height: 2.4 })
  useLiveNodeOverrides.getState().clearAll()
  preview.commit({ height: 2.4 })
  expect(useScene.getState().nodes[door.id]).toEqual(door)
})

test('entry fixed lights stay within the curtain perimeter during placement and resize', () => {
  const entry = DoorNode.parse({
    ...door,
    width: 1,
    sidelightLeft: 0.3,
    sidelightRight: 0.5,
    transomHeight: 0.4,
  })
  const placed = clampDoorToWall(wall, 0, 1, 2.1, entry)
  expect(placed.clampedX).toBeCloseTo(0.85)
  expect(placed.clampedY).toBeCloseTo(1.05)
  const result = constrainCurtainOpening(entry, { position: [0, 1.05, 0], height: 3 }, nodes)
  expect(result.position?.[0]).toBeCloseTo(0.85)
  expect(result.height).toBeCloseTo(2.45)
  expect(result.transomHeight).toBe(0)
})

for (const wallType of ['standard', 'curtain'] as const) {
  test(`entry transom preview and commit clamp under a ${wallType} wall without shrinking the leaf`, () => {
    const host = WallNode.parse({ ...wall, wallType })
    const entry = DoorNode.parse({ ...door, transomHeight: 0.1 })
    useScene.setState({ nodes: { [host.id]: host, [entry.id]: entry }, dirtyNodes: new Set() })
    const preview = createOpeningPropertyPreview<DoorNode>(entry.id, openingPropertyPreviewHost)
    preview.preview({ transomHeight: 1 })
    const expected = wallType === 'curtain' ? 0.35 : 0.4
    expect(getEffectiveNode(entry).transomHeight).toBeCloseTo(expected)
    expect(getEffectiveNode(entry).height).toBe(2.1)
    preview.commit({ transomHeight: 1 })
    const saved = useScene.getState().nodes[entry.id] as DoorNode
    expect(saved.transomHeight).toBeCloseTo(expected)
    expect(saved.height).toBe(2.1)
    expect(saved.position[1]).toBeCloseTo(1.05)
  })
}

describe('a door edit the wall is too low for is not written', () => {
  // A 6 m standard wall of the given height, with the door on it.
  const on = (height: number, fields: Partial<DoorNode>) => {
    const host = WallNode.parse({ start: [0, 0], end: [6, 0], height, wallType: 'standard' })
    const opening = DoorNode.parse({
      parentId: host.id,
      wallId: host.id,
      position: [3, 1.05, 0],
      ...fields,
    })
    return { opening, nodes: { [host.id]: host, [opening.id]: opening } }
  }

  test('choosing the automatic layout on a sliding door adds a box the wall has no room for', () => {
    // 2.1 m leaves under the 0.15 m box the automatic preset puts in the reveal: 2.25 m.
    const sliding = { doorType: 'sliding', slidingStyle: 'patio', width: 1.6, height: 2.1 } as const
    const low = on(2.2, sliding)
    const patch = slidingStyleChange(low.opening, 'single')
    expect(patch.operator).toBe('exposed')
    expect(constrainCurtainOpening(low.opening, patch, low.nodes)).toEqual({})
    const tall = on(2.3, sliding)
    expect(constrainCurtainOpening(tall.opening, patch, tall.nodes)).toEqual(patch)
  })

  test('raising a box on the wall face past the wall top', () => {
    // 2.1 m leaves under a box on the face, lapping no head: 2.3 m with a 0.2 m box.
    const { opening, nodes } = on(2.4, {
      doorType: 'sliding',
      slidingStyle: 'single',
      leafCount: 1,
      width: 1,
      height: 2.1,
      operator: 'exposed',
      operatorHeight: 0.2,
      mounting: 'face',
      mountingOverlap: 0,
    })
    expect(constrainCurtainOpening(opening, { operatorHeight: 0.4 }, nodes)).toEqual({})
    expect(constrainCurtainOpening(opening, { operatorHeight: 0.3 }, nodes)).toEqual({
      operatorHeight: 0.3,
    })
  })

  test('lapping the head further on the wall face, with no box: leaves and rail past the top', () => {
    // 2.35 m leaves lapping the head by 0.15 m reach 2.50 m with their rail on a 2.40 m wall.
    for (const operator of ['hidden', 'flush', undefined] as const) {
      const fields = {
        doorType: 'sliding',
        slidingStyle: 'single',
        leafCount: 1,
        width: 1,
        height: 2.35,
        ...(operator ? { operator } : {}),
      } as const
      const { opening, nodes } = on(2.4, { ...fields, mounting: 'face', mountingOverlap: 0 })
      expect(constrainCurtainOpening(opening, { mountingOverlap: 0.15 }, nodes)).toEqual({})
      expect(constrainCurtainOpening(opening, { mountingOverlap: 0.02 }, nodes)).toEqual({
        mountingOverlap: 0.02,
      })
      // Choosing the face for a door in the reveal is checked too.
      const reveal = on(2.4, { ...fields, mountingOverlap: 0.15 })
      expect(constrainCurtainOpening(reveal.opening, { mounting: 'face' }, reveal.nodes)).toEqual(
        {},
      )
    }
  })

  test('a door with no operator box keeps today’s edits, taller than its wall or not', () => {
    const { opening, nodes } = on(2.4, { width: 0.9, height: 2.1 })
    expect(constrainCurtainOpening(opening, { height: 3 }, nodes)).toEqual({ height: 3 })
  })
})
