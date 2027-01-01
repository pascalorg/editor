import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import {
  BoxGeometry,
  BufferAttribute,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  InstancedMesh,
  type Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
} from 'three'
import { attribute, color, fog, positionLocal, rangeFogFactor, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import {
  type Arm,
  type Arms,
  createSettledArms,
  drawBoth,
} from '../../engine/__tests__/retained-arms'
import { type RetainedWorld, retainedWorld } from '../../engine/__tests__/retained-world'
import { installDaylightMaterialHooks } from './material-hooks'
import { type RainScenePass, startRainPipelinePrewarm } from './rain-pipeline-prewarm'
import type { RainPrewarm, RainPrewarmStats } from './rain-prewarm-types'
import { RainSurfaces, rekeyMaterials } from './rain-surfaces'
import { setDaylightRenderer } from './runtime'
import {
  aimRainProgram,
  getRainProgram,
  isRainProgram,
  rainFinish,
  setMaterialRain,
  setRainProgram,
  withRainProgram,
} from './weather-rain'

type Any = Record<string, any>
type RainArm = Arm<RetainedWorld>

let arms: Arms<RetainedWorld>
let prewarm: RainPrewarm | null = null

beforeAll(installDaylightMaterialHooks)
afterEach(async () => {
  prewarm?.release()
  await prewarm?.done
  prewarm = null
  setRainProgram(false)
  arms?.retained.controller.dispose()
})
afterAll(() => setDaylightRenderer({} as never, false))

/** A box whose material has a program of its own. */
function add({ scene }: RetainedWorld, name: string, size: number, at: number[]) {
  const material = new MeshStandardMaterial({ name })
  if (name === 'pane' || name === 'window')
    Object.assign(material, {
      transparent: true,
      userData: { isGlass: true, isOpeningGlass: name === 'window' },
    })
  material.customProgramCacheKey = () => `${name} ${at}${rainFinish(material as never)}`
  const mesh = new Mesh(new BoxGeometry(size, size, size), material)
  mesh.position.fromArray(at)
  scene.add(mesh)
}

type Gate = { hold: boolean; fail: boolean; requested: number; release(): void }
/** Pipelines asked for with a promise, which the recorder leaves out. Can hold them back. */
function acceptAsyncPipelines({ gpu }: RainArm): Gate {
  const waiting: (() => void)[] = []
  const gate: Gate = {
    hold: false,
    fail: false,
    requested: 0,
    release() {
      gate.hold = false
      for (const resolve of waiting.splice(0)) resolve()
    },
  }
  const { createRenderPipeline } = gpu.device
  gpu.device.createRenderPipelineAsync = (descriptor: Any) => {
    gate.requested++
    if (gate.fail) return Promise.reject(new Error('lost'))
    const { calls } = gpu
    const pipeline = createRenderPipeline(descriptor)
    calls.createRenderPipeline!--
    if (!gate.hold) return Promise.resolve(pipeline)
    return new Promise((resolve) => waiting.push(() => resolve(pipeline)))
  }
  return gate
}

/** A sunlit world with shadows and fog, as a viewer has: both are in the key of every draw. */
function rainWorld(): RetainedWorld {
  const world = retainedWorld()
  world.sun.castShadow = true
  world.baked[1]!.castShadow = true
  Object.assign(world.scene, { fogNode: fog(color(0x99aabb), rangeFogFactor(5, 50)) })
  return world
}

/** Takes the fog off the scene while it draws, as the scene pass does where it adds it itself. */
function draw(change?: (world: RetainedWorld) => unknown) {
  const scenes = [arms.stock, arms.retained].map(({ world }) => world.scene as Any)
  const fogs = scenes.map(({ fogNode }) => fogNode)
  for (const scene of scenes) scene.fogNode = null
  try {
    return drawBoth(arms, change)
  } finally {
    for (const [i, scene] of scenes.entries()) scene.fogNode = fogs[i]
  }
}

async function setup(change?: (world: RetainedWorld) => void) {
  arms = await createSettledArms(
    () => {
      const world = rainWorld()
      change?.(world)
      return world
    },
    (renderer) => setDaylightRenderer(renderer as never, true),
  )
  for (let i = 0; i < 2; i++) draw()
  return acceptAsyncPipelines(arms.retained)
}

const passOf = ({ world, renderer }: RainArm, over: Partial<RainScenePass> = {}) =>
  ({
    renderTarget: world.target,
    compositeFog: true,
    lighting: (renderer as Any).lighting,
    getLayers: () => null,
    getMRT: () => null,
    hasDualRoomLighting: () => false,
    getPassContextNode: () => renderer.contextNode,
    getLiveRenderState: () => ({
      rendered: true,
      callDepth: 0,
      toneMapping: renderer.toneMapping,
      outputColorSpace: renderer.outputColorSpace,
    }),
    ...over,
  }) as unknown as RainScenePass

type Program = RainPrewarmStats['program']
function start(program: Program = 'rain', over?: Partial<RainScenePass>) {
  const { retained } = arms
  const { scene, camera } = retained.world
  prewarm = startRainPipelinePrewarm({
    renderer: retained.renderer,
    scene,
    camera,
    scenePass: passOf(retained, over),
    program,
    requestFrame: (callback) => setTimeout(callback, 0),
  })
  return prewarm
}

/** The pipelines that the draws of `arm` stop for from now on. */
function blockingPipelines({ renderer, world }: RainArm): string[] {
  const { backend } = renderer as Any
  const labels: string[] = []
  const original = backend.createRenderPipeline.bind(backend)
  backend.createRenderPipeline = (item: Any, promises: unknown) => {
    if (!promises && item.context.renderTarget === world.target) labels.push(item.material.name)
    return original(item, promises)
  }
  return labels
}

/** Takes materials until `enough` of their names, as the frames of a viewer do. */
async function takeUntil(enough: (names: string[]) => boolean, names: string[] = []) {
  for (let i = 0; i < 1000 && !enough(names); i++) {
    await new Promise((resolve) => setTimeout(resolve, 2))
    names.push(...prewarm!.take().map(({ name }) => name))
  }
  return names
}

const flip = (raining: boolean) => {
  setRainProgram(raining)
  return draw(({ scene }) => rekeyMaterials(scene))
}

describe('the pipelines of the rain', () => {
  test('are there when it starts: no draw compiles one, and the pictures are those of Three', async () => {
    const gate = await setup()
    expect(await start()!.done).toBeUndefined()
    expect(prewarm!.stats).toMatchObject({ mismatched: 0, failed: 0, program: 'rain' })
    expect(prewarm!.stats.compiled).toBeGreaterThan(5)
    expect(prewarm!.stats.compiled).toBe(gate.requested)

    const [expected, blocking] = [arms.stock, arms.retained].map(blockingPipelines)
    flip(true)
    expect(expected!.length).toBeGreaterThan(5)
    expect(blocking).toEqual([])
    for (let i = 0; i < 2; i++) draw()
    expect(blocking).toEqual([])
  })

  test('are there for blades of grass and for trees that share one draw', async () => {
    // Blades have a geometry of their own kind. A tree has so many attributes that no vertex buffer
    // is left for its matrices: their number is then in its shader.
    const plant = (world: RetainedWorld) => {
      const box = new BoxGeometry()
      const blades = new InstancedBufferGeometry()
      blades.setIndex(box.index)
      for (const name of ['position', 'normal', 'uv'])
        blades.setAttribute(name, box.getAttribute(name))
      const roots = new InstancedBufferAttribute(new Float32Array([0, 1, 2, 3, 4, 5]), 3)
      blades.setAttribute('aRoot', roots)
      blades.instanceCount = 2
      const grass = new MeshStandardNodeMaterial({ name: 'grass' })
      grass.positionNode = positionLocal.add(attribute<'vec3'>('aRoot', 'vec3'))
      world.scene.add(new Mesh(blades, grass))

      const crown = new BoxGeometry()
      const bark = new MeshStandardNodeMaterial({ name: 'bark' })
      let sum: any = vec3(0)
      for (let i = 0; i < 6; i++) {
        const { count } = crown.getAttribute('position')
        crown.setAttribute(`aPart${i}`, new BufferAttribute(new Float32Array(count * 3), 3))
        sum = sum.add(attribute<'vec3'>(`aPart${i}`, 'vec3'))
      }
      bark.colorNode = sum
      for (const count of [2, 5]) {
        const trees = new InstancedMesh(crown, bark, count)
        for (let i = 0; i < count; i++) trees.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0))
        world.scene.add(trees)
      }
    }
    await setup(plant)
    await start()!.done
    expect(prewarm!.stats).toMatchObject({ mismatched: 0, failed: 0 })
    const [expected, blocking] = [arms.stock, arms.retained].map(blockingPipelines)
    flip(true)
    expect(expected).toContain('grass')
    expect(expected!.filter((name) => name === 'bark')).toHaveLength(2)
    expect(blocking).toEqual([])
  })

  test('are there when it has dried', async () => {
    await setup()
    flip(true)
    draw()
    // What the dry materials had is gone with their last draw.
    await start('')!.done
    expect(prewarm!.stats).toMatchObject({ mismatched: 0, failed: 0 })
    const blocking = blockingPipelines(arms.retained)
    flip(false)
    expect(blocking).toEqual([])
  })

  /** A mesh of its own material, `z` metres from the middle of the scene: out of view. */
  const away = (z: number) => (world: RetainedWorld) => {
    world.mover.material = new MeshStandardMaterial({ flatShading: true, name: 'away' })
    world.mover.position.set(0, 0, z)
    world.mover.updateMatrixWorld(true)
  }

  test('are there for a mesh close by that comes into view later', async () => {
    await setup(away(25))
    await start()!.done
    expect(prewarm!.stats.undrawn).toBeGreaterThan(0)
    const blocking = blockingPipelines(arms.retained)
    flip(true)
    draw(({ mover }) => mover.position.set(-1, 1, 1))
    expect(blocking).toEqual([])
  })

  test('do not wait for what is far out of view, drawn before or not', async () => {
    await setup(away(500))
    await start()!.done
    const { compiled, undrawn, skipped } = prewarm!.stats
    expect(skipped).toBeGreaterThan(0)
    prewarm!.release()
    // It has been on screen since, and Three keeps the draw of it.
    draw(({ mover }) => {
      mover.position.set(-1, 1, 1)
      mover.updateMatrixWorld(true)
    })
    draw(({ mover }) => {
      mover.position.set(0, 0, 500)
      mover.updateMatrixWorld(true)
    })
    await start()!.done
    expect(prewarm!.stats).toMatchObject({ compiled, undrawn })
  })

  test('leave the scene as it was until then', async () => {
    const gate = await setup()
    const { scene } = arms.retained.world
    const { gpu } = arms.retained
    const versions = () => {
      const all: number[] = []
      scene.traverse((object: Object3D) => {
        const { material } = object as Mesh<any, any>
        for (const one of [material].flat()) if (one) all.push(one.version)
      })
      return all
    }
    const before = versions()
    gate.hold = true
    gpu.take()
    let ready = false
    void start()!.ready.then(() => {
      ready = true
    })
    // The weather is dry in every frame that comes between two steps of the work.
    for (let i = 0; i < 30; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
      expect(getRainProgram()).toBe('')
      expect(rainFinish(scene as unknown as MeshStandardNodeMaterial)).toBe('')
    }
    expect(gate.requested).toBeGreaterThan(0)
    expect(ready).toBe(false)
    // Nothing has been drawn or uploaded, and a frame in between compiles and changes nothing.
    expect(gpu.take()).toMatchObject({ submissions: [], commands: {} })
    const blocking = blockingPipelines(arms.retained)
    draw()
    expect(blocking).toEqual([])
    expect(versions()).toEqual(before)
    gate.release()
    await prewarm!.ready
  })

  test('keep the rain off its surfaces for so long at the most', async () => {
    const gate = await setup()
    gate.hold = true
    const { retained } = arms
    const begun = performance.now()
    prewarm = startRainPipelinePrewarm({
      renderer: retained.renderer,
      scene: retained.world.scene,
      camera: retained.world.camera,
      scenePass: passOf(retained),
      program: 'rain',
      limitMs: 60,
      requestFrame: (callback) => setTimeout(callback, 0),
    })
    // The driver answers none of them.
    await prewarm!.ready
    expect(performance.now() - begun).toBeLessThan(1000)
    expect(prewarm!.stats).toMatchObject({ compiled: 0, failed: 0 })
    expect(prewarm!.stats.readyMs).toBeGreaterThanOrEqual(55)
    gate.release()
    await prewarm!.done
  })

  test('come for the panes first, then for what fills the view, and for no more than it needs', async () => {
    const [small, large, panes] = [10, 60, 3]
    const kinds = ['pane', 'window', 'pane']
    await setup((world) => {
      for (let i = 0; i < small; i++) add(world, 'small', 0.02, [i / 30, 0, 0])
      for (let i = 0; i < large; i++) add(world, 'large', 2, [i / 90, 0.1, 0])
      for (let i = 0; i < panes; i++) add(world, kinds[i]!, 0.03 * 10 ** i, [i / 9, 0.2, 0])
    })
    start()
    await prewarm!.ready
    const taken = prewarm!.take()
    const names = taken.map(({ name }) => name)
    // The facade before a larger railing, and of the railings the closest.
    const keys = [1, 2, 0].map((i) => `${kinds[i]} ${[i / 9, 0.2, 0]}`)
    expect(taken.slice(0, panes).map((pane) => pane.customProgramCacheKey())).toEqual(keys)
    // It rains on them while the others are still to come, and those come together.
    expect(prewarm!.take()).toEqual([])
    expect(names.length).toBeLessThan(50)
    await prewarm!.done
    names.push(...prewarm!.take().map(({ name }) => name))
    expect(names.length).toBeLessThanOrEqual(48 + 16)
    expect(names.filter((name) => name === 'large').length).toBeGreaterThan(40)
    expect(prewarm!.stats.skipped).toBeGreaterThan(0)
    // Nothing more until the camera goes somewhere else.
    expect(prewarm!.take()).toEqual([])
    const { compiled } = prewarm!.stats
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(prewarm!.stats.compiled).toBe(compiled)
  })

  test('come for the panes of the next view first as well', async () => {
    await setup((world) => {
      for (let i = 0; i < 26; i++) add(world, 'wall', 1, [500 + i / 9, 0, 0])
      add(world, 'pane', 1, [500, 0.5, 0])
    })
    start()
    await prewarm!.done
    expect(prewarm!.take().map(({ name }) => name)).not.toContain('pane')
    draw(({ camera }) => {
      camera.position.x += 500
      camera.updateMatrixWorld()
    })
    // The first look at it starts the work.
    expect(prewarm!.take()).toEqual([])
    expect((await takeUntil((names) => names.length > 0))[0]).toBe('pane')
  })

  test('come for a pane behind the camera once it turns, however much is closer', async () => {
    await setup((world) => {
      for (let i = 0; i < 30; i++) add(world, 'behind', 0.5, [i / 9, 0, 20])
      add(world, 'pane', 1, [0, 1, 30])
    })
    start()
    await prewarm!.done
    expect(prewarm!.take().map(({ name }) => name)).not.toContain('pane')
    draw(({ camera }) => {
      camera.rotateY(Math.PI)
      camera.updateMatrixWorld()
    })
    prewarm!.take()
    expect(await takeUntil((names) => names.includes('pane'))).toContain('pane')
  })

  test('leave a view that the camera has gone from, and come for it once it is back', async () => {
    const away = (x: number) =>
      draw(({ camera }) => {
        camera.position.x += x
        camera.updateMatrixWorld()
      })
    await setup((world) => {
      for (let i = 0; i < 40; i++) add(world, 'here', 1, [i / 40, 0, 0])
      add(world, 'there', 1, [500, 0, 0])
    })
    const names: string[] = []
    const here = () => names.filter((name) => name === 'here').length
    start()
    await prewarm!.ready
    names.push(...prewarm!.take().map(({ name }) => name))
    expect(here()).toBeLessThan(40)
    away(500)
    await takeUntil(() => names.includes('there'), names)
    expect(names).toContain('there')
    expect(here()).toBeLessThan(40)
    away(-500)
    await takeUntil(() => here() === 40, names)
    expect(here()).toBe(40)
    expect(names.filter(Boolean)).toHaveLength(41)
  })

  test('are published only once they are compiled: until then a draw makes its own', async () => {
    const gate = await setup()
    const { caches } = (arms.retained.renderer as Any)._pipelines
    const known = new Set(caches.keys())
    gate.hold = true
    start()
    while (!gate.requested) await new Promise((resolve) => setTimeout(resolve, 1))
    const pending = [...caches.entries()].filter(
      ([key, { isComputePipeline, vertexProgram }]) =>
        !known.has(key) && !isComputePipeline && vertexProgram,
    )
    expect(pending).toEqual([])
    // It rains all the same: Three draws every mesh, with pipelines that it waits for.
    const blocking = blockingPipelines(arms.retained)
    flip(true)
    expect(blocking.length).toBeGreaterThan(5)
    gate.release()
    await prewarm!.done
    draw()
  })

  test('go when they are let go of, and leave the live draws theirs', async () => {
    await setup()
    const { _objects, _pipelines } = arms.retained.renderer as Any
    const [draws, caches] = [_objects._renderObjects.size, _pipelines.caches.size]
    await start()!.done
    expect(_objects._renderObjects.size).toBeGreaterThan(draws)
    prewarm!.release()
    expect([_objects._renderObjects.size, _pipelines.caches.size]).toEqual([draws, caches])
    const blocking = blockingPipelines(arms.retained)
    draw()
    expect(blocking).toEqual([])
  })

  test('that fail do not keep the rain away', async () => {
    const gate = await setup()
    const quiet = [spyOn(console, 'warn'), spyOn(console, 'error')].map((spy) =>
      spy.mockImplementation(() => {}),
    )
    try {
      gate.fail = true
      await start()!.ready
      expect(prewarm!.stats.failed).toBeGreaterThan(0)
      expect(prewarm!.stats.compiled).toBe(0)
      // With a program that the driver refuses they would be gone. They stay dry.
      await prewarm!.done
      expect(prewarm!.take()).toEqual([])
      const { retained } = arms
      const blocking = blockingPipelines(retained)
      setRainProgram(true)
      rekeyMaterials(retained.world.scene)
      Object.assign(retained.world.scene, { fogNode: null })
      const { submissions } = retained.frame()
      expect(blocking.length).toBeGreaterThan(5)
      expect(submissions.flat().length).toBeGreaterThan(20)
    } finally {
      for (const spy of quiet) spy.mockRestore()
    }
  })

  test('are not waited for where nothing was drawn yet or there is no WebGPU', async () => {
    await setup()
    const unborn = { rendered: false } as ReturnType<RainScenePass['getLiveRenderState']>
    expect(start('rain', { getLiveRenderState: () => unborn })).toBeNull()
    const { backend } = arms.retained.renderer as Any
    backend.isWebGPUBackend = false
    expect(start()).toBeNull()
    backend.isWebGPUBackend = true
  })
})

