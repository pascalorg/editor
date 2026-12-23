import { type GeometryContext, type PlantingNode, planPlanting } from '@pascal-app/core'
import {
  BufferGeometry,
  type Camera,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  type Material,
  Mesh,
  type Object3D,
  type Scene,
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
  PLANT_PREPASS,
  PLANT_PREPASS_PIXELS,
  plantDepthMaterial,
  plantMaterial,
  plantOverDepth,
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

function add(group: Object3D, name: string, geometry: BufferGeometry, material: Material) {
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
    // What puts a mesh back on its own material when the pre-pass has swapped it.
    const undress = new Map<Mesh, () => void>()
    const dress = (
      mesh: Mesh,
      data: PlantWriter,
      material: Material,
      atlas: 'plants' | 'seasons' | null,
    ) => {
      const levels = largestFirst(data.position, data.uv, data.index)
      const geometry = bufferGeometry({ ...data, index: levels.index })
      mesh.geometry = geometry
      if (PLANT_PREPASS && atlas) {
        // `?prepass`: near beds get a depth-only twin, drawn first, and shade over its depth;
        // far ones, where cards seldom stack, draw once as before. A child, so it shows and
        // hides with the mesh. The switch lands on the next frame, and either way is whole.
        const depth = new Mesh(geometry, plantDepthMaterial(atlas))
        depth.name = `${mesh.name}-depth`
        depth.renderOrder = -1
        depth.raycast = () => {}
        depth.visible = false
        drawBySize(depth, levels.counts)
        // Drawn just before the mesh, the twin checks what the mesh draws in this very pass:
        // a highlight copied from the over-depth material keeps it, while a pass that swaps in
        // its own material, such as the id capture, draws none of it.
        const sized = depth.onBeforeRender
        depth.onBeforeRender = function (this: Mesh, ...args) {
          sized.apply(this, args)
          if ((mesh.material as Material).depthWrite !== false) args[3].setDrawRange(0, 0)
        }
        mesh.add(depth)
        let over: Material | undefined
        undress.set(mesh, () => {
          if (mesh.material === over) mesh.material = material
        })
        let near = false
        drawBySize(mesh, levels.counts, (pixels, camera, scene) => {
          const drawn = mesh.material as Material
          // Only the view decides: shadow maps of every light draw with an override material,
          // and other materials, such as a selection highlight, belong to whoever set them.
          const ours = drawn === material || drawn === over
          const view =
            (camera as Camera & { isPerspectiveCamera?: boolean }).isPerspectiveCamera === true &&
            !(scene as Scene).overrideMaterial
          if (ours && view) {
            near = pixels >= PLANT_PREPASS_PIXELS * (near ? 0.8 : 1)
            over ??= plantOverDepth(material)
            mesh.material = near ? over : material
            depth.visible = near
          }
        })
      } else drawBySize(mesh, levels.counts)
    }
    // A chunk may have nothing for an atlas to draw, such as one of fallen leaves alone. The
    // first mesh it does have stands in for all of it when the textures cannot be had.
    const chunks = bedPlants(plan).map((chunk, index) => {
      const mount = (into: Mesh[], name: string, data: PlantWriter, material: Material) => {
        const mesh = add(group, `${name}-${index}`, new BufferGeometry(), material)
        dress(
          mesh,
          data,
          material,
          name === 'planting-plants' ? 'plants' : name === 'planting-season' ? 'seasons' : null,
        )
        mesh.visible = false
        into.push(mesh)
        return mesh
      }
      const { weather } = node
      return {
        plants: chunk.index.length
          ? mount(plants, 'planting-plants', chunk, plantMaterial('plants', weather))
          : undefined,
        seasonal:
          chunk.seasonal &&
          mount(seasonal, 'planting-season', chunk.seasonal, plantMaterial('seasons', weather)),
        snow: chunk.snow && mount(snow, 'planting-snow', chunk.snow, snowMaterial()),
      }
    })
    let plainer = false
    let ready = false
    /** Without its season's sprigs a bed stands in summer, whose sprigs are all in the main atlas. */
    const fallBackToSummer = () => {
      const mounted = [...plants, ...seasonal, ...snow]
      const home = mounted[0]?.parent
      if (plainer || !home) return
      const summer = bedPlants(planPlanting({ ...node, season: 'summer' }, ground, accept))
      plants.length = seasonal.length = snow.length = 0
      for (const mesh of mounted) mesh.visible = false
      for (const [index, chunk] of chunks.entries()) {
        const data = summer[index]
        // The mounted meshes are reused, each for whatever summer has to draw.
        const free: Mesh[] = [chunk.plants, chunk.seasonal, chunk.snow].filter(
          (mesh) => mesh !== undefined,
        )
        const redraw = (into: Mesh[], own: Mesh | undefined, next: PlantWriter, look: Material) => {
          let mesh = own && free.includes(own) ? own : free[0]
          if (mesh) free.splice(free.indexOf(mesh), 1)
          else {
            // One more beside the others, marked as they are, so whoever clears them clears it.
            mesh = add(home, `planting-summer-${index}`, new BufferGeometry(), look)
            Object.assign(mesh.userData, mounted[0]?.userData)
          }
          undress.get(mesh)?.()
          undress.delete(mesh)
          for (const twin of [...mesh.children]) mesh.remove(twin)
          mesh.geometry.dispose()
          if (mesh !== own) mesh.material = look
          dress(mesh, next, look, into === plants ? 'plants' : null)
          mesh.visible = ready
          into.push(mesh)
        }
        const { weather } = node
        if (data?.index.length) redraw(plants, chunk.plants, data, plantMaterial('plants', weather))
        if (data?.snow) redraw(snow, chunk.snow, data.snow, snowMaterial())
      }
    }
    const fallBack = () => {
      if (plainer) return
      plainer = true
      for (const mesh of [...plants, ...seasonal, ...snow]) mesh.visible = false
      // Both builders chunk the same plants alike. The mounted meshes stay, so the renderer still
      // owns and clears them; only what they draw changes. Litter alone has no untextured form.
      const bodies = buildPlanting(node, ground, accept).meshes.slice(plan.groundTriangles ? 1 : 0)
      for (const [index, body] of bodies.entries()) {
        const chunk = chunks[index]
        const mesh = chunk?.plants ?? chunk?.seasonal ?? chunk?.snow
        if (!mesh?.parent) continue
        mesh.geometry.dispose()
        mesh.geometry = hedgeBufferGeometry(body)
        mesh.material = hedgeMaterial()
        for (const twin of [...mesh.children]) mesh.remove(twin)
        mesh.visible = true
      }
    }
    const reveal = (meshes: Mesh[]) => {
      if (!plainer) for (const mesh of meshes) mesh.visible = true
    }
    onPlantAtlasSettled('plants', (state) => {
      if (state === 'failed') return fallBack()
      ready = true
      reveal([...plants, ...snow])
    })
    if (seasonal.length)
      onPlantAtlasSettled('seasons', (state) => {
        if (state === 'failed') fallBackToSummer()
        else reveal(seasonal)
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
