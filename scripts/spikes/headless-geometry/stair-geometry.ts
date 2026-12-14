// Spike S5: the viewer's stair segment generator, copied out of a module that cannot load headless.
//
// `generateStairSegmentGeometry` is private to `packages/viewer/src/systems/stair/stair-system.tsx`,
// which imports `@react-three/fiber` (line 18). The construction decisions it reads are core's
// (`resolveStraightStairConstruction`, `resolveWinderStairConstruction`); what is copied below is
// the triangle assembly and its UV and material-group helpers, verbatim, each block marked with
// its source lines.
import {
  resolveStraightStairConstruction,
  resolveWinderStairConstruction,
  type StairNode,
  type StairSegmentNode,
  stairSegmentConstructionError,
  stairSegmentDetailError,
} from '@pascal-app/core'
import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'

// --- copied: packages/viewer/src/systems/stair/stair-system.tsx:25-28 (verbatim) ---
const STAIR_TREAD_MATERIAL_INDEX = 0
const STAIR_SIDE_MATERIAL_INDEX = 1
const _uvPosition = new THREE.Vector3()
const _uvNormal = new THREE.Vector3()
// --- end copy ---

// --- copied: packages/viewer/src/systems/stair/stair-system.tsx:139-357 (verbatim) ---
function mergeConstructionGeometries(geometries: THREE.BufferGeometry[]) {
  const result = mergeGeometries(geometries, true) ?? createEmptyGeometry()
  result.clearGroups()
  let offset = 0
  for (const geometry of geometries) {
    for (const group of geometry.groups)
      result.addGroup(offset + group.start, group.count, group.materialIndex)
    offset += geometry.getAttribute('position').count
    geometry.dispose()
  }
  result.userData.stairConstructionGroups = true
  return result
}

// ============================================================================
// SEGMENT GEOMETRY
// ============================================================================

/**
 * Generates the step/landing profile as a THREE.Shape (in the XY plane),
 * then extrudes along Z for the segment width.
 */
