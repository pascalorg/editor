import { type Camera, Matrix4, type Object3D, Plane, Vector3, Vector4 } from 'three'
import { velocity } from 'three/tsl'
import type { MRTNode, RenderTarget, WebGPURenderer } from 'three/webgpu'

/** Shared by mirrors and water, like r187's private `_inReflector`. */
let capturing = false

/**
 * A reflector seen inside another's reflection shows its last image. If it handled the nested
 * camera, it would forget the main view, and both would render again on every still frame.
 */
export const insideReflectionCapture = () => capturing

/**
 * Draws a reflection within the frame of the view it is seen in. Both have the same programs, and
 * with them one history of motion: what the reflection added to it, the view would not see move.
 */
export function captureReflection<T>(renderer: unknown, draw: () => T): T {
  const { _nodes: nodes } = renderer as { _nodes?: { updateAfter: unknown } }
  const updateAfter = nodes?.updateAfter
  const motion = velocity as unknown as { update?: unknown }
  capturing = true
  // Every update after a draw here keeps a transform for the motion vectors of the next frame.
  if (nodes) nodes.updateAfter = () => {}
  motion.update = () => {}
  try {
    return draw()
  } finally {
    capturing = false
    if (nodes) nodes.updateAfter = updateAfter
    delete motion.update
  }
}

type Reflector = { renderTargets: Map<unknown, RenderTarget> }
/** The target of the view that the one of a virtual camera was made like. */
const modelled = new WeakMap<object, RenderTarget>()

/**
 * Gives the reflection the attachments of the view it is seen in, and returns the outputs to draw
 * them with. The attachments are part of every program and pipeline: with a colour target of its
 * own, a pool compiles again all that it shows.
 */
export function shareViewPrograms(
  reflector: Reflector,
  virtualCamera: Camera,
  renderer: Pick<WebGPURenderer, 'getMRT' | 'getRenderTarget'>,
): MRTNode | null {
  const mrt = renderer.getMRT()
  const view = mrt && (renderer.getRenderTarget() as RenderTarget | null)
  if (modelled.get(virtualCamera) !== (view ?? undefined)) {
    reflector.renderTargets.get(virtualCamera)?.dispose()
    // Without one, three makes its own.
    reflector.renderTargets.delete(virtualCamera)
    modelled.delete(virtualCamera)
    if (view) {
      reflector.renderTargets.set(virtualCamera, view.clone())
      modelled.set(virtualCamera, view)
    }
  }
  return view ? mrt : null
}

const _plane = new Plane()
const _normal = new Vector3()
const _position = new Vector3()
const _toView = new Matrix4()
const _clip = new Vector4()
const _corner = new Vector4()

/**
 * Clips a reflection at its mirror, which faces along the local +z of `mirror`, where depth is
 * reversed. r187's reflector writes a near plane with depth that grows from the mirror on: the
 * farthest surface would come out on top. Call it right before the reflection is drawn.
 */
export function clipAtMirror(reflected: Camera, view: Camera, mirror: Object3D) {
  if (!view.reversedDepth) return
  // Otherwise the first render sets this flag, and builds the projection anew with it.
  Object.assign(reflected, { _reversedDepth: true })
  const projection = reflected.projectionMatrix.copy(view.projectionMatrix)
  const e = projection.elements
  // The image is mirrored, and so is an offset of the view.
  e[8] = -e[8]!
  e[12] = -e[12]!

  _normal.set(0, 0, 1).transformDirection(mirror.matrixWorld)
  _plane
    .setFromNormalAndCoplanarPoint(_normal, _position.setFromMatrixPosition(mirror.matrixWorld))
    .applyMatrix4(reflected.matrixWorldInverse)
  _clip.set(_plane.normal.x, _plane.normal.y, _plane.normal.z, _plane.constant)
  // Lengyel's oblique frustum: depth is 1 on the mirror, and 0 at the far corner opposite to it.
  _corner
    .set(Math.sign(_clip.x), Math.sign(_clip.y), 0, 1)
    .applyMatrix4(_toView.copy(projection).invert())
  _clip.divideScalar(_clip.dot(_corner))
  e[2] = e[3]! - _clip.x
  e[6] = e[7]! - _clip.y
  e[10] = e[11]! - _clip.z
  e[14] = e[15]! - _clip.w
}
