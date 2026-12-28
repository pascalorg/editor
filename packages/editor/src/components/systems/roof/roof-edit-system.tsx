import {
  type AnyNodeId,
  getDutchRoofMetrics,
  getEffectiveNode,
  getRoofSegmentVisibleTopBounds,
  getSegmentSlopeFrame,
  isNativeRoof,
  isNativeRoofSegment,
  nodeRegistry,
  normalizeRoofSegmentTrim,
  ROOF_SHAPE_DEFAULTS,
  type RoofNode,
  type RoofSegmentNode,
  type RoofSegmentTrim,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  Brush,
  csgEvaluator,
  generateRoofSegmentGeometry,
  INTERSECTION,
  LIVE_ROOF_REBUILD_MS,
  prepareBrushForCSG,
  useViewer,
} from '@pascal-app/viewer'
import { createPortal, useFrame } from '@react-three/fiber'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { LineBasicNodeMaterial, MeshBasicNodeMaterial } from 'three/webgpu'
import { EDITOR_LAYER } from '../../../lib/constants'
import { hoverOutlineProxies } from '../../../lib/roof-hover-outline-proxy'
import { useHandleGroup } from '../../../store/use-handle-group'
import { useMovingNode } from '../../../store/use-interaction-scope'

// Empty placeholder geometry used when we reveal segments-wrapper for
// accessory editing. The roof's CSG-merged shell is the only thing
// that should render the roof surface in this mode — the per-segment
// CSG geometry (if any was left over from a prior edit) would visually
// double the cut shape, so we strip each segment mesh back to nothing.
// `RoofSystem` rebuilds CSG on demand if the user later selects a
// segment, so destroying the cached geometry here only costs one
// recomputation per segment when the user actually wants it back.
function makeEmptySegmentGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry()
  // Three zero-vertices (one degenerate, invisible triangle), not an empty
  // attribute: in accessory-reveal mode the segments-wrapper is shown, so these
  // meshes are drawn. An empty position (count 0) leaves WebGPU vertex buffer
  // slot 0 unbound and the draw is rejected, poisoning the command encoder.
  g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(9), 3))
  g.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(9), 3))
  g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(6), 2))
  g.setAttribute('uv2', new THREE.Float32BufferAttribute(new Float32Array(6), 2))
  // Match the four material slots the roof-segment renderer's material
  // array expects (0=top, 1=side, 2=interior, 3=shingle). Without these
  // groups, mesh.material is a single-material lookup that mismatches
  // the array — same crash mode the BoxGeometry workaround in
  // `roof-system.tsx:144` guards against.
  g.addGroup(0, 0, 0)
  g.addGroup(0, 0, 1)
  g.addGroup(0, 0, 2)
  g.addGroup(0, 0, 3)
  return g
}

// ─── Section-cut (cutaway) feedback ──────────────────────────────────
// The cross-section the trim removes: a thin slab at each cut line is
// intersected with the untrimmed roof shell AND every hosted accessory
// (chimney, vents, skylight, dormer, …), so the fill shows real material only
// (wall + deck bands + any accessory the cut passes through) and leaves the
// hollow attic empty. The outline is the edge silhouette of that fill. A
// translucent red fill + darker red outline read together as a SketchUp-style
// section cut of what the trim removes.
// Matches the app's destructive red (`--destructive`, oklch(0.577 0.245 27.325)
// ≈ #dc2626 / red-600 — the delete/destructive button color). Three's
// MeshBasicNodeMaterial color doesn't parse oklch() strings, so use the sRGB hex
// equivalent; the outline is a darker shade of the same hue.
const SECTION_FILL_COLOR = '#dc2626'
const SECTION_OUTLINE_COLOR = '#991b1b'
const SECTION_FILL_RENDER_ORDER = 1000
const SECTION_OUTLINE_RENDER_ORDER = 1002
// Build the cut line just inside the kept material so the section plane never
// sits coplanar with the mesh's own cut face.
const SECTION_PLANE_INSET = 0.004

// A vertical cut plane defined by a horizontal line through the XZ ground
// plane. `origin` is a point on the line, `dir` is the unit in-plane
// horizontal direction (in XZ), and `normal` is the unit XZ normal. Vertices
// are projected to (u = dir·xz, v = world Y) for slicing and lifted back via
// `origin + dir`. This handles both the axis-aligned sides (left/right cut on
// x, front/back on z) and the angled diagonal/corner cuts.
type SectionPlaneSpec = {
  origin: THREE.Vector2 // point on the cut line, (x, z)
  dir: THREE.Vector2 // unit in-plane horizontal direction, (x, z)
  normal: THREE.Vector2 // unit normal in the XZ plane, (x, z)
  // The cut plane is infinite, but the visible cut only spans the footprint
  // edge between the two endpoints. We clip slice segments to this u-range
  // (u = projection along `dir`) so the silhouette doesn't sprout lines where
  // the infinite plane grazes the rest of the roof.
  uMin: number
  uMax: number
  // How far the slab extends past each end of the cut line. A FREE (untrimmed)
  // end has eave/overhang material beyond the footprint edge, so we extend to
  // capture it; a TRIMMED end has none, so we clamp to 0 — otherwise the slab
  // grabs phantom material from the untrimmed shell and the red section pokes
  // out past the trim box. `dir` points A→B, so uMin is always endpoint A and
  // uMax endpoint B; `extendMin` applies at A, `extendMax` at B.
  extendMin: number
  extendMax: number
}

