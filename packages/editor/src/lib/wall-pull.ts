/**
 * "Pull to continue": dragged, an arrow past a selected wall's end draws the next wall from
 * there, with the wall's own type, and the run carries on click by click until Esc, a
 * double-click, closing the loop or meeting a wall. Then the editor is back in Select, with the
 * drawing shape and the tool settings it had. The drawing family draws the run (`drawing-pull`);
 * this only says what a wall's run is drawn with.
 */

import {
  type AnyNodeId,
  findLevelAncestorId,
  getWallThickness,
  isNativeWall,
  type LevelNode,
  queryWalls,
  sameWallPoint,
  useScene,
  WALL_CONSTRUCTION_FIELDS,
  type WallNode,
  wallFollowsStorey,
  wallPullSeed,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import useEditor from '../store/use-editor'
import { pulledLeg, releaseDrawingPull, useDrawingPull } from './drawing-pull'
import { holdPress, isSceneTaken } from './held-press'
import type { PressEvent } from './press'
import { selectWallDrawVariant } from './wall-draw-variant'

/**
 * The wall tool defaults that draw walls of `wall`'s type (core
 * `WALL_CONSTRUCTION_FIELDS`; position, support and paint regions stay with
 * each wall): its assembly and the thickness it sums to (a plain wall's own
 * thickness, so the Build panel's types don't take over), its finishes and
 * trims, and its height when it has its own rather than following the storey
 * (`storeyHeight`).
 */
export function wallPullTypePatch(wall: WallNode, storeyHeight: number | null): Partial<WallNode> {
  const patch: Record<string, unknown> = {}
  for (const field of WALL_CONSTRUCTION_FIELDS) {
    if (wall[field] !== undefined) patch[field] = structuredClone(wall[field])
  }
  patch.thickness = getWallThickness(wall)
  if (!wallFollowsStorey(wall, storeyHeight)) patch.height = wall.height
  return patch as Partial<WallNode>
}

/** Start a run out of an end of wall `wallId`, with the press on its arrow. False when there is no such wall. */
export function startWallPull(
  wallId: string,
  endpoint: 'start' | 'end',
  press: PressEvent,
): boolean {
  const { nodes } = useScene.getState()
  const wall = nodes[wallId as AnyNodeId]
  if (!isNativeWall(wall)) return false
  const levelId = findLevelAncestorId(wall.id, nodes)
  if (!levelId || levelId !== wall.parentId) return false
  const level = nodes[levelId as AnyNodeId] as LevelNode
  const seed = wallPullSeed(wall, endpoint)
  if (!seed || isSceneTaken(press)) return false

  useDrawingPull.getState().pull?.end()
  const editor = useEditor.getState()
  const shape = editor.getContinuation('wall')
  const toolDefaults = (editor.toolDefaults.wall as Record<string, unknown> | undefined) ?? null
  // Drawing goes on without a selection.
  useViewer.getState().setSelection({ selectedIds: [], levelId: level.id })
  selectWallDrawVariant('walls')
  editor.setToolDefaults('wall', wallPullTypePatch(wall, level.height ?? null))
  const from = ({ start, reference }: NonNullable<ReturnType<typeof wallPullSeed>>) => ({
    start: [start[0], start[1]] as [number, number],
    reference: [reference[0], reference[1]] as [number, number],
  })
  let stopWatching = () => {}
  let open = true
  const end = () => {
    if (!open) return
    open = false
    held.end()
    pulledLeg.place = null
    stopWatching()
    useDrawingPull.setState({ pull: null })
    const now = useEditor.getState()
    if (now.mode === 'build' && now.tool === 'wall') now.armToolMode({ mode: 'select' })
    const after = useEditor.getState()
    if (after.getContinuation('wall') !== shape) after.setContinuation('wall', shape)
    after.setToolDefaults('wall', toolDefaults)
  }
  /** What the next leg goes on from; null once the run has gone along a wall to another point. */
  let source: WallNode | null = wall
  let side = endpoint
  const goOnFrom = (next: WallNode | undefined) => {
    const { pull } = useDrawingPull.getState()
    const seeded = next && wallPullSeed(next, side)
    if (!pull) return
    if (!next || !seeded) return end()
    source = next
    useDrawingPull.setState({
      pull: { ...pull, sourceId: next.id as AnyNodeId, ...from(seeded) },
    })
  }
  const startFrom = (start: [number, number], reference: [number, number]) => {
    const { pull } = useDrawingPull.getState()
    if (!pull) return
    source = null
    useDrawingPull.setState({ pull: { ...pull, start, reference } })
  }
  const goOn = (legId: AnyNodeId) => {
    const leg = useScene.getState().nodes[legId]
    side = 'end'
    goOnFrom(isNativeWall(leg) ? leg : undefined)
  }
  useDrawingPull.setState({
    pull: {
      kind: wall.type,
      sourceId: wall.id as AnyNodeId,
      ...from(seed),
      dragging: true,
      startFrom,
      goOn,
      end,
    },
  })
  editor.armToolMode({ mode: 'build', tool: 'wall' })
  // The tool draws where the views say the pointer is; what it does ends here.
  const held = holdPress({
    press,
    overViews: true,
    onRelease: releaseDrawingPull,
    onCancel: end,
  })
  // Leaving the wall tool (another tool, Select) ends the run.
  const stopTool = useEditor.subscribe((state) => {
    if (!(state.mode === 'build' && state.tool === 'wall')) end()
  })
  // Every leg goes on from the wall before it as that stands: someone else can stretch, rebuild or
  // divide it, or take it away.
  const stopSource = useScene.subscribe(({ nodes }, { nodes: before }) => {
    const was = source
    if (!was) return
    const now = nodes[was.id]
    if (now === was) return
    const corner = was[side]
    let next = isNativeWall(now) ? now : undefined
    if (next && !sameWallPoint(next[side], corner))
      next =
        queryWalls(nodes, level.id).find(
          (piece) => !before[piece.id] && sameWallPoint(piece[side], corner),
        ) ?? next
    if (next) {
      const { height } = nodes[level.id] as typeof level
      const drawn = wallPullTypePatch(next, height ?? null)
      if (JSON.stringify(drawn) !== JSON.stringify(wallPullTypePatch(was, height ?? null)))
        useEditor.getState().setToolDefaults('wall', drawn)
    }
    goOnFrom(next)
  })
  stopWatching = () => {
    stopTool()
    stopSource()
  }
  return true
}
