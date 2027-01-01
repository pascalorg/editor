import {
  type AnyNodeId,
  DEFAULT_WALL_THICKNESS,
  type DoorNode,
  doorOperator,
  getDoorOpeningSize,
  getDrawnNode,
  getLibraryMaterialsVersion,
  getOpeningWallPlacement,
  getWallThickness,
  isNativeWall,
  nodeRegistry,
  resolveOpeningFrameDepth,
  scriptedSize,
  useInteractive,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { disposeObject3DResources } from '../../lib/dispose-object3d'
import { liveFrameNodes } from '../../lib/element-group-transform'
import { registerMaterialCacheCleanup } from '../../lib/materials'
import { type PlainGeometryAppearance, plainGeometryToObject3D } from '../../lib/plain-geometry'
import { settleScriptedOpening } from '../../lib/scripted-opening'
import useViewer from '../../store/use-viewer'
import {
  buildOpeningCutoutGeometry,
  getOpeningCutoutProxyDepth,
} from '../wall/opening-cutout-geometry'
import {
  buildPlainDoorGeometry,
  createArchShape,
  createRoundedTopShape,
  getClampedArchHeight,
  getDoorTopRadii,
  getEffectiveOpeningShape,
  normalizeDoorNodeForRender,
  poseDoorMovingParts,
  resolveDoorGeometryDependencies,
} from './door-recipe'

export { poseDoorMovingParts }

// Invisible material for root mesh — used as selection hitbox only
const hitboxMaterial = new THREE.MeshBasicMaterial({ visible: false })
hitboxMaterial.userData.__pascalCachedMaterial = true

let materialCacheRevision = 0
registerMaterialCacheCleanup(() => {
  materialCacheRevision += 1
})

function currentDoorAppearance(): PlainGeometryAppearance {
  const viewer = useViewer.getState()
  return {
    shading: viewer.shading,
    textures: viewer.textures,
    colorPreset: viewer.colorPreset,
    sceneTheme: viewer.sceneTheme,
    materials: useScene.getState().materials,
  }
}

function appearanceSignature(node: DoorNode, appearance: PlainGeometryAppearance): string {
  return JSON.stringify([
    materialCacheRevision,
    getLibraryMaterialsVersion(),
    appearance.shading ?? 'rendered',
    appearance.textures ?? true,
    appearance.colorPreset ?? 'clay',
    appearance.sceneTheme ?? '',
    node.slots ?? null,
    node.material ?? null,
    appearance.materials
      ? Object.entries(node.slots ?? {}).map(([slot, ref]) =>
          ref?.startsWith('scene:')
            ? [slot, appearance.materials?.[ref.slice(6) as keyof typeof appearance.materials]]
            : [slot, ref],
        )
      : null,
  ])
}

const NO_RAYCAST = () => {}

// An open door leaf swings perpendicular to the wall, so in a top-down view its
// flat panel blankets the room interior and wins the selection raycast over the
// slab/items beneath it. Drop the swung leaf out of the raycast so a click on
// the floor falls through to what's underneath; the door stays selectable via
// its proud invisible cutout proxy at the opening (see syncDoorCutout).
function setSubtreeRaycastEnabled(object: THREE.Object3D, enabled: boolean) {
  object.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      child.raycast = enabled ? THREE.Mesh.prototype.raycast : NO_RAYCAST
    } else {
      child.raycast = enabled ? THREE.Object3D.prototype.raycast : NO_RAYCAST
    }
  })
}

export function canPoseInPlace(node: DoorNode): boolean {
  if (node.doorType === 'garage-rollup') return false
  if (node.doorCloser) return false
  return true
}

/**
 * What the door's built geometry depends on, the key of the in-place pose and the worker's cache:
 * the node less its pose, the wall's thickness and casing host, and for an automatic door whose
 * parts stand off the wall's faces (face-mounted leaves, an exposed box) how far it is set off
 * the wall's centre plane, which moves them.
 */
