import { describe, expect, test } from 'bun:test'
import { cornerWindowIssues } from '../agent-operations/corner-window'
import { isAgentRefusal } from '../agent-tools/refusal'
import { cornerPair } from '../lib/corner-pair'
import { type AnyNode, LevelNode, WallNode, WindowNode } from '../schema'
import { deriveWallLinks } from '../systems/wall/wall-joins'
import {
  type CornerWindowInput,
  cornerPartnerUpdates,
  cornerSideWidth,
  planCornerWindow as planOnLevel,
  strayCornerClears,
  unwrapCorner,
  wrapCorner,
} from './corner-window'

/**
 * A window that wraps the corner of a bay: Pascal had no corner window (a window ends at its wall
 * and the corner stays solid). A corner window is two windows, one per wall, both running to the
 * corner and joined, the glass fused at the corner (or meeting at a thin post), at any angle the
 * walls make. What goes wrong, written first: a window stopping short of the corner; the two sides
 * out of step (heights, sills); one wall's side placed on the wrong wall or end; a square-only
 * answer at a bay's 135° or an acute 60°; a degenerate corner accepted; unwrapping deleting a
 * window.
 */

type Nodes = Record<string, AnyNode>
const LEVEL = 'level_corner'

/** Wall A runs into the corner at the origin; wall B leaves it at `degrees` from A. */
function cornerScene(degrees: number, extra: AnyNode[] = []): Nodes {
  const rad = (degrees * Math.PI) / 180
  const a = WallNode.parse({ id: 'wall_a', parentId: LEVEL, start: [4, 0], end: [0, 0] })
  const b = WallNode.parse({
    id: 'wall_b',
    parentId: LEVEL,
    start: [0, 0],
    end: [4 * Math.cos(rad), 4 * Math.sin(rad)],
  })
  const walls = [a, b, ...extra.filter((w): w is WallNode => w.type === 'wall')]
  const links = deriveWallLinks(walls)
  for (const w of walls) w.links = links.get(w.id)!
  const level = LevelNode.parse({ id: LEVEL, children: [a.id, b.id, ...extra.map((n) => n.id)] })
  return Object.fromEntries([level, a, b, ...extra].map((node) => [node.id, node]))
}

const planCornerWindow = (nodes: Nodes, input: Omit<CornerWindowInput, 'levelId'>) =>
  planOnLevel(nodes, { ...input, levelId: LEVEL })

const apply = (nodes: Nodes, windows: WindowNode[]) => ({
  ...nodes,
  ...Object.fromEntries(windows.map((window) => [window.id, window])),
})

const refusalOf = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    if (isAgentRefusal(error)) return error.code
    throw error
  }
  return null
}

for (const degrees of [90, 135, 60])
  describe(`a corner window at ${degrees}°`, () => {
    test('one window on each wall, each running to the corner, joined and fused', () => {
      const { windows } = planCornerWindow(cornerScene(degrees), { corner: [0, 0], width: 1.2 })
      for (const window of windows) {
        expect(window.frameThickness).toBe(0.02)
        expect(window.casingFaceA).toBe(true)
        expect(window.casingFaceB).toBe(true)
      }
      const [onA, onB] = ['wall_a', 'wall_b'].map((id) => windows.find((w) => w.parentId === id)!)
      // Wall A is 4 m long and ends at the corner; wall B starts there.
      expect(onA!.position[0]).toBeCloseTo(4 - 0.6, 6)
      expect(onB!.position[0]).toBeCloseTo(0.6, 6)
      expect(onA!.corner).toEqual({ end: 'end', partnerId: onB!.id, post: 'none' })
      expect(onB!.corner).toEqual({ end: 'start', partnerId: onA!.id, post: 'none' })
      expect([onA!.height, onA!.position[1]]).toEqual([onB!.height, onB!.position[1]])
      const pair = cornerPair(apply(cornerScene(degrees), windows), onA!)
      expect(pair?.partner.id).toBe(onB!.id)
      expect(pair?.angle).toBeCloseTo(degrees, 6)
    })

    test('each side takes its own width, and a post on request', () => {
      const { windows } = planCornerWindow(cornerScene(degrees), {
        corner: [0, 0],
        width: 1.2,
        widths: { wall_b: 1.6 },
        post: 'post',
      })
      const onB = windows.find((w) => w.parentId === 'wall_b')!
      expect([onB.width, onB.position[0], onB.corner?.post]).toEqual([1.6, 0.8, 'post'])
    })
  })

