import {
  COLUMN_BASE_DEFAULT,
  COLUMN_CAPITAL_DEFAULT,
  COLUMN_FRAME_DEFAULT,
  COLUMN_SHAFT_DEFAULT,
  type ColumnNode,
  type ColumnSlotId,
} from '@pascal-app/core'
import type {
  MaterialSlotDescriptor,
  PlainGeometryInput,
  PlainGeometryResult,
} from '@pascal-app/core/geometry'
import {
  createColumnBoxGeometry,
  createColumnCylinderGeometry,
  createColumnSphereGeometry,
  createColumnTorusGeometry,
  type MergePlainPartSpec,
  mergePlainTree,
} from '@pascal-app/viewer/geometry'
import { BufferGeometry, Float32BufferAttribute, Group, Mesh, MeshBasicMaterial } from 'three'
import { profileGeometry } from '../element/profile'
import {
  createColumnBandGeometry,
  createColumnPanelGeometry,
  createColumnShaftGeometry,
  createColumnSpiralGeometry,
} from './geometry'
import { columnCapitalBlocks, columnShaftLayout, getSegments } from './shape'

type VectorTuple = [number, number, number]

const SENTINEL_MATERIAL = new MeshBasicMaterial()

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function addPartMesh(
  parent: Group,
  slotId: ColumnSlotId,
  geometry: BufferGeometry | null,
  position?: VectorTuple,
  rotation?: VectorTuple,
) {
  if (!geometry) return
  const mesh = new Mesh(geometry, SENTINEL_MATERIAL)
  if (position) mesh.position.set(position[0], position[1], position[2])
  if (rotation) mesh.rotation.set(rotation[0], rotation[1], rotation[2])
  mesh.castShadow = true
  mesh.receiveShadow = true
  mesh.userData.slotId = slotId
  parent.add(mesh)
}

function addMappedBox(
  parent: Group,
  slotId: ColumnSlotId,
  edgeSoftness: number,
  {
    depth,
    height,
    position,
    rotation,
    softenEdges = true,
    width,
  }: {
    depth: number
    height: number
    position: VectorTuple
    rotation?: VectorTuple
    softenEdges?: boolean
    width: number
  },
) {
  if (height <= 0 || width <= 0 || depth <= 0) return
  const minDimension = Math.max(0, Math.min(width, height, depth))
  const bevelRadius = softenEdges ? Math.min(Math.max(0, edgeSoftness), minDimension * 0.35) : 0
  addPartMesh(
    parent,
    slotId,
    createColumnBoxGeometry(width, height, depth, bevelRadius),
    position,
    rotation,
  )
}

function addFlatEndedBeam(
  parent: Group,
  slotId: ColumnSlotId,
  {
    depth,
    end,
    start,
    width,
  }: {
    depth: number
    end: VectorTuple
    start: VectorTuple
    width: number
  },
) {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const dz = end[2] - start[2]
  const length = Math.hypot(dx, dy, dz)
  if (length <= 0.001 || width <= 0 || depth <= 0) return

  const halfWidth = width / 2
  const halfDepth = depth / 2
  const bottomY = start[1]
  const topY = end[1]
  const bottomCenterX = start[0]
  const topCenterX = end[0]
  const bottomCenterZ = start[2]
  const topCenterZ = end[2]
  const vertices: VectorTuple[] = [
    [bottomCenterX - halfWidth, bottomY, bottomCenterZ - halfDepth],
    [bottomCenterX + halfWidth, bottomY, bottomCenterZ - halfDepth],
    [bottomCenterX + halfWidth, bottomY, bottomCenterZ + halfDepth],
    [bottomCenterX - halfWidth, bottomY, bottomCenterZ + halfDepth],
    [topCenterX - halfWidth, topY, topCenterZ - halfDepth],
    [topCenterX + halfWidth, topY, topCenterZ - halfDepth],
    [topCenterX + halfWidth, topY, topCenterZ + halfDepth],
    [topCenterX - halfWidth, topY, topCenterZ + halfDepth],
  ]
  const faceQuads: [number, number, number, number][] = [
    [0, 1, 2, 3],
    [4, 7, 6, 5],
    [0, 4, 5, 1],
    [1, 5, 6, 2],
    [2, 6, 7, 3],
    [3, 7, 4, 0],
  ]
  const positions: number[] = []
  const uvs: number[] = []
  const pushVertex = (vertexIndex: number, uv: [number, number]) => {
    const vertex = vertices[vertexIndex]
    if (!vertex) return false
    positions.push(...vertex)
    uvs.push(...uv)
    return true
  }
  const pushTriangle = (
    a: number,
    b: number,
    c: number,
    uvA: [number, number],
    uvB: [number, number],
    uvC: [number, number],
  ) => {
    const va = vertices[a]
    const vb = vertices[b]
    const vc = vertices[c]
    if (!va || !vb || !vc) return
    pushVertex(a, uvA)
    pushVertex(b, uvB)
    pushVertex(c, uvC)
  }

  for (const [a, b, c, d] of faceQuads) {
    const va = vertices[a]
    const vb = vertices[b]
    const vc = vertices[c]
    const vd = vertices[d]
    if (!va || !vb || !vc || !vd) continue

    const edgeU = Math.hypot(vb[0] - va[0], vb[1] - va[1], vb[2] - va[2])
    const edgeV = Math.hypot(vd[0] - va[0], vd[1] - va[1], vd[2] - va[2])
    const uvA: [number, number] = [0, 0]
    const uvB: [number, number] = [edgeU, 0]
    const uvC: [number, number] = [edgeU, edgeV]
    const uvD: [number, number] = [0, edgeV]

    pushTriangle(a, b, c, uvA, uvB, uvC)
    pushTriangle(a, c, d, uvA, uvC, uvD)
    pushTriangle(a, c, b, uvA, uvC, uvB)
    pushTriangle(a, d, c, uvA, uvD, uvC)
  }

  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2))
  geometry.setAttribute('uv2', new Float32BufferAttribute(uvs.slice(), 2))
  geometry.computeVertexNormals()
  addPartMesh(parent, slotId, geometry)
}

