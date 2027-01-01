import { expect, test } from 'bun:test'
import {
  type Camera,
  type Material,
  MeshStandardMaterial,
  type Object3D,
  PerspectiveCamera,
  RenderTarget,
} from 'three'
import { mrt, normalView, output, velocity } from 'three/tsl'
import type { WebGPURenderer } from 'three/webgpu'
import { setActiveBeautyRenderHook } from '../lib/beauty-pass-hook'
import { sceneLightingMask } from '../lib/scene-pass-mrt'
import { type Arm, createArms, expectSame } from './__tests__/retained-arms'
import { mutations, pick, type Roll, random } from './__tests__/retained-mutations'
import { type RetainedWorld, retainedWorld, watchLayers } from './__tests__/retained-world'
import { installEngineEmptyDrawGuard } from './renderer-lifecycle'
import { observeRetainedDraws } from './static-render-retained-draw'

type Any = Record<string, any>
type View = Arm<RetainedWorld> & { drawn: string[]; second: RenderTarget }

/** What surrounds the beauty pass in the viewer. Each seed has its own combination. */
function setup(roll: Roll) {
  const often = () => roll() > 0.5
  const rarely = () => roll() > 0.7
  return {
    outputs: often(),
    velocity: rarely(),
    shadows: often(),
    guard: often(),
    ao: often(),
    farMaterials: often(),
    secondPass: rarely(),
    nestedView: rarely(),
    editing: rarely(),
    reversedDepth: rarely(),
    observed: often(),
  }
}
type Setup = ReturnType<typeof setup>

function world({ outputs, velocity: moving, shadows, nestedView, observed }: Setup) {
  const made = retainedWorld()
  if (observed) watchLayers(made)
  if (outputs || moving) {
    const names = ['output', 'normal', 'lighting', ...(moving ? ['velocity'] : [])]
    made.target = new RenderTarget(16, 16, { count: names.length })
    for (const [i, name] of names.entries()) made.target.textures[i]!.name = name
  }
  if (shadows) {
    made.sun.castShadow = true
    for (const mesh of [...made.baked, made.mover]) mesh.castShadow = mesh.receiveShadow = true
  }
  if (nestedView) {
    const side = new PerspectiveCamera(50, 1, 0.1, 50)
    side.position.set(3, 1, 8)
    const view = new RenderTarget(8, 8)
    let nested = false
    made.scene.onBeforeRender = (renderer) => {
      if (nested) return
      nested = true
      const outer = renderer as unknown as WebGPURenderer
      const [target, targets, draw] = [
        outer.getRenderTarget(),
        outer.getMRT(),
        outer.getRenderObjectFunction(),
      ]
      outer.setMRT(null)
      outer.setRenderObjectFunction(null)
      outer.setRenderTarget(view)
      outer.render(made.scene, side)
      outer.setRenderTarget(target)
      outer.setMRT(targets)
      outer.setRenderObjectFunction(draw)
      nested = false
    }
  }
  return made
}

function prepare({ outputs, velocity: moving, shadows, guard }: Setup, renderer: Any): void {
  renderer.shadowMap.enabled = shadows
  if (outputs || moving) {
    const targets = { output, normal: normalView, lighting: sceneLightingMask() }
    renderer.setMRT(mrt(moving ? { ...targets, velocity } : targets))
  }
  if (guard) installEngineEmptyDrawGuard(renderer as WebGPURenderer)
}

