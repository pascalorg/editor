import { expect, test } from 'bun:test'
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene } from 'three'
import { PassNode } from 'three/webgpu'
import { isActiveBeautyRenderHook, projectedBeautyTracker } from '../beauty-pass-hook'
import { projectionChanged } from './frame-history'
import { IndirectAOScenePass } from './indirect-ao'

test('nested beauty passes restore the active callback and target even when a draw throws', () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const outer = new IndirectAOScenePass('color', scene, camera)
  outer.trackBeautyDraws()
  outer.renderAO = false
  const inner = new IndirectAOScenePass('color', scene, camera)
  const guard = () => {}
  let hook: object | null = guard
  const renderer = {
    getDrawingBufferSize: (out: { set(w: number, h: number): void }) => out.set(64, 32),
    getRenderObjectFunction: () => hook,
    setRenderObjectFunction: (next: object | null) => {
      hook = next
    },
    renderObject() {},
  }
  const frame = { renderer } as never
  const active = (pass: IndirectAOScenePass) =>
    isActiveBeautyRenderHook(hook, scene, camera, pass.renderTarget, guard)
  const update = PassNode.prototype.updateBefore
  PassNode.prototype.updateBefore = function (this: PassNode) {
    if (this === inner) {
      expect(hook).toBeNull()
      expect(active(inner)).toBe(true)
      expect(active(outer)).toBe(false)
      expect(projectedBeautyTracker()).toBeUndefined()
      throw new Error('nested draw')
    }
    expect(hook).toBe(outer['renderBeautyObject'])
    expect(active(outer)).toBe(true)
    expect(isActiveBeautyRenderHook(hook, scene, camera, outer.renderTarget, () => {})).toBe(false)
    expect(
      isActiveBeautyRenderHook(hook, scene, new PerspectiveCamera(), outer.renderTarget, guard),
    ).toBe(false)
    const previous = hook
    hook = null
    expect(() => inner.updateBefore(frame)).toThrow('nested draw')
    hook = previous
    expect(active(outer)).toBe(true)
    throw new Error('outer draw')
  }
  try {
    expect(() => outer.updateBefore(frame)).toThrow('outer draw')
    expect(hook).toBe(guard)
    expect(active(outer)).toBe(false)
    expect(projectedBeautyTracker()).toBeUndefined()
  } finally {
    PassNode.prototype.updateBefore = update
    outer.dispose()
    inner.dispose()
  }
})

test('recording and replay hash the same projected meshes and notice a changed depth source', () => {
  const pass = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  pass.trackBeautyDraws()
  const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  let hook: (typeof pass)['renderBeautyObject'] | null = null
  const renderer = {
    getDrawingBufferSize: (out: { set(w: number, h: number): void }) => out.set(64, 32),
    getRenderObjectFunction: () => hook,
    setRenderObjectFunction: (next: typeof hook) => {
      hook = next
    },
    renderObject() {},
  }
  const update = PassNode.prototype.updateBefore
  let recording = true
  PassNode.prototype.updateBefore = (() => {
    projectedBeautyTracker()!(mesh)
    if (recording)
      hook!(mesh, pass.scene, pass.camera, mesh.geometry, mesh.material, null, null, null)
  }) as typeof update
  const draw = () => {
    pass.updateBefore({ renderer } as never)
    return pass.contentKey
  }
  try {
    const key = draw()
    expect(Number.isFinite(key)).toBe(true)
    recording = false
    expect(draw()).toBe(key)
    mesh.geometry.attributes.position!.needsUpdate = true
    expect(draw()).not.toBe(key)
  } finally {
    PassNode.prototype.updateBefore = update
    mesh.geometry.dispose()
    mesh.material.dispose()
    pass.dispose()
  }
})

test('projection revisions retain sub-float noise and detect a real lens shift', () => {
  const start = new PerspectiveCamera().projectionMatrix
  const next = start.clone()
  next.elements[0]! += 1e-12
  expect(projectionChanged(start, next)).toBe(false)
  next.elements[8] = 0.01
  expect(projectionChanged(start, next)).toBe(true)
})
