import type {
  CompiledGeometryScript,
  GeometryArtifactManifest,
  GeometryScriptLanguage,
  GeometryScriptMount,
  GeometryScriptParamSpec,
  GeometryScriptParamValue,
} from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { type Ring, union } from '@pascal-app/core/polygon-boolean'
import {
  GEOMETRY_MANIFEST_MAX_BYTES,
  GEOMETRY_SCRIPT_MAX_BYTES,
  LightGlow,
} from '@pascal-app/core/schema'
import * as THREE from 'three'
import { ConvexGeometry } from 'three/examples/jsm/geometries/ConvexGeometry.js'
import { LoftGeometry } from 'three/examples/jsm/geometries/LoftGeometry.js'
import * as ParametricFunctions from 'three/examples/jsm/geometries/ParametricFunctions.js'
import { ParametricGeometry } from 'three/examples/jsm/geometries/ParametricGeometry.js'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import * as BufferGeometryUtils from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { ADDITION, Brush, DIFFERENCE, Evaluator, INTERSECTION, SUBTRACTION } from 'three-bvh-csg'
import {
  type AssetCompilerDiagnostic,
  type AssetCompilerPipelineOptions,
  digest,
  effectiveRepeatCount,
  GEOMETRY_SCRIPT_LIMITS,
  pipelineOptions,
  prepareAssetPipeline,
} from './asset-compiler-pipeline'
import { helperMeshIndices } from './auto-uv'
import { type Coverage, measureCoverage } from './coverage'
import { cutToRegion, hostRegion } from './cut'
import { inspectGlbEmbeddedTextures } from './embedded-texture-stats'
import { createOpticalMaterial, OPTICAL_PBR_PRESETS, opticalPreset } from './optical-presets'
import { scriptPlainGeometry } from './plain-geometry'
import { type ModuleTable, transformModule } from './transform'
import { readUsageShape } from './usage-shape'

import { compactDrawRange } from './visual-lods'

export type { GeometryScriptMount }

export type GeometryScriptCompileInput = {
  code: string
  lodPolicy?: AssetCompilerPipelineOptions['lodPolicy']
  repeatCount?: number
  pipeline?: AssetCompilerPipelineOptions
  params?: Record<string, GeometryScriptParamValue>
  /**
   * What the host builds the module for (a room floor's `polygon` and `holes` in plan x/z, with
   * y = 0 the floor's surface; a wall face's `outline` and `holes`): the build reads them in
   * `params` beside its declared ones, and as `inputs`; they are not among the returned params,
   * which the scene keeps. A build given them is in the host's frame, so it is not re-origined for
   * its mount, and it is cut to the floor's polygon or the face's outline, less their holes: the
   * module lays out, Pascal clips.
   */
  inputs?: Record<string, unknown>
  /** Also write the manifest's `shape`: what the build occupies in plan at each height, for the usage checks. */
  usageShape?: boolean
}

export type GeometryUvReport = {
  primitiveCount: number
  missingTexcoord0: number
  missingAoTexcoord: number
  /** Scene paint can request UV2 after compilation, even on a previously unmapped material. */
  missingUv2Slots: string[]
}

type UvDiagnostic = {
  severity: 'warning'
  code: 'missing_texcoord_0' | 'missing_ao_texcoord'
  attribute: string
  mesh: number
  primitive: number
  slot?: string
  tier?: 1 | 2
}

type CompiledManifest = GeometryArtifactManifest & { uv?: GeometryUvReport }

export type GeometryScriptCompileOutput = CompiledGeometryScript & {
  glb: ArrayBuffer
  sidecars?: Record<string, ArrayBuffer>
  geometry?: PlainGeometryResult
  manifest: CompiledManifest
  diagnostics?: (UvDiagnostic | AssetCompilerDiagnostic)[]
}

export { GEOMETRY_SCRIPT_LIMITS }

const csg = { ADDITION, Brush, DIFFERENCE, Evaluator, INTERSECTION, SUBTRACTION }

export const MODULES: ModuleTable = {
  three: THREE as unknown as Record<string, unknown>,
  'three-bvh-csg': csg,
  BufferGeometryUtils: BufferGeometryUtils as unknown as Record<string, unknown>,
  ConvexGeometry: { ConvexGeometry },
  LoftGeometry: { LoftGeometry },
  ParametricGeometry: { ParametricGeometry },
  ParametricFunctions: ParametricFunctions as unknown as Record<string, unknown>,
  RoundedBoxGeometry: { RoundedBoxGeometry },
}

export const LIB = {
  BufferGeometryUtils,
  ConvexGeometry,
  LoftGeometry,
  ParametricGeometry,
  ParametricFunctions,
  RoundedBoxGeometry,
  csg,
  OPTICAL_PBR_PRESETS,
  opticalPreset,
  createOpticalMaterial,
}

export const MOUNTS = new Set<GeometryScriptMount>(['floor', 'wall', 'wall-side', 'ceiling'])

type RawParam =
  | GeometryScriptParamValue
  | {
      default?: GeometryScriptParamValue
      value?: GeometryScriptParamValue
      min?: number
      max?: number
      step?: number
      unit?: string
      label?: string
      options?: string[]
    }

export function readParamSpecs(raw: unknown): GeometryScriptParamSpec[] {
  if (raw == null) return []
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('`params` must be an object of { id: default | { default, min, max, step } }')
  }
  return Object.entries(raw as Record<string, RawParam>).map(([id, spec]) => {
    const described = spec !== null && typeof spec === 'object' && !Array.isArray(spec)
    const value = described ? (spec.default ?? spec.value) : spec
    if (typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'string') {
      throw new Error(`Param "${id}" needs a number, boolean or string default`)
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error(`Param "${id}" default is not finite`)
    }
    const kind = typeof value as GeometryScriptParamSpec['kind']
    return described
      ? {
          id,
          kind,
          default: value,
          label: spec.label,
          min: spec.min,
          max: spec.max,
          step: spec.step,
          unit: spec.unit,
          options: spec.options,
        }
      : { id, kind, default: value }
  })
}

export function resolveParams(
  specs: GeometryScriptParamSpec[],
  overrides: Record<string, GeometryScriptParamValue>,
): Record<string, GeometryScriptParamValue> {
  const values: Record<string, GeometryScriptParamValue> = {}
  for (const spec of specs) {
    const override = overrides[spec.id]
    let value = typeof override === typeof spec.default ? override! : spec.default
    if (typeof value === 'string' && spec.options && !spec.options.includes(value))
      value = spec.default
    if (typeof value === 'number') {
      if (spec.min !== undefined) value = Math.max(spec.min, value)
      if (spec.max !== undefined) value = Math.min(spec.max, value)
    }
    values[spec.id] = value
  }
  return values
}

const conventionId = (name: string, prefix: string): string | null => {
  if (!name.startsWith(prefix)) return null
  const id = name.slice(prefix.length).trim()
  return id.length > 0 ? id : null
}

const slugify = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')

const isCutter = (name: string) => /^(cutout|cut:(wall|ceiling|slab))$/.test(name)
const isHelper = (object: THREE.Object3D) => isCutter(object.name) || object.name === 'collider'

function triangleCount(geometry: THREE.BufferGeometry): number {
  const index = geometry.getIndex()
  return Math.floor((index ? index.count : (geometry.getAttribute('position')?.count ?? 0)) / 3)
}

function assertFinite(geometry: THREE.BufferGeometry, label: string) {
  const position = geometry.getAttribute('position')
  if (!position) throw new Error(`${label} has no position attribute`)
  if (!isFiniteAttribute(position)) throw new Error(`${label} has non-finite vertex positions`)
}

const AXES = ['x', 'y', 'z'] as const

/** What a transform component holds when it is no finite number: "NaN", "a MeshStandardMaterial". */
function describeValue(value: unknown): string {
  if (typeof value === 'number') return String(value)
  if (value && typeof value === 'object') return `a ${value.constructor?.name ?? 'object'}`
  return String(value)
}

/** The first position, rotation or scale component of this object that is not a finite number. */
function transformFault(object: THREE.Object3D): string | null {
  const vectors = { position: object.position, rotation: object.rotation, scale: object.scale }
  for (const [field, vector] of Object.entries(vectors)) {
    for (const axis of AXES) {
      const value: unknown = vector[axis]
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return `${field}.${axis} = ${describeValue(value)}`
      }
    }
  }
  return null
}

