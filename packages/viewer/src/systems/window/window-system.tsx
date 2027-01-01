import {
  type AnyNodeId,
  DEFAULT_WALL_THICKNESS,
  getDrawnNode,
  getLibraryMaterialsVersion,
  getOpeningWallPlacement,
  getWallThickness,
  isCircularOpening,
  isNativeWall,
  resolveOpeningFrameDepth,
  scriptedSize,
  useInteractive,
  useScene,
  type WallNode,
  type WindowNode,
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
import { FUSED_CORNER_SIDE } from './corner-frame'
import { poseWindowMovingParts, poseWindowShutters, SWUNG_SASH_NAMES } from './window-pose'
import {
  buildPlainWindowGeometry,
  createArchShape,
  createRoundedShape,
  getClampedArchHeight,
  getWindowRoundedRadii,
  isRectangleOnlyWindowType,
  resolveWindowGeometryDependencies,
  type WindowGeometryDeps,
} from './window-recipe'

export * from './window-pose'

// Invisible material for root mesh — used as selection hitbox only
const hitboxMaterial = new THREE.MeshBasicMaterial({ visible: false })
hitboxMaterial.userData.__pascalCachedMaterial = true

let materialCacheRevision = 0
registerMaterialCacheCleanup(() => {
  materialCacheRevision += 1
})

function currentWindowAppearance(): PlainGeometryAppearance {
  const viewer = useViewer.getState()
  return {
    shading: viewer.shading,
    textures: viewer.textures,
    colorPreset: viewer.colorPreset,
    sceneTheme: viewer.sceneTheme,
    materials: useScene.getState().materials,
  }
}

function appearanceSignature(node: WindowNode, appearance: PlainGeometryAppearance): string {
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

function windowStaticSignature(node: WindowNode, deps: WindowGeometryDeps): string {
  const {
    position: _p,
    rotation: _r,
    name: _n,
    visible: _v,
    metadata: _m,
    slots: _s,
    material: _mat,
    operationState: _op,
    shutterOpen: _so,
    ...shapeFields
  } = node
  return JSON.stringify([
    shapeFields,
    deps.wallThickness ?? DEFAULT_WALL_THICKNESS,
    deps.wallDepth ?? DEFAULT_WALL_THICKNESS,
    deps.casingHost ?? null,
    deps.exteriorFace ?? 'a',
    deps.exteriorSign ?? 1,
    deps.wallFaceOffset ?? 0,
    deps.fusedCornerSide ?? 0,
    deps.rollerShutterOpen ?? 1,
  ])
}

const NO_RAYCAST = () => {}

// An open casement/awning/hopper/tilt-turn sash swings out from the wall, so
// in a top-down view its flat panel blankets the room interior and wins the
// selection raycast over the slab/items beneath it. Drop swung sashes out of
// raycasting while open, and restore when closed so paint-by-slot resolves on
// the sash.
function setSubtreeRaycastEnabled(object: THREE.Object3D, enabled: boolean) {
  object.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      child.raycast = enabled ? THREE.Mesh.prototype.raycast : NO_RAYCAST
    } else {
      child.raycast = enabled ? THREE.Object3D.prototype.raycast : NO_RAYCAST
    }
  })
}

function syncSwungSashRaycast(mesh: THREE.Object3D) {
  for (const name of SWUNG_SASH_NAMES) {
    const sash = mesh.getObjectByName(name)
    if (!sash) continue
    const swung = Math.abs(sash.rotation.y) > 1e-3 || Math.abs(sash.rotation.x) > 1e-3
    setSubtreeRaycastEnabled(sash, !swung)
  }
}

function getWindowRenderOpenAmount(node: WindowNode): number {
  const runtimeValue = useInteractive.getState().windows[node.id]?.operationState
  return Math.min(Math.max(runtimeValue ?? node.operationState ?? 0, 0), 1)
}

