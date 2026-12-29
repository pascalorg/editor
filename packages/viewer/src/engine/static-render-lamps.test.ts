import { afterEach, expect, test } from 'bun:test'
import {
  BoxGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  type Object3D,
  Vector4,
} from 'three'
import { vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import {
  EMITTER_ATTRIBUTE,
  type EmitterHandle,
  emitterNode,
  getEmitterVersion,
  manageEmitter,
  releaseEmitter,
  updateEmitter,
} from '../lib/daylight/emitter-table'
import { type Arms, createSettledArms, drawBoth } from './__tests__/retained-arms'
import {
  bake,
  REPLAYED,
  type RetainedWorld,
  retainedWorld,
  STILL,
} from './__tests__/retained-world'
import { getRenderImmutabilityEpoch } from './static-render-immutability'

function lampMaterial(instanced: boolean) {
  const material = new MeshStandardNodeMaterial({ emissive: 0xffcc88 })
  material.emissiveNode = emitterNode(vec3(0.1), instanced)
  return material
}

/** A building with a page of three lamps, as the compiler publishes it, and two single ones. */
function litWorld() {
  const world = retainedWorld()
  const geometry = new BoxGeometry()
  const switches = new InstancedBufferAttribute(new Float32Array(12).fill(1), 4)
  geometry.setAttribute(EMITTER_ATTRIBUTE, switches)
  const page = new InstancedMesh(geometry, lampMaterial(true), 3)
  for (let i = 0; i < 3; i++) page.setMatrixAt(i, new Matrix4().makeTranslation(i - 1, 2, -3))
  const own = lampMaterial(false)
  const singles = [-1, 1].map((x) => {
    const mesh = new Mesh(new BoxGeometry(), own)
    mesh.position.set(x, -1, -3)
    return bake(mesh)
  })
  world.scene.add(bake(page), ...singles)
  const placed = [0, 1, 2].map((slot) =>
    manageEmitter(new Mesh() as Object3D, 1, { attribute: switches, slot }),
  )
  return { ...world, page, singles, placed, single: manageEmitter(singles[0]!, 1) }
}
type LitWorld = ReturnType<typeof litWorld>

let arms: Arms<LitWorld>
const draw = (change?: (world: LitWorld) => unknown) => drawBoth(arms, change)
const ALL = { ...STILL, replayed: REPLAYED + 3 }
const refused = (reason: string) => ({ replayed: ALL.replayed - 1, reasons: { [reason]: 1 } })
afterEach(() => arms.retained.controller.dispose())

test('a lamp of a baked page refreshes the draw of that page alone', async () => {
  arms = await createSettledArms(litWorld)
  expect(draw()).toEqual(ALL)
  const epoch = getRenderImmutabilityEpoch()
  for (const lit of [true, false, true]) {
    // What the GPU reads is compared with plain Three in the same frame: the switch is not late.
    expect(draw(({ placed }) => updateEmitter(placed[1]!, lit, 1))).toEqual(refused('geometry'))
    // The page is an instanced mesh, and its last change counts as a move.
    expect(draw()).toEqual(refused('settle'))
    expect(draw()).toEqual(ALL)
  }
  expect(getRenderImmutabilityEpoch()).toBe(epoch)
})

test('a page of lamps gets its switches on a geometry already drawn', async () => {
  arms = await createSettledArms(litWorld)
  draw(({ page }) => {
    const { array } = page.geometry.getAttribute(EMITTER_ATTRIBUTE)
    const dimmed = Float32Array.from(array as Float32Array, (value) => value / 2)
    page.geometry.setAttribute(EMITTER_ATTRIBUTE, new InstancedBufferAttribute(dimmed, 4))
  })
  // Three takes the new list of attributes in the refresh, so the record sees it one frame later.
  for (let i = 0; i < 2; i++) expect(draw()).toEqual(refused('settle'))
  expect(draw()).toEqual(ALL)
})

test('a lamp that draws itself is submitted again, and refreshed when it is switched', async () => {
  arms = await createSettledArms(litWorld)
  expect(draw()).toEqual(ALL)
  const epoch = getRenderImmutabilityEpoch()
  const dim = new Vector4(0.5, 0.4, 0.3, 1)
  for (const radiance of [true, false, dim]) {
    const change = ({ single }: LitWorld) => updateEmitter(single, radiance, 1)
    expect(draw(change)).toEqual(refused('object inputs'))
    expect(draw()).toEqual(ALL)
  }
  // Released, the mesh shows its ordinary glow again.
  expect(draw(({ single }) => releaseEmitter(single))).toEqual(refused('object inputs'))
  expect(draw()).toEqual(ALL)
  expect(getRenderImmutabilityEpoch()).toBe(epoch)
})

test('the lamps that come and go elsewhere refresh nothing, moving or not', async () => {
  arms = await createSettledArms(litWorld)
  draw()
  const [epoch, version] = [getRenderImmutabilityEpoch(), getEmitterVersion()]
  const others: EmitterHandle[] = []
  for (let frame = 0; frame < 40; frame++) {
    const drawn = draw(({ camera }) => {
      camera.position.x = Math.sin(frame / 40) * 2
      const handle = manageEmitter(new Mesh() as Object3D, 1)
      updateEmitter(handle, frame % 2 === 0, 1)
      others.push(handle)
      if (frame % 3 === 0) releaseEmitter(others.shift()!)
    })
    expect(drawn).toEqual(ALL)
  }
  expect(getRenderImmutabilityEpoch()).toBe(epoch)
  // The bundles still hear of each of them.
  expect(getEmitterVersion()).toBeGreaterThanOrEqual(version + 80)
})

test('a value that starts to follow the camera is no longer submitted again', async () => {
  arms = (await createSettledArms(retainedWorld)) as unknown as Arms<LitWorld>
  const readsView = (world: RetainedWorld) =>
    Object.assign(world.branch, { readsObject: true, readsView: true })
  draw(readsView)
  for (const x of [0.5, 1, 1.5]) {
    const { replayed, reasons } = draw(({ camera }) => camera.position.setX(x))
    expect(replayed).toBe(REPLAYED - 1)
    expect(reasons).toEqual({ 'unknown object update': 1 })
  }
})
