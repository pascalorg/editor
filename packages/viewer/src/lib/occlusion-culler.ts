import {
  isCaptureSessionOn,
  sceneRegistry,
  useDrawnOverrides,
  useInteractive,
} from '@pascal-app/core'
import * as THREE from 'three'
import { reduceOcclusionDepth } from './daylight/occlusion-depth'
import { onlyCullingHooks, trackCullingHooks } from './layer-pass'
import { BATCHED_LAYER, SCENE_LAYER } from './layers'
import { timeSpan } from './perf-tracks'
import { isSetAsideForRender } from './scene-matrices'
import { heldReasons } from './scene-visibility'
import { lod0Locked } from './visual-lod'

/**
 * CPU occlusion culling for baked artifacts. Each time the eye moves, the building's big opaque
 * surfaces (walls, slabs, roofs, ceilings) are rasterized into a small depth image from the
 * camera; every drawn mesh whose box lies wholly behind that image is left out of the color
 * passes for that render. A level's floor then hides the furniture, walls and windows of the
 * levels under it, and a facade hides the rooms behind it, for a few milliseconds of CPU
 * instead of hundreds of draw encodes.
 *
 * The result is exact for the frame it is computed in (no readback, no one-frame lag, so
 * nothing pops in late), and conservative: the occluder image is eroded by a pixel so a gap
 * narrower than a pixel never hides what shows through it, a box is rasterized a little larger
 * than it is, and a box that crosses the near plane is always drawn. Culled meshes keep casting
 * shadows, so the sun's cached map never changes because of the eye.
 *
 * Only renders through the camera it was computed for are culled: the sun's shadow map and
 * captures from other cameras see everything.
 */

const OCCLUDER_KINDS = new Set(['wall', 'slab', 'roof', 'roof-segment', 'ceiling', 'column'])
const WIDTH = 256
/** An occluder must be this much nearer than a box (m) to hide it: slabs and walls are thin. */
const DEPTH_MARGIN = 0.02
/** Mesh lists are re-read this often (s), for meshes added or rebuilt after the culler starts. */
const REFRESH_INTERVAL = 1
/** How far outside its edges (px) a box's face still counts as covering a pixel. */
const BOX_DILATION = 0.75
/** Rounding allowance (px) at an occluder triangle's edges. */
const EDGE_SLACK = 1e-4
/** Occluder triangles smaller than this (m²) are trim and moulding: not worth rasterizing. */
const MIN_TRIANGLE_AREA = 0.01
/** Occluders narrower than this on screen (px of the depth image) hide next to nothing. */
const MIN_OCCLUDER_RADIUS = 1.5
/** Cap per-mesh CPU software rasterization cost (merged batches stay below multi-ms spikes). */
const MAX_OCCLUDER_TRIANGLES = 2000

type OccluderShape = {
  position: THREE.BufferGeometry['attributes']['position'] | undefined
  index: THREE.BufferGeometry['index']
  positionVersion: number
  indexVersion: number
  positions: Float32Array
  /** Vertex indices of the triangles worth rasterizing. */
  triangles: Uint32Array
}

type Occluder = OccluderShape & {
  mesh: THREE.Mesh
  geometry: THREE.BufferGeometry
}

export type OcclusionStats = {
  occluders: number
  triangles: number
  projectedVertices: number
  tested: number
  culled: number
  ms: number
}

export type OcclusionCuller = {
  /** Computes which drawn meshes the camera can't see. Returns the culled meshes. */
  cull(camera: THREE.Camera): ReadonlySet<THREE.Mesh>
  /** Whether a mesh moved, appeared or vanished since the last call. */
  changed(): boolean
  readonly stats: OcclusionStats
  dispose(): void
}

type Extras = { kind?: string; pascalId?: string }

/** The 12 triangles of a box, as corner indices (bit 0: x, bit 1: y, bit 2: z), wound outward. */
const BOX_TRIANGLES = [
  0, 2, 3, 0, 3, 1, 4, 5, 7, 4, 7, 6, 0, 1, 5, 0, 5, 4, 2, 6, 7, 2, 7, 3, 0, 4, 6, 0, 6, 2, 1, 3, 7,
  1, 7, 5,
]