function getWindowRenderShutterAmount(
  node: WindowNode,
  field: 'shutterOpen' | 'rollerShutterOpen',
): number {
  const interactive = useInteractive.getState()
  return Math.min(
    Math.max(
      interactive.windows[node.id]?.[field] ??
        interactive.windowAnimations[node.id]?.[field]?.from ??
        node[field] ??
        1,
      0,
    ),
    1,
  )
}

export function updateWindowMesh(
  rawNode: WindowNode,
  mesh: THREE.Mesh,
  appearance: PlainGeometryAppearance = currentWindowAppearance(),
): boolean {
  const nodes = liveFrameNodes()
  const parent = rawNode.parentId ? nodes[rawNode.parentId as AnyNodeId] : undefined
  const wall = isNativeWall(parent) ? getDrawnNode(parent as WallNode) : undefined
  const operationState = getWindowRenderOpenAmount(rawNode)
  const shutterOpen = getWindowRenderShutterAmount(rawNode, 'shutterOpen')
  const rollerShutterOpen = getWindowRenderShutterAmount(rawNode, 'rollerShutterOpen')
  const wallThickness = wall ? getWallThickness(wall) : DEFAULT_WALL_THICKNESS
  const frameDepth = resolveOpeningFrameDepth(rawNode, wallThickness)

  // Root mesh is an invisible hitbox; all visuals live in child meshes
  const hitboxKey = `${rawNode.width}|${rawNode.height}|${frameDepth}`
  if (!rawNode.source && mesh.userData.__windowHitboxKey !== hitboxKey) {
    mesh.geometry.dispose()
    mesh.geometry = new THREE.BoxGeometry(rawNode.width, rawNode.height, frameDepth)
    mesh.userData.__windowHitboxKey = hitboxKey
  }
  mesh.material = hitboxMaterial
  mesh.castShadow = mesh.receiveShadow = false
  mesh.userData.shadowBoundsSource = false

  // Sync transform from node (React may lag behind the system by a frame during drag)
  const placement =
    wall && !rawNode.roofSegmentId ? getOpeningWallPlacement(wall, rawNode, nodes) : rawNode
  mesh.position.set(...placement.position)
  mesh.rotation.set(...placement.rotation)

  // Built from a script: the renderer shows its artifact, not the parametric
  // frame, and the hit box is what the script built.
  if (rawNode.source) {
    mesh.geometry.dispose()
    mesh.geometry = new THREE.BoxGeometry(...scriptedSize(rawNode.source.manifest))
    delete mesh.userData.__windowHitboxKey
    delete mesh.userData.__windowGeometryHash
    delete mesh.userData.__windowStaticKey
    delete mesh.userData.__windowPoseKey
    mesh.userData[FUSED_CORNER_SIDE] = 0
    return settleScriptedOpening(mesh)
  }

  const deps = resolveWindowGeometryDependencies(rawNode, nodes, {
    effectiveNode: getDrawnNode,
    operationState,
    shutterOpen,
    rollerShutterOpen,
  })
  mesh.userData[FUSED_CORNER_SIDE] = deps.fusedCornerSide ?? 0
  mesh.userData.windowExteriorSign = deps.exteriorSign ?? 1

  const appKey = appearanceSignature(rawNode, appearance)
  const staticKey = windowStaticSignature(rawNode, deps)
  const poseKey = `${operationState}|${shutterOpen}`

  // Pose-only fast path: when static shape, roller shutter state, and appearance
  // are unchanged, re-pose sashes/slats/shutters in place with zero buffer churn.
  if (
    mesh.userData.__windowStaticKey === staticKey &&
    mesh.userData.__windowAppearanceKey === appKey
  ) {
    if (mesh.userData.__windowPoseKey === poseKey) {
      syncWindowCutout(rawNode, mesh, wallThickness)
      return true
    }
    const prevOp = mesh.userData.__windowOperationState as number | undefined
    const posed =
      rawNode.openingKind === 'opening' ||
      poseWindowMovingParts(rawNode, mesh, operationState, shutterOpen) ||
      (prevOp === operationState && poseWindowShutters(rawNode, mesh, shutterOpen))
    if (posed) {
      if (rawNode.openingKind !== 'opening') syncSwungSashRaycast(mesh)
      mesh.userData.__windowPoseKey = poseKey
      mesh.userData.__windowOperationState = operationState
      syncWindowCutout(rawNode, mesh, wallThickness)
      return true
    }
  }

  const result = buildPlainWindowGeometry({
    node: rawNode,
    deps: deps as never,
    // i18n-ignore: geometry detail level, not display copy
    detail: 'high',
    depsVersion: 'live',
  })

  if (
    mesh.userData.__windowGeometryHash !== result.geometryHash ||
    mesh.userData.__windowAppearanceKey !== appKey
  ) {
    for (const child of [...mesh.children]) {
      if (child.name === 'cutout') continue
      disposeObject3DResources(child)
      mesh.remove(child)
    }

    const built = plainGeometryToObject3D(result, rawNode.id, appearance)
    for (const child of [...built.children]) {
      mesh.add(child)
    }
    if (rawNode.openingKind !== 'opening') syncSwungSashRaycast(mesh)

    mesh.userData.__windowGeometryHash = result.geometryHash
    mesh.userData.__windowStaticKey = staticKey
    mesh.userData.__windowPoseKey = poseKey
    mesh.userData.__windowOperationState = operationState
    mesh.userData.__windowAppearanceKey = appKey
  }

  syncWindowCutout(rawNode, mesh, wallThickness)
  return true
}

