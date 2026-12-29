import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  LevelNode,
  useInteractive,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { subscribeNodeGeometryRebuilds } from '@pascal-app/viewer'
import { Clock, Vector3 } from 'three'
import { getLegacyGeometryRevision } from '../../../viewer/dist/systems/geometry/geometry-rebuild-notifications'
import { mountWalls } from './compiled-scene'
import { installMountedScene } from './harness'

installMountedScene()
globalThis.cancelAnimationFrame ??= () => {}
let view: Awaited<ReturnType<typeof mountWalls>> | undefined
let stop = () => {}
afterEach(async () => {
  mock.restore()
  stop()
  await view?.dispose()
  view = undefined
  useInteractive.setState({ doors: {}, doorAnimations: {}, windows: {}, windowAnimations: {} })
})

const level = LevelNode.parse({ id: 'level_swing', children: ['wall_swing'] })
const hosted = { parentId: 'wall_swing', wallId: 'wall_swing' }
const doors = {
  hinged: DoorNode.parse({ id: 'door_swing', ...hosted, position: [2, 1.05, 0] }),
  round: DoorNode.parse({
    id: 'door_swing',
    ...hosted,
    openingShape: 'circle',
    handleSide: 'center',
    position: [2, 1.05, 0],
    width: 2,
    height: 2,
  }),
}
const window = WindowNode.parse({ id: 'window_still', ...hosted, position: [4.5, 1.5, 0] })

async function open(door: DoorNode) {
  const wall = WallNode.parse({
    id: 'wall_swing',
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    height: 3,
    children: [door.id, window.id],
  })
  useScene.setState({
    nodes: Object.fromEntries(
      [level, wall, door, window].map((node) => [node.id, node]),
    ) as unknown as Record<AnyNodeId, AnyNode>,
    rootNodeIds: [level.id],
  })
  view = await mountWalls([wall.id])
  await view.settle()
  const { engine, renderer } = view
  const { compiler } = engine
  const notices: unknown[][] = []
  stop = subscribeNodeGeometryRebuilds((...notice) => notices.push(notice))
  const shapes = (id: string) =>
    [...compiler.identity.nodes.get(id)!].map((key) => compiler.identity.slots.get(key)!.primitive)
  /** How far the door stands out of its wall. */
  const reach = () => {
    let far = 0
    const corner = new Vector3()
    compiler.forEachGeometry(door.id, ({ attributes, index }, matrix) => {
      for (let i = 0; i < (index?.count ?? attributes.position!.count); i++)
        far = Math.max(
          far,
          Math.abs(
            corner
              .fromBufferAttribute(attributes.position!, index ? index.getX(i) : i)
              .applyMatrix4(matrix).z,
          ),
        )
    })
    return far
  }
  return { ...view, compiler, notices, shapes, reach, step: renderer.advanceFrames }
}

for (const [name, door] of Object.entries(doors))
  for (const persist of [true, false])
    test(`a ${name} door swings without a build, and ${persist ? 'stores' : 'keeps'} where it ends`, async () => {
      const t = await open(door)
      const wall = t.shapes('wall_swing')
      const still = t.shapes(window.id)
      const legacy = getLegacyGeometryRevision()
      /** The nodes whose shape was asked of a worker: the rest it is asked are ray trees. */
      const built: string[] = []
      const post = Worker.prototype.postMessage
      spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, ...args) {
        const { input } = args[0] as { input?: { nodeId?: string } }
        if (input?.nodeId) built.push(input.nodeId)
        return Reflect.apply(post, this, args)
      })
      const apply = spyOn(t.compiler, 'apply')
      const shut = t.reach()

      useInteractive.getState().startDoorAnimation(door.id, {
        field: 'swingAngle',
        from: 0,
        to: Math.PI / 2,
        startedAt: null,
        durationMs: 400,
        persist,
      })
      let now = 0
      const clock = spyOn(Clock.prototype, 'getElapsedTime').mockImplementation(() => now)
      const reached: number[] = []
      for (let frame = 0; useInteractive.getState().doorAnimations[door.id]; frame++) {
        expect(frame).toBeLessThan(200)
        // Until it lands, nothing is built or published, and no one is told of a change.
        expect([built.length, apply.mock.calls.length, t.notices.length]).toEqual([0, 0, 0])
        now += 1 / 60
        await t.step(1, 1 / 60)
        reached.push(t.reach())
      }
      clock.mockRestore()
      expect(reached.length).toBeGreaterThan(20)
      // It eases: a slow start, a fast middle, and it only ever goes on.
      expect(reached.every((value, i) => value >= (reached[i - 1] ?? shut) - 1e-6)).toBe(true)
      const steps = reached.map((value, i) => value - (reached[i - 1] ?? shut))
      expect(Math.max(...steps)).toBeGreaterThan(steps.find((value) => value > 1e-6)! * 3)
      const end = t.reach()

      await t.settle()
      expect(t.notices).toEqual([[door.id, false, true]])
      expect(getLegacyGeometryRevision()).toBe(legacy)
      // The new publication is the door's alone, and stands where the swing ended.
      expect(built).toEqual([door.id])
      expect(t.reach()).toBeCloseTo(end, 4)
      expect(t.shapes('wall_swing')).toEqual(wall)
      expect(t.shapes(window.id)).toEqual(still)
      for (const [i, part] of t.shapes('wall_swing').entries()) expect(part).toBe(wall[i]!)
      expect((useScene.getState().nodes[door.id] as DoorNode).swingAngle).toBeCloseTo(
        persist ? Math.PI / 2 : 0,
      )
    })