function addMappedCylinder(
  parent: Group,
  slotId: ColumnSlotId,
  {
    height,
    position,
    radius,
    radiusBottom = radius,
    radiusTop = radius,
    radiusX = 1,
    radiusZ = 1,
    rotation,
    segments = 32,
  }: {
    height: number
    position: VectorTuple
    radius: number
    radiusBottom?: number
    radiusTop?: number
    radiusX?: number
    radiusZ?: number
    rotation?: VectorTuple
    segments?: number
  },
) {
  if (height <= 0 || radius <= 0 || radiusBottom < 0 || radiusTop < 0) return
  addPartMesh(
    parent,
    slotId,
    createColumnCylinderGeometry({
      height,
      radiusBottom,
      radiusTop,
      radiusX,
      radiusZ,
      segments,
    }),
    position,
    rotation,
  )
}

function addMappedCone(
  parent: Group,
  slotId: ColumnSlotId,
  {
    height,
    position,
    radiusX,
    radiusZ = radiusX,
    rotation,
    segments = 6,
  }: {
    height: number
    position: VectorTuple
    radiusX: number
    radiusZ?: number
    rotation?: VectorTuple
    segments?: number
  },
) {
  if (height <= 0 || radiusX <= 0 || radiusZ <= 0) return
  addPartMesh(
    parent,
    slotId,
    createColumnCylinderGeometry({
      height,
      radiusBottom: 1,
      radiusTop: 0,
      radiusX,
      radiusZ,
      segments,
    }),
    position,
    rotation,
  )
}

function addMappedSphere(
  parent: Group,
  slotId: ColumnSlotId,
  {
    position,
    radius,
    segments = 10,
    verticalSegments = 8,
  }: {
    position: VectorTuple
    radius: number
    segments?: number
    verticalSegments?: number
  },
) {
  if (radius <= 0) return
  addPartMesh(
    parent,
    slotId,
    createColumnSphereGeometry(radius, segments, verticalSegments),
    position,
  )
}

function addMappedTorus(
  parent: Group,
  slotId: ColumnSlotId,
  {
    arc,
    position,
    ringRadius,
    rotation,
    scaleX,
    scaleY,
    scaleZ,
    tubeRadius,
  }: {
    arc?: number
    position: VectorTuple
    ringRadius: number
    rotation?: VectorTuple
    scaleX?: number
    scaleY?: number
    scaleZ?: number
    tubeRadius: number
  },
) {
  if (ringRadius <= 0 || tubeRadius <= 0) return
  addPartMesh(
    parent,
    slotId,
    createColumnTorusGeometry({
      arc,
      ringRadius,
      scaleX,
      scaleY,
      scaleZ,
      tubeRadius,
    }),
    position,
    rotation,
  )
}

function addSquareBlock(
  parent: Group,
  slotId: ColumnSlotId,
  edgeSoftness: number,
  {
    y,
    height,
    width,
    depth,
    softenEdges = true,
  }: {
    y: number
    height: number
    width: number
    depth: number
    softenEdges?: boolean
  },
) {
  addMappedBox(parent, slotId, edgeSoftness, {
    depth,
    height,
    position: [0, y + height / 2, 0],
    softenEdges,
    width,
  })
}

function addRoundBlock(
  parent: Group,
  slotId: ColumnSlotId,
  edgeSoftness: number,
  {
    y,
    height,
    radius,
    radiusX = 1,
    radiusZ = 1,
    segments = 32,
    x = 0,
    z = 0,
  }: {
    y: number
    height: number
    radius: number
    radiusX?: number
    radiusZ?: number
    segments?: number
    x?: number
    z?: number
  },
) {
  if (height <= 0 || radius <= 0) return
  const geometry = createColumnShaftGeometry(
    {
      crossSection: segments === 8 ? 'octagonal' : segments === 16 ? 'sixteen-sided' : 'round',
      radius,
      width: radius * 2,
      depth: radius * 2,
      shaftProfile: 'straight',
      shaftTaper: 0,
      shaftBulge: 0,
      shaftStartScale: 1,
      shaftEndScale: 1,
      shaftSegmentCount: 1,
      shaftTwistStep: 0,
      shaftCornerRadius: 0,
      edgeSoftness: edgeSoftness / Math.max(1, radiusX, radiusZ),
      fluteCount: 0,
      fluteWidth: 0.02,
      fluteDepth: 0,
      shaftDetail: 'none',
    },
    height,
  )
  geometry.scale(radiusX, 1, radiusZ)
  const uv = geometry.getAttribute('uv')
  const circumferenceRatio = Math.sqrt((radiusX ** 2 + radiusZ ** 2) / 2)
  const positions = geometry.getAttribute('position')
  const normals = geometry.getAttribute('normal')
  for (let i = 0; i < uv.count; i++) {
    if (Math.abs(normals.getY(i)) > 0.99) uv.setXY(i, positions.getX(i), positions.getZ(i))
    else uv.setX(i, uv.getX(i) * circumferenceRatio)
  }
  geometry.setAttribute('uv2', uv.clone())
  addPartMesh(parent, slotId, geometry, [x, y, z])
}

