import {
  type StairNode,
  type StairSegmentNode,
  stairStructureConstructionOf,
} from '@pascal-app/core'
import * as THREE from 'three'
import { stairBufferGeometry } from './buffer-geometry'
import { surfaceTransitionProfile } from './surface-transition'

const STAIR_TREAD_MATERIAL_INDEX = 0
const STAIR_SIDE_MATERIAL_INDEX = 1
export function buildStairTransitionGeometry(
  stair: StairNode,
  segment: StairSegmentNode | undefined,
  surface: Parameters<typeof surfaceTransitionProfile>[1] | undefined,
) {
  const length = segment?.length ?? 0
  const profile = surface ? surfaceTransitionProfile(stair, surface, length) : null
  const structureBody = stair.construction ? null : stairStructureConstructionOf(stair)
  const fillToFloor = structureBody
    ? structureBody.mode === 'solid'
    : (segment?.fillToFloor ?? stair.fillToFloor ?? true)
  const thickness = structureBody
    ? structureBody.treadThickness + structureBody.finishThickness
    : (segment?.thickness ?? stair.thickness ?? 0.25)
  const segmentHeight = segment?.height ?? 0
  if (!profile) return null
  const vertices: number[] = []
  const indices: number[] = []
  const top = stair.totalRise ?? 0
  const undersideOffset =
    segment?.segmentType === 'landing'
      ? thickness
      : thickness / Math.cos(Math.atan2(segmentHeight, length || 1))
  const bottom = fillToFloor ? 0 : top - undersideOffset
  for (const [x, boundary] of profile.samples) {
    vertices.push(
      x,
      top,
      length + profile.frontZ,
      x,
      top,
      length + boundary,
      x,
      bottom,
      length + profile.frontZ,
      x,
      bottom,
      length + boundary,
    )
  }
  for (let i = 0; i < profile.samples.length - 1; i++) {
    const a = i * 4,
      b = (i + 1) * 4
    indices.push(
      a,
      a + 1,
      b,
      b,
      a + 1,
      b + 1,
      a + 2,
      b + 2,
      a + 3,
      b + 2,
      b + 3,
      a + 3,
      a,
      b,
      a + 2,
      b,
      b + 2,
      a + 2,
      a + 1,
      a + 3,
      b + 1,
      b + 1,
      a + 3,
      b + 3,
    )
  }
  const last = (profile.samples.length - 1) * 4
  indices.push(0, 2, 1, 1, 2, 3, last, last + 1, last + 2, last + 1, last + 3, last + 2)
  const indexed = new THREE.BufferGeometry()
  indexed.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3))
  indexed.setIndex(indices)
  const result = indexed.toNonIndexed()
  indexed.dispose()
  result.computeVertexNormals()
  const position = result.getAttribute('position')
  const normals = result.getAttribute('normal')
  const uvs: number[] = []
  let currentMaterial = -1
  let groupStart = 0
  for (let i = 0; i < position.count; i += 3) {
    const nx = Math.abs(normals.getX(i))
    const ny = Math.abs(normals.getY(i))
    const nz = Math.abs(normals.getZ(i))
    const materialIndex =
      normals.getY(i) > 0.75 ? STAIR_TREAD_MATERIAL_INDEX : STAIR_SIDE_MATERIAL_INDEX
    if (materialIndex !== currentMaterial) {
      if (i > groupStart) result.addGroup(groupStart, i - groupStart, currentMaterial)
      groupStart = i
      currentMaterial = materialIndex
    }
    for (let vertex = i; vertex < i + 3; vertex++) {
      const x = position.getX(vertex),
        y = position.getY(vertex),
        z = position.getZ(vertex)
      if (ny >= nx && ny >= nz) uvs.push(x, z)
      else if (nx >= nz) uvs.push(z, y)
      else uvs.push(x, y)
    }
  }
  if (position.count > groupStart)
    result.addGroup(groupStart, position.count - groupStart, currentMaterial)
  result.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  result.setAttribute('uv2', new THREE.Float32BufferAttribute(uvs.slice(), 2))
  return stairBufferGeometry(result)
}