// A window with no sill is centred on its wall; the two sides of a corner window must keep one sill
// whatever their walls, so with walls of two heights both are centred on the lower one.
describe('a corner window with no sill given', () => {
  const heights = (a: number, b: number) => {
    const nodes = cornerScene(90)
    nodes.wall_a = WallNode.parse({ ...nodes.wall_a, height: a })
    nodes.wall_b = WallNode.parse({ ...nodes.wall_b, height: b })
    return planCornerWindow(nodes, { corner: [0, 0], width: 1.2 }).windows
  }
  const sill = (window: WindowNode) => window.position[1] - window.height / 2

  test('is centred on its walls when they are as tall', () => {
    const windows = heights(2.5, 2.5)
    expect(windows.map(sill)).toEqual([expect.closeTo(0.5, 6), expect.closeTo(0.5, 6)])
  })

  test('keeps one sill across walls of two heights, centred on the lower', () => {
    const windows = heights(2.5, 3)
    expect(windows.map(sill)).toEqual([expect.closeTo(0.5, 6), expect.closeTo(0.5, 6)])
  })

  test('keeps the sill it is given on both sides', () => {
    const nodes = cornerScene(90)
    const { windows } = planCornerWindow(nodes, { corner: [0, 0], width: 1.2, sillHeight: 0.9 })
    expect(windows.map(sill)).toEqual([expect.closeTo(0.9, 6), expect.closeTo(0.9, 6)])
  })
})

describe('what a corner window refuses', () => {
  test('a point where no two walls meet', () => {
    expect(refusalOf(() => planCornerWindow(cornerScene(90), { corner: [2, 0], width: 1 }))).toBe(
      'no_corner',
    )
  })

  test('a degenerate corner, nearly folded back or nearly straight', () => {
    for (const degrees of [5, 176])
      expect(
        refusalOf(() => planCornerWindow(cornerScene(degrees), { corner: [0, 0], width: 1 })),
      ).toBe('corner_angle')
  })

  test('a side wider than its wall', () => {
    expect(refusalOf(() => planCornerWindow(cornerScene(90), { corner: [0, 0], width: 4.5 }))).toBe(
      'width_exceeds_wall',
    )
  })

  test('three walls at the point, without saying which two', () => {
    const c = WallNode.parse({ id: 'wall_c', parentId: LEVEL, start: [0, 0], end: [0, -3] })
    const nodes = cornerScene(90, [c])
    expect(refusalOf(() => planCornerWindow(nodes, { corner: [0, 0], width: 1 }))).toBe(
      'corner_ambiguous',
    )
    expect(
      planCornerWindow(nodes, { corner: [0, 0], width: 1, wallIds: ['wall_a', 'wall_c'] })
        .windows.map((w) => w.parentId)
        .sort(),
    ).toEqual(['wall_a', 'wall_c'])
  })
})

