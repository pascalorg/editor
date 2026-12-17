import { type GeometryContext, type PlantingNode, planPlanting } from '@pascal-app/core'
import {
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  type Material,
  Mesh,
} from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { hedgeBufferGeometry } from '../hedge/geometry'
import { hedgeMaterial } from '../hedge/material'
import { bedGround, bedPlants } from './bed-meshes'
import { plantingContext } from './context'
import { bedGroundMaterial, edgingMaterial, onPlantAtlasFailure, plantMaterial } from './material'
import type { PlantWriter } from './plant-writer'
import { buildPlanting } from './planting-mesh'

let plain: MeshStandardNodeMaterial | undefined

function bufferGeometry(data: PlantWriter): BufferGeometry {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(data.position, 3))
  geometry.setAttribute('normal', new Float32BufferAttribute(data.normal, 3))
  geometry.setAttribute('color', new Float32BufferAttribute(data.color, 3))
  if (data.uv.length) geometry.setAttribute('uv', new Float32BufferAttribute(data.uv, 2))
  if (data.sway.length) geometry.setAttribute('plantSway', new Float32BufferAttribute(data.sway, 1))
  geometry.setIndex(data.index)
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return geometry
}

function add(group: Group, name: string, geometry: BufferGeometry, material: Material) {
  const mesh = new Mesh(geometry, material)
  mesh.name = name
  mesh.castShadow = true
  mesh.receiveShadow = true
  group.add(mesh)
  return mesh
}

/** Leaf-shaped geometry that needs no texture: the untextured view, and a missing atlas. */
function addUntextured(
  group: Group,
  input: ReturnType<typeof buildPlanting>,
  material: Material,
  plantsOnly = false,
) {
  const skip = plantsOnly && input.plan.groundTriangles > 0 ? 1 : 0
  for (const [index, data] of input.meshes.slice(skip).entries())
    add(group, `planting-body-${index}`, hedgeBufferGeometry(data), material)
}

/** A bed in Site metres: textured soil, its edging, and plants of atlas sprigs on real stems. */
export function buildPlantingGeometry(
  node: PlantingNode,
  ctx?: Partial<GeometryContext>,
  _shading?: unknown,
  textures = true,
): Group {
  const group = new Group()
  group.name = 'planting-geometry'
  const { ground, accept } = plantingContext(node, ctx)
  const plan = planPlanting(node, ground, accept)
  if (!textures) {
    plain ??= new MeshStandardNodeMaterial({ color: '#b9c4ae', roughness: 0.95, side: DoubleSide })
    addUntextured(group, buildPlanting(node, ground, accept), plain)
  } else if (plan.withinBudget) {
    const bed = bedGround(plan)
    if (node.ground !== 'none' && bed.ground.index.length)
      add(
        group,
        'planting-ground',
        bufferGeometry(bed.ground),
        bedGroundMaterial(node.ground),
      ).castShadow = false
    if (node.edging !== 'none' && bed.edging.index.length)
      add(group, 'planting-edging', bufferGeometry(bed.edging), edgingMaterial(node.edging))
    const plants = bedPlants(plan).map((data, index) =>
      add(group, `planting-plants-${index}`, bufferGeometry(data), plantMaterial()),
    )
    onPlantAtlasFailure(() => {
      // The renderer may have moved the meshes into its own group, or dropped them since.
      const parent = plants[0]?.parent
      if (!parent) return
      for (const mesh of plants) {
        mesh.removeFromParent()
        mesh.geometry.dispose()
      }
      const bodies = new Group()
      addUntextured(bodies, buildPlanting(node, ground, accept), hedgeMaterial(), true)
      parent.add(...bodies.children)
    })
  }
  group.userData.planting = {
    triangles: group.children.reduce(
      (sum, mesh) => sum + ((mesh as Mesh).geometry.getIndex()?.count ?? 0) / 3,
      0,
    ),
    gen: plan.gen,
    area: plan.area,
    plants: plan.placements.length,
    cover: plan.cover,
  }
  return group
}
