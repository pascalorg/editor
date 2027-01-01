import * as THREE from 'three'
import { createOcclusion, type Dirt, gatherDirt } from './weathering-dirt'
import { relaxFlats } from './weathering-flat'
import { readSurface, type Surface, wearEdges } from './weathering-surface'

/**
 * Where a build has aged, baked from its own shape into one vertex attribute that no paint or
 * texture overwrites: `_weathering` = (worn edge, grime in a joint, dirt at the foot, dust on a
 * ledge), each 0 … 1. The viewer turns it into chipped paint, bare metal and grime in its Ultra
 * tier. Materials, slots and vertex colours stay as authored.
 *
 * Each figure scales one channel: 1 is the full effect, 0 leaves it out.
 */
export type HardSurfaceWeathering = {
  /** Convex edges: bevels, chamfers and rounds up to 11 cm, sharp corners, small fittings. */
  edge: number
  /** Joints, recesses and the surrounds of whatever is fixed on. */
  cavity: number
  /** The foot, where it meets the floor. 0 for what hangs on a wall or a ceiling. */
  ground: number
  /** Faces that look up. */
  dust: number
}

export const HARD_SURFACE_WEATHERING_PRESETS = {
  'industrial-metal': { edge: 0.85, cavity: 0.9, ground: 0.85, dust: 0.7 },
  'aged-brass': { edge: 0.8, cavity: 1, ground: 0.6, dust: 0.55 },
  'carved-stone': { edge: 0.7, cavity: 0.95, ground: 1, dust: 0.7 },
  'weathered-wood': { edge: 0.95, cavity: 0.9, ground: 0.9, dust: 0.7 },
  'painted-machinery': { edge: 1, cavity: 0.95, ground: 0.9, dust: 0.7 },
  'subtle-arch': { edge: 0.25, cavity: 0.35, ground: 0.35, dust: 0.25 },
} as const satisfies Record<string, HardSurfaceWeathering>

export type HardSurfaceWeatheringPresetId = keyof typeof HARD_SURFACE_WEATHERING_PRESETS

/** glTF keeps an attribute whose name starts with `_`, and three reads it back in lower case. */
export const WEATHERING_ATTRIBUTE = '_weathering'

/** Dirt climbs this far (m) from the floor, and at most this share of the height. */
const FOOT = { reach: 0.22, share: 0.3 } as const
/** Times a side may be halved. */
const PASSES = 6
/** Triangles the grime may add, over the whole build. The worn borders of its faces come on top. */
const BUDGET = { share: 0.6, least: 4000, most: 24_000 } as const

const { smoothstep } = THREE.MathUtils

function ages(mesh: THREE.Mesh): boolean {
  for (let o: THREE.Object3D | null = mesh; o; o = o.parent)
    if (/^(cutout|cut:(wall|ceiling|slab)|collider)$/.test(o.name)) return false
  if ((mesh as THREE.SkinnedMesh).isSkinnedMesh || mesh.morphTargetInfluences?.length) return false
  return [mesh.material].flat().every((material) => {
    const m = material as THREE.MeshPhysicalMaterial
    const glows = m.emissive && m.emissive.getHex() !== 0 && m.emissiveIntensity > 0
    return (
      m.isMeshStandardMaterial &&
      !m.transparent &&
      !(m.alphaTest > 0) &&
      !(m.transmission > 0) &&
      !/glass/i.test(m.name) &&
      !glows
    )
  })
}

/** The cut surface as a geometry, a vertex split only where its corners wear differently. */
function writeGeometry(
  source: THREE.BufferGeometry,
  surface: Surface,
  dirt: readonly Dirt[],
  look: HardSurfaceWeathering,
): THREE.BufferGeometry {
  const { attributes, corners, slots, edge, mirrored } = surface
  const own = new Map<string, number>()
  const from: number[] = []
  const mask: number[] = []
  const order = slots.map((_, t) => t).sort((a, b) => slots[a]! - slots[b]! || a - b)
  const index = order.flatMap((t) => {
    const tri = [0, 1, 2].map((s) => {
      const vertex = corners[t * 3 + s]!
      const [cavity, ground, dust] = dirt[vertex]!
      const wear = edge[t * 3 + s]! * (1 - 0.75 * cavity)
      const texel = [
        wear * look.edge,
        cavity * look.cavity,
        ground * look.ground,
        dust * look.dust,
      ].map((v) => Math.round(THREE.MathUtils.clamp(v, 0, 1) * 255))
      const key = `${vertex},${texel[0]}`
      let id = own.get(key)
      if (id === undefined) {
        id = from.length
        own.set(key, id)
        from.push(vertex)
        mask.push(...texel)
      }
      return id
    })
    return mirrored ? tri.reverse() : tri
  })
  const geometry = new THREE.BufferGeometry()
  geometry.name = source.name
  geometry.userData = { ...source.userData }
  for (const { name, size, values } of attributes) {
    const kept = from.flatMap((v) => values.slice(v * size, v * size + size))
    geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(kept), size))
  }
  geometry.setAttribute(
    WEATHERING_ATTRIBUTE,
    new THREE.BufferAttribute(new Uint8Array(mask), 4, true),
  )
  geometry.setIndex(index)
  if (source.groups.length)
    for (const slot of new Set(order.map((t) => slots[t]!)))
      geometry.addGroup(
        order.findIndex((t) => slots[t] === slot) * 3,
        slots.filter((s) => s === slot).length * 3,
        slot,
      )
  return geometry
}

