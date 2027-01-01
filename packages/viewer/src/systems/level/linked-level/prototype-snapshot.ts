import {
  type AnyNode,
  capabilityOf,
  enclosureOf,
  furnishingOf,
  getRegistryVersion,
  type LevelNode,
  sceneRegistry,
} from '@pascal-app/core'
import * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import { requiresNativeGroup } from '../../../engine/compiler/template-batch'
import { EMITTER_ATTRIBUTE } from '../../../lib/daylight/emitter-table'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../../lib/layers'
import { linkedSourceVersion } from '../../../lib/linked-visual'
import { opaqueShadowState } from '../../../lib/material-shadow'
import { runsForeignCallback } from '../../../lib/surface-depth'
import { compiledSurfaces } from '../compiled-surfaces'
import { enclosedFloorPlates, isInteriorDecor } from '../interior-cull/enclosing-rooms'
import { opaqueFloorMaterial } from '../interior-cull/floor-occlusion'
import { isBelowSlabFurnishing, isStaticFurnishing } from '../interior-cull/furnishings'
import { packedFloorDetail } from '../interior-cull/packed-floor-detail'
import { isEnvelopeProp } from '../interior-cull/storey-envelopes'
import { bufferVersion, PrototypeWatch } from '../linked-snapshot-watch'
import { observeBatchDraw } from '../observe-batch-draw'
import { nativeBatchSlots } from './native-batch-slots'
import { resourceId } from './resource-ids'
import { collectSlabFaces } from './slab-occlusion'
import type {
  CollectedDrawable,
  FurnitureCluster,
  PrototypeSnapshot,
  SlabFace,
  StructureDetail,
} from './types'

const DRAWABLE_LAYER_MASK = (1 << SCENE_LAYER) | (1 << SHADOW_ONLY_LAYER)

const _invProtoWorld = new THREE.Matrix4()
const _localMatrix = new THREE.Matrix4()

function drawableMaterialKey(material: THREE.Material | THREE.Material[]): string {
  return Array.isArray(material) ? material.map((m) => m?.uuid).join(',') : material.uuid
}