// Build a section plane from two XZ points on the cut line. `inset` shifts the
// plane along its normal toward the supplied "inside" point so the slice sits
// just inside kept material instead of coplanar with the mesh's own cut face.
// `extendA` / `extendB` set the slab overrun past endpoint A / B (0 at trimmed
// ends, a small overhang allowance at free ends).
function makeSectionPlane(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  inset = 0,
  insidePoint?: readonly [number, number],
  extendA = 0,
  extendB = 0,
): SectionPlaneSpec {
  const dir = new THREE.Vector2(bx - ax, bz - az)
  if (dir.lengthSq() < 1e-12) dir.set(1, 0)
  dir.normalize()
  const normal = new THREE.Vector2(dir.y, -dir.x)
  const origin = new THREE.Vector2(ax, az)
  if (inset !== 0 && insidePoint) {
    const toInsideX = insidePoint[0] - ax
    const toInsideZ = insidePoint[1] - az
    const sign = normal.x * toInsideX + normal.y * toInsideZ >= 0 ? 1 : -1
    origin.x += normal.x * inset * sign
    origin.y += normal.y * inset * sign
  }
  // dir = (B-A).normalized, so dir·B - dir·A = |B-A| > 0 → uB is always uMax.
  const uA = dir.x * ax + dir.y * az
  const uB = dir.x * bx + dir.y * bz
  return { origin, dir, normal, uMin: uA, uMax: uB, extendMin: extendA, extendMax: extendB }
}

// Lift a 2D plane-frame point (u = projection along dir, v = world Y) back to
// segment-local 3D using the plane's origin and direction.
function liftSectionPoint(plane: SectionPlaneSpec, u: number, v: number): [number, number, number] {
  const uOrigin = plane.dir.x * plane.origin.x + plane.dir.y * plane.origin.y
  const t = u - uOrigin
  return [plane.origin.x + plane.dir.x * t, v, plane.origin.y + plane.dir.y * t]
}

const sectionFillMaterial = new MeshBasicNodeMaterial({
  color: SECTION_FILL_COLOR,
  depthTest: false,
  depthWrite: false,
  opacity: 0.85,
  side: THREE.DoubleSide,
  transparent: true,
})

const sectionOutlineMaterial = new LineBasicNodeMaterial({
  color: SECTION_OUTLINE_COLOR,
  depthTest: false,
  depthWrite: false,
  linewidth: 2,
})

const hoverOutlineProxyMaterial = new THREE.MeshBasicMaterial({
  colorWrite: false,
  depthWrite: false,
  side: THREE.DoubleSide,
  transparent: true,
  opacity: 0,
})

// Half-thickness of the slab brush intersected with the roof shell. The wafer
// must be thin enough to read as a flat cut face but thick enough that CSG
// produces a stable, non-degenerate solid.
const SECTION_SLAB_HALF_THICKNESS = 0.006

// Builds a thin oriented slab brush straddling one cut line, spanning the full
// segment height. Intersecting it with the roof shell yields exactly the
// material the cut passes through (roof slab + wall bands), leaving the hollow
// attic empty — a true section cut.
function buildSectionSlabBrush(plane: SectionPlaneSpec, vMin: number, vMax: number): Brush | null {
  const span = plane.uMax - plane.uMin
  const height = vMax - vMin
  if (!(span > 1e-4 && height > 1e-4)) return null

  // Extend past each end only as far as that end allows: a free edge gets an
  // overhang allowance so eave/shingle material is captured; a trimmed end gets
  // 0 so the slab stops at the cut line and the section never pokes past the
  // trim box. The box is centred on the extended span's midpoint.
  const uLo = plane.uMin - plane.extendMin
  const uHi = plane.uMax + plane.extendMax
  const length = uHi - uLo
  const geometry = new THREE.BoxGeometry(length, height, SECTION_SLAB_HALF_THICKNESS * 2)
  const yaw = Math.atan2(-plane.dir.y, plane.dir.x)
  geometry.rotateY(yaw)
  const midU = (uLo + uHi) / 2
  const [cx, , cz] = liftSectionPoint(plane, midU, 0)
  geometry.translate(cx, (vMin + vMax) / 2, cz)

  const brush = new Brush(geometry)
  prepareBrushForCSG(brush)
  return brush
}

