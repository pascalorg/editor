import type { SiteTerrainRoads } from '@pascal-app/core'
import { BufferGeometry, Float32BufferAttribute, Group, Mesh } from 'three'
import type { RoadCorridor } from './road-corridor'
import { paveTerrainRoads } from './terrain-road-asphalt'
import { layOutTerrainRoads } from './terrain-road-layout'
import { createRoadAsphaltMaterial, createSidewalkMaterial } from './terrain-road-materials'
import { pointSegDist, type TerrainRoadsOptions } from './terrain-road-network'
import { kerbTerrainRoads } from './terrain-road-sidewalks'

export interface BuiltTerrainRoads {
  group: Group
  roadCorridors: readonly RoadCorridor[]
  streetCount: number
  intersectionCount: number
  dispose: () => void
}

export function buildTerrainRoads(
  data: SiteTerrainRoads,
  parcelHeightM: (x: number, z: number) => number,
  sampleNormalWorld?: (x: number, z: number) => { x: number; y: number; z: number },
  options: TerrainRoadsOptions = {},
): BuiltTerrainRoads | null {
  const layout = layOutTerrainRoads(data, parcelHeightM, sampleNormalWorld, options)
  if (!layout) return null
  const { live, roadSegs, junctions } = layout
  const asphalt = paveTerrainRoads(layout)
  const sidewalks = kerbTerrainRoads(layout, asphalt.cornerJobs, options)

  const group = new Group()
  group.name = 'terrain-procedural-roads'
  const disposables: Array<{ dispose: () => void }> = []

  if (asphalt.indices.length > 0) {
    const roadGeo = new BufferGeometry()
    roadGeo.setAttribute('position', new Float32BufferAttribute(asphalt.positions, 3))
    roadGeo.setAttribute('normal', new Float32BufferAttribute(asphalt.normals, 3))
    roadGeo.setAttribute('uv', new Float32BufferAttribute(asphalt.uvs, 2))
    roadGeo.setAttribute('aRoadMeta', new Float32BufferAttribute(asphalt.meta, 4))
    roadGeo.setAttribute('aExtensionFade', new Float32BufferAttribute(asphalt.fades, 1))
    roadGeo.setAttribute('aCrossZone', new Float32BufferAttribute(asphalt.crossings, 4))
    roadGeo.setIndex(asphalt.indices)
    roadGeo.computeBoundingBox()
    roadGeo.computeBoundingSphere()

    const roadMat = createRoadAsphaltMaterial(
      live.some((r) => r.extension[0] > 0 || r.extension[1] > 0),
    )
    const roadMesh = new Mesh(roadGeo, roadMat)
    roadMesh.name = 'terrain-roads-asphalt'
    roadMesh.castShadow = options.castShadow ?? false
    roadMesh.receiveShadow = options.receiveShadow ?? true
    group.add(roadMesh)
    disposables.push(roadGeo, roadMat)
  }

  if (sidewalks.indices.length > 0) {
    const swGeo = new BufferGeometry()
    swGeo.setAttribute('position', new Float32BufferAttribute(sidewalks.positions, 3))
    swGeo.setAttribute('uv', new Float32BufferAttribute(sidewalks.uvs, 2))
    swGeo.setIndex(sidewalks.indices)
    swGeo.computeVertexNormals()
    swGeo.computeBoundingBox()
    swGeo.computeBoundingSphere()

    const swMat = createSidewalkMaterial()
    const swMesh = new Mesh(swGeo, swMat)
    swMesh.name = 'terrain-roads-sidewalks'
    swMesh.castShadow = options.castShadow ?? false
    swMesh.receiveShadow = options.receiveShadow ?? true
    group.add(swMesh)
    disposables.push(swGeo, swMat)
  }

  if (group.children.length === 0) {
    return null
  }

  return {
    group,
    roadCorridors: roadSegs,
    streetCount: live.length,
    intersectionCount: junctions.filter((j) => j.arms.length >= 3).length,
    dispose: () => {
      group.clear()
      for (const item of disposables) {
        item.dispose()
      }
    },
  }
}
export function distToTerrainRoadsM(x: number, z: number, data: SiteTerrainRoads): number {
  let minD = Number.POSITIVE_INFINITY
  for (const road of data.roads) {
    const hw = (road.widthM || 6) * 0.5
    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i]!
      const b = road.points[i + 1]!
      const d = pointSegDist(x, z, a[0], a[1], b[0], b[1]) - hw
      if (d < minD) minD = d
    }
  }
  return minD
}