export function collectPrototypeSnapshot(
  protoObj: THREE.Object3D | undefined,
  compiledGroups: readonly THREE.Object3D[],
  prototypeBaseY: number,
  prototype: LevelNode,
  nodes: Readonly<Record<string, AnyNode>>,
): PrototypeSnapshot {
  if (protoObj) {
    protoObj.updateWorldMatrix(true, true, true)
    _invProtoWorld.copy(protoObj.matrixWorld).invert()
  } else {
    _invProtoWorld.makeTranslation(0, -prototypeBaseY, 0)
  }

  const sources: PrototypeSnapshot['sources'] = []
  const visualBounds = new THREE.Box3()
  const drawables: CollectedDrawable[] = []
  const faces: SlabFace[] = []
  const parts: string[] = []
  const watch = new PrototypeWatch()
  const { watched, checks } = watch
  const groupMaterials = new Set<THREE.Material>()
  const sourceNodes = new Map<string, AnyNode | undefined>([[prototype.id, prototype]])
  // Cluster only draws with the same owners. One visible gallery, an
  // oversized bed or a selected chair must not reopen an entire storey.
  const registryVersion = getRegistryVersion()
  const furniture = new Map<string, FurnitureCluster>()
  const enclosedFloorPlatesAvailable = prototype.children.some((id) => {
    const node = nodes[id]
    const enc = node ? enclosureOf(node, nodes) : null
    return enc?.part === 'floor' || enc?.part === 'ceiling'
  })
  const building = prototype.parentId && sceneRegistry.nodes.get(prototype.parentId)
  const indoorKey = (ids: string[]) => {
    if (
      !building ||
      !ids.length ||
      !ids.every((id) => isEnvelopeProp(nodes[id], prototype.id, nodes))
    )
      return
    const key = JSON.stringify(['indoor', ...ids])
    if (!furniture.has(key)) {
      for (const id of ids) sourceNodes.set(id, nodes[id])
      furniture.set(key, {
        ids: new Set(ids),
        indoor: true,
        zoned: true,
        radius: 0,
        bounds: new THREE.Box3(),
      })
    }
    return key
  }
  const classify = (ids: string[], allowUnzoned = true) => {
    const indoor = indoorKey(ids)
    if (indoor) return indoor
    const key = JSON.stringify(ids)
    const known = furniture.get(key)
    if (known) return allowUnzoned || known.zoned || known.belowOnly ? key : undefined
    let radius = 0
    let zoned = true
    let floorOnly = false
    let belowOnly = false
    for (const id of ids) {
      const node = nodes[id]
      sourceNodes.set(id, node)
      const dimensions = node && furnishingOf(node)?.size
      if (!dimensions) return
      const enclosed = isInteriorDecor(node, prototype.id, nodes)
      const size = Math.hypot(...dimensions) / 2
      if (
        (!enclosed &&
          !(allowUnzoned && isInteriorDecor(node, prototype.id, nodes, { allowUnzoned }))) ||
        !(size > 0 && size <= (enclosed ? 2.5 : 1.05))
      ) {
        if (!enclosedFloorPlatesAvailable || !isBelowSlabFurnishing(node, prototype.id, nodes))
          return
        belowOnly ||= !isStaticFurnishing(node, prototype.id, nodes)
        floorOnly = true
      }
      zoned &&= enclosed
      radius = Math.max(radius, size)
    }
    furniture.set(key, {
      ids: new Set(ids),
      radius,
      zoned,
      floorOnly,
      belowOnly,
      bounds: new THREE.Box3(),
    })
    return key
  }
  for (const id of prototype.children) {
    const node = nodes[id]
    if (node && enclosureOf(node, nodes)) sourceNodes.set(id, node)
  }
  const walk = (obj: THREE.Object3D, ignoreSelfVisibility: boolean, owner = '', moving = false) => {
    // The local batch covers the prototype only. Each physical floor's
    // LinkedVisual already selects and draws its own representation.
    if (obj.userData?.linkedLevelProxy || obj.userData?.linkedVisualBatch) return
    if (
      obj instanceof CompilerStandIn ||
      obj.userData?.compilerStandIn ||
      obj.userData?.compilerProxy
    ) {
      return
    }
    const id = obj.userData.nodeId ?? obj.name
    if (typeof id === 'string' && id) sourceNodes.set(id, nodes[id])
    const nodeId = obj.userData.nodeId ?? (nodes[id] ? id : owner)
    const ownerNode = nodes[nodeId]
    const ownerEnclosure = ownerNode ? enclosureOf(ownerNode, nodes) : null
    // A door leaf is a rigid group. The pose watcher below invalidates
    // its placement on rotation, while the actual panel and pull stay static.
    const swing =
      obj instanceof THREE.Group &&
      Boolean(obj.userData.pascalSwingLeaf) &&
      ownerEnclosure?.part === 'opening' &&
      ownerEnclosure.portal === 'door'
    const dynamic = !!(
      moving ||
      (!swing && (obj.userData.pascalSwingLeaf || obj.userData.dynamicPart)) ||
      obj.userData.pascalFenceGateLeaf ||
      obj.userData.excludeFromCapture ||
      'isClippingGroup' in obj ||
      'isLOD' in obj ||
      ('isGroup' in obj && obj.renderOrder !== 0)
    )
    const pose = watch.pose(obj, ignoreSelfVisibility)
    if (!ignoreSelfVisibility && !obj.visible) return

    const source = pose.source
    if (source) {
      const matrix = _invProtoWorld.clone().multiply(obj.matrixWorld)
      const base = watch.mask(obj)
      if (!(base & DRAWABLE_LAYER_MASK)) return
      const bounds = source.bounds.clone().applyMatrix4(matrix)
      const owners = [source.templateNodeId ?? nodeId]
      const furnitureKey = dynamic ? indoorKey(owners) : classify(owners, false)
      visualBounds.union(bounds)
      if (furnitureKey) furniture.get(furnitureKey)!.bounds.union(bounds)
      sources.push({ key: obj.uuid, source, matrix, furnitureKey })
      parts.push(
        obj.uuid,
        String(linkedSourceVersion(source)),
        String(furnitureKey),
        matrix.elements.join(','),
      )
      return
    }
    // A linked visual owns its own tier children. Only traversed child lists affect the template.
    watch.children(obj)
    const mesh = obj as THREE.Mesh
    if (mesh.isMesh && mesh.geometry && mesh.material) {
      const baseMask = watch.mask(mesh)
      if ((baseMask & DRAWABLE_LAYER_MASK) !== 0) {
        _localMatrix.copy(_invProtoWorld).multiply(mesh.matrixWorld)
        const elems = _localMatrix.elements
        const isInstanced = Boolean((mesh as THREE.InstancedMesh).isInstancedMesh)
        const isBatched = Boolean((mesh as THREE.BatchedMesh).isBatchedMesh)
        const { geometry, material } = mesh
        const attributes = Object.entries(geometry.attributes)
        const index = geometry.index
        const groups = geometry.groups.map((group) => ({ ...group }))
        const { start, count: drawCount } = geometry.drawRange
        const palette = Array.isArray(material) ? [...material] : [material]
        const watchGroups = Array.isArray(material) && mesh.constructor === THREE.Mesh
        if (ownerEnclosure?.part === 'floor' || ownerEnclosure?.part === 'ceiling') {
          const opaque = palette.every(opaqueFloorMaterial)
          checks.push(() => palette.every(opaqueFloorMaterial) !== opaque)
        }
        const materialState = palette.map((m) => ({
          visible: m?.visible,
          transparent: m?.transparent,
          native: watchGroups && m && requiresNativeGroup(m),
          // A shader recompile alone does not change the linked draw or its depth.
          // Keep the version as a reason to recheck admission, outside the fingerprint.
          opaque: m && (opaqueShadowState(m) ?? m.version),
          transmission: (m as THREE.MeshPhysicalMaterial)?.transmission,
          backdrop: resourceId((m as THREE.Material & { backdropNode?: object })?.backdropNode),
          callback: resourceId(m?.onBeforeCompile),
          clipCount: m?.clippingPlanes?.length,
        }))
        const { before, after, depth, distance, frustumCulled } = watch.draw(mesh)
        if (!watched.has(geometry)) {
          watched.add(geometry)
          checks.push(() => {
            if (
              geometry.index !== index ||
              geometry.drawRange.start !== start ||
              geometry.drawRange.count !== drawCount ||
              geometry.groups.length !== groups.length
            )
              return true
            for (let i = 0; i < groups.length; i++) {
              const old = groups[i]!,
                next = geometry.groups[i]!
              if (
                old.start !== next.start ||
                old.count !== next.count ||
                old.materialIndex !== next.materialIndex
              )
                return true
            }
            let count = 0
            for (const key in geometry.attributes) {
              const pair = attributes[count++]
              if (!pair || pair[0] !== key || pair[1] !== geometry.attributes[key]) return true
            }
            return count !== attributes.length
          })
        }
        for (const [i, m] of palette.entries()) {
          if (!m || (watchGroups ? groupMaterials.has(m) : watched.has(m))) continue
          if (watchGroups) groupMaterials.add(m)
          watched.add(m)
          const state = materialState[i]!
          const version = m.version
          const backdrop = (m as THREE.Material & { backdropNode?: object }).backdropNode
          const callback = m.onBeforeCompile
          checks.push(
            () =>
              m.version !== version ||
              m.visible !== state.visible ||
              m.transparent !== state.transparent ||
              (watchGroups && requiresNativeGroup(m) !== state.native) ||
              (m as THREE.MeshPhysicalMaterial).transmission !== state.transmission ||
              (m as THREE.Material & { backdropNode?: object }).backdropNode !== backdrop ||
              m.onBeforeCompile !== callback ||
              m.clippingPlanes?.length !== state.clipCount,
          )
        }
        if (Array.isArray(material) && !watched.has(material)) {
          watched.add(material)
          checks.push(() => {
            if (material.length !== palette.length) return true
            for (let i = 0; i < palette.length; i++) if (material[i] !== palette[i]) return true
            return false
          })
        }
        // The prototype keeps its selection hitbox. Linked picks use the
        // visible template face ranges. Keep observing material visibility
        // and descend into the frame/leaf even when the root never draws.
        if (palette.every((m) => !m?.visible)) {
          for (const child of obj.children) walk(child, false, nodeId, dynamic)
          return
        }
        const versions = attributes.map(([key, attr]) => {
          // A packed lamp updates only this attribute. The linked draw reads
          // the same GPU buffer, and switch state cannot change bounds or hits.
          if (mesh.userData.nodeBatch && key === EMITTER_ATTRIBUTE) return resourceId(attr)
          watch.buffer(attr)
          return `${key}:${resourceId(attr)}:${bufferVersion(attr)}`
        })
        watch.buffer(index)
        const inst = mesh as THREE.InstancedMesh
        const batched = mesh as unknown as {
          _matricesTexture?: THREE.Texture
          _colorsTexture?: THREE.Texture
        }
        const matrices = isInstanced ? inst.instanceMatrix : batched._matricesTexture
        const colors = isInstanced ? inst.instanceColor : batched._colorsTexture
        const count = isBatched ? (mesh as THREE.BatchedMesh).instanceCount : inst.count
        // setGeometryIdAt does not bump the matrix or vertex buffer versions.
        // Visibility alone still flows through the live source slot gate.
        const slots = nativeBatchSlots(mesh)
        const geometryIds = slots?.map((slot) => slot.geometryIndex)
        if (geometryIds)
          checks.push(() => {
            const current = nativeBatchSlots(mesh)
            if (!current || current.length !== geometryIds.length) return true
            for (let i = 0; i < geometryIds.length; i++)
              if (current[i]!.geometryIndex !== geometryIds[i]) return true
            return false
          })
        if (isInstanced || isBatched) {
          watch.buffer(matrices)
          watch.buffer(colors)
          checks.push(
            () =>
              count !== (isBatched ? (mesh as THREE.BatchedMesh).instanceCount : inst.count) ||
              matrices !== (isInstanced ? inst.instanceMatrix : batched._matricesTexture) ||
              colors !== (isInstanced ? inst.instanceColor : batched._colorsTexture),
          )
        }
        const countVer = [
          count,
          geometryIds?.join(','),
          resourceId(matrices),
          matrices?.version,
          resourceId(colors),
          colors?.version,
        ].join(':')
        if (mesh.userData.nodeBatch) observeBatchDraw(mesh, checks, parts, resourceId)
        const ids = (mesh.userData.templateNodeIds ?? mesh.userData.nodeIds) as string[] | undefined
        const movingLeaf = dynamic || 'isSkinnedMesh' in mesh || mesh.morphTargetInfluences?.length
        const owners = ids?.length ? ids : [nodeId]
        const indoor = indoorKey(owners)
        const packed =
          movingLeaf || indoor ? undefined : packedFloorDetail(mesh, prototype.id, nodes)
        const furnitureKey =
          indoor ??
          (packed
            ? JSON.stringify(['packed', packed.belowOnly, packed.floorOnly, ...packed.ids])
            : movingLeaf || mesh.userData.nodeBatch
              ? undefined
              : classify(owners))
        if (mesh.userData.nodeBatch && ids) for (const id of ids) sourceNodes.set(id, nodes[id])
        if (packed && furnitureKey) {
          const cluster = furniture.get(furnitureKey)
          if (cluster) {
            cluster.bounds.union(packed.bounds)
            cluster.regions!.push(...packed.regions)
          } else
            furniture.set(furnitureKey, {
              ...packed,
              bounds: packed.bounds.clone(),
              regions: [...packed.regions],
              zoned: true,
            })
        } else if (furnitureKey) {
          const furnitureBounds = furniture.get(furnitureKey)!.bounds
          if (isInstanced || isBatched) {
            const instances = mesh as THREE.InstancedMesh | THREE.BatchedMesh
            if (!instances.boundingBox) instances.computeBoundingBox()
            if (instances.boundingBox)
              furnitureBounds.union(instances.boundingBox.clone().applyMatrix4(_localMatrix))
          } else {
            if (!geometry.boundingBox) geometry.computeBoundingBox()
            if (geometry.boundingBox)
              furnitureBounds.union(geometry.boundingBox.clone().applyMatrix4(_localMatrix))
          }
        }
        parts.push(
          JSON.stringify([
            nodeId,
            dynamic,
            nodes[nodeId]?.type,
            start,
            drawCount,
            groups,
            materialState,
            resourceId(before),
            resourceId(after),
            resourceId(depth),
            resourceId(distance),
          ]),
          `${mesh.uuid}|${mesh.geometry.uuid}:${versions.join(',')}:${resourceId(index)}:${index?.version}|${drawableMaterialKey(mesh.material)}|${baseMask}|${mesh.castShadow ? 1 : 0}${mesh.receiveShadow ? 1 : 0}|${mesh.renderOrder}|${frustumCulled}|${furnitureKey}|${countVer}|${elems.join(',')}`,
        )
        // Use the physical submitted vertices. An authored room polygon can
        // include an atrium opening, a clipped corner or an unbuilt floor.
        let detail: StructureDetail | undefined
        if (
          !isInstanced &&
          !isBatched &&
          !Array.isArray(material) &&
          !mesh.userData.compilerPage &&
          !mesh.userData.nodeBatch &&
          !geometry.userData.placeholder &&
          geometry.attributes.position?.itemSize === 3 &&
          baseMask & (1 << SCENE_LAYER) &&
          !('isSkinnedMesh' in mesh) &&
          !Object.keys(geometry.morphAttributes).length &&
          material.visible &&
          !('isShaderMaterial' in material) &&
          !runsForeignCallback(mesh) &&
          after === THREE.Object3D.prototype.onAfterRender &&
          material.onBeforeRender === THREE.Material.prototype.onBeforeRender &&
          !('displacementMap' in material && material.displacementMap) &&
          !('positionNode' in material && material.positionNode) &&
          !('vertexNode' in material && material.vertexNode) &&
          material.onBeforeCompile === THREE.Material.prototype.onBeforeCompile
        ) {
          if (
            ownerEnclosure?.part === 'floor' &&
            !dynamic &&
            mesh.userData.slotId !== 'glass' &&
            !mesh.userData.isGlass &&
            !mesh.userData.isOpeningGlass &&
            _localMatrix.determinant() > 0
          ) {
            collectSlabFaces(faces, geometry, material, _localMatrix)
          } else if (!mesh.castShadow && ownerNode && capabilityOf(ownerNode, 'cullableDetail')) {
            const { depthTest, depthFunc, polygonOffset } = material
            checks.push(
              () =>
                material.depthTest !== depthTest ||
                material.depthFunc !== depthFunc ||
                material.polygonOffset !== polygonOffset,
            )
            const bounds = new THREE.Box3().setFromBufferAttribute(
              geometry.attributes.position as THREE.BufferAttribute,
            )
            if (!bounds.isEmpty()) {
              bounds.applyMatrix4(_localMatrix).expandByScalar(0.01)
              const plates =
                !dynamic && opaqueFloorMaterial(material) && mesh.userData.slotId !== 'glass'
                  ? enclosedFloorPlates(bounds, prototype.id, nodes)
                  : undefined
              detail = { bounds, material, plates }
            }
          }
        }
        // A changed zone/plate or detail-culling capability invalidates the pooled gate.
        if (detail) parts.push(`detail:${detail.plates ? resourceId(detail.plates) : ''}`)
        drawables.push({
          detail,
          source: mesh,
          nodeId: nodeId || mesh.uuid,
          dynamic,
          baseMask,
          matrixElements: [...elems],
          furnitureKey,
        })
      }
    }

    for (const child of obj.children) {
      walk(child, false, nodeId, dynamic)
    }
  }

  if (protoObj) walk(protoObj, true)
  for (const compiled of compiledGroups) {
    compiled.updateWorldMatrix(true, true, true)
    walk(compiled, true)
  }
  // A page mixes nodes: the floors behind which a detail hides are read from the floor plates themselves.
  for (const id of prototype.children) {
    const child = nodes[id]
    const floor =
      child && enclosureOf(child, nodes)?.part === 'floor' && sceneRegistry.nodes.get(id)
    if (!(floor instanceof CompilerStandIn)) continue
    for (const { geometry, matrix, slotId, materials } of compiledSurfaces(floor)) {
      const [material] = materials
      if (!material || slotId === 'glass' || materials.some((other) => other !== material)) continue
      _localMatrix.multiplyMatrices(_invProtoWorld, matrix)
      if (_localMatrix.determinant() > 0) collectSlabFaces(faces, geometry, material, _localMatrix)
    }
  }

  // A loose item's authored pivot can be inside while its actual draw
  // reaches a second storey. Do not give that draw a distant Orbit gate.
  if (enclosedFloorPlatesAvailable) {
    for (const cluster of furniture.values()) {
      if (!cluster.regions && !enclosedFloorPlates(cluster.bounds, prototype.id, nodes))
        cluster.floorOnly = true
    }
  }

  watch.seal([protoObj, ...compiledGroups])
  return {
    watch,
    changed: () =>
      getRegistryVersion() !== registryVersion ||
      (!!prototype.parentId && building !== sceneRegistry.nodes.get(prototype.parentId)) ||
      watch.changed(),
    sourceNodesChanged(current) {
      for (const [id, node] of sourceNodes) if (current[id] !== node) return true
      return false
    },
    visualBounds,
    faces,
    furniture,
    sources,
    version: 0,
    registryVersion,
    fingerprint: `${registryVersion}@${parts.length}#${parts.join(';')}`,
    drawables,
  }
}
