import {
  type AnyNodeId,
  cornerPair,
  DEFAULT_WALL_THICKNESS,
  getEffectiveNode,
  getOpeningWallPlacement,
  getWallThickness,
  openingCasingWidth,
  openingExteriorFace,
  openingHostFacing,
  resolveOpeningCasingHost,
  resolveOpeningFrameDepth,
  type SceneMaterial,
  type SceneMaterialId,
  sceneRegistry,
  scriptedSize,
  useInteractive,
  useLiveNodeOverrides,
  useScene,
  type WallNode,
  type WindowNode,
  type WindowSlotId,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { applyWorldScaleBoxUVs } from '../../lib/box-uv'
import { hingeJambPart, hingeLeafPart, roundedBox, tube } from '../../lib/hardware-geometry'
import {
  type ColorPreset,
  createMaterial,
  createSurfaceRoleMaterial,
  glassMaterial as defaultGlassMaterial,
  baseMaterial as getBaseMaterial,
  type RenderShading,
  resolveMaterialRef,
} from '../../lib/materials'
import { timeSpan } from '../../lib/perf-tracks'
import { settleScriptedOpening } from '../../lib/scripted-opening'
import useViewer from '../../store/use-viewer'
import { buildOpeningCasingMeshes } from '../wall/opening-casing-geometry'
import { getOpeningCutoutProxyDepth } from '../wall/opening-cutout-geometry'
import { cornerFrameStale, FUSED_CORNER_SIDE } from './corner-frame'

import {
  AWNING_WINDOW_SASH_NAME,
  CASEMENT_WINDOW_SASH_NAME,
  DOUBLE_HUNG_BOTTOM_SASH_NAME,
  DOUBLE_HUNG_TOP_SASH_NAME,
  FRENCH_CASEMENT_LEFT_SASH_NAME,
  FRENCH_CASEMENT_RIGHT_SASH_NAME,
  HOPPER_WINDOW_SASH_NAME,
  LOUVERED_WINDOW_SLATS_NAME,
  poseWindowMovingParts,
  SINGLE_HUNG_ACTIVE_SASH_NAME,
  SLIDING_WINDOW_ACTIVE_PANEL_NAME,
  TILT_TURN_WINDOW_SASH_NAME,
  WINDOW_LEFT_SHUTTER_NAME,
  WINDOW_RIGHT_SHUTTER_NAME,
  WINDOW_SHUTTER_OUTER_NAME,
} from './window-pose'

import { buildWindowRollerCurtain, getWindowRollerCurtainZ } from './window-roller-shutter'

export * from './window-pose'

/** A window as the builders see it: its frame depth resolved against its host wall. */
type RenderWindowNode = WindowNode & { frameDepth: number }

// Invisible material for root mesh — used as selection hitbox only
const hitboxMaterial = new THREE.MeshBasicMaterial({ visible: false })
let baseMaterial = getBaseMaterial()
let glassMaterial: THREE.Material = defaultGlassMaterial
let currentWindowSlot: string | undefined
// Per-frame viewer state, captured so the per-node mesh builder (which runs
// outside React) can resolve each window's slot materials.
let currentShading: RenderShading = 'rendered'
let currentTextures = true
let currentColorPreset: ColorPreset = 'clay'
let currentSceneMaterials: Record<SceneMaterialId, SceneMaterial> | undefined

const MAX_WINDOW_REBUILDS_PER_FRAME = 16
const WINDOW_PROGRESSIVE_DIRTY_THRESHOLD = MAX_WINDOW_REBUILDS_PER_FRAME
const WINDOW_PROGRESSIVE_TIME_BUDGET_MS = 8

// Transient rebuild requests from WindowAnimationSystem for windows whose type
// has no direct pose path: drained every frame. Deliberately not dirtyNodes —
// a running animation must not keep the dirty set from reaching zero.
export const pendingWindowAnimationRebuilds = new Set<AnyNodeId>()

export const WindowSystem = () => {
  const clearDirty = useScene((state) => state.clearDirty)
  const shading = useViewer((state) => state.shading)
  const textures = useViewer((state) => state.textures)
  const colorPreset = useViewer((state) => state.colorPreset)
  const sceneMaterials = useScene((state) => state.materials)
  const materialRevisionRef = useRef<string | null>(null)
  // Subscribe so override-only updates re-run this component. Mirrors
  // WallSystem + DoorSystem.
  useLiveNodeOverrides((s) => s.overrides)

  baseMaterial = textures
    ? getBaseMaterial(shading)
    : createSurfaceRoleMaterial('joinery', colorPreset)
  glassMaterial = textures
    ? defaultGlassMaterial
    : createSurfaceRoleMaterial('glazing', colorPreset)

  useEffect(() => {
    const materialRevision = `${shading}:${textures ? 'textures' : 'solid'}:${colorPreset}`
    if (materialRevisionRef.current === materialRevision) return
    materialRevisionRef.current = materialRevision

    const nodes = useScene.document.view().nodes
    for (const node of Object.values(nodes)) {
      if (node?.type === 'window') {
        useScene.getState().dirtyNodes.add(node.id as AnyNodeId)
      }
    }
  })

  // Editing a scene material a window slot references must rebuild that window
  // (window meshes are built by this system, not <GeometrySystem>, so its
  // scene-material re-dirty doesn't cover them).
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
    baseMaterial = textures
      ? getBaseMaterial(shading)
      : createSurfaceRoleMaterial('joinery', colorPreset)
    glassMaterial = textures
      ? defaultGlassMaterial
      : createSurfaceRoleMaterial('glazing', colorPreset)
    currentShading = shading
    currentTextures = textures
    currentColorPreset = colorPreset
    currentSceneMaterials = sceneMaterials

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
    const frameStartedAt = performance.now()
    let rebuiltWindowsThisFrame = 0

    for (const id of dirtyWindowIds) {
      if (useProgressiveWindowRebuilds) {
        if (rebuiltWindowsThisFrame >= MAX_WINDOW_REBUILDS_PER_FRAME) {
          break
        }
        if (
          rebuiltWindowsThisFrame > 0 &&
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
      const built = timeSpan('window', () => updateWindowMesh(effectiveNode, mesh), {
        properties: [['node', id]],
      })
      // A scripted opening stays dirty until its artifact has loaded.
      if (!built) continue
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
      if (!deferParentRebuild && effectiveNode.parentId) {
        useScene.getState().dirtyNodes.add(effectiveNode.parentId as AnyNodeId)
      }
    }
  }, 3)

  return null
}

function tagWindowSlot(mesh: THREE.Mesh): THREE.Mesh {
  mesh.userData.slotId = currentWindowSlot
  return mesh
}

const NO_RAYCAST = () => {}

// An open casement sash swings perpendicular to the wall, so in a top-down view
// its flat panel blankets the room interior and wins the selection raycast over
// the slab/items beneath it. Drop the swung sash out of the raycast so a floor
// click falls through; the window stays selectable via its proud invisible
// cutout proxy at the opening (see syncWindowCutout). Skipped while closed so
// paint-by-slot still resolves on the sash.
function disableSubtreeRaycastIfSwung(object: THREE.Object3D, rotationY: number) {
  if (Math.abs(rotationY) <= 1e-3) return
  object.traverse((child) => {
    ;(child as unknown as { raycast: () => void }).raycast = NO_RAYCAST
  })
}

function nodeReferencesSceneMaterial(node: { slots?: Record<string, string> }): boolean {
  const slots = node.slots
  if (!slots) return false
  for (const ref of Object.values(slots)) {
    if (typeof ref === 'string' && ref.startsWith('scene:')) return true
  }
  return false
}

// Window frame/glass default to catalog finishes (generic approach). `preset-glass`
// is now FrontSide (it was the only glass we use), so it's safe for the WebGPU
// MRT scene pass.
const FRAME_DEFAULT_REF = 'library:preset-softwhite'
const GLASS_DEFAULT_REF = 'library:preset-glass'

function windowSlotDefault(slotId: 'frame' | 'glass'): THREE.Material {
  if (slotId === 'glass') {
    if (!currentTextures) return createSurfaceRoleMaterial('glazing', currentColorPreset)
    return (
      resolveMaterialRef(GLASS_DEFAULT_REF, currentSceneMaterials, currentShading) ??
      defaultGlassMaterial
    )
  }
  if (!currentTextures) return createSurfaceRoleMaterial('joinery', currentColorPreset)
  return (
    resolveMaterialRef(FRAME_DEFAULT_REF, currentSceneMaterials, currentShading) ??
    getBaseMaterial(currentShading)
  )
}

// Resolve a window's slot to a material: the `node.slots` override (colored mode
// only) → the window-wide `material` for the frame (glass keeps its own) → the
// role/base default. Textures-off ignores overrides — the monochrome escape hatch.
function resolveWindowSlotMaterial(node: WindowNode, slotId: WindowSlotId): THREE.Material {
  const fallback =
    slotId === 'hardware' || slotId === 'shutters' || slotId === 'sill'
      ? resolveWindowSlotMaterial(node, 'frame')
      : windowSlotDefault(slotId === 'glass' ? 'glass' : 'frame')
  if (!currentTextures) return fallback
  const ref = node.slots?.[slotId]
  const painted = ref ? resolveMaterialRef(ref, currentSceneMaterials, currentShading) : null
  if (painted) return painted
  if (slotId === 'shutters')
    return (
      resolveMaterialRef('library:preset-charcoal', currentSceneMaterials, currentShading) ??
      fallback
    )
  if (node.material && slotId === 'frame') return createMaterial(node.material, currentShading)
  return fallback
}

/** Frame depth follows the wall; sash, bars and glass keep buildable section sizes. */
function windowDepths(frameDepth: number) {
  return {
    sash: Math.min(frameDepth * 0.72, 0.068),
    bar: Math.min(frameDepth, 0.05),
    glass: Math.min(Math.max(0.004, frameDepth * 0.08), 0.024),
  }
}

function addBox(
  parent: THREE.Object3D,
  material: THREE.Material,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
) {
  const geometry = new THREE.BoxGeometry(w, h, d)
  applyWorldScaleBoxUVs(geometry, w, h, d)
  const m = new THREE.Mesh(geometry, material)
  m.position.set(x, y, z)
  tagWindowSlot(m)
  parent.add(m)
  return m
}

/**
 * How far the sill's top stands over the opening's bottom: level with it, the top would share the
 * plane of the wall's reveal under the frame and of a face finish's cut edge, and flicker with them.
 */
const SILL_LIFT = 0.001

/** Both sills sit on finished host faces, independent of the frame's inset or placement face. */
function windowFaceFrame(node: RenderWindowNode, mesh: THREE.Object3D) {
  const nodes = useScene.document.view().nodes
  const exteriorFace = openingExteriorFace(node, nodes)
  const facing = openingHostFacing({ rotation: [0, mesh.rotation.y, 0] })
  const exterior = (exteriorFace === 'a' ? 1 : -1) * facing
  const hostId = node.roofSegmentId ?? node.parentId
  const hostNode = hostId ? nodes[hostId as AnyNodeId] : undefined
  const host = resolveOpeningCasingHost(
    node,
    nodes,
    hostNode ? getEffectiveNode(hostNode) : undefined,
  )
  const wallDepth =
    host?.thickness ?? (hostNode?.type === 'wall' ? getWallThickness(hostNode) : node.frameDepth)
  const cased = (face: 'a' | 'b') =>
    face === 'a' ? node.casingFaceA === true : node.casingFaceB === true
  return { exterior, exteriorFace, cased, wallDepth, offset: (node.position[2] ?? 0) * facing }
}

function addSill(parent: THREE.Object3D, node: RenderWindowNode) {
  const { exterior, wallDepth, offset } = windowFaceFrame(node, parent)
  currentWindowSlot = 'sill'
  addBox(
    parent,
    resolveWindowSlotMaterial(node, 'sill'),
    node.width + 2 * (node.sillOverhang ?? node.sillDepth * 0.4),
    node.sillThickness,
    node.sillDepth,
    0,
    -node.height / 2 - node.sillThickness / 2 + SILL_LIFT,
    exterior * (wallDepth / 2 + node.sillDepth / 2) - offset,
  ).name = 'window-exterior-sill'
}

function addShape(
  parent: THREE.Object3D,
  material: THREE.Material,
  shape: THREE.Shape,
  depth: number,
  z = 0,
) {
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: false,
    curveSegments: 24,
  })
  geometry.translate(0, 0, -depth / 2 + z)
  const mesh = new THREE.Mesh(geometry, material)
  tagWindowSlot(mesh)
  parent.add(mesh)
}

function disposeObjectGeometry(object: THREE.Object3D) {
  object.traverse((child) => {
    if (child instanceof THREE.Mesh && !child.geometry.userData.shared) child.geometry.dispose()
  })
}

