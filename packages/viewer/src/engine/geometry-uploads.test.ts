import { afterEach, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  DirectionalLight,
  Group,
  Mesh,
  MeshStandardMaterial,
  Scene,
} from 'three'
import { subscribeViewerFrameRequests } from '../lib/frame-demand'
import { beginFrameWork, endFrameWork } from '../lib/frame-work'
import { advanceShadowFrame, shadowSubmissions } from '../lib/shadow-cache'
import { FrameWorkBudget } from './frame-work-budget'
import { attachGeometryUploads, geometryUploads } from './geometry-uploads'
import { StaticRenderScene } from './static-render-scene'

const MIB = 1024 ** 2
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

/** Three's bookkeeping: an attribute is copied once, and freed only with a geometry it knows. */
function fakeRenderer() {
  const resident = new Set<unknown>()
  const known = new Set<BufferGeometry>()
  const copied: BufferAttribute[] = []
  return {
    resident,
    copied,
    _attributes: {
      has: (attribute: unknown) => resident.has(attribute),
      update(attribute: BufferAttribute) {
        resident.add(attribute)
        copied.push(attribute)
      },
    },
    _geometries: {
      has: (geometry: BufferGeometry) => known.has(geometry),
      initGeometry(geometry: BufferGeometry) {
        known.add(geometry)
        geometry.addEventListener('dispose', () => {
          known.delete(geometry)
          for (const attribute of [geometry.index, ...Object.values(geometry.attributes)])
            resident.delete(attribute)
        })
      },
    },
  }
}

/** `mib` of positions, and the same again of normals. */
function mesh(mib: number, material = new MeshStandardMaterial()) {
  const vertices = Math.round((mib * MIB) / 12)
  const geometry = new BufferGeometry()
  for (const name of ['position', 'normal'])
    geometry.setAttribute(name, new BufferAttribute(new Float32Array(vertices * 3), 3))
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array(vertices * 2), 2))
  return new Mesh(geometry, material)
}

function setup() {
  const scene = new Scene()
  const renderer = fakeRenderer()
  attachGeometryUploads(scene, renderer)
  const uploads = geometryUploads(scene)!
  const frame = (run: () => void, spent = 0) => {
    const frameBudget = new FrameWorkBudget()
    frameBudget.chargeBytes(spent)
    beginFrameWork({ scene, frameBudget })
    try {
      run()
    } finally {
      endFrameWork()
    }
    return frameBudget.spentBytes - spent
  }
  const drain = (moving = false, spent = 0) => frame(() => uploads.drain(moving), spent)
  return { scene, renderer, uploads, frame, drain }
}

describe('geometry uploads', () => {
  test('spread over frames, and copy each buffer once', () => {
    const { renderer, uploads, drain } = setup()
    const meshes = Array.from({ length: 6 }, () => mesh(0.9))
    for (const each of meshes) uploads.offer(each)
    uploads.offer(meshes[0]!)
    const frames: number[] = []
    while (uploads.pending && frames.length < 50) frames.push(drain())
    expect(Math.max(...frames)).toBeLessThanOrEqual(2 * MIB)
    expect(frames).toHaveLength(6)
    expect(renderer.copied).toHaveLength(12)
    expect(new Set(renderer.copied).size).toBe(12)
    expect(drain()).toBe(0)
  })

  test('take half as much while the view moves, and nothing when producers used the frame', () => {
    const { uploads, drain } = setup()
    for (let i = 0; i < 4; i++) uploads.offer(mesh(0.4))
    expect(drain(true)).toBeLessThanOrEqual(MIB)
    expect(drain(false, 2 * MIB)).toBe(0)
    expect(uploads.pending).toBe(3)
  })

  test('leave out what a publication has copied since the last frame', () => {
    const { uploads, drain } = setup()
    uploads.upload(mesh(0.8))
    uploads.offer(mesh(0.4))
    expect(drain()).toBe(0)
    expect(drain()).toBeGreaterThan(0)
  })

  test('let a buffer above the share go alone, on a frame nobody else used', () => {
    const { renderer, uploads, drain } = setup()
    uploads.offer(mesh(3))
    expect(drain(true, 1)).toBe(0)
    drain(true)
    expect(renderer.copied).toHaveLength(1)
    drain(true)
    expect(renderer.copied).toHaveLength(2)
    expect(uploads.pending).toBe(0)
  })

  test('skip what a draw has uploaded and what was disposed while it waited', () => {
    const { renderer, uploads, drain } = setup()
    const drawn = mesh(0.1)
    const gone = mesh(0.1)
    for (const attribute of Object.values(drawn.geometry.attributes))
      renderer.resident.add(attribute)
    uploads.offer(drawn)
    uploads.offer(gone)
    gone.geometry.dispose()
    expect(uploads.pending).toBe(1)
    expect(drain()).toBe(0)
    expect(renderer.copied).toHaveLength(0)
  })

  test('free the buffers of a geometry disposed before any draw', () => {
    const { renderer, uploads } = setup()
    const built = mesh(0.1)
    uploads.upload(built)
    expect(renderer.resident.size).toBe(2)
    built.geometry.dispose()
    expect(renderer.resident.size).toBe(0)
  })

  test('include uvs only for a material that reads a texture', () => {
    const { renderer, uploads } = setup()
    const plain = mesh(0.1)
    const textured = mesh(0.1, new MeshStandardMaterial({ map: new DataTexture() }))
    uploads.upload(plain)
    uploads.upload(textured)
    expect(renderer.resident.has(plain.geometry.attributes.uv)).toBe(false)
    expect(renderer.resident.has(textured.geometry.attributes.uv)).toBe(true)
  })

  test('ask for frames only while something waits', () => {
    const { uploads, drain } = setup()
    const reasons: string[] = []
    cleanup.push(subscribeViewerFrameRequests((reason) => reasons.push(reason)))
    uploads.offer(mesh(0.9))
    uploads.offer(mesh(0.9))
    drain()
    expect(reasons).toEqual(['geometry-uploads'])
    drain()
    expect(reasons).toHaveLength(1)
  })

  test('do nothing with a renderer whose internals are unknown', () => {
    const scene = new Scene()
    attachGeometryUploads(scene, {})
    const uploads = geometryUploads(scene)!
    uploads.offer(mesh(0.1))
    expect(uploads.pending).toBe(0)
    expect(() => uploads.upload(mesh(0.1))).not.toThrow()
  })
})