/**
 * Why a box of visible geometry has no finite corner. `Box3.isEmpty()` is false for a NaN corner,
 * so a mesh at a position that is not a number (a helper called one argument short passes it a
 * material) would otherwise build NaN bounds, and from them an item that fails its own schema.
 */
function unmeasurable(root: THREE.Object3D): Error {
  const meshes: THREE.Mesh[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (mesh.isMesh && !isHelper(mesh)) meshes.push(mesh)
  })
  for (const mesh of meshes) assertFinite(mesh.geometry, mesh.name || 'A mesh')
  for (const [index, mesh] of meshes.entries()) {
    for (let object: THREE.Object3D | null = mesh; object; object = object.parent) {
      const fault = transformFault(object)
      if (!fault) continue
      const place = `mesh ${index + 1} of ${meshes.length}`
      const who = object.name
        ? `"${object.name}"`
        : object === mesh
          ? `an unnamed ${mesh.geometry.type} mesh (${place})`
          : `an unnamed ${object.type.toLowerCase()} holding ${place}`
      return new Error(
        `The object cannot be measured: ${who} has ${fault}, which is not a finite number. Positions, rotations and scales take numbers (metres, radians); a helper called one argument short passes the next value, a material for instance, in its place.`,
      )
    }
  }
  return new Error('The object cannot be measured: its size is not a finite number.')
}

/**
 * Every InstancedMesh as a group of plain meshes, one per drawn instance, for the steps that read
 * each copy's own geometry and matrixWorld: the cut to a host's floor or face (which clips each copy
 * on its own), and the plan and surface readings, which run on an expanded copy of the build so the
 * exported build keeps its instancing. The group takes its place with its uuid, name, transform, userData and children, so part names and
 * clip targets hold; `instanceColor` becomes a vertex colour, on a vertex-coloured copy of the
 * material (times the geometry's own vertex colours when the material already drew them).
 */
function expandInstances(root: THREE.Object3D) {
  const instanced: THREE.InstancedMesh[] = []
  root.traverse((object) => {
    if ((object as THREE.InstancedMesh).isInstancedMesh)
      instanced.push(object as THREE.InstancedMesh)
  })
  const matrix = new THREE.Matrix4()
  const color = new THREE.Color()
  for (const source of instanced) {
    const group = THREE.Object3D.prototype.copy.call(
      new THREE.Group(),
      source,
      false,
    ) as THREE.Group
    group.uuid = source.uuid
    for (const child of [...source.children]) group.add(child)
    const authored = Array.isArray(source.material) ? source.material : [source.material]
    const tint = source.instanceColor
    const own = authored.some((m) => m.vertexColors) ? source.geometry.getAttribute('color') : null
    const materials = tint
      ? authored.map((m) => Object.assign(m.clone(), { vertexColors: true }))
      : authored
    const material = materials.length === 1 ? materials[0]! : materials
    for (let i = 0; i < source.count; i++) {
      let geometry = source.geometry
      if (tint) {
        source.getColorAt(i, color)
        geometry = source.geometry.clone()
        const count = geometry.getAttribute('position').count
        const size = own?.itemSize ?? 3
        const values = new Float32Array(count * size)
        for (let v = 0; v < count; v++) {
          values[v * size] = color.r * (own ? own.getX(v) : 1)
          values[v * size + 1] = color.g * (own ? own.getY(v) : 1)
          values[v * size + 2] = color.b * (own ? own.getZ(v) : 1)
          if (own && size === 4) values[v * 4 + 3] = own.getW(v)
        }
        geometry.setAttribute('color', new THREE.BufferAttribute(values, size))
      }
      const mesh = new THREE.Mesh(geometry, material)
      // A helper stays one: each copy of an instanced cutout or collider is one too.
      if (isHelper(source)) mesh.name = source.name
      source.getMatrixAt(i, matrix)
      matrix.decompose(mesh.position, mesh.quaternion, mesh.scale)
      group.add(mesh)
    }
    source.parent?.add(group).remove(source)
  }
}

/** The meshes that draw: helpers (cutout, collider), and anything under one, do not. */
function visibleMeshes(root: THREE.Object3D, skipHidden = false): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || isHelper(mesh)) return
    for (let p: THREE.Object3D | null = mesh; p; p = p.parent)
      if (isHelper(p) || (skipHidden && !p.visible)) return
    meshes.push(mesh)
  })
  return meshes
}

/** Bounds of the visible geometry: helpers (cutout, collider) and lights do not count. */
function visibleBounds(root: THREE.Object3D): THREE.Box3 {
  const box = new THREE.Box3()
  const meshBox = new THREE.Box3()
  root.updateWorldMatrix(true, true)
  for (const mesh of visibleMeshes(root)) {
    const instanced = mesh as THREE.InstancedMesh
    if (instanced.isInstancedMesh) {
      if (instanced.count === 0) continue
      instanced.computeBoundingBox()
      meshBox.copy(instanced.boundingBox!)
    } else {
      mesh.geometry.computeBoundingBox()
      meshBox.copy(mesh.geometry.boundingBox!)
    }
    box.union(meshBox.applyMatrix4(mesh.matrixWorld))
  }
  return box
}

/** Compact restricted geometry drawRanges into owned buffers before bounds, cuts, and GLB export. */
function applyDrawRanges(root: THREE.Object3D): void {
  for (const mesh of visibleMeshes(root)) {
    const compacted = compactDrawRange(mesh.geometry)
    if (compacted) {
      mesh.geometry = compacted
    }
  }
}

/** The build with every InstancedMesh expanded, for readings that need each copy; shares geometry. */
function expandedCopy(root: THREE.Object3D): THREE.Object3D {
  let instanced = false
  root.traverse((object) => {
    instanced ||= (object as THREE.InstancedMesh).isInstancedMesh === true
  })
  if (!instanced) return root
  const copy = root.clone()
  expandInstances(copy)
  copy.updateWorldMatrix(true, true)
  return copy
}

function originFor(box: THREE.Box3, mount: GeometryScriptMount): THREE.Vector3 {
  const center = box.getCenter(new THREE.Vector3())
  if (mount === 'ceiling') return new THREE.Vector3(center.x, box.max.y, center.z)
  if (mount === 'wall-side') return new THREE.Vector3(center.x, box.min.y, box.min.z)
  return new THREE.Vector3(center.x, box.min.y, center.z)
}

const round = (v: number) => Math.round(v * 1e6) / 1e6
const vec = (v: THREE.Vector3): [number, number, number] => [round(v.x), round(v.y), round(v.z)]

/**
 * A SpotLight's beam in the artifact frame. A target the script never added to the scene is a
 * point in the script's own frame, as three.js reads an unparented target in world space.
 */
function readSpot(light: THREE.SpotLight, root: THREE.Object3D, id: string) {
  const from = light.getWorldPosition(new THREE.Vector3())
  let to: THREE.Vector3
  if (light.target.parent) to = light.target.getWorldPosition(new THREE.Vector3())
  else {
    let frame: THREE.Object3D = light
    while (frame.parent && frame.parent !== root) frame = frame.parent
    to = frame.parent ? frame.localToWorld(light.target.position.clone()) : light.target.position
  }
  const direction = to.sub(from)
  if (direction.lengthSq() < 1e-12) throw new Error(`Spot light "${id}" targets its own position`)
  direction.normalize()
  return {
    direction: vec(direction),
    angle: Math.min(179, Math.max(1, round(THREE.MathUtils.radToDeg(light.angle * 2)))),
    softness: Math.min(1, Math.max(0, round(light.penumbra))),
  }
}

/** `userData.glow = { size, strength }` (strength defaults to 1). */
function readGlow(value: unknown, id: string) {
  if (value === undefined) return undefined
  const glow = LightGlow.safeParse(value)
  if (!glow.success)
    throw new Error(
      `Light "${id}": glow must be { size: metres across (0–5), strength: 0–10 }, got ${JSON.stringify(value)}`,
    )
  return glow.data
}

/**
 * Reads the naming conventions into the manifest and rewrites the output so
 * they survive glTF: GLTFLoader strips ':' from node names, so convention ids
 * move to `userData.pascal`, materials get `slot_<id>` names, and lights
 * become manifest entries the item light system drives.
 */
