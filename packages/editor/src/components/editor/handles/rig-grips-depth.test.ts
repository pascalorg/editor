import { expect, test } from 'bun:test'
import { Group, PerspectiveCamera } from 'three'
import type { GripPart } from '../../../lib/grip-spacing'
import { drawnBy } from '../../../test-utils/drawn-by'
import { revealRigGrips, spaceRigGrips } from './rig-grips'

const size = { width: 1000, height: 1000 }
/** At the origin, looking along -z. */
const eye = (reversed: boolean) => drawnBy(new PerspectiveCamera(90, 1, 0.1, 1000), reversed)

function rigOf(...grips: [part: Partial<GripPart>, at: [number, number, number]][]) {
  const rig = new Group()
  const bodies = grips.map(([part, at]) => {
    const [grip, body] = [new Group(), new Group()]
    grip.userData.grip = { role: 'corner', rank: 0, shape: 'polygon', ...part }
    grip.position.set(...at)
    body.userData.gripReach = 0.05
    // The body stands in a root of its own.
    rig.add(grip.add(new Group().add(body)))
    return body
  })
  rig.updateMatrixWorld(true)
  return { rig, bodies }
}

for (const depth of ['reversed', 'plain'])
  test(`a grip behind the camera takes no room from one that is drawn, with ${depth} depth`, () => {
    const camera = eye(depth === 'reversed')
    // Turned about the middle of the screen, the first falls on the second.
    const { rig, bodies } = rigOf([{}, [-1, -1, 5]], [{}, [1, 1, -5]])
    revealRigGrips(rig, camera, size, null, false)
    expect(bodies.map(({ visible }) => visible)).toEqual([false, true])

    const arrow = { role: 'arrow', rank: 1, axis: 'x' } as const
    const shifted = rigOf([{}, [-1, -1, 5]], [arrow, [1, 1, -5]])
    spaceRigGrips(shifted.rig, camera, size)
    expect(shifted.bodies.map(({ position }) => position.x)).toEqual([0, 0])
  })
