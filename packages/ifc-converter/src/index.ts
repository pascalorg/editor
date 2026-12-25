import {
  type AnyNode,
  type AnyNodeId,
  BeamNode,
  BuildingNode,
  CeilingNode,
  type Collection,
  ColumnNode,
  containsPoint,
  DEFAULT_LEVEL_HEIGHT,
  DEFAULT_WALL_HEIGHT,
  DEFAULT_WALL_THICKNESS,
  DoorNode,
  ELEMENT_BASE_KINDS,
  type ElementBaseKinds,
  ElementNode,
  GROUND_SUPPORT_ID,
  getWallCurveLength,
  ImportedMeshNode,
  type ImportedMeshPrimitiveValue,
  isGeneralElement,
  isNativeColumn,
  isNativeDoor,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
  LevelNode,
  polygonInteriorPoint,
  RoofNode,
  type SceneMaterial,
  SiteNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  WallNode,
  WindowNode,
  wallAttachmentSpan,
  ZoneNode,
  zoneColorForSeed,
} from '@pascal-app/core'
import { doorStandsUnderWallTop, NEW_DOOR_FRAME_THICKNESS } from '@pascal-app/core/building'
import { isNativeStair } from '@pascal-app/core/schema'
import * as WebIFC from 'web-ifc'
import { extractBeamGeometry, rectangularBeam } from './beam-geometry'
import { readCirculationProduct } from './circulation-products'
import {
  type IfcConversionSimplificationOptions,
  isPascalAuthored,
  simplifyConvertedSceneGraph,
} from './cleanup'
import { importCollections } from './collections'
import { readDistributionLinks, readDistributionProduct, readSiteProperties } from './distribution'
import {
  doorDriveStyle,
  doorGlazingStyle,
  doorParkingStyle,
  doorStyleFromIfcOperation,
} from './door-semantics'
import {
  constructIfcElements,
  indexIfcElements,
  meshClassFor,
  meshOccurrence,
} from './element-import'
import {
  importElementProperties,
  type ProjectUnits,
  readPropertyValue,
  readQuantity,
  referencedIds,
  type StoredElementProperties,
} from './element-properties'
import {
  emptyConversionReport,
  type IfcConversionReport,
  isFiniteMatrix,
  keepValidTriangles,
} from './geometry-validity'
import { nextId, seedIds } from './ids'
import { readRoofProduct } from './roof-products'
import { applyRoomFirstStructure } from './room-first'
import { selectStoreyForElevation } from './storey-semantics'
import { isStructuralKind, readStructure } from './structural-products'
import { getUnitFactor, nonSiUnitTypes } from './units'
import { redundantWallIds } from './wall-joins'
import { type PathConnection, restorePathConnections, wallRecipe } from './wall-products'

export type {
  IfcConversionSimplificationOptions,
  IfcConversionSimplificationStats,
} from './cleanup'
export { conversionReportHasIssues, type IfcConversionReport } from './geometry-validity'

export type PascalNode = AnyNode

export interface PascalSceneGraph {
  familyVersions?: Record<string, number>
  materials?: Record<string, SceneMaterial>
  nodes: Record<AnyNodeId, AnyNode>
  rootNodeIds: AnyNodeId[]
  collections?: Record<string, Collection>
}

// Pascal's BaseNode.metadata is typed as `Record<string, unknown>` — an
// open object with unchecked values. The converter writes a fixed shape;
// this typed accessor keeps dot-access ergonomics without spraying `as any`
// through the post-processing loops. Read-side only — writes still inline
// literals.
type ConverterMetadata = {
  ifcType?: string
  expressID?: number
  globalId?: string
  levelId?: string
  material?: string
  materialLayers?: { name: string; thickness?: number }[]
  typeName?: string
  properties?: Record<string, Record<string, unknown>>
  [key: string]: unknown
}

function meta(node: { metadata?: unknown } | null | undefined): ConverterMetadata {
  return (node?.metadata ?? {}) as ConverterMetadata
}

// The converter pulls many metadata fields from optional IFC properties
// that often return `undefined`. Those keys vanish the moment the graph is
// serialized, so stripping them here keeps the in-memory scene identical to
// the persisted one instead of spraying `?? null` through every assignment.
function buildMetadata(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    out[key] = value
  }
  return out
}

// Wraps a Zod `.parse()` call and surfaces a single-line readable error
// instead of the framework's JSON-stringified issue list. The first
// issue is usually the actionable one; we mention the count if there
// are more so the user knows there's a deeper problem.
function tryParse<T>(schema: { parse: (input: unknown) => T }, kind: string, input: unknown): T {
  try {
    return schema.parse(input)
  } catch (err) {
    const issues = (err as { issues?: { path?: (string | number)[]; message?: string }[] }).issues
    if (Array.isArray(issues) && issues.length > 0) {
      const first = issues[0]
      const path =
        first && Array.isArray(first.path) && first.path.length > 0
          ? ` at "${first.path.join('.')}"`
          : ''
      const more = issues.length > 1 ? ` (+${issues.length - 1} more)` : ''
      throw new Error(
        `Could not build ${kind} node${path}: ${first?.message ?? 'schema mismatch'}${more}`,
      )
    }
    throw err
  }
}

// --- 4x4 matrix math ---

type Mat4 = number[]

function identity(): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
}

function multiply(a: Mat4, b: Mat4): Mat4 {
  const r = new Array(16).fill(0)
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      for (let k = 0; k < 4; k++) {
        r[row * 4 + col] += a[row * 4 + k] * b[k * 4 + col]
      }
    }
  }
  return r
}

function transformPoint3(m: Mat4, p: number[]): number[] {
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
  ]
}

function buildAxis2Placement3DMatrix(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  axis2Id: number,
): Mat4 {
  const axis2 = ifcApi.GetLine(modelID, axis2Id)

  const num = (v: any): number | undefined => {
    if (v == null) return undefined
    if (typeof v === 'number') return v
    if (v.value != null) return v.value
    return undefined
  }

  let ox = 0,
    oy = 0,
    oz = 0
  if (axis2.Location?.value) {
    const loc = ifcApi.GetLine(modelID, axis2.Location.value)
    const coords = loc.Coordinates.map((c: any) => num(c))
    ox = coords[0] ?? 0
    oy = coords[1] ?? 0
    oz = coords[2] ?? 0
  }

  // Z-axis (Axis direction) — default (0,0,1)
  let zx = 0,
    zy = 0,
    zz = 1
  if (axis2.Axis?.value) {
    const ax = ifcApi.GetLine(modelID, axis2.Axis.value)
    const d = ax.DirectionRatios.map((c: any) => num(c))
    if (d[0] != null) {
      zx = d[0]
      zy = d[1] ?? 0
      zz = d[2] ?? 0
    }
  }

  // X-axis (RefDirection) — default (1,0,0)
  let xx = 1,
    xy = 0,
    xz = 0
  if (axis2.RefDirection?.value) {
    const rd = ifcApi.GetLine(modelID, axis2.RefDirection.value)
    const d = rd.DirectionRatios.map((c: any) => num(c))
    if (d[0] != null) {
      xx = d[0]
      xy = d[1] ?? 0
      xz = d[2] ?? 0
    }
  }

  // Normalize Z
  const zLen = Math.sqrt(zx * zx + zy * zy + zz * zz) || 1
  zx /= zLen
  zy /= zLen
  zz /= zLen

  // Y = Z cross X, then normalize
  let yx = zy * xz - zz * xy
  let yy = zz * xx - zx * xz
  let yz = zx * xy - zy * xx
  const yLen = Math.sqrt(yx * yx + yy * yy + yz * yz) || 1
  yx /= yLen
  yy /= yLen
  yz /= yLen

  // Recompute X = Y cross Z to ensure orthonormal
  xx = yy * zz - yz * zy
  xy = yz * zx - yx * zz
  xz = yx * zy - yy * zx

  // Row-major 4x4
  return [xx, yx, zx, ox, xy, yy, zy, oy, xz, yz, zz, oz, 0, 0, 0, 1]
}

// --- Placement chain resolver ---

function resolveWorldTransform(ifcApi: WebIFC.IfcAPI, modelID: number, placementId: number): Mat4 {
  const chain: number[] = []
  let current: number | null = placementId

  while (current) {
    const placement = ifcApi.GetLine(modelID, current)
    if (placement.RelativePlacement?.value) {
      chain.push(placement.RelativePlacement.value)
    }
    current = placement.PlacementRelTo?.value ?? null
  }

  // Multiply from root to leaf
  let result = identity()
  for (let i = chain.length - 1; i >= 0; i--) {
    const mat = buildAxis2Placement3DMatrix(ifcApi, modelID, chain[i])
    result = multiply(result, mat)
  }
  return result
}

// --- Geometry extraction helpers ---

function getAxisPolyline(ifcApi: WebIFC.IfcAPI, modelID: number, element: any): number[][] | null {
  try {
    if (!element.Representation?.value) return null
    const prodRep = ifcApi.GetLine(modelID, element.Representation.value)
    for (const repRef of prodRep.Representations) {
      const rep = ifcApi.GetLine(modelID, repRef.value)
      if (rep.RepresentationIdentifier?.value !== 'Axis') continue
      for (const itemRef of rep.Items) {
        const item = ifcApi.GetLine(modelID, itemRef.value)

        // IFCPOLYLINE — Points is an array of CartesianPoint references
        if (Array.isArray(item.Points)) {
          const points: number[][] = []
          for (const ptRef of item.Points) {
            const pt = ifcApi.GetLine(modelID, ptRef.value)
            const coords = pt.Coordinates.map((c: any) =>
              typeof c === 'number' ? c : (c?.value ?? 0),
            )
            points.push([coords[0] ?? 0, coords[1] ?? 0, coords[2] ?? 0])
          }
          if (points.length >= 2) return points
        }

        // IFCINDEXEDPOLYCURVE — Points is a reference to a point list entity
        if (item.Points?.value && !Array.isArray(item.Points)) {
          const ptList = ifcApi.GetLine(modelID, item.Points.value)
          if (ptList.CoordList) {
            const points: number[][] = []
            for (const coords of ptList.CoordList) {
              const c = Array.isArray(coords)
                ? coords.map((v: any) => (typeof v === 'number' ? v : (v?.value ?? 0)))
                : []
              points.push([c[0] ?? 0, c[1] ?? 0, c[2] ?? 0])
            }
            if (points.length >= 2) return points
          }
        }

        // IFCGEOMETRICSET — unwrap to find an inner curve
        if (item.Elements) {
          for (const elemRef of item.Elements) {
            const inner = ifcApi.GetLine(modelID, elemRef.value)
            if (inner.Points?.value) {
              const ptList = ifcApi.GetLine(modelID, inner.Points.value)
              if (ptList.CoordList) {
                const points: number[][] = []
                for (const coords of ptList.CoordList) {
                  const c = Array.isArray(coords)
                    ? coords.map((v: any) => (typeof v === 'number' ? v : (v?.value ?? 0)))
                    : []
                  points.push([c[0] ?? 0, c[1] ?? 0, c[2] ?? 0])
                }
                if (points.length >= 2) return points
              }
            }
          }
        }
      }
    }
  } catch {
    // fall through
  }
  return null
}

type ExtrusionData = {
  depth: number | null
  xDim: number | null
  yDim: number | null
  profilePoints: number[][] | null
  // Detected swept-area profile shape (model units, pre-unitFactor).
  // 'round' carries `radius`; 'rectangular' carries xDim/yDim.
  profileShape: 'round' | 'rectangular' | null
  radius: number | null
  // IfcProfileDef.Position: the profile's own 2D placement inside the swept
  // area's frame. Dimension-only profiles (rectangles, circles) have no
  // OuterCurve to carry it, so the corners are rebuilt through this.
  profilePlacement: Mat4 | null
  // IfcArbitraryProfileDefWithVoids inner rings, same frame as profilePoints.
  innerCurves: number[][][]
  // ExtrudedDirection in the extrusion Position frame (model axes, unnormalised).
  direction: number[] | null
}

type ExtrudedPlan = {
  polygon: [number, number][] | null
  holes: [number, number][][]
  top: number | null
  bottom: number | null
  flat: boolean | null
}

const DEFAULT_SLAB_THICKNESS = 0.05
/** Deepest covering mesh read as flat when it has no extrusion to check. */
const MAX_FLAT_COVERING_DEPTH = 0.3

function readCurvePoints(ifcApi: WebIFC.IfcAPI, modelID: number, curveRef: number): number[][] {
  const curve = ifcApi.GetLine(modelID, curveRef)
  const pts: number[][] = []
  if (!curve.Points) return pts
  // IFCPOLYLINE — Points is array of CartesianPoint refs
  if (Array.isArray(curve.Points) && curve.Points.length > 0 && curve.Points[0]?.value != null) {
    for (const ptRef of curve.Points) {
      const pt = ifcApi.GetLine(modelID, ptRef.value)
      const coords = pt.Coordinates.map((c: any) => (typeof c === 'number' ? c : (c?.value ?? 0)))
      pts.push([coords[0] ?? 0, coords[1] ?? 0])
    }
  }
  // IFCINDEXEDPOLYCURVE — Points is a reference to a point list
  else if (curve.Points?.value) {
    const ptList = ifcApi.GetLine(modelID, curve.Points.value)
    if (ptList.CoordList) {
      for (const coords of ptList.CoordList) {
        const c = Array.isArray(coords)
          ? coords.map((v: any) => (typeof v === 'number' ? v : (v?.value ?? 0)))
          : []
        pts.push([c[0] ?? 0, c[1] ?? 0])
      }
    }
  }
  return pts
}

function extractFromExtrusionItem(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  item: any,
  result: ExtrusionData,
): boolean {
  // Unwrap BooleanClippingResult → follow FirstOperand chain to find extrusion
  let current = item
  for (let guard = 0; guard < 10; guard++) {
    if (current.Depth?.value) break
    if (current.FirstOperand?.value) {
      current = ifcApi.GetLine(modelID, current.FirstOperand.value)
    } else {
      break
    }
  }

  if (current.Depth?.value) {
    result.depth = current.Depth.value
  }

  if (current.ExtrudedDirection?.value) {
    const direction = ifcApi.GetLine(modelID, current.ExtrudedDirection.value)
    const ratios = (direction.DirectionRatios ?? []).map((c: any) =>
      typeof c === 'number' ? c : (c?.value ?? 0),
    )
    if (ratios.length >= 2) result.direction = [ratios[0] ?? 0, ratios[1] ?? 0, ratios[2] ?? 0]
  }

  if (current.SweptArea?.value) {
    const profile = ifcApi.GetLine(modelID, current.SweptArea.value)

    // Profile.Position is part of the profile's geometry, not decoration: a
    // rectangle centred on its own origin and then translated by Position is
    // not the same solid as one left at the origin. Profile coordinates are
    // reported in the swept area's frame, so apply it here, once, and every
    // reader of profilePoints/innerCurves gets the placed outline.
    const profilePlacement = profile.Position?.value
      ? buildAxis2Placement3DMatrix(ifcApi, modelID, profile.Position.value)
      : null
    if (profilePlacement) result.profilePlacement = profilePlacement
    const place = (points: number[][]) =>
      profilePlacement
        ? points.map((point) => {
            const placed = transformPoint3(profilePlacement, [point[0] ?? 0, point[1] ?? 0, 0])
            return [placed[0] ?? 0, placed[1] ?? 0]
          })
        : points

    // Detect the profile shape by the fields present rather than the IFC
    // type id — robust across web-ifc versions. IfcCircleProfileDef has a
    // Radius; IfcRectangleProfileDef has XDim/YDim.
    if (profile.Radius?.value != null) {
      result.profileShape = 'round'
      result.radius = profile.Radius.value
    }

    if (profile.XDim?.value) {
      result.xDim = profile.XDim.value
      result.yDim = profile.YDim?.value ?? null
      if (result.profileShape === null) result.profileShape = 'rectangular'
    }

    // Extract profile points — OuterCurve for ArbitraryClosedProfileDef
    const curveRef = profile.OuterCurve?.value
    if (curveRef) {
      const pts = readCurvePoints(ifcApi, modelID, curveRef)
      if (pts.length >= 3) result.profilePoints = place(pts)
    }
    for (const innerRef of Array.isArray(profile.InnerCurves) ? profile.InnerCurves : []) {
      if (!innerRef?.value) continue
      const pts = readCurvePoints(ifcApi, modelID, innerRef.value)
      if (pts.length >= 3) result.innerCurves.push(place(pts))
    }
  }

  return result.depth !== null
}

function getBodyExtrusionData(ifcApi: WebIFC.IfcAPI, modelID: number, element: any): ExtrusionData {
  const result: ExtrusionData = {
    depth: null,
    xDim: null,
    yDim: null,
    profilePoints: null,
    profileShape: null,
    radius: null,
    profilePlacement: null,
    innerCurves: [],
    direction: null,
  }
  try {
    if (!element.Representation?.value) return result
    const prodRep = ifcApi.GetLine(modelID, element.Representation.value)
    for (const repRef of prodRep.Representations) {
      const rep = ifcApi.GetLine(modelID, repRef.value)
      if (rep.RepresentationIdentifier?.value !== 'Body') continue

      for (const itemRef of rep.Items) {
        const item = ifcApi.GetLine(modelID, itemRef.value)

        // Direct extrusion or BooleanClippingResult
        if (extractFromExtrusionItem(ifcApi, modelID, item, result)) return result

        // MappedRepresentation → unwrap to inner items
        if (item.MappingSource?.value) {
          const src = ifcApi.GetLine(modelID, item.MappingSource.value)
          if (src.MappedRepresentation?.value) {
            const mapped = ifcApi.GetLine(modelID, src.MappedRepresentation.value)
            if (mapped.Items) {
              for (const mItemRef of mapped.Items) {
                const mItem = ifcApi.GetLine(modelID, mItemRef.value)
                if (extractFromExtrusionItem(ifcApi, modelID, mItem, result)) return result
              }
            }
          }
        }
      }
    }
  } catch {
    // fall through
  }
  return result
}

