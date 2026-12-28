import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ColumnNode,
  DoorNode,
  initializeWallLayout,
  LevelNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { useEditor, useInteractionScope, usePlacementPreview } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { startGroupPickUp } from '../../../editor/src/components/editor/group-actions'
import { type DrawnView, openView, storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'

// Plans nobody chose, edited at random in both views. Every release goes through the checker; the
// rest of what must hold is here: a refusal writes nothing, no room goes unsaid, and a window round a
// corner stays round it. A failure names its seed: SEED=17 PLANS=1 replays it.

const FIRST = Number(process.env.SEED ?? 1)
const PLANS = Number(process.env.PLANS ?? 25)
const EDITS = 6
/** Ones that failed: a turn that folds a window's corner straight. */
const FOUND = process.env.SEED ? [] : [159, 374]
const SEEDS = [...Array.from({ length: PLANS }, (_, i) => FIRST + i), ...FOUND]

type At = [number, number]
type Nodes = Record<string, AnyNode>
const nodes = () => useScene.getState().nodes as Nodes
const walls = () =>
  Object.values(nodes()).filter(
    (node): node is WallNode => node.type === 'wall' && node.parentId === level.id,
  )
const inHand = () => useInteractionScope.getState().scope.kind !== 'idle'
const reason = () => usePlacementPreview.getState().reason

/** Mulberry32: the same plan and the same edits for the same seed. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

let view: DrawnView | null = null
let stop = () => {}
afterEach(async () => {
  await view?.close()
  view = null
  stop()
  stop = () => {}
  useLiveNodeOverrides.getState().clearAll()
})
installEditorScene()

/** A house of one or two storeys: slanted or square, its front in two, what it may hold. */
function plan(next: () => number) {
  const chance = (share: number) => next() < share
  const between = (from: number, to: number) => Math.round((from + next() * (to - from)) * 10) / 10
  const wall = (id: string, start: At, end: At, extra: object = {}) =>
    WallNode.parse({ id: `wall_${id}`, name: id, parentId: level.id, start, end, ...extra })
  const thick = () => ({ thickness: [0.1, 0.15, 0.3][Math.floor(next() * 3)] })
  const split = between(3, 5)
  const slant = chance(0.5) ? between(-1, 1) : 0
  const own = [
    wall('left', [0, 6], [split, 6], thick()),
    wall('right', [split, 6], [8, 6 + slant], thick()),
    wall('east', [8, 6 + slant], [8, 0], thick()),
    wall('back', [8, 0], [0, 0], thick()),
    wall('west', [0, 0], [0, 6], chance(0.2) ? { curveOffset: 0.4 } : thick()),
  ]
  if (chance(0.5)) own.push(wall('inner', [split, 0], [split, 6], thick()))
  // One that stands alone where walls come by, some of them exactly on its line.
  if (chance(0.5)) {
    const z = between(6.5, 7.5)
    own.push(wall('alone', [between(1, 2), z], [between(2.5, 4), z], thick()))
  }
  const extra: AnyNode[] = [
    ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [6, 0, 3] }),
  ]
  if (chance(0.6)) {
    const at = (host: string, along: number, end: 'start' | 'end', partner: string) =>
      WindowNode.parse({
        id: `window_${host}`,
        name: `Window ${host}`,
        parentId: `wall_${host}`,
        wallId: `wall_${host}`,
        position: [along, 1.5, 0],
        width: 1.2,
        corner: { end, partnerId: `window_${partner}`, post: 'none' },
      })
    const right = Math.hypot(8 - split, slant)
    extra.push(at('right', right - 0.6, 'end', 'east'), at('east', 0.6, 'start', 'right'))
  }
  if (chance(0.5))
    extra.push(
      DoorNode.parse({
        id: 'door_a',
        name: 'Door',
        parentId: 'wall_left',
        wallId: 'wall_left',
        position: [between(0.6, split - 0.6), 1.05, 0],
      }),
    )
  return { own, extra, above: chance(0.4) }
}