function addOvalBlock(
  parent: Group,
  slotId: ColumnSlotId,
  edgeSoftness: number,
  {
    y,
    height,
    width,
    depth,
    segments = 32,
  }: {
    y: number
    height: number
    width: number
    depth: number
    segments?: number
  },
) {
  const radius = Math.min(width, depth) / 2
  if (radius <= 0) return
  addRoundBlock(parent, slotId, edgeSoftness, {
    y,
    height,
    radius,
    radiusX: width / (radius * 2),
    radiusZ: depth / (radius * 2),
    segments,
  })
}

function addColumnBlock(
  parent: Group,
  slotId: ColumnSlotId,
  edgeSoftness: number,
  node: ColumnNode,
  y: number,
  height: number,
  scale = 1,
) {
  if (height <= 0) return
  if (node.crossSection === 'square' || node.crossSection === 'rectangular') {
    addSquareBlock(parent, slotId, edgeSoftness, {
      depth: node.depth * scale,
      height,
      width: node.width * scale,
      y,
    })
    return
  }
  addRoundBlock(parent, slotId, edgeSoftness, {
    height,
    radius: node.radius * scale,
    segments: getSegments(node),
    y,
  })
}

function addSupportFrame(root: Group, node: ColumnNode, edgeSoftness: number) {
  const slotId: ColumnSlotId = 'frame'
  const height = Math.max(0.2, node.height)
  const braceWidth = Math.max(0.04, node.braceWidth ?? node.width)
  const braceDepth = Math.max(0.04, node.braceDepth ?? node.depth)
  const plateHeight = Math.max(0.035, Math.min(0.08, braceWidth * 0.45))
  const plateWidth = braceWidth * 1.9
  const plateDepth = braceDepth * 1.75
  const platesEnabled = node.bracePlateEnabled ?? true

  if (node.supportStyle === 'a-frame') {
    const bottomSpread = Math.max(0.2, node.braceBottomSpread ?? Math.max(node.width * 3, 1.2))
    const topSpread = clamp(node.braceTopSpread ?? 0.12, 0, bottomSpread)
    const leftBottom: VectorTuple = [-bottomSpread / 2, 0, 0]
    const rightBottom: VectorTuple = [bottomSpread / 2, 0, 0]
    const leftTop: VectorTuple = [-topSpread / 2, height, 0]
    const rightTop: VectorTuple = [topSpread / 2, height, 0]
    const topPlateWidth = Math.max(topSpread + braceWidth * 1.9, braceWidth * 2.2)

    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: leftTop,
      start: leftBottom,
      width: braceWidth,
    })
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: rightTop,
      start: rightBottom,
      width: braceWidth,
    })
    if (platesEnabled) {
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [leftBottom[0], plateHeight / 2, leftBottom[2]],
        width: plateWidth,
      })
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [rightBottom[0], plateHeight / 2, rightBottom[2]],
        width: plateWidth,
      })
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [0, height - plateHeight / 2, 0],
        width: topPlateWidth,
      })
    }
    return
  }

  if (node.supportStyle === 'y-frame') {
    const topSpread = Math.max(0.2, node.braceTopSpread ?? 0.9)
    const splitY = height * 0.56
    const foot: VectorTuple = [0, 0, 0]
    const split: VectorTuple = [0, splitY, 0]
    const leftTop: VectorTuple = [-topSpread / 2, height, 0]
    const rightTop: VectorTuple = [topSpread / 2, height, 0]
    const topPlateWidth = topSpread + braceWidth * 1.9

    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: split,
      start: foot,
      width: braceWidth,
    })
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: leftTop,
      start: split,
      width: braceWidth,
    })
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: rightTop,
      start: split,
      width: braceWidth,
    })
    if (platesEnabled) {
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [foot[0], plateHeight / 2, foot[2]],
        width: plateWidth,
      })
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [0, height - plateHeight / 2, 0],
        width: topPlateWidth,
      })
    }
    return
  }

  if (node.supportStyle === 'v-frame') {
    const topSpread = Math.max(0.2, node.braceTopSpread ?? 1)
    const foot: VectorTuple = [0, 0, 0]
    const leftTop: VectorTuple = [-topSpread / 2, height, 0]
    const rightTop: VectorTuple = [topSpread / 2, height, 0]
    const topPlateWidth = topSpread + braceWidth * 1.9

    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: leftTop,
      start: foot,
      width: braceWidth,
    })
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: rightTop,
      start: foot,
      width: braceWidth,
    })
    if (platesEnabled) {
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [foot[0], plateHeight / 2, foot[2]],
        width: plateWidth,
      })
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [0, height - plateHeight / 2, 0],
        width: topPlateWidth,
      })
    }
    return
  }

  if (node.supportStyle === 'x-brace') {
    const bottomSpread = Math.max(0.2, node.braceBottomSpread ?? 1)
    const topSpread = Math.max(0.2, node.braceTopSpread ?? 1)
    const leftBottom: VectorTuple = [-bottomSpread / 2, 0, 0]
    const rightBottom: VectorTuple = [bottomSpread / 2, 0, 0]
    const leftTop: VectorTuple = [-topSpread / 2, height, 0]
    const rightTop: VectorTuple = [topSpread / 2, height, 0]

    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: rightTop,
      start: leftBottom,
      width: braceWidth,
    })
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: leftTop,
      start: rightBottom,
      width: braceWidth,
    })
    if (platesEnabled) {
      for (const foot of [leftBottom, rightBottom]) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: plateDepth,
          height: plateHeight,
          position: [foot[0], plateHeight / 2, foot[2]],
          width: plateWidth,
        })
      }
      for (const top of [leftTop, rightTop]) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: plateDepth,
          height: plateHeight,
          position: [top[0], height - plateHeight / 2, top[2]],
          width: plateWidth,
        })
      }
    }
    return
  }

  if (node.supportStyle === 'k-brace') {
    const spread = Math.max(0.2, Math.max(node.braceBottomSpread ?? 1, node.braceTopSpread ?? 1))
    const leftBottom: VectorTuple = [-spread / 2, 0, 0]
    const leftTop: VectorTuple = [-spread / 2, height, 0]
    const centerBottom: VectorTuple = [0, 0, 0]
    const centerMiddle: VectorTuple = [0, height / 2, 0]
    const centerTop: VectorTuple = [0, height, 0]

    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: centerTop,
      start: centerBottom,
      width: braceWidth,
    })
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: centerMiddle,
      start: leftBottom,
      width: braceWidth,
    })
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: centerMiddle,
      start: leftTop,
      width: braceWidth,
    })
    if (platesEnabled) {
      for (const foot of [leftBottom, centerBottom]) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: plateDepth,
          height: plateHeight,
          position: [foot[0], plateHeight / 2, foot[2]],
          width: plateWidth,
        })
      }
      for (const top of [leftTop, centerTop]) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: plateDepth,
          height: plateHeight,
          position: [top[0], height - plateHeight / 2, top[2]],
          width: plateWidth,
        })
      }
    }
    return
  }

  if (node.supportStyle === 'single-strut') {
    const spread = Math.max(0.2, Math.max(node.braceBottomSpread ?? 1, node.braceTopSpread ?? 1))
    const bottom: VectorTuple = [-spread / 2, 0, 0]
    const top: VectorTuple = [spread / 2, height, 0]

    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: top,
      start: bottom,
      width: braceWidth,
    })
    if (platesEnabled) {
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [bottom[0], plateHeight / 2, bottom[2]],
        width: plateWidth,
      })
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [top[0], height - plateHeight / 2, top[2]],
        width: plateWidth,
      })
    }
    return
  }

  if (node.supportStyle === 'tripod') {
    const width = Math.max(0.2, node.braceBottomSpread ?? 1.1)
    const depth = Math.max(0.2, node.braceTopSpread ?? 1.1)
    const top: VectorTuple = [0, height, 0]
    const feet: VectorTuple[] = [
      [0, 0, -depth / 2],
      [-width / 2, 0, depth / 2],
      [width / 2, 0, depth / 2],
    ]
    for (const foot of feet) {
      addFlatEndedBeam(root, slotId, {
        depth: braceDepth,
        end: top,
        start: foot,
        width: braceWidth,
      })
    }
    if (platesEnabled) {
      for (const foot of feet) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: plateDepth,
          height: plateHeight,
          position: [foot[0], plateHeight / 2, foot[2]],
          width: plateWidth,
        })
      }
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [0, height - plateHeight / 2, 0],
        width: plateWidth,
      })
    }
    return
  }

  if (node.supportStyle === 'trestle') {
    const width = Math.max(0.2, node.braceBottomSpread ?? 1.2)
    const depth = Math.max(0.2, node.braceTopSpread ?? 1)
    const zPositions = [-depth / 2, depth / 2]
    const topPoints: VectorTuple[] = zPositions.map((z) => [0, height, z])
    const footPoints: VectorTuple[] = zPositions.flatMap((z) => [
      [-width / 2, 0, z] as VectorTuple,
      [width / 2, 0, z] as VectorTuple,
    ])
    for (let index = 0; index < zPositions.length; index++) {
      const z = zPositions[index]!
      const leftBottom: VectorTuple = [-width / 2, 0, z]
      const rightBottom: VectorTuple = [width / 2, 0, z]
      const top = topPoints[index]!
      addFlatEndedBeam(root, slotId, {
        depth: braceDepth,
        end: top,
        start: leftBottom,
        width: braceWidth,
      })
      addFlatEndedBeam(root, slotId, {
        depth: braceDepth,
        end: top,
        start: rightBottom,
        width: braceWidth,
      })
    }
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: topPoints[1]!,
      start: topPoints[0]!,
      width: braceWidth,
    })
    if (platesEnabled) {
      for (const foot of footPoints) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: plateDepth,
          height: plateHeight,
          position: [foot[0], plateHeight / 2, foot[2]],
          width: plateWidth,
        })
      }
      for (const top of topPoints) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: plateDepth,
          height: plateHeight,
          position: [top[0], height - plateHeight / 2, top[2]],
          width: plateWidth,
        })
      }
    }
    return
  }

  if (node.supportStyle === 'portal-frame') {
    const width = Math.max(0.2, node.braceBottomSpread ?? 1.4)
    const leftBottom: VectorTuple = [-width / 2, 0, 0]
    const rightBottom: VectorTuple = [width / 2, 0, 0]
    const leftTop: VectorTuple = [-width / 2, height, 0]
    const rightTop: VectorTuple = [width / 2, height, 0]

    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: leftTop,
      start: leftBottom,
      width: braceWidth,
    })
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: rightTop,
      start: rightBottom,
      width: braceWidth,
    })
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: rightTop,
      start: leftTop,
      width: braceWidth,
    })
    if (platesEnabled) {
      for (const foot of [leftBottom, rightBottom]) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: plateDepth,
          height: plateHeight,
          position: [foot[0], plateHeight / 2, foot[2]],
          width: plateWidth,
        })
      }
      for (const top of [leftTop, rightTop]) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: plateDepth,
          height: plateHeight,
          position: [top[0], height - plateHeight / 2, top[2]],
          width: plateWidth,
        })
      }
    }
    return
  }

  // box-frame
  const width = Math.max(0.2, node.braceBottomSpread ?? 1.4)
  const depth = Math.max(0.2, node.braceTopSpread ?? 1)
  const corners: VectorTuple[] = [
    [-width / 2, 0, -depth / 2],
    [width / 2, 0, -depth / 2],
    [width / 2, 0, depth / 2],
    [-width / 2, 0, depth / 2],
  ]
  const topCorners = corners.map(([x, _y, z]) => [x, height, z] as VectorTuple)
  for (let index = 0; index < corners.length; index++) {
    const corner = corners[index]!
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: topCorners[index]!,
      start: corner,
      width: braceWidth,
    })
  }
  for (let index = 0; index < topCorners.length; index++) {
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: topCorners[(index + 1) % topCorners.length]!,
      start: topCorners[index]!,
      width: braceWidth,
    })
  }
  for (let index = 0; index < corners.length; index++) {
    addFlatEndedBeam(root, slotId, {
      depth: braceDepth,
      end: corners[(index + 1) % corners.length]!,
      start: corners[index]!,
      width: braceWidth,
    })
  }
  if (platesEnabled) {
    for (const corner of corners) {
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [corner[0], plateHeight / 2, corner[2]],
        width: plateWidth,
      })
    }
    for (const corner of topCorners) {
      addMappedBox(root, slotId, edgeSoftness, {
        depth: plateDepth,
        height: plateHeight,
        position: [corner[0], height - plateHeight / 2, corner[2]],
        width: plateWidth,
      })
    }
  }
}