function readConventions(root: THREE.Object3D) {
  const parts: GeometryArtifactManifest['parts'] = []
  const anchors: GeometryArtifactManifest['anchors'] = []
  const lights: GeometryArtifactManifest['lights'] = []
  const slots = new Map<string, GeometryArtifactManifest['slots'][number]>()
  const materialSlot = new Map<THREE.Material, string>()
  const toRemove: THREE.Object3D[] = []
  let cutout = false
  let collider = false
  let triangles = 0
  let drawnTriangles = 0
  let instances = 0
  const world = new THREE.Vector3()

  root.updateWorldMatrix(true, true)
  root.traverse((object) => {
    const userData = object.userData as Record<string, unknown>
    const partId = conventionId(object.name, 'part:')
    if (partId) {
      if (parts.some((p) => p.id === partId)) throw new Error(`Duplicate part id "${partId}"`)
      parts.push({
        id: partId,
        label: typeof userData.label === 'string' ? userData.label : undefined,
        type: typeof userData.type === 'string' ? slugify(userData.type) || undefined : undefined,
      })
      userData.pascal = { ...(userData.pascal as object), part: partId }
      object.name = `part_${partId}`
    }
    const anchorId = conventionId(object.name, 'anchor:')
    if (anchorId) {
      const normal = Array.isArray(userData.normal) ? userData.normal : undefined
      anchors.push({
        id: anchorId,
        position: vec(object.getWorldPosition(world)),
        normal: normal?.length === 3 ? (normal as [number, number, number]) : undefined,
      })
      toRemove.push(object)
      return
    }
    const light = object as THREE.PointLight
    const lightId =
      conventionId(object.name, 'light:') ?? (light.isLight ? `light_${lights.length + 1}` : null)
    if (lightId) {
      const color =
        typeof userData.color === 'string'
          ? userData.color
          : light.isLight
            ? `#${light.color.getHexString()}`
            : '#fff4e0'
      const intensity =
        typeof userData.intensity === 'number'
          ? userData.intensity
          : light.isLight
            ? light.intensity
            : 1
      const distance =
        typeof userData.distance === 'number'
          ? userData.distance
          : light.isLight && light.distance > 0
            ? light.distance
            : undefined
      lights.push({
        id: lightId,
        position: vec(object.getWorldPosition(world)),
        color,
        intensity,
        distance,
        spot: (light as unknown as THREE.SpotLight).isSpotLight
          ? readSpot(light as unknown as THREE.SpotLight, root, lightId)
          : undefined,
        shadows:
          typeof userData.shadows === 'boolean'
            ? userData.shadows
            : light.isLight && light.castShadow
              ? true
              : undefined,
        glow: readGlow(userData.glow, lightId),
      })
      toRemove.push(object)
      return
    }
    if (isCutter(object.name)) cutout = true
    if (object.name === 'collider') collider = true

    const mesh = object as THREE.Mesh
    if (!mesh.isMesh) return
    assertFinite(mesh.geometry, mesh.name || 'A mesh')
    if (isHelper(mesh)) return
    const own = triangleCount(mesh.geometry)
    const copies = (mesh as THREE.InstancedMesh).isInstancedMesh
      ? (mesh as THREE.InstancedMesh).count
      : 1
    if ((mesh as THREE.InstancedMesh).isInstancedMesh) instances += copies
    triangles += own
    drawnTriangles += own * copies
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const material of materials) {
      if (materialSlot.has(material)) continue
      const authored = material.name ?? ''
      const slotId = authoredSlot(material) || `material_${slots.size + 1}`
      material.name = `slot_${slotId}`
      materialSlot.set(material, slotId)
      const surface = material as THREE.MeshStandardMaterial & { transmission?: number }
      const hints = {
        color: surface.color?.isColor ? `#${surface.color.getHexString()}` : undefined,
        roughness: surface.roughness,
        metalness: surface.metalness,
        // Faintly translucent shades and alpha-cut leaves are not glass; the viewer's glass cut-off.
        transparent:
          (surface.transmission ?? 0) > 0 || (material.transparent && material.opacity < 0.6),
        emissive:
          (surface.emissiveIntensity ?? 0) > 0 &&
          (surface.emissive?.r > 0 || surface.emissive?.g > 0 || surface.emissive?.b > 0),
      }
      const previous = slots.get(slotId)
      if (previous) {
        // A shared slot with conflicting materials has no single authored tone to match.
        for (const key of ['color', 'roughness', 'metalness', 'transparent'] as const) {
          if (previous[key] !== hints[key]) delete previous[key]
        }
        previous.emissive ||= hints.emissive
      } else {
        slots.set(slotId, {
          id: slotId,
          label: (conventionId(authored, 'slot_') ?? authored) || undefined,
          ...hints,
        })
      }
    }
  })
  for (const object of toRemove) object.parent?.remove(object)

  return {
    parts,
    anchors,
    lights,
    slots: [...slots.values()],
    cutout,
    collider,
    triangles,
    drawnTriangles,
    instances,
    materialCount: materialSlot.size,
  }
}

const SURFACE_MIN_NORMAL_Y = 0.95
/** Faces pointing at least this far down hang ceiling items (a vault plane up to ~70°). */
const UNDERSIDE_MAX_NORMAL_Y = -0.35
const SURFACE_MIN_AREA = 0.04
const SURFACE_MAX_COUNT = 32

function partOf(object: THREE.Object3D): string | undefined {
  for (let p: THREE.Object3D | null = object; p; p = p.parent) {
    const part = (p.userData.pascal as { part?: string } | undefined)?.part
    if (part) return part
  }
  return undefined
}

function convexHull(points: [number, number][]): [number, number][] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  if (sorted.length < 3) return sorted
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lower: [number, number][] = []
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower.at(-2)!, lower.at(-1)!, point) <= 0) lower.pop()
    lower.push(point)
  }
  const upper: [number, number][] = []
  for (const point of sorted.reverse()) {
    while (upper.length >= 2 && cross(upper.at(-2)!, upper.at(-1)!, point) <= 0) upper.pop()
    upper.push(point)
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)]
}

function readCutters(
  root: THREE.Object3D,
  mount: GeometryScriptMount,
): NonNullable<GeometryArtifactManifest['cutters']> {
  const cutters: NonNullable<GeometryArtifactManifest['cutters']> = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || !isCutter(mesh.name)) return
    if (
      mesh.name === 'cut:wall' ||
      (mesh.name === 'cutout' && (mount === 'wall' || mount === 'wall-side'))
    )
      return
    const positions = mesh.geometry.getAttribute('position')
    const index = mesh.geometry.getIndex()
    const points = Array.from({ length: positions.count }, (_, i) =>
      new THREE.Vector3().fromBufferAttribute(positions, i).applyMatrix4(mesh.matrixWorld),
    )
    const triangles: Ring[] = []
    for (let i = 0; i < (index?.count ?? positions.count); i += 3) {
      const triangle = [0, 1, 2].map((j) => points[index ? index.getX(i + j) : i + j]!)
      const [a, b, c] = triangle
      if (Math.abs((b!.x - a!.x) * (c!.z - a!.z) - (b!.z - a!.z) * (c!.x - a!.x)) < 1e-10) continue
      triangles.push(triangle.map((p): [number, number] => [p.x, p.z]))
    }
    const host = (mesh.name === 'cutout' ? 'mounted' : mesh.name.slice(4)) as NonNullable<
      GeometryArtifactManifest['cutters']
    >[number]['host']
    const minY = points.reduce((y, p) => Math.min(y, p.y), Infinity)
    const maxY = points.reduce((y, p) => Math.max(y, p.y), -Infinity)
    for (const region of union(triangles)) cutters.push({ host, polygon: region.outer, minY, maxY })
  })
  return cutters
}

/**
 * Per-part bounds and the upward-facing flat areas things can rest on (a
 * landing, a seat, a step), so a placement tool can drop an object onto real
 * geometry without a raycast. Outlines are convex hulls per mesh and height.
 */
