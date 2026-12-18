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
import {
  bedGroundMaterial,
  edgingMaterial,
  onPlantAtlasSettled,
  plantMaterial,
  snowMaterial,
} from './material'
import { drawBySize, largestFirst } from './plant-detail'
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
    // Leaf-shaped geometry needs no texture to read as plants.
    for (const [index, data] of buildPlanting(node, ground, accept).meshes.entries())
      add(group, `planting-body-${index}`, hedgeBufferGeometry(data), plain)
  } else if (plan.withinBudget) {
    const bed = bedGround(plan)
    if (node.ground !== 'none' && bed.ground.index.length)
      add(
        group,
        'planting-ground',
        bufferGeometry(bed.ground),
        bedGroundMaterial(node.ground, node.weather),
      ).castShadow = false
    if (node.edging !== 'none' && bed.edging.index.length)
      add(
        group,
        'planting-edging',
        bufferGeometry(bed.edging),
        edgingMaterial(node.edging, node.weather),
      )
    const plants: Mesh[] = []
    const seasonal: Mesh[] = []
    const snow: Mesh[] = []
    // A chunk may have nothing for an atlas to draw, such as one of fallen leaves alone. The
    // first mesh it does have stands in for all of it when the textures cannot be had.
    const standIns = bedPlants(plan).map((chunk, index) => {
      const mount = (into: Mesh[], name: string, data: PlantWriter, material: Material) => {
        const levels = largestFirst(data.position, data.uv, data.index)
        const geometry = bufferGeometry({ ...data, index: levels.index })
        const mesh = add(group, `${name}-${index}`, geometry, material)
        drawBySize(mesh, levels.counts)
        mesh.visible = false
        into.push(mesh)
        return mesh
      }
      const { weather } = node
      return [
        chunk.index.length
          ? mount(plants, 'planting-plants', chunk, plantMaterial('plants', weather))
          : undefined,
        chunk.seasonal &&
          mount(seasonal, 'planting-season', chunk.seasonal, plantMaterial('seasons', weather)),
        chunk.snow && mount(snow, 'planting-snow', chunk.snow, snowMaterial()),
      ].find((mesh) => mesh !== undefined)
    })
    let plainer = false
    const fallBack = () => {
      if (plainer) return
      plainer = true
      for (const mesh of [...plants, ...seasonal, ...snow]) mesh.visible = false
      // Both builders chunk the same plants alike. The mounted meshes stay, so the renderer still
      // owns and clears them; only what they draw changes. Litter alone has no untextured form.
      const bodies = buildPlanting(node, ground, accept).meshes.slice(plan.groundTriangles ? 1 : 0)
      for (const [index, body] of bodies.entries()) {
        const mesh = standIns[index]
        if (!mesh?.parent) continue
        mesh.geometry.dispose()
        mesh.geometry = hedgeBufferGeometry(body)
        mesh.material = hedgeMaterial()
        mesh.visible = true
      }
    }
    const reveal = (meshes: Mesh[]) => (state: 'ready' | 'failed') => {
      if (state === 'failed') fallBack()
      else if (!plainer) for (const mesh of meshes) mesh.visible = true
    }
    onPlantAtlasSettled('plants', reveal([...plants, ...snow]))
    if (seasonal.length) onPlantAtlasSettled('seasons', reveal(seasonal))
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