/** The untrimmed roof shell the slabs are cut from. */
function buildSectionShell(segment: RoofSegmentNode): Brush {
  // Dutch rake boards are decorative overhang geometry; slicing them makes the red preview sprout
  // tall phantom triangles, so the section fill uses the stable roof shell.
  const shell = new Brush(
    generateRoofSegmentGeometry({
      ...segment,
      trim: ZERO_TRIM,
      ...(segment.roofType === 'dutch' && { dutchGabletRake: 0 }),
    }),
  )
  prepareBrushForCSG(shell)
  return shell
}

// Builds the combined fill + outline geometries (segment-local 3D) for all
// active trim planes. The fill is the CSG intersection of the untrimmed roof
// shell with a thin slab at each cut line (material only — attic stays hollow).
// The outline is the edge silhouette of that same fill (via EdgesGeometry), so
// it traces the real cut shape — wall/deck band boundaries and the hollow-attic
// edge — instead of just the top surface line. Both in segment-local space, to
// be mounted under the segment-world-matrix group.
function buildSectionGeometries(
  segment: RoofSegmentNode,
  planes: SectionPlaneSpec[],
  shell: Brush,
  accessories: readonly Brush[],
): { fill: THREE.BufferGeometry; outline: THREE.BufferGeometry } | null {
  if (planes.length === 0) return null

  const slopeFrame = getSegmentSlopeFrame(segment)
  // Span the full material height — wall bands (base→eave) plus the deck/shingle
  // wedge above — so the cut face fills completely. The earlier red bars that
  // poked below the box were horizontal overshoot (the untrimmed slab dragging
  // wall material past a perpendicular cut), now fixed by the per-end slab
  // extension clamp; clipping the wall band off here only left gaps.
  const vMin = -0.05
  const vMax =
    segment.wallHeight +
    slopeFrame.activeRh +
    segment.deckThickness +
    segment.shingleThickness +
    0.5

  const fillPositions: number[] = []
  const outlinePositions: number[] = []
  // Section cut only needs material presence, not per-face materials — disable
  // group bookkeeping on the shared evaluator for this pass so mismatched slab /
  // shell material slots can't misalign group indices and crash.
  const prevUseGroups = csgEvaluator.useGroups
  const prevAttributes = csgEvaluator.attributes
  csgEvaluator.useGroups = false
  csgEvaluator.attributes = ['position']

  // Intersect every active section slab with a source solid (the roof shell or
  // an accessory mesh), appending the resulting cross-section to the shared
  // fill + outline buffers. The slab sits just inside the kept material, so the
  // intersection yields the material face the cut exposes.
  const sliceSourceBySlabs = (source: Brush) => {
    for (const plane of planes) {
      const slab = buildSectionSlabBrush(plane, vMin, vMax)
      if (!slab) continue
      try {
        const result = csgEvaluator.evaluate(source, slab, INTERSECTION) as Brush
        const geo = result.geometry as THREE.BufferGeometry
        const pos = geo.getAttribute('position') as THREE.BufferAttribute | undefined
        if (pos && pos.count > 0) {
          const index = geo.getIndex()
          const count = index ? index.count : pos.count
          for (let i = 0; i < count; i++) {
            const vi = index ? index.getX(i) : i
            fillPositions.push(pos.getX(vi), pos.getY(vi), pos.getZ(vi))
          }
          // Trace the silhouette of the cut face itself. EdgesGeometry emits a
          // boundary/crease line list; the thin wafer's flat cut caps give a
          // crisp outline of the actual material shape.
          const edges = new THREE.EdgesGeometry(geo, 1)
          const ep = edges.getAttribute('position') as THREE.BufferAttribute | undefined
          if (ep) {
            for (let i = 0; i < ep.count; i++) {
              outlinePositions.push(ep.getX(i), ep.getY(i), ep.getZ(i))
            }
          }
          edges.dispose()
        }
        geo.dispose()
      } catch (e) {
        console.error('Roof section-cut CSG failed:', e)
      } finally {
        slab.geometry.dispose()
      }
    }
  }

  try {
    sliceSourceBySlabs(shell)
    // Accessories that fall in the trimmed region contribute their own
    // cross-section to the same red fill (chimney, vents, skylight, dormer, …).
    for (const accessory of accessories) sliceSourceBySlabs(accessory)
  } finally {
    csgEvaluator.useGroups = prevUseGroups
    csgEvaluator.attributes = prevAttributes
  }

  if (fillPositions.length === 0) return null

  const fill = new THREE.BufferGeometry()
  fill.setAttribute('position', new THREE.Float32BufferAttribute(fillPositions, 3))
  const outline = new THREE.BufferGeometry()
  outline.setAttribute('position', new THREE.Float32BufferAttribute(outlinePositions, 3))
  return { fill, outline }
}