function analyseGeometry(root: THREE.Object3D, parts: GeometryArtifactManifest['parts']) {
  const partBounds = new Map<string, THREE.Box3>()
  const surfaces = new Map<
    string,
    { part?: string; y: number; area: number; points: [number, number][] }
  >()
  const undersides = new Map<
    string,
    { part?: string; normal: THREE.Vector3; d: number; area: number; points: [number, number][] }
  >()
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const ab = new THREE.Vector3()
  const ac = new THREE.Vector3()
  const box = new THREE.Box3()

  root.updateWorldMatrix(true, true)
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || isHelper(mesh)) return
    const part = partOf(mesh)
    mesh.geometry.computeBoundingBox()
    box.copy(mesh.geometry.boundingBox!).applyMatrix4(mesh.matrixWorld)
    if (part) partBounds.set(part, (partBounds.get(part) ?? new THREE.Box3()).union(box))

    const position = mesh.geometry.getAttribute('position')
    const index = mesh.geometry.getIndex()
    const count = index ? index.count : position.count
    for (let i = 0; i + 2 < count; i += 3) {
      const ia = index ? index.getX(i) : i
      const ib = index ? index.getX(i + 1) : i + 1
      const ic = index ? index.getX(i + 2) : i + 2
      a.fromBufferAttribute(position, ia).applyMatrix4(mesh.matrixWorld)
      b.fromBufferAttribute(position, ib).applyMatrix4(mesh.matrixWorld)
      c.fromBufferAttribute(position, ic).applyMatrix4(mesh.matrixWorld)
      const normal = ab.subVectors(b, a).cross(ac.subVectors(c, a))
      const area = normal.length() / 2
      if (area === 0) continue
      const ny = normal.y / (2 * area)
      if (ny <= UNDERSIDE_MAX_NORMAL_Y) {
        const unit = normal.clone().normalize()
        const key = `${mesh.uuid}|${unit
          .toArray()
          .map((v) => v.toFixed(2))
          .join(',')}`
        const entry = undersides.get(key) ?? {
          part,
          normal: unit,
          d: -unit.dot(a),
          area: 0,
          points: [],
        }
        entry.area += area
        entry.points.push([a.x, a.z], [b.x, b.z], [c.x, c.z])
        undersides.set(key, entry)
        continue
      }
      if (ny < SURFACE_MIN_NORMAL_Y) continue
      const y = Math.round(((a.y + b.y + c.y) / 3) * 100) / 100
      // One outline per mesh and height: a hull across meshes would merge a beam
      // and its returns into one surface covering the whole object.
      const key = `${mesh.uuid}|${y}`
      const entry = surfaces.get(key) ?? { part, y, area: 0, points: [] }
      entry.area += area
      entry.points.push([a.x, a.z], [b.x, b.z], [c.x, c.z])
      surfaces.set(key, entry)
    }
  })

  for (const part of parts) {
    const bounds = partBounds.get(part.id)
    if (bounds && !bounds.isEmpty()) part.bounds = { min: vec(bounds.min), max: vec(bounds.max) }
  }
  const hull = (points: [number, number][]) =>
    convexHull(points).map(
      ([x, z]) => [Math.round(x * 1000) / 1000, Math.round(z * 1000) / 1000] as [number, number],
    )
  return {
    surfaces: [...surfaces.values()]
      .filter((surface) => surface.area >= SURFACE_MIN_AREA)
      .sort((x, y) => y.area - x.area)
      .slice(0, SURFACE_MAX_COUNT)
      .map((surface) => ({ part: surface.part, y: surface.y, polygon: hull(surface.points) })),
    undersides: [...undersides.values()]
      .filter((underside) => underside.area >= SURFACE_MIN_AREA)
      .sort((x, y) => y.area - x.area)
      .slice(0, SURFACE_MAX_COUNT)
      .map((underside) => ({
        part: underside.part,
        polygon: hull(underside.points),
        plane: [
          ...underside.normal.toArray().map((v: number) => Math.round(v * 1e5) / 1e5),
          Math.round(underside.d * 1e5) / 1e5,
        ] as [number, number, number, number],
      })),
  }
}

function flipWinding(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geometry = source.index ? source.toNonIndexed() : source.clone()
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    const { itemSize, array } = attribute as THREE.BufferAttribute
    for (let vertex = 0; vertex + 2 < attribute.count; vertex += 3) {
      for (let k = 0; k < itemSize; k++) {
        const b = (vertex + 1) * itemSize + k
        const c = (vertex + 2) * itemSize + k
        const swapped = array[b]!
        array[b] = array[c]!
        array[c] = swapped
      }
    }
    if (name === 'normal') for (let i = 0; i < array.length; i++) array[i] = -array[i]!
  }
  return geometry
}

function disposeUnusedGeometries(root: THREE.Object3D, replaced: Set<THREE.BufferGeometry>) {
  if (!replaced.size) return
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (mesh.isMesh) replaced.delete(mesh.geometry)
  })
  for (const geometry of replaced) geometry.dispose()
}

/**
 * The viewer draws every material front side only (its WebGPU MRT workaround),
 * so a double-sided plane shows nothing from behind. The back face is baked into
 * the geometry instead: the triangles again, wound the other way with their
 * normals negated; a back-side material keeps only that copy. Runs before the
 * triangle count and the merge, so both see what is exported. Materials turn
 * front-side only once every mesh is baked: a material shared by several
 * meshes (a pair of curtains) must still read as double-sided on the last one.
 */
function bakeBackFaces(root: THREE.Object3D) {
  const sided: THREE.Mesh<THREE.BufferGeometry, THREE.Material>[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || isHelper(mesh) || Array.isArray(mesh.material)) return
    if (mesh.material.side !== THREE.FrontSide)
      sided.push(mesh as THREE.Mesh<THREE.BufferGeometry, THREE.Material>)
  })
  const replaced = new Set<THREE.BufferGeometry>()
  for (const mesh of sided) {
    const prev = mesh.geometry
    const back = flipWinding(prev)
    if (mesh.material.side === THREE.BackSide) {
      mesh.geometry = back
      replaced.add(prev)
    } else {
      const front = prev.index ? prev.toNonIndexed() : prev
      try {
        const merged = BufferGeometryUtils.mergeGeometries([front, back])
        if (merged) {
          mesh.geometry = merged
          replaced.add(prev)
        }
      } finally {
        if (front !== prev) front.dispose()
        back.dispose()
      }
    }
  }
  disposeUnusedGeometries(root, replaced)
  for (const mesh of sided) mesh.material.side = THREE.FrontSide
}

/**
 * The bake and the merge leave every triangle with its own three vertices, three
 * times what a smooth surface needs: an 82k-triangle bed was a 6 MB GLB.
 * Vertices equal in every attribute are shared again, so hard edges (their
 * normals differ) stay split and the exported shape is the same.
 */
function weldVertices(root: THREE.Object3D) {
  const replaced = new Set<THREE.BufferGeometry>()
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (mesh.isMesh && !isHelper(mesh) && !mesh.geometry.index) {
      const prev = mesh.geometry
      const welded = BufferGeometryUtils.mergeVertices(prev)
      if (welded !== prev) {
        mesh.geometry = welded
        replaced.add(prev)
      }
    }
  })
  disposeUnusedGeometries(root, replaced)
}

function inAnimatedSubtree(
  mesh: THREE.Object3D,
  animated: Set<THREE.Object3D>,
  stop?: THREE.Object3D,
) {
  for (let p: THREE.Object3D | null = mesh; p && p !== stop; p = p.parent)
    if (animated.has(p)) return true
  return false
}

function isPart(object: THREE.Object3D) {
  return Boolean(conventionId(object.name, 'part:') || object.userData.pascal?.part)
}

/** A nested leaf detail draws in its enclosing part. A standalone part keeps its own glTF node. */
function batchOwner(mesh: THREE.Mesh, root: THREE.Object3D) {
  if (mesh.children.length && isPart(mesh)) return mesh
  for (let parent = mesh.parent; parent; parent = parent.parent) {
    if (isPart(parent)) return parent
  }
  return isPart(mesh) ? mesh : root
}

/** Compare native PBR state at full precision. A shared texture instance includes its sampler and UV settings. */
function materialKey(material: THREE.Material): string | undefined {
  const prototype = Object.getPrototypeOf(material)
  if (
    prototype !== THREE.MeshStandardMaterial.prototype &&
    prototype !== THREE.MeshPhysicalMaterial.prototype
  )
    return
  const fields: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(material)) {
    if (field === 'uuid' || field === 'version') continue
    if (value instanceof THREE.Texture) fields[field] = [value.uuid, value.id]
    else if (
      value instanceof THREE.Color ||
      value instanceof THREE.Vector2 ||
      value instanceof THREE.Euler
    )
      fields[field] = value.toArray()
    else if (typeof value === 'number') fields[field] = String(value)
    else if (value === null || typeof value === 'string' || typeof value === 'boolean')
      fields[field] = value
    else if (field === 'defines') fields[field] = Object.entries(value)
    else if (field === 'userData' && Object.keys(value).length === 0) continue
    else return // Custom callbacks, metadata, or unrecognised render state.
  }
  return JSON.stringify([prototype === THREE.MeshPhysicalMaterial.prototype, fields])
}