export function doorStaticSignature(
  node: DoorNode,
  wallThickness: number,
  casingHost: unknown,
  renderContent: boolean,
): string {
  const {
    id: _id,
    position: _pos,
    rotation: _rot,
    metadata: _meta,
    swingAngle: _swing,
    operationState: _op,
    slots: _slots,
    material: _mat,
    name: _name,
    ...shape
  } = node as DoorNode & Record<string, unknown>
  // Face-mounted leaves, and an exposed box through the wall, stand off the wall's faces.
  const offWallFaces = node.mounting === 'face' || doorOperator(node) === 'exposed'
  const shift = offWallFaces ? (node.position?.[2] ?? 0) * Math.cos(node.rotation?.[1] ?? 0) : 0
  return JSON.stringify([shape, wallThickness, casingHost ?? null, renderContent, shift])
}

export function applySwingLeafPose(
  node: DoorNode,
  mesh: THREE.Object3D,
  clampedSwingAngle: number,
): void {
  const swingDirectionSign = node.swingDirection === 'inward' ? 1 : -1
  const leaves = mesh.children.filter((child) => child.userData?.pascalSwingLeaf)
  if (node.doorType === 'double' || node.doorType === 'french') {
    if (leaves[0]) {
      const rot = -clampedSwingAngle * swingDirectionSign
      leaves[0].rotation.y = rot
      setSubtreeRaycastEnabled(leaves[0], Math.abs(rot) <= 1e-3)
    }
    if (leaves[1]) {
      const rot = clampedSwingAngle * swingDirectionSign
      leaves[1].rotation.y = rot
      setSubtreeRaycastEnabled(leaves[1], Math.abs(rot) <= 1e-3)
    }
    return
  }
  const hingeDirectionSign = node.hingesSide === 'right' ? 1 : -1
  const rot = clampedSwingAngle * swingDirectionSign * hingeDirectionSign
  if (leaves[0]) {
    leaves[0].rotation.y = rot
    setSubtreeRaycastEnabled(leaves[0], Math.abs(rot) <= 1e-3)
  }
}