describe('by hand: wrap, keep in step, unwrap', () => {
  const plain = () => {
    const { windows } = planCornerWindow(cornerScene(135), { corner: [0, 0], width: 1.2 })
    const onA = windows.find((w) => w.parentId === 'wall_a')!
    const { corner: _corner, ...rest } = onA
    return { nodes: apply(cornerScene(135), [rest as WindowNode]), window: rest as WindowNode }
  }

  test('a window ending at a corner wraps it: its partner takes its width, height and sill', () => {
    const { nodes, window } = plain()
    const adjusted = { ...window, frameThickness: 0.035 }
    const { create, updates } = wrapCorner({ ...nodes, [window.id]: adjusted }, window.id)
    expect(create?.frameThickness).toBe(0.035)
    expect(create?.parentId).toBe('wall_b')
    expect([create?.width, create?.height, create?.position[1]]).toEqual([
      window.width,
      window.height,
      window.position[1],
    ])
    expect(updates).toEqual({
      [window.id]: { corner: { end: 'end', partnerId: create?.id, post: 'none' } },
    })
  })

  test('its partner takes its casing, each face on the same side of the corner', () => {
    const { nodes, window } = plain()
    const cased = { ...window, casingWidth: 0.1, casingFaceA: true, casingFaceB: false }
    const casingOf = (partner: WindowNode | null) => [
      partner?.casingWidth,
      partner?.casingFaceA,
      partner?.casingFaceB,
    ]
    // wall_a runs into the corner and wall_b on out of it: their `a` faces are on one side.
    const onward = wrapCorner({ ...nodes, [window.id]: cased }, window.id).create
    expect(casingOf(onward)).toEqual([0.1, true, false])
    // wall_b drawn back into the corner: its `a` is on the side of wall_a's `b`.
    const wallB = nodes.wall_b as WallNode
    const reversed = { ...wallB, start: wallB.end, end: wallB.start }
    const wallA = nodes.wall_a as WallNode
    const rows = deriveWallLinks([wallA, reversed])
    reversed.links = rows.get(wallB.id)!
    const back = wrapCorner(
      {
        ...nodes,
        wall_a: { ...wallA, links: rows.get(wallA.id)! },
        wall_b: reversed,
        [window.id]: cased,
      },
      window.id,
    ).create
    expect(casingOf(back)).toEqual([0.1, false, true])
  })

  // A window a few cm short of the corner still has a Corner section to wrap it.
  const onWall = (id: string, wall: string, x: number, width = 1.2) =>
    WindowNode.parse({
      id,
      parentId: wall,
      wallId: wall,
      position: [x, 1.25, 0],
      width,
      height: 1.5,
    })

  test('a window near a corner, not at it, is slid to the corner when it wraps', () => {
    // 0.10 m short of the end of wall_a (4 m long): its right edge is at 3.9 m.
    const near = onWall('window_near', 'wall_a', 3.3)
    const { create, updates } = wrapCorner(apply(cornerScene(90), [near]), near.id)
    expect(updates.window_near?.position?.[0]).toBeCloseTo(3.4, 6)
    expect(updates.window_near?.corner).toEqual({
      end: 'end',
      partnerId: create?.id,
      post: 'none',
    })
    expect(create?.position[0]).toBeCloseTo(0.6, 6)
  })

  test('a window farther than 0.30 m from a corner has none to wrap', () => {
    const far = onWall('window_far', 'wall_a', 3.0)
    expect(refusalOf(() => wrapCorner(apply(cornerScene(90), [far]), far.id))).toBe('no_corner')
  })

  test('a window already waiting at the other wall’s corner is adopted, not recreated', () => {
    const near = onWall('window_near', 'wall_a', 3.3)
    // 0.20 m short of the corner on wall_b, a different height and sill.
    const waiting = WindowNode.parse({
      id: 'window_waiting',
      parentId: 'wall_b',
      wallId: 'wall_b',
      position: [0.7, 1.4, 0],
      width: 1,
      height: 1.2,
    })
    const { create, updates } = wrapCorner(apply(cornerScene(90), [near, waiting]), near.id)
    expect(create).toBeNull()
    expect(Object.keys(updates).sort()).toEqual(['window_near', 'window_waiting'])
    expect(updates.window_waiting?.position?.[0]).toBeCloseTo(0.5, 6)
    expect(updates.window_waiting?.height).toBe(1.5)
    expect(updates.window_waiting?.corner).toEqual({
      end: 'start',
      partnerId: 'window_near',
      post: 'none',
    })
  })

  // Dragged away, a side kept naming its old partner: it was never offered again, and the old
  // partner kept a link to a window gone elsewhere.
  test('a window waiting there whose pair is broken is adopted, and its old partner let go', () => {
    const near = onWall('window_near', 'wall_a', 3.3)
    const stale = WindowNode.parse({
      ...onWall('window_stale', 'wall_b', 0.7, 1),
      corner: { end: 'start', partnerId: 'window_old', post: 'none' },
    })
    const old = WindowNode.parse({
      ...onWall('window_old', 'wall_b', 3, 1),
      corner: { end: 'start', partnerId: 'window_stale', post: 'none' },
    })
    const { create, updates } = wrapCorner(apply(cornerScene(90), [near, stale, old]), near.id)
    expect(create).toBeNull()
    expect(updates.window_stale?.corner?.partnerId).toBe('window_near')
    expect(updates.window_old).toEqual({ corner: undefined })
  })

  test('a window at a corner nearly straight has none to wrap', () => {
    const near = onWall('window_near', 'wall_a', 3.4)
    expect(refusalOf(() => wrapCorner(apply(cornerScene(176), [near]), near.id))).toBe(
      'corner_angle',
    )
  })

  test('a height or sill changed on one side changes the other', () => {
    const { windows } = planCornerWindow(cornerScene(90), { corner: [0, 0], width: 1.2 })
    const nodes = apply(cornerScene(90), windows)
    const onA = windows.find((w) => w.parentId === 'wall_a')!
    expect(cornerPartnerUpdates(nodes, onA.id, { height: 1.8 })).toMatchObject({
      height: 1.8,
    })
    expect(cornerPartnerUpdates(nodes, onA.id, { width: 2 })).toBeNull()
  })

  test('unwrapping a pair that no longer holds still clears both links', () => {
    const { windows } = planCornerWindow(cornerScene(90), { corner: [0, 0], width: 1.2 })
    const [a, b] = windows as [WindowNode, WindowNode]
    const moved = { ...a, position: [2, a.position[1], a.position[2]] as [number, number, number] }
    const nodes = apply(cornerScene(90), [moved, b])
    expect(Object.keys(unwrapCorner(nodes, a.id)).sort()).toEqual([a.id, b.id].sort())
    // After a drag: off its corner, both sides let go; still at it, nothing changes.
    expect(Object.keys(strayCornerClears(nodes, a.id)).sort()).toEqual([a.id, b.id].sort())
    expect(strayCornerClears(apply(cornerScene(90), windows), a.id)).toEqual({})
  })

  test('rehosting clears both links even when the moved edge still reaches a wall end', () => {
    const scene = cornerScene(90)
    const { windows } = planCornerWindow(scene, { corner: [0, 0], width: 1.2 })
    const [a, b] = windows as [WindowNode, WindowNode]
    const other = WallNode.parse({
      id: 'wall_other',
      parentId: LEVEL,
      start: [10, 0],
      end: [14, 0],
    })
    const moved = { ...a, parentId: other.id, wallId: other.id }
    const nodes = apply({ ...scene, [other.id]: other }, [moved, b])
    expect(strayCornerClears(nodes, a.id)).toEqual({
      [a.id]: { corner: undefined },
      [b.id]: { corner: undefined },
    })
    const plain = { ...b, corner: undefined }
    expect(strayCornerClears(apply(nodes, [plain]), a.id)).toEqual({
      [a.id]: { corner: undefined },
    })
  })

  test('unwrapping keeps both windows, plain, ending at the corner', () => {
    const { windows } = planCornerWindow(cornerScene(90), { corner: [0, 0], width: 1.2 })
    const nodes = apply(cornerScene(90), windows)
    const updates = unwrapCorner(nodes, windows[0]!.id)
    expect(Object.keys(updates).sort()).toEqual(windows.map((w) => w.id).sort())
    for (const patch of Object.values(updates)) expect(patch).toEqual({ corner: undefined })
  })
})