/** The slot a material's own name asks for; an unnamed one is numbered by `readConventions`. */
const authoredSlot = (material: THREE.Material) =>
  slugify(conventionId(material.name, 'slot_') ?? material.name)

/**
 * Meshes of one part whose materials are equal share one, so they merge into one draw. Unnamed
 * materials are slots numbered in traversal order: sharing two would renumber the ones after them
 * and move a node's saved paint to another surface. They are shared only in a build over the
 * material limit, which could not compile before and so has no saved paint.
 */
function shareStaticMaterials(root: THREE.Object3D, animated: Set<THREE.Object3D>) {
  const authored = new Set(visibleMeshes(root).flatMap((mesh) => mesh.material))
  const shareUnnamed = authored.size > GEOMETRY_SCRIPT_LIMITS.materials
  const meshes = visibleMeshes(root, true)
  const moving = new Set<THREE.Material>()
  for (const mesh of meshes) {
    // A transform applied to the entire owner moves its draws together.
    if (animated.has(mesh) || inAnimatedSubtree(mesh, animated, batchOwner(mesh, root))) {
      for (const material of [mesh.material].flat()) moving.add(material)
    }
  }
  const owners = new Map<THREE.Object3D, Map<string, THREE.Material>>()
  const keys = new Map<THREE.Material, string | undefined>()
  for (const mesh of meshes) {
    const material = mesh.material
    if (Array.isArray(material) || moving.has(material)) continue
    if (!shareUnnamed && !authoredSlot(material)) continue
    if (!keys.has(material)) keys.set(material, materialKey(material))
    const key = keys.get(material)
    if (!key) continue
    const owner = batchOwner(mesh, root)
    const canonical = owners.get(owner) ?? new Map<string, THREE.Material>()
    owners.set(owner, canonical)
    mesh.material = canonical.get(key) ?? material
    canonical.set(key, mesh.material)
  }
}

function geometryStats(root: THREE.Object3D, animated: Set<THREE.Object3D>) {
  const meshes = visibleMeshes(root, true)
  const distinct = new Set<THREE.Material>()
  let emissiveMeshes = 0
  let transparentMeshes = 0
  let animatedMeshes = 0
  let instancedCopies = 0
  for (const mesh of meshes) {
    const materials = [mesh.material].flat() as THREE.MeshPhysicalMaterial[]
    for (const material of materials) distinct.add(material)
    if (materials.some((m) => m.emissive?.getHex() || m.emissiveMap)) emissiveMeshes++
    if (materials.some((m) => m.transparent || m.transmission > 0)) transparentMeshes++
    if (inAnimatedSubtree(mesh, animated)) animatedMeshes++
    const instanced = mesh as THREE.InstancedMesh
    if (instanced.isInstancedMesh) instancedCopies += instanced.count
  }
  return {
    meshes: meshes.length,
    emissiveMeshes,
    transparentMeshes,
    animatedMeshes,
    distinctMaterials: distinct.size,
    // Each instanced copy is one more drawn copy of its mesh in a single draw; absent when none.
    ...(instancedCopies > 0 ? { instancedCopies } : {}),
  }
}

/**
 * Reverses each triangle of a non-indexed geometry in place (its 2nd and 3rd vertices swap, in
 * every attribute) and keeps its normals, unlike `flipWinding`'s back face: a reflection baked into
 * vertices turns the front faces away, and this turns them back. A tangent's handedness flips with
 * the reflection.
 */
function unmirrorWinding(geometry: THREE.BufferGeometry) {
  for (const attribute of Object.values(geometry.attributes)) {
    const size = attribute.itemSize
    for (let i = 0; i + 2 < attribute.count; i += 3) {
      for (let k = 0; k < size; k++) {
        const b = attribute.getComponent(i + 1, k)
        attribute.setComponent(i + 1, k, attribute.getComponent(i + 2, k))
        attribute.setComponent(i + 2, k, b)
      }
    }
    attribute.needsUpdate = true
  }
  const tangent = geometry.getAttribute('tangent')
  if (tangent?.itemSize === 4) {
    for (let i = 0; i < tangent.count; i++) tangent.setW(i, -tangent.getW(i))
  }
}

/**
 * Merges each part's meshes by material, so a porch draws as a few dozen
 * meshes instead of hundreds (draw calls, not triangles, are the cost). Part
 * groups keep names and extras. Leaf labels have already supplied manifest bounds. Helpers and
 * multi-material meshes stay as authored.
 */
function mergeByPartAndMaterial(root: THREE.Object3D, animated: Set<THREE.Object3D>) {
  root.updateWorldMatrix(true, true)
  const buckets = new Map<
    string,
    { owner: THREE.Object3D; material: THREE.Material; meshes: THREE.Mesh[] }
  >()
  for (const mesh of visibleMeshes(root, true)) {
    if (
      (mesh as THREE.InstancedMesh).isInstancedMesh ||
      Array.isArray(mesh.material) ||
      mesh.children.length ||
      (mesh as THREE.SkinnedMesh).isSkinnedMesh ||
      mesh.morphTargetInfluences?.length
    )
      continue
    const group = batchOwner(mesh, root)
    if (group === mesh || inAnimatedSubtree(mesh, animated, group)) continue
    // A mirrored copy (negative determinant) joins its material's bucket: its winding is
    // reversed after the bake below, so its front faces stay front.
    const attributes = Object.keys(mesh.geometry.attributes).sort().join(',')
    const key = `${group.uuid}|${mesh.material.uuid}|${attributes}`
    const bucket = buckets.get(key) ?? { owner: group, material: mesh.material, meshes: [] }
    bucket.meshes.push(mesh)
    buckets.set(key, bucket)
  }
  const inverse = new THREE.Matrix4()
  const removedGeometries = new Set<THREE.BufferGeometry>()
  for (const { owner: group, material, meshes } of buckets.values()) {
    if (meshes.length < 2) continue
    inverse.copy(group.matrixWorld).invert()
    const geometries = meshes.map((mesh) => {
      const geometry = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone()
      const local = new THREE.Matrix4().multiplyMatrices(inverse, mesh.matrixWorld)
      geometry.applyMatrix4(local)
      // The renderer flips the front face of a mirrored mesh; baked into the group it cannot.
      if (local.determinant() < 0) unmirrorWinding(geometry)
      return geometry
    })
    let merged: THREE.BufferGeometry | null = null
    try {
      merged = BufferGeometryUtils.mergeGeometries(geometries)
    } finally {
      for (const geometry of geometries) geometry.dispose()
    }
    if (!merged) continue
    for (const mesh of meshes) {
      removedGeometries.add(mesh.geometry)
      mesh.parent?.remove(mesh)
    }
    const combined = new THREE.Mesh(merged, material)
    combined.name = `${group.name || 'object'}_${material.name}`
    group.add(combined)
  }
  disposeUnusedGeometries(root, removedGeometries)
}

const ANIMATION_LIMITS = { clips: 32, duration: 120, values: 200_000 }

/**
 * The module's clips (`group.animations`, as in any three.js project), with
 * every track rebound to its target's uuid: names like `part:door.quaternion`
 * do not survive three's track-name parser, and part objects are renamed for
 * glTF. Returns the clips and the objects they animate.
 */
function readAnimations(built: THREE.Object3D, root: THREE.Object3D) {
  const clips = (built.animations ?? []).filter(Boolean)
  if (clips.length > ANIMATION_LIMITS.clips) {
    throw new Error(`${clips.length} animation clips exceeds the ${ANIMATION_LIMITS.clips} limit`)
  }
  const objects: THREE.Object3D[] = []
  root.traverse((object) => objects.push(object))
  const byLongestName = objects
    .filter((object) => object.name)
    .sort((a, b) => b.name.length - a.name.length)
  const animated = new Set<THREE.Object3D>()
  const names = new Set<string>()
  let values = 0
  for (const clip of clips) {
    if (!(clip instanceof THREE.AnimationClip)) {
      throw new Error('group.animations must hold THREE.AnimationClip instances')
    }
    if (names.has(clip.name)) throw new Error(`Two animation clips are named "${clip.name}"`)
    names.add(clip.name)
    if (!(clip.duration > 0 && clip.duration <= ANIMATION_LIMITS.duration)) {
      throw new Error(
        `Clip "${clip.name}" lasts ${clip.duration} s; clips run 0–${ANIMATION_LIMITS.duration} s`,
      )
    }
    for (const track of clip.tracks) {
      const target =
        objects.find((object) => track.name.startsWith(`${object.uuid}.`)) ??
        byLongestName.find((object) => track.name.startsWith(`${object.name}.`))
      if (!target) {
        throw new Error(
          `Track "${track.name}" in clip "${clip.name}" targets no object: name the target <objectName>.<property> or <object.uuid>.<property>`,
        )
      }
      const property = track.name.slice(
        (track.name.startsWith(`${target.uuid}.`) ? target.uuid : target.name).length + 1,
      )
      track.name = `${target.uuid}.${property}`
      animated.add(target)
      values += track.values.length
      for (const value of track.values) {
        if (!Number.isFinite(value)) throw new Error(`Clip "${clip.name}" has non-finite keyframes`)
      }
    }
  }
  if (values > ANIMATION_LIMITS.values) {
    throw new Error(
      `Animations hold ${values} keyframe values; the limit is ${ANIMATION_LIMITS.values}`,
    )
  }
  return { clips, animated }
}