// Zeroed trim — the section fill intersects the FULL (untrimmed) roof shell at
// the cut line, so we regenerate the shell with no trim and slab-intersect it.
const ZERO_TRIM: RoofSegmentTrim = {
  left: 0,
  right: 0,
  front: 0,
  back: 0,
  frontLeft: 0,
  frontRight: 0,
  backLeft: 0,
  backRight: 0,
  frontLeftX: 0,
  frontLeftZ: 0,
  frontRightX: 0,
  frontRightZ: 0,
  backLeftX: 0,
  backLeftZ: 0,
  backRightX: 0,
  backRightZ: 0,
}

type TrimVisibleBounds = ReturnType<typeof getRoofSegmentVisibleTopBounds>

function getTrimVisibleTopBounds(segment: RoofSegmentNode): TrimVisibleBounds {
  const bounds = getRoofSegmentVisibleTopBounds(segment)
  if (segment.roofType !== 'dutch') return bounds

  const trim = normalizeRoofSegmentTrim(segment)
  const metrics = getDutchRoofMetrics(segment)
  const requestedRake = Math.max(0, segment.dutchGabletRake ?? ROOF_SHAPE_DEFAULTS.dutchGabletRake)
  const rakeReach = Math.min(
    requestedRake,
    (metrics.axis === 'x' ? metrics.shoulderInsetAlongWidth : metrics.shoulderInsetAlongDepth) *
      0.98,
  )
  if (!(rakeReach > 0.001)) return bounds

  const next = { ...bounds }
  if (metrics.axis === 'x') {
    if (!(trim.left > 0)) next.minX -= rakeReach
    if (!(trim.right > 0)) next.maxX += rakeReach
  } else {
    if (!(trim.back > 0)) next.minZ -= rakeReach
    if (!(trim.front > 0)) next.maxZ += rakeReach
  }

  next.width = Math.max(0.01, next.maxX - next.minX)
  next.depth = Math.max(0.01, next.maxZ - next.minZ)
  return next
}

/**
 * What the untrimmed shell is built from: all of the segment but its trim, where it stands and what
 * it holds. The shell is cut again on every step of a trim drag, and built once.
 */
function segmentShapeKey(segment: RoofSegmentNode): string {
  const { trim, position, rotation, children, metadata, parentId, ...shape } = segment
  return JSON.stringify(shape)
}

const _segWorldInverse = new THREE.Matrix4()

/** A mesh hosted on the segment, where it stands in the segment's frame. */
type SectionAccessory = { key: string; geometry: THREE.BufferGeometry; matrix: THREE.Matrix4 }

// Every roof-accessory mesh hosted on `segment`, so the section shows what the cut passes through
// besides the shell. Registry-driven: an accessory is any child kind declaring the `roofAccessory`
// capability. The meshes come straight from `sceneRegistry` (each renderer re-clips against the
// live trim, as a new geometry), so the key says when one has to be read again.
function sectionAccessories(segment: RoofSegmentNode): SectionAccessory[] {
  const segSource = sceneRegistry.nodes.get(segment.id)
  if (!segSource || !segment.children?.length) return []
  segSource.updateWorldMatrix(true, false)
  _segWorldInverse.copy(segSource.matrixWorld).invert()
  const nodes = useScene.getState().nodes
  const out: SectionAccessory[] = []
  for (const childId of segment.children) {
    const childNode = nodes[childId as AnyNodeId]
    if (!childNode || !nodeRegistry.forNode(childNode)?.capabilities?.roofAccessory) continue
    const obj = sceneRegistry.nodes.get(childId)
    if (!obj) continue
    obj.updateWorldMatrix(true, true)
    obj.traverse((child) => {
      const { isMesh, geometry, matrixWorld } = child as THREE.Mesh
      const position = isMesh && geometry?.getAttribute('position')
      if (!position || position.count === 0) return
      // mesh-world → segment-local: segmentWorld⁻¹ · meshWorld.
      const matrix = new THREE.Matrix4().multiplyMatrices(_segWorldInverse, matrixWorld)
      const version = 'version' in position ? position.version : 0
      out.push({
        key: `${geometry.uuid}:${version}:${matrix.elements.map((n) => n.toFixed(3)).join(',')}`,
        geometry,
        matrix,
      })
    })
  }
  return out
}