function findExtrusionPosition(ifcApi: WebIFC.IfcAPI, modelID: number, item: any): Mat4 | null {
  let current = item
  for (let guard = 0; guard < 10; guard++) {
    if (current.Position?.value) {
      return buildAxis2Placement3DMatrix(ifcApi, modelID, current.Position.value)
    }
    if (current.FirstOperand?.value) {
      current = ifcApi.GetLine(modelID, current.FirstOperand.value)
    } else {
      break
    }
  }
  return null
}

// Corners of a dimension-only (IfcRectangleProfileDef) swept area, in the
// extrusion Position frame: the profile's own Position is applied, so a
// rectangle authored at (L/2, 0) keeps its offset instead of collapsing onto
// the placement origin. Returns the ring counter-clockwise.
function rectangleCorners(body: ExtrusionData): number[][] {
  const halfX = (body.xDim ?? 0) / 2
  const halfY = (body.yDim ?? body.xDim ?? 0) / 2
  const corners: number[][] = [
    [-halfX, -halfY],
    [halfX, -halfY],
    [halfX, halfY],
    [-halfX, halfY],
  ]
  if (!body.profilePlacement) return corners
  return corners.map(([x, y]) => {
    const placed = transformPoint3(body.profilePlacement!, [x!, y!, 0])
    return [placed[0] ?? 0, placed[1] ?? 0]
  })
}

// Mesh extents of an element measured in the WALL'S OWN frame: along the
// wall axis (length), horizontally perpendicular to it (thickness), and
// vertical (height). Used to recover height/thickness for plain IFCWALL
// whose Brep/mapped geometry getBodyExtrusionData can't read.
//
// Each vertex is transformed to world space (flatTransformation) and
// then projected onto the known wall-axis direction — NOT read as a raw
// world AABB. A world AABB conflates length and thickness for any wall
// the placement rotates (a 37°-rotated 0.2m wall would read ~1.9m
// thick); projecting onto the actual axis is rotation-invariant.
// (axisX, axisY) is the unit wall direction in IFC world XY. web-ifc
// meshes come in (X, Z, -Y), so a vertex's IFC plan point is (wx, -wz)
// and its height is wy; origin and scale cancel in extents.
// Returns extents in the geometry's native units (caller resolves
// scale), or null on any failure.
function measureWallLocalExtents(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  expressID: number,
  axisX: number,
  axisY: number,
): { along: number; across: number; vertical: number } | null {
  const perpX = -axisY
  const perpY = axisX
  let mesh: { geometries: { size: () => number; get: (i: number) => unknown }; delete?: () => void }
  try {
    mesh = ifcApi.GetFlatMesh(modelID, expressID) as never
  } catch {
    return null
  }
  try {
    const geoms = mesh.geometries
    let minA = Number.POSITIVE_INFINITY
    let maxA = Number.NEGATIVE_INFINITY
    let minP = Number.POSITIVE_INFINITY
    let maxP = Number.NEGATIVE_INFINITY
    let minV = Number.POSITIVE_INFINITY
    let maxV = Number.NEGATIVE_INFINITY
    let any = false
    for (let g = 0; g < geoms.size(); g++) {
      const pg = geoms.get(g) as { flatTransformation: number[]; geometryExpressID: number }
      const m = pg.flatTransformation
      const geo = ifcApi.GetGeometry(modelID, pg.geometryExpressID)
      try {
        const verts = ifcApi.GetVertexArray(geo.GetVertexData(), geo.GetVertexDataSize())
        // 6 floats per vertex: local position xyz + normal xyz.
        for (let v = 0; v + 2 < verts.length; v += 6) {
          const x = verts[v]
          const y = verts[v + 1]
          const z = verts[v + 2]
          // flatTransformation is column-major 4x4 → world position.
          const wx = m[0] * x + m[4] * y + m[8] * z + m[12]
          const wy = m[1] * x + m[5] * y + m[9] * z + m[13]
          const wz = m[2] * x + m[6] * y + m[10] * z + m[14]
          const a = wx * axisX - wz * axisY
          const p = wx * perpX - wz * perpY
          if (a < minA) minA = a
          if (a > maxA) maxA = a
          if (p < minP) minP = p
          if (p > maxP) maxP = p
          if (wy < minV) minV = wy
          if (wy > maxV) maxV = wy
          any = true
        }
      } finally {
        ;(geo as unknown as { delete?: () => void }).delete?.()
      }
    }
    if (!any) return null
    return { along: maxA - minA, across: maxP - minP, vertical: maxV - minV }
  } catch {
    return null
  } finally {
    mesh.delete?.()
  }
}

// Resolve wall height + thickness from the wall-frame extents. The along
// extent must match the wall's already-known length (within tolerance)
// for the measurement to be trusted — that gate confirms both the unit
// scale (tried raw and unit-scaled) and frame alignment. Height is the
// vertical extent (rotation-invariant); thickness is the perpendicular
// extent. Returns null (→ caller uses defaults) when the gate fails or
// the dims are implausible.
function wallHeightThicknessFromExtents(
  extents: { along: number; across: number; vertical: number },
  knownLengthMeters: number,
  unitFactor: number,
): { height: number; thickness: number } | null {
  if (knownLengthMeters <= 1e-6) return null
  const tol = Math.max(0.3, 0.15 * knownLengthMeters)
  for (const scale of [unitFactor, 1]) {
    const along = extents.along * scale
    if (Math.abs(along - knownLengthMeters) > tol) continue
    const height = extents.vertical * scale
    const thickness = extents.across * scale
    if (height >= 0.2 && height <= 20 && thickness >= 0.02 && thickness <= 2) {
      return { height, thickness }
    }
  }
  return null
}

type PascalPointTransform = (
  scenePoint: number[],
  levelElevation: number,
) => [number, number, number]

function sourceColor(color: { x?: number; y?: number; z?: number } | undefined): string {
  const channel = (value: number | undefined) =>
    Math.max(0, Math.min(255, Math.round((value ?? 0.58) * 255)))
      .toString(16)
      .padStart(2, '0')
  return `#${channel(color?.x)}${channel(color?.y)}${channel(color?.z)}`
}

function roundMeshPosition(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000
  return rounded === 0 ? 0 : rounded
}

function roundMeshNormal(value: number): number {
  const rounded = Math.round(value * 1000) / 1000
  return rounded === 0 ? 0 : rounded
}

function extractImportedMeshPrimitives(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  expressID: number,
  unitFactor: number,
  originOffset: number[],
  levelElevation: number,
  swapYZ: boolean,
  report: IfcConversionReport,
): ImportedMeshPrimitiveValue[] {
  let flatMesh: {
    geometries: { size: () => number; get: (index: number) => unknown }
    delete?: () => void
  }
  try {
    flatMesh = ifcApi.GetFlatMesh(modelID, expressID) as never
  } catch {
    return []
  }

  const primitives: ImportedMeshPrimitiveValue[] = []
  try {
    for (let geometryIndex = 0; geometryIndex < flatMesh.geometries.size(); geometryIndex++) {
      const placed = flatMesh.geometries.get(geometryIndex) as {
        flatTransformation: number[]
        geometryExpressID: number
        color?: { x?: number; y?: number; z?: number; w?: number }
      }
      const matrix = placed.flatTransformation
      if (!isFiniteMatrix(matrix)) {
        report.skippedGeometry.transforms++
        continue
      }
      const geometry = ifcApi.GetGeometry(modelID, placed.geometryExpressID)
      try {
        const vertices = ifcApi.GetVertexArray(
          geometry.GetVertexData(),
          geometry.GetVertexDataSize(),
        )
        const sourceIndices = ifcApi.GetIndexArray(
          geometry.GetIndexData(),
          geometry.GetIndexDataSize(),
        )
        const positions: number[] = []
        const normals: number[] = []

        for (let vertex = 0; vertex + 5 < vertices.length; vertex += 6) {
          const x = vertices[vertex]!
          const y = vertices[vertex + 1]!
          const z = vertices[vertex + 2]!
          const world = [
            matrix[0]! * x + matrix[4]! * y + matrix[8]! * z + matrix[12]!,
            matrix[1]! * x + matrix[5]! * y + matrix[9]! * z + matrix[13]!,
            matrix[2]! * x + matrix[6]! * y + matrix[10]! * z + matrix[14]!,
          ]
          // `GetFlatMesh` does not use the same axes as the STEP placement
          // data read by `resolveWorldTransform`: web-ifc has already mapped
          // IFC Z-up coordinates to (X, Z, -Y), which is Pascal's Y-up
          // right-handed frame. The default preset only removes the origin
          // offset and level elevation; negating the third axis again would
          // mirror the mesh.
          const mappedPosition: [number, number, number] = swapYZ
            ? [
                world[0]! - originOffset[0]! * unitFactor,
                world[1]! - originOffset[2]! * unitFactor - levelElevation,
                world[2]! + originOffset[1]! * unitFactor,
              ]
            : [
                world[0]! - originOffset[0]! * unitFactor,
                -(world[2]! + originOffset[1]! * unitFactor),
                world[1]! - originOffset[2]! * unitFactor - levelElevation,
              ]
          positions.push(...mappedPosition.map(roundMeshPosition))

          const nx = vertices[vertex + 3]!
          const ny = vertices[vertex + 4]!
          const nz = vertices[vertex + 5]!
          const worldNormal = [
            matrix[0]! * nx + matrix[4]! * ny + matrix[8]! * nz,
            matrix[1]! * nx + matrix[5]! * ny + matrix[9]! * nz,
            matrix[2]! * nx + matrix[6]! * ny + matrix[10]! * nz,
          ]
          const mappedNormal = swapYZ
            ? worldNormal
            : [worldNormal[0]!, -worldNormal[2]!, worldNormal[1]!]
          const normalLength = Math.hypot(...mappedNormal) || 1
          normals.push(
            roundMeshNormal(mappedNormal[0]! / normalLength),
            roundMeshNormal(mappedNormal[1]! / normalLength),
            roundMeshNormal(mappedNormal[2]! / normalLength),
          )
        }

        const mesh = keepValidTriangles(
          { positions, normals, indices: Array.from(sourceIndices) },
          report,
        )
        if (mesh) {
          primitives.push({
            ...mesh,
            color: sourceColor(placed.color),
            opacity: Math.max(0, Math.min(1, placed.color?.w ?? 1)),
          })
        }
      } finally {
        ;(geometry as unknown as { delete?: () => void }).delete?.()
      }
    }
  } catch {
    return primitives
  } finally {
    flatMesh.delete?.()
  }
  return primitives
}

