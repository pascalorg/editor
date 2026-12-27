'use client'

import {
  getRoofModuleFaces,
  getRoofShapeRatios,
  getSegmentSlopeFrame,
  type RoofSegmentNode,
} from '@pascal-app/core'
import { EDITOR_LAYER } from '@pascal-app/editor'
import { useEffect, useMemo } from 'react'
import {
  BufferGeometry,
  DoubleSide,
  EdgesGeometry,
  Float32BufferAttribute,
  ShapeUtils,
  Vector2,
  Vector3,
} from 'three'

const GHOST_COLOR = '#818cf8'
const REFUSED_COLOR = '#ef4444'

/** A segment's faces as one thin shell, in its own frame: enough to read its form while it is drawn. */
export function buildRoofGhostGeometry(node: RoofSegmentNode) {
  const { activeRh, tanTheta } = getSegmentSlopeFrame(node)
  const faces = getRoofModuleFaces({
    type: node.roofType,
    w: node.width,
    d: node.depth,
    wh: node.wallHeight,
    rh: activeRh,
    baseY: 0,
    baseW: node.width,
    baseD: node.depth,
    tanTheta,
    insets: {},
    shapeRatios: getRoofShapeRatios(node),
    dutchTopRakeThickness: node.dutchTopRakeThickness,
    conicalStartAngle: node.conicalFullCircle ? 0 : node.conicalStartAngle,
    conicalSweepAngle: node.conicalFullCircle ? Math.PI * 2 : node.conicalSweepAngle,
  })
  const positions: number[] = []
  for (const face of faces) {
    if (face.length < 3) continue
    const origin = new Vector3(face[0]!.x, face[0]!.y, face[0]!.z)
    const normal = new Vector3()
    for (let i = 1; i + 1 < face.length && normal.lengthSq() < 1e-12; i++) {
      normal.crossVectors(
        new Vector3(face[i]!.x, face[i]!.y, face[i]!.z).sub(origin),
        new Vector3(face[i + 1]!.x, face[i + 1]!.y, face[i + 1]!.z).sub(origin),
      )
    }
    if (normal.lengthSq() < 1e-12) continue
    const axis =
      Math.abs(normal.y) >= Math.max(Math.abs(normal.x), Math.abs(normal.z))
        ? 'y'
        : Math.abs(normal.x) > Math.abs(normal.z)
          ? 'x'
          : 'z'
    const contour = face.map((v) => new Vector2(axis === 'x' ? v.y : v.x, axis === 'z' ? v.y : v.z))
    for (const triangle of ShapeUtils.triangulateShape(contour, [])) {
      for (const index of triangle) {
        const vertex = face[index]!
        positions.push(vertex.x, vertex.y, vertex.z)
      }
    }
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geometry.computeVertexNormals()
  return geometry
}

/** A segment being drawn, seen through the walls it lands on. */
export default function RoofSegmentPlacementPreview({
  node,
  invalid,
}: {
  node: RoofSegmentNode
  invalid?: boolean
}) {
  const ghost = useMemo(() => {
    const geometry = buildRoofGhostGeometry(node)
    return { geometry, edges: new EdgesGeometry(geometry, 10) }
  }, [node])
  useEffect(
    () => () => {
      ghost.geometry.dispose()
      ghost.edges.dispose()
    },
    [ghost],
  )
  const color = invalid ? REFUSED_COLOR : GHOST_COLOR
  return (
    <>
      <mesh geometry={ghost.geometry} layers={EDITOR_LAYER} raycast={() => null} renderOrder={1}>
        <meshBasicMaterial
          color={color}
          depthTest={false}
          depthWrite={false}
          opacity={0.16}
          side={DoubleSide}
          transparent
        />
      </mesh>
      <lineSegments
        geometry={ghost.edges}
        layers={EDITOR_LAYER}
        raycast={() => null}
        renderOrder={2}
      >
        <lineBasicMaterial
          color={color}
          depthTest={false}
          depthWrite={false}
          opacity={0.5}
          transparent
        />
      </lineSegments>
    </>
  )
}