export function createOcclusionCuller(root: THREE.Object3D): OcclusionCuller {
  let occluders: Occluder[] = []
  let occludees: THREE.Mesh[] = []
  let listedAt = Number.NEGATIVE_INFINITY
  const shapes = new WeakMap<THREE.BufferGeometry, OccluderShape>()
  const culled = new Set<THREE.Mesh>()
  const stats: OcclusionStats = {
    occluders: 0,
    triangles: 0,
    projectedVertices: 0,
    tested: 0,
    culled: 0,
    ms: 0,
  }

  let width = WIDTH
  let height = 0
  /** Nearest occluder depth key per pixel (−∞: nothing), then the eroded distances tested. */
  let depth = new Float32Array(0)
  let eroded = new Float32Array(0)
  /** Farthest eroded distance per 2ⁿ×2ⁿ block, n = 1, 2, … */
  let pyramid: { w: number; h: number; data: Float32Array }[] = []
  /** An occluder's vertices in view space, then on screen (x, y, depth key). */
  let scratch = new Float32Array(0)
  let screen = new Float64Array(0)

  const view = new THREE.Matrix4()
  const modelView = new THREE.Matrix4()
  const viewProjection = new THREE.Matrix4()
  const frustum = new THREE.Frustum()
  const sphere = new THREE.Sphere()
  let perspective = true
  let near = 0.1
  let p: number[] = []
  /** Screen x, y and depth key for up to 4 clipped vertices, and for a box's 8 corners. */
  const polygon = new Float64Array(12)
  const corners = new Float64Array(24)
  /** Set by the box test's rasterizer when a box pixel is not hidden. */
  let seen = false
  let lastSignature = Number.NaN
  /**
   * Whether an object and its ancestors are visible, memoized for one pass. A subtree set aside
   * for this render (`renderWithSceneMatrices`: nothing in it draws itself, e.g. merged
   * originals) still counts as shown: its walls and slabs still occlude.
   */
  const shownCache = new Map<THREE.Object3D, boolean>()
  const shown = (object: THREE.Object3D): boolean => {
    let value = shownCache.get(object)
    if (value === undefined) {
      value =
        (object.visible || isSetAsideForRender(object)) &&
        (object.parent ? shown(object.parent) : true)
      shownCache.set(object, value)
    }
    return value
  }
  /**
   * Whether the camera draws `mesh` now. An occluder may be a merged original: its batch draws
   * it, unless the level display holds it back (solo's shadow-only, isolation).
   */
  const drawn = (mesh: THREE.Mesh, occluder: boolean) => {
    // Exact inspection can isolate thousands of original meshes. Check
    // cheap layer bits before walking and memoizing their ancestor chains.
    if (mesh.layers.isEnabled(SCENE_LAYER)) return shown(mesh)
    if (!occluder || !mesh.layers.isEnabled(BATCHED_LAYER)) return false
    const reasons = heldReasons(mesh)
    if (reasons) for (const reason of reasons) if (reason !== 'batched') return false
    return shown(mesh)
  }

  function list() {
    occluders.length = 0
    occludees.length = 0
    const liveKinds = new WeakMap<THREE.Object3D, string>()
    for (const kind of OCCLUDER_KINDS) {
      const ids = sceneRegistry.byType[kind]
      if (!ids) continue
      for (const id of ids) {
        const obj = sceneRegistry.nodes.get(id)
        if (obj) liveKinds.set(obj, kind)
      }
    }
    root.traverse((object) => {
      const mesh = object as THREE.Mesh
      if (!mesh.isMesh || (mesh as THREE.SkinnedMesh).isSkinnedMesh) return
      const batchedMesh = isBatchMesh(mesh)
      const bounds = boundsOf(mesh)
      const occluder =
        !batchedMesh &&
        !mesh.userData.glbBatch &&
        !mesh.userData.nodeBatch &&
        OCCLUDER_KINDS.has(kindOf(mesh, liveKinds) ?? '') &&
        opaque(mesh)
      if (occluder && bounds) {
        const geometry = mesh.geometry
        let shape = shapes.get(geometry)
        const positionVersion = attributeVersion(geometry)
        const indexVersion = geometry.index?.version ?? -1
        if (
          !shape ||
          shape.position !== geometry.attributes.position ||
          shape.index !== geometry.index ||
          shape.positionVersion !== positionVersion ||
          shape.indexVersion !== indexVersion
        ) {
          const data = occluderShape(geometry)
          shape = data
            ? {
                ...data,
                position: geometry.attributes.position,
                index: geometry.index,
                positionVersion,
                indexVersion,
              }
            : undefined
          if (shape) shapes.set(geometry, shape)
        }
        if (shape) occluders.push({ mesh, geometry, ...shape })
      }
      // A merged original is drawn by its batch, never itself.
      if (!occluder && mesh.layers.isEnabled(BATCHED_LAYER) && !mesh.layers.isEnabled(SCENE_LAYER))
        return
      if (mesh.frustumCulled === false || mesh.userData.occlusionExempt === true) return
      if (!bounds) return
      occludees.push(mesh)
    })
  }

  function resize(camera: THREE.Camera) {
    const h = Math.max(32, Math.min(WIDTH, Math.round(WIDTH / aspectOf(camera))))
    if (h === height) return
    width = WIDTH
    height = h
    depth = new Float32Array(width * height)
    eroded = new Float32Array(width * height)
    pyramid = []
    let w = width
    let hh = height
    while (w > 1 || hh > 1) {
      w = Math.max(1, Math.ceil(w / 2))
      hh = Math.max(1, Math.ceil(hh / 2))
      pyramid.push({ w, h: hh, data: new Float32Array(w * hh) })
    }
  }

  function cull(camera: THREE.Camera): ReadonlySet<THREE.Mesh> {
    const start = performance.now()
    if (start / 1000 - listedAt >= REFRESH_INTERVAL) {
      list()
      listedAt = start / 1000
    }
    resize(camera)
    culled.clear()
    perspective = (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true
    near = Math.max(1e-3, (camera as THREE.PerspectiveCamera).near ?? 0.1)
    view.copy(camera.matrixWorldInverse)
    viewProjection.multiplyMatrices(camera.projectionMatrix, view)
    if (
      !viewProjection.elements.every(Number.isFinite) ||
      !Number.isFinite(near) ||
      viewProjection.determinant() === 0
    )
      return culled
    frustum.setFromProjectionMatrix(viewProjection, camera.coordinateSystem, camera.reversedDepth)
    p = camera.projectionMatrix.elements

    // 1. Occluders → nearest depth key per pixel.
    shownCache.clear()
    depth.fill(Number.NEGATIVE_INFINITY)
    let occluderCount = 0
    let triangles = 0
    let projectedVertices = 0
    // Pixels per metre at unit distance (perspective) or anywhere (orthographic).
    const pixelsPerMetre = (p[5]! * height) / 2
    for (const occluder of occluders) {
      const mesh = occluder.mesh
      if (
        !drawn(mesh, true) ||
        !opaque(mesh) ||
        mesh.geometry !== occluder.geometry ||
        mesh.geometry.attributes.position !== occluder.position ||
        mesh.geometry.index !== occluder.index ||
        attributeVersion(mesh.geometry) !== occluder.positionVersion ||
        (mesh.geometry.index?.version ?? -1) !== occluder.indexVersion ||
        !underRoot(mesh, root) ||
        !camera.layers.isEnabled(SCENE_LAYER)
      )
        continue
      const b = boundsOf(mesh)
      if (!b) continue
      sphere.copy(b.sphere).applyMatrix4(mesh.matrixWorld)
      if (!frustum.intersectsSphere(sphere)) continue
      sphere.center.applyMatrix4(view)
      const distance = Math.max(near, -sphere.center.z - sphere.radius)
      const radius = (sphere.radius * pixelsPerMetre) / (perspective ? distance : 1)
      if (radius < MIN_OCCLUDER_RADIUS) continue
      occluderCount++
      modelView.multiplyMatrices(view, mesh.matrixWorld)
      const m = modelView.elements
      const positions = occluder.positions
      const vertexCount = positions.length / 3
      projectedVertices += vertexCount
      if (scratch.length < vertexCount * 3) {
        scratch = new Float32Array(vertexCount * 6)
        screen = new Float64Array(vertexCount * 6)
      }
      for (let i = 0; i < vertexCount; i++) {
        const x = positions[i * 3]!
        const y = positions[i * 3 + 1]!
        const z = positions[i * 3 + 2]!
        const vx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!
        const vy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!
        const vz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!
        scratch[i * 3] = vx
        scratch[i * 3 + 1] = vy
        scratch[i * 3 + 2] = vz
        if (-vz >= near) project(vx, vy, vz, screen, i * 3)
      }
      const list = occluder.triangles
      // A mirrored transform flips which side faces the camera.
      const cullSide =
        mesh.material.side === THREE.DoubleSide ? 0 : modelView.determinant() < 0 ? -1 : 1
      for (let t = 0; t < list.length; t += 3) {
        const a = list[t]! * 3
        const b = list[t + 1]! * 3
        const c = list[t + 2]! * 3
        triangles++
        if (-scratch[a + 2]! >= near && -scratch[b + 2]! >= near && -scratch[c + 2]! >= near)
          fill(screen, a, b, c, cullSide)
        else occluderTriangle(a, b, c, cullSide)
      }
    }

    // 2. Keys → distances, eroded by a pixel (each pixel takes its farthest neighbour), then the
    // max pyramid.
    for (let i = 0; i < depth.length; i++) {
      const key = depth[i]!
      depth[i] =
        key === Number.NEGATIVE_INFINITY ? Number.POSITIVE_INFINITY : perspective ? 1 / key : -key
    }
    // The farthest of nine distances is the farthest of three row maxima.
    // Both passes use the existing buffers and replicate the boundary pixels.
    for (let row = 0; row < depth.length; row += width) {
      const end = row + width - 1
      eroded[row] = Math.max(depth[row]!, depth[row + 1]!)
      for (let i = row + 1; i < end; i++) {
        eroded[i] = Math.max(depth[i - 1]!, depth[i]!, depth[i + 1]!)
      }
      eroded[end] = Math.max(depth[end - 1]!, depth[end]!)
    }
    for (let y = 0; y < height; y++) {
      const up = Math.max(0, y - 1) * width
      const row = y * width
      const down = Math.min(height - 1, y + 1) * width
      for (let x = 0; x < width; x++) {
        depth[row + x] = Math.max(eroded[up + x]!, eroded[row + x]!, eroded[down + x]!)
      }
    }
    const scratchDepth = eroded
    eroded = depth
    depth = scratchDepth
    let source: { w: number; h: number; data: Float32Array } = {
      w: width,
      h: height,
      data: eroded,
    }
    for (const level of pyramid) {
      for (let y = 0; y < level.h; y++) {
        const y0 = y * 2 * source.w
        const y1 = Math.min(source.h - 1, y * 2 + 1) * source.w
        for (let x = 0; x < level.w; x++) {
          const x0 = x * 2
          const x1 = Math.min(source.w - 1, x0 + 1)
          level.data[y * level.w + x] = reduceOcclusionDepth(
            source.data[y0 + x0]!,
            source.data[y0 + x1]!,
            source.data[y1 + x0]!,
            source.data[y1 + x1]!,
            false,
          )
        }
      }
      source = level
    }

    // 3. Each drawn mesh's box against the image.
    let tested = 0
    if (occluderCount > 0) {
      for (const mesh of occludees) {
        if (!drawn(mesh, false)) continue
        const b = boundsOf(mesh)
        if (!b) continue
        sphere.copy(b.sphere).applyMatrix4(mesh.matrixWorld)
        if (!frustum.intersectsSphere(sphere)) continue
        tested++
        if (boxHidden(mesh, b.box)) culled.add(mesh)
      }
    }

    stats.occluders = occluderCount
    stats.triangles = triangles
    stats.projectedVertices = projectedVertices
    stats.tested = tested
    stats.culled = culled.size
    stats.ms = performance.now() - start
    return culled
  }

  /** View-space point → screen x, y (pixels, y down) and a screen-linear depth key. */
  function project(vx: number, vy: number, vz: number, out: Float64Array, o: number) {
    const cx = p[0]! * vx + p[4]! * vy + p[8]! * vz + p[12]!
    const cy = p[1]! * vx + p[5]! * vy + p[9]! * vz + p[13]!
    const cw = p[3]! * vx + p[7]! * vy + p[11]! * vz + p[15]!
    out[o] = ((cx / cw) * 0.5 + 0.5) * width
    out[o + 1] = (0.5 - (cy / cw) * 0.5) * height
    // Bigger is nearer: 1/distance (linear across the screen in perspective), or −distance.
    out[o + 2] = perspective ? 1 / -vz : vz
  }

  /** Clips one occluder triangle (view space, in `scratch`) at the near plane and rasterizes it. */
  function occluderTriangle(ia: number, ib: number, ic: number, cullSide: number) {
    const da = -scratch[ia + 2]! - near
    const db = -scratch[ib + 2]! - near
    const dc = -scratch[ic + 2]! - near
    if (da < 0 && db < 0 && dc < 0) return
    let n = 0
    for (let k = 0; k < 3; k++) {
      const i0 = k === 0 ? ia : k === 1 ? ib : ic
      const i1 = k === 0 ? ib : k === 1 ? ic : ia
      const d0 = k === 0 ? da : k === 1 ? db : dc
      const d1 = k === 0 ? db : k === 1 ? dc : da
      if (d0 >= 0) {
        project(scratch[i0]!, scratch[i0 + 1]!, scratch[i0 + 2]!, polygon, n * 3)
        n++
      }
      if (d0 >= 0 !== d1 >= 0) {
        const t = d0 / (d0 - d1)
        project(
          scratch[i0]! + (scratch[i1]! - scratch[i0]!) * t,
          scratch[i0 + 1]! + (scratch[i1 + 1]! - scratch[i0 + 1]!) * t,
          scratch[i0 + 2]! + (scratch[i1 + 2]! - scratch[i0 + 2]!) * t,
          polygon,
          n * 3,
        )
        n++
      }
    }
    for (let k = 1; k + 1 < n; k++) fill(polygon, 0, k * 3, (k + 1) * 3, cullSide)
  }

  /**
   * Rasterizes an occluder's screen triangle: pixel centres inside it keep the nearer depth key.
   * Row by row over the triangle's span, the key stepped across it.
   * `cullSide`: 0 draws both sides, 1 skips back faces, -1 front faces (mirrored).
   */
  function fill(v: Float64Array, a: number, b: number, c: number, cullSide: number) {
    const ax = v[a]!
    const ay = v[a + 1]!
    const bx = v[b]!
    const by = v[b + 1]!
    const cx = v[c]!
    const cy = v[c + 1]!
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
    if (area === 0 || !Number.isFinite(area)) return
    // Screen y points down, so a front (counter-clockwise) face has a negative area here.
    if (cullSide !== 0 && area > 0 === cullSide > 0) return
    const minX = Math.max(0, Math.round(Math.min(ax, bx, cx)))
    const maxX = Math.min(width - 1, Math.round(Math.max(ax, bx, cx)) - 1)
    const minY = Math.max(0, Math.round(Math.min(ay, by, cy)))
    const maxY = Math.min(height - 1, Math.round(Math.max(ay, by, cy)) - 1)
    if (minX > maxX || minY > maxY) return
    const sign = area > 0 ? 1 : -1
    const e0x = (by - cy) * sign
    const e0y = (cx - bx) * sign
    const e1x = (cy - ay) * sign
    const e1y = (ax - cx) * sign
    const e2x = (ay - by) * sign
    const e2y = (bx - ax) * sign
    const inv = 1 / (area * sign)
    const ka = v[a + 2]!
    const kb = v[b + 2]!
    const kc = v[c + 2]!
    const step = (e0x * ka + e1x * kb + e2x * kc) * inv
    const px = minX + 0.5
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5
      const w0 = e0x * (px - bx) + e0y * (py - by)
      const w1 = e1x * (px - cx) + e1y * (py - cy)
      const w2 = e2x * (px - ax) + e2y * (py - ay)
      // The run of pixel centres where all three edge functions are non-negative, give or take
      // rounding: a centre on the edge two triangles share must not be left out by both.
      let lo = 0
      let hi = maxX - minX
      if (e0x > 0) lo = Math.max(lo, Math.ceil(-w0 / e0x - EDGE_SLACK))
      else if (e0x < 0) hi = Math.min(hi, Math.floor(w0 / -e0x + EDGE_SLACK))
      else if (w0 < 0) continue
      if (e1x > 0) lo = Math.max(lo, Math.ceil(-w1 / e1x - EDGE_SLACK))
      else if (e1x < 0) hi = Math.min(hi, Math.floor(w1 / -e1x + EDGE_SLACK))
      else if (w1 < 0) continue
      if (e2x > 0) lo = Math.max(lo, Math.ceil(-w2 / e2x - EDGE_SLACK))
      else if (e2x < 0) hi = Math.min(hi, Math.floor(w2 / -e2x + EDGE_SLACK))
      else if (w2 < 0) continue
      if (lo > hi) continue
      let key = (w0 * ka + w1 * kb + w2 * kc) * inv + step * lo
      const row = y * width + minX
      for (let x = lo; x <= hi; x++) {
        if (key > depth[row + x]!) depth[row + x] = key
        key += step
      }
    }
  }

  /**
   * Tests a box's screen triangle: pixels within {@link BOX_DILATION} of it are checked against
   * the eroded image, and `seen` is set at the first one not hidden.
   * `cullSide`: 1 skips back faces, -1 front faces (mirrored).
   */
  function raster(
    v: Float64Array,
    a: number,
    b: number,
    c: number,
    cullSide: number,
    test: boolean,
  ) {
    const ax = v[a]!
    const ay = v[a + 1]!
    const bx = v[b]!
    const by = v[b + 1]!
    const cx = v[c]!
    const cy = v[c + 1]!
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
    if (area === 0 || !Number.isFinite(area)) return
    // Screen y points down, so a front (counter-clockwise) face has a negative area here.
    if (cullSide !== 0 && area > 0 === cullSide > 0) return
    const pad = test ? BOX_DILATION + 1 : 0
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx) - pad))
    const maxX = Math.min(width - 1, Math.ceil(Math.max(ax, bx, cx) + pad))
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy) - pad))
    const maxY = Math.min(height - 1, Math.ceil(Math.max(ay, by, cy) + pad))
    if (minX > maxX || minY > maxY) return
    const sign = area > 0 ? 1 : -1
    // Edge functions, positive inside and summing to |area|: each is its vertex's weight.
    const e0x = (by - cy) * sign
    const e0y = (cx - bx) * sign
    const e1x = (cy - ay) * sign
    const e1y = (ax - cx) * sign
    const e2x = (ay - by) * sign
    const e2y = (bx - ax) * sign
    // How far outside each edge a tested pixel may lie, in edge-function units.
    const s0 = test ? -BOX_DILATION * Math.hypot(e0x, e0y) : 0
    const s1 = test ? -BOX_DILATION * Math.hypot(e1x, e1y) : 0
    const s2 = test ? -BOX_DILATION * Math.hypot(e2x, e2y) : 0
    const inv = 1 / (area * sign)
    const ka = v[a + 2]!
    const kb = v[b + 2]!
    const kc = v[c + 2]!
    // A dilated pixel lies off the face: give it the face's nearest depth, not an extrapolation.
    const kNear = Math.max(ka, kb, kc)
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5
      const row = y * width
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5
        const w0 = e0x * (px - bx) + e0y * (py - by)
        const w1 = e1x * (px - cx) + e1y * (py - cy)
        const w2 = e2x * (px - ax) + e2y * (py - ay)
        if (w0 < s0 || w1 < s1 || w2 < s2) continue
        const inside = w0 >= 0 && w1 >= 0 && w2 >= 0
        const key = inside ? (w0 * ka + w1 * kb + w2 * kc) * inv : kNear
        const d = perspective ? 1 / key : -key
        if (test && !(eroded[row + x]! < d - DEPTH_MARGIN)) {
          seen = true
          return
        }
      }
    }
  }

  function boxHidden(mesh: THREE.Mesh, box: THREE.Box3): boolean {
    const e = mesh.matrixWorld.elements
    const v = view.elements
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    let nearest = Number.POSITIVE_INFINITY
    for (let k = 0; k < 8; k++) {
      const x = k & 1 ? box.max.x : box.min.x
      const y = k & 2 ? box.max.y : box.min.y
      const z = k & 4 ? box.max.z : box.min.z
      const wx = e[0]! * x + e[4]! * y + e[8]! * z + e[12]!
      const wy = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!
      const wz = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!
      const vx = v[0]! * wx + v[4]! * wy + v[8]! * wz + v[12]!
      const vy = v[1]! * wx + v[5]! * wy + v[9]! * wz + v[13]!
      const vz = v[2]! * wx + v[6]! * wy + v[10]! * wz + v[14]!
      if (!Number.isFinite(vx + vy + vz) || -vz < near) return false
      project(vx, vy, vz, corners, k * 3)
      const sx = corners[k * 3]!
      const sy = corners[k * 3 + 1]!
      if (!Number.isFinite(sx + sy)) return false
      if (sx < minX) minX = sx
      if (sx > maxX) maxX = sx
      if (sy < minY) minY = sy
      if (sy > maxY) maxY = sy
      if (-vz < nearest) nearest = -vz
    }
    // Wholly off screen: the frustum test already drops it.
    if (maxX < 0 || maxY < 0 || minX >= width || minY >= height) return false
    const x0 = Math.max(0, Math.floor(minX) - 1)
    const y0 = Math.max(0, Math.floor(minY) - 1)
    const x1 = Math.min(width - 1, Math.ceil(maxX) + 1)
    const y1 = Math.min(height - 1, Math.ceil(maxY) + 1)

    // Quick: the farthest occluder over the box's screen rectangle is nearer than its nearest
    // corner. Read from the pyramid level where the rectangle spans a few texels.
    const span = Math.max(x1 - x0 + 1, y1 - y0 + 1)
    const level = Math.min(pyramid.length, Math.max(0, Math.ceil(Math.log2(span / 4))))
    const data = level === 0 ? eroded : pyramid[level - 1]!.data
    const lw = level === 0 ? width : pyramid[level - 1]!.w
    const limit = nearest - DEPTH_MARGIN
    let quick = true
    for (let y = y0 >> level; quick && y <= y1 >> level; y++) {
      for (let x = x0 >> level; x <= x1 >> level; x++) {
        if (!(data[y * lw + x]! < limit)) {
          quick = false
          break
        }
      }
    }
    if (quick) return true

    // Exact: the box's faces, pixel by pixel, each against the occluder in front of it.
    // Faces turned away lie behind ones that face the eye, so only those are drawn.
    seen = false
    const mirrored = mesh.matrixWorld.determinant() < 0
    for (let t = 0; t < BOX_TRIANGLES.length && !seen; t += 3) {
      raster(
        corners,
        BOX_TRIANGLES[t]! * 3,
        BOX_TRIANGLES[t + 1]! * 3,
        BOX_TRIANGLES[t + 2]! * 3,
        mirrored ? -1 : 1,
        true,
      )
    }
    return !seen
  }

  /** A number that changes when any listed mesh moves or is shown or hidden. */
  function signature() {
    shownCache.clear()
    let h = 0
    // Opacity can change without a transform or visibility change.
    for (const { mesh } of occluders) {
      if (opaque(mesh)) h += (mesh.id + 1) * (mesh.material.side + 1)
    }
    for (let i = 0; i < occludees.length; i++) {
      const mesh = occludees[i]!
      if (!drawn(mesh, true)) continue
      const e = mesh.matrixWorld.elements
      h +=
        ((i % 89) + 1) *
        (e[0]! + e[2]! * 3 + e[5]! * 5 + e[10]! * 7 + e[12]! * 11 + e[13]! * 13 + e[14]! * 17 + 0.5)
    }
    return h
  }

  return {
    cull,
    changed() {
      const next = signature()
      const changed = next !== lastSignature
      lastSignature = next
      return changed
    },
    stats,
    dispose() {
      occluders = []
      occludees = []
      culled.clear()
    },
  }
}

