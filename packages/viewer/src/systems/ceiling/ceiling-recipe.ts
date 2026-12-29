import {
  type AnyNode,
  type AnyNodeId,
  CEILING_SLOT_DEFAULT_COLOR,
  CEILING_SURFACE_ROLE,
  type CeilingNode,
  type CeilingOrnaments,
  type CeilingSurfaceCell,
  ceilingCapLift,
  ceilingOrnaments,
  ceilingPaintRegions,
  computeCeilingSurfaceCells,
  difference,
  getEffectiveCutterNode,
  hostedCutterHoles,
  type MaterialSchema,
  type MultiPolygon,
  nodeRegistry,
  roomCeilingSuppressed,
  union,
} from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type MaterialSlotDescriptor,
  type PlainGeometryInput,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { isStrictInteriorHole, mergeSurfaceHolePolygons } from '../surface-hole-geometry'
import {
  buildCeilingFrameGeometry,
  buildCeilingMedallionGeometry,
  resolveMedallionCenter,
} from './ceiling-ornament-geometry'
import { CEILING_RIBS_PART, ceilingRibsSlots } from './ceiling-ribs'
import { ceilingVaultArea, ceilingVaultMeshes } from './ceiling-vault-geometry'

/** Name of the meshes a ceiling draws its paint regions with, one per region. */
export const CEILING_REGION_MESH = 'ceiling-region'

/**
 * Name of the mesh that draws a ceiling's upper face while `showCeilingTops` is on. It shares the
 * full ceiling geometry and stands on top of the ceiling's build-up.
 */
export const CEILING_CAP_MESH = 'ceiling-cap'

/** The part and slot of a ceiling's sculpted medallion. */
export const CEILING_MEDALLION_MESH = 'ceiling-medallion'

/** The part and slot of a ceiling's moulded frame. */
export const CEILING_FRAME_MESH = 'ceiling-frame'

export const CEILING_ORNAMENT_DEFAULT_COLOR = '#f5f2eb'

export interface CeilingGeometryDeps {
  suppressed?: boolean
  ornaments?: CeilingOrnaments
  extraHoles?: Array<Array<[number, number]>>
  paintRegions?: ReturnType<typeof ceilingPaintRegions>
  capLift?: number
  grid?: boolean
  capColor?: string
}

function ensureUv2Attribute(geometry: THREE.BufferGeometry) {
  const uv = geometry.getAttribute('uv')
  if (!uv) return
  geometry.setAttribute('uv2', new THREE.Float32BufferAttribute(Array.from(uv.array), 2))
}

function createDegenerateCeilingGeometry(): THREE.BufferGeometry {
  // A degenerate ceiling (fewer than 3 points, e.g. mid-edit) still gets a
  // non-empty position buffer — three zero-vertices forming one invisible
  // triangle so WebGPU vertex buffer slot 0 is never unbound.
  const degenerate = new THREE.BufferGeometry()
  degenerate.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(9), 3))
  degenerate.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(9), 3))
  degenerate.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(6), 2))
  degenerate.setAttribute('uv2', new THREE.Float32BufferAttribute(new Float32Array(6), 2))
  return degenerate
}

/** Flat geometry for level-XZ pieces, laid out the way `generateCeilingGeometry` lays a ceiling. */
export function flatCeilingGeometry(pieces: MultiPolygon): THREE.BufferGeometry {
  const parts = pieces
    .filter((piece) => piece.outer.length >= 3)
    .map((piece) => {
      const shape = new THREE.Shape(piece.outer.map(([x, z]) => new THREE.Vector2(x, -z)))
      for (const hole of piece.holes)
        if (hole.length >= 3)
          shape.holes.push(new THREE.Path(hole.map(([x, z]) => new THREE.Vector2(x, -z))))
      const geometry = new THREE.ShapeGeometry(shape)
      geometry.rotateX(-Math.PI / 2)
      geometry.computeVertexNormals()
      ensureUv2Attribute(geometry)
      return geometry
    })
  if (parts.length === 0) return createDegenerateCeilingGeometry()
  if (parts.length === 1) return parts[0]!
  const merged = mergeGeometries(parts) ?? parts[0]!
  for (const part of parts) if (part !== merged) part.dispose()
  return merged
}

/**
 * Generates flat ceiling geometry from polygon (no extrusion).
 *
 * `extraHoles` are transient, derived cutouts (e.g. recessed-fixture
 * footprints) that are cut alongside the node's persisted `holes` but never
 * stored on the node — they are recomputed on every rebuild.
 */