export function updateDoorMesh(
  rawNode: DoorNode,
  mesh: THREE.Mesh,
  appearance: PlainGeometryAppearance = currentDoorAppearance(),
): boolean {
  const normalized = normalizeDoorNodeForRender(rawNode)
  const nodes = liveFrameNodes()
  const parent = normalized.parentId ? nodes[normalized.parentId as AnyNodeId] : undefined
  const wall = isNativeWall(parent) ? getDrawnNode(parent as WallNode) : undefined
  const runtimeDoorState = useInteractive.getState().doors[normalized.id]
  const swingAngle = runtimeDoorState?.swingAngle ?? normalized.swingAngle ?? 0
  const operationState = runtimeDoorState?.operationState ?? normalized.operationState ?? 0
  const wallThickness = wall ? getWallThickness(wall) : DEFAULT_WALL_THICKNESS
  const frameDepth = resolveOpeningFrameDepth(normalized, wallThickness)

  // Root mesh is an invisible hitbox; all visuals live in child meshes
  const openingSize = getDoorOpeningSize(normalized)
  const hitboxKey = `${openingSize.width}|${openingSize.height}|${frameDepth}|${openingSize.leafOffsetX}|${normalized.height}`
  if (!normalized.source && mesh.userData.__doorHitboxKey !== hitboxKey) {
    mesh.geometry.dispose()
    mesh.geometry = new THREE.BoxGeometry(openingSize.width, openingSize.height, frameDepth)
    mesh.geometry.translate(
      -openingSize.leafOffsetX,
      (openingSize.height - normalized.height) / 2,
      0,
    )
    mesh.userData.__doorHitboxKey = hitboxKey
  }
  mesh.material = hitboxMaterial
  mesh.castShadow = mesh.receiveShadow = false
  mesh.userData.shadowBoundsSource = false

  // Sync transform from node (React may lag behind the system by a frame during drag)
  const placement =
    wall && !normalized.roofSegmentId
      ? getOpeningWallPlacement(wall, normalized, nodes)
      : normalized
  mesh.position.set(...placement.position)
  mesh.rotation.set(...placement.rotation)

  // Built from a script: the renderer shows its artifact, not the parametric
  // frame, and the hit box is what the script built.
  if (normalized.source) {
    mesh.geometry.dispose()
    mesh.geometry = new THREE.BoxGeometry(...scriptedSize(normalized.source.manifest))
    delete mesh.userData.__doorHitboxKey
    delete mesh.userData.__doorGeometryHash
    delete mesh.userData.__doorStaticKey
    return settleScriptedOpening(mesh)
  }

  const clampedSwingAngle = Math.max(0, Math.min(Math.PI / 2, swingAngle))

  const deps = resolveDoorGeometryDependencies(normalized, nodes, {
    effectiveNode: getDrawnNode,
    renderOpeningContent: (p) =>
      nodeRegistry.forNode(p)?.capabilities.surfaces?.renderOpeningContent?.(p),
    swingAngle,
    operationState,
  })

  const appKey = appearanceSignature(normalized, appearance)
  const staticKey = doorStaticSignature(
    normalized,
    deps.wallThickness ?? DEFAULT_WALL_THICKNESS,
    deps.casingHost,
    deps.renderContent ?? true,
  )

  const poseKey = `${clampedSwingAngle}|${operationState}`

  // Pure animation/pose fast-path: update moving group transforms in place without
  // tearing down or re-leasing any geometry buffers.
  if (
    canPoseInPlace(normalized) &&
    mesh.userData.__doorStaticKey === staticKey &&
    mesh.userData.__doorAppearanceKey === appKey
  ) {
    const doorType = normalized.doorType ?? 'hinged'
    if (doorType === 'hinged' || doorType === 'double' || doorType === 'french') {
      applySwingLeafPose(normalized, mesh, clampedSwingAngle)
    } else {
      poseDoorMovingParts(normalized, mesh, operationState)
    }
    if (mesh.userData.__doorPoseKey !== poseKey) {
      mesh.userData.__doorPoseKey = poseKey
    }
    syncDoorCutout(normalized, mesh)
    return true
  }

  const result = buildPlainDoorGeometry({
    node: normalized,
    deps: deps as never,
    // i18n-ignore: geometry detail level, not display copy
    detail: 'high',
    depsVersion: 'live',
  })

  if (
    mesh.userData.__doorGeometryHash !== result.geometryHash ||
    mesh.userData.__doorAppearanceKey !== appKey
  ) {
    for (const child of [...mesh.children]) {
      if (child.name === 'cutout') continue
      disposeObject3DResources(child)
      mesh.remove(child)
    }

    const built = plainGeometryToObject3D(result, normalized.id, appearance)
    for (const child of [...built.children]) {
      mesh.add(child)
      if (child.userData?.pascalSwingLeaf && Math.abs(child.rotation.y) > 1e-3) {
        setSubtreeRaycastEnabled(child, false)
      }
    }

    mesh.userData.__doorGeometryHash = result.geometryHash
    mesh.userData.__doorStaticKey = staticKey
    mesh.userData.__doorPoseKey = poseKey
    mesh.userData.__doorAppearanceKey = appKey
  }

  syncDoorCutout(normalized, mesh)
  return true
}