const SAMPLE_FPS = 30
const MAX_SAMPLES = 900

/**
 * glTF stores only position, quaternion and scale tracks, and the exporter
 * silently drops the rest (an Euler `rotation[y]` track, a `position[x]`
 * one). So each clip is played once in a mixer and the transforms it
 * produces are sampled back as position / quaternion / scale tracks: any
 * track that moves objects survives, however the module wrote it.
 */
function sampleTransformClips(root: THREE.Object3D, clips: THREE.AnimationClip[]) {
  const mixer = new THREE.AnimationMixer(root)
  const sampled: THREE.AnimationClip[] = []
  for (const clip of clips) {
    const targets = [
      ...new Set(
        clip.tracks
          .map((track) => root.getObjectByProperty('uuid', track.name.split('.')[0]!))
          .filter((object): object is THREE.Object3D => Boolean(object)),
      ),
    ]
    const rest = targets.map((object) => ({
      position: object.position.clone(),
      quaternion: object.quaternion.clone(),
      scale: object.scale.clone(),
    }))
    const count = Math.min(MAX_SAMPLES, Math.ceil(clip.duration * SAMPLE_FPS) + 1)
    const times = Array.from({ length: count }, (_, i) => (clip.duration * i) / (count - 1))
    const values = targets.map(() => ({
      position: [] as number[],
      quaternion: [] as number[],
      scale: [] as number[],
    }))
    const action = mixer.clipAction(clip)
    // Played once and held: a looping action wraps to its first frame at the
    // clip's end, so `open` would be stored ending closed.
    action.setLoop(THREE.LoopOnce, 1)
    action.clampWhenFinished = true
    action.play()
    for (const time of times) {
      mixer.setTime(time)
      targets.forEach((object, k) => {
        values[k]!.position.push(...object.position.toArray())
        values[k]!.quaternion.push(...object.quaternion.toArray())
        values[k]!.scale.push(...object.scale.toArray())
      })
    }
    action.stop()
    mixer.uncacheClip(clip)
    const tracks: THREE.KeyframeTrack[] = []
    targets.forEach((object, k) => {
      const { position, quaternion, scale } = rest[k]!
      object.position.copy(position)
      object.quaternion.copy(quaternion)
      object.scale.copy(scale)
      const moves = (series: number[], base: number[]) =>
        series.some((value, i) => Math.abs(value - base[i % base.length]!) > 1e-6)
      const v = values[k]!
      if (moves(v.position, position.toArray()))
        tracks.push(new THREE.VectorKeyframeTrack(`${object.uuid}.position`, times, v.position))
      if (moves(v.quaternion, quaternion.toArray()))
        tracks.push(
          new THREE.QuaternionKeyframeTrack(`${object.uuid}.quaternion`, times, v.quaternion),
        )
      if (moves(v.scale, scale.toArray()))
        tracks.push(new THREE.VectorKeyframeTrack(`${object.uuid}.scale`, times, v.scale))
    })
    if (tracks.length === 0) {
      throw new Error(
        `Clip "${clip.name}" moves nothing: only position, rotation and scale animate (material or visibility tracks do not)`,
      )
    }
    sampled.push(new THREE.AnimationClip(clip.name, clip.duration, tracks))
  }
  root.updateWorldMatrix(true, true)
  return sampled
}

type UvDocument = {
  nodes?: { name?: string; mesh?: number; children?: number[] }[]
  meshes?: {
    primitives: { mode?: number; material?: number; attributes: Record<string, number> }[]
  }[]
  materials?: { name?: string; occlusionTexture?: { texCoord?: number } }[]
}

/** Audit the emitted attributes after clipping, merging and export. No UVs are synthesized. */
export function inspectGeometryUvs(glb: ArrayBuffer) {
  const view = new DataView(glb)
  if (
    glb.byteLength < 20 ||
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== glb.byteLength ||
    view.getUint32(16, true) !== 0x4e4f534a
  )
    throw new Error('Expected binary glTF 2.0')
  const json = new Uint8Array(glb, 20, view.getUint32(12, true))
  const doc: UvDocument = JSON.parse(new TextDecoder().decode(json))
  const helpers = helperMeshIndices(doc.nodes ?? [])
  const diagnostics: UvDiagnostic[] = []
  const missingUv2Slots = new Set<string>()
  let primitiveCount = 0
  let missingTexcoord0 = 0
  let missingAoTexcoord = 0
  for (const [mesh, entry] of (doc.meshes ?? []).entries()) {
    if (helpers.has(mesh)) continue
    for (const [primitive, part] of entry.primitives.entries()) {
      if ((part.mode ?? 4) < 4) continue
      primitiveCount++
      const material = part.material === undefined ? undefined : doc.materials?.[part.material]
      const slot = material?.name?.replace(/^slot_/, '')
      if (part.attributes.TEXCOORD_0 === undefined) {
        missingTexcoord0++
        diagnostics.push({
          severity: 'warning',
          code: 'missing_texcoord_0',
          attribute: 'TEXCOORD_0',
          mesh,
          primitive,
          slot,
        })
      }
      if (slot && part.attributes.TEXCOORD_2 === undefined) missingUv2Slots.add(slot)
      // The exporter uses texture.channel directly. Default AO shares UV0 and its warning.
      const channel = material?.occlusionTexture?.texCoord ?? 0
      const attribute = `TEXCOORD_${channel}`
      if (channel > 0 && part.attributes[attribute] === undefined) {
        missingAoTexcoord++
        diagnostics.push({
          severity: 'warning',
          code: 'missing_ao_texcoord',
          attribute,
          mesh,
          primitive,
          slot,
        })
      }
    }
  }
  const uv: GeometryUvReport = {
    primitiveCount,
    missingTexcoord0,
    missingAoTexcoord,
    missingUv2Slots: [...missingUv2Slots],
  }
  return { uv, diagnostics }
}

/** Outlines keep at most this many corners; a 64-sided circle reads the same with 16. */
const MAX_OUTLINE_POINTS = 16

function thin<T>(points: T[]): T[] {
  if (points.length <= MAX_OUTLINE_POINTS) return points
  const step = points.length / MAX_OUTLINE_POINTS
  return Array.from({ length: MAX_OUTLINE_POINTS }, (_, i) => points[Math.floor(i * step)]!)
}

function outlineArea(polygon: [number, number][]): number {
  let area = 0
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    area += polygon[j]![0] * polygon[i]![1] - polygon[i]![0] * polygon[j]![1]
  }
  return Math.abs(area) / 2
}

const manifestBytes = (manifest: GeometryArtifactManifest) =>
  new TextEncoder().encode(JSON.stringify(manifest)).byteLength

/**
 * The manifest rides inline in the node, so it stays under
 * GEOMETRY_MANIFEST_MAX_BYTES: outlines are thinned (cutter footprints only
 * when still over, since a coarser footprint changes the hole), then the smallest
 * surfaces and undersides go first (placement falls back to the bounds there),
 * then trailing part entries. The build itself never fails over its size.
 */