export function generateCeilingGeometry(
  ceilingNode: CeilingNode,
  extraHoles: Array<Array<[number, number]>> = [],
): THREE.BufferGeometry {
  const polygon = ceilingNode.polygon

  if (polygon.length < 3) {
    return createDegenerateCeilingGeometry()
  }

  const holes = [...mergeSurfaceHolePolygons(ceilingNode.holes || []), ...extraHoles]
  // An opening that runs past the ceiling's edge (a stair up to a wall) cuts the outline itself.
  if (holes.some((hole) => hole.length >= 3 && !isStrictInteriorHole(polygon, hole)))
    return flatCeilingGeometry(difference([{ outer: polygon, holes: [] }], union(holes)))

  const shape = new THREE.Shape()
  const firstPt = polygon[0]!
  shape.moveTo(firstPt[0], -firstPt[1])
  for (let i = 1; i < polygon.length; i++) {
    const pt = polygon[i]!
    shape.lineTo(pt[0], -pt[1])
  }
  shape.closePath()

  for (const holePolygon of holes) {
    if (holePolygon.length < 3) continue
    const holePath = new THREE.Path()
    const holeFirstPt = holePolygon[0]!
    holePath.moveTo(holeFirstPt[0], -holeFirstPt[1])
    for (let i = 1; i < holePolygon.length; i++) {
      const pt = holePolygon[i]!
      holePath.lineTo(pt[0], -pt[1])
    }
    holePath.closePath()
    shape.holes.push(holePath)
  }

  const geometry = new THREE.ShapeGeometry(shape)
  geometry.rotateX(-Math.PI / 2)
  geometry.computeVertexNormals()
  ensureUv2Attribute(geometry)

  return geometry
}

export function collectCeilingHoles(
  ceiling: CeilingNode,
  nodes: Readonly<Record<string, AnyNode>>,
): Array<Array<[number, number]>> {
  // Only the ceiling's own children can bind to it.
  const hosted: Record<string, AnyNode> = { [ceiling.id]: ceiling }
  for (const childId of ceiling.children ?? []) {
    const child = nodes[childId as AnyNodeId]
    if (child) hosted[child.id] = getEffectiveCutterNode(child)
  }
  const holes = hostedCutterHoles(ceiling, hosted)

  // Cross-host live previews from API v1 plugins have no child on this ceiling yet.
  for (const [, def] of nodeRegistry.entries())
    holes.push(...(def.capabilities?.ceilingCut?.holesFor?.(ceiling) ?? []))

  return holes
}

export function resolveCeilingGeometryDependencies(
  node: CeilingNode,
  nodes: Readonly<Record<string, AnyNode>>,
  extraHoles?: Array<Array<[number, number]>>,
): CeilingGeometryDeps {
  if (roomCeilingSuppressed(node, nodes)) return { suppressed: true }
  const paintRegions = node.polygon.length >= 3 ? ceilingPaintRegions(node, nodes) : []
  const capLift = ceilingCapLift(node, nodes)
  let resolvedHoles = extraHoles
  if (!resolvedHoles) {
    const hosted: Record<string, AnyNode> = { [node.id]: node }
    for (const childId of node.children ?? []) {
      const child = nodes[childId as AnyNodeId]
      if (child) hosted[child.id] = child
    }
    resolvedHoles = hostedCutterHoles(node, hosted)
  }
  const ornaments = node.polygon.length >= 3 ? ceilingOrnaments(node, nodes) : {}
  return {
    extraHoles: resolvedHoles,
    paintRegions,
    capLift,
    ...(ornaments.medallion || ornaments.frame ? { ornaments } : {}),
  }
}

function finishToSlotDescriptor(
  slotId: string,
  finish: MaterialSchema | string | undefined,
  fallback: MaterialSlotDescriptor,
): MaterialSlotDescriptor {
  if (!finish) return { ...fallback, slotId }
  if (typeof finish === 'string') {
    return {
      slotId,
      surfaceRole: 'ceiling',
      materialRef: finish,
      defaultRef: CEILING_SLOT_DEFAULT_COLOR,
    }
  }
  return {
    slotId,
    surfaceRole: 'ceiling',
    material: finish,
    defaultRef: CEILING_SLOT_DEFAULT_COLOR,
  }
}