function addBase(root: Group, node: ColumnNode, height: number, edgeSoftness: number) {
  if (height <= 0) return
  const slotId: ColumnSlotId = 'base'
  const baseStyle = node.baseStyle ?? 'round-rings'
  const widthScale = node.baseWidthScale ?? 1.24
  const depthScale = node.baseDepthScale ?? widthScale

  if (baseStyle !== 'none') {
    if (baseStyle === 'simple-square') {
      addSquareBlock(root, slotId, edgeSoftness, {
        depth: node.depth * depthScale,
        height,
        width: node.width * widthScale,
        y: 0,
      })
    } else if (baseStyle === 'square-plinth') {
      addSquareBlock(root, slotId, edgeSoftness, {
        depth: node.depth * depthScale,
        height: height * 0.35,
        width: node.width * widthScale,
        y: 0,
      })
      addSquareBlock(root, slotId, edgeSoftness, {
        depth: node.depth * Math.max(0.9, depthScale * 0.84),
        height: height * 0.65,
        width: node.width * Math.max(0.9, widthScale * 0.84),
        y: height * 0.35,
      })
    } else if (baseStyle === 'stepped-square') {
      const tierCount = Math.max(3, node.baseTierCount ?? 3)
      const tierHeight = height / tierCount
      const stepSpread = node.baseStepSpread ?? 0.42
      for (let index = 0; index < tierCount; index++) {
        const t = index / Math.max(1, tierCount - 1)
        addSquareBlock(root, slotId, edgeSoftness, {
          depth: node.depth * Math.max(0.5, depthScale - t * stepSpread),
          height: tierHeight,
          width: node.width * Math.max(0.5, widthScale - t * stepSpread),
          y: index * tierHeight,
        })
      }
    } else if (baseStyle === 'round-rings') {
      const baseWidth = node.width * widthScale
      const baseDepth = node.depth * depthScale
      const plinthRatio = Math.min(0.7, Math.max(0.2, node.basePlinthHeightRatio ?? 0.44))
      const plinthHeight = height * plinthRatio
      const roundedHeight = height - plinthHeight
      const bandHeight = roundedHeight * 0.57
      const neckHeight = roundedHeight - bandHeight
      const bandScale = node.baseRoundBandScale ?? 0.92
      const neckScale = node.baseNeckScale ?? 0.72
      addSquareBlock(root, slotId, edgeSoftness, {
        depth: baseDepth,
        height: plinthHeight,
        width: baseWidth,
        y: 0,
      })
      addOvalBlock(root, slotId, edgeSoftness, {
        depth: baseDepth * bandScale,
        height: bandHeight,
        segments: 32,
        width: baseWidth * bandScale,
        y: plinthHeight,
      })
      addOvalBlock(root, slotId, edgeSoftness, {
        depth: baseDepth * neckScale,
        height: neckHeight,
        segments: 32,
        width: baseWidth * neckScale,
        y: plinthHeight + bandHeight,
      })
    } else if (baseStyle === 'lotus' || baseStyle === 'ribbed-lotus') {
      const ribCount = node.baseRibCount ?? (baseStyle === 'ribbed-lotus' ? 24 : 14)
      const ribRadius = Math.max(0.01, node.width * 0.025)
      const baseRadius = Math.max(node.radius * widthScale, node.width * widthScale * 0.5)
      addSquareBlock(root, slotId, edgeSoftness, {
        depth: node.depth * 1.28,
        height: height * 0.22,
        width: node.width * 1.28,
        y: 0,
      })
      addRoundBlock(root, slotId, edgeSoftness, {
        height: height * 0.24,
        radius: baseRadius * 0.86,
        segments: 32,
        y: height * 0.22,
      })
      for (let index = 0; index < ribCount; index++) {
        const angle = (index / ribCount) * Math.PI * 2
        addMappedCylinder(root, slotId, {
          height: height * 0.38,
          position: [
            Math.cos(angle) * baseRadius * 0.86,
            height * 0.58,
            Math.sin(angle) * baseRadius * 0.86,
          ],
          radius: ribRadius,
          rotation: [0, -angle, 0],
          segments: 6,
        })
      }
      addRoundBlock(root, slotId, edgeSoftness, {
        height: height * 0.18,
        radius: baseRadius * 0.72,
        segments: 32,
        y: height * 0.82,
      })
    } else if (baseStyle === 'panelled-pedestal') {
      const inset = node.basePanelInset ?? 0.02
      addSquareBlock(root, slotId, edgeSoftness, {
        depth: node.depth * widthScale,
        height,
        width: node.width * widthScale,
        y: 0,
      })
      const panels: [number, number, number][] = [
        [0, node.depth * widthScale * 0.51, 0],
        [0, -node.depth * widthScale * 0.51, 0],
        [node.width * widthScale * 0.51, 0, Math.PI / 2],
        [-node.width * widthScale * 0.51, 0, Math.PI / 2],
      ]
      for (const [x, z, rotY] of panels) {
        addMappedBox(root, slotId, edgeSoftness, {
          depth: inset,
          height: height * 0.42,
          position: [x, height * 0.5, z],
          rotation: [0, rotY, 0],
          softenEdges: false,
          width: node.width * 0.36,
        })
      }
    } else {
      addColumnBlock(root, slotId, edgeSoftness, node, 0, height, 1.12)
    }
  }

  // BaseCarvings
  const placement = node.carvingPlacement ?? 'capital'
  const carvingLevel = node.baseCarvingLevel ?? 0
  if (carvingLevel > 0 && (placement === 'base' || placement === 'all')) {
    const count = Math.max(8, carvingLevel * 8)
    const radius = Math.max(node.radius * 1.04, Math.max(node.width, node.depth) * 0.5)
    const y = height * 0.52
    for (let index = 0; index < count; index++) {
      const angle = (index / count) * Math.PI * 2
      addMappedCone(root, slotId, {
        height: height * 0.28,
        position: [Math.cos(angle) * radius, y, Math.sin(angle) * radius],
        radiusX: 0.014,
        radiusZ: 0.01,
        rotation: [0.36, -angle, 0],
        segments: 5,
      })
    }
  }
}

