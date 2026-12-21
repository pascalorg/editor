import type { GeometryContext, HedgeMesh, HedgeNode } from '@pascal-app/core'
import { BufferAttribute, BufferGeometry, DoubleSide, Group, Mesh } from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { recordHedgeBuild } from './ground-probe'
import { buildHedgeArrays, type HedgeArrays } from './hedge-arrays'
import {
  hedgeBarkMaterial,
  hedgeCardMaterial,
  hedgeMaterial,
  hedgePlainCardMaterial,
} from './material'

/**
 * A generator's arrays as a geometry: position, normal and colour, and where a plant's leaves are
 * cards, their atlas reading, with the body drawn as group 0 and the cards as group 1.
 */
export function hedgeBufferGeometry(data: HedgeMesh): BufferGeometry {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(data.position, 3))
  geometry.setAttribute('normal', new BufferAttribute(data.normal, 3))
  geometry.setAttribute('color', new BufferAttribute(data.color, 3))
  geometry.setIndex(new BufferAttribute(data.index, 1))
  if (data.uv) geometry.setAttribute('uv', new BufferAttribute(data.uv, 2))
  if (data.uv && !data.bark) {
    geometry.addGroup(0, data.bodyIndexCount, 0)
    geometry.addGroup(data.bodyIndexCount, data.index.length - data.bodyIndexCount, 1)
  }
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return geometry
}

let plain: MeshStandardNodeMaterial | undefined

/**
 * `def.geometry` for a hedge: its meshes in the Site's frame, standing on the ground its Site has
 * now. One mesh a chunk of a run, with the hedge material its leaves' finish takes.
 */
export function buildHedgeGeometry(
  hedge: HedgeNode,
  ctx?: Partial<GeometryContext>,
  _shading?: unknown,
  textures = true,
): Group {
  return assembleHedgeGeometry(buildHedgeArrays(hedge, ctx), hedge, ctx, _shading, textures)
}

/** `def.geometryOffThread.assemble`: a hedge's arrays as its meshes, in the finish shown now. */
export function assembleHedgeGeometry(
  arrays: HedgeArrays,
  hedge: HedgeNode,
  _ctx?: Partial<GeometryContext>,
  _shading?: unknown,
  textures = true,
): Group {
  const group = new Group()
  group.name = 'hedge-geometry'
  recordHedgeBuild(hedge, arrays.probe)
  // Rain and snow are drawn on the dry meshes, by the material each takes.
  const weather = hedge.weather ?? 'none'
  if (!textures)
    plain ??= new MeshStandardNodeMaterial({ color: '#b9c4ae', roughness: 0.95, side: DoubleSide })
  arrays.meshes.forEach((data, index) => {
    const material = data.bark
      ? textures
        ? hedgeBarkMaterial(weather)
        : (plain as MeshStandardNodeMaterial)
      : !textures
        ? data.uv
          ? [plain as MeshStandardNodeMaterial, hedgePlainCardMaterial('#b9c4ae')]
          : (plain as MeshStandardNodeMaterial)
        : data.uv
          ? [hedgeMaterial(undefined, weather), hedgeCardMaterial(data.roughness ?? 0.88, weather)]
          : hedgeMaterial(data.roughness, weather)
    const mesh = new Mesh(hedgeBufferGeometry(data), material)
    mesh.name = data.bark ? `hedge-trunks-${index}` : `hedge-body-${index}`
    mesh.castShadow = true
    mesh.receiveShadow = true
    mesh.userData.hedgeBodyIndexCount = data.bodyIndexCount
    group.add(mesh)
  })
  group.userData.hedge = { triangles: arrays.triangles, gen: 1 }
  return group
}