function syncWindowCutout(node: WindowNode, mesh: THREE.Mesh, wallThickness: number) {
  // ── Cutout: invisible raycast hit target for the whole opening ──
  let cutout = mesh.getObjectByName('cutout') as THREE.Mesh | undefined
  if (!cutout) {
    cutout = new THREE.Mesh()
    cutout.name = 'cutout'
    cutout.userData.shadowBoundsSource = false
    mesh.add(cutout)
  }
  const depth = getOpeningCutoutProxyDepth(wallThickness)
  const round = isCircularOpening(node)
  const rectOnly = !round && isRectangleOnlyWindowType(node)
  const cutoutKey = JSON.stringify([
    node.width,
    node.height,
    depth,
    round,
    rectOnly ? 'rectangle' : node.openingShape,
    node.archHeight ?? null,
    node.openingRadiusMode ?? null,
    node.cornerRadius ?? null,
    node.openingCornerRadii ?? null,
  ])
  if (cutout.userData.__windowCutoutKey !== cutoutKey) {
    cutout.geometry.dispose()
    if (round) {
      cutout.geometry = buildOpeningCutoutGeometry(
        node,
        {
          left: -node.width / 2,
          right: node.width / 2,
          bottom: -node.height / 2,
          top: node.height / 2,
        },
        depth,
        0,
      )
    } else if (rectOnly) {
      cutout.geometry = new THREE.BoxGeometry(node.width, node.height, depth)
    } else if (node.openingShape === 'arch') {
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
    } else if (node.openingShape === 'rounded') {
      cutout.geometry = new THREE.ExtrudeGeometry(
        createRoundedShape(
          -node.width / 2,
          node.width / 2,
          -node.height / 2,
          node.height / 2,
          getWindowRoundedRadii(node, node.width, node.height),
        ),
        {
          depth,
          bevelEnabled: false,
          curveSegments: 24,
        },
      )
      cutout.geometry.translate(0, 0, -depth / 2)
    } else {
      cutout.geometry = new THREE.BoxGeometry(node.width, node.height, depth)
    }
    cutout.userData.__windowCutoutKey = cutoutKey
  }
  cutout.visible = false
}

/**
 * Build a fresh window mesh for preview/ghost rendering.
 * Returns a mesh with an invisible hitbox root and visible children (frame, glass, sash, hardware).
 */
export function buildWindowPreviewMesh(node: WindowNode): THREE.Mesh {
  const mesh = new THREE.Mesh()
  updateWindowMesh(node, mesh)
  return mesh
}
