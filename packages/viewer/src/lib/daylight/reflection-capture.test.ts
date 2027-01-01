import { expect, test } from 'bun:test'
import { Object3D, PerspectiveCamera } from 'three'
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js'
import { mrt, output, velocity } from 'three/tsl'
import { HalfFloatType, RenderTarget, UnsignedByteType } from 'three/webgpu'
import { captureReflection, insideReflectionCapture, shareViewPrograms } from './reflection-capture'

test('a reflection has the attachments of the view it is seen in, for as long as that view has them', () => {
  const outputs = mrt({ output })
  const view = new RenderTarget(8, 8, { count: 2, type: HalfFloatType, samples: 4 })
  view.textures[1]!.name = 'normal'
  view.textures[1]!.type = UnsignedByteType
  let target: RenderTarget | null = view
  let current: typeof outputs | null = outputs
  const renderer = { getRenderTarget: () => target, getMRT: () => current } as never
  const reflector = { renderTargets: new Map<unknown, RenderTarget>() }
  const eye = new PerspectiveCamera()
  const share = () => shareViewPrograms(reflector, eye, renderer)

  expect(share()).toBe(outputs)
  const reflection = reflector.renderTargets.get(eye)!
  expect(reflection).not.toBe(view)
  // What Three makes the key of a program and a pipeline from.
  const attachments = ({ textures, samples, depthBuffer }: RenderTarget) => [
    textures.map(({ name, format, type }) => [name, format, type]),
    samples,
    depthBuffer,
  ]
  expect(attachments(reflection)).toEqual(attachments(view))
  expect(share()).toBe(outputs)
  expect(reflector.renderTargets.get(eye)).toBe(reflection)

  // Other effects, other outputs: made again, and the old one freed.
  let freed = 0
  reflection.addEventListener('dispose', () => freed++)
  target = new RenderTarget(8, 8, { count: 1 })
  share()
  expect(freed).toBe(1)
  expect(reflector.renderTargets.get(eye)!.textures).toHaveLength(1)

  // A view with one colour, as a capture has, leaves the target to Three.
  current = null
  expect(share()).toBeNull()
  expect(reflector.renderTargets.size).toBe(0)
})

test('what moves in a reflection still moves in the view that is drawn after it', () => {
  const nodes = new (NodeManager as any)({}, {})
  const renderer = { _nodes: nodes }
  const [eye, mirrored, object] = [new PerspectiveCamera(), new PerspectiveCamera(), new Object3D()]
  const motion = velocity as any
  let frameId = 0
  const drawFrom = (camera: PerspectiveCamera) => {
    camera.updateMatrixWorld()
    motion.update({ frameId, camera, object })
    const drawn = [motion.previousModelWorldMatrix, motion.previousCameraViewMatrix].map(
      ({ value }) => value.elements[12],
    )
    Object.assign(nodes.nodeFrame, { frameId, camera, object })
    nodes.getNodeFrameForRender = () => nodes.nodeFrame
    nodes.updateAfter({ getNodeBuilderState: () => ({ updateAfterNodes: [motion] }) })
    return drawn
  }
  const frame = (x: number) => {
    frameId++
    object.position.x = x
    object.updateMatrixWorld()
    eye.position.x = -x
    mirrored.position.x = 100 + x
    captureReflection(renderer, () => {
      expect(insideReflectionCapture()).toBe(true)
      drawFrom(mirrored)
    })
    return drawFrom(eye)
  }
  frame(1)
  expect(frame(2)).toEqual([1, 1])
  expect(frame(5)).toEqual([2, 2])

  expect(() =>
    captureReflection(renderer, () => {
      throw new Error('lost')
    }),
  ).toThrow('lost')
  expect(insideReflectionCapture()).toBe(false)
  expect(frame(6)).toEqual([5, 5])
})