async function build(mode: '2d' | '3d', next: () => number) {
  const { own, extra, above } = plan(next)
  storey([], mode)
  stop = detectRooms()
  initializeWallLayout(own)
  const create = [...own, ...extra].map((node) => ({
    node,
    parentId: (node.parentId ?? level.id) as AnyNodeId,
  }))
  if (above) {
    const upper = LevelNode.parse({
      id: 'level_upper',
      parentId: level.parentId,
      level: 1,
      height: 3,
    })
    create.unshift({ node: upper, parentId: level.parentId as AnyNodeId })
    // Sometimes the room upstairs has its east wall from downstairs.
    const tall = next() < 0.5
    if (tall)
      Object.assign(own.find(({ id }) => id === 'wall_east')!, {
        top: { target: upper.id, feature: 'top', offset: 0, value: 5.5 },
      })
    const over = own
      .filter(({ id }) => id !== 'wall_alone' && !(tall && id === 'wall_east'))
      .map((one) => ({
        ...WallNode.parse({
          ...one,
          id: `${one.id}_up`,
          parentId: upper.id,
          links: [],
          children: [],
        }),
      }))
    initializeWallLayout(over)
    create.push(...over.map((node) => ({ node, parentId: upper.id as AnyNodeId })))
  }
  useScene.getState().applyNodeChanges({ create })
  let room = 0
  const update = Object.values(nodes())
    .filter(({ type }) => type === 'zone')
    .map(({ id }) => ({ id, data: { name: `Room ${++room}` } as Partial<AnyNode> }))
  useScene.getState().applyNodeChanges({ update })
  // Floors and ceilings somebody finished, each its own way.
  if (next() < 0.6)
    useScene.getState().applyNodeChanges({
      update: Object.values(nodes())
        .filter(
          (node) => node.type === 'ceiling' || (node.type === 'slab' && node.boundary === 'auto'),
        )
        .map(({ id, type }, i) => ({
          id,
          data: {
            slots: { surface: `library:own-${i}` },
            ...(type === 'ceiling' && { height: 2.1 + i / 100 }),
          } as Partial<AnyNode>,
        })),
    })
  useScene.temporal.getState().clear()
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.setState({ gridSnapStep: 0.1 })
  view = await openView(mode)
}

const middle = ({ start, end }: WallNode): At => [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2]

const zones = () => Object.values(nodes()).filter(({ type }) => type === 'zone').length

/** What must hold after every edit, whatever it was. */
function holds(corners: boolean) {
  if (!corners) return
  const [a, b] = ['window_right', 'window_east'].map((id) => nodes()[id] as WindowNode)
  if (a?.corner?.partnerId !== b?.id || b?.corner?.partnerId !== a?.id)
    throw Error('The corner window was taken apart')
}

for (const mode of ['2d', '3d'] as const)
  describe(`${mode} plans and edits at random`, () => {
    for (const seed of SEEDS)
      test(`seed ${seed}`, async () => {
        const next = random(seed)
        await build(mode, next)
        const drawn = new Set(walls().map(({ id }) => id as string))
        const corners = !!nodes().window_right
        const done: string[] = []
        // Moves are often taken back, or past where they began.
        let last: { ids: string[]; by: At } | null = null
        const pick = <T,>(all: readonly T[]) => all[Math.floor(next() * all.length)]!
        const step = () => (Math.floor(next() * 31) - 15) / 10
        try {
          for (let edit = 0; edit < EDITS; edit++) {
            const jogs = walls().filter(({ id }) => !drawn.has(id))
            const kind = next()
            if (kind < 0.12 && jogs.length) {
              const jog = pick(jogs)
              const data = pick([{ name: 'Mine' }, { thickness: 0.2 }, { metadata: { note: 1 } }])
              done.push(`change ${jog.name} ${JSON.stringify(data)}`)
              await act(async () =>
                useScene.getState().updateNode(jog.id, data as Partial<AnyNode>),
              )
              continue
            }
            let ids: string[]
            let by: At
            if (last && next() < 0.45 && last.ids.every((id) => nodes()[id])) {
              const share: number = pick([1, 1, 2, 0.5])
              ids = last.ids
              by = last.by.map((v) => Math.round(-v * share * 10) / 10) as At
              last = null
            } else {
              ids = [pick(walls()).id]
              if (next() < 0.35) ids.push(pick(walls()).id)
              if (next() < 0.2) ids.push('column_a')
              ids = [...new Set(ids)]
              by = next() < 0.6 ? pick([[0, step()] as At, [step(), 0] as At]) : [step(), step()]
              last = { ids, by }
            }
            const from = middle(nodes()[ids[0]!] as WallNode)
            const to: At = [from[0] + by[0], from[1] + by[1]]
            const turn = next() < 0.12
            const before = nodes()
            await act(async () =>
              useViewer
                .getState()
                .setSelection({ levelId: level.id, selectedIds: ids as AnyNodeId[] }),
            )
            if (ids.length === 1 && mode === '2d' && next() < 0.25) {
              const key = pick(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])
              done.push(`${key} ${ids}`)
              for (let i = 0; i < 3; i++) await view!.key(key)
              holds(corners)
              continue
            }
            done.push(`${ids} by ${by}${turn ? ' turned' : ''}`)
            await act(async () => {
              if (ids.length > 1) startGroupPickUp({ grabbed: true })
              else useEditor.getState().setMovingNode(nodes()[ids[0]!]!)
            })
            await view!.move(from)
            if (turn) await view!.key('r')
            await view!.move(to)
            const refused = reason()
            const rooms = zones()
            await view!.event('pointerdown', to)
            await view!.event('pointerup', to)
            await view!.event('click', to)
            if (inHand()) {
              if (nodes() !== before) throw Error('Written, and still in hand')
              if (!refused && !reason()) throw Error('Refused without a word')
              await view!.key('Escape')
              expect(nodes()).toBe(before)
            }
            if (zones() < rooms && !refused) throw Error('A room went and nothing said so')
            holds(corners)
          }
        } catch (error) {
          throw Error(`seed ${seed}, ${mode}\n${done.join('\n')}`, { cause: error })
        }
      })
  })