/** The part of three's drawing pipeline (`renderer.drawingPipeline`) the culler hooks into. */
export type CullingPipeline = { isCulled(object: THREE.Object3D, camera: THREE.Camera): boolean }

/**
 * Culls `culler`'s meshes from the renders of `scene` through the camera `getCamera` returns:
 * recomputed for the current pass, and answered through the drawing
 * pipeline's own culling test while such a render collects its draws. Nothing about the meshes
 * changes, so other cameras (the sun's shadow, captures) see them all.
 */
export function attachOcclusionCuller({
  scene,
  pipeline,
  culler,
  getCamera,
  isEnabled = () => true,
}: {
  scene: THREE.Scene
  pipeline: CullingPipeline
  culler: OcclusionCuller
  getCamera: () => THREE.Camera
  isEnabled?: () => boolean
}): () => void {
  const previousBefore = scene.onBeforeRender
  const previousAfter = scene.onAfterRender
  const ownCulled = Object.hasOwn(pipeline, 'isCulled')
  const previousCulled = pipeline.isCulled
  let lastCamera: THREE.Camera | undefined
  let lastDoors: unknown
  let lastOverrides: unknown
  let lastFrame: number | undefined
  let lastRevision = -1
  const lens = new Float64Array(LENS_SIZE)
  const lastLens = new Float64Array(LENS_SIZE)
  const currentEye = new THREE.Vector3()
  const currentRotation = new THREE.Quaternion()
  const eye = new THREE.Vector3()
  const rotation = new THREE.Quaternion()
  let previous = new Set<THREE.Mesh>()
  const culled = new Set<THREE.Object3D>()
  let active: THREE.Camera | null = null

  const filtersOnly = onlyCullingHooks(scene)
  scene.onBeforeRender = function (...args) {
    previousBefore.apply(this, args)
    const camera = args[2]
    if (camera !== getCamera()) return
    if (!camera.layers.isEnabled(SCENE_LAYER)) return
    active = null
    if (
      !isEnabled() ||
      isCaptureSessionOn() ||
      lod0Locked() ||
      (camera as THREE.ArrayCamera).isArrayCamera
    ) {
      previous.clear()
      culled.clear()
      lastCamera = undefined
      return
    }
    const doors = useInteractive.getState()
    const overrides = useDrawnOverrides.getState().overrides
    const frame = (args[0] as unknown as { info?: { frame?: number } } | null)?.info?.frame
    const sameFrame = frame !== undefined && frame === lastFrame
    currentEye.setFromMatrixPosition(camera.matrixWorld)
    currentRotation.setFromRotationMatrix(camera.matrixWorld)
    readLens(camera, lens)
    if (
      camera !== lastCamera ||
      sceneRegistry.revision !== lastRevision ||
      !sameLens(lens, lastLens) ||
      doors !== lastDoors ||
      overrides !== lastOverrides ||
      eye.distanceToSquared(currentEye) > 16 ||
      rotation.angleTo(currentRotation) > Math.PI / 4 ||
      (frame !== undefined &&
        lastFrame !== undefined &&
        (frame > lastFrame + 1 || frame < lastFrame))
    ) {
      previous.clear()
      culled.clear()
    }
    // Never use a previous image as the sole proof, even with a stationary eye: an aperture
    // can open or the occluder's alpha material can change between consecutive draws.
    const current = timeSpan('occlusion-cull', () => culler.cull(camera))
    if (sameFrame) {
      for (const mesh of culled) if (!current.has(mesh as THREE.Mesh)) culled.delete(mesh)
      for (const mesh of previous) if (!current.has(mesh)) previous.delete(mesh)
    } else {
      culled.clear()
      for (const mesh of current) if (previous.has(mesh)) culled.add(mesh)
      previous = new Set(current)
    }
    lastFrame = frame
    lastCamera = camera
    lastDoors = doors
    lastOverrides = overrides
    lastRevision = sceneRegistry.revision
    lastLens.set(lens)
    eye.copy(currentEye)
    rotation.copy(currentRotation)
    active = camera
  }
  scene.onAfterRender = function (...args) {
    if (active === args[2]) active = null
    previousAfter.apply(this, args)
  }
  const forgetHooks = filtersOnly ? trackCullingHooks(scene) : undefined
  pipeline.isCulled = function (object, camera) {
    if (camera === active && culled.has(object)) return true
    return previousCulled.call(this, object, camera)
  }

  return () => {
    forgetHooks?.()
    scene.onBeforeRender = previousBefore
    scene.onAfterRender = previousAfter
    if (ownCulled) pipeline.isCulled = previousCulled
    else delete (pipeline as Partial<CullingPipeline>).isCulled
  }
}

