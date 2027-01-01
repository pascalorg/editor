import { afterAll, expect, test } from 'bun:test'
import { IndirectAOScenePass } from '../lib/daylight/indirect-ao'
import { createArms } from './__tests__/retained-arms'
import { type RetainedWorld, retainedWorld } from './__tests__/retained-world'
import { type ImmutabilityFrame, setMainBeautyRenderTarget } from './static-render-immutability'

/** Baked, drawn again in every frame below, and never the object of a change. */
const BAKED = 18

/** The draws that went through the guard, which is under the hook of the pass. */
let guarded = 0
const { retained } = await createArms(retainedWorld, {
  prepare: (renderer) =>
    renderer.setRenderObjectFunction((...args: unknown[]) => {
      guarded++
      renderer.renderObject(...args)
    }),
})
const { renderer, controller, world } = retained
const pass = new IndirectAOScenePass('color', world.scene, world.camera)
pass.trackBeautyDraws()

afterAll(() => {
  controller.dispose()
  setMainBeautyRenderTarget(null)
  pass.dispose()
})

/** Draws one frame of the real pass. Returns what its history is compared by. */
function keyOf(inputs?: ImmutabilityFrame): number {
  const { nodeFrame } = renderer._nodes
  nodeFrame.renderer = renderer
  nodeFrame.update()
  setMainBeautyRenderTarget(pass.renderTarget)
  controller.begin(renderer, { bundlesBypassed: true, ...inputs }, world.camera)
  guarded = 0
  pass.updateBefore(nodeFrame)
  controller.end()
  return pass.contentKey
}

const changes: [string, (world: RetainedWorld) => unknown][] = [
  ['nothing', () => {}],
  ['the camera', ({ camera }) => camera.position.setX(1)],
  ['a moved object', ({ mover }) => mover.position.setX(0)],
  ['a hidden mesh', ({ baked }) => Object.assign(baked[1]!, { visible: false })],
  ['new ranges', ({ ranged }) => ranged.geometry.addGroup(30, 6, 0)],
  ['the draw order', ({ baked }) => Object.assign(baked[7]!, { renderOrder: -1 })],
]
const keys = new Set<number>()

test.each(changes)(
  'after %s, the occlusion history sees the draws that skip its hook',
  (_, change) => {
    change(world)
    const stock = keyOf({ bypass: true })
    const everything = guarded
    expect(keys.has(stock)).toBe(false)
    keys.add(stock)
    expect(stock).not.toBeNaN()
    for (let i = 0; i < 2; i++) expect(keyOf()).toBe(stock)
    expect(everything - guarded).toBeGreaterThanOrEqual(BAKED)
  },
)
