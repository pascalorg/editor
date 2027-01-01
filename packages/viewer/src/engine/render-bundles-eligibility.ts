import {
  InstancedMesh,
  LessEqualDepth,
  Material,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NoBlending,
  NormalBlending,
  type Object3D,
  RGB_BPTC_SIGNED_Format,
  RGB_BPTC_UNSIGNED_Format,
  StaticDrawUsage,
  UnsignedByteType,
} from 'three'
import {
  MeshLambertNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  Renderer,
} from 'three/webgpu'
import { managedEmitter } from '../lib/daylight/emitter-table'
import { GRID_LAYER, OVERLAY_LAYER, SCENE_LAYER, ZONE_LAYER } from '../lib/layers'
import { hasVisibleRenderableChild } from '../lib/linked-visual'
import { isSurfaceFinish, runsForeignCallback } from '../lib/surface-depth'
import type { Item, List } from './render-bundles-types'

const NON_SCENE_LAYERS = (1 << OVERLAY_LAYER) | (1 << ZONE_LAYER) | (1 << GRID_LAYER)

export function eligible(
  { object, material, group, groupOrder, clippingContext }: Item,
  glass = false,
) {
  const mesh = object as InstancedMesh
  const height = (material as MeshPhysicalNodeMaterial).displacementMap
  return (
    (object.constructor === Mesh || object.constructor === InstancedMesh) &&
    (!!group || !hasVisibleRenderableChild(object)) &&
    (glass || (!groupOrder && !object.renderOrder)) &&
    (object.layers.mask & (1 << SCENE_LAYER)) !== 0 &&
    (object.layers.mask & NON_SCENE_LAYERS) === 0 &&
    !clippingContext.cacheKey &&
    !object.morphTargetInfluences &&
    (glass || (!object.userData.isGlass && !object.userData.isOpeningGlass)) &&
    !object.userData.isWaterReflector &&
    !object.userData.editorHighlight &&
    !object.userData.placeholder &&
    !object.userData.pendingTextures &&
    !object.geometry.userData.placeholder &&
    (glass || object.userData.slotId !== 'glass') &&
    object.userData.slotId !== 'water' &&
    !runsForeignCallback(object) &&
    // Without its callback a finish draws with the depth bias that another camera left on it.
    (!isSurfaceFinish(material) || object.onBeforeRender !== Mesh.prototype.onBeforeRender) &&
    object.onAfterRender === Mesh.prototype.onAfterRender &&
    (!mesh.isInstancedMesh ||
      (mesh.count > 0 &&
        !mesh.morphTexture &&
        // A usage hint does not imply motion. Member.check tracks every upload.
        mesh.count <= mesh.instanceMatrix.count &&
        (!mesh.instanceColor || mesh.instanceColor.usage === StaticDrawUsage))) &&
    (group
      ? object.constructor === Mesh &&
        Array.isArray(object.material) &&
        !managedEmitter(object) &&
        object.material[group.materialIndex ?? 0] === material &&
        group.count > 0 &&
        group.start >= 0 &&
        group.start % 3 === 0 &&
        group.count % 3 === 0 &&
        object.geometry.groups.includes(group) &&
        object.geometry.groups.indexOf(group) === object.geometry.groups.lastIndexOf(group)
      : object.material === material &&
        // A normalized height has a bounded local offset. Instance transforms
        // would require expanding every instance box separately. BC6H stores
        // floats even when a compressed texture has the default byte type.
        (!height ||
          (!mesh.isInstancedMesh &&
            height.type === UnsignedByteType &&
            height.format !== RGB_BPTC_SIGNED_Format &&
            height.format !== RGB_BPTC_UNSIGNED_Format))) &&
    !object.geometry.indirect &&
    object.geometry.attributes.position?.count &&
    object.geometry.drawRange.count > 0
  )
}

export function supportedMaterial(material: Material, glass: boolean) {
  const mat = material as MeshPhysicalNodeMaterial
  return (
    (material.constructor === MeshStandardMaterial ||
      material.constructor === MeshBasicMaterial ||
      material.constructor === MeshStandardNodeMaterial ||
      material.constructor === MeshPhysicalNodeMaterial ||
      material.constructor === MeshLambertNodeMaterial) &&
    mat.transparent === glass &&
    !mat.transmission &&
    !mat.transmissionNode &&
    !mat.alphaToCoverage &&
    !mat.alphaTestNode &&
    (glass || !mat.opacityNode) &&
    !mat.maskNode &&
    !mat.backdropNode &&
    !mat.backdropAlphaNode &&
    !mat.positionNode &&
    !mat.geometryNode &&
    !mat.vertexNode &&
    !mat.fragmentNode &&
    !mat.depthNode &&
    !mat.outputNode &&
    !mat.mrtNode &&
    (mat.isMeshStandardNodeMaterial ||
      (!mat.contextNode && !mat.lightsNode && !mat.receivedShadowNode && !mat.envNode)) &&
    !mat.receivedShadowPositionNode &&
    (glass || mat.opacity === 1) &&
    !mat.alphaHash &&
    !mat.alphaTest &&
    !mat.alphaMap &&
    // Displaced draws require a fresh source projection on every pass.
    (!mat.displacementMap ||
      (!!mat.displacementMap.image &&
        Number.isFinite(mat.displacementScale) &&
        Number.isFinite(mat.displacementBias))) &&
    (mat.blending === NoBlending || mat.blending === NormalBlending) &&
    mat.depthFunc === LessEqualDepth &&
    (glass || mat.depthWrite) &&
    mat.depthTest &&
    mat.colorWrite &&
    !mat.stencilWrite &&
    // A recording holds for one camera, and so does the depth bias of a finish.
    (!mat.polygonOffset || isSurfaceFinish(mat)) &&
    !mat.wireframe &&
    !mat.clippingPlanes &&
    !mat.userData.editorHighlight &&
    !mat.userData.pendingTextures &&
    (glass || (!mat.userData.isGlass && !mat.userData.isOpeningGlass)) &&
    !mat.userData.isWaterReflector &&
    !mat.userData.ringDitherFade &&
    !mat.userData.dynamicPart &&
    mat.userData.slotId !== 'water' &&
    !mat.userData.placeholder &&
    !mat.userData.__pomPlaceholder &&
    mat.onBeforeRender === Material.prototype.onBeforeRender &&
    mat.onBeforeCompile === Material.prototype.onBeforeCompile
  )
}

// Probe r187 dispatch without drawing. Ring fades can substitute a private material.
const drawProbe = {
  material: null as Material | null,
  _handleObjectFunction(_object: Object3D, material: Material) {
    this.material = material
  },
}
export function usesDrawVariant({ object, material, group, clippingContext }: Item, list: List) {
  // Installing the ring dispatch also replaces the inherited r187 key.
  if (
    MeshStandardMaterial.prototype.customProgramCacheKey ===
    Material.prototype.customProgramCacheKey
  )
    return false
  // Only individual item leaves can switch tiers without a material version bump.
  const data = object.userData
  if (
    data.compilerPage ||
    data.nodeBatch ||
    data.linkedLevelProxyChild ||
    data.linkedTemplate ||
    data.glbBatch ||
    material instanceof MeshBasicMaterial ||
    material instanceof MeshLambertNodeMaterial
  )
    return false
  Renderer.prototype.renderObject.call(
    drawProbe as unknown as Renderer,
    object,
    list.scene,
    list.camera,
    object.geometry,
    material,
    group ?? null,
    list.lightsNode,
    clippingContext,
  )
  const changed = drawProbe.material !== material
  drawProbe.material = null
  return changed
}
