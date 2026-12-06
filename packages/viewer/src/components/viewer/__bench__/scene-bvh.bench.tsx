import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { act, create } from '@react-three/test-renderer'
import {
  Box3,
  BoxGeometry,
  type BufferGeometry,
  DoubleSide,
  Group,
  type Intersection,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Raycaster,
  Vector3,
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { acceleratedRaycast, computeBoundsTree, SAH } from 'three-mesh-bvh'
import { SceneBvh } from '../scene-bvh'

// Run from viewer: bun src/components/viewer/__bench__/scene-bvh.bench.tsx
// Optional --glb=/path/model.glb accepts uncompressed, texture-free catalog copies.
// House dimensions, placements and rays reproduce the previous picking benchmark.
// Thresholds isolate dispatch cost on the SAME post-build index buffers; they do
// not certify parity for skipping a non-indirect build, which reorders faces.
// Build timings use separate clones, while mountMs includes the real R3F effect.
// Native/cutoff numeric hit fields allow 1e-7 roundoff; identity/order are exact.
// The installed guard must match every unguarded hit field exactly.
// Historical JSON keys: scene-bvh = unguarded baseline; guarded = mounted SceneBvh.
globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}
;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
const material = new MeshBasicMaterial({ side: DoubleSide })
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
const triangles = (g: BufferGeometry) => (g.index?.count ?? g.getAttribute('position').count) / 3
function assertHits(actual: Intersection[], expected: Intersection[]) {
  if (actual.length !== expected.length) throw new Error('Hit count differs')
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i]!,
      b = expected[i]!
    if (
      a.object !== b.object ||
      a.faceIndex !== b.faceIndex ||
      a.instanceId !== b.instanceId ||
      a.index !== b.index ||
      Math.abs(a.distance - b.distance) > 1e-7 ||
      a.point.distanceTo(b.point) > 1e-7 ||
      a.face?.a !== b.face?.a ||
      a.face?.b !== b.face?.b ||
      a.face?.c !== b.face?.c ||
      a.face?.materialIndex !== b.face?.materialIndex ||
      (a.face && b.face && a.face.normal.distanceTo(b.face.normal) > 1e-7) ||
      Boolean(a.uv) !== Boolean(b.uv) ||
      (a.uv && b.uv && a.uv.distanceTo(b.uv) > 1e-7) ||
      Boolean(a.uv1) !== Boolean(b.uv1) ||
      (a.uv1 && b.uv1 && a.uv1.distanceTo(b.uv1) > 1e-7) ||
      Boolean(a.normal) !== Boolean(b.normal) ||
      (a.normal && b.normal && a.normal.distanceTo(b.normal) > 1e-7)
    )
      throw new Error(`Hit payload differs at ${i}`)
  }
}
function house(unique: number, segments: number | null) {
  const geometries = Array.from({ length: unique }, (_, i) => {
    const s = segments ?? 1 + (i % 2)
    const g = new BoxGeometry(
      0.3 + (i % 17) * 0.07,
      0.6 + (i % 11) * 0.17,
      0.4 + i * 0.001,
      s,
      s,
      s,
    )
    g.clearGroups()
    g.computeBoundingBox()
    g.computeBoundingSphere()
    return g
  })
  const group = new Group()
  for (let i = 0; i < 1200; i++) {
    const root = new Group()
    root.position.set((i % 20) * 2, Math.floor(i / 400) * 3, Math.floor((i % 400) / 20) * 2)
    root.rotation.y = (i % 7) * 0.13
    root.add(new Mesh(geometries[i % unique], material))
    group.add(root)
  }
  return group
}
function rays(group: Group, sky: boolean, isHouse: boolean) {
  group.updateMatrixWorld(true)
  const meshes: Mesh[] = []
  group.traverse((o) => {
    if (o instanceof Mesh) meshes.push(o)
  })
  const bounds = new Box3().setFromObject(group)
  const center = bounds.getCenter(new Vector3()),
    size = bounds.getSize(new Vector3()).length()
  return Array.from({ length: 200 }, (_, i) => {
    const origin = isHouse
      ? new Vector3(48 + (i % 3), 24, 58)
      : center.clone().add(new Vector3(1.2 + (i % 3) * 0.01, 1, 1.5).multiplyScalar(size))
    const mesh = meshes[(i * 137) % meshes.length]!
    mesh.geometry.computeBoundingBox()
    const point = isHouse
      ? mesh.getWorldPosition(new Vector3()).add(new Vector3(0.031, 0.047, 0.059))
      : mesh.geometry.boundingBox!.getCenter(new Vector3()).applyMatrix4(mesh.matrixWorld)
    if (!isHouse)
      point.add(
        new Vector3(Math.sin(i * 12.3), Math.cos(i * 7.1), Math.sin(i * 3.1)).multiplyScalar(
          size * 0.15,
        ),
      )
    return new Raycaster(
      origin,
      sky
        ? new Vector3(((i % 19) - 9) * 0.05, 1, ((i % 17) - 8) * 0.05).normalize()
        : point.sub(origin).normalize(),
    )
  })
}