function compactManifest(manifest: CompiledManifest): CompiledManifest {
  const next = {
    ...manifest,
    surfaces: manifest.surfaces.map((surface) => ({ ...surface, polygon: thin(surface.polygon) })),
    undersides: manifest.undersides.map((underside) => ({
      ...underside,
      polygon: thin(underside.polygon),
    })),
  }
  const bySize = (a: { polygon: [number, number][] }, b: { polygon: [number, number][] }) =>
    outlineArea(b.polygon) - outlineArea(a.polygon)
  next.surfaces.sort(bySize)
  next.undersides.sort(bySize)
  if (manifestBytes(next) > GEOMETRY_MANIFEST_MAX_BYTES) {
    next.cutters = next.cutters?.map((cutter) => ({ ...cutter, polygon: thin(cutter.polygon) }))
  }
  while (manifestBytes(next) > GEOMETRY_MANIFEST_MAX_BYTES) {
    const last = (list: { polygon: [number, number][] }[]) =>
      list.length ? outlineArea(list[list.length - 1]!.polygon) : Number.POSITIVE_INFINITY
    if (next.surfaces.length || next.undersides.length) {
      if (last(next.surfaces) <= last(next.undersides)) next.surfaces.pop()
      else next.undersides.pop()
    } else if (next.parts.length) next.parts.pop()
    else break
  }
  return next
}

function hasCanonicalObject(candidate: THREE.Object3D, canonicalObjects: Set<THREE.Object3D>) {
  let shared = false
  candidate.traverse((child) => {
    if (canonicalObjects.has(child)) shared = true
  })
  return shared
}