function generateStairSegmentGeometry(
  segment: StairSegmentNode,
  absoluteHeight: number,
  parent?: StairNode,
): THREE.BufferGeometry {
  if (stairSegmentDetailError(segment) || stairSegmentConstructionError(segment, parent))
    return createEmptyGeometry()
  const winderPieces = resolveWinderStairConstruction(segment, absoluteHeight, parent)
  if (winderPieces) {
    const geometries = winderPieces.map((piece) => {
      const polygon = piece.polygon
      const faces = THREE.ShapeUtils.triangulateShape(
        polygon.map(([x, z]) => new THREE.Vector2(x, z)),
        [],
      )
      const positions: number[] = [],
        materials: number[] = []
      const vertex = (i: number, top: boolean): number[] => [
        polygon[i]![0],
        top ? piece.top : piece.bottom[i]!,
        polygon[i]![1],
      ]
      const triangle = (a: number[], b: number[], c: number[], material: number) => {
        positions.push(...a, ...b, ...c)
        materials.push(material)
      }
      for (const face of faces) {
        let [a, b, c] = face as [number, number, number]
        const pa = polygon[a]!,
          pb = polygon[b]!,
          pc = polygon[c]!
        if ((pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0]) < 0)
          [b, c] = [c, b]
        triangle(
          vertex(a!, true),
          vertex(c!, true),
          vertex(b!, true),
          piece.role === 'tread' || piece.walkingTop ? 0 : 1,
        )
        triangle(
          vertex(a!, false),
          vertex(b!, false),
          vertex(c!, false),
          piece.role === 'tread' ? 0 : 1,
        )
      }
      const signedArea = polygon.reduce((sum, a, i) => {
        const b = polygon[(i + 1) % polygon.length]!
        return sum + a[0] * b[1] - a[1] * b[0]
      }, 0)
      const ring =
        signedArea > 0 ? polygon.map((_, i) => i) : polygon.map((_, i) => polygon.length - 1 - i)
      for (let k = 0; k < ring.length; k++) {
        const i = ring[k]!,
          j = ring[(k + 1) % ring.length]!
        triangle(vertex(i, true), vertex(j, true), vertex(j, false), piece.role === 'tread' ? 0 : 1)
        triangle(
          vertex(i, true),
          vertex(j, false),
          vertex(i, false),
          piece.role === 'tread' ? 0 : 1,
        )
      }
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
      geometry.computeVertexNormals()
      const uvs: number[] = []
      const a = new THREE.Vector3(),
        b = new THREE.Vector3(),
        c = new THREE.Vector3()
      const u = new THREE.Vector3(),
        normal = new THREE.Vector3(),
        v = new THREE.Vector3()
      for (let i = 0; i < positions.length; i += 9) {
        a.fromArray(positions, i)
        b.fromArray(positions, i + 3)
        c.fromArray(positions, i + 6)
        u.subVectors(b, a).normalize()
        normal.subVectors(b, a).cross(v.subVectors(c, a)).normalize()
        v.crossVectors(normal, u)
        uvs.push(a.dot(u), a.dot(v), b.dot(u), b.dot(v), c.dot(u), c.dot(v))
      }
      geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
      ensureUv2Attribute(geometry)
      materials.forEach((material, i) => {
        geometry.addGroup(i * 3, 3, material)
      })
      return geometry
    })
    return mergeConstructionGeometries(geometries)
  }
  const pieces = resolveStraightStairConstruction(segment, absoluteHeight, parent)
  if (pieces) {
    const geometries = pieces.map((piece) => {
      const shape = new THREE.Shape(piece.profile.map(([z, y]) => new THREE.Vector2(z, y)))
      const geometry = new THREE.ExtrudeGeometry(shape, {
        steps: 1,
        depth: piece.x1 - piece.x0,
        bevelEnabled: false,
      })
      const matrix = new THREE.Matrix4().makeRotationY(-Math.PI / 2)
      matrix.setPosition(piece.x1, 0, 0)
      geometry.applyMatrix4(matrix)
      geometry.computeVertexNormals()
      applyStairSegmentUvs(geometry)
      ensureUv2Attribute(geometry)
      if (piece.role === 'tread' || !piece.walkingTop) {
        geometry.clearGroups()
        geometry.addGroup(
          0,
          geometry.getAttribute('position').count,
          piece.role === 'tread' ? STAIR_TREAD_MATERIAL_INDEX : STAIR_SIDE_MATERIAL_INDEX,
        )
      } else applyStraightStairMaterialGroups(geometry)
      return geometry
    })
    return mergeConstructionGeometries(geometries)
  }
  const { width, length, height, stepCount, segmentType, fillToFloor, thickness } = segment

  const shape = new THREE.Shape()

  if (segmentType === 'landing') {
    shape.moveTo(0, 0)
    shape.lineTo(length, 0)

    if (fillToFloor) {
      shape.lineTo(length, -absoluteHeight)
      shape.lineTo(0, -absoluteHeight)
    } else {
      shape.lineTo(length, -thickness)
      shape.lineTo(0, -thickness)
    }
  } else {
    const riserHeight = height / stepCount
    const treadDepth = length / stepCount

    shape.moveTo(0, 0)

    // Draw step profile
    for (let i = 0; i < stepCount; i++) {
      shape.lineTo(i * treadDepth, (i + 1) * riserHeight)
      shape.lineTo((i + 1) * treadDepth, (i + 1) * riserHeight)
    }

    if (fillToFloor) {
      shape.lineTo(length, -absoluteHeight)
      shape.lineTo(0, -absoluteHeight)
    } else {
      // Sloped bottom with consistent thickness
      const angle = Math.atan(riserHeight / treadDepth)
      const vOff = thickness / Math.cos(angle)

      // Bottom-back corner
      shape.lineTo(length, height - vOff)

      if (absoluteHeight === 0) {
        // Ground floor: slope hits the ground (y=0)
        const m = riserHeight / treadDepth
        const xGround = length - (height - vOff) / m

        if (xGround > 0) {
          shape.lineTo(xGround, 0)
        }
      } else {
        // Floating: parallel slope
        shape.lineTo(0, -vOff)
      }
    }
  }

  shape.lineTo(0, 0)

  const extrudedGeometry = new THREE.ExtrudeGeometry(shape, {
    steps: 1,
    depth: width,
    bevelEnabled: false,
  })

  // Rotate so extrusion is along X (width), and the shape is in the XZ plane
  // Shape is drawn in XY, extruded along Z → rotate -90° around Y then offset
  const matrix = new THREE.Matrix4()
  matrix.makeRotationY(-Math.PI / 2)
  matrix.setPosition(width / 2, 0, 0)
  extrudedGeometry.applyMatrix4(matrix)
  extrudedGeometry.computeVertexNormals()

  const geometry = extrudedGeometry.index ? extrudedGeometry.toNonIndexed() : extrudedGeometry
  if (geometry !== extrudedGeometry) {
    extrudedGeometry.dispose()
  }

  applyStairSegmentUvs(geometry)
  ensureUv2Attribute(geometry)

  return geometry
}
// --- end copy ---