function addShaft(root: Group, node: ColumnNode, y: number, height: number, edgeSoftness: number) {
  if (height <= 0) return
  const slotId: ColumnSlotId = 'shaft'

  if (node.style === 'cluster') {
    const sideRadius = Math.max(0.04, node.radius * 0.36)
    const offset = Math.max(node.radius * 0.78, node.width * 0.22)
    addRoundBlock(root, slotId, edgeSoftness, {
      height,
      radius: node.radius * 0.62,
      segments: 24,
      y,
    })
    const offsets: [number, number][] = [
      [offset, 0],
      [-offset, 0],
      [0, offset],
      [0, -offset],
    ]
    for (const [x, z] of offsets) {
      addRoundBlock(root, slotId, edgeSoftness, {
        height,
        radius: sideRadius,
        segments: 16,
        x,
        y,
        z,
      })
    }
  } else {
    addPartMesh(root, slotId, createColumnShaftGeometry(node, height), [0, y, 0])
  }

  // ShaftDetails: bands, panels, spiral ribs
  addPartMesh(root, slotId, createColumnBandGeometry(node, height), [0, y, 0])
  addPartMesh(root, slotId, createColumnPanelGeometry(node, height), [0, y, 0])
  addPartMesh(root, slotId, createColumnSpiralGeometry(node, height), [0, y, 0])
}