describe('the surfaces of a scene', () => {
  type Job = RainPrewarm & { program: Program; finish(): Promise<void>; released: boolean }
  const build = (jobs: Job[] | null) => {
    const { scene, camera, opaque } = retainedWorld()
    const [plain, untouched] = opaque as [Material, Material]
    let woken = 0
    const surfaces = new RainSurfaces(
      scene,
      null,
      () => woken++,
      ({ program }) => {
        if (!jobs) return null
        let finish = () => {}
        const ready = new Promise<void>((resolve) => {
          finish = resolve
        })
        let compiled: Material[] = []
        const job = {
          program,
          ready,
          take: () => compiled.splice(0),
          released: false,
          release: () => {
            job.released = true
          },
          finish: async () => {
            compiled = [plain]
            finish()
            await ready
          },
        } as unknown as Job
        jobs.push(job)
        return job
      },
    )
    return {
      plain,
      untouched,
      surfaces,
      step: (program: Program) => surfaces.step(program, camera, null),
      woken: () => woken,
    }
  }

  test('change once, in the first frame after their pipelines are ready', async () => {
    const jobs: Job[] = []
    const { plain, untouched, step, woken, surfaces } = build(jobs)
    expect([step(''), plain.version, jobs.length]).toEqual([true, 0, 0])
    for (let i = 0; i < 5; i++) expect(step('rain')).toBe(false)
    expect([getRainProgram(), plain.version, jobs.length]).toEqual(['', 0, 1])
    await jobs[0]!.finish()
    // The viewer only draws on demand.
    expect(woken()).toBe(1)
    expect(step('rain')).toBe(true)
    const { version } = plain
    expect(version).toBeGreaterThan(0)
    for (let i = 0; i < 5; i++) expect(step('rain')).toBe(true)
    expect([getRainProgram(), plain.version, jobs.length]).toEqual(['rain', version, 1])
    // It dries the same way, and the pipelines of the rain can go then.
    expect([step(''), plain.version, jobs[0]!.released]).toEqual([false, version, true])
    await jobs[1]!.finish()
    expect([step(''), getRainProgram()]).toEqual([true, ''])
    expect(plain.version).toBeGreaterThan(version)
    // The rain never came to the others, and they are not compiled again after it.
    expect(untouched.version).toBe(0)
    surfaces.dispose()
  })

  test('change one by one, and the others stay as they are until all of them have dried', async () => {
    const wet = new MeshStandardMaterial()
    const later = new MeshStandardMaterial()
    const converted = Object.assign(new MeshStandardNodeMaterial(), { userData: wet.userData })
    const key = (material: MeshStandardMaterial) => rainFinish(material as never)
    aimRainProgram('rain')
    expect([setMaterialRain(wet, 'rain'), setMaterialRain(wet, 'rain')]).toEqual([true, false])
    expect([key(wet), key(later)]).toEqual(['rain:1', ''])
    // Three builds a copy of the materials of a model.
    expect(key(converted)).toBe('rain:1')
    // Compiled ahead as if all of them had changed.
    expect(withRainProgram('rain', () => key(later))).toBe('rain:1')
    expect([isRainProgram('rain'), getRainProgram()]).toEqual([false, 'rain'])
    expect(setMaterialRain(wet, '')).toBe(true)
    expect(key(wet)).toBe('')
    expect([setRainProgram(false), isRainProgram('')]).toEqual([true, true])
  })

  test('stay dry when the rain is called off before they are ready', async () => {
    const jobs: Job[] = []
    const { plain, step, surfaces } = build(jobs)
    step('rain')
    expect(step('')).toBe(true)
    await jobs[0]!.finish()
    expect([step(''), jobs[0]!.released, jobs.length]).toEqual([true, true, 1])
    expect([getRainProgram(), plain.version]).toEqual(['', 0])
    surfaces.dispose()
  })

  test('change at once where nothing can be compiled ahead, and end up dry', () => {
    const { plain, step, surfaces } = build(null)
    expect(step('rain')).toBe(true)
    const { version } = plain
    expect(version).toBeGreaterThan(0)
    surfaces.dispose()
    expect(getRainProgram()).toBe('')
    expect(plain.version).toBeGreaterThan(version)
  })
})