export function ceilingMaterialSlots(
  node: CeilingNode,
  cells?: readonly CeilingSurfaceCell[],
  ornaments?: CeilingOrnaments,
): MaterialSlotDescriptor[] {
  const surfaceRef = node.slots?.surface
  const surfaceDescriptor: MaterialSlotDescriptor = {
    slotId: CEILING_SURFACE_ROLE,
    surfaceRole: 'ceiling',
    materialRef: surfaceRef,
    presetRef: !surfaceRef ? node.materialPreset : undefined,
    material: !surfaceRef && !node.materialPreset ? node.material : undefined,
    defaultRef: CEILING_SLOT_DEFAULT_COLOR,
  }
  const descriptors: MaterialSlotDescriptor[] = [surfaceDescriptor]
  for (const cell of cells ?? []) {
    if (cell.role === CEILING_SURFACE_ROLE) continue
    descriptors.push(finishToSlotDescriptor(cell.role, cell.finish, surfaceDescriptor))
  }
  descriptors.push(...ceilingRibsSlots(node))
  if (ornaments?.medallion)
    descriptors.push(
      ornamentSlot(CEILING_MEDALLION_MESH, ornaments.medallion.finish, surfaceDescriptor),
    )
  if (ornaments?.frame)
    descriptors.push(ornamentSlot(CEILING_FRAME_MESH, ornaments.frame.finish, surfaceDescriptor))
  return descriptors
}

/** An ornament without a finish of its own wears the ceiling's, and plaster when it has none. */
function ornamentSlot(
  slotId: string,
  finish: string | undefined,
  surface: MaterialSlotDescriptor,
): MaterialSlotDescriptor {
  return {
    ...(finish ? { surfaceRole: surface.surfaceRole, materialRef: finish } : surface),
    slotId,
    defaultRef: CEILING_ORNAMENT_DEFAULT_COLOR,
  }
}

/** The medallion and the frame, whose faces look down into the room. */
function ornamentParts(
  node: CeilingNode,
  ornaments: CeilingOrnaments,
  holes: Array<Array<[number, number]>>,
): PlainMeshPart[] {
  const center =
    ornaments.medallion && resolveMedallionCenter(node.polygon, holes, ornaments.medallion)
  const built = [
    {
      name: CEILING_MEDALLION_MESH,
      finish: ornaments.medallion?.finish,
      geometry:
        ornaments.medallion && center
          ? buildCeilingMedallionGeometry(ornaments.medallion, center)
          : null,
    },
    {
      name: CEILING_FRAME_MESH,
      finish: ornaments.frame?.finish,
      geometry: ornaments.frame
        ? buildCeilingFrameGeometry(node.polygon, holes, ornaments.frame)
        : null,
    },
  ]
  const parts: PlainMeshPart[] = []
  for (const { name, finish, geometry } of built) {
    if (!geometry) continue
    const part = geometryToPlainPart(geometry, {
      partId: name,
      name,
      materialSlot: name,
      userData: { __fromGeometry: true, wearsCeilingFinish: !finish },
    })
    geometry.dispose()
    if (part) parts.push({ ...part, side: 'front', occluder: false })
  }
  return parts
}