function createRectShape(left: number, right: number, bottom: number, top: number) {
  const shape = new THREE.Shape()
  shape.moveTo(left, bottom)
  shape.lineTo(right, bottom)
  shape.lineTo(right, top)
  shape.lineTo(left, top)
  shape.closePath()
  return shape
}

type CornerRadii = {
  topLeft: number
  topRight: number
  bottomRight: number
  bottomLeft: number
}

function normalizeCornerRadii(radii: CornerRadii, width: number, height: number): CornerRadii {
  const next = { ...radii }
  const scale = Math.min(
    1,
    width / Math.max(next.topLeft + next.topRight, 1e-6),
    width / Math.max(next.bottomLeft + next.bottomRight, 1e-6),
    height / Math.max(next.topLeft + next.bottomLeft, 1e-6),
    height / Math.max(next.topRight + next.bottomRight, 1e-6),
  )

  if (scale < 1) {
    next.topLeft *= scale
    next.topRight *= scale
    next.bottomRight *= scale
    next.bottomLeft *= scale
  }

  return next
}

function getWindowRoundedRadii(node: WindowNode, width: number, height: number): CornerRadii {
  if (node.openingRadiusMode === 'individual') {
    const [topLeft = 0, topRight = 0, bottomRight = 0, bottomLeft = 0] =
      node.openingCornerRadii ?? [0.15, 0.15, 0.15, 0.15]
    return normalizeCornerRadii(
      {
        topLeft: Math.max(topLeft, 0),
        topRight: Math.max(topRight, 0),
        bottomRight: Math.max(bottomRight, 0),
        bottomLeft: Math.max(bottomLeft, 0),
      },
      width,
      height,
    )
  }

  const maxRadius = Math.min(width / 2, height / 2)
  const radius = Math.min(Math.max(node.cornerRadius ?? 0.15, 0), maxRadius)
  return { topLeft: radius, topRight: radius, bottomRight: radius, bottomLeft: radius }
}

function insetCornerRadii(radii: CornerRadii, inset: number, width: number, height: number) {
  return normalizeCornerRadii(
    {
      topLeft: Math.max(radii.topLeft - inset, 0),
      topRight: Math.max(radii.topRight - inset, 0),
      bottomRight: Math.max(radii.bottomRight - inset, 0),
      bottomLeft: Math.max(radii.bottomLeft - inset, 0),
    },
    width,
    height,
  )
}

function createRoundedShape(
  left: number,
  right: number,
  bottom: number,
  top: number,
  radii: CornerRadii,
) {
  const shape = new THREE.Shape()
  const { topLeft, topRight, bottomRight, bottomLeft } = radii

  shape.moveTo(left + bottomLeft, bottom)
  shape.lineTo(right - bottomRight, bottom)
  if (bottomRight > 1e-6) {
    shape.absarc(right - bottomRight, bottom + bottomRight, bottomRight, -Math.PI / 2, 0, false)
  } else {
    shape.lineTo(right, bottom)
  }

  shape.lineTo(right, top - topRight)
  if (topRight > 1e-6) {
    shape.absarc(right - topRight, top - topRight, topRight, 0, Math.PI / 2, false)
  } else {
    shape.lineTo(right, top)
  }

  shape.lineTo(left + topLeft, top)
  if (topLeft > 1e-6) {
    shape.absarc(left + topLeft, top - topLeft, topLeft, Math.PI / 2, Math.PI, false)
  } else {
    shape.lineTo(left, top)
  }

  shape.lineTo(left, bottom + bottomLeft)
  if (bottomLeft > 1e-6) {
    shape.absarc(left + bottomLeft, bottom + bottomLeft, bottomLeft, Math.PI, Math.PI * 1.5, false)
  } else {
    shape.lineTo(left, bottom)
  }

  shape.closePath()
  return shape
}

function createRoundedFrameShape(
  width: number,
  height: number,
  frameThickness: number,
  outerRadii: CornerRadii,
) {
  const halfWidth = width / 2
  const bottom = -height / 2
  const top = height / 2
  const outer = createRoundedShape(-halfWidth, halfWidth, bottom, top, outerRadii)
  const inset = Math.min(frameThickness, width / 2 - 0.005, height / 2 - 0.005)

  if (inset <= 0.001) return outer

  const innerLeft = -halfWidth + inset
  const innerRight = halfWidth - inset
  const innerBottom = bottom + inset
  const innerTop = top - inset
  const innerRadii = insetCornerRadii(
    outerRadii,
    inset,
    innerRight - innerLeft,
    innerTop - innerBottom,
  )
  const holeShape = createRoundedShape(innerLeft, innerRight, innerBottom, innerTop, innerRadii)
  const hole = new THREE.Path(holeShape.getPoints(32).reverse())
  outer.holes.push(hole)

  return outer
}

function getClampedArchHeight(width: number, height: number, archHeight: number | undefined) {
  return Math.min(Math.max(archHeight ?? width / 2, 0.01), Math.max(height, 0.01))
}

function createArchShape(
  left: number,
  right: number,
  bottom: number,
  top: number,
  archHeight: number,
) {
  const centerX = (left + right) / 2
  const halfWidth = (right - left) / 2
  const clampedArchHeight = getClampedArchHeight(right - left, top - bottom, archHeight)
  const springY = top - clampedArchHeight
  const shape = new THREE.Shape()
  const segments = 32

  shape.moveTo(left, bottom)
  shape.lineTo(right, bottom)
  shape.lineTo(right, springY)
  for (let index = 1; index <= segments; index += 1) {
    const x = right + (left - right) * (index / segments)
    shape.lineTo(x, getArchBoundaryY(x - centerX, halfWidth, springY, clampedArchHeight))
  }
  shape.lineTo(left, bottom)
  shape.closePath()
  return shape
}

function createArchedFrameShape(
  width: number,
  height: number,
  archHeight: number,
  frameThickness: number,
) {
  const halfWidth = width / 2
  const bottom = -height / 2
  const top = height / 2
  const outer = createArchShape(-halfWidth, halfWidth, bottom, top, archHeight)
  const inset = Math.min(frameThickness, width / 2 - 0.005, height / 2 - 0.005)

  if (inset <= 0.001) return outer

  const innerLeft = -halfWidth + inset
  const innerRight = halfWidth - inset
  const innerBottom = bottom + inset
  const innerTop = top - inset
  const innerArchHeight = getClampedArchHeight(
    innerRight - innerLeft,
    innerTop - innerBottom,
    archHeight - inset,
  )
  const hole = new THREE.Path(
    createArchShape(innerLeft, innerRight, innerBottom, innerTop, innerArchHeight)
      .getPoints(32)
      .reverse(),
  )
  outer.holes.push(hole)

  return outer
}

function getArchBoundaryY(x: number, halfWidth: number, springY: number, archHeight: number) {
  if (halfWidth <= 1e-6) return springY
  const t = Math.min(Math.abs(x) / halfWidth, 1)
  return springY + archHeight * Math.sqrt(Math.max(1 - t * t, 0))
}

function getArchedOpeningHalfWidthAtY(
  y: number,
  halfWidth: number,
  springY: number,
  archHeight: number,
) {
  if (y <= springY || archHeight <= 1e-6) return halfWidth
  const normalizedY = Math.min(Math.max((y - springY) / archHeight, 0), 1)
  return halfWidth * Math.sqrt(Math.max(1 - normalizedY * normalizedY, 0))
}

function getRoundedBoundaryYAtX(
  x: number,
  left: number,
  right: number,
  top: number,
  radii: CornerRadii,
) {
  if (radii.topLeft > 1e-6 && x < left + radii.topLeft) {
    const centerX = left + radii.topLeft
    const centerY = top - radii.topLeft
    const dx = x - centerX
    return centerY + Math.sqrt(Math.max(radii.topLeft * radii.topLeft - dx * dx, 0))
  }

  if (radii.topRight > 1e-6 && x > right - radii.topRight) {
    const centerX = right - radii.topRight
    const centerY = top - radii.topRight
    const dx = x - centerX
    return centerY + Math.sqrt(Math.max(radii.topRight * radii.topRight - dx * dx, 0))
  }

  return top
}

function getRoundedBottomBoundaryYAtX(
  x: number,
  left: number,
  right: number,
  bottom: number,
  radii: CornerRadii,
) {
  if (radii.bottomLeft > 1e-6 && x < left + radii.bottomLeft) {
    const centerX = left + radii.bottomLeft
    const centerY = bottom + radii.bottomLeft
    const dx = x - centerX
    return centerY - Math.sqrt(Math.max(radii.bottomLeft * radii.bottomLeft - dx * dx, 0))
  }

  if (radii.bottomRight > 1e-6 && x > right - radii.bottomRight) {
    const centerX = right - radii.bottomRight
    const centerY = bottom + radii.bottomRight
    const dx = x - centerX
    return centerY - Math.sqrt(Math.max(radii.bottomRight * radii.bottomRight - dx * dx, 0))
  }

  return bottom
}

function getRoundedHorizontalBoundsAtY(
  y: number,
  left: number,
  right: number,
  top: number,
  radii: CornerRadii,
) {
  let minX = left
  let maxX = right

  if (radii.topLeft > 1e-6 && y > top - radii.topLeft) {
    const centerX = left + radii.topLeft
    const centerY = top - radii.topLeft
    const dy = y - centerY
    minX = centerX - Math.sqrt(Math.max(radii.topLeft * radii.topLeft - dy * dy, 0))
  }

  if (radii.topRight > 1e-6 && y > top - radii.topRight) {
    const centerX = right - radii.topRight
    const centerY = top - radii.topRight
    const dy = y - centerY
    maxX = centerX + Math.sqrt(Math.max(radii.topRight * radii.topRight - dy * dy, 0))
  }

  return { minX, maxX }
}

function addRoundedWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const {
    width,
    height,
    frameDepth,
    frameThickness,
    columnRatios,
    rowRatios,
    columnDividerThickness,
    rowDividerThickness,
    sill,
  } = node
  const halfWidth = width / 2
  const bottom = -height / 2
  const top = height / 2
  const outerRadii = getWindowRoundedRadii(node, width, height)
  const inset = Math.max(0, Math.min(frameThickness, width / 2 - 0.005, height / 2 - 0.005))
  const innerLeft = -halfWidth + inset
  const innerRight = halfWidth - inset
  const innerBottom = bottom + inset
  const innerTop = top - inset
  const innerW = innerRight - innerLeft
  const innerH = innerTop - innerBottom
  const innerRadii = insetCornerRadii(outerRadii, inset, innerW, innerH)

  currentWindowSlot = 'frame'
  addShape(
    mesh,
    baseMaterial,
    createRoundedFrameShape(width, height, inset, outerRadii),
    frameDepth,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const glassDepth = windowDepths(frameDepth).glass
    currentWindowSlot = 'glass'
    addShape(
      mesh,
      glassMaterial,
      createRoundedShape(innerLeft, innerRight, innerBottom, innerTop, innerRadii),
      glassDepth,
    )

    const numCols = columnRatios.length
    const numRows = rowRatios.length
    const usableW = innerW - (numCols - 1) * columnDividerThickness
    const usableH = innerH - (numRows - 1) * rowDividerThickness
    const colSum = columnRatios.reduce((a, b) => a + b, 0)
    const rowSum = rowRatios.reduce((a, b) => a + b, 0)
    const colWidths = columnRatios.map((r) => (r / colSum) * usableW)
    const rowHeights = rowRatios.map((r) => (r / rowSum) * usableH)

    let x = innerLeft
    currentWindowSlot = 'frame'
    for (let c = 0; c < numCols - 1; c++) {
      x += colWidths[c]!
      const x1 = x
      const x2 = x + columnDividerThickness
      const dividerTop = Math.min(
        getRoundedBoundaryYAtX(x1, innerLeft, innerRight, innerTop, innerRadii),
        getRoundedBoundaryYAtX(x2, innerLeft, innerRight, innerTop, innerRadii),
      )
      if (dividerTop > innerBottom + 0.01) {
        addShape(
          mesh,
          baseMaterial,
          createRectShape(x1, x2, innerBottom, dividerTop),
          windowDepths(frameDepth).bar,
        )
      }
      x += columnDividerThickness
    }

    let y = innerTop
    currentWindowSlot = 'frame'
    for (let r = 0; r < numRows - 1; r++) {
      y -= rowHeights[r]!
      const yTop = y
      const yBottom = y - rowDividerThickness
      const { minX, maxX } = getRoundedHorizontalBoundsAtY(
        yTop,
        innerLeft,
        innerRight,
        innerTop,
        innerRadii,
      )
      if (maxX - minX > 0.01 && yTop > innerBottom) {
        addShape(
          mesh,
          baseMaterial,
          createRectShape(minX, maxX, Math.max(yBottom, innerBottom), yTop),
          windowDepths(frameDepth).bar,
        )
      }
      y -= rowDividerThickness
    }
  }

  if (sill) addSill(mesh, node)
}

function addArchedWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const {
    width,
    height,
    frameDepth,
    frameThickness,
    columnRatios,
    rowRatios,
    columnDividerThickness,
    rowDividerThickness,
    sill,
  } = node
  const halfWidth = width / 2
  const bottom = -height / 2
  const top = height / 2
  const archHeight = getClampedArchHeight(width, height, node.archHeight)
  const inset = Math.max(0, Math.min(frameThickness, width / 2 - 0.005, height / 2 - 0.005))
  const innerLeft = -halfWidth + inset
  const innerRight = halfWidth - inset
  const innerBottom = bottom + inset
  const innerTop = top - inset
  const innerW = innerRight - innerLeft
  const innerH = innerTop - innerBottom
  const innerArchHeight = getClampedArchHeight(innerW, innerH, archHeight - inset)
  const innerSpringY = innerTop - innerArchHeight

  currentWindowSlot = 'frame'
  addShape(mesh, baseMaterial, createArchedFrameShape(width, height, archHeight, inset), frameDepth)

  if (innerW > 0.01 && innerH > 0.01) {
    const glassDepth = windowDepths(frameDepth).glass
    currentWindowSlot = 'glass'
    addShape(
      mesh,
      glassMaterial,
      createArchShape(innerLeft, innerRight, innerBottom, innerTop, innerArchHeight),
      glassDepth,
    )

    const numCols = columnRatios.length
    const numRows = rowRatios.length
    const usableW = innerW - (numCols - 1) * columnDividerThickness
    const usableH = innerH - (numRows - 1) * rowDividerThickness
    const colSum = columnRatios.reduce((a, b) => a + b, 0)
    const rowSum = rowRatios.reduce((a, b) => a + b, 0)
    const colWidths = columnRatios.map((r) => (r / colSum) * usableW)
    const rowHeights = rowRatios.map((r) => (r / rowSum) * usableH)
    const innerHalfWidth = innerW / 2

    let x = innerLeft
    currentWindowSlot = 'frame'
    for (let c = 0; c < numCols - 1; c++) {
      x += colWidths[c]!
      const x1 = x
      const x2 = x + columnDividerThickness
      const dividerTop = Math.min(
        getArchBoundaryY(x1, innerHalfWidth, innerSpringY, innerArchHeight),
        getArchBoundaryY(x2, innerHalfWidth, innerSpringY, innerArchHeight),
      )
      if (dividerTop > innerBottom + 0.01) {
        addShape(
          mesh,
          baseMaterial,
          createRectShape(x1, x2, innerBottom, dividerTop),
          windowDepths(frameDepth).bar,
        )
      }
      x += columnDividerThickness
    }

    let y = innerTop
    currentWindowSlot = 'frame'
    for (let r = 0; r < numRows - 1; r++) {
      y -= rowHeights[r]!
      const yTop = y
      const yBottom = y - rowDividerThickness
      const halfAtTop = getArchedOpeningHalfWidthAtY(
        yTop,
        innerHalfWidth,
        innerSpringY,
        innerArchHeight,
      )
      const x1 = -halfAtTop
      const x2 = halfAtTop
      if (x2 - x1 > 0.01 && yTop > innerBottom) {
        addShape(
          mesh,
          baseMaterial,
          createRectShape(x1, x2, Math.max(yBottom, innerBottom), yTop),
          windowDepths(frameDepth).bar,
        )
      }
      y -= rowDividerThickness
    }
  }

  if (sill) addSill(mesh, node)
}

function getWindowRenderOpenAmount(node: WindowNode) {
  const runtimeValue = useInteractive.getState().windows[node.id]?.operationState
  return Math.min(Math.max(runtimeValue ?? node.operationState ?? 0, 0), 1)
}

function getWindowRenderShutterAmount(
  node: WindowNode,
  field: 'shutterOpen' | 'rollerShutterOpen',
) {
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

function getAwningDirection(node: WindowNode) {
  return node.windowType === 'hopper' ? 'down' : (node.awningDirection ?? 'up')
}

function isRectangleOnlyWindowType(node: WindowNode) {
  return (
    node.windowType === 'tilt-turn' ||
    node.windowType === 'sliding' ||
    node.windowType === 'single-hung' ||
    node.windowType === 'double-hung' ||
    node.windowType === 'bay' ||
    node.windowType === 'bow'
  )
}

function addSlidingWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node

  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  // Outer frame.
  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    -width / 2 + frameThickness / 2,
    0,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    width / 2 - frameThickness / 2,
    0,
    0,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const glassDepth = windowDepths(frameDepth).glass
    const railThickness = Math.max(frameThickness * 0.55, 0.025)
    const trackThickness = Math.max(frameThickness * 0.35, 0.018)
    const panelOverlap = Math.min(Math.max(frameThickness * 0.9, 0.04), innerW * 0.12)
    const openAmount = getWindowRenderOpenAmount(node)
    const travel = Math.max(innerW / 2 - panelOverlap, 0) * openAmount
    const panelWidth = (innerW + panelOverlap) / 2
    const leftPanelBaseX = -innerW / 4 - panelOverlap / 4
    const leftPanelX = leftPanelBaseX + travel
    const rightPanelX = innerW / 4 + panelOverlap / 4
    const leftZ = frameDepth * 0.16
    const rightZ = -frameDepth * 0.12
    const panelH = Math.max(innerH - trackThickness * 2, 0.01)
    const activePanel = new THREE.Group()

    activePanel.name = SLIDING_WINDOW_ACTIVE_PANEL_NAME
    activePanel.position.set(leftPanelX, 0, leftZ)
    mesh.add(activePanel)

    // Twin tracks signal the sliding operation without adding editor-only state.
    currentWindowSlot = 'frame'
    addBox(
      mesh,
      baseMaterial,
      innerW,
      trackThickness,
      frameDepth,
      0,
      innerH / 2 - trackThickness / 2,
      0,
    )
    addBox(
      mesh,
      baseMaterial,
      innerW,
      trackThickness,
      frameDepth,
      0,
      -innerH / 2 + trackThickness / 2,
      0,
    )

    currentWindowSlot = 'glass'
    addBox(activePanel, glassMaterial, panelWidth, panelH, glassDepth, 0, 0, 0)
    addBox(mesh, glassMaterial, panelWidth, panelH, glassDepth, rightPanelX, 0, rightZ)

    // The right sash stays fixed. The left sash is the active panel that slides across it.
    currentWindowSlot = 'frame'
    addBox(
      activePanel,
      baseMaterial,
      railThickness,
      panelH,
      windowDepths(frameDepth).sash,
      -panelWidth / 2 + railThickness / 2,
      0,
      0,
    )
    addBox(
      mesh,
      baseMaterial,
      railThickness,
      panelH,
      windowDepths(frameDepth).sash,
      rightPanelX + panelWidth / 2 - railThickness / 2,
      0,
      rightZ,
    )
    addBox(
      activePanel,
      baseMaterial,
      railThickness,
      panelH,
      windowDepths(frameDepth).sash,
      panelWidth / 2 - railThickness / 2,
      0,
      0,
    )
    addBox(
      mesh,
      baseMaterial,
      railThickness,
      panelH,
      windowDepths(frameDepth).sash,
      rightPanelX - panelWidth / 2 + railThickness / 2,
      0,
      rightZ,
    )
  }

  if (sill) addSill(mesh, node)
}

function addRectCasementSash(
  parent: THREE.Object3D,
  name: string,
  panelW: number,
  panelH: number,
  frameThickness: number,
  frameDepth: number,
  pivotX: number,
  sashCenterX: number,
  rotationY: number,
) {
  const sash = new THREE.Group()
  const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
  const sashDepth = windowDepths(frameDepth).sash
  const glassDepth = windowDepths(frameDepth).glass
  const glassW = Math.max(panelW - 2 * sashFrameThickness, 0.01)
  const glassH = Math.max(panelH - 2 * sashFrameThickness, 0.01)

  sash.name = name
  sash.position.set(pivotX, 0, frameDepth * 0.06)
  sash.rotation.y = rotationY
  parent.add(sash)

  currentWindowSlot = 'frame'
  addBox(
    sash,
    baseMaterial,
    panelW,
    sashFrameThickness,
    sashDepth,
    sashCenterX,
    panelH / 2 - sashFrameThickness / 2,
    0,
  )
  addBox(
    sash,
    baseMaterial,
    panelW,
    sashFrameThickness,
    sashDepth,
    sashCenterX,
    -panelH / 2 + sashFrameThickness / 2,
    0,
  )
  addBox(
    sash,
    baseMaterial,
    sashFrameThickness,
    panelH,
    sashDepth,
    sashCenterX - panelW / 2 + sashFrameThickness / 2,
    0,
    0,
  )
  addBox(
    sash,
    baseMaterial,
    sashFrameThickness,
    panelH,
    sashDepth,
    sashCenterX + panelW / 2 - sashFrameThickness / 2,
    0,
    0,
  )
  currentWindowSlot = 'glass'
  addBox(sash, glassMaterial, glassW, glassH, glassDepth, sashCenterX, 0, sashDepth * 0.08)

  disableSubtreeRaycastIfSwung(sash, rotationY)
}

function createFrenchArchLeafShape(
  leafW: number,
  leafH: number,
  fullW: number,
  springY: number,
  archHeight: number,
  side: 'left' | 'right',
  inset = 0,
) {
  const left = -leafW / 2 + inset
  const right = leafW / 2 - inset
  const bottom = -leafH / 2 + inset
  const halfFullW = fullW / 2
  const xOffset = side === 'left' ? -leafW / 2 : leafW / 2
  const shape = new THREE.Shape()
  const segments = 32

  const topAt = (localX: number) =>
    Math.max(
      bottom + 0.01,
      getArchBoundaryY(localX + xOffset, halfFullW, springY, archHeight) - inset,
    )

  shape.moveTo(left, bottom)
  shape.lineTo(right, bottom)
  shape.lineTo(right, topAt(right))
  for (let index = 1; index <= segments; index += 1) {
    const x = right + (left - right) * (index / segments)
    shape.lineTo(x, topAt(x))
  }
  shape.lineTo(left, bottom)
  shape.closePath()
  return shape
}

function createFrenchArchLeafFrameShape(
  leafW: number,
  leafH: number,
  fullW: number,
  springY: number,
  archHeight: number,
  frameThickness: number,
  side: 'left' | 'right',
) {
  const outer = createFrenchArchLeafShape(leafW, leafH, fullW, springY, archHeight, side)
  const inset = Math.min(frameThickness, leafW / 2 - 0.005, leafH / 2 - 0.005)

  if (inset <= 0.001) return outer

  const hole = new THREE.Path(
    createFrenchArchLeafShape(leafW, leafH, fullW, springY, archHeight, side, inset)
      .getPoints(32)
      .reverse(),
  )
  outer.holes.push(hole)
  return outer
}

function createFrenchRoundedLeafShape(
  leafW: number,
  leafH: number,
  fullW: number,
  fullRadii: CornerRadii,
  side: 'left' | 'right',
  inset = 0,
) {
  const left = -leafW / 2 + inset
  const right = leafW / 2 - inset
  const bottom = -leafH / 2 + inset
  const top = leafH / 2 - inset
  const fullLeft = -fullW / 2 + inset
  const fullRight = fullW / 2 - inset
  const globalOffset = side === 'left' ? -leafW / 2 : leafW / 2
  const radii =
    inset > 0 ? insetCornerRadii(fullRadii, inset, fullRight - fullLeft, top - bottom) : fullRadii
  const shape = new THREE.Shape()
  const segments = 32
  const topAt = (localX: number) =>
    getRoundedBoundaryYAtX(localX + globalOffset, fullLeft, fullRight, top, radii)
  const bottomAt = (localX: number) =>
    getRoundedBottomBoundaryYAtX(localX + globalOffset, fullLeft, fullRight, bottom, radii)

  shape.moveTo(right, bottomAt(right))
  shape.lineTo(right, topAt(right))

  for (let index = 1; index <= segments; index += 1) {
    const x = right + (left - right) * (index / segments)
    shape.lineTo(x, topAt(x))
  }

  shape.lineTo(left, bottomAt(left))

  for (let index = 1; index <= segments; index += 1) {
    const x = left + (right - left) * (index / segments)
    shape.lineTo(x, bottomAt(x))
  }

  shape.closePath()
  return shape
}

function createFrenchRoundedLeafFrameShape(
  leafW: number,
  leafH: number,
  fullW: number,
  fullRadii: CornerRadii,
  frameThickness: number,
  side: 'left' | 'right',
) {
  const outer = createFrenchRoundedLeafShape(leafW, leafH, fullW, fullRadii, side)
  const inset = Math.min(frameThickness, leafW / 2 - 0.005, leafH / 2 - 0.005)

  if (inset <= 0.001) return outer

  const hole = new THREE.Path(
    createFrenchRoundedLeafShape(leafW, leafH, fullW, fullRadii, side, inset)
      .getPoints(32)
      .reverse(),
  )
  outer.holes.push(hole)
  return outer
}