function syncDoorCutout(node: DoorNode, mesh: THREE.Mesh) {
  // ── Cutout: invisible raycast hit target for the whole opening ──
  let cutout = mesh.getObjectByName('cutout') as THREE.Mesh | undefined
  if (!cutout) {
    cutout = new THREE.Mesh()
    cutout.name = 'cutout'
    cutout.userData.shadowBoundsSource = false
    // The cutout (invisible) is proud of the wall on both faces, so it wins the
    // scene raycast over the wall in front of the recessed door body — making it
    // the selection AND paint hit target for the whole opening. The paint
    // capability then re-raycasts the door's parts to find the slot. Its depth
    // is snug to the wall (not 1m) so it no longer blankets the room floor in a
    // top-down view; the wall CSG ignores this depth (see getOpeningCutoutProxyDepth).
    mesh.add(cutout)
  }
  const { depth, center } = resolveOpeningCutoutProxy(node)
  cutout.position.set(0, 0, 0)
  if (center) {
    // Curved and justified walls place openings off the reference line. Remove
    // only the visual plane offset, preserving the frame's resolved floor datum.
    cutout.position
      .set(center[0] - mesh.position.x, 0, center[2] - mesh.position.z)
      .applyQuaternion(mesh.quaternion.clone().invert())
  }
  const { width, height, leafOffsetX } = getDoorOpeningSize(node)
  const openingShape = getEffectiveOpeningShape(node)
  const cutoutKey = JSON.stringify([
    openingShape,
    width,
    height,
    depth,
    leafOffsetX,
    node.width,
    node.height,
    openingShape === 'arch' ? node.archHeight : null,
    openingShape === 'rounded' ? getDoorTopRadii(node, node.width, node.height) : null,
  ])
  if (cutout.userData.__doorCutoutKey !== cutoutKey) {
    cutout.geometry.dispose()
    if (openingShape === 'arch') {
      cutout.geometry = new THREE.ExtrudeGeometry(
        createArchShape(
          -node.width / 2,
          node.width / 2,
          -node.height / 2,
          node.height / 2,
          getClampedArchHeight(node.width, node.height, node.archHeight),
        ),
        {
          depth,
          bevelEnabled: false,
          curveSegments: 24,
        },
      )
      cutout.geometry.translate(0, 0, -depth / 2)
    } else if (openingShape === 'rounded') {
      cutout.geometry = new THREE.ExtrudeGeometry(
        createRoundedTopShape(
          -node.width / 2,
          node.width / 2,
          -node.height / 2,
          node.height / 2,
          getDoorTopRadii(node, node.width, node.height),
        ),
        {
          depth,
          bevelEnabled: false,
          curveSegments: 24,
        },
      )
      cutout.geometry.translate(0, 0, -depth / 2)
    } else if (openingShape === 'circle') {
      cutout.geometry = buildOpeningCutoutGeometry(
        node,
        { left: -width / 2, right: width / 2, bottom: -height / 2, top: height / 2 },
        depth,
        0,
      )
    } else {
      cutout.geometry = new THREE.BoxGeometry(width, height, depth)
    }
    cutout.geometry.translate(-leafOffsetX, (height - node.height) / 2, 0)
    cutout.userData.__doorCutoutKey = cutoutKey
  }
  cutout.visible = false
}

// Resolve the cutout proxy depth from the opening's parent wall thickness so
// the proxy stays proud of both wall faces (front/back selection) without the
// old 1m depth that blanketed the floor. Falls back to the default thickness
// when the parent wall isn't a resolvable wall node.
function resolveOpeningCutoutProxy(node: DoorNode): {
  depth: number
  center: [number, number, number] | undefined
} {
  const parentId = node.parentId
  const nodes = useScene.document.retainedView().nodes
  const parent = parentId ? nodes[parentId as AnyNodeId] : undefined
  const wall = isNativeWall(parent) ? getDrawnNode(parent as WallNode) : undefined
  const wallThickness = wall ? getWallThickness(wall) : DEFAULT_WALL_THICKNESS
  return {
    depth: getOpeningCutoutProxyDepth(wallThickness),
    center:
      wall && !node.roofSegmentId && node.position[2] !== 0
        ? getOpeningWallPlacement(
            wall,
            { ...node, position: [node.position[0], node.position[1], 0] },
            nodes,
          ).position
        : undefined,
  }
}

/**
 * Build a fresh door mesh for preview/ghost rendering.
 * Returns a mesh with an invisible hitbox root and visible children (frame, panels, hardware).
 */
export function buildDoorPreviewMesh(node: DoorNode): THREE.Mesh {
  const mesh = new THREE.Mesh()
  updateDoorMesh(node, mesh, currentDoorAppearance())
  return mesh
}