function geometryToPlainPart(
  geometry: THREE.BufferGeometry,
  options: {
    partId: string
    name: string
    materialSlot: string
    side?: PlainMeshPart['side']
    userData?: Record<string, unknown>
  },
): PlainMeshPart | null {
  const posAttr = geometry.getAttribute('position')
  if (!posAttr || posAttr.count === 0) return null
  const normAttr = geometry.getAttribute('normal')
  const uvAttr = geometry.getAttribute('uv')
  const uv2Attr = geometry.getAttribute('uv2')
  const idxAttr = geometry.getIndex()

  const positions = new Float32Array(posAttr.count * 3)
  const normals = new Float32Array(posAttr.count * 3)
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (let i = 0; i < posAttr.count; i += 1) {
    const px = posAttr.getX(i) === 0 ? 0 : posAttr.getX(i)
    const py = posAttr.getY(i) === 0 ? 0 : posAttr.getY(i)
    const pz = posAttr.getZ(i) === 0 ? 0 : posAttr.getZ(i)
    positions[i * 3] = px
    positions[i * 3 + 1] = py
    positions[i * 3 + 2] = pz
    if (px < minX) minX = px
    if (py < minY) minY = py
    if (pz < minZ) minZ = pz
    if (px > maxX) maxX = px
    if (py > maxY) maxY = py
    if (pz > maxZ) maxZ = pz

    const nx = normAttr ? (normAttr.getX(i) === 0 ? 0 : normAttr.getX(i)) : 0
    const ny = normAttr ? (normAttr.getY(i) === 0 ? 0 : normAttr.getY(i)) : 1
    const nz = normAttr ? (normAttr.getZ(i) === 0 ? 0 : normAttr.getZ(i)) : 0
    normals[i * 3] = nx
    normals[i * 3 + 1] = ny
    normals[i * 3 + 2] = nz
  }

  let uvs: Float32Array | undefined
  if (uvAttr) {
    uvs = new Float32Array(posAttr.count * 2)
    for (let i = 0; i < posAttr.count; i += 1) {
      uvs[i * 2] = uvAttr.getX(i) === 0 ? 0 : uvAttr.getX(i)
      uvs[i * 2 + 1] = uvAttr.getY(i) === 0 ? 0 : uvAttr.getY(i)
    }
  }
  let uvs2: Float32Array | undefined
  if (uv2Attr) {
    uvs2 = new Float32Array(posAttr.count * 2)
    for (let i = 0; i < posAttr.count; i += 1) {
      uvs2[i * 2] = uv2Attr.getX(i) === 0 ? 0 : uv2Attr.getX(i)
      uvs2[i * 2 + 1] = uv2Attr.getY(i) === 0 ? 0 : uv2Attr.getY(i)
    }
  }

  const indexCount = idxAttr ? idxAttr.count : posAttr.count
  const indices = posAttr.count > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount)
  if (idxAttr) {
    for (let i = 0; i < indexCount; i += 1) indices[i] = idxAttr.getX(i)
  } else {
    for (let i = 0; i < indexCount; i += 1) indices[i] = i
  }

  const part: PlainMeshPart = {
    partId: options.partId,
    name: options.name,
    materialSlot: options.materialSlot,
    surfaceRole: 'ceiling',
    ifcRole: 'covering',
    positions,
    normals,
    uvs,
    uvs2,
    indices,
    bounds: [minX, minY, minZ, maxX, maxY, maxZ],
    side: options.side ?? 'back',
    castShadow: true,
    receiveShadow: true,
    occluder: true,
    metadata: options.userData as PlainMeshPart['metadata'],
  }
  part.bufferHash = geometryBufferHash(part)
  return part
}

/**
 * Pure plain-buffer builder for ceiling undersides (unpainted base surface +
 * optional painted region cells). Placement (elevation / live offset) and
 * material finishes are excluded from `geometryHash`.
 */