const LENS_SIZE = 7

/** The lens settings, not the projection matrix: temporal AA jitters that every frame. */
function readLens(camera: THREE.Camera, out: Float64Array) {
  const c = camera as THREE.PerspectiveCamera & THREE.OrthographicCamera
  out[0] = c.isPerspectiveCamera ? c.fov : c.left
  out[1] = c.isPerspectiveCamera ? c.aspect : c.right
  out[2] = c.isPerspectiveCamera ? 0 : c.top
  out[3] = c.isPerspectiveCamera ? 0 : c.bottom
  out[4] = c.near
  out[5] = c.far
  out[6] = c.zoom
}

function sameLens(a: Float64Array, b: Float64Array) {
  for (let i = 0; i < LENS_SIZE; i++) if (a[i] !== b[i]) return false
  return true
}

function attributeVersion(geometry: THREE.BufferGeometry) {
  const pos = geometry.attributes.position
  return pos ? ('data' in pos ? pos.data.version : pos.version) : -1
}

function underRoot(mesh: THREE.Mesh, root: THREE.Object3D) {
  let found = false
  for (let obj: THREE.Object3D | null = mesh; obj; obj = obj.parent) {
    if (obj === root) found = true
    if ('isClippingGroup' in obj && 'enabled' in obj && obj.enabled) return false
  }
  return found
}