/** The hooks of the frame, as `viewer-frame-hooks` and `indirect-ao` set them. */
function hook(arm: View, { ao, farMaterials, secondPass }: Setup, roll: number): () => void {
  const { renderer, world: scenery, drawn } = arm
  const { scene, camera, target, opaque } = scenery
  const { drawingPipeline: pipeline } = renderer
  if (secondPass && roll < 0.5) {
    arm.second ??= target.clone()
    arm.second.setSize(target.width, target.height)
    renderer.setRenderTarget(arm.second)
    renderer.render(scene, camera)
  }
  if (farMaterials) {
    const push = pipeline.pushRenderItem
    pipeline.pushRenderItem = function (
      list: Any,
      object: Object3D,
      geometry: any,
      own: Material,
      ...rest: any[]
    ) {
      const far = own === opaque[1] && list.camera.position.distanceTo(object.position) > 11
      push.call(this, list, object, geometry, far ? farMaterial(own) : own, ...rest)
    }
  }
  const previous = renderer.getRenderObjectFunction()
  if (ao) {
    const observe = (object: Object3D, seen: Camera, geometry: any, own: Material, group: any) => {
      if (seen === camera)
        drawn.push(
          [scene.children.indexOf(object), geometry.index?.count, own.type, group?.start].join(),
        )
    }
    const draw = (
      object: any,
      from: any,
      seen: any,
      geometry: any,
      own: any,
      group: any,
      ...rest: any[]
    ) => {
      ;(previous ?? renderer.renderObject).call(
        renderer,
        object,
        from,
        seen,
        geometry,
        own,
        group,
        ...rest,
      )
      observe(object, seen, geometry, own, group)
    }
    observeRetainedDraws(draw, observe)
    renderer.setRenderObjectFunction(draw)
    setActiveBeautyRenderHook({ hook: draw, scene, camera, target, previous })
  }
  return () => {
    delete pipeline.pushRenderItem
    renderer.setRenderObjectFunction(previous)
    setActiveBeautyRenderHook(null)
  }
}

const farMaterials = new WeakMap<Material, Material>()
function farMaterial(near: Material): Material {
  if (!farMaterials.has(near)) farMaterials.set(near, new MeshStandardMaterial({ color: 0x112233 }))
  return farMaterials.get(near)!
}

const seeds = (process.env.RETAINED_SEEDS ?? '1,2,3,4,5,6,7,8,9,10,11,12').split(',').map(Number)
const frames = Number(process.env.RETAINED_FRAMES ?? 50)

test.each(seeds)('any change draws what plain Three draws (seed %d)', async (seed) => {
  const roll = random(seed * 7919)
  for (let i = 0; i < 5; i++) roll()
  const config = setup(roll)
  const { reversedDepth } = config
  const arms = await createArms(() => world(config), {
    prepare: (renderer) => prepare(config, renderer),
    parameters: { reversedDepthBuffer: reversedDepth },
  })
  let replayed = 0
  for (let frame = 0; frame < frames; frame++) {
    const [changes, draws] = [Math.floor(roll() * 3), Math.floor(roll() * 2 ** 31)]
    const odds = roll()
    const names: string[] = []
    const [stock, retained] = [arms.stock, arms.retained].map((each) => {
      const arm = each as View
      arm.drawn ??= []
      const own = random(draws)
      for (let i = 0; i < changes; i++) {
        const name = pick(Object.keys(mutations), own)
        names[i] = name
        mutations[name]!(arm.world, own)
      }
      const edited = [arm.world.mover, odds > 0.5 ? arm.world.baked[2] : null]
      let unhook = () => {}
      try {
        return arm.frame(
          {
            bypass: odds > 0.97,
            mode: config.editing ? 'hybrid' : 'full',
            isLive: (object) => edited.includes(object as never),
          },
          () => {
            unhook = hook(arm, config, odds)
          },
        )
      } finally {
        unhook()
      }
    })
    replayed += arms.retained.controller.stats.replayedDraws
    const place = `seed ${seed}, frame ${frame}: ${names.join(', ')} ${JSON.stringify(config)}`
    expectSame(retained!, stock!, place)
    expect((arms.retained as View).drawn, place).toEqual((arms.stock as View).drawn)
    expect(arms.retained.world.calls, place).toEqual(arms.stock.world.calls)
  }
  // A second pass into the same kind of target refreshes the draws unseen, on half of the frames.
  expect(replayed).toBeGreaterThan(config.velocity ? 0 : frames)
})