function meshFootprint(
  primitives: ImportedMeshPrimitiveValue[],
  swapYZ: boolean,
): [number, number][] | null {
  const unique = new Map<string, [number, number]>()
  const secondPlanAxis = swapYZ ? 2 : 1
  for (const primitive of primitives) {
    for (let i = 0; i + 2 < primitive.positions.length; i += 3) {
      const point: [number, number] = [
        primitive.positions[i]!,
        primitive.positions[i + secondPlanAxis]!,
      ]
      unique.set(`${point[0].toFixed(5)}:${point[1].toFixed(5)}`, point)
    }
  }
  const points = [...unique.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  if (points.length < 3) return null
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lower: [number, number][] = []
  for (const point of points) {
    while (lower.length >= 2 && cross(lower.at(-2)!, lower.at(-1)!, point) <= 0) lower.pop()
    lower.push(point)
  }
  const upper: [number, number][] = []
  for (let i = points.length - 1; i >= 0; i--) {
    const point = points[i]!
    while (upper.length >= 2 && cross(upper.at(-2)!, upper.at(-1)!, point) <= 0) upper.pop()
    upper.push(point)
  }
  lower.pop()
  upper.pop()
  const hull = [...lower, ...upper]
  return hull.length >= 3 ? hull : null
}

function getExtrusionPosition(ifcApi: WebIFC.IfcAPI, modelID: number, element: any): Mat4 | null {
  try {
    if (!element.Representation?.value) return null
    const prodRep = ifcApi.GetLine(modelID, element.Representation.value)
    for (const repRef of prodRep.Representations) {
      const rep = ifcApi.GetLine(modelID, repRef.value)
      if (rep.RepresentationIdentifier?.value !== 'Body') continue
      for (const itemRef of rep.Items) {
        const item = ifcApi.GetLine(modelID, itemRef.value)
        const pos = findExtrusionPosition(ifcApi, modelID, item)
        if (pos) return pos

        if (item.MappingSource?.value) {
          const src = ifcApi.GetLine(modelID, item.MappingSource.value)
          if (src.MappedRepresentation?.value) {
            const mapped = ifcApi.GetLine(modelID, src.MappedRepresentation.value)
            if (mapped.Items) {
              for (const mItemRef of mapped.Items) {
                const mItem = ifcApi.GetLine(modelID, mItemRef.value)
                const mPos = findExtrusionPosition(ifcApi, modelID, mItem)
                if (mPos) return mPos
              }
            }
          }
        }
      }
    }
  } catch {
    // fall through
  }
  return null
}

// --- Stairs ---

type StairFlightSpec = {
  /** Express id of the IfcStairFlight this came from, when it came from one. */
  expressId: number | null
  risers: number
  treads: number
  /** Model units, unnormalised. */
  riserHeight: number
  /** Model units, unnormalised. */
  treadLength: number
}

function numericAttribute(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const inner = (value as { value?: unknown } | null)?.value
  return typeof inner === 'number' && Number.isFinite(inner) ? inner : null
}

/**
 * Step parameters of a stair: one spec per decomposed IfcStairFlight, or the
 * stair's own counts when the flights are missing (IFC4 lets IfcStair carry
 * NumberOfRisers..TreadLength directly). Returns an empty list when neither is
 * usable, so the caller can fall back to the geometry instead of inventing a
 * rise.
 */
function stairFlightSpecs(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  stair: any,
  children: readonly number[],
): StairFlightSpec[] {
  const specs: StairFlightSpec[] = []
  for (const childExpressId of children) {
    const object = ifcApi.GetLine(modelID, childExpressId)
    const riserHeight = numericAttribute(object.RiserHeight)
    const treadLength = numericAttribute(object.TreadLength)
    const risers = numericAttribute(object.NumberOfRisers)
    if (riserHeight === null && treadLength === null) continue
    specs.push({
      expressId: typeof object.expressID === 'number' ? object.expressID : null,
      risers: risers ?? 0,
      treads: numericAttribute(object.NumberOfTreads) ?? Math.max((risers ?? 0) - 1, 0),
      riserHeight: riserHeight ?? 0,
      treadLength: treadLength ?? 0,
    })
  }
  if (specs.length > 0) return specs

  const riserHeight = numericAttribute(stair.RiserHeight)
  const treadLength = numericAttribute(stair.TreadLength)
  const risers = numericAttribute(stair.NumberOfRisers)
  if (riserHeight === null && treadLength === null) return []
  return [
    {
      expressId: null,
      risers: risers ?? 0,
      treads: numericAttribute(stair.NumberOfTreads) ?? Math.max((risers ?? 0) - 1, 0),
      riserHeight: riserHeight ?? 0,
      treadLength: treadLength ?? 0,
    },
  ]
}

/**
 * Plan footprint of a stair body, in the frame of `angle` (positive turns the
 * stair's +Z toward +X, the convention every stair helper shares): where the
 * run starts, how long it is, how wide, and the lowest point of the body.
 * IFC stairs are frequently authored with their treads at storey-local
 * coordinates under an identity placement, so the element placement alone does
 * not say where the stair stands; its own triangles do.
 */
function stairBodyFootprint(
  primitives: readonly { positions: number[] }[],
  angle: number,
): { start: [number, number]; run: number; width: number; bottom: number } | null {
  const sin = Math.sin(angle)
  const cos = Math.cos(angle)
  let minRun = Number.POSITIVE_INFINITY
  let maxRun = Number.NEGATIVE_INFINITY
  let minAcross = Number.POSITIVE_INFINITY
  let maxAcross = Number.NEGATIVE_INFINITY
  let bottom = Number.POSITIVE_INFINITY
  for (const primitive of primitives) {
    for (let index = 0; index + 2 < primitive.positions.length; index += 3) {
      const x = primitive.positions[index]!
      const y = primitive.positions[index + 1]!
      const z = primitive.positions[index + 2]!
      const along = x * sin + z * cos
      const across = x * cos - z * sin
      if (along < minRun) minRun = along
      if (along > maxRun) maxRun = along
      if (across < minAcross) minAcross = across
      if (across > maxAcross) maxAcross = across
      if (y < bottom) bottom = y
    }
  }
  if (!(minRun <= maxRun) || !(minAcross <= maxAcross)) return null
  const across = (minAcross + maxAcross) / 2
  return {
    start: [across * cos + minRun * sin, -across * sin + minRun * cos],
    run: maxRun - minRun,
    width: maxAcross - minAcross,
    bottom: Number.isFinite(bottom) ? bottom : 0,
  }
}

// --- Main converter ---

export interface ConversionOptions {
  elementBase?: ElementBaseKinds
  swapYZ?: boolean
  extrusionDepthIsHeight?: boolean
  swapProfileDimensions?: boolean
  wasmPath?: string
  /**
   * The URL to load one of web-ifc's wasm files from (`web-ifc.wasm`, or `web-ifc-mt.wasm` when
   * the page is cross-origin isolated). Wins over `wasmPath`; lets a host serve a versioned or
   * cache-busted URL.
   */
  locateWasmFile?: (fileName: string) => string
  simplify?: boolean | IfcConversionSimplificationOptions
  label?: string
}

export const VARIANT_PRESETS: Record<string, ConversionOptions> = {
  A: {
    swapYZ: true,
    extrusionDepthIsHeight: true,
    swapProfileDimensions: false,
    label: 'Default (Y-up, depth=height)',
  },
  B: {
    swapYZ: false,
    extrusionDepthIsHeight: true,
    swapProfileDimensions: false,
    label: 'Z-Up (no axis swap)',
  },
}

export async function convertIfcToPascal(
  ifcData: Uint8Array,
  onProgress?: (message: string, percent: number) => void,
  options?: ConversionOptions,
): Promise<PascalSceneGraph> {
  return (await convertIfcToPascalWithReport(ifcData, onProgress, options)).scene
}

/** `convertIfcToPascal`, plus what the conversion had to skip or replace to finish. */
export async function convertIfcToPascalWithReport(
  ifcData: Uint8Array,
  onProgress?: (message: string, percent: number) => void,
  options?: ConversionOptions,
): Promise<{ scene: PascalSceneGraph; report: IfcConversionReport }> {
  const report = emptyConversionReport()
  const opts = {
    swapYZ: options?.swapYZ ?? true,
    extrusionDepthIsHeight: options?.extrusionDepthIsHeight ?? true,
    swapProfileDimensions: options?.swapProfileDimensions ?? false,
    wasmPath: options?.wasmPath ?? '/',
  }
  const simplificationOptions =
    options?.simplify === false
      ? { enabled: false }
      : typeof options?.simplify === 'object'
        ? options.simplify
        : undefined

  const progress = (msg: string, pct: number) => {
    console.log(`[IFC→Pascal] ${msg} (${pct}%)`)
    onProgress?.(msg, pct)
  }

  progress('Initializing IFC parser...', 0)
  const ifcApi = new WebIFC.IfcAPI()
  ifcApi.SetWasmPath(opts.wasmPath, true)

  const locateWasmFile = options?.locateWasmFile
  await ifcApi.Init(locateWasmFile ? (fileName: string) => locateWasmFile(fileName) : undefined)
  progress('Opening IFC model...', 10)
  const modelID = ifcApi.OpenModel(ifcData)
  seedIds(ifcData)

  console.log(
    `[IFC→Pascal] Model opened, ID: ${modelID}, File size: ${(ifcData.length / 1024).toFixed(1)} KB`,
  )
  const nodes: Record<string, PascalNode> = {}
  const rootNodeIds: string[] = []

  function attachNodeToGraph(nodeId: string, parentNodeId: string | null | undefined) {
    const parent = parentNodeId ? nodes[parentNodeId] : undefined
    const children = parent && 'children' in parent ? (parent.children as string[]) : undefined
    if (children) {
      children.push(nodeId)
      return
    }
    rootNodeIds.push(nodeId)
  }

  // Maps to track relationships
  const parentMap = new Map<number, number>()
  const childrenMap = new Map<number, Set<number>>()
  const expressIdToNodeId = new Map<number, string>()

  progress('Analyzing spatial relationships...', 20)

  // Detect length unit → meters conversion factor
  const detectedUnitFactor = getUnitFactor(ifcApi, modelID, 'LENGTHUNIT') ?? 1
  report.replaced.unitFactor = !(Number.isFinite(detectedUnitFactor) && detectedUnitFactor > 0)
  const unitFactor = report.replaced.unitFactor ? 1 : detectedUnitFactor
  const projectUnits: ProjectUnits = {
    length: unitFactor,
    area: getUnitFactor(ifcApi, modelID, 'AREAUNIT') ?? unitFactor ** 2,
    volume: getUnitFactor(ifcApi, modelID, 'VOLUMEUNIT') ?? unitFactor ** 3,
    planeAngle: getUnitFactor(ifcApi, modelID, 'PLANEANGLEUNIT') ?? 1,
    nonSiUnitTypes: nonSiUnitTypes(ifcApi, modelID),
  }

  const kinds = options?.elementBase ?? ELEMENT_BASE_KINDS
  const index = Object.keys(kinds).length
    ? indexIfcElements(ifcApi, modelID, projectUnits)
    : undefined
  const relationIds = (code: number) => {
    const ids = index?.ids.get(code)
    return ids
      ? { size: () => ids.length, get: (i: number) => ids[i] }
      : ifcApi.GetLineIDsWithType(modelID, code)
  }
  const readRelation = (id: number) => (index ? index.read(id) : ifcApi.GetLine(modelID, id))
  // Compute scene origin offset to center georeferenced models near (0,0,0)
  let originOffset: number[] = [0, 0, 0]
  try {
    const siteIds = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCSITE)
    const anchorId = siteIds.size() > 0 ? siteIds.get(0) : null
    if (anchorId) {
      const anchor = ifcApi.GetLine(modelID, anchorId)
      if (anchor.ObjectPlacement?.value) {
        const mat = resolveWorldTransform(ifcApi, modelID, anchor.ObjectPlacement.value)
        const offset = transformPoint3(mat, [0, 0, 0])
        if (offset.every(Number.isFinite)) originOffset = offset
        else report.replaced.originOffset = true
      }
    }
  } catch {
    /* keep zero offset */
  }

  // Scene points keep IFC's axis order (plan [0] and [1], vertical [2]), but
  // the plan's second axis is Pascal z. Pascal is Y-up right-handed, so seen
  // from above IFC north (+Y) is Pascal -Z: the default preset negates IFC Y
  // here, once, for every placement-derived wall, opening, slab, roof, space
  // and column. Mapping +Y to +Z mirrors the whole model.
  const planDepthSign = opts.swapYZ ? -1 : 1
  function worldToScene(worldPt: number[]): number[] {
    return [
      (worldPt[0] - originOffset[0]) * unitFactor,
      planDepthSign * (worldPt[1] - originOffset[1]) * unitFactor,
      (worldPt[2] - originOffset[2]) * unitFactor,
    ]
  }

  const toPascalPoint: PascalPointTransform = (scenePoint, levelElevation) =>
    opts.swapYZ
      ? [scenePoint[0]!, scenePoint[2]! - levelElevation, scenePoint[1]!]
      : [scenePoint[0]!, scenePoint[1]!, scenePoint[2]! - levelElevation]

  const storeyElevationByExpressId = new Map<number, number>()

  // Collect storey expressIDs for level mapping
  const storeyExpressIds = new Set<number>()
  const storeyIds = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCBUILDINGSTOREY)
  for (let i = 0; i < storeyIds.size(); i++) {
    storeyExpressIds.add(storeyIds.get(i))
  }

  // First pass: collect spatial hierarchy relationships
  const relAggregates = relationIds(WebIFC.IFCRELAGGREGATES)

  for (let i = 0; i < relAggregates.size(); i++) {
    const relID = relAggregates.get(i)
    const rel = readRelation(relID)

    if (rel.RelatingObject && rel.RelatedObjects) {
      const parentExpressID = rel.RelatingObject.value
      const children = rel.RelatedObjects.map((obj: any) => obj.value)

      children.forEach((childID: number) => {
        parentMap.set(childID, parentExpressID)
      })

      if (!childrenMap.has(parentExpressID)) {
        childrenMap.set(parentExpressID, new Set())
      }
      for (const childID of children) childrenMap.get(parentExpressID)!.add(childID)
    }
  }

  // Second pass: collect spatial containment
  const relContained = relationIds(WebIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE)

  for (let i = 0; i < relContained.size(); i++) {
    const relID = relContained.get(i)
    const rel = readRelation(relID)

    if (rel.RelatingStructure && rel.RelatedElements) {
      const parentExpressID = rel.RelatingStructure.value
      const children = rel.RelatedElements.map((obj: any) => obj.value)

      children.forEach((childID: number) => {
        parentMap.set(childID, parentExpressID)
      })

      if (!childrenMap.has(parentExpressID)) {
        childrenMap.set(parentExpressID, new Set())
      }
      for (const childID of children) childrenMap.get(parentExpressID)!.add(childID)
    }
  }

  // Elements a Pascal export wrote carry their node identity in a `Pascal`
  // property set; storeys carry their height as the GrossHeight quantity.
  const pascalIdentity = new Map<
    number,
    { id: string; type: string; values: Record<string, unknown> }
  >()
  const grossHeightByExpressId = new Map<number, number>()
  try {
    const relDefines = relationIds(WebIFC.IFCRELDEFINESBYPROPERTIES)
    for (let i = 0; i < relDefines.size(); i++) {
      try {
        const rel = readRelation(relDefines.get(i))
        const objects = referencedIds(rel.RelatedObjects)
        for (const definitionId of referencedIds(rel.RelatingPropertyDefinition)) {
          const definition = ifcApi.GetLine(modelID, definitionId)
          if (definition.Name?.value === 'Pascal' && definition.HasProperties) {
            const values: Record<string, unknown> = {}
            for (const ref of definition.HasProperties) {
              const property = ifcApi.GetLine(modelID, ref.value)
              const read = readPropertyValue(ifcApi, modelID, property, projectUnits)
              if (property.Name?.value && read) values[property.Name.value] = read.value
            }
            if (typeof values.NodeId !== 'string' || typeof values.NodeType !== 'string') continue
            for (const object of objects)
              pascalIdentity.set(object, { id: values.NodeId, type: values.NodeType, values })
          }
          for (const quantityId of referencedIds(definition.Quantities)) {
            const read = readQuantity(ifcApi, modelID, quantityId, projectUnits)
            if (read?.name !== 'GrossHeight' || read.quantity.kind !== 'length') continue
            if (!(read.quantity.value > 0)) continue
            for (const object of objects) grossHeightByExpressId.set(object, read.quantity.value)
          }
        }
      } catch {
        /* skip rel */
      }
    }
  } catch {
    /* no property rels */
  }
  // Re-importing a Pascal export keeps each node's id, so the scene keeps its
  // identity (links, selections, history) across the round trip.
  const usedPascalIds = new Set<string>()
  function nodeIdFor<T extends string>(
    expressId: number,
    kind: T,
    type: string = kind,
  ): `${T}_${string}` {
    const identity = pascalIdentity.get(expressId)
    if (
      identity?.type === type &&
      identity.id.startsWith(`${kind}_`) &&
      !usedPascalIds.has(identity.id)
    ) {
      usedPascalIds.add(identity.id)
      return identity.id as `${T}_${string}`
    }
    return nextId(kind)
  }

  // Resolve containing storey for an element by walking the parent chain
  function findStoreyForElement(expressId: number): number | null {
    let current: number | undefined = expressId
    for (let guard = 0; guard < 20 && current != null; guard++) {
      if (storeyExpressIds.has(current)) return current
      current = parentMap.get(current)
    }
    return null
  }

  // Some IFC authoring tools aggregate roof elements under IfcRoof ->
  // IfcBuilding instead of spatially containing them in an IfcBuildingStorey.
  // Infer the most appropriate storey from the element elevation so those
  // elements still become reachable, level-local Pascal nodes.
  function resolveStoreyForElement(expressId: number): number | null {
    const containedStorey = findStoreyForElement(expressId)
    if (containedStorey != null) return containedStorey

    let buildingExpressId: number | null = null
    let current: number | undefined = expressId
    for (let guard = 0; guard < 20 && current != null; guard++) {
      const nodeId = expressIdToNodeId.get(current)
      if (nodeId && nodes[nodeId]?.type === 'building') {
        buildingExpressId = current
        break
      }
      current = parentMap.get(current)
    }

    let elementElevation = Number.POSITIVE_INFINITY
    try {
      const element = ifcApi.GetLine(modelID, expressId)
      if (element.ObjectPlacement?.value) {
        const matrix = resolveWorldTransform(ifcApi, modelID, element.ObjectPlacement.value)
        elementElevation = worldToScene(transformPoint3(matrix, [0, 0, 0]))[2]!
      }
    } catch {
      /* use highest storey */
    }

    const candidates = [...storeyExpressIds]
      .filter((candidate) => {
        if (buildingExpressId == null) return true
        let ancestor: number | undefined = candidate
        for (let guard = 0; guard < 20 && ancestor != null; guard++) {
          if (ancestor === buildingExpressId) return true
          ancestor = parentMap.get(ancestor)
        }
        return false
      })
      .map((candidate) => ({
        expressId: candidate,
        elevation: storeyElevationByExpressId.get(candidate) ?? 0,
      }))

    return selectStoreyForElevation(candidates, elementElevation)
  }

  function resolveElementParent(expressId: number): string | null {
    const storeyExpressId = resolveStoreyForElement(expressId)
    if (storeyExpressId != null) {
      const levelId = expressIdToNodeId.get(storeyExpressId)
      if (levelId) return levelId
    }
    const parentExpressId = parentMap.get(expressId)
    const parentNodeId = parentExpressId ? expressIdToNodeId.get(parentExpressId) : undefined
    const parentNode = parentNodeId ? nodes[parentNodeId] : undefined
    if (parentNode?.type === 'level') return parentNodeId ?? null

    return null
  }

  function elementLevelElevation(expressId: number): number {
    const storeyExpressId = resolveStoreyForElement(expressId)
    return storeyExpressId == null ? 0 : (storeyElevationByExpressId.get(storeyExpressId) ?? 0)
  }

  const importedPrimitivesByExpressId = new Map<number, ImportedMeshPrimitiveValue[]>()
  // Elements whose every piece of geometry was unreadable: omitted, never rebuilt as a native
  // node from their placement data.
  const unreadableGeometry = new Set<number>()
  function importedMeshPrimitivesFor(expressId: number): ImportedMeshPrimitiveValue[] {
    const cached = importedPrimitivesByExpressId.get(expressId)
    if (cached) return cached
    const { transforms, primitives: skippedPrimitives } = report.skippedGeometry
    const skippedBefore = transforms + skippedPrimitives
    const primitives = extractImportedMeshPrimitives(
      ifcApi,
      modelID,
      expressId,
      unitFactor,
      originOffset,
      elementLevelElevation(expressId),
      opts.swapYZ,
      report,
    )
    const skippedAfter = report.skippedGeometry.transforms + report.skippedGeometry.primitives
    if (primitives.length === 0 && skippedAfter > skippedBefore) {
      unreadableGeometry.add(expressId)
      report.skippedGeometry.elements++
    }
    importedPrimitivesByExpressId.set(expressId, primitives)
    return primitives
  }

  // Level-local vertical extent of the element's triangles.
  function meshHeightRange(expressId: number): { min: number; max: number } | null {
    const heightAxis = opts.swapYZ ? 1 : 2
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (const primitive of importedMeshPrimitivesFor(expressId)) {
      for (let index = heightAxis; index < primitive.positions.length; index += 3) {
        const value = primitive.positions[index]!
        if (value < min) min = value
        if (value > max) max = value
      }
    }
    return min <= max ? { min, max } : null
  }

  // Plan outline, holes and level-local vertical extent of an extruded
  // element (slab, covering, opening, site). `flat` is false when the
  // profile or extrusion is not horizontal/vertical.
  function extrudedPlan(element: any, levelElevation: number): ExtrudedPlan | null {
    const worldMat = element.ObjectPlacement?.value
      ? resolveWorldTransform(ifcApi, modelID, element.ObjectPlacement.value)
      : identity()
    const body = getBodyExtrusionData(ifcApi, modelID, element)
    const extrusionMat = getExtrusionPosition(ifcApi, modelID, element)
    const combinedMat = extrusionMat ? multiply(worldMat, extrusionMat) : worldMat
    const toPlan = (points: number[][]) => {
      const ring = points.map((point) => {
        const scene = worldToScene(transformPoint3(combinedMat, [point[0]!, point[1]!, 0]))
        return [scene[0]!, scene[1]!] as [number, number]
      })
      const first = ring[0]
      const last = ring.at(-1)
      if (
        ring.length > 3 &&
        first &&
        last &&
        Math.abs(first[0] - last[0]) < 1e-6 &&
        Math.abs(first[1] - last[1]) < 1e-6
      )
        ring.pop()
      return ring
    }
    let polygon: [number, number][] | null = null
    if (body.profilePoints && body.profilePoints.length >= 3) {
      polygon = toPlan(body.profilePoints)
    } else if (body.xDim && body.yDim) {
      polygon = toPlan(rectangleCorners(body))
    }
    if (polygon && polygon.length < 3) polygon = null
    let top: number | null = null
    let bottom: number | null = null
    let flat: boolean | null = null
    if (body.depth) {
      const direction = body.direction ?? [0, 0, 1]
      const length = Math.hypot(direction[0]!, direction[1]!, direction[2]!) || 1
      const tip = direction.map((value) => (value / length) * body.depth!)
      const z0 = worldToScene(transformPoint3(combinedMat, [0, 0, 0]))[2]!
      const z1 = worldToScene(transformPoint3(combinedMat, tip))[2]!
      top = Math.max(z0, z1) - levelElevation
      bottom = Math.min(z0, z1) - levelElevation
      flat =
        Math.abs(combinedMat[10]!) > 0.999 && Math.abs(z1 - z0) >= body.depth * unitFactor * 0.999
    }
    return {
      polygon,
      holes: polygon ? body.innerCurves.map(toPlan).filter((ring) => ring.length >= 3) : [],
      top,
      bottom,
      flat,
    }
  }

  progress('Processing sites...', 30)
  // Process sites
  const sites = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCSITE)
  console.log(`[IFC→Pascal] Found ${sites.size()} sites`)
  for (let i = 0; i < sites.size(); i++) {
    const siteExpressID = sites.get(i)
    const site = ifcApi.GetLine(modelID, siteExpressID)

    const nodeId = nodeIdFor(siteExpressID, 'site')
    expressIdToNodeId.set(siteExpressID, nodeId)
    rootNodeIds.push(nodeId)

    const siteNode = tryParse(SiteNode, 'site', {
      object: 'node',
      id: nodeId,
      type: 'site',
      name: site.Name?.value || site.LongName?.value || 'Site',
      parentId: null,
      visible: true,
      polygon: {
        // Placeholder until the whole model is read: fitSitePolygons below
        // replaces it with the site footprint or the imported extent.
        type: 'polygon',
        points: [
          [-15, -15],
          [15, -15],
          [15, 15],
          [-15, 15],
        ],
      },
      children: [],
      metadata: buildMetadata({
        ifcType: 'IFCSITE',
        expressID: siteExpressID,
        globalId: site.GlobalId?.value,
      }),
    })

    nodes[nodeId] = siteNode
  }

  progress('Processing buildings...', 40)
  // Process buildings
  const buildings = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCBUILDING)
  console.log(`[IFC→Pascal] Found ${buildings.size()} buildings`)
  for (let i = 0; i < buildings.size(); i++) {
    const buildingExpressID = buildings.get(i)
    const building = ifcApi.GetLine(modelID, buildingExpressID)

    const nodeId = nodeIdFor(buildingExpressID, 'building')
    expressIdToNodeId.set(buildingExpressID, nodeId)

    const parentExpressID = parentMap.get(buildingExpressID)
    const parentNodeId = parentExpressID ? expressIdToNodeId.get(parentExpressID) : null

    const buildingNode = tryParse(BuildingNode, 'building', {
      object: 'node',
      id: nodeId,
      type: 'building',
      name: building.Name?.value || building.LongName?.value || 'Building',
      parentId: parentNodeId || null,
      visible: true,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      children: [],
      metadata: buildMetadata({
        ifcType: 'IFCBUILDING',
        expressID: buildingExpressID,
        globalId: building.GlobalId?.value,
      }),
    })

    nodes[nodeId] = buildingNode

    attachNodeToGraph(nodeId, parentNodeId)
  }

  progress('Processing levels...', 50)
  // Process building storeys (levels)
  const storeys = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCBUILDINGSTOREY)
  console.log(`[IFC→Pascal] Found ${storeys.size()} levels`)
  for (let i = 0; i < storeys.size(); i++) {
    const storeyExpressID = storeys.get(i)
    const storey = ifcApi.GetLine(modelID, storeyExpressID)

    const nodeId = nodeIdFor(storeyExpressID, 'level')
    expressIdToNodeId.set(storeyExpressID, nodeId)

    const parentExpressID = parentMap.get(storeyExpressID)
    const parentNodeId = parentExpressID ? expressIdToNodeId.get(parentExpressID) : null

    // Resolve storey elevation from placement chain
    let elevation = storey.Elevation?.value ?? 0
    if (storey.ObjectPlacement?.value) {
      try {
        const worldMat = resolveWorldTransform(ifcApi, modelID, storey.ObjectPlacement.value)
        const worldOrigin = transformPoint3(worldMat, [0, 0, 0])
        elevation = worldToScene(worldOrigin)[2]
      } catch {
        elevation = (storey.Elevation?.value ?? 0) * unitFactor
      }
    } else {
      elevation *= unitFactor
    }
    if (!Number.isFinite(elevation)) {
      report.replaced.levelElevations++
      const explicit = (storey.Elevation?.value ?? 0) * unitFactor
      elevation = Number.isFinite(explicit) ? explicit : 0
    }
    storeyElevationByExpressId.set(storeyExpressID, elevation)

    const levelNode = tryParse(LevelNode, 'level', {
      object: 'node',
      id: nodeId,
      type: 'level',
      name: storey.Name?.value || storey.LongName?.value || `Level ${i}`,
      level: i,
      parentId: parentNodeId || null,
      visible: true,
      children: [],
      metadata: buildMetadata({
        ifcType: 'IFCBUILDINGSTOREY',
        expressID: storeyExpressID,
        globalId: storey.GlobalId?.value,
        elevation,
      }),
    })

    nodes[nodeId] = levelNode

    attachNodeToGraph(nodeId, parentNodeId)
  }

  // Pascal stacks levels from their stored heights. Match those heights to
  // IFC storey elevations, and keep the datum: the lowest storey of a building
  // carries its own elevation as baseElevation, so the exported stack starts
  // where the IFC model says it does instead of at y=0.
  const storeysByBuilding = new Map<number | null, number[]>()
  for (let i = 0; i < storeys.size(); i++) {
    const storeyExpressId = storeys.get(i)
    const buildingExpressId = parentMap.get(storeyExpressId) ?? null
    const group = storeysByBuilding.get(buildingExpressId) ?? []
    group.push(storeyExpressId)
    storeysByBuilding.set(buildingExpressId, group)
  }
  for (const group of storeysByBuilding.values()) {
    group.sort(
      (a, b) => (storeyElevationByExpressId.get(a) ?? 0) - (storeyElevationByExpressId.get(b) ?? 0),
    )
    for (let index = 0; index < group.length; index++) {
      const expressId = group[index]!
      const nodeId = expressIdToNodeId.get(expressId)
      const level = nodeId ? nodes[nodeId] : undefined
      if (level?.type !== 'level') continue
      const nextExpressId = group[index + 1]
      const height = nextExpressId
        ? (storeyElevationByExpressId.get(nextExpressId) ?? 0) -
          (storeyElevationByExpressId.get(expressId) ?? 0)
        : (grossHeightByExpressId.get(expressId) ?? DEFAULT_LEVEL_HEIGHT)
      level.level = index
      level.height = height > 0.1 ? height : DEFAULT_LEVEL_HEIGHT
      // baseElevation is an additive offset on top of the stack, so only the
      // group's lowest storey needs it; the rest inherit it through the
      // cumulative stack and keep their floor-to-floor heights.
      if (index === 0) {
        const datum = storeyElevationByExpressId.get(expressId)
        if (typeof datum === 'number' && Number.isFinite(datum)) level.baseElevation = datum
      }
    }
  }

  // Visit aggregates in their declared part order before processing the
  // storey's slabs, windows or pipe segments as independent products.
  if (index && kinds.stair) {
    const readMember = (id: number, parentId: string | null) => {
      const identity = pascalIdentity.get(id)
      if (!identity || usedPascalIds.has(identity.id) || expressIdToNodeId.has(id)) return
      const line = index.read(id)
      const ifcType = ifcApi.GetNameFromTypeCode(line.type).toUpperCase()
      const predefinedType = line.PredefinedType?.value
      const member = readCirculationProduct(
        identity.type,
        ifcType,
        predefinedType,
        identity.values,
        {
          id: identity.id,
          parentId,
          name: line.Name?.value,
          metadata: buildMetadata({
            ifcType,
            expressID: id,
            globalId: line.GlobalId?.value,
            predefinedType,
          }),
        },
      )
      if (!member) return
      nodes[member.id] = member
      usedPascalIds.add(member.id)
      expressIdToNodeId.set(id, member.id)
      attachNodeToGraph(member.id, parentId)
      return member
    }
    for (const [id, identity] of pascalIdentity) {
      if (identity.type === 'elevator') {
        const parent = expressIdToNodeId.get(parentMap.get(id) ?? -1)
        if (parent && nodes[parent]?.type === 'building') readMember(id, parent)
      }
      if (identity.type !== 'stair') continue
      const stair = readMember(id, resolveElementParent(id))
      if (!stair) continue
      for (const part of childrenMap.get(id) ?? []) {
        const child = pascalIdentity.get(part)
        if (child?.type === 'stair-segment' && readMember(part, stair.id)) continue
        // Guard, stringer and curved body meshes are generated by the assembly.
        if (child?.values.CirculationRecipe) expressIdToNodeId.set(part, stair.id)
      }
    }
  }
  if (index && kinds.roof) {
    const readProduct = (expressId: number, parentId: string | null) => {
      const identity = pascalIdentity.get(expressId)
      if (!identity || expressIdToNodeId.has(expressId) || usedPascalIds.has(identity.id)) return
      const line = index.read(expressId)
      const ifcType = ifcApi.GetNameFromTypeCode(line.type).toUpperCase()
      const product = readRoofProduct(identity.type, ifcType, identity.values, {
        id: identity.id,
        name: line.Name?.value,
        parentId,
        metadata: buildMetadata({
          ifcType,
          expressID: expressId,
          globalId: line.GlobalId?.value,
          predefinedType: line.PredefinedType?.value,
        }),
      })
      if (!product) return
      usedPascalIds.add(product.id)
      nodes[product.id] = product
      expressIdToNodeId.set(expressId, product.id)
      attachNodeToGraph(product.id, parentId)
      return product
    }
    for (const [id, identity] of pascalIdentity) {
      if (identity.type !== 'roof') continue
      const roof = readProduct(id, resolveElementParent(id))
      if (roof)
        for (const child of childrenMap.get(id) ?? [])
          if (pascalIdentity.get(child)?.type === 'roof-segment') readProduct(child, roof.id)
    }
    for (const [id, identity] of pascalIdentity)
      if (identity.type === 'roof-segment' && !expressIdToNodeId.has(id))
        readProduct(id, resolveElementParent(id))
    for (const [id, identity] of pascalIdentity) {
      const host = identity.values.RoofHost
      if (typeof host === 'string' && nodes[host]?.type === 'roof-segment') readProduct(id, host)
      else if (!host && identity.values.RoofRecipe) readProduct(id, resolveElementParent(id))
    }
  }

  progress('Processing walls...', 60)

  // Build void/fill relationship maps for doors, windows and slab holes
  // IFCRELVOIDSELEMENT: wall/slab (RelatingBuildingElement) → opening (RelatedOpeningElement)
  const hostToOpenings = new Map<number, number[]>()
  const relVoids = relationIds(WebIFC.IFCRELVOIDSELEMENT)
  for (let i = 0; i < relVoids.size(); i++) {
    const rel = readRelation(relVoids.get(i))
    const hostId = rel.RelatingBuildingElement?.value
    const openingId = rel.RelatedOpeningElement?.value
    if (hostId && openingId) {
      if (!hostToOpenings.has(hostId)) hostToOpenings.set(hostId, [])
      hostToOpenings.get(hostId)!.push(openingId)
    }
  }

  // IFCRELFILLSELEMENT: opening (RelatingOpeningElement) → door/window (RelatedBuildingElement)
  const openingToFill = new Map<number, number>()
  const relFills = relationIds(WebIFC.IFCRELFILLSELEMENT)
  for (let i = 0; i < relFills.size(); i++) {
    const rel = readRelation(relFills.get(i))
    const openingId = rel.RelatingOpeningElement?.value
    const fillId = rel.RelatedBuildingElement?.value
    if (openingId && fillId) {
      openingToFill.set(openingId, fillId)
    }
  }

  // Collect all door and window expressIDs for type checking
  const doorExpressIds = new Set<number>()
  const windowExpressIds = new Set<number>()
  for (const doorType of [WebIFC.IFCDOOR, WebIFC.IFCDOORSTANDARDCASE]) {
    const ids = ifcApi.GetLineIDsWithType(modelID, doorType)
    for (let i = 0; i < ids.size(); i++) doorExpressIds.add(ids.get(i))
  }
  for (const winType of [WebIFC.IFCWINDOW, WebIFC.IFCWINDOWSTANDARDCASE]) {
    const ids = ifcApi.GetLineIDsWithType(modelID, winType)
    for (let i = 0; i < ids.size(); i++) windowExpressIds.add(ids.get(i))
  }

  // IfcMaterialLayerSetUsage places the wall body relative to its reference
  // line: across [low, high] on the wall's local Y (model units).
  const layerUsageByElement = new Map<number, { low: number; high: number }>()
  try {
    const relMaterials = relationIds(WebIFC.IFCRELASSOCIATESMATERIAL)
    for (let i = 0; i < relMaterials.size(); i++) {
      try {
        const rel = readRelation(relMaterials.get(i))
        if (!rel.RelatingMaterial?.value || !rel.RelatedObjects) continue
        const usage = ifcApi.GetLine(modelID, rel.RelatingMaterial.value)
        if (usage.type !== WebIFC.IFCMATERIALLAYERSETUSAGE || !usage.ForLayerSet?.value) continue
        if (String(usage.LayerSetDirection?.value ?? 'AXIS2').toUpperCase() !== 'AXIS2') continue
        const layerSet = ifcApi.GetLine(modelID, usage.ForLayerSet.value)
        let total = 0
        for (const layerRef of layerSet.MaterialLayers ?? []) {
          total += Number(ifcApi.GetLine(modelID, layerRef.value).LayerThickness?.value ?? 0)
        }
        const offset = Number(usage.OffsetFromReferenceLine?.value ?? 0)
        if (!(total > 0) || !Number.isFinite(offset)) continue
        const negative = String(usage.DirectionSense?.value ?? '').toUpperCase() === 'NEGATIVE'
        const extent = negative
          ? { low: offset - total, high: offset }
          : { low: offset, high: offset + total }
        for (const object of rel.RelatedObjects) layerUsageByElement.set(object.value, extent)
      } catch {
        /* skip rel */
      }
    }
  } catch {
    /* no material rels */
  }
  // Wall node id → plan unit vector from the IFC reference line into the body.
  const wallBodySides = new Map<string, [number, number]>()

  // IfcRelConnectsPathElements: walls joined at an end (ATSTART/ATEND).
  const wallConnections: [number, number][] = []
  const authoredPaths = new Set<string>()
  const pathConnections: PathConnection[] = []
  try {
    const relPaths = relationIds(WebIFC.IFCRELCONNECTSPATHELEMENTS)
    for (let i = 0; i < relPaths.size(); i++) {
      try {
        const rel = readRelation(relPaths.get(i))
        const ends = [rel.RelatingConnectionType?.value, rel.RelatedConnectionType?.value].map(
          (value) => String(value ?? '').toUpperCase(),
        )
        if (!ends.some((value) => value === 'ATSTART' || value === 'ATEND')) continue
        const a = rel.RelatingElement?.value
        const b = rel.RelatedElement?.value
        if (a && b) {
          wallConnections.push([a, b])
          pathConnections.push([a, ends[0]!, b, ends[1]!])
        }
      } catch {
        /* skip rel */
      }
    }
  } catch {
    /* no connection rels */
  }

  // Process walls (both IFCWALL and IFCWALLSTANDARDCASE)
  const wallTypes = [
    WebIFC.IFCWALL,
    WebIFC.IFCWALLSTANDARDCASE,
    WebIFC.IFCCURTAINWALL,
    WebIFC.IFCRAILING,
  ]
  for (const wallType of wallTypes) {
    const walls = ifcApi.GetLineIDsWithType(modelID, wallType)
    for (let i = 0; i < walls.size(); i++) {
      const wallExpressID = walls.get(i)
      if (expressIdToNodeId.has(wallExpressID)) continue

      const wall = ifcApi.GetLine(modelID, wallExpressID)

      const recipe = wallRecipe('wall', pascalIdentity.get(wallExpressID)?.values)
      if ((wallType === WebIFC.IFCCURTAINWALL || wallType === WebIFC.IFCRAILING) && !recipe)
        continue
      const nodeId = nodeIdFor(wallExpressID, 'wall')
      if (recipe) authoredPaths.add(nodeId)
      expressIdToNodeId.set(wallExpressID, nodeId)

      const parentNodeId = resolveElementParent(wallExpressID)

      let start: [number, number] = [0, 0]
      let end: [number, number] | null = null
      let thickness: number | undefined
      let height: number | undefined
      let onReferenceLine = false

      try {
        // Resolve world placement
        const worldMat = wall.ObjectPlacement?.value
          ? resolveWorldTransform(ifcApi, modelID, wall.ObjectPlacement.value)
          : identity()

        // Try to get axis polyline (local 2D line along wall)
        const axisPts = getAxisPolyline(ifcApi, modelID, wall)

        if (axisPts && axisPts.length >= 2) {
          onReferenceLine = true
          const s0 = worldToScene(transformPoint3(worldMat, axisPts[0]))
          const s1 = worldToScene(transformPoint3(worldMat, axisPts[axisPts.length - 1]))
          start = [s0[0], s0[1]]
          end = [s1[0], s1[1]]
        } else {
          // Fallback: use placement origin + body XDim for length
          const s = worldToScene(transformPoint3(worldMat, [0, 0, 0]))
          start = [s[0], s[1]]
          // Will try to get length from body below
        }

        // Get body extrusion data for thickness/height
        const body = getBodyExtrusionData(ifcApi, modelID, wall)

        if (body.depth) {
          if (opts.extrusionDepthIsHeight) {
            height = body.depth * unitFactor
          } else {
            thickness = body.depth * unitFactor
          }
        }

        const dimForThickness = opts.swapProfileDimensions ? body.xDim : body.yDim
        if (dimForThickness) {
          thickness = dimForThickness * unitFactor
        } else if (body.profilePoints && body.profilePoints.length >= 3) {
          const ys = body.profilePoints.map((p) => p[1])
          thickness = (Math.max(...ys) - Math.min(...ys)) * unitFactor
        }

        // If no axis polyline, derive the centerline from the body's local
        // profile. IFC rectangle/profile dimensions are centered on the wall
        // placement origin. Treating that origin as an endpoint shifts every
        // such wall by half its own length (most visible on exterior walls).
        if (!axisPts) {
          const extrusionMat = getExtrusionPosition(ifcApi, modelID, wall)
          const centerlineMat = extrusionMat ? multiply(worldMat, extrusionMat) : worldMat
          let localStart: number[] | null = null
          let localEnd: number[] | null = null

          if (body.profilePoints && body.profilePoints.length >= 3) {
            const xs = body.profilePoints.map((point) => point[0])
            const ys = body.profilePoints.map((point) => point[1])
            const minX = Math.min(...xs)
            const maxX = Math.max(...xs)
            const centerY = (Math.min(...ys) + Math.max(...ys)) / 2
            localStart = [minX, centerY, 0]
            localEnd = [maxX, centerY, 0]
          } else if (body.xDim) {
            // Rectangle profiles carry their outline in XDim/YDim plus their
            // own Position. The wall's axis is the profile's own x: from the
            // midpoint of its −x face to the midpoint of its +x face, both
            // taken through the profile placement.
            const corners = rectangleCorners(body)
            const centreOf = (from: number[], to: number[]) => [
              (from[0]! + to[0]!) / 2,
              (from[1]! + to[1]!) / 2,
            ]
            const startCentre = centreOf(corners[3]!, corners[0]!)
            const endCentre = centreOf(corners[1]!, corners[2]!)
            localStart = [startCentre[0]!, startCentre[1]!, 0]
            localEnd = [endCentre[0]!, endCentre[1]!, 0]
          }

          if (localStart && localEnd) {
            const s0 = worldToScene(transformPoint3(centerlineMat, localStart))
            const s1 = worldToScene(transformPoint3(centerlineMat, localEnd))
            start = [s0[0], s0[1]]
            end = [s1[0], s1[1]]
          }
        }
      } catch {
        // keep defaults
      }

      // Skip walls where we couldn't determine geometry
      if (!end) {
        expressIdToNodeId.delete(wallExpressID)
        continue
      }

      // Plain IFCWALL frequently carries Brep / mapped geometry rather
      // than a clean IfcExtrudedAreaSolid, so getBodyExtrusionData can't
      // read its height/thickness (only IFCWALLSTANDARDCASE reliably
      // works). First try to recover real dims from the element's mesh
      // bounding box; only then fall back to the editor's wall defaults
      // so the wall renders at a sensible size instead of collapsing to
      // a zero-height sliver (which also breaks the door/window CSG
      // cutouts punched into it).
      if (height === undefined || thickness === undefined) {
        const wallLenM = Math.hypot(end[0] - start[0], end[1] - start[1])
        if (wallLenM > 1e-6) {
          // Project the wall mesh onto its own axis so length, thickness
          // and height are read in the wall frame (rotation-invariant) —
          // a world-space AABB conflates length and thickness on rotated
          // walls. Axis is the normalised start→end direction in the
          // IFC ground plane, which is also the mapping used for the
          // wall's start/end above.
          const axisX = (end[0] - start[0]) / wallLenM
          // Back to IFC world XY, the frame measureWallLocalExtents projects in.
          const axisY = (planDepthSign * (end[1] - start[1])) / wallLenM
          const extents = measureWallLocalExtents(ifcApi, modelID, wallExpressID, axisX, axisY)
          const geom = extents
            ? wallHeightThicknessFromExtents(extents, wallLenM, unitFactor)
            : null
          if (geom) {
            if (height === undefined) height = geom.height
            if (thickness === undefined) thickness = geom.thickness
          }
        }
      }
      if (height === undefined) height = DEFAULT_WALL_HEIGHT
      if (thickness === undefined) thickness = DEFAULT_WALL_THICKNESS

      // Every later pass (merging, corner joins, room faces) works on body
      // centrelines; a face reference line is restored at the end as
      // `justification` (see applyWallReferenceLines).
      const layers = layerUsageByElement.get(wallExpressID)
      if (!recipe && layers && onReferenceLine && wall.ObjectPlacement?.value) {
        const worldMat = resolveWorldTransform(ifcApi, modelID, wall.ObjectPlacement.value)
        const sideX = worldMat[1]!
        const sideY = planDepthSign * worldMat[5]!
        const sideLength = Math.hypot(sideX, sideY)
        const low = layers.low * unitFactor
        const high = layers.high * unitFactor
        const centre = (low + high) / 2
        if (sideLength > 1e-6 && Math.abs(centre) > Math.max(0.001, thickness * 0.02)) {
          const side: [number, number] = [sideX / sideLength, sideY / sideLength]
          start = [start[0] + side[0] * centre, start[1] + side[1] * centre]
          end = [end[0] + side[0] * centre, end[1] + side[1] * centre]
          const faceTolerance = Math.max(0.002, thickness * 0.02)
          if (Math.abs(low) <= faceTolerance) wallBodySides.set(nodeId, side)
          else if (Math.abs(high) <= faceTolerance) wallBodySides.set(nodeId, [-side[0], -side[1]])
        }
      }

      const wallNode = tryParse(WallNode, 'wall', {
        object: 'node',
        id: nodeId,
        type: 'wall',
        name: wall.Name?.value || `Wall ${i + 1}`,
        parentId: parentNodeId || null,
        visible: true,
        start,
        end,
        thickness,
        height,
        frontSide: 'unknown',
        backSide: 'unknown',
        children: [],
        ...recipe,
        metadata: buildMetadata({
          ifcType: ifcApi.GetNameFromTypeCode(wallType),
          expressID: wallExpressID,
          globalId: wall.GlobalId?.value,
        }),
      })

      nodes[nodeId] = wallNode

      attachNodeToGraph(nodeId, parentNodeId)
    }
  }

  // Cladding, linings and embedded walls fall through to the imported-mesh
  // pass. Ends that met a removed lining still reach its host wall's body.
  const wallLinings = new Map<number, number>()
  for (const [wallNodeId, host] of redundantWallIds(
    Object.values(nodes).filter((node): node is WallNode => isNativeWall(node)),
  )) {
    const expressId = meta(nodes[wallNodeId]).expressID
    if (expressId === undefined || hostToOpenings.has(expressId) || pascalIdentity.has(expressId))
      continue
    const hostExpressId = meta(host).expressID
    const thickness = (nodes[wallNodeId] as WallNode).thickness ?? 0
    if (hostExpressId !== undefined)
      wallLinings.set(hostExpressId, Math.max(wallLinings.get(hostExpressId) ?? 0, thickness))
    for (const node of Object.values(nodes) as { children?: string[] }[]) {
      if (node.children?.includes(wallNodeId))
        node.children = node.children.filter((id) => id !== wallNodeId)
    }
    if (rootNodeIds.includes(wallNodeId)) rootNodeIds.splice(rootNodeIds.indexOf(wallNodeId), 1)
    delete nodes[wallNodeId]
    expressIdToNodeId.delete(expressId)
  }

  // Process doors and windows via void/fill relationships
  for (const [wallExpressID, openingIds] of hostToOpenings) {
    const wallNodeId = expressIdToNodeId.get(wallExpressID)
    if (!wallNodeId) continue
    const wallNode = nodes[wallNodeId] as WallNode
    if (!isNativeWall(wallNode)) continue

    const wallDx = wallNode.end[0] - wallNode.start[0]
    const wallDy = wallNode.end[1] - wallNode.start[1]
    const wallLength = Math.sqrt(wallDx * wallDx + wallDy * wallDy)

    // Wall world matrix for projecting opening positions
    let wallWorldMat: Mat4 | null = null
    try {
      const wall = ifcApi.GetLine(modelID, wallExpressID)
      if (wall.ObjectPlacement?.value) {
        wallWorldMat = resolveWorldTransform(ifcApi, modelID, wall.ObjectPlacement.value)
      }
    } catch {
      /* ignore */
    }

    for (const openingId of openingIds) {
      const fillId = openingToFill.get(openingId)
      if (!fillId) continue
      // IFC fills belong to at most one opening, which voids one host element.
      // Repeated or conflicting relationships must not emit another node.
      if (expressIdToNodeId.has(fillId)) continue

      const isDoor = doorExpressIds.has(fillId)
      const isWindow = windowExpressIds.has(fillId)
      if (!isDoor && !isWindow) continue

      try {
        const element = ifcApi.GetLine(modelID, fillId)

        // Get dimensions from OverallWidth/OverallHeight
        let width: number | undefined
        let height: number | undefined
        if (element.OverallWidth?.value) width = element.OverallWidth.value * unitFactor
        if (element.OverallHeight?.value) height = element.OverallHeight.value * unitFactor

        // Compute position along wall from opening placement
        let position: number | undefined
        try {
          const opening = ifcApi.GetLine(modelID, openingId)
          if (opening.ObjectPlacement?.value) {
            const openingWorldMat = resolveWorldTransform(
              ifcApi,
              modelID,
              opening.ObjectPlacement.value,
            )
            const openingScene = worldToScene(transformPoint3(openingWorldMat, [0, 0, 0]))
            const ox = openingScene[0] - wallNode.start[0]
            const oy = openingScene[1] - wallNode.start[1]
            if (wallLength > 1e-6) {
              const dot = (ox * wallDx + oy * wallDy) / wallLength
              // Clamp so the opening's [pos - w/2, pos + w/2] footprint
              // stays inside the wall — an overflowing CSG cutout breaks
              // the wall mesh.
              const half = (width ?? 0) / 2
              const lo = Math.min(half, wallLength / 2)
              const hi = Math.max(wallLength - half, wallLength / 2)
              position = Math.max(lo, Math.min(hi, dot))
            }
          }
        } catch {
          /* ignore */
        }

        // Get sill height for windows from opening placement Z relative to wall
        let sillHeight: number | undefined
        if (isWindow) {
          try {
            const opening = ifcApi.GetLine(modelID, openingId)
            if (opening.ObjectPlacement?.value) {
              const openingWorldMat = resolveWorldTransform(
                ifcApi,
                modelID,
                opening.ObjectPlacement.value,
              )
              const openingScene = worldToScene(transformPoint3(openingWorldMat, [0, 0, 0]))
              if (wallWorldMat) {
                const wallScene = worldToScene(transformPoint3(wallWorldMat, [0, 0, 0]))
                sillHeight = openingScene[2] - wallScene[2]
              } else {
                sillHeight = openingScene[2]
              }
              if (sillHeight !== undefined && sillHeight < 0.01) sillHeight = undefined
            }
          } catch {
            /* ignore */
          }
        }

        if (isDoor) {
          const nodeId = nodeIdFor(fillId, 'door')

          // Vertical centering is now handled: door center Y = height/2 so the
          // opening sits at the correct position. Remaining caveat: door bottom
          // is assumed at floor y=0 (i.e. the door starts at the wall's base).
          // Defaults match @pascal-app/core door schema fallbacks.
          const doorPosition: [number, number, number] = [position ?? 0, (height ?? 2.1) / 2, 0]
          const doorNode = tryParse(DoorNode, 'door', {
            object: 'node',
            id: nodeId,
            type: 'door',
            frameThickness: NEW_DOOR_FRAME_THICKNESS,
            name: element.Name?.value || `Door`,
            parentId: wallNodeId,
            visible: true,
            width: width ?? 0.9,
            height: height ?? 2.1,
            position: doorPosition,
            wallId: wallNodeId,
            floorThresholdVersion: 1,
            ...doorStyleFromIfcOperation(
              element.OperationType?.value,
              element.UserDefinedOperationType?.value,
            ),
            ...wallRecipe('door', pascalIdentity.get(fillId)?.values),
            metadata: buildMetadata({
              ifcType: 'IFCDOOR',
              expressID: fillId,
              globalId: element.GlobalId?.value,
              hostWallExpressID: wallExpressID,
              operationType: element.OperationType?.value,
            }),
          })

          nodes[nodeId] = doorNode
          expressIdToNodeId.set(fillId, nodeId)
          wallNode.children.push(nodeId)
        } else {
          const nodeId = nodeIdFor(fillId, 'window')

          // WindowNode has no sill field: the sill sets the centre height in
          // position[1]; the IFC value is kept in metadata as well.
          const windowPosition: [number, number, number] = [
            position ?? 0,
            (sillHeight ?? 0) + (height ?? 1.2) / 2,
            0,
          ]
          const windowNode = tryParse(WindowNode, 'window', {
            object: 'node',
            id: nodeId,
            type: 'window',
            name: element.Name?.value || `Window`,
            parentId: wallNodeId,
            visible: true,
            width: width ?? 1.0,
            height: height ?? 1.2,
            position: windowPosition,
            ...wallRecipe('window', pascalIdentity.get(fillId)?.values),
            wallId: wallNodeId,
            floorThresholdVersion: 1,
            metadata: buildMetadata({
              ifcType: 'IFCWINDOW',
              expressID: fillId,
              globalId: element.GlobalId?.value,
              hostWallExpressID: wallExpressID,
              sillHeight,
            }),
          })

          nodes[nodeId] = windowNode
          expressIdToNodeId.set(fillId, nodeId)
          wallNode.children.push(nodeId)
        }
      } catch {
        // skip this opening
      }
    }
  }

  // Process any doors/windows NOT linked via the void/fill chain. Some
  // exporters (e.g. the Paris sample) carve openings with
  // IFCRELVOIDSELEMENT but omit IFCRELFILLSELEMENT, so the
  // door/window → wall link is only implicit in the element's world
  // placement. We recover it by projecting the element's world position
  // onto the nearest wall segment. Anything farther than
  // HOST_WALL_MAX_DIST from every wall is left for the exact imported-mesh
  // fallback below. A standalone Pascal door/window has wall-local
  // coordinates, so putting one at its spatial container's origin silently
  // moves it away from its IFC placement.
  const HOST_WALL_MAX_DIST = 1.0 // metres

  type WallInfo = {
    nodeId: string
    start: [number, number]
    end: [number, number]
    length: number
    baseY: number
  }
  const wallInfos: WallInfo[] = []
  for (const [wallExpressId, wallNodeId] of expressIdToNodeId) {
    const node = nodes[wallNodeId]
    if (!isNativeWall(node)) continue
    const w = node as WallNode
    const length = Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1])
    if (length < 1e-6) continue
    let baseY = 0
    try {
      const wall = ifcApi.GetLine(modelID, wallExpressId)
      if (wall.ObjectPlacement?.value) {
        const m = resolveWorldTransform(ifcApi, modelID, wall.ObjectPlacement.value)
        baseY = worldToScene(transformPoint3(m, [0, 0, 0]))[2]
      }
    } catch {
      /* keep baseY = 0 */
    }
    wallInfos.push({ nodeId: wallNodeId, start: w.start, end: w.end, length, baseY })
  }

  // Pick the host wall for an opening at ground-plane point [x, y] with
  // the given width. Among walls within HOST_WALL_MAX_DIST
  // perpendicular, prefer one long enough to contain the opening — the
  // castle's IFCWALL decomposition leaves tiny stub walls near corners,
  // and a plain nearest-by-distance match would snap (say) a 0.7m door
  // onto a 0.4m stub, so its CSG cutout overflows and breaks the wall.
  // Returns the along-wall position already clamped so the opening
  // footprint stays inside the wall.
  const findHostWall = (x: number, y: number, width: number) => {
    let best: { info: WallInfo; along: number; dist: number; fits: boolean } | null = null
    for (const info of wallInfos) {
      const dx = info.end[0] - info.start[0]
      const dy = info.end[1] - info.start[1]
      const lenSq = dx * dx + dy * dy
      if (lenSq < 1e-9) continue
      const t = Math.max(
        0,
        Math.min(1, ((x - info.start[0]) * dx + (y - info.start[1]) * dy) / lenSq),
      )
      const footX = info.start[0] + t * dx
      const footY = info.start[1] + t * dy
      const dist = Math.hypot(x - footX, y - footY)
      if (dist > HOST_WALL_MAX_DIST) continue
      // Keep the [along - width/2, along + width/2] span inside the wall.
      const half = width / 2
      const lo = Math.min(half, info.length / 2)
      const hi = Math.max(info.length - half, info.length / 2)
      const along = Math.max(lo, Math.min(hi, t * info.length))
      const fits = info.length + 1e-6 >= width
      const cand = { info, along, dist, fits }
      if (!best) {
        best = cand
      } else if (cand.fits !== best.fits) {
        if (cand.fits) best = cand
      } else if (cand.dist < best.dist) {
        best = cand
      }
    }
    return best
  }

  for (const fillId of [...doorExpressIds, ...windowExpressIds]) {
    if (expressIdToNodeId.has(fillId)) continue
    try {
      const element = ifcApi.GetLine(modelID, fillId)
      const isDoor = doorExpressIds.has(fillId)

      // A Pascal WindowNode is always hosted vertically in a wall. Roof
      // windows need their full IFC transform, so leave skylights unmapped
      // here and preserve them as imported mesh geometry below.
      if (!isDoor && String(element.PredefinedType?.value ?? '').toUpperCase() === 'SKYLIGHT') {
        continue
      }

      let width: number | undefined
      let height: number | undefined
      if (element.OverallWidth?.value) width = element.OverallWidth.value * unitFactor
      if (element.OverallHeight?.value) height = element.OverallHeight.value * unitFactor

      // Element world placement → scene point. Ground plane is [x, y]
      // (IFC X/Y, matching wall start/end); vertical is component [2].
      let scene: number[] | null = null
      try {
        if (element.ObjectPlacement?.value) {
          const m = resolveWorldTransform(ifcApi, modelID, element.ObjectPlacement.value)
          scene = worldToScene(transformPoint3(m, [0, 0, 0]))
        }
      } catch {
        /* no placement */
      }

      const effWidth = width ?? (isDoor ? 0.9 : 1.0)
      const hosted = scene ? findHostWall(scene[0], scene[1], effWidth) : null

      // Native Pascal openings require a native Pascal wall. Preserve
      // unhosted openings as exact IFC meshes instead of inventing a
      // wall-local position at [0, 0, 0].
      if (!hosted) continue

      // Parent to (and live inside) the wall — same as the void/fill path.
      const parentNodeId = hosted.info.nodeId

      if (isDoor) {
        const h = height ?? 2.1
        const nodeId = nodeIdFor(fillId, 'door')
        const doorNode = tryParse(DoorNode, 'door', {
          object: 'node',
          id: nodeId,
          type: 'door',
          frameThickness: NEW_DOOR_FRAME_THICKNESS,
          name: element.Name?.value || `Door`,
          parentId: parentNodeId,
          visible: true,
          width: width ?? 0.9,
          height: h,
          position: [hosted.along, h / 2, 0],
          wallId: hosted.info.nodeId,
          floorThresholdVersion: 1,
          ...doorStyleFromIfcOperation(
            element.OperationType?.value,
            element.UserDefinedOperationType?.value,
          ),
          metadata: buildMetadata({
            ifcType: 'IFCDOOR',
            expressID: fillId,
            globalId: element.GlobalId?.value,
            operationType: element.OperationType?.value,
          }),
        })
        nodes[nodeId] = doorNode
        expressIdToNodeId.set(fillId, nodeId)
        if (parentNodeId && nodes[parentNodeId]) {
          ;(nodes[parentNodeId] as { children?: string[] }).children?.push(nodeId)
        }
      } else {
        const h = height ?? 1.2
        const sill = scene ? Math.max(0, scene[2] - hosted.info.baseY) : 0
        const nodeId = nodeIdFor(fillId, 'window')
        const windowNode = tryParse(WindowNode, 'window', {
          object: 'node',
          id: nodeId,
          type: 'window',
          name: element.Name?.value || `Window`,
          parentId: parentNodeId,
          visible: true,
          width: width ?? 1.0,
          height: h,
          position: [hosted.along, sill + h / 2, 0],
          wallId: hosted.info.nodeId,
          floorThresholdVersion: 1,
          metadata: buildMetadata({
            ifcType: 'IFCWINDOW',
            expressID: fillId,
            globalId: element.GlobalId?.value,
            sillHeight: sill,
          }),
        })
        nodes[nodeId] = windowNode
        expressIdToNodeId.set(fillId, nodeId)
        if (parentNodeId && nodes[parentNodeId]) {
          ;(nodes[parentNodeId] as { children?: string[] }).children?.push(nodeId)
        }
      }
    } catch {
      // skip
    }
  }

  const structuralTypes = new Map<number, Record<string, unknown>>()
  if (index)
    for (const [expressId, identity] of pascalIdentity) {
      if (
        !isStructuralKind(identity.type) ||
        !kinds[identity.type] ||
        usedPascalIds.has(identity.id) ||
        expressIdToNodeId.has(expressId)
      )
        continue
      const line = index.read(expressId)
      const ifcType = ifcApi.GetNameFromTypeCode(line.type).toUpperCase()
      const parentId = resolveElementParent(expressId)
      const result = readStructure(identity.type, ifcType, identity.values, {
        id: identity.id,
        name: line.Name?.value,
        parentId,
        metadata: buildMetadata({
          ifcType,
          expressID: expressId,
          globalId: line.GlobalId?.value,
          predefinedType: line.PredefinedType?.value,
        }),
      })
      if (!result) continue
      const type = index.types.get(expressId)
      if (result.definition) {
        if (type === undefined) continue
        structuralTypes.set(type, result.definition)
      }
      nodes[result.node.id] = result.node
      usedPascalIds.add(result.node.id)
      expressIdToNodeId.set(expressId, result.node.id)
      attachNodeToGraph(result.node.id, parentId)
    }

  // Process slabs
  const slabs = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCSLAB)
  console.log(`[IFC→Pascal] Found ${slabs.size()} slabs`)
  for (let i = 0; i < slabs.size(); i++) {
    const slabExpressID = slabs.get(i)
    if (expressIdToNodeId.has(slabExpressID)) continue
    const slab = ifcApi.GetLine(modelID, slabExpressID)

    // SlabNode represents a horizontal plan polygon and participates in
    // Pascal's storey-wide wall-support calculation. Preserve roofs and stair
    // landings as exact meshes: roofs may be sloped, while a local landing is
    // not a storey floor and must not raise adjacent wall bases.
    const hasMesh = importedMeshPrimitivesFor(slabExpressID).length > 0
    if (unreadableGeometry.has(slabExpressID)) continue
    const slabPredefinedType = String(slab.PredefinedType?.value ?? '').toUpperCase()
    if ((slabPredefinedType === 'ROOF' || slabPredefinedType === 'LANDING') && hasMesh) continue

    const levelElevation = elementLevelElevation(slabExpressID)
    let plan: ExtrudedPlan | null = null
    try {
      plan = extrudedPlan(slab, levelElevation)
    } catch {
      // mesh fallback below
    }
    // A sloped or tilted slab is not a Pascal floor; keep its exact mesh.
    if (plan?.flat === false && hasMesh) continue
    if (!plan?.polygon) continue

    // Revit extrudes floors down from their top, other tools up from their
    // bottom: the top is wherever the extrusion ends highest. The mesh wins
    // when the body is more than that one extrusion (extra items, clipping).
    const meshRange = meshHeightRange(slabExpressID)
    const meshAgrees =
      !meshRange ||
      (plan.top !== null &&
        Math.abs(meshRange.max - plan.top) <= 0.01 &&
        Math.abs(meshRange.min - (plan.bottom ?? plan.top)) <= 0.01)
    const top = (meshAgrees ? plan.top : meshRange?.max) ?? 0
    const bottom = meshAgrees ? (plan.bottom ?? undefined) : meshRange?.min
    const thickness =
      bottom !== undefined && top - bottom >= 0.005 ? top - bottom : DEFAULT_SLAB_THICKNESS

    const holes = [
      ...plan.holes,
      ...(hostToOpenings.get(slabExpressID) ?? []).flatMap((openingId) => {
        try {
          const opening = extrudedPlan(ifcApi.GetLine(modelID, openingId), levelElevation)
          return opening?.polygon ? [opening.polygon] : []
        } catch {
          return []
        }
      }),
    ]

    const parentNodeId = resolveElementParent(slabExpressID)
    const nodeId = nodeIdFor(slabExpressID, 'slab')
    expressIdToNodeId.set(slabExpressID, nodeId)
    const slabNode = tryParse(SlabNode, 'slab', {
      object: 'node',
      id: nodeId,
      type: 'slab',
      name: slab.Name?.value || `Slab ${i + 1}`,
      parentId: parentNodeId || null,
      visible: true,
      polygon: plan.polygon,
      holes,
      holeMetadata: holes.map(() => ({ source: 'manual' })),
      elevation: top,
      thickness,
      metadata: buildMetadata({
        ifcType: 'IFCSLAB',
        expressID: slabExpressID,
        globalId: slab.GlobalId?.value,
        predefinedType: slab.PredefinedType?.value,
        sourceColor: importedMeshPrimitivesFor(slabExpressID)[0]?.color,
      }),
    })

    nodes[nodeId] = slabNode

    attachNodeToGraph(nodeId, parentNodeId)
  }

  // Ceiling and flooring coverings become Pascal ceilings and floor finishes
  // (see room-first.ts). Everything else stays an exact imported mesh.
  const coveringIds = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCCOVERING)
  for (let i = 0; i < coveringIds.size(); i++) {
    const coveringExpressID = coveringIds.get(i)
    try {
      const covering = ifcApi.GetLine(modelID, coveringExpressID)
      const role = String(covering.PredefinedType?.value ?? '').toUpperCase()
      if (role !== 'CEILING' && role !== 'FLOORING') continue
      const levelElevation = elementLevelElevation(coveringExpressID)
      const range = meshHeightRange(coveringExpressID)
      if (!range) continue
      let plan: ExtrudedPlan | null = null
      try {
        plan = extrudedPlan(covering, levelElevation)
      } catch {
        // hull fallback below
      }
      // A sloped covering is no Pascal ceiling or floor: it keeps its exact mesh.
      if (plan?.flat === false) continue
      let polygon = plan?.polygon ?? null
      if (!polygon) {
        // Without an extrusion to read, only a thin mesh is known to be flat.
        if (range.max - range.min > MAX_FLAT_COVERING_DEPTH) continue
        polygon = meshFootprint(importedMeshPrimitivesFor(coveringExpressID), opts.swapYZ)
      }
      if (!polygon || polygon.length < 3) continue
      const holes = [
        ...(plan?.polygon ? plan.holes : []),
        ...(hostToOpenings.get(coveringExpressID) ?? []).flatMap((openingId) => {
          try {
            const opening = extrudedPlan(ifcApi.GetLine(modelID, openingId), levelElevation)
            return opening?.polygon ? [opening.polygon] : []
          } catch {
            return []
          }
        }),
      ]
      const holeMetadata = holes.map(() => ({ source: 'manual' as const }))
      const parentNodeId = resolveElementParent(coveringExpressID)
      if (!parentNodeId) continue
      const color = importedMeshPrimitivesFor(coveringExpressID)[0]?.color
      const metadata = buildMetadata({
        ifcType: 'IFCCOVERING',
        expressID: coveringExpressID,
        globalId: covering.GlobalId?.value,
        predefinedType: role,
        objectType: covering.ObjectType?.value,
        sourceColor: color,
      })
      const name = covering.Name?.value || (role === 'CEILING' ? 'Ceiling' : 'Flooring')
      const node =
        role === 'CEILING'
          ? tryParse(CeilingNode, 'ceiling', {
              object: 'node',
              id: nodeIdFor(coveringExpressID, 'ceiling'),
              type: 'ceiling',
              name,
              parentId: parentNodeId,
              visible: true,
              polygon,
              holes,
              holeMetadata,
              height: range.min,
              metadata,
            })
          : tryParse(SlabNode, 'slab', {
              object: 'node',
              id: nodeIdFor(coveringExpressID, 'slab'),
              type: 'slab',
              name,
              parentId: parentNodeId,
              visible: true,
              polygon,
              holes,
              holeMetadata,
              elevation: range.max,
              thickness: Math.max(0.005, range.max - range.min),
              metadata,
            })
      expressIdToNodeId.set(coveringExpressID, node.id)
      nodes[node.id] = node
      attachNodeToGraph(node.id, parentNodeId)
    } catch {
      // keep it for the imported-mesh fallback
    }
  }

  // An independently authored aggregate has no native form recipe. Keep
  // the exact slab bodies in their storey frame under an identity assembly.
  const roofAssemblies = new Map<number, string>()
  // Process roofs
  const roofs = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCROOF)
  for (let i = 0; i < roofs.size(); i++) {
    const roofExpressID = roofs.get(i)
    if (expressIdToNodeId.has(roofExpressID)) continue

    if (kinds.roof && importedMeshPrimitivesFor(roofExpressID).length) continue
    const roof = ifcApi.GetLine(modelID, roofExpressID)
    const parentNodeId = resolveElementParent(roofExpressID)
    const members =
      index && kinds.roof && kinds.slab
        ? [...(childrenMap.get(roofExpressID) ?? [])].filter((id) => {
            const child = index.read(id)
            return (
              child?.type === WebIFC.IFCSLAB &&
              child.PredefinedType?.value === 'ROOF' &&
              !expressIdToNodeId.has(id) &&
              resolveElementParent(id) === parentNodeId &&
              importedMeshPrimitivesFor(id).length > 0
            )
          })
        : []
    if (members.length) {
      const id = nodeIdFor(roofExpressID, 'element', 'roof')
      nodes[id] = ElementNode.parse({
        id,
        type: 'element',
        bimClass: 'roof',
        name: roof.Name?.value,
        parentId: parentNodeId,
        containedIn: parentNodeId,
        shapeSource: { kind: 'none' },
        predefinedType: roof.PredefinedType?.value,
        metadata: buildMetadata({
          ifcType: 'IFCROOF',
          expressID: roofExpressID,
          globalId: roof.GlobalId?.value,
          predefinedType: roof.PredefinedType?.value,
        }),
      })
      expressIdToNodeId.set(roofExpressID, id)
      attachNodeToGraph(id, parentNodeId)
      for (const member of members) roofAssemblies.set(member, id)
      continue
    }
    const nodeId = nodeIdFor(roofExpressID, 'roof')
    expressIdToNodeId.set(roofExpressID, nodeId)

    let polygon: [number, number][] | undefined
    let elevation: number | undefined
    let height: number | undefined

    try {
      const worldMat = roof.ObjectPlacement?.value
        ? resolveWorldTransform(ifcApi, modelID, roof.ObjectPlacement.value)
        : identity()
      const s = worldToScene(transformPoint3(worldMat, [0, 0, 0]))
      elevation = s[2] - elementLevelElevation(roofExpressID)

      const body = getBodyExtrusionData(ifcApi, modelID, roof)
      if (body.depth) height = body.depth * unitFactor

      const extrusionMat = getExtrusionPosition(ifcApi, modelID, roof)

      if (body.profilePoints && body.profilePoints.length >= 3) {
        const combinedMat = extrusionMat ? multiply(worldMat, extrusionMat) : worldMat
        polygon = body.profilePoints.map((pt) => {
          const sc = worldToScene(transformPoint3(combinedMat, [pt[0], pt[1], 0]))
          return [sc[0], sc[1]] as [number, number]
        })
        const first = polygon[0]
        const last = polygon[polygon.length - 1]
        if (
          polygon.length > 3 &&
          Math.abs(first[0] - last[0]) < 1e-6 &&
          Math.abs(first[1] - last[1]) < 1e-6
        ) {
          polygon.pop()
        }
      } else if (body.xDim && body.yDim) {
        const hw = body.xDim / 2
        const hh = body.yDim / 2
        const corners: number[][] = [
          [-hw, -hh, 0],
          [hw, -hh, 0],
          [hw, hh, 0],
          [-hw, hh, 0],
        ]
        const combinedMat = extrusionMat ? multiply(worldMat, extrusionMat) : worldMat
        polygon = corners.map((c) => {
          const sc = worldToScene(transformPoint3(combinedMat, c))
          return [sc[0], sc[1]] as [number, number]
        })
      }
    } catch {
      /* keep defaults */
    }

    const roofNode = tryParse(RoofNode, 'roof', {
      object: 'node',
      id: nodeId,
      type: 'roof',
      name: roof.Name?.value || `Roof ${i + 1}`,
      parentId: parentNodeId || null,
      visible: true,
      elevation,
      // TODO(ifc-fix): Pascal RoofNode is composed of roof-segments. The
      // converter only has the flat polygon + height; pass them through
      // metadata until we map the IFC roof onto the segment-based shape.
      metadata: buildMetadata({
        ifcType: 'IFCROOF',
        expressID: roofExpressID,
        globalId: roof.GlobalId?.value,
        predefinedType: roof.PredefinedType?.value,
        polygon,
        height,
      }),
    })

    nodes[nodeId] = roofNode
    attachNodeToGraph(nodeId, parentNodeId)
  }

  // Process columns
  const columnTypes = [WebIFC.IFCCOLUMN]
  try {
    columnTypes.push(WebIFC.IFCCOLUMNSTANDARDCASE)
  } catch {
    /* not in all versions */
  }
  for (const colType of columnTypes) {
    let cols
    try {
      cols = ifcApi.GetLineIDsWithType(modelID, colType)
    } catch {
      continue
    }
    for (let i = 0; i < cols.size(); i++) {
      const colExpressID = cols.get(i)
      if (expressIdToNodeId.has(colExpressID)) continue

      const col = ifcApi.GetLine(modelID, colExpressID)
      const nodeId = nodeIdFor(colExpressID, 'column')
      expressIdToNodeId.set(colExpressID, nodeId)

      const parentNodeId = resolveElementParent(colExpressID)

      let position: [number, number, number] = [0, 0, 0]
      let width: number | undefined
      let depth: number | undefined
      let height: number | undefined
      let profileShape: 'round' | 'rectangular' | null = null
      let profileRadius: number | undefined

      try {
        const worldMat = col.ObjectPlacement?.value
          ? resolveWorldTransform(ifcApi, modelID, col.ObjectPlacement.value)
          : identity()
        const s = worldToScene(transformPoint3(worldMat, [0, 0, 0]))
        position = toPascalPoint(s, elementLevelElevation(colExpressID))

        const body = getBodyExtrusionData(ifcApi, modelID, col)
        if (body.depth) height = body.depth * unitFactor
        if (opts.swapProfileDimensions) {
          if (body.yDim) width = body.yDim * unitFactor
          if (body.xDim) depth = body.xDim * unitFactor
        } else {
          if (body.xDim) width = body.xDim * unitFactor
          if (body.yDim) depth = body.yDim * unitFactor
        }
        profileShape = body.profileShape
        if (body.radius != null) profileRadius = body.radius * unitFactor
      } catch {
        /* keep defaults */
      }

      // Structural IFC columns are plain shafts. The ColumnNode defaults
      // are decorative (round-rings base + simple capital + a necked
      // shaft → a classical/Greek look), and the default round
      // cross-section ignores width/depth in favour of `radius`. Strip
      // the ornament, keep the shaft full-width, and size from the IFC
      // profile: use the real swept-area profile type when known
      // (IfcCircleProfileDef → round + radius, IfcRectangleProfileDef →
      // rectangular + width/depth), falling back to the width/depth
      // ratio when the profile type isn't recognised.
      const isRect =
        profileShape === 'rectangular' ||
        (profileShape === null &&
          width !== undefined &&
          depth !== undefined &&
          Math.abs(width - depth) > 0.15 * Math.max(width, depth))
      const columnNode = tryParse(ColumnNode, 'column', {
        object: 'node',
        id: nodeId,
        type: 'column',
        name: col.Name?.value || `Column ${i + 1}`,
        parentId: parentNodeId || null,
        visible: true,
        position,
        width,
        depth,
        height,
        crossSection: isRect ? 'rectangular' : 'round',
        radius: profileRadius ?? Math.max(width ?? 0.44, depth ?? 0.44) / 2,
        style: 'plain',
        shaftProfile: 'straight',
        shaftStartScale: 1,
        shaftEndScale: 1,
        shaftSegmentCount: 1,
        baseStyle: 'none',
        capitalStyle: 'none',
        baseHeight: 0,
        capitalHeight: 0,
        metadata: buildMetadata({
          ifcType: 'IFCCOLUMN',
          expressID: colExpressID,
          globalId: col.GlobalId?.value,
        }),
      })

      nodes[nodeId] = columnNode
      attachNodeToGraph(nodeId, parentNodeId)
    }
  }

  // Spaces become editable Pascal room zones. Prefer their swept-area
  // profile (preserves concavity); fall back to the mesh's plan hull.
  let importedSpaceCount = 0
  try {
    const spaces = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCSPACE)
    for (let i = 0; i < spaces.size(); i++) {
      try {
        const spaceExpressId = spaces.get(i)
        if (expressIdToNodeId.has(spaceExpressId)) continue
        const space = ifcApi.GetLine(modelID, spaceExpressId)
        const parentNodeId = resolveElementParent(spaceExpressId)
        const primitives = importedMeshPrimitivesFor(spaceExpressId)
        let polygon: [number, number][] | null = null
        let footprintApproximated = false
        let ceilingHeight = DEFAULT_LEVEL_HEIGHT
        try {
          const worldMat = space.ObjectPlacement?.value
            ? resolveWorldTransform(ifcApi, modelID, space.ObjectPlacement.value)
            : identity()
          const body = getBodyExtrusionData(ifcApi, modelID, space)
          const extrusionMat = getExtrusionPosition(ifcApi, modelID, space)
          if (body.profilePoints && body.profilePoints.length >= 3) {
            const combinedMat = extrusionMat ? multiply(worldMat, extrusionMat) : worldMat
            polygon = body.profilePoints.map((point) => {
              const scene = worldToScene(transformPoint3(combinedMat, [point[0], point[1], 0]))
              return [scene[0], scene[1]] as [number, number]
            })
            const first = polygon[0]
            const last = polygon.at(-1)
            if (
              polygon.length > 3 &&
              last &&
              Math.abs(first[0] - last[0]) < 1e-6 &&
              Math.abs(first[1] - last[1]) < 1e-6
            ) {
              polygon.pop()
            }
          }
          if (body.depth) ceilingHeight = body.depth * unitFactor
        } catch {
          /* mesh fallback below */
        }
        if (!polygon) {
          polygon = meshFootprint(primitives, opts.swapYZ)
          footprintApproximated = polygon !== null
        }
        if (!polygon || polygon.length < 3) continue
        if (primitives.length > 0) {
          const heightAxis = opts.swapYZ ? 1 : 2
          const heights = primitives.flatMap((primitive) =>
            primitive.positions.filter((_, index) => index % 3 === heightAxis),
          )
          if (heights.length > 0) ceilingHeight = Math.max(...heights) - Math.min(...heights)
        }

        const spaceName = space.Name?.value
        const longName = space.LongName?.value
        const roomNumberCandidate =
          longName && spaceName !== longName ? (spaceName ?? '').trim() : ''
        const roomNumber = roomNumberCandidate.length <= 32 ? roomNumberCandidate : ''
        const nodeId = nodeIdFor(spaceExpressId, 'zone')
        const zone = tryParse(ZoneNode, 'zone', {
          object: 'node',
          id: nodeId,
          type: 'zone',
          color: zoneColorForSeed(nodeId),
          name: longName || spaceName || `Space ${i + 1}`,
          parentId: parentNodeId,
          visible: true,
          polygon,
          // The room keeps this identity point through adoption and edits.
          seed: polygonInteriorPoint({ polygon }),
          spaceRole: 'room',
          roomNumber,
          ceilingHeight: Math.max(0.1, ceilingHeight),
          metadata: buildMetadata({
            ifcType: 'IFCSPACE',
            expressID: spaceExpressId,
            globalId: space.GlobalId?.value,
            predefinedType: space.PredefinedType?.value,
            ifcName: spaceName,
            footprintApproximated: footprintApproximated || undefined,
          }),
        })
        expressIdToNodeId.set(spaceExpressId, nodeId)
        nodes[nodeId] = zone
        attachNodeToGraph(nodeId, parentNodeId)
        importedSpaceCount++
      } catch {
        /* skip malformed space */
      }
    }
  } catch {
    /* IFC schema may not expose spaces */
  }

  progress('Processing beams...', 85)
  let convertedBeamCount = 0
  let skippedBeamCount = 0
  for (const beamType of [WebIFC.IFCBEAM, WebIFC.IFCBEAMSTANDARDCASE]) {
    const beams = ifcApi.GetLineIDsWithType(modelID, beamType)
    for (let i = 0; i < beams.size(); i++) {
      const beamExpressID = beams.get(i)
      if (expressIdToNodeId.has(beamExpressID)) continue
      try {
        const beam = ifcApi.GetLine(modelID, beamExpressID)
        const storeyExpressID = findStoreyForElement(beamExpressID)
        const parentExpressID = storeyExpressID ?? parentMap.get(beamExpressID)
        const parentNodeId = parentExpressID ? expressIdToNodeId.get(parentExpressID) : undefined
        const parent = parentNodeId ? nodes[parentNodeId] : undefined
        const levelElevation = parent?.type === 'level' ? Number(meta(parent).elevation ?? 0) : 0
        const geometry = extractBeamGeometry(ifcApi, modelID, beamExpressID, {
          origin: originOffset,
          unitFactor,
          swapYZ: opts.swapYZ,
          levelElevation,
        })
        if (!geometry) throw new Error('No renderable beam geometry')

        const section = opts.swapYZ ? rectangularBeam(geometry) : undefined
        const base = {
          name: beam.Name?.value || `Beam ${i + 1}`,
          parentId: parentNodeId ?? null,
          metadata: buildMetadata({
            ifcType: beamType === WebIFC.IFCBEAM ? 'IFCBEAM' : 'IFCBEAMSTANDARDCASE',
            expressID: beamExpressID,
            globalId: beam.GlobalId?.value,
            predefinedType: beam.PredefinedType?.value,
          }),
        }
        let beamNode: AnyNode
        if (section) {
          beamNode = tryParse(BeamNode, 'beam', {
            ...base,
            id: nodeIdFor(beamExpressID, 'beam'),
            ...section,
            supportSlabId: GROUND_SUPPORT_ID,
          })
        } else {
          // Preserve the full-precision indexed triangles and their winding.
          // A sloping member cannot be expressed by horizontal endpoints.
          const { topology, position } = geometry
          const vertices = new Map(topology.vertices.map((v, i) => [v.id, i]))
          const primitive = {
            positions: topology.vertices.flatMap((v) => v.position),
            indices: topology.faces.flatMap((face) =>
              face.vertexIds.map((id) => vertices.get(id)!),
            ),
          }
          const mesh = ImportedMeshNode.parse({
            ...base,
            id: nextId('imesh'),
            position,
            primitives: [primitive],
          })
          beamNode = kinds.beam
            ? meshOccurrence(mesh, nodeIdFor(beamExpressID, 'element', 'beam'), 'beam')
            : mesh
          if (kinds.beam) {
            report.meshFallbacks ??= []
            report.meshFallbacks.push({ expressId: beamExpressID, bimClass: 'beam' })
          }
        }
        nodes[beamNode.id] = beamNode
        expressIdToNodeId.set(beamExpressID, beamNode.id)
        if (parent && 'children' in parent) {
          ;(parent.children as string[]).push(beamNode.id)
        } else {
          rootNodeIds.push(beamNode.id)
        }
        convertedBeamCount++
      } catch (error) {
        skippedBeamCount++
        console.warn(`[IFC→Pascal] Could not convert beam #${beamExpressID}:`, error)
      }
    }
  }

  // Stairs are their own parametric element: a StairNode plus one flight
  // segment, sized from the decomposed IfcStairFlights (or the stair's own
  // step attributes). The treads' own triangles say where the stair stands
  // and which way it runs, because a stair is often authored under an
  // identity placement with its geometry in storey coordinates.
  progress('Processing stairs...', 87)
  let convertedStairCount = 0
  let skippedStairCount = 0
  // web-ifc does not expose inverse attributes, so the flights a stair owns
  // come from one sweep of IFCRELAGGREGATES.
  const aggregatedChildren = new Map<number, number[]>()
  try {
    const aggregates = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCRELAGGREGATES)
    for (let i = 0; i < aggregates.size(); i++) {
      const relation = ifcApi.GetLine(modelID, aggregates.get(i))
      const relatingId = relation.RelatingObject?.value
      if (typeof relatingId !== 'number') continue
      const children = aggregatedChildren.get(relatingId) ?? []
      for (const objectRef of Array.isArray(relation.RelatedObjects)
        ? relation.RelatedObjects
        : []) {
        if (typeof objectRef?.value === 'number') children.push(objectRef.value)
      }
      if (children.length > 0) aggregatedChildren.set(relatingId, children)
    }
  } catch {
    /* no aggregates */
  }
  try {
    const stairs = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCSTAIR)
    for (let i = 0; i < stairs.size(); i++) {
      const stairExpressID = stairs.get(i)
      if (expressIdToNodeId.has(stairExpressID)) continue
      try {
        const stair = ifcApi.GetLine(modelID, stairExpressID)
        const storeyExpressID = findStoreyForElement(stairExpressID)
        const parentExpressID = storeyExpressID ?? parentMap.get(stairExpressID)
        const parentNodeId = parentExpressID ? expressIdToNodeId.get(parentExpressID) : undefined
        const parent = parentNodeId ? nodes[parentNodeId] : undefined
        const levelElevation = parent?.type === 'level' ? Number(meta(parent).elevation ?? 0) : 0

        const specs = stairFlightSpecs(
          ifcApi,
          modelID,
          stair,
          aggregatedChildren.get(stairExpressID) ?? [],
        )
        const risers = specs.reduce((sum, spec) => sum + Math.max(0, Math.round(spec.risers)), 0)
        const treads = specs.reduce((sum, spec) => sum + Math.max(0, Math.round(spec.treads)), 0)
        const rise =
          specs.reduce((sum, spec) => sum + spec.risers * spec.riserHeight, 0) * unitFactor
        const going =
          specs.reduce((sum, spec) => sum + spec.treads * spec.treadLength, 0) * unitFactor
        if (!(rise > 0)) throw new Error('No risers or riser height')

        // The placement's X axis is the usual run direction; the body then
        // decides, since a stair wider than it is long is not a stair.
        const worldMat = stair.ObjectPlacement?.value
          ? resolveWorldTransform(ifcApi, modelID, stair.ObjectPlacement.value)
          : identity()
        let angle = Math.atan2(worldMat[0]!, -worldMat[4]!)
        const primitives = importedMeshPrimitivesFor(stairExpressID)
        let footprint = stairBodyFootprint(primitives, angle)
        if (footprint && footprint.run < footprint.width) {
          angle += Math.PI / 2
          footprint = stairBodyFootprint(primitives, angle)
        }
        const origin = toPascalPoint(
          worldToScene(transformPoint3(worldMat, [0, 0, 0])),
          levelElevation,
        )
        const start = footprint?.start
        const position: [number, number, number] = [
          start ? start[0] : origin[0]!,
          footprint ? footprint.bottom : origin[1]!,
          start ? start[1] : origin[2]!,
        ]
        const width = footprint && footprint.width > 0.05 ? footprint.width : undefined
        const run = footprint && footprint.run > 0.05 ? footprint.run : going
        const stepCount = Math.max(2, treads || risers - 1)
        const predefinedType = String(stair.PredefinedType?.value ?? '')

        const stairNode = tryParse(StairNode, 'stair', {
          object: 'node',
          id: nodeIdFor(stairExpressID, 'stair'),
          type: 'stair',
          name: stair.Name?.value || `Stair ${i + 1}`,
          parentId: parentNodeId ?? null,
          visible: true,
          position,
          rotation: angle,
          stairType:
            predefinedType === 'SPIRAL_STAIR'
              ? 'spiral'
              : predefinedType === 'CURVED_RUN_STAIR'
                ? 'curved'
                : 'straight',
          fromLevelId: parentNodeId ?? null,
          width,
          stepCount,
          totalRise: rise,
          uniformRisers: true,
          fillToFloor: true,
          metadata: buildMetadata({
            ifcType: 'IFCSTAIR',
            expressID: stairExpressID,
            globalId: stair.GlobalId?.value,
            predefinedType: stair.PredefinedType?.value,
            numberOfRisers: risers || undefined,
            riserHeight: specs[0] ? specs[0].riserHeight * unitFactor : undefined,
            treadLength: specs[0] ? specs[0].treadLength * unitFactor : undefined,
          }),
        })

        const segment = tryParse(StairSegmentNode, 'stair segment', {
          object: 'node',
          id: nodeIdFor(stairExpressID, 'sseg', 'stair-segment'),
          type: 'stair-segment',
          name: `${stairNode.name} flight 1`,
          parentId: stairNode.id,
          visible: true,
          position: [0, 0, 0],
          rotation: 0,
          segmentType: 'stair',
          width: width ?? stairNode.width,
          length: run,
          height: rise,
          stepCount,
          fillToFloor: true,
        })
        stairNode.children = [segment.id]

        nodes[stairNode.id] = stairNode
        nodes[segment.id] = segment
        expressIdToNodeId.set(stairExpressID, stairNode.id)
        // The flights are this node's steps now; without this the fallback
        // table would look for their triangles and report them as lost.
        for (const spec of specs) {
          if (spec.expressId !== null) expressIdToNodeId.set(spec.expressId, stairNode.id)
        }
        attachNodeToGraph(stairNode.id, parentNodeId)
        convertedStairCount++
      } catch (error) {
        skippedStairCount++
        console.warn(`[IFC→Pascal] Could not convert stair #${stairExpressID}:`, error)
      }
    }
  } catch {
    /* IFC schema may not expose stairs */
  }

  // Preserve every unsupported building element as serialized triangle
  // geometry. Failed native walls/slabs are included so unusual BRep or
  // mapped geometry remains visible instead of silently disappearing.
  const fallbackTypes = new Map<number, string>()
  const addFallbackType = (value: unknown, label: string) => {
    if (typeof value === 'number' && value > 0) fallbackTypes.set(value, label)
  }
  addFallbackType(WebIFC.IFCROOF, 'IFCROOF')
  addFallbackType(WebIFC.IFCCHIMNEY, 'IFCCHIMNEY')
  addFallbackType(WebIFC.IFCDISCRETEACCESSORY, 'IFCDISCRETEACCESSORY')
  addFallbackType(WebIFC.IFCSOLARDEVICE, 'IFCSOLARDEVICE')
  addFallbackType(WebIFC.IFCTRANSPORTELEMENT, 'IFCTRANSPORTELEMENT')
  addFallbackType(WebIFC.IFCPIPESEGMENT, 'IFCPIPESEGMENT')
  addFallbackType(WebIFC.IFCDUCTSEGMENT, 'IFCDUCTSEGMENT')
  addFallbackType(WebIFC.IFCPIPEFITTING, 'IFCPIPEFITTING')
  addFallbackType(WebIFC.IFCDUCTFITTING, 'IFCDUCTFITTING')
  addFallbackType(WebIFC.IFCAIRTERMINAL, 'IFCAIRTERMINAL')
  addFallbackType(WebIFC.IFCUNITARYEQUIPMENT, 'IFCUNITARYEQUIPMENT')
  addFallbackType(WebIFC.IFCBEAM, 'IFCBEAM')
  addFallbackType(WebIFC.IFCBEAMSTANDARDCASE, 'IFCBEAMSTANDARDCASE')
  addFallbackType(WebIFC.IFCFURNISHINGELEMENT, 'IFCFURNISHINGELEMENT')
  addFallbackType(WebIFC.IFCBUILDINGELEMENTPROXY, 'IFCBUILDINGELEMENTPROXY')
  addFallbackType(WebIFC.IFCRAILING, 'IFCRAILING')
  addFallbackType(WebIFC.IFCCOVERING, 'IFCCOVERING')
  addFallbackType(WebIFC.IFCCURTAINWALL, 'IFCCURTAINWALL')
  addFallbackType(WebIFC.IFCPLATE, 'IFCPLATE')
  addFallbackType(WebIFC.IFCMEMBER, 'IFCMEMBER')
  addFallbackType(WebIFC.IFCFOOTING, 'IFCFOOTING')
  addFallbackType(WebIFC.IFCGEOGRAPHICELEMENT, 'IFCGEOGRAPHICELEMENT')
  addFallbackType(WebIFC.IFCSTAIR, 'IFCSTAIR')
  addFallbackType(WebIFC.IFCSTAIRFLIGHT, 'IFCSTAIRFLIGHT')
  addFallbackType(WebIFC.IFCSPACE, 'IFCSPACE')
  addFallbackType(WebIFC.IFCWALL, 'IFCWALL')
  addFallbackType(WebIFC.IFCWALLSTANDARDCASE, 'IFCWALLSTANDARDCASE')
  addFallbackType(WebIFC.IFCSLAB, 'IFCSLAB')
  addFallbackType(WebIFC.IFCWINDOW, 'IFCWINDOW')
  addFallbackType(WebIFC.IFCWINDOWSTANDARDCASE, 'IFCWINDOWSTANDARDCASE')
  addFallbackType(WebIFC.IFCDOOR, 'IFCDOOR')
  addFallbackType(WebIFC.IFCDOORSTANDARDCASE, 'IFCDOORSTANDARDCASE')

  let importedMeshCount = 0
  for (const [ifcType, ifcTypeName] of fallbackTypes) {
    let elements
    try {
      elements = ifcApi.GetLineIDsWithType(modelID, ifcType)
    } catch {
      continue
    }
    for (let i = 0; i < elements.size(); i++) {
      const expressId = elements.get(i)
      if (expressIdToNodeId.has(expressId)) continue
      const element = ifcApi.GetLine(modelID, expressId)
      const parentNodeId = resolveElementParent(expressId)
      const identity = pascalIdentity.get(expressId)
      if (identity && index && !usedPascalIds.has(identity.id)) {
        const product = readDistributionProduct(identity.type, ifcTypeName, identity.values, {
          id: identity.id,
          name: element.Name?.value,
          parentId: parentNodeId,
          metadata: buildMetadata({
            ifcType: ifcTypeName,
            expressID: expressId,
            globalId: element.GlobalId?.value,
            predefinedType: element.PredefinedType?.value,
          }),
        })
        if (product && kinds[product.type]) {
          usedPascalIds.add(product.id)
          expressIdToNodeId.set(expressId, product.id)
          nodes[product.id] = product
          attachNodeToGraph(product.id, parentNodeId)
          continue
        }
      }
      const primitives = importedMeshPrimitivesFor(expressId)
      if (primitives.length === 0) {
        // Nothing else claims this element and it has no triangles: it is
        // about to disappear from the scene. Put it in the report instead of
        // dropping it silently.
        report.unconverted.push({ ifcType: ifcTypeName, expressID: expressId })
        continue
      }

      const nodeId = nodeIdFor(expressId, 'imesh', 'imported-mesh')
      const importedMesh = tryParse(ImportedMeshNode, 'imported mesh', {
        object: 'node',
        id: nodeId,
        type: 'imported-mesh',
        name: element.Name?.value || `${ifcTypeName} ${i + 1}`,
        parentId: parentNodeId,
        visible: true,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        primitives,
        metadata: buildMetadata({
          ifcType: ifcTypeName,
          expressID: expressId,
          globalId: element.GlobalId?.value,
          predefinedType: element.PredefinedType?.value,
          objectType: element.ObjectType?.value,
        }),
      })
      const fallback = index && meshClassFor(ifcTypeName, kinds)
      const occurrence = fallback
        ? meshOccurrence(importedMesh, nodeIdFor(expressId, 'element', fallback), fallback)
        : importedMesh
      if (fallback) {
        report.meshFallbacks ??= []
        report.meshFallbacks.push({ expressId, bimClass: fallback })
      }
      expressIdToNodeId.set(expressId, occurrence.id)
      const assemblyId = roofAssemblies.get(expressId)
      if (assemblyId && fallback === 'slab') {
        nodes[occurrence.id] = ElementNode.parse({
          ...occurrence,
          parentId: assemblyId,
          partOf: { assemblyId, partId: occurrence.id },
          predefinedType: 'ROOF',
        })
        attachNodeToGraph(occurrence.id, assemblyId)
      } else {
        nodes[occurrence.id] = occurrence
        attachNodeToGraph(occurrence.id, parentNodeId)
      }
      importedMeshCount++
    }
  }

  // Post-process: resolve levelId for all element nodes
  for (const node of Object.values(nodes)) {
    const m = meta(node)
    if (!m.expressID) continue
    const storeyExpId = resolveStoreyForElement(m.expressID)
    if (storeyExpId != null) {
      m.levelId = expressIdToNodeId.get(storeyExpId) ?? undefined
    }
  }

  // Pascal-authored nodes are already Pascal geometry: cleanup leaves them be.
  for (const node of Object.values(nodes)) {
    const m = meta(node)
    const identity = m.expressID === undefined ? undefined : pascalIdentity.get(m.expressID)
    if (identity) m.pascalNodeId = identity.id
  }

  // Post-process: extract property sets and materials
  const expressIdToNode = new Map<number, PascalNode>()
  for (const node of Object.values(nodes)) {
    const m = meta(node)
    if (m.expressID != null) {
      expressIdToNode.set(m.expressID, node)
    }
  }

  // Materials via IFCRELASSOCIATESMATERIAL
  try {
    const relMat = relationIds(WebIFC.IFCRELASSOCIATESMATERIAL)
    for (let i = 0; i < relMat.size(); i++) {
      try {
        const rel = readRelation(relMat.get(i))
        if (!rel.RelatedObjects || !rel.RelatingMaterial?.value) continue
        const mat = ifcApi.GetLine(modelID, rel.RelatingMaterial.value)

        let materialName: string | null = null
        const layers: { name: string; thickness?: number }[] = []

        const extractLayers = (layersArr: any[]) => {
          for (const lRef of layersArr) {
            try {
              const layer = ifcApi.GetLine(modelID, lRef.value)
              const layerMat = layer.Material?.value
                ? ifcApi.GetLine(modelID, layer.Material.value)
                : null
              layers.push({
                name: layerMat?.Name?.value ?? 'Unknown',
                thickness:
                  layer.LayerThickness?.value != null
                    ? layer.LayerThickness.value * unitFactor
                    : undefined,
              })
            } catch {
              /* skip */
            }
          }
        }

        if (mat.ForLayerSet?.value) {
          const layerSet = ifcApi.GetLine(modelID, mat.ForLayerSet.value)
          materialName = layerSet.LayerSetName?.value ?? null
          if (layerSet.MaterialLayers) extractLayers(layerSet.MaterialLayers)
        } else if (mat.MaterialLayers) {
          materialName = mat.LayerSetName?.value ?? null
          extractLayers(mat.MaterialLayers)
        } else if (mat.Name?.value) {
          materialName = mat.Name.value
        }

        if (!materialName && layers.length === 0) continue

        for (const objRef of rel.RelatedObjects) {
          const node = expressIdToNode.get(objRef.value)
          if (!node) continue
          const m = meta(node)
          if (materialName) m.material = materialName
          if (layers.length > 0) m.materialLayers = layers
        }
      } catch {
        /* skip rel */
      }
    }
  } catch {
    /* no material rels */
  }

  // Type names via IFCRELDEFINESBYTYPE
  try {
    const relDefType = relationIds(WebIFC.IFCRELDEFINESBYTYPE)
    for (let i = 0; i < relDefType.size(); i++) {
      try {
        const rel = readRelation(relDefType.get(i))
        if (!rel.RelatedObjects || !rel.RelatingType?.value) continue
        const type = ifcApi.GetLine(modelID, rel.RelatingType.value)
        const typeName = type.Name?.value
        if (!typeName) continue

        for (const objRef of rel.RelatedObjects) {
          const node = expressIdToNode.get(objRef.value)
          if (node) meta(node).typeName = typeName
        }
      } catch {
        /* skip */
      }
    }
  } catch {
    /* no type rels */
  }

  // The site's property line: the IfcSite footprint when it holds the whole
  // model, else the imported extent plus a margin.
  function fitSitePolygons() {
    let minX = Number.POSITIVE_INFINITY
    let minZ = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxZ = Number.NEGATIVE_INFINITY
    const include = (x: number, z: number, pad = 0) => {
      minX = Math.min(minX, x - pad)
      minZ = Math.min(minZ, z - pad)
      maxX = Math.max(maxX, x + pad)
      maxZ = Math.max(maxZ, z + pad)
    }
    const secondPlanAxis = opts.swapYZ ? 2 : 1
    for (const node of Object.values(nodes)) {
      if (isNativeWall(node)) {
        for (const point of [node.start, node.end]) include(point[0], point[1], node.thickness ?? 0)
      } else if (isNativeSlab(node) || node.type === 'zone' || node.type === 'ceiling') {
        for (const point of node.polygon) include(point[0], point[1])
      } else if (isNativeColumn(node)) {
        include(node.position[0], node.position[2], Math.max(node.width ?? 0, node.depth ?? 0))
      } else if (node.type === 'imported-mesh') {
        for (const primitive of node.primitives)
          for (let index = 0; index + 2 < primitive.positions.length; index += 3)
            include(primitive.positions[index]!, primitive.positions[index + secondPlanAxis]!)
      }
    }
    if (!(minX <= maxX)) return
    const SITE_MARGIN = 5
    const extent: [number, number][] = [
      [minX - SITE_MARGIN, minZ - SITE_MARGIN],
      [maxX + SITE_MARGIN, minZ - SITE_MARGIN],
      [maxX + SITE_MARGIN, maxZ + SITE_MARGIN],
      [minX - SITE_MARGIN, maxZ + SITE_MARGIN],
    ]
    for (const node of Object.values(nodes)) {
      if (node.type !== 'site') continue
      let footprint: [number, number][] | null = null
      try {
        const site = ifcApi.GetLine(modelID, Number(meta(node).expressID))
        footprint = extrudedPlan(site, 0)?.polygon ?? null
      } catch {
        footprint = null
      }
      const holds =
        footprint !== null &&
        [
          [minX, minZ],
          [maxX, minZ],
          [maxX, maxZ],
          [minX, maxZ],
        ].every((point) =>
          containsPoint([{ outer: footprint!, holes: [] }], point as [number, number]),
        )
      node.polygon = { type: 'polygon', points: holds ? footprint! : extent }
    }
  }

  progress('Simplifying converted scene...', 94)
  const simplificationStats = simplifyConvertedSceneGraph(nodes, simplificationOptions, {
    wallConnections,
    wallLinings,
  })
  if (
    simplificationStats.removedTinyWalls > 0 ||
    simplificationStats.removedMergedWalls > 0 ||
    simplificationStats.removedDuplicateOpenings > 0 ||
    simplificationStats.joinedWallEnds > 0
  ) {
    console.log('[IFC→Pascal] Simplification:', simplificationStats)
  }

  const roomFirstStats = applyRoomFirstStructure(nodes, wallBodySides)
  console.log('[IFC→Pascal] Room-first structure:', roomFirstStats)

  fitSitePolygons()
  for (const node of Object.values(nodes)) {
    if (node.type !== 'site') continue
    const id = meta(node).expressID
    const identity = id === undefined ? undefined : pascalIdentity.get(id)
    if (identity?.type === 'site') nodes[node.id] = readSiteProperties(node, identity.values)
  }
  if (index) readDistributionLinks(index, nodes, expressIdToNodeId)

  const collections = importCollections(ifcApi, modelID, nodes, expressIdToNodeId)
  const propertyStats = importElementProperties(
    ifcApi,
    modelID,
    expressIdToNodeId,
    nodes,
    projectUnits,
  )
  // A space a Pascal export marked as derived is still derived: restore the marker
  // the writer turned into Pset_PascalDerived.
  for (const node of Object.values(nodes)) {
    if (node.type !== 'zone') continue
    const psets = (node.metadata as StoredElementProperties | undefined)?.ifcPsets
    const derivedFrom = psets?.Pset_PascalDerived?.DerivedFrom?.value
    if (typeof derivedFrom !== 'string' || !derivedFrom) continue
    const { Pset_PascalDerived: _marker, ...rest } = psets!
    nodes[node.id] = {
      ...node,
      metadata: { ...(node.metadata ?? {}), ifcPsets: rest, ifcDerived: derivedFrom },
    } as AnyNode
  }
  if (
    propertyStats.psets ||
    propertyStats.quantities ||
    propertyStats.skippedProperties ||
    propertyStats.orphanedSets
  )
    report.properties = propertyStats
  let scene: PascalSceneGraph = { nodes, rootNodeIds: rootNodeIds as AnyNodeId[], collections }
  try {
    for (const node of Object.values(nodes)) {
      if (!isNativeDoor(node)) continue
      // Read Pascal parking dimensions before checking operator clearance. They are read in SI units.
      const expressId = meta(node).expressID
      const authored = expressId === undefined ? undefined : pascalIdentity.get(expressId)
      Object.assign(node, doorParkingStyle(node, authored?.values, 1))
      const psets = (node.metadata as StoredElementProperties).ifcPsets
      const common = psets?.Pset_DoorCommon
      Object.assign(node, doorGlazingStyle(node, common?.GlazingAreaFraction?.value))
      // Held to its wall's top as the door tools hold it.
      const host = node.parentId ? scene.nodes[node.parentId as AnyNodeId] : undefined
      Object.assign(
        node,
        doorDriveStyle(
          node,
          common?.HasDrive?.value,
          (door) => !isNativeWall(host) || doorStandsUnderWallTop(host, door, scene.nodes),
        ),
      )
    }
    // Inactive profiles use the historical object shapes at the same boundary.
    for (const node of Object.values(scene.nodes))
      if (isStructuralKind(node.type) && !kinds[node.type] && 'containedIn' in node) {
        const { shapeSource, containedIn, params, supportedBy, partOf, ...legacy } = node
        scene.nodes[node.id] = legacy as AnyNode
      }
    // Cleanup may have reversed or rehosted a fill. Let the versioned graph
    // reader resolve that final chart before applying explicit path relations.
    for (const node of Object.values(scene.nodes))
      if (isNativeDoor(node) || isNativeWindow(node)) {
        const wall = node.wallId ? scene.nodes[node.wallId] : undefined
        if (!isPascalAuthored(node) && isNativeWall(wall)) {
          // A centreline join or a crossing split can shorten the foreign
          // host. Keep the opening's surveyed centre and the largest aperture
          // that fits there. Keep the original dimensions in the import metadata.
          const length = getWallCurveLength(wall)
          const span = wallAttachmentSpan(node)!
          if (span.min < -1e-8 || span.max > length + 1e-8) {
            const half = Math.min(
              length / 2,
              Math.max(Math.min(span.center, length - span.center), 0.005),
            )
            const center = Math.max(half, Math.min(length - half, span.center))
            node.metadata = {
              ...node.metadata,
              ifcOriginalOpening: { width: node.width, position: node.position },
            }
            node.width = Math.min(node.width, 2 * half)
            node.position = [
              node.position[0] + center - span.center,
              node.position[1],
              node.position[2],
            ]
          }
        }
        delete node.hostedBy
        node.containedIn = null
      }
    if (index) scene = constructIfcElements(scene, index, kinds, structuralTypes)
    if (kinds.wall)
      restorePathConnections(scene.nodes, expressIdToNodeId, authoredPaths, pathConnections)
  } finally {
    ifcApi.CloseModel(modelID)
  }

  progress('Building scene graph...', 95)

  const totalNodes = Object.keys(nodes).length
  console.log(`[IFC→Pascal] Conversion complete! Generated ${totalNodes} nodes`)
  console.log(`[IFC→Pascal] Node breakdown:`, {
    sites: Object.values(nodes).filter((n) => n.type === 'site').length,
    buildings: Object.values(nodes).filter((n) => n.type === 'building').length,
    levels: Object.values(nodes).filter((n) => n.type === 'level').length,
    walls: Object.values(nodes).filter((n) => isNativeWall(n)).length,
    slabs: Object.values(nodes).filter((n) => n.type === 'slab').length,
    doors: Object.values(nodes).filter((n) => isNativeDoor(n)).length,
    windows: Object.values(nodes).filter((n) => isNativeWindow(n)).length,
    stairs: Object.values(nodes).filter((n) => isNativeStair(n)).length,
    roofs: Object.values(nodes).filter((n) => n.type === 'roof').length,
    columns: Object.values(nodes).filter((n) => n.type === 'column').length,
    beams: Object.values(nodes).filter(
      (n) => n.type === 'beam' || (isGeneralElement(n) && n.bimClass === 'beam'),
    ).length,
    skippedBeams: skippedBeamCount,
    spaces: importedSpaceCount,
    importedMeshes: importedMeshCount,
  })

  progress('Complete!', 100)

  return {
    scene,
    report,
  }
}