function accessoryBrush({ geometry, matrix }: SectionAccessory): Brush | null {
  const local = geometry.clone().applyMatrix4(matrix)
  try {
    // Weld coincident verts so the brush is a valid indexed solid. Most
    // accessories are clean THREE primitives, but some (e.g. the ridge
    // vent) are hand-wound non-indexed triangle soup; three-bvh-csg's
    // INTERSECTION classifies inside/outside off a welded, indexed mesh and
    // silently yields nothing for raw soup.
    const brush = new Brush(mergeVertices(local, 1e-4))
    prepareBrushForCSG(brush)
    return brush
  } catch (e) {
    console.error('Roof section-cut accessory CSG failed:', e)
    return null
  } finally {
    local.dispose()
  }
}

/** The hosted accessories as brushes; one that did not change keeps its brush. */
function useSectionAccessories(segment: RoofSegmentNode): readonly Brush[] {
  const kept = useRef(new Map<string, Brush | null>())
  const found = sectionAccessories(segment)
  const signature = found.map(({ key }) => key).join('|')
  // biome-ignore lint/correctness/useExhaustiveDependencies: `signature` stands for `found`.
  const brushes = useMemo(() => {
    const next = new Map<string, Brush | null>()
    for (const accessory of found)
      next.set(accessory.key, kept.current.get(accessory.key) ?? accessoryBrush(accessory))
    for (const [key, brush] of kept.current) if (!next.has(key)) brush?.geometry.dispose()
    kept.current = next
    return [...next.values()].filter((brush): brush is Brush => brush !== null)
  }, [signature])
  useEffect(
    () => () => {
      for (const brush of kept.current.values()) brush?.geometry.dispose()
      kept.current = new Map()
    },
    [],
  )
  return brushes
}

// Renders the cutaway section cut (material fill + cut-edge outline) for the
// active trim planes, in segment-local space (mounted under the
// segment-world-matrix group). The fill is the CSG intersection of the
// untrimmed roof shell (and every hosted accessory) with a thin slab at each
// cut line, so only real material is shown and the hollow attic stays empty;
// the outline is the analytic surface edge.
function SectionCut({ segment, planes }: { segment: RoofSegmentNode; planes: SectionPlaneSpec[] }) {
  const shapeKey = segmentShapeKey(segment)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shapeKey` stands for the segment.
  const shell = useMemo(() => buildSectionShell(segment), [shapeKey])
  useEffect(() => () => shell.geometry.dispose(), [shell])
  const accessories = useSectionAccessories(segment)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shapeKey` stands for the segment.
  const geometries = useMemo(
    () => buildSectionGeometries(segment, planes, shell, accessories),
    [shapeKey, planes, shell, accessories],
  )

  useEffect(() => {
    return () => {
      geometries?.fill.dispose()
      geometries?.outline.dispose()
    }
  }, [geometries])

  if (!geometries) return null

  return (
    <group layers={EDITOR_LAYER}>
      <mesh
        geometry={geometries.fill}
        layers={EDITOR_LAYER}
        material={sectionFillMaterial}
        raycast={() => null}
        renderOrder={SECTION_FILL_RENDER_ORDER}
      />
      <lineSegments
        frustumCulled={false}
        geometry={geometries.outline}
        layers={EDITOR_LAYER}
        material={sectionOutlineMaterial}
        renderOrder={SECTION_OUTLINE_RENDER_ORDER}
      />
    </group>
  )
}

function HoveredRoofSegmentOutlineProxy() {
  const hoveredId = useViewer((s) => s.hoveredId)
  const segment = useScene((s) => {
    if (!hoveredId) return null
    const node = s.nodes[hoveredId as AnyNodeId]
    return isNativeRoofSegment(node) ? (node as RoofSegmentNode) : null
  })
  const nodes = useScene((s) => s.nodes)
  const ref = useRef<THREE.Mesh>(null)

  const geometry = useMemo(() => {
    if (!segment) return null
    return generateRoofSegmentGeometry(segment, nodes)
  }, [nodes, segment])
  const source = segment ? (sceneRegistry.nodes.get(segment.id) ?? null) : null
  const roofRoot =
    segment?.parentId && isNativeRoof(nodes[segment.parentId as AnyNodeId])
      ? (sceneRegistry.nodes.get(segment.parentId) ?? null)
      : null

  useEffect(() => {
    return () => {
      geometry?.dispose()
    }
  }, [geometry])

  useFrame(() => {
    const mesh = ref.current
    if (!(mesh && source && roofRoot)) return
    source.updateWorldMatrix(true, false)
    roofRoot.updateWorldMatrix(true, false)
    mesh.matrix.copy(roofRoot.matrixWorld).invert().multiply(source.matrixWorld)
    mesh.matrixAutoUpdate = false
  })

  const segmentId = segment?.id
  const showProxy = useCallback(
    (mesh: THREE.Mesh | null) => {
      ref.current = mesh
      if (!(mesh && segmentId)) return
      hoverOutlineProxies.set(segmentId, mesh)
      return () => {
        ref.current = null
        hoverOutlineProxies.delete(segmentId)
      }
    },
    [segmentId],
  )

  if (!(source && geometry && roofRoot && segment)) return null

  return createPortal(
    <mesh
      frustumCulled={false}
      geometry={geometry}
      layers={EDITOR_LAYER}
      material={hoverOutlineProxyMaterial}
      matrixAutoUpdate={false}
      raycast={() => null}
      ref={showProxy}
    />,
    roofRoot,
  )
}

