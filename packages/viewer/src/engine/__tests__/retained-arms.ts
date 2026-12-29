import { expect } from 'bun:test'
import type { Camera, Light, PointLight, RenderTarget, Scene } from 'three'
import { Lighting, LightsNode, type WebGPURenderer } from 'three/webgpu'
import {
  type ImmutabilityFrame,
  RenderImmutabilityController,
  setMainBeautyRenderTarget,
} from '../static-render-immutability'
import { createRecordedRenderer, type GpuRecorder } from './gpu-recorder'

type Any = Record<string, any>
export type World = { scene: Scene; camera: Camera; target: RenderTarget; lighting: number }

class SunLights extends LightsNode {
  override setLights(lights: Light[]): this {
    return super.setLights(lights.filter((light) => !(light as PointLight).isPointLight))
  }
}

class SunLighting extends Lighting {
  override createNode(lights: Light[] = []) {
    return new SunLights().setLights(lights)
  }
}

/** One renderer with its own copy of a world, and the controller of the viewer or none. */
export class Arm<W extends World> {
  private frames = 0
  /** The viewer has one lighting for the rooms and one for the outside, with other lights. */
  private readonly lightings = [new Lighting(), new SunLighting()]

  constructor(
    readonly world: W,
    readonly renderer: WebGPURenderer & Any,
    readonly gpu: GpuRecorder,
    readonly controller: RenderImmutabilityController | null,
  ) {
    controller?.attach(renderer)
  }

  /** One frame of the beauty pass. Returns what the GPU was asked to do. */
  frame(inputs: ImmutabilityFrame = {}, before?: (arm: this) => void) {
    const { renderer, controller, gpu } = this
    const { scene, camera, target, lighting } = this.world
    const { nodeFrame } = renderer._nodes
    renderer.lighting = this.lightings[lighting]!
    nodeFrame.update()
    // The clock of the machine would tell the arms apart.
    Object.assign(nodeFrame, { time: ++this.frames / 60, deltaTime: 1 / 60 })
    setMainBeautyRenderTarget(target)
    controller?.begin(renderer, { bundlesBypassed: true, ...inputs }, camera)
    try {
      before?.(this)
      renderer.setRenderTarget(target)
      renderer.render(scene, camera)
    } finally {
      renderer.setRenderTarget(null)
      controller?.end()
      setMainBeautyRenderTarget(null)
    }
    return { ...gpu.take(), info: { ...renderer.info.render } }
  }
}

type Frame = ReturnType<Arm<World>['frame']>

/** The same draws of the same content, by the same commands. Only the uploads can be other ones. */
export function expectSame(drawn: Frame, expected: Frame, place?: string): void {
  for (const key of ['submissions', 'commands', 'info'] as const)
    expect(drawn[key], place).toEqual(expected[key] as never)
}

type Options = {
  prepare?: (renderer: WebGPURenderer & Any) => void
  parameters?: Any
}

/** The same world drawn by plain Three and by the viewer's controller, on two renderers. */
export async function createArms<W extends World>(
  build: () => W,
  { prepare, parameters }: Options = {},
) {
  const arms: Arm<W>[] = []
  for (const controller of [null, new RenderImmutabilityController()]) {
    const { gpu, renderer } = await createRecordedRenderer(parameters)
    prepare?.(renderer)
    arms.push(new Arm(build(), renderer, gpu, controller))
  }
  const [stock, retained] = arms as [Arm<W>, Arm<W> & { controller: RenderImmutabilityController }]
  return { stock, retained }
}
export type Arms<W extends World> = Awaited<ReturnType<typeof createArms<W>>>

/** Draws one frame on both renderers, after the same change. They have to ask for the same thing. */
export function drawBoth<W extends World>(
  { stock, retained }: Arms<W>,
  change?: (world: W) => unknown,
  inputs?: ImmutabilityFrame,
) {
  const [expected, drawn] = [stock, retained].map((arm) => {
    change?.(arm.world)
    return arm.frame(inputs)
  })
  expectSame(drawn!, expected!)
  const { replayedDraws, fallbackReasons } = retained.controller.stats
  return { replayed: replayedDraws, reasons: fallbackReasons }
}

/** Two arms whose draws are all kept, or as much as can be. */
export async function createSettledArms<W extends World>(
  build: () => W,
  prepare?: Options['prepare'],
): Promise<Arms<W>> {
  const arms = await createArms(build, {
    prepare(renderer) {
      renderer.shadowMap.enabled = true
      prepare?.(renderer)
    },
  })
  drawBoth(arms)
  drawBoth(arms)
  return arms
}