function addCapital(
  root: Group,
  node: ColumnNode,
  y: number,
  height: number,
  edgeSoftness: number,
) {
  if (height <= 0) return
  const slotId: ColumnSlotId = 'capital'
  const blocks = columnCapitalBlocks(node, y, height)

  for (const block of blocks) {
    if (block.kind === 'box') {
      addSquareBlock(root, slotId, edgeSoftness, {
        y: block.y,
        height: block.height,
        width: block.width!,
        depth: block.depth!,
      })
    } else if (block.kind === 'oval') {
      addOvalBlock(root, slotId, edgeSoftness, {
        y: block.y,
        height: block.height,
        width: block.width!,
        depth: block.depth!,
      })
    } else if (block.kind === 'round') {
      addRoundBlock(root, slotId, edgeSoftness, {
        y: block.y,
        height: block.height,
        radius: block.radius!,
        segments: getSegments(node),
      })
    } else {
      addColumnBlock(root, slotId, edgeSoftness, node, block.y, block.height, block.scale)
    }
  }

  if (blocks.length > 0) {
    // Bracket pendants
    if (node.capitalStyle === 'south-indian-bracket' || node.capitalStyle === 'wood-bracket') {
      const pendantCount = node.pendantCount ?? 0
      const distance = Math.max(node.width, node.depth) * 0.56
      for (let index = 0; index < pendantCount; index++) {
        const angle = (index / Math.max(1, pendantCount)) * Math.PI * 2
        addMappedCone(root, slotId, {
          height: height * 0.28,
          position: [Math.cos(angle) * distance, y - height * 0.1, Math.sin(angle) * distance],
          radiusX: 0.035,
          rotation: [0, 0, 0],
          segments: 6,
        })
      }
    }

    // Volutes
    if (['volute', 'ionic-volute'].includes(node.capitalStyle ?? 'simple')) {
      const vy = y + height * 0.62
      const radius = node.voluteSize ?? Math.min(0.085, Math.max(0.04, node.width * 0.12))
      const vx = node.width * 0.46
      const vz = node.depth * 0.7
      const maxVolutes = Math.max(0, Math.min(node.voluteCount ?? 4, 8))
      const allVolutes: Array<{ position: VectorTuple; rotation: VectorTuple }> = [
        { position: [vx, vy, vz], rotation: [0, 0, 0] },
        { position: [-vx, vy, vz], rotation: [0, 0, 0] },
        { position: [vx, vy, -vz], rotation: [0, Math.PI, 0] },
        { position: [-vx, vy, -vz], rotation: [0, Math.PI, 0] },
        { position: [vz, vy, vx], rotation: [0, Math.PI / 2, 0] },
        { position: [vz, vy, -vx], rotation: [0, Math.PI / 2, 0] },
        { position: [-vz, vy, vx], rotation: [0, -Math.PI / 2, 0] },
        { position: [-vz, vy, -vx], rotation: [0, -Math.PI / 2, 0] },
      ]
      const volutes = allVolutes.slice(0, maxVolutes)
      for (const volute of volutes) {
        addMappedTorus(root, slotId, {
          position: volute.position,
          ringRadius: radius,
          rotation: volute.rotation,
          scaleZ: radius * 0.28,
          tubeRadius: radius * 0.18,
        })
      }
    }

    // LeafCarvings
    if (['leaf-carved', 'corinthian-leaf'].includes(node.capitalStyle ?? 'simple')) {
      const leafCount = node.leafCount ?? (node.crossSection === 'round' ? 18 : 12)
      const distance = Math.max(node.radius * 1.05, Math.max(node.width, node.depth) * 0.48)
      const rowCount = Math.max(0, Math.min(node.leafRows ?? 2, 4))
      for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
        const rowY = y + height * (0.3 + rowIndex * 0.16)
        const rowScale = 0.28 - rowIndex * 0.04
        const rowOffset = rowIndex % 2 === 0 ? 0 : Math.PI / leafCount
        for (let index = 0; index < leafCount; index++) {
          const angle = (index / leafCount) * Math.PI * 2 + rowOffset
          addMappedCone(root, slotId, {
            height: height * rowScale,
            position: [Math.cos(angle) * distance, rowY, Math.sin(angle) * distance],
            radiusX: 0.018,
            radiusZ: 0.01,
            rotation: [0.48, -angle, 0],
            segments: 6,
          })
        }
      }
    }
  }

  // CapitalCarvings
  const placement = node.carvingPlacement ?? 'capital'
  const carvingLevel = Math.max(node.carvingLevel ?? 0, node.capitalCarvingLevel ?? 0)
  const bandSetting = node.capitalBandCount ?? 0
  if ((carvingLevel <= 0 && bandSetting <= 0) || (placement !== 'capital' && placement !== 'all')) {
    return
  }

  const level = Math.min(Math.max(carvingLevel, bandSetting > 0 ? 1 : 0), 4)
  const bandHeight = Math.min(0.035, height / 8)
  const bandCount = Math.min(bandSetting > 0 ? bandSetting : level + 1, 16)
  const bands = Array.from({ length: bandCount }, (_, index) => {
    const t = (index + 1) / (bandCount + 1)
    return y + height * t - bandHeight / 2
  })

  if (node.crossSection === 'square' || node.crossSection === 'rectangular') {
    const dentilCount = Math.max(node.dentilCount ?? 0, level * 4, 4)
    const dentilHeight = Math.min(0.08, height * 0.28)
    const dentilDepth = Math.min(0.08, Math.min(node.width, node.depth) * 0.16)
    const dentilWidth = Math.max(0.025, node.width / (dentilCount * 1.75))
    const halfWidth = node.width * 0.56
    const halfDepth = node.depth * 0.56
    const dentilY = y + height * 0.28

    for (const bandY of bands) {
      addColumnBlock(root, slotId, edgeSoftness, node, bandY, bandHeight, 1.28)
    }
    for (let index = 0; index < dentilCount; index++) {
      const t = dentilCount === 1 ? 0.5 : index / (dentilCount - 1)
      const x = -halfWidth + t * halfWidth * 2
      addMappedBox(root, slotId, edgeSoftness, {
        depth: dentilDepth,
        height: dentilHeight,
        position: [x, dentilY, halfDepth],
        softenEdges: false,
        width: dentilWidth,
      })
      addMappedBox(root, slotId, edgeSoftness, {
        depth: dentilDepth,
        height: dentilHeight,
        position: [x, dentilY, -halfDepth],
        softenEdges: false,
        width: dentilWidth,
      })
    }
    for (let index = 0; index < dentilCount; index++) {
      const t = dentilCount === 1 ? 0.5 : index / (dentilCount - 1)
      const z = -halfDepth + t * halfDepth * 2
      addMappedBox(root, slotId, edgeSoftness, {
        depth: dentilWidth,
        height: dentilHeight,
        position: [halfWidth, dentilY, z],
        softenEdges: false,
        width: dentilDepth,
      })
      addMappedBox(root, slotId, edgeSoftness, {
        depth: dentilWidth,
        height: dentilHeight,
        position: [-halfWidth, dentilY, z],
        softenEdges: false,
        width: dentilDepth,
      })
    }
    return
  }

  const beadCount = Math.max(node.beadCount ?? 0, 8, level * 8)
  const beadRadius = Math.max(0.012, Math.min(0.03, node.radius * 0.12))
  const beadDistance = node.radius * 1.24
  const beadY = y + height * 0.24
  for (const bandY of bands) {
    addColumnBlock(root, slotId, edgeSoftness, node, bandY, bandHeight, 1.24)
  }
  for (let index = 0; index < beadCount; index++) {
    const angle = (index / beadCount) * Math.PI * 2
    addMappedSphere(root, slotId, {
      position: [Math.cos(angle) * beadDistance, beadY, Math.sin(angle) * beadDistance],
      radius: beadRadius,
    })
  }
}