function isFiniteAttribute(
  attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
): boolean {
  if ((attr as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) {
    const ib = attr as THREE.InterleavedBufferAttribute
    for (let i = 0; i < ib.count; i++) {
      for (let k = 0; k < ib.itemSize; k++) {
        if (!Number.isFinite(ib.getComponent(i, k))) return false
      }
    }
    return true
  }
  if ('isFloat16BufferAttribute' in attr && attr.isFloat16BufferAttribute) {
    const array = (attr as THREE.Float16BufferAttribute).array
    for (let i = 0; i < array.length; i++) {
      if (!Number.isFinite(THREE.DataUtils.fromHalfFloat(array[i]!))) return false
    }
    return true
  }
  const array = (attr as THREE.BufferAttribute).array
  for (let i = 0; i < array.length; i++) {
    if (!Number.isFinite(array[i])) return false
  }
  return true
}

function hasFiniteMeshData(mesh: THREE.Mesh): boolean {
  for (let i = 0; i < mesh.matrixWorld.elements.length; i++) {
    if (!Number.isFinite(mesh.matrixWorld.elements[i])) return false
  }
  const instanced = mesh as THREE.InstancedMesh
  if (instanced.isInstancedMesh) {
    if (!Number.isInteger(instanced.count) || instanced.count < 0) return false
    const matrices = instanced.instanceMatrix.array
    for (let i = 0; i < instanced.count * 16; i++) {
      if (!Number.isFinite(matrices[i])) return false
    }
    if (instanced.instanceColor && !isFiniteAttribute(instanced.instanceColor)) return false
  }
  const position = mesh.geometry.getAttribute('position')
  if (!position || position.count <= 0) return false
  const { start: drawStart, count: drawCount } = mesh.geometry.drawRange
  if (!Number.isFinite(drawStart) || drawStart < 0 || Number.isNaN(drawCount) || drawCount < 0) {
    return false
  }
  for (const attr of Object.values(mesh.geometry.attributes)) {
    if (!isFiniteAttribute(attr)) return false
  }
  for (const targetAttrs of Object.values(mesh.geometry.morphAttributes)) {
    for (const attr of targetAttrs) {
      if (!isFiniteAttribute(attr)) return false
    }
  }
  if (mesh.morphTargetInfluences) {
    for (const weight of mesh.morphTargetInfluences) {
      if (!Number.isFinite(weight)) return false
    }
  }
  const index = mesh.geometry.index
  if (index) {
    for (let i = 0; i < index.count; i++) {
      const v = index.getX(i)
      if (!Number.isInteger(v) || v < 0 || v >= position.count) return false
    }
  }
  return true
}

/**
 * Everything after a module has built its object, whatever the language:
 * re-origins it for its mount (or, built for a host's inputs, cuts it to the
 * floor or face they describe and measures how much of it the build covers), reads the conventions into the manifest,
 * samples its clips and exports the GLB. `built.animations` holds its clips.
 */
export async function finishBuild({
  built,
  mount,
  specs,
  params,
  code,
  language,
  inputs,
  usageShape,
  buildLod,
  pipeline,
}: {
  pipeline?: AssetCompilerPipelineOptions
  buildLod?: (level: 1 | 2) => unknown
  built: THREE.Object3D
  mount: GeometryScriptMount
  specs: GeometryScriptParamSpec[]
  params: Record<string, GeometryScriptParamValue>
  code: string
  language: GeometryScriptLanguage
  /**
   * What the host built it for (`compileGeometryScript`'s `inputs`): the build stays where it
   * stands, in the host's frame, and is cut to the floor or face they describe.
   */
  inputs?: Record<string, unknown>
  usageShape?: boolean
}): Promise<GeometryScriptCompileOutput> {
  const root = new THREE.Group()
  root.name = 'pascal_script_root'
  root.add(built)
  const region = inputs && hostRegion(inputs)
  // A build cut to a host is clipped copy by copy; any other keeps its instancing.
  if (region) {
    const repeatCount = effectiveRepeatCount(visibleMeshes(root, true), pipeline?.repeatCount)
    pipeline = { ...pipeline, repeatCount }
    expandInstances(root)
  }
  applyDrawRanges(root)
  // A build that is itself an InstancedMesh has given its place to its group.
  const model = root.children[0]!
  const box = visibleBounds(root)
  if (box.isEmpty()) throw new Error('build() returned no visible meshes')
  if (![box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z].every(Number.isFinite)) {
    throw unmeasurable(root)
  }
  if (!inputs) model.position.sub(originFor(box, mount))
  root.updateWorldMatrix(true, true)

  const read = readAnimations(model, root)
  const clips = sampleTransformClips(root, read.clips)
  const animated = read.animated
  let coverage: Coverage | null = null
  if (region) {
    cutToRegion(visibleMeshes(root), region, box)
    if (visibleBounds(root).isEmpty()) {
      throw new Error(
        `Nothing the build made lies on its ${region.axis === 'y' ? 'floor' : 'face'}: everything is outside it or in its openings.`,
      )
    }
    coverage = measureCoverage(visibleMeshes(root), region)
  }
  shareStaticMaterials(root, animated)
  bakeBackFaces(root)
  const conventions = readConventions(root)
  if (conventions.triangles > GEOMETRY_SCRIPT_LIMITS.triangles) {
    throw new Error(
      `${conventions.triangles} triangles exceeds the ${GEOMETRY_SCRIPT_LIMITS.triangles} limit (an InstancedMesh's geometry counts once)`,
    )
  }
  if (conventions.instances > GEOMETRY_SCRIPT_LIMITS.instances) {
    throw new Error(
      `${conventions.instances} instanced copies exceeds the ${GEOMETRY_SCRIPT_LIMITS.instances} limit`,
    )
  }
  if (conventions.drawnTriangles > GEOMETRY_SCRIPT_LIMITS.drawnTriangles) {
    throw new Error(
      `${conventions.drawnTriangles} triangles drawn exceeds the ${GEOMETRY_SCRIPT_LIMITS.drawnTriangles} limit (every instanced copy counts)`,
    )
  }
  if (conventions.materialCount > GEOMETRY_SCRIPT_LIMITS.materials) {
    throw new Error(
      `${conventions.materialCount} materials exceeds the ${GEOMETRY_SCRIPT_LIMITS.materials} limit`,
    )
  }

  const flat = expandedCopy(root)
  const { surfaces, undersides } = analyseGeometry(flat, conventions.parts)
  const shape = usageShape ? readUsageShape(visibleMeshes(flat)) : null
  const cutters = readCutters(flat, mount)
  const meshes = visibleMeshes(root, true)
  // Lights are manifest entries (readConventions removed them from the tree): they stay on the
  // node outside every visual tier, so a lamp's meshes still get their LOD1 / LOD2.
  const eligible =
    !clips.length &&
    !meshes.some(
      (m) =>
        (m as THREE.SkinnedMesh).isSkinnedMesh || Object.keys(m.geometry.morphAttributes).length,
    )
  const canonicalObjects = new Set<THREE.Object3D>()
  const canonicalGeometries = new Set<THREE.BufferGeometry>()
  const recordCanonical = (tree: THREE.Object3D) => {
    tree.traverse((child) => {
      canonicalObjects.add(child)
      if ((child as THREE.Mesh).isMesh && (child as THREE.Mesh).geometry) {
        canonicalGeometries.add((child as THREE.Mesh).geometry)
      }
    })
  }
  recordCanonical(root)
  const passes = await prepareAssetPipeline(root, pipeline, {
    eligible,
    meshes,
    bounds: visibleBounds(root),
  })
  const { candidates } = passes
  if (candidates[0]) {
    mergeByPartAndMaterial(candidates[0].root, new Set())
    weldVertices(candidates[0].root)
  }
  if (region && candidates[1]) {
    cutToRegion(visibleMeshes(candidates[1].root), region, box)
  }
  // Freeze LOD0 (bounds, GLB, plain geometry, and hash) before invoking custom buildLod hooks so
  // even a hook that reparents canonical descendants cannot alter the canonical asset.
  mergeByPartAndMaterial(root, animated)
  weldVertices(root)
  recordCanonical(root)
  const stats = geometryStats(root, animated)
  const bounds = visibleBounds(root)
  const glb = await passes.exportBase(clips)
  const embeddedTextures = inspectGlbEmbeddedTextures(new Uint8Array(glb))
  const { uv, diagnostics } = inspectGeometryUvs(glb)
  const plainGeometry = scriptPlainGeometry(root)
  const sha256 = await digest(glb)
  if (buildLod && candidates.length) {
    for (const level of [1, 2] as const) {
      try {
        const proxy = await buildLod(level)
        if (!(proxy instanceof THREE.Object3D) || hasCanonicalObject(proxy, canonicalObjects)) {
          continue
        }
        const limits = readConventions(proxy)
        if (
          limits.instances > GEOMETRY_SCRIPT_LIMITS.instances ||
          limits.triangles > GEOMETRY_SCRIPT_LIMITS.triangles ||
          limits.drawnTriangles > GEOMETRY_SCRIPT_LIMITS.drawnTriangles ||
          limits.materialCount > GEOMETRY_SCRIPT_LIMITS.materials ||
          limits.lights.length
        )
          continue
        if (!inputs) proxy.position.sub(originFor(box, mount))
        proxy.updateWorldMatrix(true, true)
        const preCutMeshes = visibleMeshes(proxy, true)
        if (!preCutMeshes.length || !preCutMeshes.every(hasFiniteMeshData)) continue
        applyDrawRanges(proxy)
        if (region) {
          for (const m of visibleMeshes(proxy)) {
            if (canonicalGeometries.has(m.geometry)) m.geometry = m.geometry.clone()
          }
          cutToRegion(visibleMeshes(proxy), region, box)
          proxy.updateWorldMatrix(true, true)
        }
        const b = visibleBounds(proxy)
        const tolerance = Math.max(0.001, bounds.getSize(new THREE.Vector3()).length() * 0.04)
        if (
          b.isEmpty() ||
          ![...b.min.toArray(), ...b.max.toArray()].every(Number.isFinite) ||
          b.min.distanceTo(bounds.min) > tolerance ||
          b.max.distanceTo(bounds.max) > tolerance
        )
          continue
        const proxyMeshes = visibleMeshes(proxy, true)
        if (!proxyMeshes.length || !proxyMeshes.every(hasFiniteMeshData)) continue
        const slots = [
          ...new Set(
            proxyMeshes.flatMap((m) =>
              [m.material].flat().map((mat) => mat.name.replace(/^slot_/, '')),
            ),
          ),
        ]
        if (!slots.every((id) => conventions.slots.some((slot) => slot.id === id))) continue
        if (
          level === 2 &&
          (proxyMeshes.length !== 1 ||
            proxyMeshes.some((m) =>
              [m.material]
                .flat()
                .some(
                  (mat) =>
                    mat.transparent ||
                    mat.opacity < 1 ||
                    mat.alphaTest > 0 ||
                    Object.values(mat).some((value) => value?.isTexture),
                ),
            ))
        )
          continue
        const triangles = proxyMeshes.reduce((n, m) => {
          const count = (m.geometry.index?.count ?? m.geometry.getAttribute('position').count) / 3
          const instanced = m as THREE.InstancedMesh
          return n + count * (instanced.isInstancedMesh ? instanced.count : 1)
        }, 0)
        if (triangles > (level === 2 ? 48 : 0.35 * conventions.drawnTriangles)) continue
        candidates[level - 1] = { root: proxy, slots }
      } catch {
        /* Invalid authored proxies fall back to the automatic tier. */
      }
    }
  }
  const visual = await passes.encodeLods(glb)
  if (visual) {
    for (const tier of [1, 2] as const) {
      const lod = visual.lods[`lod${tier}`]
      if (lod.kind !== 'mesh') continue
      const payload = visual.sidecars[lod.artifact]
      if (payload) {
        for (const warning of inspectGeometryUvs(payload).diagnostics)
          diagnostics.push({ ...warning, tier })
      }
    }
  }
  return {
    ...(visual && { sidecars: visual.sidecars }),
    diagnostics: [...diagnostics, ...passes.diagnostics(conventions.drawnTriangles, visual?.lods)],
    glb,
    geometry: plainGeometry,
    sha256,
    script: await digest(new TextEncoder().encode(code)),
    language,
    mount,
    params,
    manifest: compactManifest({
      uv,
      ...(visual && { lods: visual.lods }),
      bounds: { min: vec(bounds.min), max: vec(bounds.max) },
      params: specs,
      parts: conventions.parts,
      surfaces,
      undersides,
      slots: conventions.slots,
      anchors: conventions.anchors,
      lights: conventions.lights,
      animations: clips.map((clip) => ({
        name: clip.name,
        duration: Math.round(clip.duration * 1000) / 1000,
      })),
      cutters,
      cutout: conventions.cutout,
      collider: conventions.collider,
      triangles: conventions.drawnTriangles,
      stats: embeddedTextures.count ? { ...stats, embeddedTextures } : stats,
      ...(shape ? { shape } : {}),
      ...coverage,
    }),
  }
}

// A deterrent, not the isolation boundary: hosts run this in a locked-down worker or process.
export const SOURCE_GUARD =
  /\bimport\s*\(|\beval\s*\(|\bFunction\s*\(|\.constructor\s*\(|\bprocess\b|\brequire\s*\(/

export function assertScriptSize(code: string) {
  if (new TextEncoder().encode(code).byteLength > GEOMETRY_SCRIPT_MAX_BYTES) {
    throw new Error(`The script is longer than ${GEOMETRY_SCRIPT_MAX_BYTES / 1024} KiB`)
  }
}

export async function compileGeometryScript(
  input: GeometryScriptCompileInput,
): Promise<GeometryScriptCompileOutput> {
  assertScriptSize(input.code)
  if (SOURCE_GUARD.test(input.code)) {
    throw new Error(
      'Geometry scripts cannot use dynamic import, eval, Function constructors, process or require',
    )
  }
  const body = transformModule(input.code, MODULES)
  // Evaluating the model's module is the compiler's job; callers run it in a locked-down worker.
  const factory = new Function('__modules', 'THREE', 'lib', body) as (
    modules: ModuleTable,
    three: typeof THREE,
    lib: typeof LIB,
  ) => {
    build?: unknown
    lodPolicy?: unknown
    buildLod?: (ctx: unknown) => unknown
    params?: unknown
    mount?: unknown
  }
  const exported = factory(MODULES, THREE, LIB)
  if (typeof exported.build !== 'function') {
    throw new Error('The script must `export default function build({ params, THREE, lib })`')
  }
  const pipeline = pipelineOptions(input, exported.lodPolicy)
  const mount = (exported.mount ?? 'floor') as GeometryScriptMount
  if (!MOUNTS.has(mount)) throw new Error(`\`mount\` must be one of ${[...MOUNTS].join(', ')}`)
  const specs = readParamSpecs(exported.params)
  const params = resolveParams(specs, input.params ?? {})

  const inputs = input.inputs ?? {}
  const built = await (exported.build as (ctx: unknown) => unknown)({
    params: { ...params, ...inputs },
    inputs,
    THREE,
    lib: LIB,
  })
  if (!(built instanceof THREE.Object3D)) {
    throw new Error('build() must return a THREE.Object3D (usually a THREE.Group)')
  }

  return finishBuild({
    built,
    mount,
    specs,
    params,
    code: input.code,
    language: 'three',
    buildLod: exported.buildLod
      ? (level) =>
          exported.buildLod!({ level, params: { ...params, ...inputs }, inputs, THREE, lib: LIB })
      : undefined,
    inputs: input.inputs,
    usageShape: input.usageShape,
    pipeline,
  })
}