// --- copied: packages/viewer/src/systems/stair/stair-system.tsx:521-641 (verbatim) ---
function applyStraightStairMaterialGroups(geometry: THREE.BufferGeometry) {
  if (geometry.userData.stairConstructionGroups) return
  const position = geometry.getAttribute('position')
  if (!position || position.count < 3) {
    geometry.clearGroups()
    return
  }

  const index = geometry.getIndex()
  const triangleCount = index ? index.count / 3 : position.count / 3

  if (!Number.isFinite(triangleCount) || triangleCount <= 0) {
    geometry.clearGroups()
    return
  }

  const triangleMaterials: number[] = new Array(triangleCount)
  const v0 = new THREE.Vector3()
  const v1 = new THREE.Vector3()
  const v2 = new THREE.Vector3()
  const edge1 = new THREE.Vector3()
  const edge2 = new THREE.Vector3()
  const normal = new THREE.Vector3()

  for (let triangleIndex = 0; triangleIndex < triangleCount; triangleIndex++) {
    const vertexOffset = triangleIndex * 3
    const a = index ? index.getX(vertexOffset) : vertexOffset
    const b = index ? index.getX(vertexOffset + 1) : vertexOffset + 1
    const c = index ? index.getX(vertexOffset + 2) : vertexOffset + 2

    v0.fromBufferAttribute(position, a)
    v1.fromBufferAttribute(position, b)
    v2.fromBufferAttribute(position, c)

    edge1.subVectors(v1, v0)
    edge2.subVectors(v2, v0)
    normal.crossVectors(edge1, edge2)

    triangleMaterials[triangleIndex] =
      normal.lengthSq() > 0 && normal.normalize().y > 0.75
        ? STAIR_TREAD_MATERIAL_INDEX
        : STAIR_SIDE_MATERIAL_INDEX
  }

  geometry.clearGroups()

  let currentMaterial = triangleMaterials[0]
  let groupStart = 0

  for (let triangleIndex = 1; triangleIndex < triangleMaterials.length; triangleIndex++) {
    const materialIndex = triangleMaterials[triangleIndex]
    if (materialIndex === currentMaterial) continue

    geometry.addGroup(groupStart * 3, (triangleIndex - groupStart) * 3, currentMaterial)
    groupStart = triangleIndex
    currentMaterial = materialIndex
  }

  geometry.addGroup(
    groupStart * 3,
    (triangleMaterials.length - groupStart) * 3,
    currentMaterial ?? STAIR_SIDE_MATERIAL_INDEX,
  )
}

function applyStairSegmentUvs(geometry: THREE.BufferGeometry) {
  const position = geometry.getAttribute('position')
  const normal = geometry.getAttribute('normal')

  if (!(position && normal) || position.count === 0) {
    geometry.deleteAttribute('uv')
    return
  }

  const uv: number[] = []

  for (let index = 0; index < position.count; index++) {
    _uvPosition.fromBufferAttribute(position, index)
    _uvNormal.fromBufferAttribute(normal, index).normalize()

    const absX = Math.abs(_uvNormal.x)
    const absY = Math.abs(_uvNormal.y)
    const absZ = Math.abs(_uvNormal.z)

    if (absY >= absX && absY >= absZ) {
      uv.push(_uvPosition.x, _uvPosition.z)
    } else if (absX >= absZ) {
      uv.push(_uvPosition.z, _uvPosition.y)
    } else {
      uv.push(_uvPosition.x, _uvPosition.y)
    }
  }

  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2))
}

function ensureUv2Attribute(geometry: THREE.BufferGeometry) {
  const uv = geometry.getAttribute('uv')
  if (!uv) return

  geometry.setAttribute('uv2', new THREE.Float32BufferAttribute(Array.from(uv.array), 2))
}

// ============================================================================
// SEGMENT CHAINING
// ============================================================================

function createEmptyGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry()
  // Three zero-vertices (one degenerate, invisible triangle), not an empty
  // attribute: an empty position (count 0) leaves WebGPU vertex buffer slot 0
  // unbound and the draw is rejected ("Vertex buffer slot 0 … was not set"),
  // poisoning the command encoder. The count-0 groups keep nothing drawn.
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(9), 3))
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(9), 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(6), 2))
  geometry.setAttribute('uv2', new THREE.Float32BufferAttribute(new Float32Array(6), 2))
  geometry.addGroup(0, 0, STAIR_TREAD_MATERIAL_INDEX)
  geometry.addGroup(0, 0, STAIR_SIDE_MATERIAL_INDEX)
  return geometry
}
// --- end copy ---

/**
 * One segment's geometry as `updateMergedStairGeometry` (stair-system.tsx:484-486) makes it
 * before it moves it along the stair's chain: in the segment's own frame.
 */
export function buildStairSegmentGeometry(
  segment: StairSegmentNode,
  absoluteHeight: number,
  stair: StairNode,
): THREE.BufferGeometry {
  const geometry = generateStairSegmentGeometry(segment, absoluteHeight, stair)
  applyStraightStairMaterialGroups(geometry)
  return geometry
}