export function columnMaterialSlots(node: ColumnNode): Map<string, MaterialSlotDescriptor> {
  const defaults: Record<ColumnSlotId, string> = {
    shaft: COLUMN_SHAFT_DEFAULT,
    base: COLUMN_BASE_DEFAULT,
    capital: COLUMN_CAPITAL_DEFAULT,
    frame: COLUMN_FRAME_DEFAULT,
  }
  const slots = new Map<string, MaterialSlotDescriptor>()
  for (const slotId of ['base', 'shaft', 'capital', 'frame'] as const) {
    const ownRef = node.slots?.[slotId]
    slots.set(slotId, {
      slotId,
      surfaceRole: 'wall',
      materialRef: ownRef,
      presetRef: node.materialPreset,
      material: node.material,
      defaultRef: defaults[slotId],
    })
  }
  return slots
}

/**
 * Pure pre-merge draft hierarchy of a column in column-local coordinates (used
 * by `buildPlainColumnGeometry` and parity tests). Caller owns transient
 * geometries inside the returned group.
 */
export function buildColumnDraft(node: ColumnNode): Group {
  const root = new Group()
  if (node.section) {
    addPartMesh(root, 'shaft', profileGeometry(node.section, node.height, false))
    return root
  }
  const edgeSoftness = node.edgeSoftness ?? 0.025

  if (node.supportStyle !== 'vertical') {
    addSupportFrame(root, node, edgeSoftness)
    return root
  }

  const layout = columnShaftLayout(node)
  addBase(root, node, layout.baseHeight, edgeSoftness)
  addShaft(root, node, layout.shaftY, layout.shaftHeight, edgeSoftness)
  addCapital(root, node, layout.baseHeight + layout.shaftHeight, layout.capitalHeight, edgeSoftness)
  return root
}

function classifyColumnMesh(mesh: Mesh): MergePlainPartSpec {
  const slotId = (mesh.userData.slotId as ColumnSlotId | undefined) ?? 'shaft'
  return {
    slotId,
    surfaceRole: 'wall',
    ifcRole: slotId,
    occluder: true,
  }
}

export function buildPlainColumnGeometry(
  input: PlainGeometryInput<ColumnNode>,
): PlainGeometryResult {
  const draft = buildColumnDraft(input.node)
  return mergePlainTree(draft, {
    builderId: 'column',
    builderVersion: 1,
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
    materialSlots: columnMaterialSlots(input.node),
    classifyMesh: classifyColumnMesh,
  })
}