function nativeFirstHit(this: Mesh, ray: Raycaster, hits: Intersection[]) {
  const start = hits.length
  Mesh.prototype.raycast.call(this, ray, hits)
  if (ray.firstHitOnly && hits.length > start) {
    let closest = hits[start]!
    for (let i = start + 1; i < hits.length; i++)
      if (hits[i]!.distance < closest.distance) closest = hits[i]!
    hits.length = start
    hits.push(closest)
  }
}

async function bench(name: string, group: Group, isHouse = false) {
  const meshes: Mesh[] = []
  group.traverse((o) => {
    if (o instanceof Mesh) meshes.push(o)
  })
  const geometries = [...new Set(meshes.map((m) => m.geometry))]
  for (const g of geometries) {
    g.computeBoundingBox()
    g.computeBoundingSphere()
  }
  const builds: Record<string, { ms: number; trees: number }> = {}
  for (const threshold of [0, 64, 256, 1024]) {
    const copies = geometries.filter((g) => triangles(g) >= threshold).map((g) => g.clone())
    const start = performance.now()
    for (const g of copies)
      computeBoundsTree.call(g, {
        strategy: SAH,
        maxDepth: 40,
        targetLeafSize: 10,
        indirect: false,
      })
    builds[threshold] = { ms: performance.now() - start, trees: copies.length }
    for (const g of copies) g.dispose()
  }
  const originalIndices = geometries.map((g) => g.index?.array.slice())
  const start = performance.now()
  const renderer = await create(
    <SceneBvh>
      <primitive object={group} />
    </SceneBvh>,
  )
  const mountMs = performance.now() - start
  group.updateMatrixWorld(true)
  const mounted = meshes.map((m) => m.raycast)
  const reordered = geometries.filter((g, i) =>
    originalIndices[i]?.some((value, j) => value !== g.index!.array[j]),
  ).length
  const variants = [
    'native',
    'scene-bvh',
    'threshold-64',
    'threshold-256',
    'threshold-1024',
    'guarded',
  ] as const
  let native = Mesh.prototype.raycast
  const set = (variant: (typeof variants)[number]) => {
    for (const [i, m] of meshes.entries()) {
      m.raycast =
        variant === 'native'
          ? native
          : variant === 'scene-bvh'
            ? acceleratedRaycast
            : variant === 'guarded'
              ? mounted[i]!
              : triangles(m.geometry) < Number(variant.split('-')[1])
                ? native
                : acceleratedRaycast
    }
  }
  for (const firstHitOnly of [false, true])
    for (const sky of [false, true]) {
      native = firstHitOnly ? nativeFirstHit : Mesh.prototype.raycast
      const queries = rays(group, sky, isHouse)
      for (const ray of queries) ray.firstHitOnly = firstHitOnly
      set('scene-bvh')
      const expected = queries.map((ray) => ray.intersectObject(group, true))
      const edges = meshes.slice(0, 4).flatMap((mesh) => {
        const bounds = mesh.geometry.boundingBox!
        return [bounds.min, bounds.max, bounds.getCenter(new Vector3())].flatMap((point) =>
          [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)].map((direction) => {
            const origin = point
              .clone()
              .addScaledVector(direction, -100)
              .applyMatrix4(mesh.matrixWorld)
            const ray = new Raycaster(origin, direction.transformDirection(mesh.matrixWorld))
            ray.firstHitOnly = firstHitOnly
            return ray
          }),
        )
      })
      const expectedEdges = edges.map((ray) => ray.intersectObject(group, true))
      if (sky && expected.some((h) => h.length)) throw new Error('Sky must miss')
      const results: Record<
        string,
        {
          parity: string
          edgeParity: string
          samples: number[]
          batches?: number
          hits?: number
          ms?: number
        }
      > = {}
      for (const variant of variants) {
        set(variant)
        let parity = 'exact'
        try {
          queries.forEach((ray, i) => {
            const actual = ray.intersectObject(group, true)
            assertHits(actual, expected[i]!)
            if (variant === 'guarded' && !isDeepStrictEqual(actual, expected[i]!))
              throw new Error('Guarded hit payload is not exactly equal')
          })
        } catch (error) {
          parity = String(error)
        }
        let edgeParity = 'exact'
        try {
          edges.forEach((ray, i) => {
            const actual = ray.intersectObject(group, true)
            assertHits(actual, expectedEdges[i]!)
            if (variant === 'guarded' && !isDeepStrictEqual(actual, expectedEdges[i]!))
              throw new Error('Guarded edge hit payload is not exactly equal')
          })
        } catch (error) {
          edgeParity = String(error)
        }
        if (variant === 'guarded' && (parity !== 'exact' || edgeParity !== 'exact'))
          throw new Error(`${name}: guarded parity failed`)
        results[variant] = { parity, edgeParity, samples: [] as number[] }
      }
      const run = () => {
        let hits = 0
        const t = performance.now()
        for (const ray of queries) hits += ray.intersectObject(group, true).length
        return { ms: performance.now() - t, hits }
      }
      for (let warmup = 0; warmup < 3; warmup++)
        for (const variant of variants) {
          set(variant)
          run()
        }
      for (const variant of variants) {
        set(variant)
        results[variant]!.batches = Math.max(1, Math.min(2000, Math.ceil(10 / run().ms)))
      }
      for (let repeat = 0; repeat < 11; repeat++) {
        for (let i = 0; i < variants.length; i++) {
          const variant = variants[(i + repeat) % variants.length]!
          set(variant)
          const entry = results[variant]!
          let ms = 0
          for (let batch = 0; batch < entry.batches!; batch++) {
            const result = run()
            ms += result.ms
            entry.hits = result.hits
          }
          entry.samples.push(ms / entry.batches!)
        }
      }
      for (const result of Object.values(results))
        (result as { ms: number }).ms = median((result as { samples: number[] }).samples)
      console.log(
        JSON.stringify({
          name,
          elements: meshes.length,
          unique: geometries.length,
          triangles: [...new Set(geometries.map(triangles))],
          mountMs,
          builds,
          reordered,
          firstHitOnly,
          rays: sky ? 'sky' : 'oblique',
          results,
        }),
      )
    }
  meshes.forEach((m, i) => {
    m.raycast = mounted[i]!
  })
  await act(async () => renderer.unmount())
  geometries.forEach((g) => {
    g.dispose()
  })
}
for (const unique of [50, 400])
  for (const segments of [null, 8])
    await bench(`house-${unique}-${segments ? '768' : '12-48'}`, house(unique, segments), true)
const terrain = new PlaneGeometry(100, 100, 123, 123)
terrain.rotateX(-Math.PI / 2)
const pos = terrain.getAttribute('position')
for (let i = 0; i < pos.count; i++)
  pos.setY(i, Math.sin(pos.getX(i) * 0.1) * Math.cos(pos.getZ(i) * 0.1) * 3)
terrain.computeVertexNormals()
await bench('terrain-30258', new Group().add(new Mesh(terrain, material)))
for (const arg of process.argv.filter((a) => a.startsWith('--glb='))) {
  const path = arg.slice(6)
  const data = await readFile(path)
  const gltf = await new GLTFLoader().parseAsync(
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    '',
  )
  gltf.scene.traverse((o) => {
    if (o instanceof Mesh) o.material = material
  })
  await bench(`catalog-${path.split('/').pop()}`, gltf.scene)
}