function addShapedFrenchCasementSash(
  parent: THREE.Object3D,
  node: WindowNode,
  name: string,
  side: 'left' | 'right',
  fullW: number,
  leafW: number,
  leafH: number,
  frameThickness: number,
  frameDepth: number,
  pivotX: number,
  sashCenterX: number,
  rotationY: number,
) {
  const sash = new THREE.Group()
  const sashVisual = new THREE.Group()
  const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
  const sashDepth = windowDepths(frameDepth).sash
  const glassDepth = windowDepths(frameDepth).glass

  sash.name = name
  sash.position.set(pivotX, 0, frameDepth * 0.06)
  sash.rotation.y = rotationY
  sashVisual.position.x = sashCenterX
  sash.add(sashVisual)
  parent.add(sash)

  if (node.openingShape === 'arch') {
    const outerArchHeight = getClampedArchHeight(node.width, node.height, node.archHeight)
    const sashArchHeight = getClampedArchHeight(fullW, leafH, outerArchHeight - frameThickness)
    const sashSpringY = node.height / 2 - outerArchHeight
    currentWindowSlot = 'frame'
    addShape(
      sashVisual,
      baseMaterial,
      createFrenchArchLeafFrameShape(
        leafW,
        leafH,
        fullW,
        sashSpringY,
        sashArchHeight,
        sashFrameThickness,
        side,
      ),
      sashDepth,
    )
    const glassInset = Math.min(sashFrameThickness, leafW / 2 - 0.005, leafH / 2 - 0.005)
    if (glassInset > 0.001) {
      currentWindowSlot = 'glass'
      addShape(
        sashVisual,
        glassMaterial,
        createFrenchArchLeafShape(
          leafW,
          leafH,
          fullW,
          sashSpringY,
          sashArchHeight,
          side,
          glassInset,
        ),
        glassDepth,
        sashDepth * 0.08,
      )
    }
    disableSubtreeRaycastIfSwung(sash, rotationY)
    return
  }

  const frameRadii = insetCornerRadii(
    getWindowRoundedRadii(node, node.width, node.height),
    frameThickness,
    fullW,
    leafH,
  )
  currentWindowSlot = 'frame'
  addShape(
    sashVisual,
    baseMaterial,
    createFrenchRoundedLeafFrameShape(leafW, leafH, fullW, frameRadii, sashFrameThickness, side),
    sashDepth,
  )
  const glassInset = Math.min(sashFrameThickness, leafW / 2 - 0.005, leafH / 2 - 0.005)
  if (glassInset > 0.001) {
    currentWindowSlot = 'glass'
    addShape(
      sashVisual,
      glassMaterial,
      createFrenchRoundedLeafShape(leafW, leafH, fullW, frameRadii, side, glassInset),
      glassDepth,
      sashDepth * 0.08,
    )
  }
  disableSubtreeRaycastIfSwung(sash, rotationY)
}

function addFrenchCasementWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node
  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  // Fixed outer frame.
  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    -width / 2 + frameThickness / 2,
    0,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    width / 2 - frameThickness / 2,
    0,
    0,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const openAngle = getWindowRenderOpenAmount(node) * (Math.PI / 2)
    const leafW = innerW / 2
    addRectCasementSash(
      mesh,
      FRENCH_CASEMENT_LEFT_SASH_NAME,
      leafW,
      innerH,
      frameThickness,
      frameDepth,
      -innerW / 2,
      leafW / 2,
      -openAngle,
    )
    addRectCasementSash(
      mesh,
      FRENCH_CASEMENT_RIGHT_SASH_NAME,
      leafW,
      innerH,
      frameThickness,
      frameDepth,
      innerW / 2,
      -leafW / 2,
      openAngle,
    )
  }

  if (sill) addSill(mesh, node)
}

function addShapedCasementWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node
  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  if (node.openingShape === 'arch') {
    currentWindowSlot = 'frame'
    addShape(
      mesh,
      baseMaterial,
      createArchedFrameShape(
        width,
        height,
        getClampedArchHeight(width, height, node.archHeight),
        frameThickness,
      ),
      frameDepth,
    )
  } else {
    currentWindowSlot = 'frame'
    addShape(
      mesh,
      baseMaterial,
      createRoundedFrameShape(
        width,
        height,
        frameThickness,
        getWindowRoundedRadii(node, width, height),
      ),
      frameDepth,
    )
  }

  if ((node.casementStyle ?? 'single') === 'french') {
    if (innerW > 0.01 && innerH > 0.01) {
      const openAngle = getWindowRenderOpenAmount(node) * (Math.PI / 2)
      const leafW = innerW / 2
      addShapedFrenchCasementSash(
        mesh,
        node,
        FRENCH_CASEMENT_LEFT_SASH_NAME,
        'left',
        innerW,
        leafW,
        innerH,
        frameThickness,
        frameDepth,
        -innerW / 2,
        leafW / 2,
        -openAngle,
      )
      addShapedFrenchCasementSash(
        mesh,
        node,
        FRENCH_CASEMENT_RIGHT_SASH_NAME,
        'right',
        innerW,
        leafW,
        innerH,
        frameThickness,
        frameDepth,
        innerW / 2,
        -leafW / 2,
        openAngle,
      )
    }

    if (sill) addSill(mesh, node)
    return
  }

  if (innerW > 0.01 && innerH > 0.01) {
    const openAmount = getWindowRenderOpenAmount(node)
    const openAngle = openAmount * (Math.PI / 2)
    const hingeSide = node.hingesSide ?? 'left'
    const hingeSign = hingeSide === 'left' ? -1 : 1
    const pivotX = hingeSide === 'left' ? -innerW / 2 : innerW / 2
    const sashCenterX = hingeSide === 'left' ? innerW / 2 : -innerW / 2
    const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
    const sashDepth = windowDepths(frameDepth).sash
    const glassDepth = windowDepths(frameDepth).glass
    const sash = new THREE.Group()
    const sashVisual = new THREE.Group()

    sash.name = CASEMENT_WINDOW_SASH_NAME
    sash.position.set(pivotX, 0, frameDepth * 0.06)
    sash.rotation.y = hingeSign * openAngle
    sashVisual.position.x = sashCenterX
    sash.add(sashVisual)
    mesh.add(sash)

    if (node.openingShape === 'arch') {
      const sashArchHeight = getClampedArchHeight(
        innerW,
        innerH,
        (node.archHeight ?? innerW / 2) - frameThickness,
      )
      currentWindowSlot = 'frame'
      addShape(
        sashVisual,
        baseMaterial,
        createArchedFrameShape(innerW, innerH, sashArchHeight, sashFrameThickness),
        sashDepth,
      )
      const glassInset = Math.min(sashFrameThickness, innerW / 2 - 0.005, innerH / 2 - 0.005)
      if (glassInset > 0.001) {
        const glassW = innerW - 2 * glassInset
        const glassH = innerH - 2 * glassInset
        currentWindowSlot = 'glass'
        addShape(
          sashVisual,
          glassMaterial,
          createArchShape(
            -glassW / 2,
            glassW / 2,
            -glassH / 2,
            glassH / 2,
            getClampedArchHeight(glassW, glassH, sashArchHeight - glassInset),
          ),
          glassDepth,
          sashDepth * 0.08,
        )
      }
    } else {
      const outerRadii = getWindowRoundedRadii(node, innerW, innerH)
      currentWindowSlot = 'frame'
      addShape(
        sashVisual,
        baseMaterial,
        createRoundedFrameShape(innerW, innerH, sashFrameThickness, outerRadii),
        sashDepth,
      )
      const glassInset = Math.min(sashFrameThickness, innerW / 2 - 0.005, innerH / 2 - 0.005)
      if (glassInset > 0.001) {
        const glassW = innerW - 2 * glassInset
        const glassH = innerH - 2 * glassInset
        currentWindowSlot = 'glass'
        addShape(
          sashVisual,
          glassMaterial,
          createRoundedShape(
            -glassW / 2,
            glassW / 2,
            -glassH / 2,
            glassH / 2,
            insetCornerRadii(outerRadii, glassInset, glassW, glassH),
          ),
          glassDepth,
          sashDepth * 0.08,
        )
      }
    }

    disableSubtreeRaycastIfSwung(sash, sash.rotation.y)
  }

  if (sill) addSill(mesh, node)
}

function addCasementWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node

  if (node.openingShape === 'rounded' || node.openingShape === 'arch') {
    addShapedCasementWindowVisuals(node, mesh)
    return
  }

  if ((node.casementStyle ?? 'single') === 'french') {
    addFrenchCasementWindowVisuals(node, mesh)
    return
  }

  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  // Fixed outer frame.
  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    -width / 2 + frameThickness / 2,
    0,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    width / 2 - frameThickness / 2,
    0,
    0,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const openAmount = getWindowRenderOpenAmount(node)
    const openAngle = openAmount * (Math.PI / 2)
    const hingeSide = node.hingesSide ?? 'left'
    const hingeSign = hingeSide === 'left' ? -1 : 1
    const sash = new THREE.Group()
    const pivotX = hingeSide === 'left' ? -innerW / 2 : innerW / 2
    const sashCenterX = hingeSide === 'left' ? innerW / 2 : -innerW / 2
    const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
    const sashDepth = windowDepths(frameDepth).sash
    const glassDepth = windowDepths(frameDepth).glass
    const glassW = Math.max(innerW - 2 * sashFrameThickness, 0.01)
    const glassH = Math.max(innerH - 2 * sashFrameThickness, 0.01)

    sash.name = CASEMENT_WINDOW_SASH_NAME
    sash.position.set(pivotX, 0, frameDepth * 0.06)
    sash.rotation.y = hingeSign * openAngle
    mesh.add(sash)

    currentWindowSlot = 'frame'
    addBox(
      sash,
      baseMaterial,
      innerW,
      sashFrameThickness,
      sashDepth,
      sashCenterX,
      innerH / 2 - sashFrameThickness / 2,
      0,
    )
    addBox(
      sash,
      baseMaterial,
      innerW,
      sashFrameThickness,
      sashDepth,
      sashCenterX,
      -innerH / 2 + sashFrameThickness / 2,
      0,
    )
    addBox(
      sash,
      baseMaterial,
      sashFrameThickness,
      innerH,
      sashDepth,
      sashCenterX - innerW / 2 + sashFrameThickness / 2,
      0,
      0,
    )
    addBox(
      sash,
      baseMaterial,
      sashFrameThickness,
      innerH,
      sashDepth,
      sashCenterX + innerW / 2 - sashFrameThickness / 2,
      0,
      0,
    )
    currentWindowSlot = 'glass'
    addBox(sash, glassMaterial, glassW, glassH, glassDepth, sashCenterX, 0, sashDepth * 0.08)

    disableSubtreeRaycastIfSwung(sash, sash.rotation.y)
  }

  if (sill) addSill(mesh, node)
}

function addTiltTurnWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness: rail } = node
  const innerW = width - 2 * rail
  const innerH = height - 2 * rail
  currentWindowSlot = 'frame'
  for (const side of [-1, 1]) {
    addBox(mesh, baseMaterial, width, rail, frameDepth, 0, (side * (height - rail)) / 2, 0)
    addBox(mesh, baseMaterial, rail, innerH, frameDepth, (side * (width - rail)) / 2, 0, 0)
  }
  if (innerW > 0.01 && innerH > 0.01) {
    const turn = node.tiltTurnMode === 'turn'
    const side = node.hingesSide === 'right' ? 1 : -1
    const sash = new THREE.Group()
    sash.name = TILT_TURN_WINDOW_SASH_NAME
    sash.position.set(turn ? (side * innerW) / 2 : 0, turn ? 0 : -innerH / 2, frameDepth * 0.06)
    const content = new THREE.Group()
    content.position.set(turn ? (-side * innerW) / 2 : 0, turn ? 0 : innerH / 2, 0)
    sash.add(content)
    mesh.add(sash)
    const sashRail = Math.max(rail * 0.72, 0.032)
    addHungSash(
      content,
      innerW,
      innerH,
      sashRail,
      frameDepth,
      windowDepths(frameDepth).glass,
      Math.max(innerW - 2 * sashRail, 0.01),
      Math.max(innerH - 2 * sashRail, 0.01),
    )
  }
  if (node.sill) addSill(mesh, node)
}

function addAwningWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node

  if (node.openingShape === 'rounded' || node.openingShape === 'arch') {
    addShapedAwningWindowVisuals(node, mesh)
    return
  }

  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  // Fixed outer frame.
  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    -width / 2 + frameThickness / 2,
    0,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    width / 2 - frameThickness / 2,
    0,
    0,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const openAmount = getWindowRenderOpenAmount(node)
    const openAngle = openAmount * (Math.PI / 3)
    const isDownward = getAwningDirection(node) === 'down'
    const sash = new THREE.Group()
    const pivotY = isDownward ? -innerH / 2 : innerH / 2
    const sashCenterY = isDownward ? innerH / 2 : -innerH / 2
    const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
    const sashDepth = windowDepths(frameDepth).sash
    const glassDepth = windowDepths(frameDepth).glass
    const glassW = Math.max(innerW - 2 * sashFrameThickness, 0.01)
    const glassH = Math.max(innerH - 2 * sashFrameThickness, 0.01)

    sash.name = AWNING_WINDOW_SASH_NAME
    sash.position.set(0, pivotY, frameDepth * 0.06)
    sash.rotation.x = -openAngle
    mesh.add(sash)

    currentWindowSlot = 'frame'
    addBox(
      sash,
      baseMaterial,
      innerW,
      sashFrameThickness,
      sashDepth,
      0,
      sashCenterY + innerH / 2 - sashFrameThickness / 2,
      0,
    )
    addBox(
      sash,
      baseMaterial,
      innerW,
      sashFrameThickness,
      sashDepth,
      0,
      sashCenterY - innerH / 2 + sashFrameThickness / 2,
      0,
    )
    addBox(
      sash,
      baseMaterial,
      sashFrameThickness,
      innerH,
      sashDepth,
      -innerW / 2 + sashFrameThickness / 2,
      sashCenterY,
      0,
    )
    addBox(
      sash,
      baseMaterial,
      sashFrameThickness,
      innerH,
      sashDepth,
      innerW / 2 - sashFrameThickness / 2,
      sashCenterY,
      0,
    )
    currentWindowSlot = 'glass'
    addBox(sash, glassMaterial, glassW, glassH, glassDepth, 0, sashCenterY, sashDepth * 0.08)
  }

  if (sill) addSill(mesh, node)
}

function addShapedAwningWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node
  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  if (node.openingShape === 'arch') {
    currentWindowSlot = 'frame'
    addShape(
      mesh,
      baseMaterial,
      createArchedFrameShape(
        width,
        height,
        getClampedArchHeight(width, height, node.archHeight),
        frameThickness,
      ),
      frameDepth,
    )
  } else {
    currentWindowSlot = 'frame'
    addShape(
      mesh,
      baseMaterial,
      createRoundedFrameShape(
        width,
        height,
        frameThickness,
        getWindowRoundedRadii(node, width, height),
      ),
      frameDepth,
    )
  }

  if (innerW > 0.01 && innerH > 0.01) {
    const openAmount = getWindowRenderOpenAmount(node)
    const openAngle = openAmount * (Math.PI / 3)
    const isDownward = getAwningDirection(node) === 'down'
    const pivotY = isDownward ? -innerH / 2 : innerH / 2
    const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
    const sashDepth = windowDepths(frameDepth).sash
    const glassDepth = windowDepths(frameDepth).glass
    const sash = new THREE.Group()
    const sashVisual = new THREE.Group()

    sash.name = AWNING_WINDOW_SASH_NAME
    sash.position.set(0, pivotY, frameDepth * 0.06)
    sash.rotation.x = -openAngle
    sashVisual.position.y = isDownward ? innerH / 2 : -innerH / 2
    sash.add(sashVisual)
    mesh.add(sash)

    if (node.openingShape === 'arch') {
      const sashArchHeight = getClampedArchHeight(
        innerW,
        innerH,
        (node.archHeight ?? innerW / 2) - frameThickness,
      )
      currentWindowSlot = 'frame'
      addShape(
        sashVisual,
        baseMaterial,
        createArchedFrameShape(innerW, innerH, sashArchHeight, sashFrameThickness),
        sashDepth,
      )
      const glassInset = Math.min(sashFrameThickness, innerW / 2 - 0.005, innerH / 2 - 0.005)
      if (glassInset > 0.001) {
        const glassW = innerW - 2 * glassInset
        const glassH = innerH - 2 * glassInset
        currentWindowSlot = 'glass'
        addShape(
          sashVisual,
          glassMaterial,
          createArchShape(
            -glassW / 2,
            glassW / 2,
            -glassH / 2,
            glassH / 2,
            getClampedArchHeight(glassW, glassH, sashArchHeight - glassInset),
          ),
          glassDepth,
          sashDepth * 0.08,
        )
      }
    } else {
      const outerRadii = getWindowRoundedRadii(node, innerW, innerH)
      currentWindowSlot = 'frame'
      addShape(
        sashVisual,
        baseMaterial,
        createRoundedFrameShape(innerW, innerH, sashFrameThickness, outerRadii),
        sashDepth,
      )
      const glassInset = Math.min(sashFrameThickness, innerW / 2 - 0.005, innerH / 2 - 0.005)
      if (glassInset > 0.001) {
        const glassW = innerW - 2 * glassInset
        const glassH = innerH - 2 * glassInset
        currentWindowSlot = 'glass'
        addShape(
          sashVisual,
          glassMaterial,
          createRoundedShape(
            -glassW / 2,
            glassW / 2,
            -glassH / 2,
            glassH / 2,
            insetCornerRadii(outerRadii, glassInset, glassW, glassH),
          ),
          glassDepth,
          sashDepth * 0.08,
        )
      }
    }
  }

  if (sill) addSill(mesh, node)
}

function addHungSash(
  parent: THREE.Object3D,
  panelW: number,
  panelHeight: number,
  sashFrameThickness: number,
  frameDepth: number,
  glassDepth: number,
  glassW: number,
  glassH: number,
) {
  currentWindowSlot = 'frame'
  addBox(
    parent,
    baseMaterial,
    panelW,
    sashFrameThickness,
    windowDepths(frameDepth).sash,
    0,
    panelHeight / 2 - sashFrameThickness / 2,
    0,
  )
  addBox(
    parent,
    baseMaterial,
    panelW,
    sashFrameThickness,
    windowDepths(frameDepth).sash,
    0,
    -panelHeight / 2 + sashFrameThickness / 2,
    0,
  )
  addBox(
    parent,
    baseMaterial,
    sashFrameThickness,
    panelHeight,
    windowDepths(frameDepth).sash,
    -panelW / 2 + sashFrameThickness / 2,
    0,
    0,
  )
  addBox(
    parent,
    baseMaterial,
    sashFrameThickness,
    panelHeight,
    windowDepths(frameDepth).sash,
    panelW / 2 - sashFrameThickness / 2,
    0,
    0,
  )
  currentWindowSlot = 'glass'
  addBox(parent, glassMaterial, glassW, glassH, glassDepth, 0, 0, 0)
}

function addSingleHungWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node

  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  // Fixed outer frame.
  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    -width / 2 + frameThickness / 2,
    0,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    width / 2 - frameThickness / 2,
    0,
    0,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const glassDepth = windowDepths(frameDepth).glass
    const railThickness = Math.max(frameThickness * 0.55, 0.025)
    const trackThickness = Math.max(frameThickness * 0.35, 0.018)
    const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
    const panelOverlap = Math.min(Math.max(frameThickness * 0.9, 0.04), innerH * 0.12)
    const openAmount = getWindowRenderOpenAmount(node)
    const travel = Math.max(innerH / 2 - panelOverlap, 0) * openAmount
    const panelHeight = (innerH + panelOverlap) / 2
    const topPanelY = innerH / 4 + panelOverlap / 4
    const bottomPanelY = -innerH / 4 - panelOverlap / 4 + travel
    const topZ = -frameDepth * 0.12
    const bottomZ = frameDepth * 0.16
    const panelW = Math.max(innerW - trackThickness * 2, 0.01)
    const glassW = Math.max(panelW - 2 * sashFrameThickness, 0.01)
    const glassH = Math.max(panelHeight - 2 * sashFrameThickness, 0.01)
    const activeSash = new THREE.Group()

    activeSash.name = SINGLE_HUNG_ACTIVE_SASH_NAME
    activeSash.position.set(0, bottomPanelY, bottomZ)
    mesh.add(activeSash)

    // Side tracks show the lower sash is the moving element.
    currentWindowSlot = 'frame'
    addBox(
      mesh,
      baseMaterial,
      trackThickness,
      innerH,
      frameDepth,
      -innerW / 2 + trackThickness / 2,
      0,
      0,
    )
    addBox(
      mesh,
      baseMaterial,
      trackThickness,
      innerH,
      frameDepth,
      innerW / 2 - trackThickness / 2,
      0,
      0,
    )

    const topSash = new THREE.Group()
    topSash.position.set(0, topPanelY, topZ)
    mesh.add(topSash)
    addHungSash(
      topSash,
      panelW,
      panelHeight,
      sashFrameThickness,
      frameDepth,
      glassDepth,
      glassW,
      glassH,
    )
    addHungSash(
      activeSash,
      panelW,
      panelHeight,
      sashFrameThickness,
      frameDepth,
      glassDepth,
      glassW,
      glassH,
    )

    // Meeting rails: top sash fixed, bottom sash moves upward over it.
    currentWindowSlot = 'frame'
    addBox(
      mesh,
      baseMaterial,
      panelW,
      railThickness,
      windowDepths(frameDepth).sash,
      0,
      topPanelY - panelHeight / 2 + railThickness / 2,
      topZ,
    )
    addBox(
      activeSash,
      baseMaterial,
      panelW,
      railThickness,
      windowDepths(frameDepth).sash,
      0,
      panelHeight / 2 - railThickness / 2,
      0,
    )
  }

  if (sill) addSill(mesh, node)
}

function addDoubleHungWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node

  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  // Fixed outer frame.
  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    -width / 2 + frameThickness / 2,
    0,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    width / 2 - frameThickness / 2,
    0,
    0,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const glassDepth = windowDepths(frameDepth).glass
    const railThickness = Math.max(frameThickness * 0.55, 0.025)
    const trackThickness = Math.max(frameThickness * 0.35, 0.018)
    const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
    const panelOverlap = Math.min(Math.max(frameThickness * 0.9, 0.04), innerH * 0.12)
    const openAmount = getWindowRenderOpenAmount(node)
    const travel = Math.max(innerH / 2 - panelOverlap, 0) * openAmount
    const panelHeight = (innerH + panelOverlap) / 2
    const topPanelY = innerH / 4 + panelOverlap / 4 - travel
    const bottomPanelY = -innerH / 4 - panelOverlap / 4 + travel
    const topZ = -frameDepth * 0.12
    const bottomZ = frameDepth * 0.16
    const panelW = Math.max(innerW - trackThickness * 2, 0.01)
    const glassW = Math.max(panelW - 2 * sashFrameThickness, 0.01)
    const glassH = Math.max(panelHeight - 2 * sashFrameThickness, 0.01)
    const topSash = new THREE.Group()
    const bottomSash = new THREE.Group()

    topSash.name = DOUBLE_HUNG_TOP_SASH_NAME
    topSash.position.set(0, topPanelY, topZ)
    mesh.add(topSash)
    bottomSash.name = DOUBLE_HUNG_BOTTOM_SASH_NAME
    bottomSash.position.set(0, bottomPanelY, bottomZ)
    mesh.add(bottomSash)

    // Side tracks show both sashes move vertically.
    currentWindowSlot = 'frame'
    addBox(
      mesh,
      baseMaterial,
      trackThickness,
      innerH,
      frameDepth,
      -innerW / 2 + trackThickness / 2,
      0,
      0,
    )
    addBox(
      mesh,
      baseMaterial,
      trackThickness,
      innerH,
      frameDepth,
      innerW / 2 - trackThickness / 2,
      0,
      0,
    )

    addHungSash(
      topSash,
      panelW,
      panelHeight,
      sashFrameThickness,
      frameDepth,
      glassDepth,
      glassW,
      glassH,
    )
    addHungSash(
      bottomSash,
      panelW,
      panelHeight,
      sashFrameThickness,
      frameDepth,
      glassDepth,
      glassW,
      glassH,
    )

    // Opposing meeting rails: top sash descends while bottom sash rises.
    currentWindowSlot = 'frame'
    addBox(
      topSash,
      baseMaterial,
      panelW,
      railThickness,
      windowDepths(frameDepth).sash,
      0,
      -panelHeight / 2 + railThickness / 2,
      0,
    )
    addBox(
      bottomSash,
      baseMaterial,
      panelW,
      railThickness,
      windowDepths(frameDepth).sash,
      0,
      panelHeight / 2 - railThickness / 2,
      0,
    )
  }

  if (sill) addSill(mesh, node)
}

function addBayWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node
  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    -width / 2 + frameThickness / 2,
    0,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    width / 2 - frameThickness / 2,
    0,
    0,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const projectionDepth = Math.max(width * 0.22, 0.28)
    const centerW = innerW * 0.48
    const sideRun = Math.max((innerW - centerW) / 2, 0.01)
    const sideW = Math.hypot(sideRun, projectionDepth)
    const sideAngle = Math.atan2(projectionDepth, sideRun)
    const panelDepth = windowDepths(frameDepth).sash
    const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
    const glassDepth = windowDepths(frameDepth).glass
    const bayFootprint: Array<[number, number]> = [
      [-innerW / 2, 0],
      [-centerW / 2, projectionDepth],
      [centerW / 2, projectionDepth],
      [innerW / 2, 0],
    ]

    const addBayPanel = (parent: THREE.Object3D, panelW: number) => {
      const glassW = Math.max(panelW - 2 * sashFrameThickness, 0.01)
      const glassH = Math.max(innerH - 2 * sashFrameThickness, 0.01)
      currentWindowSlot = 'frame'
      addBox(
        parent,
        baseMaterial,
        panelW,
        sashFrameThickness,
        panelDepth,
        0,
        innerH / 2 - sashFrameThickness / 2,
        0,
      )
      addBox(
        parent,
        baseMaterial,
        panelW,
        sashFrameThickness,
        panelDepth,
        0,
        -innerH / 2 + sashFrameThickness / 2,
        0,
      )
      addBox(
        parent,
        baseMaterial,
        sashFrameThickness,
        innerH,
        panelDepth,
        -panelW / 2 + sashFrameThickness / 2,
        0,
        0,
      )
      addBox(
        parent,
        baseMaterial,
        sashFrameThickness,
        innerH,
        panelDepth,
        panelW / 2 - sashFrameThickness / 2,
        0,
        0,
      )
      currentWindowSlot = 'glass'
      addBox(parent, glassMaterial, glassW, glassH, glassDepth, 0, 0, panelDepth * 0.08)
    }

    const addBayCap = (centerY: number) => {
      currentWindowSlot = 'frame'
      const halfThickness = frameThickness / 2
      const vertices: number[] = []
      const indices: number[] = []

      for (const [x, z] of bayFootprint) {
        vertices.push(x, centerY - halfThickness, z)
      }
      for (const [x, z] of bayFootprint) {
        vertices.push(x, centerY + halfThickness, z)
      }

      indices.push(
        0,
        1,
        2,
        0,
        2,
        3,
        4,
        6,
        5,
        4,
        7,
        6,
        0,
        4,
        5,
        0,
        5,
        1,
        1,
        5,
        6,
        1,
        6,
        2,
        2,
        6,
        7,
        2,
        7,
        3,
        3,
        7,
        4,
        3,
        4,
        0,
      )

      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3))
      geometry.setIndex(indices)
      geometry.computeVertexNormals()
      mesh.add(tagWindowSlot(new THREE.Mesh(geometry, baseMaterial)))
    }

    const center = new THREE.Group()
    center.position.set(0, 0, projectionDepth)
    mesh.add(center)
    addBayPanel(center, centerW)

    const left = new THREE.Group()
    left.position.set((-innerW / 2 - centerW / 2) / 2, 0, projectionDepth / 2)
    left.rotation.y = -sideAngle
    mesh.add(left)
    addBayPanel(left, sideW)

    const right = new THREE.Group()
    right.position.set((innerW / 2 + centerW / 2) / 2, 0, projectionDepth / 2)
    right.rotation.y = sideAngle
    mesh.add(right)
    addBayPanel(right, sideW)

    addBayCap(innerH / 2)
    addBayCap(-innerH / 2)
  }

  if (sill) addSill(mesh, node)
}

function addBowWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node
  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    -width / 2 + frameThickness / 2,
    0,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    width / 2 - frameThickness / 2,
    0,
    0,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const mullionCount = 5
    const curveSegments = 28
    const projectionDepth = Math.max(width * 0.18, 0.22)
    const sashFrameThickness = Math.max(frameThickness * 0.72, 0.032)
    const halfSpan = innerW / 2
    const arcZAt = (x: number) => projectionDepth * (1 - (x / halfSpan) ** 2)
    const slabYTop = innerH / 2
    const slabYBottom = -innerH / 2
    const glassTop = innerH / 2 - sashFrameThickness
    const glassBottom = -innerH / 2 + sashFrameThickness

    const createCurvedVerticalBand = (yBottom: number, yTop: number, zOffset = 0) => {
      const positions: number[] = []
      const indices: number[] = []

      for (let index = 0; index <= curveSegments; index += 1) {
        const x = -halfSpan + (innerW * index) / curveSegments
        const z = arcZAt(x) + zOffset
        positions.push(x, yBottom, z, x, yTop, z)
      }

      for (let index = 0; index < curveSegments; index += 1) {
        const a = index * 2
        indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2)
      }

      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
      geometry.setIndex(indices)
      geometry.computeVertexNormals()
      return geometry
    }

    const createCurvedCap = (centerY: number, thickness: number) => {
      const positions: number[] = []
      const indices: number[] = []
      const yBottom = centerY - thickness / 2
      const yTop = centerY + thickness / 2

      for (let index = 0; index <= curveSegments; index += 1) {
        const x = -halfSpan + (innerW * index) / curveSegments
        const z = arcZAt(x)
        positions.push(x, yBottom, 0, x, yBottom, z, x, yTop, 0, x, yTop, z)
      }

      for (let index = 0; index < curveSegments; index += 1) {
        const a = index * 4
        const b = a + 4
        indices.push(
          a,
          b,
          a + 2,
          b,
          b + 2,
          a + 2,
          a + 1,
          a + 3,
          b + 1,
          b + 1,
          a + 3,
          b + 3,
          a + 2,
          b + 2,
          a + 3,
          b + 2,
          b + 3,
          a + 3,
          a,
          a + 1,
          b,
          b,
          a + 1,
          b + 1,
        )
      }

      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
      geometry.setIndex(indices)
      geometry.computeVertexNormals()
      return geometry
    }

    const addCurvedMesh = (material: THREE.Material, geometry: THREE.BufferGeometry) => {
      mesh.add(tagWindowSlot(new THREE.Mesh(geometry, material)))
    }

    currentWindowSlot = 'frame'
    addCurvedMesh(baseMaterial, createCurvedVerticalBand(glassTop, innerH / 2))
    addCurvedMesh(baseMaterial, createCurvedVerticalBand(-innerH / 2, glassBottom))
    currentWindowSlot = 'glass'
    addCurvedMesh(glassMaterial, createCurvedVerticalBand(glassBottom, glassTop, frameDepth * 0.04))
    currentWindowSlot = 'frame'
    addCurvedMesh(baseMaterial, createCurvedCap(slabYTop, frameThickness))
    addCurvedMesh(baseMaterial, createCurvedCap(slabYBottom, frameThickness))

    currentWindowSlot = 'frame'
    for (let index = 0; index <= mullionCount; index += 1) {
      const x = -halfSpan + (innerW * index) / mullionCount
      addBox(
        mesh,
        baseMaterial,
        sashFrameThickness,
        innerH,
        windowDepths(frameDepth).bar,
        x,
        0,
        arcZAt(x),
      )
    }
  }

  if (sill) addSill(mesh, node)
}

function addLouveredWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node

  if (node.openingShape === 'rounded' || node.openingShape === 'arch') {
    addShapedLouveredWindowVisuals(node, mesh)
    return
  }

  const innerW = width - 2 * frameThickness
  const innerH = height - 2 * frameThickness

  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    -width / 2 + frameThickness / 2,
    0,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    frameThickness,
    innerH,
    frameDepth,
    width / 2 - frameThickness / 2,
    0,
    0,
  )

  if (innerW > 0.01 && innerH > 0.01) {
    const openAmount = getWindowRenderOpenAmount(node)
    const slatCount = Math.max(4, Math.min(9, Math.round(height / 0.22)))
    const slatGap = innerH / slatCount
    const slatHeight = Math.max(Math.min(slatGap * 0.62, 0.14), 0.045)
    const slatDepth = windowDepths(frameDepth).glass
    const slatAngle = -openAmount * (Math.PI / 3)
    const railThickness = Math.max(frameThickness * 0.45, 0.022)
    const slats = new THREE.Group()

    slats.name = LOUVERED_WINDOW_SLATS_NAME
    mesh.add(slats)

    currentWindowSlot = 'frame'
    addBox(
      mesh,
      baseMaterial,
      railThickness,
      innerH,
      windowDepths(frameDepth).bar,
      -innerW / 2 + railThickness / 2,
      0,
      0,
    )
    addBox(
      mesh,
      baseMaterial,
      railThickness,
      innerH,
      windowDepths(frameDepth).bar,
      innerW / 2 - railThickness / 2,
      0,
      0,
    )

    currentWindowSlot = 'glass'
    for (let index = 0; index < slatCount; index += 1) {
      const y = innerH / 2 - slatGap * (index + 0.5)
      const slat = new THREE.Group()
      slat.position.set(0, y, 0)
      slat.rotation.x = slatAngle
      slats.add(slat)
      addBox(
        slat,
        glassMaterial,
        Math.max(innerW - 2 * railThickness, 0.01),
        slatHeight,
        slatDepth,
        0,
        0,
        0,
      )
    }
  }

  if (sill) addSill(mesh, node)
}

function addShapedLouveredWindowVisuals(node: RenderWindowNode, mesh: THREE.Mesh) {
  const { width, height, frameDepth, frameThickness, sill } = node
  const halfWidth = width / 2
  const bottom = -height / 2
  const top = height / 2
  const inset = Math.max(0, Math.min(frameThickness, width / 2 - 0.005, height / 2 - 0.005))
  const innerLeft = -halfWidth + inset
  const innerRight = halfWidth - inset
  const innerBottom = bottom + inset
  const innerTop = top - inset
  const innerW = innerRight - innerLeft
  const innerH = innerTop - innerBottom

  if (node.openingShape === 'arch') {
    currentWindowSlot = 'frame'
    addShape(
      mesh,
      baseMaterial,
      createArchedFrameShape(
        width,
        height,
        getClampedArchHeight(width, height, node.archHeight),
        frameThickness,
      ),
      frameDepth,
    )
  } else {
    currentWindowSlot = 'frame'
    addShape(
      mesh,
      baseMaterial,
      createRoundedFrameShape(
        width,
        height,
        frameThickness,
        getWindowRoundedRadii(node, width, height),
      ),
      frameDepth,
    )
  }

  if (innerW > 0.01 && innerH > 0.01) {
    const openAmount = getWindowRenderOpenAmount(node)
    const slatCount = Math.max(4, Math.min(9, Math.round(height / 0.22)))
    const slatGap = innerH / slatCount
    const slatHeight = Math.max(Math.min(slatGap * 0.62, 0.14), 0.045)
    const slatDepth = windowDepths(frameDepth).glass
    const slatAngle = -openAmount * (Math.PI / 3)
    const railThickness = Math.max(frameThickness * 0.45, 0.022)
    const slatInset = railThickness + 0.004
    const slats = new THREE.Group()

    slats.name = LOUVERED_WINDOW_SLATS_NAME
    mesh.add(slats)

    const getBoundsAtY =
      node.openingShape === 'arch'
        ? (() => {
            const outerArchHeight = getClampedArchHeight(width, height, node.archHeight)
            const archHeight = getClampedArchHeight(innerW, innerH, outerArchHeight - inset)
            const springY = top - outerArchHeight
            return (y: number) => {
              const half = getArchedOpeningHalfWidthAtY(y, innerW / 2, springY, archHeight)
              return { minX: -half, maxX: half }
            }
          })()
        : (() => {
            const innerRadii = insetCornerRadii(
              getWindowRoundedRadii(node, width, height),
              inset,
              innerW,
              innerH,
            )
            return (y: number) =>
              getRoundedHorizontalBoundsAtY(y, innerLeft, innerRight, innerTop, innerRadii)
          })()

    const addVerticalRail = (x: number) => {
      currentWindowSlot = 'frame'
      const railX1 = x
      const railX2 = x + (x < 0 ? railThickness : -railThickness)
      const sampleX = x < 0 ? Math.max(railX1, railX2) : Math.min(railX1, railX2)
      const railTop =
        node.openingShape === 'arch'
          ? getArchBoundaryY(
              sampleX,
              innerW / 2,
              top - getClampedArchHeight(width, height, node.archHeight),
              getClampedArchHeight(
                innerW,
                innerH,
                getClampedArchHeight(width, height, node.archHeight) - inset,
              ),
            )
          : getRoundedBoundaryYAtX(
              sampleX,
              innerLeft,
              innerRight,
              innerTop,
              insetCornerRadii(getWindowRoundedRadii(node, width, height), inset, innerW, innerH),
            )
      addShape(
        mesh,
        baseMaterial,
        createRectShape(Math.min(railX1, railX2), Math.max(railX1, railX2), innerBottom, railTop),
        windowDepths(frameDepth).bar,
      )
    }

    addVerticalRail(innerLeft)
    addVerticalRail(innerRight)

    currentWindowSlot = 'glass'
    for (let index = 0; index < slatCount; index += 1) {
      const y = innerTop - slatGap * (index + 0.5)
      const topBounds = getBoundsAtY(Math.min(y + slatHeight / 2, innerTop))
      const bottomBounds = getBoundsAtY(Math.max(y - slatHeight / 2, innerBottom))
      const minX = Math.max(topBounds.minX, bottomBounds.minX) + slatInset
      const maxX = Math.min(topBounds.maxX, bottomBounds.maxX) - slatInset
      const slatW = Math.max(maxX - minX, 0)
      if (slatW <= 0.01) continue

      const slat = new THREE.Group()
      slat.position.set((minX + maxX) / 2, y, 0)
      slat.rotation.x = slatAngle
      slats.add(slat)
      addBox(slat, glassMaterial, slatW, slatHeight, slatDepth, 0, 0, 0)
    }
  }

  if (sill) addSill(mesh, node)
}