/** `value`, at most every `LIVE_ROOF_REBUILD_MS` while `paced`; its last value always arrives. */
function usePaced<T>(value: T, paced: boolean): T {
  const [shown, setShown] = useState(value)
  const at = useRef(Number.NEGATIVE_INFINITY)
  useEffect(() => {
    if (!paced) {
      at.current = Number.NEGATIVE_INFINITY
      return
    }
    const show = () => {
      at.current = performance.now()
      setShown(value)
    }
    const wait = at.current + LIVE_ROOF_REBUILD_MS - performance.now()
    if (wait <= 0) {
      show()
      return
    }
    const timer = setTimeout(show, wait)
    return () => clearTimeout(timer)
  }, [value, paced])
  return paced ? shown : value
}

type DiagonalTrimSide = 'frontLeft' | 'frontRight' | 'backLeft' | 'backRight'

const TRIM_GROUP = 'trim'

/**
 * What a trim takes off, in red, while a segment's trim handles are open: a section through the
 * whole roof along each cut. The handles are the kind's own (`roof-segment/trim-handles`).
 */
function RoofTrimSection() {
  const segmentId = useHandleGroup(({ active }) =>
    active?.group === TRIM_GROUP ? (active.nodeId as AnyNodeId) : null,
  )
  const segment = useScene((s) => {
    const node = segmentId ? s.nodes[segmentId] : undefined
    return isNativeRoofSegment(node) ? node : null
  })
  const live = useLiveNodeOverrides((s) => (segment ? s.overrides.get(segment.id) : undefined))
  const liveSegment = useMemo(() => {
    void live
    return segment ? getEffectiveNode(segment) : null
  }, [segment, live])
  // The heavy part of a drag: cut at a pace, the last step always, a release at once.
  const cutSegment = usePaced(liveSegment, live !== undefined)
  const planes = useMemo(() => (cutSegment ? trimSectionPlanes(cutSegment) : []), [cutSegment])
  const groupRef = useRef<THREE.Group>(null)
  useFrame(() => {
    const source = segment && sceneRegistry.nodes.get(segment.id)
    if (!(source && groupRef.current)) return
    source.updateWorldMatrix(true, false)
    groupRef.current.matrix.copy(source.matrixWorld)
    groupRef.current.matrixAutoUpdate = false
  })
  if (!(cutSegment && planes.length)) return null
  return (
    <group ref={groupRef}>
      <SectionCut planes={planes} segment={cutSegment} />
    </group>
  )
}

