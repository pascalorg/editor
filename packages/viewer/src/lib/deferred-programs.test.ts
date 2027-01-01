import { expect, test } from 'bun:test'
import { Mesh, type MeshBasicMaterial } from 'three'
import { deferredFixture, surfaces } from './__tests__/deferred-frame-fixture'
import {
  deferNewPrograms,
  drawsForPrograms,
  drawsWhole,
  hurryNearPrograms,
  isLeftOut,
  skippedDraws,
} from './deferred-programs'
import { subscribeViewerFrameRequests } from './frame-demand'

test('a held view draws new surfaces when their pipeline is there, and asks for the frame', async () => {
  const { frame, compile, compiling, builds } = deferredFixture()
  const release = deferNewPrograms()
  const requested: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => requested.push(reason))
  const meshes = surfaces('road', 'gate')
  const before = skippedDraws()

  // The time of the frame goes to one build, and none to its pipeline.
  expect(frame(...meshes)).toEqual([])
  expect([builds.length, compiling.length, skippedDraws() - before]).toEqual([1, 1, 2])
  expect(requested).toContain('deferred-program')
  requested.length = 0
  await compile()
  expect(requested).toEqual(['deferred-program'])

  expect(frame(...meshes)).toEqual(['road'])
  await compile()
  expect(frame(...meshes)).toEqual(['road', 'gate'])
  const settled = skippedDraws()
  expect(frame(...meshes)).toEqual(['road', 'gate'])
  expect([builds.length, skippedDraws()]).toEqual([2, settled])
  stop()
  release()
})

test('a surface with the program of another waits for no build', async () => {
  const { frame, compile, builds } = deferredFixture()
  const release = deferNewPrograms()
  const [first] = surfaces('road')
  const second = new Mesh(first!.geometry, first!.material)
  second.name = 'lane'
  frame(first!, second)
  await compile()
  expect(frame(first!, second)).toEqual(['road', 'lane'])
  expect(builds).toHaveLength(1)
  release()
})

test('any other view, a shadow map and the quad of an effect draw everything at once', () => {
  const { frame, context } = deferredFixture()
  const [road, wall, quad] = surfaces('road', 'wall', 'quad')
  expect(frame(road!)).toEqual(['road'])
  const release = deferNewPrograms()
  Object.assign(quad!, { isQuadMesh: true })
  expect(frame(quad!)).toEqual(['quad'])
  Object.assign(context, { id: 2, mrt: null })
  expect(frame(wall!)).toEqual(['wall'])
  release()
  release()
  // Two holders: the second still holds after the first let go, however often it did.
  const releases = [deferNewPrograms(), deferNewPrograms()]
  releases[0]!()
  releases[0]!()
  Object.assign(context, { id: 3, mrt: {} })
  const [late] = surfaces('late')
  expect(frame(late!)).toEqual([])
  releases[1]!()
})

test('a surface that goes away unbuilt is never built, least of all outside its pass', () => {
  for (const goes of [
    (mesh: Mesh) => mesh.geometry.dispose(),
    (mesh: Mesh) => (mesh.material as MeshBasicMaterial).dispose(),
  ]) {
    const { frame, builds, context } = deferredFixture()
    const release = deferNewPrograms()
    const [road, page] = surfaces('road', 'page')
    frame(road!, page!)
    goes(page!)
    // Its program would have the outputs of no pass, under the key of the draw in the view.
    expect(builds).toEqual([context.mrt])
    release()
  }
})

test('near a hurried view two surfaces are built per frame, and none waits for its pipeline', async () => {
  const { frame, compile, compiling, builds } = deferredFixture()
  const release = deferNewPrograms()
  const calm = hurryNearPrograms()
  const placed = (z: number, ...names: string[]) =>
    surfaces(...names).map((mesh) => {
      mesh.geometry.computeBoundingSphere()
      mesh.position.z = z
      mesh.updateMatrixWorld()
      return mesh
    })
  const near = placed(-6, 'path', 'lamp', 'step')
  // The budget is for the frame: three near builds would be a longer one than the driver's.
  expect(frame(...near)).toEqual([])
  expect([builds.length, compiling.length]).toEqual([2, 2])
  await compile()
  expect(frame(...near)).toEqual(['path', 'lamp'])
  await compile()
  expect(frame(...near)).toEqual(['path', 'lamp', 'step'])

  const far = placed(-80, 'hill', 'tree')
  frame(...far)
  expect(builds).toHaveLength(4)
  frame(...far)
  expect(builds).toHaveLength(5)
  calm()
  calm()
  frame(...placed(-6, 'gate', 'door'))
  expect(builds).toHaveLength(6)
  release()
})

test('a recording made while a surface is held back is made again', async () => {
  const { renderer, frame, compile } = deferredFixture()
  const release = deferNewPrograms()
  const meshes = surfaces('road', 'gate')
  const bundle = {}
  const record = () => {
    renderer._currentRenderBundle = bundle
    // Three gives the recording the version of its group first, and a missing draw takes it back.
    const recording = renderer.backend.get(bundle)
    recording.renderObjects = []
    recording.version = 1
    const drawn = frame(...meshes)
    renderer._currentRenderBundle = null
    return [drawn, recording.version, meshes.map(isLeftOut)]
  }
  expect(record()).toEqual([[], -1, [true, true]])
  await compile()
  expect(record()).toEqual([['road'], -1, [false, true]])
  await compile()
  expect(record()).toEqual([['road', 'gate'], 1, [false, false]])
  release()
})