/** An occluder's vertices and the triangles of it big enough to rasterize. */
function occluderShape(
  geometry: THREE.BufferGeometry,
): { positions: Float32Array; triangles: Uint32Array } | null {
  const attribute = geometry.getAttribute('position')
  if (!attribute) return null
  const index = geometry.index
  const count = index ? index.count : attribute.count
  if (count / 3 > MAX_OCCLUDER_TRIANGLES * 2) return null
  const positions = new Float32Array(attribute.count * 3)
  for (let i = 0; i < attribute.count; i++) {
    positions[i * 3] = attribute.getX(i)
    positions[i * 3 + 1] = attribute.getY(i)
    positions[i * 3 + 2] = attribute.getZ(i)
  }
  const kept: number[] = []
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  for (let t = 0; t + 2 < count; t += 3) {
    const ia = index ? index.getX(t) : t
    const ib = index ? index.getX(t + 1) : t + 1
    const ic = index ? index.getX(t + 2) : t + 2
    a.fromArray(positions, ia * 3)
    b.fromArray(positions, ib * 3).sub(a)
    c.fromArray(positions, ic * 3).sub(a)
    if (b.cross(c).length() / 2 >= MIN_TRIANGLE_AREA) kept.push(ia, ib, ic)
  }
  if (kept.length === 0 || kept.length / 3 > MAX_OCCLUDER_TRIANGLES) return null
  const triangles = new Uint32Array(kept)
  // A box has separate render vertices at the same position for different
  // normals and UVs. Share only bit-identical positions in the CPU depth copy.
  const remap = new Uint32Array(attribute.count)
  for (const i of triangles) remap[i] = 1
  const bits = new Uint32Array(positions.buffer)
  const slots = new Uint32Array(
    2 ** Math.ceil(Math.log2(2 * Math.min(attribute.count, triangles.length))),
  )
  const mask = slots.length - 1
  let next = 0
  for (let i = 0; i < attribute.count; i++) {
    if (!remap[i]) continue
    const x = bits[3 * i]!,
      y = bits[3 * i + 1]!,
      z = bits[3 * i + 2]!
    const hash = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)
    let slot = (hash ^ (hash >>> 16)) & mask
    while (slots[slot]) {
      const j = (slots[slot]! - 1) * 3
      if (bits[j] === x && bits[j + 1] === y && bits[j + 2] === z) break
      slot = (slot + 1) & mask
    }
    if (slots[slot]) {
      remap[i] = slots[slot]! - 1
      continue
    }
    slots[slot] = next + 1
    remap[i] = next
    positions[3 * next] = positions[3 * i]!
    positions[3 * next + 1] = positions[3 * i + 1]!
    positions[3 * next + 2] = positions[3 * i + 2]!
    next++
  }
  for (let i = 0; i < triangles.length; i++) triangles[i] = remap[triangles[i]!]!
  return {
    positions: next === attribute.count ? positions : positions.slice(0, 3 * next),
    triangles,
  }
}

