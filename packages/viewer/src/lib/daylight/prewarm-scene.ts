import {
  BufferAttribute,
  BufferGeometry,
  InstancedMesh,
  type Layers,
  type Light,
  type Material,
  Mesh,
  type Object3D,
  type Scene,
} from 'three'
import type { ClippingGroup } from 'three/webgpu'
import { classifyMaterial, getAttrSpecs } from '../../engine/static-render-merge'
import { nativeDrawCount } from '../../engine/static-render-mesh-classify'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../layers'
import { getFarPomMaterial, isPomMaterial } from '../pbr-pom-variant'
import { heldReasons, modelLayerMask } from '../scene-visibility'
import type { DrawSource } from './prewarm-proxy'

/** The lights of a render of `scene` in Three's order, `spots` included whatever their state. */
export function sceneLights(scene: Scene, layers: Layers, spots: ReadonlySet<Object3D>): Light[] {
  const lights: Light[] = []
  const visit = (object: Object3D) => {
    if (!object.visible && !spots.has(object)) return
    if ((object as Light).isLight && object.layers.test(layers)) lights.push(object as Light)
    for (const child of object.children) visit(child)
  }
  visit(scene)
  return lights
}

export type SceneMesh = { mesh: Mesh; mask: number; clip: ClippingGroup | null }

/**
 * The layers that the pass draws `mesh` on once it is shown, or 0 when it never does: an overlay,
 * a mesh that a batch replaces, or one that only casts shadows.
 */
function drawnMask(mesh: Mesh, passMask: number): number {
  const { userData } = mesh
  const reasons = heldReasons(mesh)
  if (reasons?.has('batched')) return 0
  const mask = modelLayerMask(mesh)
  if (mask & passMask) return mask
  // The compiler and the linked storeys write the masks of their meshes without a hold.
  if (userData.compilerPage || (userData.linkedTemplate && mask !== 1 << SHADOW_ONLY_LAYER))
    return 1 << SCENE_LAYER
  return 0
}

/**
 * Every mesh the pass can draw, shown or not. It only reads: a stand-in of the compiler makes a
 * proxy for each of its parts when it is traversed, so the children are walked by hand and the
 * stand-ins left alone. What they stand for is drawn by the pages of their storey.
 */
export function* sceneMeshes(
  object: Object3D,
  passMask: number,
  clip: ClippingGroup | null = null,
): Generator<SceneMesh | null> {
  const { userData } = object
  if (userData.compilerProxy || userData.compilerStandIn) return
  let inner = clip
  if ((object as ClippingGroup).isClippingGroup && (object as ClippingGroup).enabled)
    inner = object as ClippingGroup
  if ((object as Mesh).isMesh && (object as Mesh).geometry) {
    const mask = drawnMask(object as Mesh, passMask)
    yield mask ? { mesh: object as Mesh, mask, clip } : null
  } else yield null
  for (const child of object.children) yield* sceneMeshes(child, passMask, inner)
}

function materialsOf({ geometry, material }: Mesh): Material[] {
  if (!Array.isArray(material)) return material ? [material] : []
  const used = geometry.groups.map(({ materialIndex }) => material[materialIndex ?? 0])
  return [...new Set(used)].filter((entry): entry is Material => !!entry)
}

/** Its program is about to change: the textures are still on their way. */
const isLoading = ({ userData }: Material) => Number(userData.pendingTextures) > 0

/** Null as long as a material of `mesh` is loading. */
export function meshDraws({ mesh, mask }: SceneMesh): DrawSource[] | null {
  const materials = materialsOf(mesh).filter(({ visible }) => visible)
  if (materials.some(isLoading)) return null
  return materials.map((material) => ({ object: mesh, geometry: mesh.geometry, material, mask }))
}

/** `StaticRenderScene` pools the meshes that share a geometry from this many vertices on. */
const POOL_MIN_VERTICES = 4096

/**
 * The other forms in which a draw reaches the pass, made when its storey is first shown: merged
 * with its neighbours or instanced with its copies, and each without parallax once it is far away.
 */
export class DerivedDraws {
  private readonly uses = new Map<string, { ids: Set<number>; copies: number }>()

  /** `baked`: the pass draws what `StaticRenderScene` makes of the scene. */
  of(source: DrawSource, baked: boolean): DrawSource[] {
    const forms = baked ? this.bakedForms(source) : []
    const { material } = source
    if (!isPomMaterial(material)) return forms
    // The one that `FarPomCuller` asks for on every frame that shows it.
    const far = getFarPomMaterial(material)
    return [...forms, ...[source, ...forms].map((draw) => ({ ...draw, material: far }))]
  }

  private bakedForms({ object, geometry, material, mask }: DrawSource): DrawSource[] {
    const { isInstancedMesh, isBatchedMesh, count, instanceColor } = object as InstancedMesh & {
      isBatchedMesh?: boolean
    }
    if (nativeDrawCount(object) || isBatchedMesh || instanceColor) return []
    if (classifyMaterial(material, true) !== 'ok') return []
    const forms: DrawSource[] = []
    const add = (form: Mesh) => {
      form.receiveShadow = object.receiveShadow
      form.castShadow = object.castShadow
      form.userData.staticBakedMesh = true
      forms.push({ object: form, geometry: form.geometry, material, mask })
    }
    const specs = getAttrSpecs(geometry)
    if (specs && classifyMaterial(material, false) === 'ok') {
      const layout = new BufferGeometry()
      for (const { name, itemSize } of specs)
        layout.setAttribute(name, new BufferAttribute(new Float32Array(3 * itemSize), itemSize))
      add(new Mesh(layout, material))
    }
    if (geometry.attributes.tangent) return forms
    const key = `${geometry.id}|${material.id}`
    const use = this.uses.get(key) ?? { ids: new Set(), copies: 0 }
    this.uses.set(key, use)
    if (!use.ids.has(object.id)) use.copies += isInstancedMesh ? Math.max(count, 1) : 1
    use.ids.add(object.id)
    const vertices = use.copies * (geometry.attributes.position?.count ?? 0)
    if (use.copies > 1 && vertices > POOL_MIN_VERTICES) {
      const pooled = new InstancedMesh(geometry, material, 1)
      if (object.matrixWorld.determinantAffine() < 0) pooled.matrixWorld.makeScale(-1, 1, 1)
      add(pooled)
    }
    return forms
  }
}