/**
 * Ages every hard surface under `root`. Glass, glowing, cut-out and skinned meshes are left alone.
 * Call it once, last, on the finished build: grime is found between its parts. Flat faces gain a
 * few triangles to hold the mask, and no vertex of the build moves. Returns `root`.
 */
export function applyHardSurfaceWeathering<T extends THREE.Object3D>(
  root: T,
  preset: HardSurfaceWeatheringPresetId | HardSurfaceWeathering = 'industrial-metal',
): T {
  const look: HardSurfaceWeathering | undefined =
    typeof preset === 'string' ? HARD_SURFACE_WEATHERING_PRESETS[preset] : preset
  if (!look)
    throw new Error(
      `Unknown weathering preset "${preset}". Use one of: ${Object.keys(HARD_SURFACE_WEATHERING_PRESETS).join(', ')}.`,
    )
  root.updateWorldMatrix(true, true)
  const toBuild = root.matrixWorld.clone().invert()
  const aged: { mesh: THREE.Mesh; surface: Surface; matrix: THREE.Matrix4 }[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || !mesh.geometry.getAttribute('position') || !ages(mesh)) return
    if (!mesh.geometry.getAttribute('normal')) mesh.geometry.computeVertexNormals()
    const matrix = new THREE.Matrix4().multiplyMatrices(toBuild, mesh.matrixWorld)
    const surface = readSurface(mesh, matrix)
    if (surface.corners.length) aged.push({ mesh, surface, matrix })
  })
  if (!aged.length) return root

  let floor = Number.POSITIVE_INFINITY
  let top = Number.NEGATIVE_INFINITY
  let triangles = 0
  for (const { surface } of aged) {
    triangles += surface.slots.length
    for (const v of surface.corners) {
      floor = Math.min(floor, surface.points[v * 3 + 1]!)
      top = Math.max(top, surface.points[v * 3 + 1]!)
    }
  }
  const foot = Math.min(FOOT.reach, (top - floor) * FOOT.share)
  const occlusion = createOcclusion(aged.map(({ surface }) => surface))
  const parts = aged.map(({ mesh, surface, matrix }) => {
    relaxFlats(surface)
    if (look.edge > 0) {
      wearEdges(surface)
      relaxFlats(surface)
    }
    // Copies of an instanced mesh share one mask, wherever each one stands.
    const stands = !(mesh as THREE.InstancedMesh).isInstancedMesh && foot > 0
    const normals = surface.attributes.find(({ name }) => name === 'normal')!.values
    const toWorld = new THREE.Matrix3().getNormalMatrix(matrix)
    const normal = new THREE.Vector3()
    const gathered = gatherDirt(
      surface,
      (v) =>
        normal
          .fromArray(normals, v * 3)
          .applyMatrix3(toWorld)
          .normalize()
          .toArray(),
      (point, up) => {
        const cavity = occlusion(point, up)
        const ground = stands ? 1 - smoothstep(point[1]! - floor, 0, foot) : 0
        const level = up[1]! / (Math.hypot(up[0]!, up[1]!, up[2]!) || 1)
        return [cavity, ground, smoothstep(level, 0.65, 0.9) * (1 - cavity)]
      },
    )
    return { mesh, surface, ...gathered }
  })
  let budget = Math.min(BUDGET.most, Math.max(BUDGET.least, triangles * BUDGET.share))
  for (let pass = 0; pass < PASSES; pass++) for (const { refine } of parts) budget -= refine(budget)
  for (const { mesh, surface, dirt } of parts) {
    relaxFlats(surface)
    mesh.geometry = writeGeometry(mesh.geometry, surface, dirt, look)
  }
  return root
}