type BoundedBatch = THREE.Mesh & {
  isInstancedMesh?: boolean
  isBatchedMesh?: boolean
  boundingBox: THREE.Box3 | null
  boundingSphere: THREE.Sphere | null
  computeBoundingBox?: () => void
  computeBoundingSphere?: () => void
}

function isBatchMesh(mesh: THREE.Mesh): boolean {
  const b = mesh as BoundedBatch
  return Boolean(b.isInstancedMesh || b.isBatchedMesh)
}

function boundsOf(mesh: THREE.Mesh): { box: THREE.Box3; sphere: THREE.Sphere } | null {
  const b = mesh as BoundedBatch
  if (b.isInstancedMesh || b.isBatchedMesh) {
    if (b.boundingBox === null) b.computeBoundingBox?.()
    if (b.boundingSphere === null) b.computeBoundingSphere?.()
    const box = b.boundingBox
    const sphere = b.boundingSphere
    if (!box || !sphere || box.isEmpty() || !Number.isFinite(sphere.radius) || sphere.radius <= 0) {
      return null
    }
    return { box, sphere }
  }
  const geometry = mesh.geometry
  if (!geometry?.attributes?.position) return null
  if (geometry.boundingBox === null) geometry.computeBoundingBox()
  if (geometry.boundingSphere === null) geometry.computeBoundingSphere()
  const box = geometry.boundingBox
  const sphere = geometry.boundingSphere
  if (!box || !sphere || box.isEmpty() || !Number.isFinite(sphere.radius) || sphere.radius <= 0) {
    return null
  }
  return { box, sphere }
}