describe('verify_scene on corner windows', () => {
  test('two plain windows running to the same corner are pointed at merge_windows, as a note', () => {
    const { windows } = planCornerWindow(cornerScene(90), { corner: [0, 0], width: 1.2 })
    const plain = windows.map(({ corner: _corner, ...rest }) => rest as WindowNode)
    const issues = cornerWindowIssues(apply(cornerScene(90), plain))
    expect(issues.map((issue) => [issue.type, issue.severity])).toEqual([
      ['corner_unjoined', 'info'],
    ])
    expect(issues[0]!.message).toContain('merge_windows')
  })

  test('a joined pair in step is quiet; drifted apart, it is named', () => {
    const { windows } = planCornerWindow(cornerScene(90), { corner: [0, 0], width: 1.2 })
    expect(cornerWindowIssues(apply(cornerScene(90), windows))).toEqual([])
    const [a, b] = windows as [WindowNode, WindowNode]
    const drifted = apply(cornerScene(90), [a, { ...b, height: 1.2 }])
    expect(cornerWindowIssues(drifted).map((issue) => issue.type)).toEqual(['corner_out_of_step'])
  })
})

describe('one side wider or narrower', () => {
  test('its corner end stays at the corner, the free edge moves', () => {
    const { windows } = planCornerWindow(cornerScene(90), { corner: [0, 0], width: 1.2 })
    const nodes = apply(cornerScene(90), windows)
    const onA = windows.find((w) => w.parentId === 'wall_a')!
    expect(cornerSideWidth(nodes, onA.id, 2)).toEqual({
      width: 2,
      position: [3, onA.position[1], onA.position[2]],
    })
  })

  // Widened to its whole wall, a side reached both ends and was read as running to its start: the
  // pair fell apart under the slider.
  test('widened to its whole wall, it is still one side of the pair', () => {
    const { windows } = planCornerWindow(cornerScene(90), { corner: [0, 0], width: 1.2 })
    const nodes = apply(cornerScene(90), windows)
    const onA = windows.find((w) => w.parentId === 'wall_a')!
    const wide = { ...onA, ...cornerSideWidth(nodes, onA.id, 4) } as WindowNode
    expect(cornerPair({ ...nodes, [wide.id]: wide }, wide)?.partner.parentId).toBe('wall_b')
  })

  // Moving a wall away left both windows "paired", their corner cut open and their jambs gone.
  test('its walls moved apart, the pair no longer holds', () => {
    const { windows } = planCornerWindow(cornerScene(90), { corner: [0, 0], width: 1.2 })
    const nodes = apply(cornerScene(90), windows)
    const apart = {
      ...nodes,
      wall_b: WallNode.parse({ ...nodes.wall_b, start: [0, 0.5], end: [0, 4.5] }),
    }
    expect(cornerPair(apart, windows[0]!)).toBeNull()
  })

  test('dragged off its corner, a window is no longer one side of the pair', () => {
    const { windows } = planCornerWindow(cornerScene(90), { corner: [0, 0], width: 1.2 })
    const [a, b] = windows as [WindowNode, WindowNode]
    const moved = { ...a, position: [2, a.position[1], a.position[2]] as [number, number, number] }
    expect(cornerPair(apply(cornerScene(90), [moved, b]), moved)).toBeNull()
  })
})
