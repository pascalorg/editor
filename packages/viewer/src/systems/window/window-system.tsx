import {
  type AnyNodeId,
  DEFAULT_WALL_THICKNESS,
  getEffectiveNode,
  getLibraryMaterialsVersion,
  getOpeningWallPlacement,
  getWallThickness,
  nodeGeometryChanged,
  resolveOpeningFrameDepth,
  sceneRegistry,
  scriptedSize,
  subscribeLibraryMaterials,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  type WallNode,
  type WindowNode,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { disposeObject3DResources } from '../../lib/dispose-object3d'
import { frameWorkStartedAt } from '../../lib/frame-work'
import { isWorkerGeometryPending, readWorkerGeometry } from '../../lib/geometry-workers'
import { registerMaterialCacheCleanup } from '../../lib/materials'
import { timeSpan } from '../../lib/perf-tracks'
import { type PlainGeometryAppearance, plainGeometryToObject3D } from '../../lib/plain-geometry'
import { settleScriptedOpening } from '../../lib/scripted-opening'
import useViewer from '../../store/use-viewer'
import { notifyNodeGeometryRebuilt } from '../geometry/geometry-rebuild-notifications'
import { getOpeningCutoutProxyDepth } from '../wall/opening-cutout-geometry'
import { cornerFrameStale, FUSED_CORNER_SIDE } from './corner-frame'
import {
  AWNING_WINDOW_SASH_NAME,
  CASEMENT_WINDOW_SASH_NAME,
  FRENCH_CASEMENT_LEFT_SASH_NAME,
  FRENCH_CASEMENT_RIGHT_SASH_NAME,
  HOPPER_WINDOW_SASH_NAME,
  poseWindowMovingParts,
  poseWindowShutters,
  TILT_TURN_WINDOW_SASH_NAME,
} from './window-pose'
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

const MAX_WINDOW_REBUILDS_PER_FRAME = 16
const WINDOW_PROGRESSIVE_DIRTY_THRESHOLD = MAX_WINDOW_REBUILDS_PER_FRAME
const WINDOW_PROGRESSIVE_TIME_BUDGET_MS = 6

// Transient rebuild requests from WindowAnimationSystem for windows whose type
// has no direct pose path: drained every frame. Deliberately not dirtyNodes —
// a running animation must not keep the dirty set from reaching zero.
export const pendingWindowAnimationRebuilds = new Set<AnyNodeId>()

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

function nodeReferencesSceneMaterial(node: { slots?: Record<string, string> }): boolean {
  const slots = node.slots
  if (!slots) return false
  for (const ref of Object.values(slots)) {
    if (typeof ref === 'string' && ref.startsWith('scene:')) return true
  }
  return false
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

const SWUNG_SASH_NAMES = [
  CASEMENT_WINDOW_SASH_NAME,
  FRENCH_CASEMENT_LEFT_SASH_NAME,
  FRENCH_CASEMENT_RIGHT_SASH_NAME,
  AWNING_WINDOW_SASH_NAME,
  HOPPER_WINDOW_SASH_NAME,
  TILT_TURN_WINDOW_SASH_NAME,
] as const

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

export const WindowSystem = () => {
  const clearDirty = useScene((state) => state.clearDirty)
  const shading = useViewer((state) => state.shading)
  const textures = useViewer((state) => state.textures)
  const colorPreset = useViewer((state) => state.colorPreset)
  const sceneTheme = useViewer((state) => state.sceneTheme)
  const sceneMaterials = useScene((state) => state.materials)
  const materialRevisionRef = useRef<string | null>(null)

  // Subscribe so override-only updates mark affected windows — and windows
  // hosted by an overridden wall / roof segment / dormer — dirty on both set
  // and clear.
  const liveOverrides = useLiveNodeOverrides((s) => s.overrides)
  const prevLiveOverridesRef = useRef(liveOverrides)
  useEffect(() => {
    const prev = prevLiveOverridesRef.current
    prevLiveOverridesRef.current = liveOverrides
    if (prev === liveOverrides) return
    const changedIds = new Set<string>()
    for (const [id, value] of liveOverrides) {
      if (prev.get(id) !== value) changedIds.add(id)
    }
    for (const id of prev.keys()) {
      if (!liveOverrides.has(id)) changedIds.add(id)
    }
    if (changedIds.size === 0) return
    const nodes = useScene.document.view().nodes
    const dirty = useScene.getState().dirtyNodes
    for (const node of Object.values(nodes)) {
      if (node?.type !== 'window') continue
      if (
        changedIds.has(node.id) ||
        (node.parentId && changedIds.has(node.parentId)) ||
        (node.roofSegmentId && changedIds.has(node.roofSegmentId)) ||
        (node.dormerId && changedIds.has(node.dormerId))
      ) {
        dirty.add(node.id as AnyNodeId)
      }
    }
  }, [liveOverrides])

  useEffect(() => {
    const materialRevision = `${shading}:${textures ? 'textures' : 'solid'}:${colorPreset}:${sceneTheme ?? ''}`
    if (materialRevisionRef.current === materialRevision) return
    materialRevisionRef.current = materialRevision

    const nodes = useScene.document.view().nodes
    for (const node of Object.values(nodes)) {
      if (node?.type === 'window') {
        useScene.getState().dirtyNodes.add(node.id as AnyNodeId)
      }
    }
  })

  useEffect(
    () =>
      subscribeLibraryMaterials(() => {
        const nodes = useScene.document.view().nodes
        for (const node of Object.values(nodes)) {
          if (node?.type === 'window') {
            useScene.getState().dirtyNodes.add(node.id as AnyNodeId)
          }
        }
      }),
    [],
  )

  // Editing a scene material a window slot references must rebuild that window
  // (window meshes are built by this system, not <GeometrySystem>).
  useEffect(() => {
    void sceneMaterials
    const nodes = useScene.document.view().nodes
    for (const node of Object.values(nodes)) {
      if (node?.type !== 'window') continue
      if (!nodeReferencesSceneMaterial(node)) continue
      useScene.getState().dirtyNodes.add(node.id as AnyNodeId)
    }
  }, [sceneMaterials])

  useFrame(() => {
    const dirtyNodes = useScene.getState().dirtyNodes
    if (dirtyNodes.size === 0 && pendingWindowAnimationRebuilds.size === 0) return

    const appearance: PlainGeometryAppearance = {
      shading,
      textures,
      colorPreset,
      sceneTheme,
      materials: sceneMaterials,
    }

    const nodes = useScene.document.view().nodes
    const dirtyWindowIds: AnyNodeId[] = []

    dirtyNodes.forEach((id) => {
      const node = nodes[id]
      if (node?.type !== 'window') return
      dirtyWindowIds.push(id as AnyNodeId)
    })
    if (pendingWindowAnimationRebuilds.size > 0) {
      for (const id of pendingWindowAnimationRebuilds) {
        if (nodes[id]?.type === 'window' && !dirtyWindowIds.includes(id)) dirtyWindowIds.push(id)
      }
      pendingWindowAnimationRebuilds.clear()
    }

    const useProgressiveWindowRebuilds = dirtyWindowIds.length > WINDOW_PROGRESSIVE_DIRTY_THRESHOLD
    const frameStartedAt = frameWorkStartedAt()
    let rebuiltWindowsThisFrame = 0
    let attemptedWindowsThisFrame = 0

    for (const id of dirtyWindowIds) {
      if (useProgressiveWindowRebuilds) {
        if (rebuiltWindowsThisFrame >= MAX_WINDOW_REBUILDS_PER_FRAME) {
          break
        }
        if (
          attemptedWindowsThisFrame > 0 &&
          performance.now() - frameStartedAt >= WINDOW_PROGRESSIVE_TIME_BUDGET_MS
        ) {
          break
        }
      }

      const node = nodes[id]
      if (node?.type !== 'window') continue

      const mesh = sceneRegistry.nodes.get(id) as THREE.Mesh
      if (!mesh) continue // Keep dirty until mesh mounts

      // Merge any live override (width / height / position) so the mesh
      // rebuild reflects the in-flight drag without zustand churn.
      const effectiveNode = getEffectiveNode(node as WindowNode)
      const previousKey = mesh.userData.__windowStaticKey
      const previousPosition = mesh.position.clone()
      const previousRotation = mesh.quaternion.clone()
      attemptedWindowsThisFrame++
      const built = timeSpan('window', () => updateWindowMesh(effectiveNode, mesh, appearance), {
        properties: [['node', id]],
      })
      // A scripted opening stays dirty until its artifact has loaded.
      if (!built) continue
      const roomShape =
        nodeGeometryChanged(effectiveNode, roomNodes.get(mesh), 'structure') ||
        previousKey !== mesh.userData.__windowStaticKey ||
        !previousPosition.equals(mesh.position) ||
        !previousRotation.equals(mesh.quaternion)
      roomNodes.set(mesh, effectiveNode)
      clearDirty(id as AnyNodeId)
      rebuiltWindowsThisFrame += 1
      // This window's change can make or break its pair: the partner's frame follows.
      const partnerId = (node as WindowNode).corner?.partnerId as AnyNodeId | undefined
      const partner = partnerId ? nodes[partnerId] : undefined
      if (partner && cornerFrameStale(partner, nodes)) useScene.getState().markDirty(partner.id)

      // Rebuild the parent wall so its cutout reflects the updated window geometry
      // Avoid triggering expensive wall CSG rebuilds while the window is being interactively moved/duplicated.
      // The editor tools will request a final wall rebuild on commit.
      const metadata = effectiveNode.metadata as Record<string, unknown> | null
      const deferParentRebuild = !!metadata?.isTransient || !!metadata?.deferParentRebuild
      // Animation-only poses do not change the wall cutout or its adjoining miters.
      if (roomShape && !deferParentRebuild && effectiveNode.parentId) {
        useScene.getState().dirtyNodes.add(effectiveNode.parentId as AnyNodeId)
      }
      notifyNodeGeometryRebuilt(id, roomShape)
    }
  }, 3)

  return null
}

const roomNodes = new WeakMap<THREE.Mesh, WindowNode>()

export function updateWindowMesh(
  rawNode: WindowNode,
  mesh: THREE.Mesh,
  appearance: PlainGeometryAppearance = currentWindowAppearance(),
): boolean {
  if (rawNode === useScene.document.get(rawNode.id) && isWorkerGeometryPending(rawNode.id))
    return false
  const nodes = useScene.document.view().nodes
  const parent = rawNode.parentId ? nodes[rawNode.parentId as AnyNodeId] : undefined
  const wall = parent?.type === 'wall' ? getEffectiveNode(parent as WallNode) : undefined
  const operationState = getWindowRenderOpenAmount(rawNode)
  const shutterOpen = getWindowRenderShutterAmount(rawNode, 'shutterOpen')
  const rollerShutterOpen = getWindowRenderShutterAmount(rawNode, 'rollerShutterOpen')
  const prepared =
    !rawNode.source &&
    !mesh.userData.__windowStaticKey &&
    rawNode === useScene.document.get(rawNode.id) &&
    !useLiveNodeOverrides.getState().overrides.size &&
    !useLiveTransforms.getState().transforms.size
      ? readWorkerGeometry(
          rawNode.id,
          `prepare:${operationState}:${shutterOpen}:${rollerShutterOpen}`,
          {
            kind: 'prepare-opening',
            nodeId: rawNode.id,
            operationState,
            shutterOpen,
            rollerShutterOpen,
          },
        )
      : undefined
  if (prepared === 'pending') return false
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

  // Sync transform from node (React may lag behind the system by a frame during drag)
  const placement =
    prepared?.opening?.placement ??
    (wall && !rawNode.roofSegmentId ? getOpeningWallPlacement(wall, rawNode, nodes) : rawNode)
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

  const deps =
    prepared?.opening?.deps ??
    resolveWindowGeometryDependencies(rawNode, nodes, {
      effectiveNode: getEffectiveNode,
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

  const workerResult =
    prepared ??
    readWorkerGeometry(rawNode.id, `${staticKey}|${poseKey}`, {
      kind: 'opening',
      nodeId: rawNode.id,
      override: rawNode,
      deps,
    })
  if (workerResult === 'pending') return false
  const result =
    workerResult?.result ??
    buildPlainWindowGeometry({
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
    mesh.add(cutout)
  }
  const depth = getOpeningCutoutProxyDepth(wallThickness)
  const rectOnly = isRectangleOnlyWindowType(node)
  const cutoutKey = JSON.stringify([
    node.width,
    node.height,
    depth,
    rectOnly ? 'rectangle' : node.openingShape,
    node.archHeight ?? null,
    node.openingRadiusMode ?? null,
    node.cornerRadius ?? null,
    node.openingCornerRadii ?? null,
  ])
  if (cutout.userData.__windowCutoutKey !== cutoutKey) {
    cutout.geometry.dispose()
    if (rectOnly) {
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