function tower() {
  const setting = setup()
  const { scene, frame } = setting
  const level = new Group()
  level.userData.kind = 'level'
  level.userData.pascalId = 'L0'
  const material = new MeshStandardMaterial()
  for (let i = 0; i < 20; i++) {
    const wall = new Mesh(new BoxGeometry(1, 1 + i, 1, 24, 24, 24), material)
    wall.position.x = i * 2
    level.add(wall)
  }
  const sun = new DirectionalLight(0xffffff, 2)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  scene.add(level, sun)
  const baked = StaticRenderScene.create(true)!
  cleanup.push(() => baked.dispose())
  const guard = {
    nodesRef: level as object,
    geometryRevision: 1,
    hasDirtyNodes: false,
    interactiveBypass: false,
    sectionActive: false,
    walkthroughMode: false,
    shadowOnlyLevels: new Set<Group>(),
  }
  const draw = (walking: boolean, spent = 0) => {
    let drawsBake = false
    const bytes = frame(() => {
      drawsBake = baked.prepare(scene, {
        presented: true,
        hasDirtyHydration: false,
        bypass: false,
        moving: walking,
        walkActive: walking,
        shadowsEnabled: true,
        guard,
      })
    }, spent)
    return { bytes, drawsBake }
  }
  return { ...setting, baked, draw, guard, sun }
}

test('a bake made at rest trickles onto the GPU within budget and activates without fallback', () => {
  const { renderer, uploads, baked, draw } = tower()
  const copied = Array.from({ length: 10 }, () => draw(false).bytes)
  expect(Math.max(...copied)).toBeLessThanOrEqual(2 * MIB)
  expect(copied.filter(Boolean).length).toBeGreaterThan(1)
  expect(baked.getStats().outputMergedMeshes).toBeGreaterThan(0)
  expect(uploads.pending).toBe(0)
  expect(draw(true)).toEqual({ bytes: 0, drawsBake: true })
  expect(baked.getStats().lastFallbackReason).toBeNull()
  baked.dispose()
  expect(renderer.resident.size).toBe(0)
})

test('a bake during movement still draws immediately without falling back to unbaked live draws', () => {
  const { uploads, baked, draw } = tower()
  const first = draw(true)
  expect(first.drawsBake).toBe(true)
  expect(baked.getStats()).toMatchObject({ bakes: 1, lastFallbackReason: null })
  let steps = 0
  while (uploads.pending > 0 && steps < 50) {
    expect(draw(true).drawsBake).toBe(true)
    steps++
  }
  expect(uploads.pending).toBe(0)
})

test('an edit rebakes and renews shadows without falling back to unbaked live draws', () => {
  const { baked, draw, guard, sun } = tower()
  const render = () => {
    const { drawsBake } = draw(true)
    const asked = sun.shadow.needsUpdate
    const submissions = shadowSubmissions([sun])
    sun.shadow.needsUpdate = false
    advanceShadowFrame([sun], true, true, submissions)
    return { drawsBake, asked }
  }
  expect(render()).toEqual({ drawsBake: true, asked: true })
  expect(render()).toEqual({ drawsBake: true, asked: false })
  guard.nodesRef = new Group()
  expect(render()).toEqual({ drawsBake: true, asked: true })
  expect(baked.getStats().lastFallbackReason).toBeNull()
})