/**
 * The side of a corner window fused at the corner, in the window's own frame: 1 its +x side, -1 its
 * -x side, 0 none. A window facing its wall's back is turned half round, so its +x then points to
 * the wall's start.
 */
function fusedCornerSide(node: WindowNode, rotationY: number): -1 | 0 | 1 {
  const pair = cornerPair(useScene.document.view().nodes, node)
  if (pair?.post !== 'none') return 0
  const flipped = Math.abs(rotationY) > Math.PI / 2
  return (pair.end === 'end') !== flipped ? 1 : -1
}

function updateWindowMesh(rawNode: WindowNode, mesh: THREE.Mesh): boolean {
  currentWindowSlot = undefined
  mesh.userData[FUSED_CORNER_SIDE] = 0

  // The frame runs through its host wall: an auto depth is the wall's thickness
  // exactly, so every builder below reads one resolved number.
  const parent = rawNode.parentId
    ? useScene.document.view().nodes[rawNode.parentId as AnyNodeId]
    : undefined
  const wall = parent?.type === 'wall' ? getEffectiveNode(parent as WallNode) : undefined
  const node: RenderWindowNode = {
    ...rawNode,
    frameDepth: resolveOpeningFrameDepth(
      rawNode,
      wall ? getWallThickness(wall) : DEFAULT_WALL_THICKNESS,
    ),
  }

  // Root mesh is an invisible hitbox; all visuals live in child meshes
  mesh.geometry.dispose()
  mesh.geometry = new THREE.BoxGeometry(node.width, node.height, node.frameDepth)
  mesh.material = hitboxMaterial

  // Sync transform from node (React may lag behind the system by a frame during drag)
  const placement =
    wall && !node.roofSegmentId
      ? getOpeningWallPlacement(wall, node, useScene.document.view().nodes)
      : node
  mesh.position.set(...placement.position)
  mesh.rotation.set(...placement.rotation)

  // Built from a script: the renderer shows its artifact, not the parametric
  // frame, and the hit box is what the script built.
  if (node.source) {
    mesh.geometry.dispose()
    mesh.geometry = new THREE.BoxGeometry(...scriptedSize(node.source.manifest))
    return settleScriptedOpening(mesh)
  }

  // Dispose and remove all old visual children; preserve 'cutout'
  for (const child of [...mesh.children]) {
    if (child.name === 'cutout') continue
    disposeObjectGeometry(child)
    mesh.remove(child)
  }

  // Point the builder-facing frame/glass materials at this window's slot
  // overrides for the duration of its build (recomputed per node, so the next
  // window resets cleanly without a restore).
  baseMaterial = resolveWindowSlotMaterial(node, 'frame')
  glassMaterial = resolveWindowSlotMaterial(node, 'glass')

  // The casing sits on the wall faces around the opening, whatever fills it.
  addWindowCasing(node, mesh)

  const {
    width,
    height,
    frameDepth,
    frameThickness,
    columnRatios,
    rowRatios,
    columnDividerThickness,
    rowDividerThickness,
    sill,
    openingKind,
    openingShape,
    windowType,
  } = node

  if (openingKind === 'opening') {
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'sliding') {
    addSlidingWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'casement') {
    addCasementWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'awning') {
    addAwningWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'tilt-turn') {
    addTiltTurnWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'hopper') {
    addAwningWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'single-hung') {
    addSingleHungWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'double-hung') {
    addDoubleHungWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'bay') {
    addBayWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'bow') {
    addBowWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (windowType === 'louvered') {
    addLouveredWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (openingShape === 'arch') {
    addArchedWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  if (openingShape === 'rounded') {
    addRoundedWindowVisuals(node, mesh)
    syncWindowCutout(node, mesh)
    return true
  }

  // A corner window fused at the corner: no jamb on that side, the glass runs to the corner.
  const fused = fusedCornerSide(node, placement.rotation[1])
  mesh.userData[FUSED_CORNER_SIDE] = fused
  const innerW = width - (fused ? 1 : 2) * frameThickness
  const innerX = (fused * frameThickness) / 2
  const innerH = height - 2 * frameThickness

  // ── Frame members ──
  // Top / bottom — full width
  currentWindowSlot = 'frame'
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    height / 2 - frameThickness / 2,
    0,
  )
  addBox(
    mesh,
    baseMaterial,
    width,
    frameThickness,
    frameDepth,
    0,
    -height / 2 + frameThickness / 2,
    0,
  )
  // Left / right — inner height to avoid corner overlap
  if (fused !== -1)
    addBox(
      mesh,
      baseMaterial,
      frameThickness,
      innerH,
      frameDepth,
      -width / 2 + frameThickness / 2,
      0,
      0,
    )
  if (fused !== 1)
    addBox(
      mesh,
      baseMaterial,
      frameThickness,
      innerH,
      frameDepth,
      width / 2 - frameThickness / 2,
      0,
      0,
    )

  // ── Pane grid ──
  const numCols = columnRatios.length
  const numRows = rowRatios.length

  const usableW = innerW - (numCols - 1) * columnDividerThickness
  const usableH = innerH - (numRows - 1) * rowDividerThickness

  const colSum = columnRatios.reduce((a, b) => a + b, 0)
  const rowSum = rowRatios.reduce((a, b) => a + b, 0)
  const colWidths = columnRatios.map((r) => (r / colSum) * usableW)
  const rowHeights = rowRatios.map((r) => (r / rowSum) * usableH)

  // Compute column x-centers starting from left edge of inner area
  const colXCenters: number[] = []
  let cx = innerX - innerW / 2
  for (let c = 0; c < numCols; c++) {
    colXCenters.push(cx + colWidths[c]! / 2)
    cx += colWidths[c]!
    if (c < numCols - 1) cx += columnDividerThickness
  }

  // Compute row y-centers starting from top edge of inner area (R1 = top)
  const rowYCenters: number[] = []
  let cy = innerH / 2
  for (let r = 0; r < numRows; r++) {
    rowYCenters.push(cy - rowHeights[r]! / 2)
    cy -= rowHeights[r]!
    if (r < numRows - 1) cy -= rowDividerThickness
  }

  // Column dividers — full inner height
  cx = innerX - innerW / 2
  currentWindowSlot = 'frame'
  for (let c = 0; c < numCols - 1; c++) {
    cx += colWidths[c]!
    addBox(
      mesh,
      baseMaterial,
      columnDividerThickness,
      innerH,
      windowDepths(frameDepth).bar,
      cx + columnDividerThickness / 2,
      0,
      0,
    )
    cx += columnDividerThickness
  }

  // Row dividers — per column width, so they don't overlap column dividers (top to bottom)
  cy = innerH / 2
  currentWindowSlot = 'frame'
  for (let r = 0; r < numRows - 1; r++) {
    cy -= rowHeights[r]!
    const divY = cy - rowDividerThickness / 2
    for (let c = 0; c < numCols; c++) {
      addBox(
        mesh,
        baseMaterial,
        colWidths[c]!,
        rowDividerThickness,
        windowDepths(frameDepth).bar,
        colXCenters[c]!,
        divY,
        0,
      )
    }
    cy -= rowDividerThickness
  }

  // Glass panes
  const glassDepth = windowDepths(frameDepth).glass
  currentWindowSlot = 'glass'
  for (let c = 0; c < numCols; c++) {
    for (let r = 0; r < numRows; r++) {
      addBox(
        mesh,
        glassMaterial,
        colWidths[c]!,
        rowHeights[r]!,
        glassDepth,
        colXCenters[c]!,
        rowYCenters[r]!,
        0,
      )
    }
  }

  // ── Sill ──
  if (sill) addSill(mesh, node)

  syncWindowCutout(node, mesh)
  return true
}

/**
 * The window's casing on the faces of its wall (or gable) around the cutout,
 * painted with the frame. Read from the live host, so it stays on the faces
 * while the wall's thickness is dragged.
 */
function addWindowCasing(node: WindowNode, mesh: THREE.Mesh) {
  const nodes = useScene.document.view().nodes
  const hostId = node.roofSegmentId ?? node.parentId
  const hostNode = hostId ? nodes[hostId as AnyNodeId] : undefined
  const host = resolveOpeningCasingHost(
    node,
    nodes,
    hostNode ? getEffectiveNode(hostNode) : undefined,
  )
  if (!host) return
  for (const casing of buildOpeningCasingMeshes(node, host, baseMaterial)) {
    const ref = node.slots?.[casing.userData.slotId]
    casing.material =
      (currentTextures && ref
        ? resolveMaterialRef(ref, currentSceneMaterials, currentShading)
        : null) ?? baseMaterial
    mesh.add(casing)
  }
}

function addSashGrid(node: RenderWindowNode, glass: THREE.Mesh) {
  const geometry = glass.geometry
  geometry.computeBoundingBox()
  const bounds = geometry.boundingBox!
  const size = bounds.getSize(new THREE.Vector3())
  const center = bounds.getCenter(new THREE.Vector3()).add(glass.position)
  const parent = glass.parent!
  const barDepth = windowDepths(node.frameDepth).bar
  const vertical = node.columnRatios
  const horizontal = node.rowRatios
  const usableW = size.x - (vertical.length - 1) * node.columnDividerThickness
  const usableH = size.y - (horizontal.length - 1) * node.rowDividerThickness
  const colSum = vertical.reduce((a, b) => a + b, 0)
  const rowSum = horizontal.reduce((a, b) => a + b, 0)
  if (usableW <= 0 || usableH <= 0 || colSum <= 0 || rowSum <= 0) return
  const bars = new THREE.Group()
  bars.name = 'window-sash-grid'
  bars.position.copy(center)
  parent.add(bars)
  currentWindowSlot = 'frame'
  let x = -size.x / 2
  for (const ratio of vertical.slice(0, -1)) {
    x += (ratio / colSum) * usableW
    addBox(
      bars,
      baseMaterial,
      node.columnDividerThickness,
      size.y,
      barDepth,
      x + node.columnDividerThickness / 2,
      0,
      0,
    )
    x += node.columnDividerThickness
  }
  let y = size.y / 2
  for (const ratio of horizontal.slice(0, -1)) {
    y -= (ratio / rowSum) * usableH
    let left = -size.x / 2
    for (const column of vertical) {
      const width = (column / colSum) * usableW
      addBox(
        bars,
        baseMaterial,
        width,
        node.rowDividerThickness,
        barDepth,
        left + width / 2,
        y - node.rowDividerThickness / 2,
        0,
      )
      left += width + node.columnDividerThickness
    }
    y -= node.rowDividerThickness
  }
}

function addSashHardware(node: RenderWindowNode, sash: THREE.Object3D, interior: number) {
  const rail = Math.max(node.frameThickness * 0.72, 0.032)
  const tiltTurn = node.windowType === 'tilt-turn'
  const horizontalHinge = node.windowType !== 'casement' && !tiltTurn
  const innerW = node.width - 2 * node.frameThickness
  const innerH = node.height - 2 * node.frameThickness
  const french = !tiltTurn && node.casementStyle === 'french'
  const panelW = french && !horizontalHinge ? innerW / 2 : innerW
  const leftHinge =
    sash.name === FRENCH_CASEMENT_LEFT_SASH_NAME ||
    ([CASEMENT_WINDOW_SASH_NAME, TILT_TURN_WINDOW_SASH_NAME].includes(sash.name) &&
      node.hingesSide === 'left')
  const downward = getAwningDirection(node) === 'down'
  const tilt = tiltTurn && node.tiltTurnMode !== 'turn'
  const centerX = tilt || horizontalHinge ? 0 : ((leftHinge ? 1 : -1) * panelW) / 2
  const centerY = tilt ? innerH / 2 : horizontalHinge ? ((downward ? 1 : -1) * innerH) / 2 : 0
  const surfaceZ = (interior * windowDepths(node.frameDepth).sash) / 2
  const material = resolveWindowSlotMaterial(node, 'hardware')
  const hardware = new THREE.Group()
  hardware.name = 'window-sash-hardware'
  sash.add(hardware)
  const part = (
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    x: number,
    y: number,
    z: number,
  ) => {
    const mesh = new THREE.Mesh(geometry, material)
    mesh.position.set(x, y, z)
    mesh.userData.slotId = 'hardware'
    parent.add(mesh)
    return mesh
  }
  if (node.windowHandle !== false) {
    const handle = new THREE.Group()
    handle.name = 'window-handle'
    handle.position.set(
      horizontalHinge ? 0 : centerX + (leftHinge ? 1 : -1) * (panelW / 2 - rail / 2),
      horizontalHinge ? centerY + (downward ? 1 : -1) * (innerH / 2 - rail / 2) : centerY,
      surfaceZ,
    )
    if (interior < 0) handle.rotation.y = Math.PI
    if (tiltTurn) handle.rotation.z = Math.PI / 2
    hardware.add(handle)
    part(handle, roundedBox(0.028, 0.12, 0.006, 0.003), 0, 0, 0.003)
    part(handle, tube(0.006, 0.028), 0, 0, 0.02).rotation.x = Math.PI / 2
    part(handle, tube(0.006, 0.09), 0, -0.045, 0.034)
  }
  for (const side of tiltTurn ? [-1, 1, 0] : [-1, 1]) {
    const bottom = tiltTurn && side === 0
    const hinge = new THREE.Group()
    hinge.name = 'window-hinge'
    hinge.position.set(
      bottom
        ? centerX
        : horizontalHinge
          ? side * panelW * 0.3
          : centerX - ((leftHinge ? 1 : -1) * panelW) / 2,
      bottom ? centerY - innerH / 2 : horizontalHinge ? 0 : centerY + side * innerH * 0.3,
      surfaceZ,
    )
    // Mirroring uses rotation so the hardware keeps outward-facing triangles.
    if (horizontalHinge || bottom) hinge.rotation.z = Math.PI / 2
    if (interior < 0) hinge.rotation.y = Math.PI
    hardware.add(hinge)
    for (const geometry of [hingeLeafPart(0.01, 0.06), hingeJambPart(0.01, 0.06)]) {
      part(hinge, geometry, 0, 0, 0)
    }
  }
}

/** Finish existing sash groups so pose/export animate every attached part together. */
function addWindowDetails(node: RenderWindowNode, mesh: THREE.Mesh) {
  const hasHardware =
    !node.corner && ['casement', 'awning', 'hopper', 'tilt-turn'].includes(node.windowType)
  const { exterior, exteriorFace, cased, wallDepth, offset } = windowFaceFrame(node, mesh)
  const interior = -exterior
  mesh.userData.windowExteriorSign = exterior
  if (node.sillInterior) {
    const interiorFace = exteriorFace === 'a' ? 'b' : 'a'
    const depth = node.sillInteriorDepth ?? 0.06
    const thickness = node.sillInteriorThickness ?? 0.03
    const overhang =
      (cased(interiorFace) ? openingCasingWidth(node) : 0) + (node.sillInteriorOverhang ?? 0.015)
    currentWindowSlot = 'sill'
    addBox(
      mesh,
      resolveWindowSlotMaterial(node, 'sill'),
      node.width + 2 * overhang,
      thickness,
      depth,
      0,
      -node.height / 2 - thickness / 2 + SILL_LIFT,
      interior * (wallDepth / 2 + depth / 2) - offset,
    ).name = 'window-interior-stool'
  }
  if (node.shutters && node.shutters !== 'none') {
    currentWindowSlot = 'shutters'
    const material = resolveWindowSlotMaterial(node, 'shutters')
    const sideWidth =
      node.shutterWidth ??
      node.width / (node.shutterSides === 'left' || node.shutterSides === 'right' ? 1 : 2)
    const bifold = sideWidth > 0.75
    const width = sideWidth / (bifold ? 2 : 1)
    const height = node.height
    const border = Math.min(0.055, width / 4, height / 8)
    for (const side of [-1, 1]) {
      if (
        (node.shutterSides === 'left' && side === 1) ||
        (node.shutterSides === 'right' && side === -1)
      )
        continue
      const shutter = new THREE.Group()
      shutter.name = side === -1 ? WINDOW_LEFT_SHUTTER_NAME : WINDOW_RIGHT_SHUTTER_NAME
      shutter.userData.side = side === -1 ? 'left' : 'right'
      shutter.position.set(
        (side * node.width) / 2,
        0,
        exterior * (wallDepth / 2 + 0.02 + 0.015) - offset,
      )
      mesh.add(shutter)
      const leaves = [shutter]
      if (bifold) {
        const outer = new THREE.Group()
        outer.name = WINDOW_SHUTTER_OUTER_NAME
        outer.userData.slotId = 'shutters'
        // Offset the hinge axis so the folded 30 mm leaves stack without intersecting.
        outer.position.set(side * width, 0, exterior * 0.02)
        shutter.add(outer)
        leaves.push(outer)
      }
      for (const leaf of leaves) {
        const board = (w: number, h: number, d: number, x: number, y: number, z = 0) =>
          addBox(
            leaf,
            material,
            w,
            h,
            d,
            (side * width) / 2 + x,
            y,
            z - (leaf === shutter ? 0 : exterior * 0.02),
          )
        if (node.shutters === 'board-batten') {
          const count = Math.ceil(width / 0.1)
          for (let i = 0; i < count; i++) {
            const boardWidth = Math.min(0.1, width - i * 0.1)
            board(
              boardWidth - Math.min(0.002, boardWidth * 0.05),
              height,
              0.02,
              -width / 2 + i * 0.1 + boardWidth / 2,
              0,
            )
          }
          for (const y of [-height * 0.3, height * 0.3])
            board(width, 0.07, 0.01, 0, y, -exterior * 0.01)
          if (height > 1.2) board(width, 0.07, 0.01, 0, 0, -exterior * 0.01)
        } else {
          for (const edge of [-1, 1]) {
            board(border, height, 0.03, (edge * (width - border)) / 2, 0)
            board(width - 2 * border, border, 0.03, 0, (edge * (height - border)) / 2)
          }
          const innerW = width - 2 * border
          const innerH = height - 2 * border
          if (node.shutters === 'louvered') {
            for (let y = -innerH / 2 + 0.02; y < innerH / 2; y += 0.04)
              board(innerW, Math.min(0.034, innerH), 0.012, 0, y).rotation.x =
                (-exterior * Math.PI) / 6
            if (height > 1.2) board(innerW, border, 0.03, 0, 0)
          } else {
            if (height > 1.2) {
              board(innerW, border, 0.03, 0, 0)
              for (const half of [-1, 1])
                board(
                  innerW,
                  (innerH - border) / 2,
                  0.012,
                  0,
                  (half * (innerH + border)) / 4,
                  -exterior * 0.009,
                )
            } else board(innerW, innerH, 0.012, 0, 0, -exterior * 0.009)
          }
        }
      }
      if (side === -1 && (node.shutterSides ?? 'both') === 'both') {
        const tip = leaves[leaves.length - 1]!
        addBox(
          tip,
          material,
          0.01,
          height,
          0.01,
          side * (width + 0.005),
          0,
          -exterior * (tip === shutter ? 0.02 : 0.04),
        ).name = 'window-shutter-overlap'
      }
    }
  }
  if (!node.corner) {
    const gridTypes = [
      'casement',
      'sliding',
      'single-hung',
      'double-hung',
      'awning',
      'hopper',
      'tilt-turn',
    ]
    // Curved sash outlines need clipped grids; rectangular sashes cover the initial grid contract.
    if (
      node.sashGrid &&
      gridTypes.includes(node.windowType) &&
      (node.openingShape === 'rectangle' || isRectangleOnlyWindowType(node))
    ) {
      const panes: THREE.Mesh[] = []
      mesh.traverse((child) => {
        if (child instanceof THREE.Mesh && child.userData.slotId === 'glass') panes.push(child)
      })
      for (const pane of panes) addSashGrid(node, pane)
    }
    if (hasHardware) {
      for (const name of [
        CASEMENT_WINDOW_SASH_NAME,
        FRENCH_CASEMENT_LEFT_SASH_NAME,
        FRENCH_CASEMENT_RIGHT_SASH_NAME,
        AWNING_WINDOW_SASH_NAME,
        HOPPER_WINDOW_SASH_NAME,
        TILT_TURN_WINDOW_SASH_NAME,
      ]) {
        const sash = mesh.getObjectByName(name)
        if (!sash) continue
        addSashHardware(node, sash, interior)
      }
    }
  }
  if (node.rollerShutter === 'box' || node.rollerShutter === 'concealed') {
    currentWindowSlot = 'shutters'
    const material = resolveWindowSlotMaterial(node, 'shutters')
    const concealed = node.rollerShutter === 'concealed'
    const faceZ = (exterior * wallDepth) / 2 - offset
    if (!concealed) {
      const boxHeight = node.rollerShutterBoxHeight ?? 0.18
      addBox(
        mesh,
        material,
        node.width + 0.08,
        boxHeight,
        0.18,
        0,
        node.height / 2 + boxHeight / 2,
        faceZ + exterior * 0.11,
      ).name = 'window-roller-box'
    }
    // Shutter clearance follows the closed unit, independent of its rendered opening angle.
    poseWindowMovingParts(node, mesh, 0)
    const guideZ = getWindowRollerCurtainZ(mesh, exterior)
    // The concealed head strip shares the curtain plane: inside the frame head it would fight its face.
    if (concealed) {
      addBox(
        mesh,
        material,
        node.width - 0.002,
        0.03,
        0.03,
        0,
        node.height / 2 - 0.016,
        guideZ,
      ).name = 'window-roller-lintel'
    }
    for (const side of [-1, 1])
      addBox(
        mesh,
        material,
        concealed ? 0.025 : 0.04,
        node.height,
        0.03,
        side * (node.width / 2 + (concealed ? -0.0125 : 0.02)),
        0,
        guideZ,
      ).name = 'window-roller-guide'
    mesh.add(
      buildWindowRollerCurtain(
        node,
        material,
        guideZ,
        getWindowRenderShutterAmount(node, 'rollerShutterOpen'),
      ),
    )
  }
}

function syncWindowCutout(node: RenderWindowNode, mesh: THREE.Mesh) {
  if (node.openingKind !== 'opening') {
    addWindowDetails(node, mesh)
    poseWindowMovingParts(
      node,
      mesh,
      getWindowRenderOpenAmount(node),
      getWindowRenderShutterAmount(node, 'shutterOpen'),
    )
    for (const name of [
      CASEMENT_WINDOW_SASH_NAME,
      FRENCH_CASEMENT_LEFT_SASH_NAME,
      FRENCH_CASEMENT_RIGHT_SASH_NAME,
      AWNING_WINDOW_SASH_NAME,
      HOPPER_WINDOW_SASH_NAME,
      TILT_TURN_WINDOW_SASH_NAME,
    ]) {
      const sash = mesh.getObjectByName(name)
      if (sash) disableSubtreeRaycastIfSwung(sash, sash.rotation.y || sash.rotation.x)
    }
  }
  // ── Cutout: invisible raycast hit target for the whole opening ──
  let cutout = mesh.getObjectByName('cutout') as THREE.Mesh | undefined
  if (!cutout) {
    cutout = new THREE.Mesh()
    cutout.name = 'cutout'
    // The cutout (invisible) is proud of the wall on both faces, so it wins the
    // scene raycast over the wall in front of the recessed window — making it
    // the selection AND paint hit target for the whole opening. The paint
    // capability then re-raycasts the window's parts to find the slot. Its depth
    // is snug to the wall (not 1m) so it no longer blankets the room floor in a
    // top-down view; the wall CSG ignores this depth (see getOpeningCutoutProxyDepth).
    mesh.add(cutout)
  }
  cutout.geometry.dispose()
  const depth = resolveOpeningCutoutProxyDepth(node)
  if (isRectangleOnlyWindowType(node)) {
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
  cutout.visible = false
}

// Resolve the cutout proxy depth from the opening's parent wall thickness so
// the proxy stays proud of both wall faces (front/back selection) without the
// old 1m depth that blanketed the floor. Falls back to the default thickness
// when the parent wall isn't a resolvable wall node.
function resolveOpeningCutoutProxyDepth(node: WindowNode): number {
  const parentId = node.parentId
  const parent = parentId ? useScene.document.view().nodes[parentId as AnyNodeId] : undefined
  const wallThickness =
    parent?.type === 'wall' ? getWallThickness(parent as WallNode) : DEFAULT_WALL_THICKNESS
  return getOpeningCutoutProxyDepth(wallThickness)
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