test('a surface whose program the device refuses is not waited for', async () => {
  const { renderer, frame, compile } = deferredFixture()
  const release = deferNewPrograms()
  const [road] = surfaces('road')
  renderer.refused = true
  frame(road!)
  await compile()
  const before = skippedDraws()
  expect(frame(road!)).toEqual([])
  expect([skippedDraws() - before, isLeftOut(road!)]).toEqual([0, false])
  release()
})

test('a loading scene builds more per frame, but not in a view that moves on by itself', () => {
  const { frame, builds } = deferredFixture()
  const loading = deferNewPrograms(50)
  frame(...surfaces('a', 'b', 'c', 'd'))
  expect(builds).toHaveLength(3)
  const walking = deferNewPrograms()
  frame(...surfaces('e', 'f', 'g', 'h'))
  expect(builds).toHaveLength(4)
  walking()
  loading()
})

test('a pane is not kept waiting until every opaque surface has its program', async () => {
  const { frame, compile, builds } = deferredFixture()
  const release = deferNewPrograms()
  const walls = surfaces('a', 'b', 'c', 'd', 'e', 'f')
  const [pane] = surfaces('pane')
  ;(pane!.material as MeshBasicMaterial).transparent = true
  // As three draws them: the opaque ones first, and each picture has time for one build.
  const picture = async () => {
    const drawn = frame(...walls, pane!)
    await compile()
    return drawn
  }
  expect(await picture()).toEqual([])
  expect(await picture()).toEqual(['a'])
  expect(await picture()).toEqual(['a', 'pane'])
  // Its turn cost the walls one picture, and no picture went without a build.
  for (let more = 0; more < 4; more++) await picture()
  expect(builds).toHaveLength(7)
  expect(await picture()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'pane'])
  release()
})

test('a frame that nobody sees works on what is missing, and encodes nothing again', async () => {
  const { renderer, frame, compile, builds } = deferredFixture()
  const release = deferNewPrograms()
  const [road, gate] = surfaces('road', 'gate')
  frame(road!)
  await compile()
  expect(frame(road!)).toEqual(['road'])

  const bundle = {}
  renderer._currentRenderBundle = bundle
  Object.assign(renderer.backend.get(bundle), { renderObjects: [], version: 1 })
  let drawn: string[] = []
  const lean = () => drawsForPrograms(renderer, () => (drawn = frame(road!, gate!)))
  expect(lean()).toBe(false)
  expect([drawn, builds.length]).toEqual([[], 2])
  // No recording and no kept image may pass for whole without what was left out.
  expect([renderer.backend.get(bundle).version, isLeftOut(road!)]).toEqual([-1, true])
  renderer._currentRenderBundle = null
  await compile()
  let whole = true
  expect(drawsForPrograms(renderer, () => (whole = drawsWhole(() => frame(road!, gate!))))).toBe(
    true,
  )
  expect(whole).toBe(false)
  expect(drawsWhole(() => (drawn = frame(road!, gate!)))).toBe(true)
  expect(drawn).toEqual(['road', 'gate'])
  release()
})

test('a frame that nobody sees has more time for builds', () => {
  const { renderer, frame, builds } = deferredFixture()
  const release = deferNewPrograms(50)
  drawsForPrograms(renderer, () => frame(...surfaces('a', 'b', 'c', 'd', 'e', 'f', 'g')))
  expect(builds).toHaveLength(5)
  frame(...surfaces('h', 'i', 'j', 'k'))
  expect(builds).toHaveLength(8)
  release()
})

test('a visible frame drawn inside another renderer’s unseen one is whole', async () => {
  const [hidden, visible] = [deferredFixture(), deferredFixture()]
  const release = deferNewPrograms(50)
  const names = ['road', 'gate', 'wall']
  const [own, others] = [surfaces(...names), surfaces(...names)]
  for (const { frame, compile } of [hidden, visible]) {
    frame(...(frame === hidden.frame ? own : others))
    await compile()
  }

  let whole = false
  let drawn: string[] = []
  const nested = () => {
    whole = drawsWhole(() => (drawn = visible.frame(...others)))
  }
  let left: string[] = names
  const built = drawsForPrograms(hidden.renderer, () => {
    nested()
    // The frame around it still encodes nothing again.
    left = hidden.frame(...own)
  })
  expect([drawn, whole]).toEqual([names, true])
  expect([left, built]).toEqual([[], true])

  // Nor does it get the time for builds of a frame that nobody waits for.
  const before = visible.builds.length
  drawsForPrograms(hidden.renderer, () => visible.frame(...surfaces('a', 'b', 'c', 'd', 'e')))
  expect(visible.builds.length - before).toBe(3)

  // Nesting ends with the frame, also when it throws.
  expect(() =>
    drawsForPrograms(hidden.renderer, () => {
      drawsForPrograms(hidden.renderer, () => {})
      expect(hidden.frame(...own)).toEqual([])
      throw new Error('lost')
    }),
  ).toThrow('lost')
  expect(hidden.frame(...own)).toEqual(names)
  release()
})