export function buildPlainCeilingGeometry(
  input: PlainGeometryInput<CeilingNode>,
): PlainGeometryResult {
  const node = input.node
  const deps = (input.deps ?? {}) as CeilingGeometryDeps
  const extraHoles = deps.extraHoles ?? []
  const regions = node.polygon.length >= 3 ? (deps.paintRegions ?? []) : []

  const parts: PlainMeshPart[] = []
  let cells: CeilingSurfaceCell[] | null = null

  if (!deps.suppressed && node.polygon.length >= 3) {
    const holes = [...mergeSurfaceHolePolygons(node.holes || []), ...extraHoles]
    // A vault curves the underside only: the grid and the cap stay flat at the crown.
    const vault = ceilingVaultMeshes(node, holes)
    const undersideOf = vault?.underside ?? flatCeilingGeometry
    if (regions.length > 0) {
      cells = computeCeilingSurfaceCells(node.polygon, holes, regions)
      const surfaceCell = cells.find((cell) => cell.role === CEILING_SURFACE_ROLE)
      if (surfaceCell && surfaceCell.polygons.length > 0) {
        const geo = undersideOf(surfaceCell.polygons)
        try {
          const partMeta: Record<string, string | boolean> = {
            paintRole: CEILING_SURFACE_ROLE,
          }
          const part = geometryToPlainPart(geo, {
            partId: CEILING_SURFACE_ROLE,
            name: CEILING_SURFACE_ROLE,
            materialSlot: CEILING_SURFACE_ROLE,
            userData: partMeta,
          })
          if (part) parts.push(part)
        } finally {
          geo.dispose()
        }
      }
      for (const cell of cells) {
        if (cell.role === CEILING_SURFACE_ROLE || cell.polygons.length === 0) continue
        const geo = undersideOf(cell.polygons)
        try {
          const regionMeta: Record<string, string | boolean> = {
            paintRole: cell.role,
            __fromGeometry: true,
          }
          const part = geometryToPlainPart(geo, {
            partId: cell.role,
            name: CEILING_REGION_MESH,
            materialSlot: cell.role,
            userData: regionMeta,
          })
          if (part) parts.push(part)
        } finally {
          geo.dispose()
        }
      }
    } else {
      const geo = vault
        ? vault.underside(ceilingVaultArea(node.polygon, holes))
        : generateCeilingGeometry(node, extraHoles)
      try {
        const surfaceMeta: Record<string, string | boolean> = {
          paintRole: CEILING_SURFACE_ROLE,
        }
        const part = geometryToPlainPart(geo, {
          partId: CEILING_SURFACE_ROLE,
          name: CEILING_SURFACE_ROLE,
          materialSlot: CEILING_SURFACE_ROLE,
          userData: surfaceMeta,
        })
        if (part) parts.push(part)
      } finally {
        geo.dispose()
      }
    }
    const ribs = vault?.ribs()
    if (ribs) {
      const part = geometryToPlainPart(ribs, CEILING_RIBS_PART)
      if (part) parts.push(part)
      ribs.dispose()
    }
  }

  if (!deps.suppressed && node.polygon.length >= 3 && deps.ornaments)
    parts.push(
      ...ornamentParts(node, deps.ornaments, [
        ...mergeSurfaceHolePolygons(node.holes || []),
        ...extraHoles,
      ]),
    )

  if (!deps.suppressed && deps.grid) {
    const geometry = generateCeilingGeometry(node, extraHoles)
    try {
      const grid = geometryToPlainPart(geometry, {
        partId: 'ceiling-grid',
        name: 'ceiling-grid',
        materialSlot: 'ceiling-grid',
        userData: { pascalExport: 'strip' },
      })
      if (grid)
        parts.push({ ...grid, side: 'front', pickable: false, castShadow: false, occluder: false })
    } finally {
      geometry.dispose()
    }
  }
  if (!deps.suppressed && deps.capColor && node.polygon.length >= 3) {
    const geometry = generateCeilingGeometry(node, extraHoles)
    try {
      const cap = geometryToPlainPart(geometry, {
        partId: CEILING_CAP_MESH,
        name: CEILING_CAP_MESH,
        materialSlot: CEILING_CAP_MESH,
        userData: {},
      })
      if (cap) {
        cap.pickable = false
        cap.side = 'front'
        cap.castShadow = false
        cap.occluder = false
        cap.localMatrix = new Float64Array(
          new THREE.Matrix4().makeTranslation(0, deps.capLift ?? 0, 0).elements,
        )
        parts.push(cap)
      }
    } finally {
      geometry.dispose()
    }
  }
  const usedSlots = new Set(parts.map((part) => part.materialSlot))
  // A fully painted underside can still supply the grid and upper cap's colour.
  if (usedSlots.has(CEILING_CAP_MESH) || usedSlots.has('ceiling-grid'))
    usedSlots.add(CEILING_SURFACE_ROLE)
  const materialSlots = ceilingMaterialSlots(node, cells ?? undefined, deps.ornaments).filter(
    (slot) => usedSlots.has(slot.slotId),
  )

  if (usedSlots.has('ceiling-grid')) materialSlots.push({ slotId: 'ceiling-grid' })
  if (deps.capColor && usedSlots.has(CEILING_CAP_MESH))
    materialSlots.push({
      slotId: CEILING_CAP_MESH,
      surfaceRole: 'ceiling',
      material: {
        preset: 'custom',
        properties: {
          color: deps.capColor,
          roughness: 0.9,
          metalness: 0,
          opacity: 1,
          transparent: false,
          side: 'front',
        },
      },
    })
  return {
    parts,
    materialSlots,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'ceiling',
      builderVersion: 1,
      detail: input.detail,
      geometry: {
        parts: parts.map((part) => ({
          partId: part.partId,
          buffers: part.bufferHash!,
          side: part.side ?? 'back',
        })),
      },
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}

export function plainPartToOwnedGeometry(part: PlainMeshPart): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(part.positions.slice(), 3))
  geometry.setAttribute('normal', new THREE.BufferAttribute(part.normals.slice(), 3))
  if (part.uvs) geometry.setAttribute('uv', new THREE.BufferAttribute(part.uvs.slice(), 2))
  if (part.uvs2) geometry.setAttribute('uv2', new THREE.BufferAttribute(part.uvs2.slice(), 2))
  if (part.indices) geometry.setIndex(new THREE.BufferAttribute(part.indices.slice(), 1))
  geometry.boundingBox = new THREE.Box3(
    new THREE.Vector3(...part.bounds.slice(0, 3)),
    new THREE.Vector3(...part.bounds.slice(3)),
  )
  geometry.computeBoundingSphere()
  return geometry
}
