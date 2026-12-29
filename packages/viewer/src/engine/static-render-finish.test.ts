import { afterEach, expect, test } from 'bun:test'
import {
  BoxGeometry,
  type Camera,
  type Material,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
} from 'three'
import { bindSurfaceDepth, markSurfaceFinish } from '../lib/surface-depth'
import { type Arms, createArms, drawBoth } from './__tests__/retained-arms'
import { bake, HELD, REPLAYED, retainedWorld } from './__tests__/retained-world'

const FINISHES = 3

/** The world of the retained draws, with surfaces that win over the one they are laid on. */
function finishedWorld() {
  const world = retainedWorld()
  const finish = new MeshStandardMaterial({ color: 0x884422 })
  markSurfaceFinish(finish, 1)
  const geometry = new BoxGeometry()
  const meshes = Array.from({ length: FINISHES }, (_, i) => {
    const mesh = new Mesh<BoxGeometry, Material>(geometry, finish)
    mesh.position.set(i - 1, -1, 1)
    bindSurfaceDepth(mesh, finish)
    world.scene.add(bake(mesh))
    return mesh
  })
  const plan = new OrthographicCamera(-8, 8, 8, -8, 0.1, 100)
  plan.position.set(0, 1, 10)
  return {
    ...world,
    camera: world.camera as Camera,
    eye: world.camera as Camera,
    plan,
    finish,
    meshes,
  }
}

let arms: Arms<ReturnType<typeof finishedWorld>>
const settle = async () => {
  arms = await createArms(finishedWorld, { parameters: { reversedDepthBuffer: true } })
  drawBoth(arms)
  drawBoth(arms)
}
afterEach(() => arms.retained.controller.dispose())

const KEPT = { replayed: REPLAYED + FINISHES, reasons: HELD }

test('the draws of a finish are kept, under the bias another camera left on it', async () => {
  await settle()
  expect(drawBoth(arms)).toEqual(KEPT)
  expect(arms.retained.world.finish.polygonOffsetUnits).toBe(-48)
  // A plan drawn between two frames writes its own.
  expect(drawBoth(arms, ({ finish }) => (finish.polygonOffsetUnits = -8))).toEqual(KEPT)
  expect(arms.retained.world.finish.polygonOffsetUnits).toBe(-48)
})

test('another kind of camera draws a finish with its own bias, as Three does', async () => {
  await settle()
  for (const [view, units] of [
    ['plan', -8],
    ['eye', -48],
  ] as const) {
    drawBoth(arms, (world) => (world.camera = world[view]))
    expect(arms.retained.world.finish.polygonOffsetUnits).toBe(units)
    drawBoth(arms)
    drawBoth(arms)
    expect(drawBoth(arms)).toEqual(KEPT)
  }
})

test('a finish whose mesh runs a callback of its own always goes through Three', async () => {
  await settle()
  const calls: string[] = []
  const reasons = { callbacks: 1, ...HELD }
  const change = ({ meshes, finish }: ReturnType<typeof finishedWorld>) => {
    const [mesh] = meshes
    mesh!.onBeforeRender = () => calls.push('drawn')
    bindSurfaceDepth(mesh!, finish)
  }
  expect(drawBoth(arms, change)).toEqual({ replayed: KEPT.replayed - 1, reasons })
  expect(drawBoth(arms)).toEqual({ replayed: KEPT.replayed - 1, reasons })
  expect(calls).toHaveLength(4)
})