/** The section planes of a segment's active trims, in its own frame. */
function trimSectionPlanes(liveSegment: RoofSegmentNode): SectionPlaneSpec[] {
  const trim = normalizeRoofSegmentTrim(liveSegment)
  const leftX = -liveSegment.width / 2 + trim.left
  const rightX = liveSegment.width / 2 - trim.right
  const frontZ = liveSegment.depth / 2 - trim.front
  const backZ = -liveSegment.depth / 2 + trim.back
  const visibleBounds = getTrimVisibleTopBounds({
    ...liveSegment,
    trim: {
      ...trim,
      frontLeft: 0,
      frontRight: 0,
      backLeft: 0,
      backRight: 0,
      frontLeftX: 0,
      frontLeftZ: 0,
      frontRightX: 0,
      frontRightZ: 0,
      backLeftX: 0,
      backLeftZ: 0,
      backRightX: 0,
      backRightZ: 0,
    },
  })
  const visualLeftX = trim.left > 0 ? leftX : visibleBounds.minX
  const visualRightX = trim.right > 0 ? rightX : visibleBounds.maxX
  const visualFrontZ = trim.front > 0 ? frontZ : visibleBounds.maxZ
  const visualBackZ = trim.back > 0 ? backZ : visibleBounds.minZ

  const pointOnTrimLineAtX = (
    start: readonly [number, number],
    end: readonly [number, number],
    x: number,
  ): [number, number] => {
    const dx = end[0] - start[0]
    if (Math.abs(dx) < 1e-6) return [x, start[1]]
    const t = (x - start[0]) / dx
    return [x, start[1] + (end[1] - start[1]) * t]
  }

  const pointOnTrimLineAtZ = (
    start: readonly [number, number],
    end: readonly [number, number],
    z: number,
  ): [number, number] => {
    const dz = end[1] - start[1]
    if (Math.abs(dz) < 1e-6) return [start[0], z]
    const t = (z - start[1]) / dz
    return [start[0] + (end[0] - start[0]) * t, z]
  }

  const getDiagonalRailLine = (
    side: DiagonalTrimSide,
    start: readonly [number, number],
    end: readonly [number, number],
  ): [[number, number], [number, number]] => {
    switch (side) {
      case 'frontLeft':
        return [
          pointOnTrimLineAtZ(start, end, visualFrontZ),
          pointOnTrimLineAtX(start, end, visualLeftX),
        ]
      case 'frontRight':
        return [
          pointOnTrimLineAtX(start, end, visualRightX),
          pointOnTrimLineAtZ(start, end, visualFrontZ),
        ]
      case 'backLeft':
        return [
          pointOnTrimLineAtX(start, end, visualLeftX),
          pointOnTrimLineAtZ(start, end, visualBackZ),
        ]
      case 'backRight':
        return [
          pointOnTrimLineAtZ(start, end, visualBackZ),
          pointOnTrimLineAtX(start, end, visualRightX),
        ]
    }
  }

  // Cross-section planes the active trim cuts expose. Slice the live roof
  // mesh just inside the kept material (the cut sits coplanar with the mesh's
  // own face otherwise) so the cutaway shows real construction layers.
  const sectionPlanes: SectionPlaneSpec[] = []
  // Inside reference: the kept-region center, on the kept side of every cut so
  // the inset always shifts the slice into solid material.
  const insideRef: readonly [number, number] = [0, 0]
  if (trim.left > 0) {
    sectionPlanes.push(
      makeSectionPlane(leftX, visualBackZ, leftX, visualFrontZ, SECTION_PLANE_INSET, insideRef),
    )
  }
  if (trim.right > 0) {
    sectionPlanes.push(
      makeSectionPlane(rightX, visualBackZ, rightX, visualFrontZ, SECTION_PLANE_INSET, insideRef),
    )
  }
  if (trim.front > 0) {
    sectionPlanes.push(
      makeSectionPlane(visualLeftX, frontZ, visualRightX, frontZ, SECTION_PLANE_INSET, insideRef),
    )
  }
  if (trim.back > 0) {
    sectionPlanes.push(
      makeSectionPlane(visualLeftX, backZ, visualRightX, backZ, SECTION_PLANE_INSET, insideRef),
    )
  }

  // Diagonal/corner cuts run at an angle, so they need a generic vertical
  // plane through the corner cut line. The endpoints match the rail line
  // geometry in renderDiagonalTrimPlane (start/end before the visual-bounds
  // extension; only direction matters for slicing).
  const diagonalCutLine = (side: DiagonalTrimSide): [[number, number], [number, number]] | null => {
    const [xKey, zKey] = [`${side}X`, `${side}Z`] as const
    const dx = trim[xKey]
    const dz = trim[zKey]
    if (!(dx > 0 && dz > 0)) return null
    switch (side) {
      case 'frontLeft':
        return [
          [leftX + dx, frontZ],
          [leftX, frontZ - dz],
        ]
      case 'frontRight':
        return [
          [rightX, frontZ - dz],
          [rightX - dx, frontZ],
        ]
      case 'backLeft':
        return [
          [leftX, backZ + dz],
          [leftX + dx, backZ],
        ]
      case 'backRight':
        return [
          [rightX - dx, backZ],
          [rightX, backZ + dz],
        ]
    }
  }
  for (const side of ['frontLeft', 'frontRight', 'backLeft', 'backRight'] as const) {
    const line = diagonalCutLine(side)
    if (!line) continue
    const [s, e] = line
    const [railStart, railEnd] = getDiagonalRailLine(side, s, e)
    sectionPlanes.push(
      makeSectionPlane(
        railStart[0],
        railStart[1],
        railEnd[0],
        railEnd[1],
        SECTION_PLANE_INSET,
        insideRef,
      ),
    )
  }

  return sectionPlanes
}

/**
 * Imperatively toggles the Three.js visibility of roof objects based on the
 * editor selection — without causing React re-renders in RoofRenderer.
 *
 * Full edit-mode (segment selected):
 *   - merged-roof mesh stays VISIBLE — it rebuilds live from each segment's
 *     trim override, so the edited cutaway matches the clean commit instead of
 *     exposing the per-segment meshes' abutting end-cap faces
 *   - segments-wrapper group stays hidden (handles render from the shared rig)
 *   - all children are marked dirty so RoofSystem rebuilds the merged shell
 *
 * Accessory-reveal mode (a dormer/chimney/etc. hosted on a segment is selected):
 *   - merged-roof mesh stays visible (we don't want the appearance to jump)
 *   - segments-wrapper group is shown ANYWAY so anything portaled into a
 *     segment's registered mesh (e.g. dormer in-world handle arrows that
 *     don't use `portal: 'grandparent'`) is no longer inheriting the
 *     wrapper's hidden flag
 *   - segment placeholder geometry is empty, so revealing the wrapper has
 *     no visible cost beyond letting the handle arrows render
 *
 * When deselected: merged-roof shown, segments-wrapper hidden.
 */