function kindOf(
  mesh: THREE.Object3D,
  liveKinds?: WeakMap<THREE.Object3D, string>,
): string | undefined {
  for (let x: THREE.Object3D | null = mesh; x; x = x.parent) {
    const extras = x.userData as Extras
    if (extras.pascalId && extras.kind !== 'level') return extras.kind
    const live = liveKinds?.get(x)
    if (live) return live
  }
  return undefined
}

// The depth rasterizer covers a whole mesh with one winding rule, so it
// cannot account for missing, transparent or differently sided groups.
function materialOpaque(material: THREE.Material | THREE.Material[] | undefined): boolean {
  if (!material || Array.isArray(material)) return false
  const m = material as THREE.MeshPhysicalMaterial
  if (m.transparent || m.opacity < 1 || m.transmission > 0 || m.alphaTest > 0) return false
  if (
    !m.visible ||
    m.wireframe ||
    m.alphaToCoverage ||
    ('vertexNode' in m && m.vertexNode) ||
    ('alphaTestNode' in m && m.alphaTestNode) ||
    m.userData?.isGlass ||
    m.userData?.isOpeningGlass ||
    m.alphaMap ||
    m.alphaHash ||
    m.displacementMap ||
    m.clippingPlanes?.length ||
    m.side === THREE.BackSide ||
    !m.depthWrite ||
    ('positionNode' in m && m.positionNode) ||
    ('opacityNode' in m && m.opacityNode) ||
    ('maskNode' in m && m.maskNode)
  )
    return false
  return true
}

function opaque(mesh: THREE.Mesh): mesh is THREE.Mesh<THREE.BufferGeometry, THREE.Material> {
  const { drawRange, index, attributes } = mesh.geometry
  if (
    mesh.userData.slotId === 'glass' ||
    mesh.userData.isOpeningGlass ||
    mesh.morphTargetInfluences ||
    drawRange.start !== 0 ||
    drawRange.count < (index?.count ?? attributes.position?.count ?? Infinity)
  )
    return false
  const baked = mesh.userData.__bakedMaterial as THREE.Material | THREE.Material[] | undefined
  return materialOpaque(mesh.material) && (!baked || materialOpaque(baked))
}

function aspectOf(camera: THREE.Camera) {
  const perspective = camera as THREE.PerspectiveCamera
  if (perspective.isPerspectiveCamera) return perspective.aspect
  const ortho = camera as THREE.OrthographicCamera
  return Math.abs((ortho.right - ortho.left) / (ortho.top - ortho.bottom)) || 1
}