export const RoofEditSystem = () => {
  const selectedIds = useViewer((s) => s.selection.selectedIds)
  const movingNode = useMovingNode()
  const prevActiveRoofIds = useRef(new Set<string>())
  const prevMovingRoofIds = useRef(new Set<string>())
  const prevRevealRoofIds = useRef(new Set<string>())

  useEffect(() => {
    const nodes = useScene.getState().nodes

    // Roofs where a segment itself is selected enter full edit mode.
    const activeRoofIds = new Set<string>()
    // Roofs where an accessory (dormer/chimney/etc.) is selected -> only
    // reveal the wrapper so handle portals into the segment mesh become
    // visible. Merged stays on.
    const revealRoofIds = new Set<string>()
    // Roofs whose selected segment is currently being moved in 3D. The merged
    // roof remains the visual source and rebuilds from the live move override.
    const movingRoofIds = new Set<string>()

    for (const id of selectedIds) {
      const node = nodes[id as AnyNodeId]
      if (!node) continue
      if (isNativeRoofSegment(node) && node.parentId) {
        activeRoofIds.add(node.parentId)
        continue
      }
      // Walk up one level: if the parent is a roof-segment, this is a
      // hosted accessory and we want to reveal its grandparent roof's
      // wrapper. Two-step lookup keeps it scoped to roof children
      // without enumerating all accessory kinds.
      if (!node.parentId) continue
      const parent = nodes[node.parentId as AnyNodeId]
      if (isNativeRoofSegment(parent) && parent.parentId) {
        revealRoofIds.add(parent.parentId)
      }
    }

    if (isNativeRoofSegment(movingNode) && movingNode.parentId) {
      movingRoofIds.add(movingNode.parentId)
    }

    // Union of roofs that need ANY state change this tick.
    const roofIdsToUpdate = new Set([
      ...activeRoofIds,
      ...movingRoofIds,
      ...revealRoofIds,
      ...prevActiveRoofIds.current,
      ...prevMovingRoofIds.current,
      ...prevRevealRoofIds.current,
    ])

    for (const roofId of roofIdsToUpdate) {
      const group = sceneRegistry.nodes.get(roofId)
      if (!group) continue

      const mergedMesh = group.getObjectByName('merged-roof')
      const segmentsWrapper = group.getObjectByName('segments-wrapper')
      const isActive = activeRoofIds.has(roofId)
      const isMoving = movingRoofIds.has(roofId)
      const isReveal = revealRoofIds.has(roofId)

      if (mergedMesh) mergedMesh.visible = true
      if (segmentsWrapper) segmentsWrapper.visible = isReveal

      const roofNode = nodes[roofId as AnyNodeId] as RoofNode | undefined
      if (roofNode?.children?.length) {
        const wasActive = prevActiveRoofIds.current.has(roofId)
        const wasMoving = prevMovingRoofIds.current.has(roofId)
        const wasReveal = prevRevealRoofIds.current.has(roofId)
        if (isActive !== wasActive || isMoving !== wasMoving) {
          // Entering or exiting edit and move modes rebuilds the merged shell
          // from the current segment values (its faces of other kinds are no part of it).
          const { markDirty } = useScene.getState()
          for (const childId of roofNode.children) {
            if (isNativeRoofSegment(nodes[childId as AnyNodeId])) markDirty(childId as AnyNodeId)
          }
        }
        // Entering reveal mode (and NOT also full-edit, which already
        // owns its own rebuild path): strip each segment mesh back to
        // an empty placeholder so the wrapper-now-visible doesn't
        // re-show stale CSG geometry from a previous segment edit.
        // Without this, the host segment's CSG cut renders ON TOP of
        // the merged-roof, doubling the dormer's cut shape and
        // bleeding the host wall material through the dormer body.
        if (isReveal && !isActive && !wasReveal && segmentsWrapper) {
          for (const child of segmentsWrapper.children) {
            const mesh = child as THREE.Mesh
            if (!mesh.isMesh) continue
            mesh.geometry?.dispose()
            mesh.geometry = makeEmptySegmentGeometry()
          }
        }
      }
    }

    prevActiveRoofIds.current = activeRoofIds
    prevMovingRoofIds.current = movingRoofIds
    prevRevealRoofIds.current = revealRoofIds
  }, [movingNode, selectedIds])

  return (
    <>
      <HoveredRoofSegmentOutlineProxy />
      <RoofTrimSection />
    </>
  )
}
