import {
  type AnyNode,
  type AnyNodeId,
  clampDoorOperationState,
  DEFAULT_WALL_THICKNESS,
  type DoorNode,
  DoorNode as DoorNodeSchema,
  doorHandleStyle,
  getDoorDepth,
  getDoorFloorGuides,
  getDoorOpeningSize,
  getDoorOperatorBox,
  getDoorRenderOpenAmount,
  getSlidingLeaves,
  getSlidingRail,
  getWallThickness,
  isCircularOpening,
  isNativeWall,
  isOutboardSlidingStyle,
  type OpeningCasingHost,
  resolveOpeningCasingHost,
  resolveOpeningFrameDepth,
  SLIDING_LEAF_DEPTH,
  type SlidingLeaf,
  slidingTrackZ,
  type WallNode,
} from '@pascal-app/core'
import { doorStyleLook, doorStylesOf, isLegacyDefaultDoorLook } from '@pascal-app/core/building'
import type {
  MaterialSlotDescriptor,
  PlainGeometryInput,
  PlainGeometryResult,
} from '@pascal-app/core/geometry'
import * as THREE from 'three'
import { applyWorldScaleBoxUVs } from '../../lib/box-uv'
import {
  flushPull,
  hingeJambPart,
  hingeLeafPart,
  knobOnRose,
  leverOnPlate,
  leverOnRose,
  leverOnRoseCurved,
  pullBar,
  roller,
  roundedBox,
  sphere,
  tube,
} from '../../lib/hardware-geometry'
import { type MergePlainPartSpec, mergePlainTree } from '../../lib/merge-plain-parts'
import { buildOpeningCasingMeshes, OPENING_CASING_MESH_NAME } from '../wall/opening-casing-geometry'
import { addCircularDoor } from './circular-door-geometry'
import { buildPanelField, panelProfile } from './leaf-profile'

export const DOOR_HARDWARE_DEFAULT_REF = 'library:metal-chrome'
export const DOOR_PANEL_DEFAULT_REF = 'library:preset-softwhite'
export const DOOR_FRAME_DEFAULT_REF = 'library:preset-softwhite'
export const DOOR_GLASS_DEFAULT_REF = 'library:preset-glass'

const DOOR_RENDER_DEFAULTS = DoorNodeSchema.parse({ id: 'door_render_default' })

// Immutable tag materials used only during synchronous draft construction so the
// builder emits pure slot-tagged meshes without creating or mutating render materials.
const baseMaterial = new THREE.MeshBasicMaterial()
const frameMaterial = new THREE.MeshBasicMaterial()
const revealMaterial = new THREE.MeshBasicMaterial()
const glassMaterial = new THREE.MeshBasicMaterial()
const hardwareMaterial = new THREE.MeshBasicMaterial()

let currentDoorSlot: string | undefined

export function normalizeDoorNodeForRender(node: DoorNode): DoorNode {
  const parsed = DoorNodeSchema.safeParse(node)
  if (parsed.success) return parsed.data
  const retry = DoorNodeSchema.safeParse({ ...node, segments: undefined })
  if (retry.success) return retry.data
  return { ...DOOR_RENDER_DEFAULTS, id: node.id, parentId: node.parentId }
}

function tagDoorSlot(mesh: THREE.Mesh): THREE.Mesh {
  mesh.userData.slotId = currentDoorSlot
  return mesh
}

export interface DoorGeometryDeps {
  wallThickness?: number
  casingHost?: OpeningCasingHost | null
  renderContent?: boolean
  swingAngle?: number
  operationState?: number
}

export function resolveDoorGeometryDependencies(
  node: DoorNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  options?: {
    effectiveNode?: <T extends AnyNode>(candidate: T) => T
    renderOpeningContent?: (parent: AnyNode) => boolean | undefined
    swingAngle?: number
    operationState?: number
  },
): DoorGeometryDeps {
  const resolveEffective =
    options?.effectiveNode ?? (<T extends AnyNode>(candidate: T) => candidate)
  const parent = node.parentId ? nodes[node.parentId] : undefined
  const wall = isNativeWall(parent) ? resolveEffective(parent as WallNode) : undefined
  const hostId = node.roofSegmentId ?? node.parentId
  const hostNode = hostId ? nodes[hostId] : undefined
  const casingHost = resolveOpeningCasingHost(
    node,
    nodes as Record<AnyNodeId, AnyNode>,
    hostNode ? resolveEffective(hostNode) : undefined,
  )
  const renderContent = parent ? options?.renderOpeningContent?.(parent) : undefined
  return {
    wallThickness: wall ? getWallThickness(wall) : DEFAULT_WALL_THICKNESS,
    casingHost: casingHost ?? null,
    renderContent: renderContent ?? true,
    ...(options?.swingAngle !== undefined ? { swingAngle: options.swingAngle } : {}),
    ...(options?.operationState !== undefined ? { operationState: options.operationState } : {}),
  }
}

export function doorMaterialSlots(node: DoorNode): Map<string, MaterialSlotDescriptor> {
  const slots = new Map<string, MaterialSlotDescriptor>()
  slots.set('panel', {
    slotId: 'panel',
    shader: 'default',
    surfaceRole: 'joinery',
    materialRef: node.slots?.panel,
    material: node.material,
    defaultRef: DOOR_PANEL_DEFAULT_REF,
    default: { color: '#e9e7e3', metalness: 0, roughness: 0.5 },
  })
  slots.set('frame', {
    slotId: 'frame',
    shader: 'default',
    surfaceRole: 'joinery',
    materialRef: node.slots?.frame,
    material: node.material,
    defaultRef: DOOR_FRAME_DEFAULT_REF,
    default: { color: '#e9e7e3', metalness: 0, roughness: 0.5 },
  })
  slots.set('glass', {
    slotId: 'glass',
    shader: 'glass',
    surfaceRole: 'glazing',
    materialRef: node.slots?.glass,
    fallbackRef: DOOR_GLASS_DEFAULT_REF,
    default: { color: '#e0f2fe', metalness: 0, roughness: 0.1, opacity: 0.35, transparent: true },
  })
  slots.set('hardware', {
    slotId: 'hardware',
    shader: 'default',
    surfaceRole: 'joinery',
    materialRef: node.slots?.hardware,
    defaultRef: DOOR_HARDWARE_DEFAULT_REF,
    default: { color: '#3a3a3a', metalness: 0, roughness: 0.4 },
  })
  // An operator box takes the frame's finish until it is painted on its own.
  slots.set('operator', {
    slotId: 'operator',
    shader: 'default',
    surfaceRole: 'joinery',
    materialRef: node.slots?.operator,
    fallbackRef: node.slots?.frame,
    material: node.material,
    defaultRef: DOOR_FRAME_DEFAULT_REF,
    default: { color: '#e9e7e3', metalness: 0, roughness: 0.5 },
  })
  for (const face of ['casing-a', 'casing-b'] as const) {
    slots.set(face, {
      slotId: face,
      shader: 'default',
      surfaceRole: 'joinery',
      materialRef: node.slots?.[face],
      fallbackRef: node.slots?.frame,
      material: node.material,
      defaultRef: DOOR_FRAME_DEFAULT_REF,
      default: { color: '#e9e7e3', metalness: 0, roughness: 0.5 },
    })
  }
  slots.set('reveal', {
    slotId: 'reveal',
    shader: 'basic',
    surfaceRole: 'joinery',
    default: { color: '#7f766c', metalness: 0, roughness: 1 },
    parameters: { color: '#7f766c' },
  })
  return slots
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
  customGeometry?: THREE.BufferGeometry,
) {
  const geometry =
    customGeometry ??
    (currentDoorSlot === 'hardware' ? roundedBox(w, h, d) : new THREE.BoxGeometry(w, h, d))
  if (geometry instanceof THREE.BoxGeometry && !geometry.userData.shared) {
    applyWorldScaleBoxUVs(geometry, w, h, d)
  }
  const m = new THREE.Mesh(geometry, material)
  m.position.set(x, y, z)
  tagDoorSlot(m)
  parent.add(m)
  return m
}

function addHardware(
  parent: THREE.Object3D,
  geometry: THREE.BufferGeometry,
  x: number,
  y: number,
  z: number,
) {
  const part = new THREE.Mesh(geometry, hardwareMaterial)
  part.userData.slotId = 'hardware'
  part.position.set(x, y, z)
  parent.add(part)
  return part
}

function addPulls(
  parent: THREE.Object3D,
  x: number,
  y: number,
  faceZ: number,
  centerZ = 0,
  recessed = false,
) {
  for (const face of [-1, 1]) {
    const pull = addHardware(
      parent,
      recessed ? flushPull() : pullBar(),
      x,
      y,
      centerZ + face * faceZ,
    )
    if (face < 0) pull.rotateY(Math.PI)
  }
}

function addRotatedBox(
  parent: THREE.Object3D,
  material: THREE.Material,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  rotationZ: number,
) {
  const geometry = new THREE.BoxGeometry(w, h, d)
  applyWorldScaleBoxUVs(geometry, w, h, d)
  const m = new THREE.Mesh(geometry, material)
  m.position.set(x, y, z)
  m.rotation.z = rotationZ
  tagDoorSlot(m)
  parent.add(m)
}

function addShape(
  parent: THREE.Object3D,
  material: THREE.Material,
  shape: THREE.Shape,
  depth: number,
) {
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: false,
    curveSegments: 24,
  })
  geometry.translate(0, 0, -depth / 2)
  const mesh = new THREE.Mesh(geometry, material)
  tagDoorSlot(mesh)
  parent.add(mesh)
  return mesh
}

function addShapeAt(
  parent: THREE.Object3D,
  material: THREE.Material,
  shape: THREE.Shape,
  depth: number,
  x: number,
  y: number,
  z: number,
) {
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: false,
    curveSegments: 24,
  })
  geometry.translate(x, y, z - depth / 2)
  const mesh = new THREE.Mesh(geometry, material)
  tagDoorSlot(mesh)
  parent.add(mesh)
}

export function getClampedArchHeight(
  width: number,
  height: number,
  archHeight: number | undefined,
) {
  return Math.min(Math.max(archHeight ?? width / 2, 0.01), Math.max(height, 0.01))
}

export function createArchShape(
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

function getArchBoundaryY(x: number, halfWidth: number, springY: number, archHeight: number) {
  if (halfWidth <= 1e-6) return springY
  const t = Math.min(Math.abs(x) / halfWidth, 1)
  return springY + archHeight * Math.sqrt(Math.max(1 - t * t, 0))
}

function getOneSidedArchBoundaryYAtX(
  x: number,
  left: number,
  right: number,
  top: number,
  archHeight: number,
  curvedSide: 'left' | 'right',
) {
  const width = right - left
  if (width <= 1e-6) return top
  const clampedArchHeight = getClampedArchHeight(width, Number.MAX_SAFE_INTEGER, archHeight)
  const springY = top - clampedArchHeight
  const distanceFromApex =
    curvedSide === 'left'
      ? Math.max(0, Math.min((right - x) / width, 1))
      : Math.max(0, Math.min((x - left) / width, 1))
  return (
    springY + clampedArchHeight * Math.sqrt(Math.max(1 - distanceFromApex * distanceFromApex, 0))
  )
}

function getRoundedBoundaryYAtX(
  x: number,
  left: number,
  right: number,
  top: number,
  radii: TopCornerRadii,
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

function createArchBandShape(
  width: number,
  outerSpringY: number,
  outerTopY: number,
  innerSpringY: number,
  innerTopY: number,
  insetX: number,
) {
  const halfWidth = width / 2
  const innerHalfWidth = Math.max(halfWidth - insetX, 0)
  const outerArchHeight = Math.max(outerTopY - outerSpringY, 0)
  const safeInnerTopY = Math.min(innerTopY, outerTopY - 0.001)
  const safeInnerSpringY = Math.min(innerSpringY, safeInnerTopY - 0.001)
  const innerArchHeight = Math.max(safeInnerTopY - safeInnerSpringY, 0)
  const shape = new THREE.Shape()
  const segments = 32
  const getSafeInnerBoundaryY = (x: number) =>
    Math.min(
      getArchBoundaryY(x, innerHalfWidth, safeInnerSpringY, innerArchHeight),
      getArchBoundaryY(x, halfWidth, outerSpringY, outerArchHeight) - 0.001,
    )

  shape.moveTo(-halfWidth, outerSpringY)
  for (let index = 1; index <= segments; index += 1) {
    const x = -halfWidth + width * (index / segments)
    shape.lineTo(x, getArchBoundaryY(x, halfWidth, outerSpringY, outerArchHeight))
  }

  if (innerHalfWidth <= 0.001 || safeInnerTopY <= safeInnerSpringY + 0.001) {
    shape.lineTo(halfWidth, outerSpringY)
    shape.closePath()
    return shape
  }

  shape.lineTo(innerHalfWidth, outerSpringY)
  shape.lineTo(innerHalfWidth, getSafeInnerBoundaryY(innerHalfWidth))
  for (let index = segments - 1; index >= 0; index -= 1) {
    const x = -innerHalfWidth + innerHalfWidth * 2 * (index / segments)
    shape.lineTo(x, getSafeInnerBoundaryY(x))
  }
  shape.lineTo(-innerHalfWidth, outerSpringY)
  shape.lineTo(-halfWidth, outerSpringY)
  shape.closePath()

  return shape
}

function createArchHeadBarShape(width: number, bottomY: number, springY: number, topY: number) {
  const halfWidth = width / 2
  const archHeight = Math.max(topY - springY, 0)
  const shape = new THREE.Shape()
  const segments = 32

  shape.moveTo(-halfWidth, bottomY)
  shape.lineTo(halfWidth, bottomY)
  shape.lineTo(halfWidth, springY)
  for (let index = 1; index <= segments; index += 1) {
    const x = halfWidth - width * (index / segments)
    shape.lineTo(x, getArchBoundaryY(x, halfWidth, springY, archHeight))
  }
  shape.lineTo(-halfWidth, bottomY)
  shape.closePath()

  return shape
}

type TopCornerRadii = {
  topLeft: number
  topRight: number
}

function normalizeTopCornerRadii(
  radii: TopCornerRadii,
  width: number,
  height: number,
): TopCornerRadii {
  const next = { ...radii }
  const scale = Math.min(
    1,
    width / Math.max(next.topLeft + next.topRight, 1e-6),
    height / Math.max(next.topLeft, 1e-6),
    height / Math.max(next.topRight, 1e-6),
  )

  if (scale < 1) {
    next.topLeft *= scale
    next.topRight *= scale
  }

  return next
}

export function getDoorTopRadii(node: DoorNode, width: number, height: number): TopCornerRadii {
  if (node.openingRadiusMode === 'individual') {
    const [topLeft = 0, topRight = 0] = node.openingTopRadii ?? [0.15, 0.15]
    return normalizeTopCornerRadii(
      {
        topLeft: Math.max(topLeft, 0),
        topRight: Math.max(topRight, 0),
      },
      width,
      height,
    )
  }

  const maxRadius = Math.min(width / 2, height)
  const radius = Math.min(Math.max(node.cornerRadius ?? 0.15, 0), maxRadius)
  return { topLeft: radius, topRight: radius }
}

export function createRoundedTopShape(
  left: number,
  right: number,
  bottom: number,
  top: number,
  radii: TopCornerRadii,
) {
  const shape = new THREE.Shape()
  const { topLeft, topRight } = normalizeTopCornerRadii(radii, right - left, top - bottom)

  shape.moveTo(left, bottom)
  shape.lineTo(right, bottom)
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

  shape.lineTo(left, bottom)
  shape.closePath()
  return shape
}

function createRoundedDoorFrameShape(
  width: number,
  height: number,
  frameThickness: number,
  radii: TopCornerRadii,
) {
  const halfWidth = width / 2
  const bottom = -height / 2
  const top = height / 2
  const outerRadii = normalizeTopCornerRadii(radii, width, height)
  const outer = createRoundedTopShape(-halfWidth, halfWidth, bottom, top, outerRadii)
  const inset = Math.min(frameThickness, width / 2 - 0.005, height - 0.005)

  if (inset <= 0.001) return outer

  const innerLeft = -halfWidth + inset
  const innerRight = halfWidth - inset
  const innerTop = top - inset
  const innerRadii = normalizeTopCornerRadii(
    {
      topLeft: Math.max(outerRadii.topLeft - inset, 0),
      topRight: Math.max(outerRadii.topRight - inset, 0),
    },
    innerRight - innerLeft,
    innerTop - bottom,
  )
  const holeShape = createRoundedTopShape(innerLeft, innerRight, bottom, innerTop, innerRadii)
  const hole = new THREE.Path(holeShape.getPoints(32).reverse())
  outer.holes.push(hole)

  return outer
}

function shapeToReversedPath(shape: THREE.Shape) {
  return new THREE.Path(shape.getPoints(40).reverse())
}

function createRoundedLeafFrameShape(
  width: number,
  bottom: number,
  top: number,
  radii: TopCornerRadii,
  insetX: number,
  insetY: number,
) {
  const halfWidth = width / 2
  const outerRadii = normalizeTopCornerRadii(radii, width, top - bottom)
  const outer = createRoundedTopShape(-halfWidth, halfWidth, bottom, top, outerRadii)
  const innerLeft = -halfWidth + insetX
  const innerRight = halfWidth - insetX
  const innerBottom = bottom + insetY
  const innerTop = top - insetY

  if (innerRight <= innerLeft + 0.01 || innerTop <= innerBottom + 0.01) return outer

  const innerRadii = normalizeTopCornerRadii(
    {
      topLeft: Math.max(outerRadii.topLeft - Math.max(insetX, insetY), 0),
      topRight: Math.max(outerRadii.topRight - Math.max(insetX, insetY), 0),
    },
    innerRight - innerLeft,
    innerTop - innerBottom,
  )
  outer.holes.push(
    shapeToReversedPath(
      createRoundedTopShape(innerLeft, innerRight, innerBottom, innerTop, innerRadii),
    ),
  )

  return outer
}

function createRoundedClippedLeafFrameShape(
  left: number,
  right: number,
  bottom: number,
  top: number,
  fullLeft: number,
  fullRight: number,
  radii: TopCornerRadii,
  insetX: number,
  insetY: number,
) {
  const outerRadii = normalizeTopCornerRadii(radii, fullRight - fullLeft, top - bottom)
  const outer = createTopClippedRectShape(left, right, bottom, top, (x) =>
    getRoundedBoundaryYAtX(x, fullLeft, fullRight, top, {
      topLeft: outerRadii.topLeft,
      topRight: outerRadii.topRight,
    }),
  )

  if (!outer) return null

  const innerLeft = left + insetX
  const innerRight = right - insetX
  const innerBottom = bottom + insetY
  const innerTop = top - insetY

  if (innerRight <= innerLeft + 0.01 || innerTop <= innerBottom + 0.01) return outer

  const innerFullLeft = fullLeft + insetX
  const innerFullRight = fullRight - insetX
  const innerRadii = normalizeTopCornerRadii(
    {
      topLeft: Math.max(outerRadii.topLeft - Math.max(insetX, insetY), 0),
      topRight: Math.max(outerRadii.topRight - Math.max(insetX, insetY), 0),
    },
    innerFullRight - innerFullLeft,
    innerTop - innerBottom,
  )
  const holeShape = createTopClippedRectShape(innerLeft, innerRight, innerBottom, innerTop, (x) =>
    getRoundedBoundaryYAtX(x, innerFullLeft, innerFullRight, innerTop, {
      topLeft: innerRadii.topLeft,
      topRight: innerRadii.topRight,
    }),
  )

  if (holeShape) outer.holes.push(shapeToReversedPath(holeShape))

  return outer
}

function createArchedLeafFrameShape(
  width: number,
  bottom: number,
  top: number,
  archHeight: number,
  insetX: number,
  insetY: number,
) {
  const halfWidth = width / 2
  const outer = createArchShape(-halfWidth, halfWidth, bottom, top, archHeight)
  const innerLeft = -halfWidth + insetX
  const innerRight = halfWidth - insetX
  const innerBottom = bottom + insetY
  const innerTop = top - insetY

  if (innerRight <= innerLeft + 0.01 || innerTop <= innerBottom + 0.01) return outer

  const innerArchHeight = getClampedArchHeight(
    innerRight - innerLeft,
    innerTop - innerBottom,
    Math.max(archHeight - insetY, 0.01),
  )
  outer.holes.push(
    shapeToReversedPath(
      createArchShape(innerLeft, innerRight, innerBottom, innerTop, innerArchHeight),
    ),
  )

  return outer
}

function createArchedClippedLeafFrameShape(
  left: number,
  right: number,
  bottom: number,
  top: number,
  fullLeft: number,
  fullRight: number,
  archHeight: number,
  insetX: number,
  insetY: number,
) {
  const fullCenterX = (fullLeft + fullRight) / 2
  const fullHalfWidth = (fullRight - fullLeft) / 2
  const springY = top - archHeight
  const outer = createTopClippedRectShape(left, right, bottom, top, (x) =>
    getArchBoundaryY(x - fullCenterX, fullHalfWidth, springY, archHeight),
  )

  if (!outer) return null

  const innerLeft = left + insetX
  const innerRight = right - insetX
  const innerBottom = bottom + insetY
  const innerTop = top - insetY

  if (innerRight <= innerLeft + 0.01 || innerTop <= innerBottom + 0.01) return outer

  const innerFullLeft = fullLeft + insetX
  const innerFullRight = fullRight - insetX
  const innerArchHeight = getClampedArchHeight(
    innerFullRight - innerFullLeft,
    innerTop - innerBottom,
    Math.max(archHeight - insetY, 0.01),
  )
  const innerFullCenterX = (innerFullLeft + innerFullRight) / 2
  const innerFullHalfWidth = (innerFullRight - innerFullLeft) / 2
  const innerSpringY = innerTop - innerArchHeight
  const holeShape = createTopClippedRectShape(innerLeft, innerRight, innerBottom, innerTop, (x) =>
    getArchBoundaryY(x - innerFullCenterX, innerFullHalfWidth, innerSpringY, innerArchHeight),
  )

  if (holeShape) outer.holes.push(shapeToReversedPath(holeShape))

  return outer
}

function createOneSidedArchLeafFrameShape(
  left: number,
  right: number,
  bottom: number,
  top: number,
  archHeight: number,
  insetX: number,
  insetY: number,
  curvedSide: 'left' | 'right',
) {
  const outer = createTopClippedRectShape(left, right, bottom, top, (x) =>
    getOneSidedArchBoundaryYAtX(x, left, right, top, archHeight, curvedSide),
  )

  if (!outer) return null

  const innerLeft = left + insetX
  const innerRight = right - insetX
  const innerBottom = bottom + insetY
  const innerTop = top - insetY

  if (innerRight <= innerLeft + 0.01 || innerTop <= innerBottom + 0.01) return outer

  const innerArchHeight = getClampedArchHeight(
    innerRight - innerLeft,
    innerTop - innerBottom,
    Math.max(archHeight - insetY, 0.01),
  )
  const holeShape = createTopClippedRectShape(innerLeft, innerRight, innerBottom, innerTop, (x) =>
    getOneSidedArchBoundaryYAtX(x, innerLeft, innerRight, innerTop, innerArchHeight, curvedSide),
  )

  if (holeShape) outer.holes.push(shapeToReversedPath(holeShape))

  return outer
}

function createTopClippedRectShape(
  left: number,
  right: number,
  bottom: number,
  top: number,
  getBoundaryY: (x: number) => number,
) {
  const segments = 20
  const points: { x: number; y: number }[] = []

  for (let index = 0; index <= segments; index += 1) {
    const t = index / segments
    const x = right + (left - right) * t
    const y = Math.min(top, getBoundaryY(x))
    if (y > bottom + 0.001) points.push({ x, y })
  }

  if (points.length < 2) return null

  const shape = new THREE.Shape()
  shape.moveTo(left, bottom)
  shape.lineTo(right, bottom)
  for (const point of points) {
    shape.lineTo(point.x, point.y)
  }
  shape.closePath()
  return shape
}

function addLeafSegmentContent({
  addLeafBox: buildLeafBox,
  addLeafShape,
  leafWidth,
  leafHeight,
  leafCenterX,
  leafCenterY,
  leafDepth,
  segments,
  contentPadding,
  keepFrameWhenEmpty = false,
  flushPullAt,
  renderPerimeterFrame = true,
  openingShape = 'rectangle',
  openingTopRadii,
  archHeight,
  archOuterSide,
}: {
  addLeafBox: (
    material: THREE.Material,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    geometry?: THREE.BufferGeometry,
  ) => void
  addLeafShape?: (material: THREE.Material, shape: THREE.Shape, depth: number) => void
  leafWidth: number
  leafHeight: number
  leafCenterX: number
  leafCenterY: number
  leafDepth: number
  segments: DoorNode['segments']
  contentPadding: DoorNode['contentPadding']
  keepFrameWhenEmpty?: boolean
  flushPullAt?: { x: number; y: number }
  renderPerimeterFrame?: boolean
  openingShape?: DoorNode['openingShape']
  openingTopRadii?: TopCornerRadii
  archHeight?: number
  archOuterSide?: 'left' | 'right'
}) {
  leafWidth = Math.max(0.001, leafWidth - 0.006)
  leafHeight = Math.max(0.001, leafHeight - 0.006)
  let pullFaceZ = leafDepth / 2
  const addLeafBox: typeof buildLeafBox = (material, w, h, d, x, y, z, geometry) => {
    if (geometry) {
      if (flushPullAt) {
        geometry.computeBoundingBox()
        pullFaceZ = Math.max(pullFaceZ, geometry.boundingBox!.max.z)
      }
      return buildLeafBox(material, w, h, d, x, y, z, geometry)
    }
    if (!flushPullAt) return buildLeafBox(material, w, h, d, x, y, z)
    const left = x - w / 2
    const right = x + w / 2
    const bottom = y - h / 2
    const top = y + h / 2
    const cutLeft = Math.max(left, flushPullAt.x - 0.02)
    const cutRight = Math.min(right, flushPullAt.x + 0.02)
    const cutBottom = Math.max(bottom, flushPullAt.y - 0.06)
    const cutTop = Math.min(top, flushPullAt.y + 0.06)
    if (cutLeft >= cutRight || cutBottom >= cutTop) {
      return buildLeafBox(material, w, h, d, x, y, z)
    }
    pullFaceZ = Math.max(pullFaceZ, Math.abs(z) + d / 2)
    for (const [l, r, b, t] of [
      [left, cutLeft, bottom, top],
      [cutRight, right, bottom, top],
      [cutLeft, cutRight, bottom, cutBottom],
      [cutLeft, cutRight, cutTop, top],
    ] as const) {
      if (r > l && t > b) buildLeafBox(material, r - l, t - b, d, (l + r) / 2, (b + t) / 2, z)
    }
  }
  const hasLeafContent = segments.some((seg) => seg.type !== 'empty')
  const shouldRenderFrame = hasLeafContent || keepFrameWhenEmpty
  const cpX = contentPadding[0]
  const cpY = contentPadding[1]
  if (renderPerimeterFrame && shouldRenderFrame && cpY > 0) {
    currentDoorSlot = 'panel'
    addLeafBox(
      baseMaterial,
      leafWidth,
      cpY,
      leafDepth,
      leafCenterX,
      leafCenterY + leafHeight / 2 - cpY / 2,
      0,
    )
    addLeafBox(
      baseMaterial,
      leafWidth,
      cpY,
      leafDepth,
      leafCenterX,
      leafCenterY - leafHeight / 2 + cpY / 2,
      0,
    )
  }
  if (renderPerimeterFrame && shouldRenderFrame && cpX > 0) {
    const innerH = leafHeight - 2 * cpY
    currentDoorSlot = 'panel'
    addLeafBox(
      baseMaterial,
      cpX,
      innerH,
      leafDepth,
      leafCenterX - leafWidth / 2 + cpX / 2,
      leafCenterY,
      0,
    )
    addLeafBox(
      baseMaterial,
      cpX,
      innerH,
      leafDepth,
      leafCenterX + leafWidth / 2 - cpX / 2,
      leafCenterY,
      0,
    )
  }

  const contentW = leafWidth - 2 * cpX
  const contentH = leafHeight - 2 * cpY
  const totalRatio = segments.reduce((sum, s) => sum + s.heightRatio, 0)
  const contentTop = leafCenterY + contentH / 2

  let segY = contentTop
  const leafLeft = leafCenterX - leafWidth / 2
  const leafRight = leafCenterX + leafWidth / 2
  const leafTop = leafCenterY + leafHeight / 2
  const hasShapedTop = openingShape === 'rounded' || openingShape === 'arch'
  const clampedLeafArchHeight =
    openingShape === 'arch' ? getClampedArchHeight(leafWidth, leafHeight, archHeight) : 0
  const leafSpringY = leafTop - clampedLeafArchHeight
  const topBoundaryAtX = (x: number) => {
    if (openingShape === 'rounded' && openingTopRadii) {
      return getRoundedBoundaryYAtX(x, leafLeft, leafRight, leafTop, {
        topLeft: openingTopRadii.topLeft,
        topRight: openingTopRadii.topRight,
      })
    }

    if (openingShape === 'arch') {
      if (archOuterSide) {
        return getOneSidedArchBoundaryYAtX(
          x,
          leafLeft,
          leafRight,
          leafTop,
          clampedLeafArchHeight,
          archOuterSide,
        )
      }

      return getArchBoundaryY(x - leafCenterX, leafWidth / 2, leafSpringY, clampedLeafArchHeight)
    }

    return leafTop
  }

  for (const seg of segments) {
    const segH = (seg.heightRatio / totalRatio) * contentH
    const segCenterY = segY - segH / 2
    const segTop = segY
    const segBottom = segY - segH
    const numCols = seg.columnRatios.length
    const colSum = seg.columnRatios.reduce((a, b) => a + b, 0)
    const usableW = contentW - (numCols - 1) * seg.dividerThickness
    const colWidths = seg.columnRatios.map((r) => (r / colSum) * usableW)

    const colXCenters: number[] = []
    let cx = leafCenterX - contentW / 2
    for (let c = 0; c < numCols; c++) {
      colXCenters.push(cx + colWidths[c]! / 2)
      cx += colWidths[c]!
      if (c < numCols - 1) cx += seg.dividerThickness
    }

    if (seg.type !== 'empty') {
      cx = leafCenterX - contentW / 2
      currentDoorSlot = 'panel'
      for (let c = 0; c < numCols - 1; c++) {
        cx += colWidths[c]!
        const dividerLeft = cx
        const dividerRight = cx + seg.dividerThickness
        const dividerDepth = seg.type === 'panel' ? leafDepth : leafDepth + 0.001
        const dividerShape =
          hasShapedTop && addLeafShape
            ? createTopClippedRectShape(
                dividerLeft,
                dividerRight,
                segBottom,
                segTop,
                topBoundaryAtX,
              )
            : null

        if (dividerShape && addLeafShape) {
          addLeafShape(baseMaterial, dividerShape, dividerDepth)
        } else {
          addLeafBox(
            baseMaterial,
            seg.dividerThickness,
            segH,
            dividerDepth,
            cx + seg.dividerThickness / 2,
            segCenterY,
            0,
          )
        }
        cx += seg.dividerThickness
      }
    }

    for (let c = 0; c < numCols; c++) {
      const colW = colWidths[c]!
      const colX = colXCenters[c]!

      if (seg.type === 'glass') {
        currentDoorSlot = 'glass'
        const glassDepth = Math.max(0.004, leafDepth * 0.15)
        const segmentLeft = colX - colW / 2
        const segmentRight = colX + colW / 2
        const glassShape =
          hasShapedTop && addLeafShape
            ? createTopClippedRectShape(
                segmentLeft,
                segmentRight,
                segBottom,
                segTop,
                topBoundaryAtX,
              )
            : null

        if (glassShape && addLeafShape) {
          addLeafShape(glassMaterial, glassShape, glassDepth)
        } else {
          addLeafBox(glassMaterial, colW, segH, glassDepth, colX, segCenterY, 0)
        }
        currentDoorSlot = 'panel'
        const beadWidth = Math.min(0.012, colW / 4, segH / 4)
        if (glassShape && addLeafShape) {
          const bead = glassShape.clone()
          const hole = createTopClippedRectShape(
            segmentLeft + beadWidth,
            segmentRight - beadWidth,
            segBottom + beadWidth,
            segTop - beadWidth,
            (x) => topBoundaryAtX(x) - beadWidth,
          )
          if (hole) bead.holes.push(shapeToReversedPath(hole))
          addLeafShape(baseMaterial, bead, leafDepth + 0.012)
        } else {
          for (const face of [-1, 1])
            for (const side of [-1, 1]) {
              const z = face * (leafDepth / 2 + 0.003)
              addLeafBox(
                baseMaterial,
                colW,
                beadWidth,
                0.006,
                colX,
                segCenterY + (side * (segH - beadWidth)) / 2,
                z,
              )
              addLeafBox(
                baseMaterial,
                beadWidth,
                segH - 2 * beadWidth,
                0.006,
                colX + (side * (colW - beadWidth)) / 2,
                segCenterY,
                z,
              )
            }
        }
      } else if (seg.type === 'panel') {
        currentDoorSlot = 'panel'
        const segmentLeft = colX - colW / 2
        const segmentRight = colX + colW / 2
        const outerPanelShape =
          hasShapedTop && addLeafShape
            ? createTopClippedRectShape(
                segmentLeft,
                segmentRight,
                segBottom,
                segTop,
                topBoundaryAtX,
              )
            : null

        const panelW = colW - 2 * seg.panelInset
        const panelH = segH - 2 * seg.panelInset
        if (panelW <= 0.01 || panelH <= 0.01 || seg.panelDepth === 0) {
          if (outerPanelShape && addLeafShape)
            addLeafShape(baseMaterial, outerPanelShape, leafDepth)
          else addLeafBox(baseMaterial, colW, segH, leafDepth, colX, segCenterY, 0)
          continue
        }
        const fieldShape = createTopClippedRectShape(
          colX - panelW / 2,
          colX + panelW / 2,
          segBottom + seg.panelInset,
          segTop - seg.panelInset,
          hasShapedTop ? topBoundaryAtX : () => segTop,
        )
        if (!fieldShape) continue
        if (outerPanelShape && addLeafShape) {
          outerPanelShape.holes.push(shapeToReversedPath(fieldShape))
          addLeafShape(baseMaterial, outerPanelShape, leafDepth)
        } else {
          for (const side of [-1, 1]) {
            addLeafBox(
              baseMaterial,
              colW,
              seg.panelInset,
              leafDepth,
              colX,
              segCenterY + (side * (segH - seg.panelInset)) / 2,
              0,
            )
            addLeafBox(
              baseMaterial,
              seg.panelInset,
              panelH,
              leafDepth,
              colX + (side * (colW - seg.panelInset)) / 2,
              segCenterY,
              0,
            )
          }
        }
        addLeafBox(
          baseMaterial,
          panelW,
          panelH,
          leafDepth,
          0,
          0,
          0,
          buildPanelField(
            fieldShape.getPoints(),
            leafDepth,
            seg.panelDepth,
            seg.panelInset,
            flushPullAt,
          ),
        )
      }
    }

    segY -= segH
  }
  return pullFaceZ
}

function addDoorLeaf(
  mesh: THREE.Mesh,
  {
    leafWidth,
    leafHeight,
    leafCenterX,
    leafCenterY,
    leafDepth,
    frameDepth,
    hingeX,
    hingeSide,
    swingRotation,
    openRotationY,
    segments,
    contentPadding,
    handle,
    handleStyle,
    handleBothSides = false,
    handleHeight,
    handleSide,
    doorCloser,
    panicBar,
    panicBarStyle,
    panicBarRods,
    panicBarHeight,
    doorHeight,
    openingShape,
    openingTopRadii,
    archHeight,
    roundedBoundary,
    archedBoundary,
    archOuterSide,
  }: {
    leafWidth: number
    leafHeight: number
    leafCenterX: number
    leafCenterY: number
    leafDepth: number
    frameDepth: number
    hingeX: number
    hingeSide: 'left' | 'right'
    swingRotation: number
    // Leaf rotation (radians, about the hinge Y axis) at fully-open. The GLB
    // exporter reads this off the leaf group to bake an open/close clip; it is
    // the kinematic endpoint, independent of the current `swingRotation`.
    openRotationY: number
    segments: DoorNode['segments']
    contentPadding: DoorNode['contentPadding']
    handle: boolean
    handleStyle: ReturnType<typeof doorHandleStyle>
    handleBothSides?: boolean
    handleHeight: number
    handleSide: DoorNode['handleSide']
    doorCloser: boolean
    panicBar: boolean
    panicBarStyle: DoorNode['panicBarStyle']
    panicBarRods: boolean
    panicBarHeight: number
    doorHeight: number
    openingShape: DoorNode['openingShape']
    openingTopRadii: TopCornerRadii
    archHeight: number
    roundedBoundary?: {
      fullLeft: number
      fullRight: number
      radii: TopCornerRadii
    }
    archedBoundary?: {
      fullLeft: number
      fullRight: number
      archHeight: number
    }
    archOuterSide?: 'left' | 'right'
  },
) {
  const hasLeafContent = segments.some((seg) => seg.type !== 'empty')
  const leafGroup = new THREE.Group()
  const swingFace = Math.sign(openRotationY) * (hingeSide === 'right' ? 1 : -1)
  const pivotZ = (swingFace * leafDepth) / 2
  leafGroup.position.set(hingeX, 0, pivotZ)
  leafGroup.rotation.y = swingRotation
  // Marks this group as the swing leaf and records its fully-open angle so the
  // GLB exporter can bake an open/close animation clip from a single pose. The
  // exporter strips this marker before writing the file.
  leafGroup.userData.pascalSwingLeaf = { axis: 'y', openRotationY }
  mesh.add(leafGroup)

  const addLeafBox = (
    material: THREE.Material,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    geometry?: THREE.BufferGeometry,
  ) => addBox(leafGroup, material, w, h, d, x - hingeX, y, z - pivotZ, geometry)
  const addLeafShape = (material: THREE.Material, shape: THREE.Shape, depth: number) =>
    addShapeAt(leafGroup, material, shape, depth, -hingeX, 0, -pivotZ)

  const localLeafCenterX = leafCenterX - hingeX
  const leafBottom = leafCenterY - leafHeight / 2
  const leafTop = leafCenterY + leafHeight / 2
  const usesShapedLeafFrame = openingShape === 'rounded' || openingShape === 'arch'
  const clearLeafWidth = Math.max(0.001, leafWidth - 0.006)
  const clearLeafHeight = Math.max(0.001, leafHeight - 0.006)

  if (usesShapedLeafFrame && hasLeafContent) {
    const clearLeafBottom = leafCenterY - clearLeafHeight / 2
    const clearLeafTop = leafCenterY + clearLeafHeight / 2
    currentDoorSlot = 'panel'
    if (openingShape === 'rounded') {
      const roundedLeafShape = roundedBoundary
        ? createRoundedClippedLeafFrameShape(
            leafCenterX - clearLeafWidth / 2,
            leafCenterX + clearLeafWidth / 2,
            clearLeafBottom,
            clearLeafTop,
            roundedBoundary.fullLeft,
            roundedBoundary.fullRight,
            roundedBoundary.radii,
            contentPadding[0],
            contentPadding[1],
          )
        : createRoundedLeafFrameShape(
            clearLeafWidth,
            clearLeafBottom,
            clearLeafTop,
            openingTopRadii,
            contentPadding[0],
            contentPadding[1],
          )

      if (roundedLeafShape) {
        if (roundedBoundary) {
          addLeafShape(baseMaterial, roundedLeafShape, leafDepth)
        } else {
          addShapeAt(
            leafGroup,
            baseMaterial,
            roundedLeafShape,
            leafDepth,
            localLeafCenterX,
            0,
            -pivotZ,
          )
        }
      }
    } else if (openingShape === 'arch') {
      const archedLeafShape = archOuterSide
        ? createOneSidedArchLeafFrameShape(
            leafCenterX - clearLeafWidth / 2,
            leafCenterX + clearLeafWidth / 2,
            clearLeafBottom,
            clearLeafTop,
            archHeight,
            contentPadding[0],
            contentPadding[1],
            archOuterSide,
          )
        : archedBoundary
          ? createArchedClippedLeafFrameShape(
              leafCenterX - clearLeafWidth / 2,
              leafCenterX + clearLeafWidth / 2,
              clearLeafBottom,
              clearLeafTop,
              archedBoundary.fullLeft,
              archedBoundary.fullRight,
              archedBoundary.archHeight,
              contentPadding[0],
              contentPadding[1],
            )
          : createArchedLeafFrameShape(
              clearLeafWidth,
              clearLeafBottom,
              clearLeafTop,
              getClampedArchHeight(clearLeafWidth, clearLeafHeight, archHeight),
              contentPadding[0],
              contentPadding[1],
            )

      if (archedLeafShape) {
        if (archOuterSide || archedBoundary) {
          addLeafShape(baseMaterial, archedLeafShape, leafDepth)
        } else {
          addShapeAt(
            leafGroup,
            baseMaterial,
            archedLeafShape,
            leafDepth,
            localLeafCenterX,
            0,
            -pivotZ,
          )
        }
      }
    }
  }

  addLeafSegmentContent({
    addLeafBox,
    addLeafShape,
    leafWidth,
    leafHeight,
    leafCenterX,
    leafCenterY,
    leafDepth,
    segments,
    contentPadding,
    renderPerimeterFrame: !usesShapedLeafFrame,
    openingShape,
    openingTopRadii,
    archHeight,
    archOuterSide,
  })

  if (hasLeafContent && handle) {
    currentDoorSlot = 'hardware'
    const handleY = handleHeight - doorHeight / 2
    const handleX =
      handleSide === 'right'
        ? leafCenterX + leafWidth / 2 - 0.06
        : handleSide === 'center'
          ? leafCenterX
          : leafCenterX - leafWidth / 2 + 0.06
    const contentH = clearLeafHeight - 2 * contentPadding[1]
    const totalRatio = segments.reduce((sum, segment) => sum + segment.heightRatio, 0)
    let segmentTop = leafCenterY + contentH / 2
    let panelDepth = 0
    for (const segment of segments) {
      const segmentBottom = segmentTop - (contentH * segment.heightRatio) / totalRatio
      if (handleY >= segmentBottom && handleY <= segmentTop && segment.type === 'panel') {
        const contentW = clearLeafWidth - 2 * contentPadding[0]
        const sum = segment.columnRatios.reduce((a, b) => a + b, 0)
        const usableW = contentW - (segment.columnRatios.length - 1) * segment.dividerThickness
        let columnLeft = leafCenterX - contentW / 2
        for (const ratio of segment.columnRatios) {
          const columnW = (usableW * ratio) / sum
          const fieldW = columnW - 2 * segment.panelInset
          const fieldH = segmentTop - segmentBottom - 2 * segment.panelInset
          const edgeDistance = Math.min(
            fieldW / 2 - Math.abs(handleX - columnLeft - columnW / 2),
            fieldH / 2 - Math.abs(handleY - (segmentTop + segmentBottom) / 2),
          )
          if (edgeDistance > 0 && fieldW > 0.01 && fieldH > 0.01 && segment.panelDepth !== 0) {
            const profile = panelProfile(
              leafDepth,
              segment.panelDepth,
              segment.panelInset,
              fieldW,
              fieldH,
            )
            panelDepth = profile[profile.length - 1]!.depth
            for (let i = 1; i < profile.length; i++) {
              const outside = profile[i - 1]!
              const inside = profile[i]!
              if (edgeDistance <= inside.inset) {
                const t = (edgeDistance - outside.inset) / (inside.inset - outside.inset)
                panelDepth = outside.depth + t * (inside.depth - outside.depth)
                break
              }
            }
            break
          }
          columnLeft += columnW + segment.dividerThickness
        }
        break
      }
      segmentTop = segmentBottom
    }
    const faceZ = leafDepth / 2 + panelDepth
    // Panic hardware owns the push face (+z): no lever beside the bar there.
    const leverFaces = (handleBothSides ? [1, -1] : [1]).filter((face) => !(panicBar && face > 0))
    for (const face of leverFaces) {
      const lever = addHardware(
        leafGroup,
        handleStyle === 'knob'
          ? knobOnRose()
          : handleStyle === 'bar'
            ? pullBar(true)
            : handleStyle === 'plate'
              ? leverOnPlate()
              : handleStyle === 'lever-curved'
                ? leverOnRoseCurved()
                : leverOnRose(),
        handleX - hingeX,
        handleY,
        face * faceZ - pivotZ,
      )
      if (face < 0) lever.rotateY(Math.PI)
      const gripDirection = face * (hingeSide === 'left' ? -1 : 1)
      if (gripDirection < 0 && handleStyle !== 'bar' && handleStyle !== 'knob')
        lever.rotateZ(Math.PI)
    }
  }

  if (hasLeafContent && doorCloser) {
    currentDoorSlot = 'hardware'
    const latchSign = hingeSide === 'left' ? 1 : -1
    const offsetScale = Math.min(1, leafWidth / 0.4)
    const closerY = leafTop - 0.04
    const bodyX = hingeX + latchSign * 0.16 * offsetScale
    const pullFace = -swingFace
    const bodyZ = pullFace * (leafDepth / 2 + 0.03)
    addLeafBox(hardwareMaterial, 0.28, 0.055, 0.055, bodyX, closerY, bodyZ)
    const armY = closerY + 0.0275
    // The latch-end spindle recedes from the head shoe as the leaf opens.
    const closedPivot = new THREE.Vector3(hingeX + latchSign * 0.27 * offsetScale, armY, bodyZ)
    const closedElbow = new THREE.Vector3(
      hingeX + latchSign * 0.18 * offsetScale,
      armY,
      pullFace * (frameDepth / 2 + 0.19),
    )
    const shoe = new THREE.Vector3(
      hingeX + latchSign * 0.34 * offsetScale,
      armY,
      pullFace * (frameDepth / 2 + 0.015),
    )
    // The shoe overlaps the head face; its underside shares the body pivot's plane below the soffit.
    addHardware(mesh, roundedBox(0.09, 0.025, 0.03), shoe.x, armY + 0.0125, shoe.z)
    const pivotOffset = new THREE.Vector3(hingeX, 0, pivotZ)
    const axis = new THREE.Vector3(0, 1, 0)
    const pivot = closedPivot
      .clone()
      .sub(pivotOffset)
      .applyAxisAngle(axis, swingRotation)
      .add(pivotOffset)
    // Use the cached tubes' millimetre lengths as the actual linkage lengths.
    const l1 = Math.round(closedPivot.distanceTo(closedElbow) * 1000) / 1000
    const l2 = Math.round(shoe.distanceTo(closedElbow) * 1000) / 1000
    const delta = shoe.clone().sub(pivot)
    const distance = delta.length()
    const direction =
      distance > 1e-9 ? delta.divideScalar(distance) : new THREE.Vector3(latchSign, 0, 0)
    // Unreachable anchors keep fixed-length links collinear rather than stretching them.
    const reach = Math.max(Math.abs(l1 - l2), Math.min(l1 + l2, distance))
    const along = reach > 1e-9 ? (l1 * l1 - l2 * l2 + reach * reach) / (2 * reach) : 0
    const bow = Math.sqrt(Math.max(0, l1 * l1 - along * along))
    const normal = new THREE.Vector3(-direction.z, 0, direction.x)
    if (normal.z * pullFace < 0) normal.negate()
    const elbow = pivot.clone().addScaledVector(direction, along).addScaledVector(normal, bow)
    for (const [parent, radius, start, end] of [
      [leafGroup, 0.0075, pivot, elbow],
      [mesh, 0.006, shoe, elbow],
    ] as const) {
      const localStart = start.clone()
      const localEnd = end.clone()
      if (parent === leafGroup) {
        localStart.sub(pivotOffset).applyAxisAngle(axis, -swingRotation)
        localEnd.sub(pivotOffset).applyAxisAngle(axis, -swingRotation)
      }
      const vector = localEnd.clone().sub(localStart)
      const length = parent === leafGroup ? l1 : l2
      const center = localStart.clone().addScaledVector(vector.clone().normalize(), length / 2)
      const arm = addHardware(parent, tube(radius, length), center.x, center.y, center.z)
      arm.quaternion.setFromUnitVectors(axis, vector.normalize())
    }
    addHardware(mesh, sphere(0.009), elbow.x, elbow.y, elbow.z)
  }

  if (hasLeafContent && panicBar) {
    const barY = panicBarHeight - doorHeight / 2
    const latchSign = hingeSide === 'left' ? 1 : -1
    const latchX = leafCenterX + latchSign * (leafWidth / 2 - 0.055)
    const hingeEndX = leafCenterX - latchSign * (leafWidth / 2 - 0.04)
    const faceZ = (swingFace * leafDepth) / 2
    const device = (geometry: THREE.BufferGeometry, x: number, y: number, offFace: number) => {
      const part = addHardware(
        leafGroup,
        geometry,
        x - hingeX,
        y,
        faceZ + swingFace * offFace - pivotZ,
      )
      if (swingFace < 0) part.rotateY(Math.PI)
      return part
    }
    const touchbar = panicBarStyle === 'touchbar'
    const caseHeight = touchbar ? 0.1 : 0.07
    device(
      roundedBox(touchbar ? 0.09 : 0.075, caseHeight, touchbar ? 0.055 : 0.06),
      latchX,
      barY,
      touchbar ? 0.0275 : 0.03,
    )
    device(roundedBox(touchbar ? 0.035 : 0.04, 0.07, 0.05), hingeEndX, barY, 0.025)
    const barLength = Math.abs(latchX - hingeEndX)
    const bar = device(
      touchbar ? roundedBox(barLength, 0.06, 0.03) : tube(0.0125, barLength),
      (latchX + hingeEndX) / 2,
      barY,
      touchbar ? 0.035 : 0.045,
    )
    if (!touchbar) bar.rotateZ(Math.PI / 2)
    if (panicBarRods) {
      for (const end of [-1, 1]) {
        const latchY = end > 0 ? leafTop - 0.05 : leafBottom + 0.05
        device(roundedBox(0.035, 0.06, 0.04), latchX, latchY, 0.02)
        const startY = barY + (end * caseHeight) / 2
        const endY = latchY - end * 0.03
        const rodY = (startY + endY) / 2
        device(tube(0.006, Math.abs(endY - startY)), latchX, rodY, 0.025)
        device(roundedBox(0.03, 0.02, 0.03), latchX, rodY, 0.015)
      }
    }
  }

  if (hasLeafContent) {
    currentDoorSlot = 'hardware'
    const leafHinges = new THREE.Group()
    leafHinges.name = 'door-leaf-hinges'
    leafGroup.add(leafHinges)
    const hingeH = 0.1
    const hingeRadii = roundedBoundary?.radii ?? openingTopRadii
    const cornerDrop =
      openingShape === 'rounded'
        ? hingeSide === 'left'
          ? hingeRadii.topLeft
          : hingeRadii.topRight
        : openingShape === 'arch'
          ? getClampedArchHeight(leafWidth, leafHeight, archHeight)
          : 0
    // Hinges need their full height supported by the straight jamb below the curve.
    const straightEdgeTop = leafTop - cornerDrop
    for (const hingeY of [leafBottom + 0.25, (leafBottom + leafTop) / 2, leafTop - 0.25]) {
      if (hingeY + hingeH / 2 > straightEdgeTop + 1e-6) continue
      const jambPart = addHardware(mesh, hingeJambPart(), hingeX, hingeY, pivotZ)
      const leafPart = addHardware(leafHinges, hingeLeafPart(), 0, hingeY, 0)
      for (const part of [jambPart, leafPart]) {
        if (hingeSide === 'right') part.rotateZ(Math.PI)
        if (swingFace < 0) part.rotateX(Math.PI)
      }
    }
  }

  // When the leaf is swung open it projects into the room and would otherwise
  // win a top-down selection click over the floor beneath it. Drop only the
  // swung leaf out of the raycast; a closed leaf stays in the wall plane and
  // keeps its hit-eligibility (so paint-by-slot still works on it).
}

// Names of the re-poseable moving groups each operation-door builder emits. The
// builder fills them with geometry at the CLOSED pose; `poseDoorMovingParts`
// then transforms the group to a given open fraction. This is the same
// build-once + pose-at-t split windows use (`poseWindowMovingParts`), and it is
// the single source of truth for door kinematics: the live system poses the
// registered mesh, and the GLB exporter poses an export clone to sample the
// open/close keyframes for a baked animation clip.
const SLIDING_ACTIVE_PANEL_NAME = 'door-sliding-active'

function slidingPanels(
  node: Pick<DoorNode, 'leafCount' | 'slideDirection' | 'slidingStyle'>,
  width: number,
) {
  const count = Math.max(2, Math.min(4, node.leafCount ?? 2))
  const sign = node.slideDirection === 'right' ? 1 : -1
  const pitch = width / count
  return Array.from({ length: count }, (_, index) => {
    const front =
      node.slidingStyle === 'bypass'
        ? index % 2 === (count === 3 || sign < 0 ? 1 : 0)
        : count === 4
          ? index === 1 || index === 2
          : count === 3
            ? index === 1
            : index === (sign < 0 ? 1 : 0)
    const travel = front
      ? (count === 4 && node.slidingStyle !== 'bypass' ? (index === 1 ? -1 : 1) : sign) *
        (count === 2 ? width * 0.44 : pitch)
      : 0
    return {
      index,
      front,
      travel,
      x: count === 2 ? (index === 0 ? -1 : 1) * width * 0.23 : -width / 2 + pitch * (index + 0.5),
      width: count === 2 ? width * 0.54 : pitch + 0.02,
    }
  })
}

function slidingPanelName(index: number, first: number) {
  return index === first ? SLIDING_ACTIVE_PANEL_NAME : `${SLIDING_ACTIVE_PANEL_NAME}-${index}`
}

const SLIDING_LEAF_NAME = 'door-sliding-leaf-'
const FLOOR_GUIDE_NAME = 'door-floor-guide'

/** An outboard sliding leaf's group: one per side and track, as `getSlidingLeaves` lists them. */
function slidingLeafName(leaf: Pick<SlidingLeaf, 'side' | 'track'>) {
  return `${SLIDING_LEAF_NAME}${leaf.side}-${leaf.track}`
}
const POCKET_LEAF_NAME = 'door-pocket-leaf'
const BARN_LEAF_NAME = 'door-barn-leaf'
const TILTUP_LEAF_NAME = 'door-tiltup-leaf'
// Folding panels form a hinged chain; each `<name><index>` group is parented to
// the previous one so a single per-joint rotation reproduces the accordion.
const FOLDING_PANEL_NAME = 'door-fold-'
// Sectional panels each ride the overhead curve independently (non-rigid as a
// set), so each `<name><index>` group is posed on its own.
const SECTIONAL_PANEL_NAME = 'door-sectional-'
const ROLLUP_CURTAIN_NAME = 'door-rollup-curtain'

/**
 * Pose an operation door's moving parts (sliding/pocket/barn leaf, tilt-up and
 * sectional panels, folding chain, roll-up curtain) at `value` (0 = closed,
 * 1 = open) by transforming the named groups its builder emitted at the closed
 * pose. Returns true when the door type has a pose path and its groups exist.
 *
 * Mirrors `poseWindowMovingParts`: the live door system calls it after a
 * (re)build so `operationState` is reflected, and the GLB exporter calls it on a
 * clone to sample keyframes. Swing doors are not handled here — their leaf group
 * carries a `pascalSwingLeaf` marker the exporter reads directly.
 *
 * Roll-up is the one type whose live geometry changes (slats vanish onto a
 * drum), which a glTF clip can't express; the baked approximation scales the
 * curtain up into the lintel. The live roll-up animation keeps its full-detail
 * rebuild and is intentionally NOT routed through this scale.
 */
export function poseDoorMovingParts(
  node: DoorNode,
  mesh: THREE.Object3D | undefined,
  value: number,
): boolean {
  if (!mesh) return false
  const t = clampDoorOperationState(value)
  const frameThickness = node.frameThickness
  const insideWidth = node.width - 2 * frameThickness
  const leafHeight = node.height - frameThickness
  const leafCenterY = -frameThickness / 2

  switch (node.doorType) {
    case 'sliding': {
      if (isOutboardSlidingStyle(node.slidingStyle)) {
        let posed = false
        for (const leaf of getSlidingLeaves(node)) {
          const group = mesh.getObjectByName(slidingLeafName(leaf))
          if (!group) continue
          group.position.x = leaf.travel * t
          posed = true
        }
        return posed
      }
      const panels = slidingPanels(node, insideWidth)
      const first = panels.find((panel) => panel.front)!.index
      let posed = false
      for (const panel of panels) {
        const group = mesh.getObjectByName(slidingPanelName(panel.index, first))
        if (!group) continue
        group.position.x = panel.travel * t
        posed = true
      }
      return posed
    }
    case 'pocket': {
      const group = mesh.getObjectByName(POCKET_LEAF_NAME)
      if (!group) return false
      const slideSign = node.slideDirection === 'right' ? 1 : -1
      group.position.x = slideSign * insideWidth * t
      return true
    }
    case 'barn': {
      const group = mesh.getObjectByName(BARN_LEAF_NAME)
      if (!group) return false
      const slideSign = node.slideDirection === 'right' ? 1 : -1
      group.position.x = slideSign * insideWidth * t
      return true
    }
    case 'garage-tiltup': {
      const group = mesh.getObjectByName(TILTUP_LEAF_NAME)
      if (!group) return false
      // Rigid hinge: the closed leaf hangs from the lintel; opening rotates it
      // about the top edge. `position` keeps the top edge tracking the hinge as
      // the group rotates about its own origin (see the closed build below).
      const angle = (Math.PI / 2) * t
      const hingeY = leafCenterY + leafHeight / 2
      group.rotation.set(-angle, 0, 0)
      group.position.set(0, hingeY * (1 - Math.cos(angle)), Math.sin(angle) * (hingeY - leafHeight))
      return true
    }
    case 'folding': {
      const panelCount = node.leafCount >= 6 ? node.leafCount : node.leafCount === 2 ? 2 : 4
      const foldAngle = Math.PI * 0.44 * t
      // Each panel group is parented to the previous, so its rotation is the
      // joint angle (the change in absolute segment direction), not the absolute
      // angle: alternating panels target ∓foldAngle, so joints fold by ±2·angle.
      // The leading sign folds the leaves toward −z (matching the original rig).
      let posed = false
      let prevDirection = 0
      for (let index = 0; index < panelCount; index++) {
        const group = mesh.getObjectByName(`${FOLDING_PANEL_NAME}${index}`)
        const direction =
          (index % 2 === 0 ? -1 : 1) * (panelCount > 4 && node.slideDirection === 'right' ? -1 : 1)
        if (group) {
          posed = true
          // Set the full triple (not just `.y`): when the export clones and
          // decomposes the door matrix, a |Y| > π/2 rotation re-derives into a
          // gimbal-flipped euler (x=z=π). Assigning only `.y` would leave that
          // π residue on x/z and bake a flipped rest pose.
          group.rotation.set(0, (prevDirection - direction) * foldAngle, 0)
        }
        prevDirection = direction
      }
      return posed
    }
    case 'garage-sectional': {
      const panelCount = Math.max(3, Math.min(12, Math.round(node.garagePanelCount)))
      const panelHeight = leafHeight / panelCount
      const curveRadius = panelHeight * 0.58
      const curveLength = (Math.PI / 2) * curveRadius
      const overheadY = leafCenterY + leafHeight / 2 - panelHeight / 2
      const openAmount = getDoorRenderOpenAmount('garage-sectional', t)
      const travel =
        openAmount * ((panelCount - 1) * panelHeight + curveLength + panelHeight * 0.65)
      let posed = false
      for (let index = 0; index < panelCount; index++) {
        const group = mesh.getObjectByName(`${SECTIONAL_PANEL_NAME}${index}`)
        if (!group) continue
        posed = true
        const orderFromTop = panelCount - 1 - index
        const pathPosition = travel - orderFromTop * panelHeight
        let y = overheadY + pathPosition
        let z = 0
        let rotationX = 0
        if (pathPosition > 0 && pathPosition <= curveLength) {
          const theta = pathPosition / curveRadius
          rotationX = -theta
          y = overheadY + curveRadius * Math.sin(theta)
          z = -curveRadius * (1 - Math.cos(theta))
        } else if (pathPosition > curveLength) {
          rotationX = -Math.PI / 2
          y = overheadY + curveRadius
          z = -(curveRadius + pathPosition - curveLength)
        }
        group.position.set(0, y, z)
        group.rotation.set(rotationX, 0, 0)
      }
      return posed
    }
    case 'garage-rollup': {
      const group = mesh.getObjectByName(ROLLUP_CURTAIN_NAME)
      if (!group) return false
      group.scale.y = Math.max(0.02, 1 - t)
      return true
    }
    default:
      return false
  }
}

function addFoldingDoor(
  mesh: THREE.Mesh,
  {
    insideWidth,
    leafHeight,
    leafCenterY,
    leafDepth,
    frameThickness,
    frameDepth,
    leafCount,
    slideDirection,
    doorHeight,
    handleHeight,
    segments,
    contentPadding,
  }: {
    insideWidth: number
    leafHeight: number
    leafCenterY: number
    leafDepth: number
    frameThickness: number
    frameDepth: number
    leafCount: DoorNode['leafCount']
    slideDirection: DoorNode['slideDirection']
    doorHeight: number
    handleHeight: number
    segments: DoorNode['segments']
    contentPadding: DoorNode['contentPadding']
  },
) {
  const panelCount = leafCount >= 6 ? leafCount : leafCount === 2 ? 2 : 4
  const sign = panelCount > 4 && slideDirection === 'right' ? -1 : 1
  const panelLength = insideWidth / panelCount

  currentDoorSlot = 'hardware'
  addBox(
    mesh,
    hardwareMaterial,
    insideWidth,
    Math.min(frameThickness * 0.5, 0.025),
    Math.max(frameDepth * 0.45, 0.035),
    0,
    leafCenterY + leafHeight / 2 - 0.018,
    0,
  )

  // Build the panels as a hinged chain at the CLOSED pose: each panel group is
  // parented to the previous one at that panel's end (`panelLength` along local
  // x), starting from the left jamb. At rest every joint is straight, so the
  // panels lie flat across the opening; `poseDoorMovingParts` folds the joints.
  let parent: THREE.Object3D = mesh
  let pullFaceZ = leafDepth / 2
  const handleY = handleHeight - doorHeight / 2
  for (let index = 0; index < panelCount; index++) {
    const group = new THREE.Group()
    group.name = `${FOLDING_PANEL_NAME}${index}`
    group.position.set(index === 0 ? (-sign * insideWidth) / 2 : sign * panelLength, 0, 0)
    parent.add(group)

    // Panel content runs from local x=0 to x=panelLength, so it is centred at
    // panelLength/2 within the group (the segment helper centres on leafCenterX).
    currentDoorSlot = undefined
    const addFoldingLeafBox = (
      material: THREE.Material,
      w: number,
      h: number,
      d: number,
      x: number,
      y: number,
      z: number,
      geometry?: THREE.BufferGeometry,
    ) => addBox(group, material, w, h, d, sign * (panelLength / 2 + x), y, z, geometry)

    pullFaceZ = addLeafSegmentContent({
      addLeafBox: addFoldingLeafBox,
      flushPullAt:
        index === panelCount - 1 ? { x: panelLength / 2 - 0.035, y: handleY } : undefined,
      leafWidth: Math.max(0.08, panelLength),
      leafHeight,
      leafCenterX: 0,
      leafCenterY,
      leafDepth,
      segments,
      contentPadding,
      keepFrameWhenEmpty: true,
    })

    // Reveal posts at the panel's hinge edges (local x=0 and x=panelLength).
    currentDoorSlot = undefined
    for (const px of [0, panelLength]) {
      addBox(
        group,
        revealMaterial,
        0.018,
        leafHeight * 0.92,
        leafDepth + 0.016,
        sign * px,
        leafCenterY,
        0,
      )
    }

    parent = group
  }

  // Handle on the free end of the last panel (its local x=panelLength edge).
  currentDoorSlot = 'hardware'
  addPulls(parent, sign * (panelLength - 0.035), handleY, pullFaceZ, 0, true)
}

function addPocketDoor(
  mesh: THREE.Mesh,
  {
    insideWidth,
    leafHeight,
    leafCenterY,
    leafDepth,
    frameThickness,
    frameDepth,
    slideDirection,
    doorHeight,
    handleHeight,
    segments,
    contentPadding,
  }: {
    insideWidth: number
    leafHeight: number
    leafCenterY: number
    leafDepth: number
    frameThickness: number
    frameDepth: number
    slideDirection: DoorNode['slideDirection']
    doorHeight: number
    handleHeight: number
    segments: DoorNode['segments']
    contentPadding: DoorNode['contentPadding']
  },
) {
  const slideSign = slideDirection === 'right' ? 1 : -1
  const leafWidth = insideWidth
  const topY = leafCenterY + leafHeight / 2
  const pocketCenterX = slideSign * insideWidth
  const handleY = handleHeight - doorHeight / 2
  // Leaf built closed (centred in the opening); `poseDoorMovingParts` slides the
  // group into the pocket. Handle rides inside the group at its closed offset.
  const handleX = -slideSign * (leafWidth / 2 - 0.055)

  currentDoorSlot = 'hardware'
  addBox(
    mesh,
    hardwareMaterial,
    insideWidth * 2,
    Math.min(frameThickness * 0.45, 0.024),
    Math.max(frameDepth * 0.38, 0.03),
    slideSign * (insideWidth / 2),
    topY - 0.018,
    0,
  )
  currentDoorSlot = undefined
  addBox(
    mesh,
    revealMaterial,
    insideWidth * 0.9,
    0.018,
    Math.max(frameDepth * 0.32, 0.026),
    pocketCenterX,
    topY - 0.055,
    0,
  )
  addBox(
    mesh,
    revealMaterial,
    0.018,
    leafHeight * 0.94,
    leafDepth + 0.014,
    slideSign * insideWidth * 0.5,
    leafCenterY,
    0,
  )

  const leafGroup = new THREE.Group()
  leafGroup.name = POCKET_LEAF_NAME
  mesh.add(leafGroup)

  const addPocketLeafBox = (
    material: THREE.Material,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    geometry?: THREE.BufferGeometry,
  ) => addBox(leafGroup, material, w, h, d, x, y, z, geometry)

  const pullFaceZ = addLeafSegmentContent({
    addLeafBox: addPocketLeafBox,
    flushPullAt: { x: handleX, y: handleY },
    leafWidth,
    leafHeight,
    leafCenterX: 0,
    leafCenterY,
    leafDepth,
    segments,
    contentPadding,
  })
  currentDoorSlot = 'hardware'
  addPulls(leafGroup, handleX, handleY, pullFaceZ, 0, true)
}

function addBarnDoor(
  mesh: THREE.Mesh,
  {
    insideWidth,
    leafHeight,
    leafCenterY,
    leafDepth,
    frameThickness,
    frameDepth,
    slideDirection,
    doorHeight,
    handleHeight,
    segments,
    contentPadding,
  }: {
    insideWidth: number
    leafHeight: number
    leafCenterY: number
    leafDepth: number
    frameThickness: number
    frameDepth: number
    slideDirection: DoorNode['slideDirection']
    doorHeight: number
    handleHeight: number
    segments: DoorNode['segments']
    contentPadding: DoorNode['contentPadding']
  },
) {
  const slideSign = slideDirection === 'right' ? 1 : -1
  const leafWidth = insideWidth * 1.06
  const faceZ = frameDepth / 2 + leafDepth / 2 + 0.028
  const trackY = leafCenterY + leafHeight / 2 + Math.max(frameThickness * 0.55, 0.045)
  const railLength = insideWidth * 2.25
  const railCenterX = slideSign * (insideWidth * 0.56)
  const handleY = handleHeight - doorHeight / 2
  // Leaf + wheels + handle ride the BARN_LEAF group, built closed (leaf centred
  // in the opening); `poseDoorMovingParts` slides the group along the rail. The
  // rail and end stops stay static on the mesh.
  const handleX = -slideSign * (leafWidth / 2 - 0.075)
  const wheelY = trackY + 0.035 / 2 + 0.0425

  currentDoorSlot = 'hardware'
  addBox(mesh, hardwareMaterial, railLength, 0.035, 0.035, railCenterX, trackY, faceZ + 0.01)
  for (const end of [-1, 1]) {
    addHardware(
      mesh,
      roller(0.02, 0.03),
      railCenterX + (end * railLength) / 2,
      trackY,
      faceZ + 0.01,
    )
  }

  const leafGroup = new THREE.Group()
  leafGroup.name = BARN_LEAF_NAME
  mesh.add(leafGroup)

  const addBarnLeafBox = (
    material: THREE.Material,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    geometry?: THREE.BufferGeometry,
  ) => addBox(leafGroup, material, w, h, d, x, y, faceZ + z, geometry)

  addLeafSegmentContent({
    addLeafBox: addBarnLeafBox,
    leafWidth,
    leafHeight,
    leafCenterX: 0,
    leafCenterY,
    leafDepth,
    segments,
    contentPadding,
    keepFrameWhenEmpty: true,
  })

  currentDoorSlot = undefined
  addRotatedBox(
    leafGroup,
    revealMaterial,
    0.018,
    leafHeight * 0.86,
    0.012,
    0,
    leafCenterY,
    faceZ + leafDepth / 2 + 0.014,
    -0.52,
  )
  addRotatedBox(
    leafGroup,
    revealMaterial,
    0.018,
    leafHeight * 0.86,
    0.012,
    0,
    leafCenterY,
    faceZ + leafDepth / 2 + 0.014,
    0.52,
  )

  currentDoorSlot = 'hardware'
  for (const offset of [-leafWidth * 0.28, leafWidth * 0.28]) {
    addHardware(leafGroup, roller(0.0425, 0.02), offset, wheelY, faceZ + 0.01)
    addBox(leafGroup, hardwareMaterial, 0.026, 0.16, 0.026, offset, wheelY - 0.075, faceZ + 0.033)
  }

  currentDoorSlot = 'hardware'
  for (const face of [-1, 1]) {
    const pull = addHardware(
      leafGroup,
      pullBar(),
      handleX,
      handleY,
      faceZ + face * (leafDepth / 2 + 0.023),
    )
    if (face < 0) pull.rotateY(Math.PI)
  }
}

function addSlidingDoor(
  mesh: THREE.Mesh,
  {
    insideWidth,
    leafHeight,
    leafCenterY,
    leafDepth,
    frameThickness,
    frameDepth,
    slideDirection,
    leafCount,
    slidingStyle,
    doorHeight,
    handleHeight,
    segments,
    contentPadding,
  }: {
    insideWidth: number
    leafHeight: number
    leafCenterY: number
    leafDepth: number
    frameThickness: number
    frameDepth: number
    slideDirection: DoorNode['slideDirection']
    leafCount: DoorNode['leafCount']
    slidingStyle: DoorNode['slidingStyle']
    doorHeight: number
    handleHeight: number
    segments: DoorNode['segments']
    contentPadding: DoorNode['contentPadding']
  },
) {
  const panels = slidingPanels({ leafCount, slideDirection, slidingStyle }, insideWidth)
  const first = panels.find((panel) => panel.front)!.index
  const handleY = handleHeight - doorHeight / 2
  currentDoorSlot = 'hardware'
  addBox(
    mesh,
    hardwareMaterial,
    insideWidth,
    0.024,
    Math.max(frameDepth * 0.32, 0.026),
    0,
    leafCenterY + leafHeight / 2 - Math.min(frameThickness * 0.35, 0.02),
    0,
  )
  addBox(
    mesh,
    hardwareMaterial,
    insideWidth,
    0.018,
    Math.max(frameDepth * 0.28, 0.022),
    0,
    -leafHeight / 2 + 0.04,
    0,
  )
  for (const panel of panels) {
    const group = new THREE.Group()
    group.name = slidingPanelName(panel.index, first)
    mesh.add(group)
    const z = panel.front ? leafDepth / 2 + 0.016 : -leafDepth / 2 - 0.006
    const hasPull = panel.front || slidingStyle === 'bypass'
    const handleX = (slideDirection === 'left' ? 1 : -1) * (panel.width / 2 - 0.06)
    const addPanelBox = (
      material: THREE.Material,
      w: number,
      h: number,
      d: number,
      x: number,
      y: number,
      depth: number,
      geometry?: THREE.BufferGeometry,
    ) => addBox(group, material, w, h, d, x + panel.x, y, depth + z, geometry)
    currentDoorSlot = undefined
    const pullFaceZ = addLeafSegmentContent({
      addLeafBox: addPanelBox,
      ...(hasPull ? { flushPullAt: { x: handleX, y: handleY } } : {}),
      leafWidth: panel.width,
      leafHeight,
      leafCenterX: 0,
      leafCenterY,
      leafDepth,
      segments,
      contentPadding,
      keepFrameWhenEmpty: true,
    })
    if (hasPull) {
      currentDoorSlot = 'hardware'
      addPulls(group, panel.x + handleX, handleY, pullFaceZ, z, true)
    }
  }
}

/**
 * An outboard sliding door (single, bi-parting, telescopic): each leaf on its own track in front of
 * the frame's face (or of the wall face, face-mounted, lapping the jambs and head), built closed in
 * its named group, under a head rail long enough for the parked stack. The fixed side panels and
 * transom are the door's fixed lights, on the frame plane; the operator box or cover and the floor
 * guides come from core, as the plan draws them.
 */
function addOutboardSlidingDoor(
  mesh: THREE.Mesh,
  node: DoorNode & { frameDepth: number },
  {
    handleY,
    segments,
    contentPadding,
    wallThickness,
  }: {
    handleY: number
    segments: DoorNode['segments']
    contentPadding: DoorNode['contentPadding']
    wallThickness: number
  },
) {
  const leaves = getSlidingLeaves(node)
  const depth = getDoorDepth(node, wallThickness)
  const rail = getSlidingRail(node, depth)
  if (!rail) return
  const trackZ = (track: number) => slidingTrackZ(node, track, depth)
  const tracks = Math.max(...leaves.map((leaf) => leaf.track))
  const bottom = -node.height / 2
  // The leaves hang from the rail: in the reveal level with the frame head, in front of it; on the
  // wall face, lapping the head, under the box over it. Core gives the rail, as the wall checks read.
  const leafTop = bottom + rail.bottom
  currentDoorSlot = 'hardware'
  addBox(
    mesh,
    hardwareMaterial,
    rail.right - rail.left,
    rail.top - rail.bottom,
    rail.front - rail.back,
    (rail.left + rail.right) / 2,
    bottom + (rail.bottom + rail.top) / 2,
    (rail.front + rail.back) / 2,
  )
  const box = getDoorOperatorBox(node, depth)
  if (box) {
    currentDoorSlot = 'operator'
    addBox(
      mesh,
      frameMaterial,
      box.right - box.left,
      box.top - box.bottom,
      box.front - box.back,
      (box.left + box.right) / 2,
      bottom + (box.bottom + box.top) / 2,
      (box.back + box.front) / 2,
    ).name = box.kind === 'exposed' ? 'door-operator-box' : 'door-operator-cover'
  }
  for (const guide of getDoorFloorGuides(node, depth)) {
    currentDoorSlot = 'hardware'
    addBox(
      mesh,
      hardwareMaterial,
      guide.right - guide.left,
      guide.top - guide.bottom,
      guide.front - guide.back,
      (guide.left + guide.right) / 2,
      bottom + (guide.bottom + guide.top) / 2,
      (guide.back + guide.front) / 2,
    ).name = FLOOR_GUIDE_NAME
  }
  // The leaves hang from the rail, 1 cm clear of the floor.
  const height = leafTop - bottom - 0.01
  const centerY = bottom + 0.01 + height / 2
  for (const leaf of leaves) {
    const group = new THREE.Group()
    group.name = slidingLeafName(leaf)
    mesh.add(group)
    const z = trackZ(leaf.track)
    const dir = leaf.side === 'left' ? -1 : 1
    // The pull sits by the leading edge, the one that meets the far jamb or the other side.
    const pull =
      node.handle && leaf.track === tracks
        ? { x: -dir * (leaf.width / 2 - 0.06), y: handleY }
        : null
    currentDoorSlot = undefined
    const pullFaceZ = addLeafSegmentContent({
      addLeafBox: (material, w, h, d, x, y, depth, geometry) =>
        addBox(group, material, w, h, d, x + leaf.x, y, depth + z, geometry),
      ...(pull ? { flushPullAt: pull } : {}),
      leafWidth: leaf.width,
      leafHeight: height,
      leafCenterX: 0,
      leafCenterY: centerY,
      leafDepth: SLIDING_LEAF_DEPTH,
      segments,
      contentPadding,
      keepFrameWhenEmpty: true,
    })
    if (pull) {
      currentDoorSlot = 'hardware'
      addPulls(group, leaf.x + pull.x, pull.y, pullFaceZ, z, true)
    }
  }
}

function addGarageSectionalDoor(
  mesh: THREE.Mesh,
  {
    insideWidth,
    leafHeight,
    leafCenterY,
    leafDepth,
    frameThickness,
    frameDepth,
    garagePanelCount,
  }: {
    insideWidth: number
    leafHeight: number
    leafCenterY: number
    leafDepth: number
    frameThickness: number
    frameDepth: number
    garagePanelCount: number
  },
) {
  const panelCount = Math.max(3, Math.min(12, Math.round(garagePanelCount)))
  const panelHeight = leafHeight / panelCount
  const panelGap = Math.min(0.012, panelHeight * 0.08)
  const travelDepth = Math.max(leafHeight, 1.4)
  const railY = leafCenterY + leafHeight / 2 - 0.04
  const railZ = -travelDepth / 2

  currentDoorSlot = 'hardware'
  addBox(
    mesh,
    hardwareMaterial,
    0.035,
    Math.max(0.04, frameThickness * 0.75),
    travelDepth,
    -insideWidth / 2 + 0.035,
    railY,
    railZ,
  )
  addBox(
    mesh,
    hardwareMaterial,
    0.035,
    Math.max(0.04, frameThickness * 0.75),
    travelDepth,
    insideWidth / 2 - 0.035,
    railY,
    railZ,
  )

  // Each panel is built flat (centred at its group origin) and the trims sit on
  // the panel's front face in local space; `poseDoorMovingParts` rides each
  // group along the overhead curve. Panel order, geometry and trim placement
  // match the inline curve math (which the pose function reuses).
  const revealOffset = (panelHeight - panelGap) * 0.22
  const trimDepth = 0.01
  const trimFaceOffset = leafDepth / 2 + trimDepth + 0.006
  for (let index = 0; index < panelCount; index++) {
    const group = new THREE.Group()
    group.name = `${SECTIONAL_PANEL_NAME}${index}`
    mesh.add(group)

    currentDoorSlot = 'panel'
    addBox(
      group,
      baseMaterial,
      insideWidth,
      Math.max(0.04, panelHeight - panelGap),
      leafDepth,
      0,
      0,
      0,
    )
    currentDoorSlot = undefined
    addBox(
      group,
      revealMaterial,
      insideWidth - 0.16,
      0.012,
      trimDepth,
      0,
      revealOffset,
      trimFaceOffset,
    )
    addBox(
      group,
      revealMaterial,
      insideWidth - 0.16,
      0.012,
      trimDepth,
      0,
      -revealOffset,
      trimFaceOffset,
    )
  }

  currentDoorSlot = 'hardware'
  addBox(mesh, hardwareMaterial, insideWidth, 0.032, Math.max(frameDepth * 0.36, 0.03), 0, railY, 0)
}

/** Door height is unbounded in saved scenes; past this count the slats widen instead. */
const GARAGE_ROLLUP_MAX_SLATS = 256

function addGarageRollupDoor(
  mesh: THREE.Mesh,
  {
    insideWidth,
    leafHeight,
    leafCenterY,
    leafDepth,
    frameThickness,
    frameDepth,
    operationState,
  }: {
    insideWidth: number
    leafHeight: number
    leafCenterY: number
    leafDepth: number
    frameThickness: number
    frameDepth: number
    operationState: number
  },
) {
  const openAmount = clampDoorOperationState(operationState)
  const slatHeight = Math.max(
    0.055,
    Math.min(0.11, leafHeight / 22),
    leafHeight / GARAGE_ROLLUP_MAX_SLATS,
  )
  const visibleHeight = leafHeight * (1 - openAmount)
  const visibleSlatCount = Math.min(GARAGE_ROLLUP_MAX_SLATS, Math.ceil(visibleHeight / slatHeight))
  const topY = leafCenterY + leafHeight / 2
  const drumMaxRadius = Math.max(0.12, Math.min(0.22, leafHeight * 0.075))
  const drumY = topY + drumMaxRadius * 0.12
  const drumZ = -frameDepth / 2 - drumMaxRadius * 0.72

  currentDoorSlot = 'hardware'
  addBox(
    mesh,
    hardwareMaterial,
    0.032,
    leafHeight,
    Math.max(frameDepth * 0.48, 0.035),
    -insideWidth / 2 + 0.03,
    leafCenterY,
    0,
  )
  addBox(
    mesh,
    hardwareMaterial,
    0.032,
    leafHeight,
    Math.max(frameDepth * 0.48, 0.035),
    insideWidth / 2 - 0.03,
    leafCenterY,
    0,
  )

  if (visibleHeight > 0.01) {
    // Wrap the visible curtain in a group pivoted at the lintel (topY). The live
    // door keeps rebuilding the full slat detail per `operationState` (this group
    // is just an organisational wrapper at scale 1 — world positions unchanged),
    // but it gives the GLB exporter a single node to scale up into the header as
    // an open clip, since the slats can't literally vanish in a glTF animation.
    const curtain = new THREE.Group()
    curtain.name = ROLLUP_CURTAIN_NAME
    curtain.position.set(0, topY, 0)
    mesh.add(curtain)

    currentDoorSlot = 'panel'
    addBox(curtain, baseMaterial, insideWidth, visibleHeight, leafDepth, 0, -visibleHeight / 2, 0)

    currentDoorSlot = undefined
    for (let index = 0; index < visibleSlatCount; index++) {
      const y = -Math.min(visibleHeight, index * slatHeight)
      addBox(curtain, revealMaterial, insideWidth - 0.08, 0.01, 0.012, 0, y, leafDepth / 2 + 0.012)
    }

    const bottomBarHeight = 0.028
    addBox(
      curtain,
      revealMaterial,
      insideWidth - 0.04,
      bottomBarHeight,
      leafDepth + 0.018,
      0,
      -visibleHeight + bottomBarHeight / 2,
      leafDepth / 2 + 0.004,
    )
  }

  currentDoorSlot = 'panel'
  const drum = new THREE.Mesh(
    new THREE.CylinderGeometry(drumMaxRadius, drumMaxRadius, insideWidth + frameThickness, 36),
    baseMaterial,
  )
  drum.position.set(0, drumY, drumZ)
  drum.rotation.z = Math.PI / 2
  tagDoorSlot(drum)
  mesh.add(drum)

  currentDoorSlot = 'hardware'
  addBox(
    mesh,
    hardwareMaterial,
    insideWidth + frameThickness,
    0.026,
    Math.max(frameDepth * 0.52, 0.04),
    0,
    topY + 0.02,
    0,
  )
}

function addGarageTiltupDoor(
  mesh: THREE.Mesh,
  {
    insideWidth,
    leafHeight,
    leafCenterY,
    leafDepth,
    frameThickness,
    frameDepth,
  }: {
    insideWidth: number
    leafHeight: number
    leafCenterY: number
    leafDepth: number
    frameThickness: number
    frameDepth: number
  },
) {
  const hingeY = leafCenterY + leafHeight / 2
  // Leaf built closed (hanging from the lintel); `poseDoorMovingParts` rotates
  // the group about the top hinge to open it. Rails + top bar stay static.
  const panelCenterY = hingeY - leafHeight / 2
  const railLength = Math.max(leafHeight * 0.72, 1.2)
  const railY = hingeY - frameThickness * 0.35
  const railZ = -railLength / 2

  currentDoorSlot = 'hardware'
  addBox(
    mesh,
    hardwareMaterial,
    0.03,
    Math.max(frameThickness * 0.7, 0.035),
    railLength,
    -insideWidth / 2 + 0.04,
    railY,
    railZ,
  )
  addBox(
    mesh,
    hardwareMaterial,
    0.03,
    Math.max(frameThickness * 0.7, 0.035),
    railLength,
    insideWidth / 2 - 0.04,
    railY,
    railZ,
  )

  const leafGroup = new THREE.Group()
  leafGroup.name = TILTUP_LEAF_NAME
  mesh.add(leafGroup)

  currentDoorSlot = 'panel'
  addBox(leafGroup, baseMaterial, insideWidth, leafHeight, leafDepth, 0, panelCenterY, 0)

  const insetWidth = Math.max(0.1, insideWidth - 0.22)
  const insetHeight = Math.max(0.1, leafHeight - 0.28)
  const trimDepth = 0.012
  const trimFaceOffset = leafDepth / 2 + trimDepth + 0.006
  const addTiltupTrim = (localX: number, localY: number, trimWidth: number, trimHeight: number) => {
    currentDoorSlot = undefined
    addBox(
      leafGroup,
      revealMaterial,
      trimWidth,
      trimHeight,
      trimDepth,
      localX,
      panelCenterY + localY,
      trimFaceOffset,
    )
  }

  addTiltupTrim(0, insetHeight / 2, insetWidth, 0.018)
  addTiltupTrim(0, -insetHeight / 2, insetWidth, 0.018)
  addTiltupTrim(-insetWidth / 2, 0, 0.018, insetHeight)
  addTiltupTrim(insetWidth / 2, 0, 0.018, insetHeight)

  currentDoorSlot = 'hardware'
  addBox(
    mesh,
    hardwareMaterial,
    insideWidth,
    0.026,
    Math.max(frameDepth * 0.4, 0.035),
    0,
    hingeY,
    0,
  )
}

export function getEffectiveOpeningShape(node: DoorNode): DoorNode['openingShape'] {
  if (node.openingShape === 'circle') return isCircularOpening(node) ? 'circle' : 'rectangle'
  const size = getDoorOpeningSize(node)
  return size.width !== node.width ||
    size.height !== node.height ||
    node.doorType === 'folding' ||
    node.doorType === 'pocket' ||
    node.doorType === 'barn' ||
    node.doorType === 'sliding'
    ? 'rectangle'
    : (node.openingShape ?? 'rectangle')
}

/** An automatic door's side panel or transom, kept as its own group inside `door-fixed-lights`. */
const FIXED_LIGHT_NAME = 'door-fixed-light-'

function addDoorFixedLights(
  node: DoorNode & { frameDepth: number },
  mesh: THREE.Mesh,
  look: Pick<DoorNode, 'segments' | 'contentPadding'>,
) {
  const size = getDoorOpeningSize(node)
  if (size.width === node.width && size.height === node.height) return
  const group = new THREE.Group()
  group.name = 'door-fixed-lights'
  mesh.add(group)
  const f = node.frameThickness
  const bottom = -node.height / 2
  const top = bottom + size.height
  const left = -size.width / 2 - size.leafOffsetX
  const right = left + size.width
  const box = (
    slot: 'frame' | 'glass' | 'panel',
    w: number,
    h: number,
    x: number,
    y: number,
    parent: THREE.Object3D = group,
  ) => {
    if (w <= 0 || h <= 0) return
    currentDoorSlot = slot
    addBox(
      parent,
      slot === 'glass' ? glassMaterial : slot === 'panel' ? baseMaterial : frameMaterial,
      w,
      h,
      slot === 'glass' ? 0.008 : node.frameDepth,
      x,
      y,
      0,
    )
  }
  // An automatic door's fixed panels line up with its leaves, so they are built as one: same
  // rows, columns and profiles. A swing door's sidelights and transom stay glazed lights.
  const automatic = node.doorType === 'sliding' && isOutboardSlidingStyle(node.slidingStyle)
  const light = (name: string) => {
    const part = new THREE.Group()
    part.name = `${FIXED_LIGHT_NAME}${name}`
    group.add(part)
    return part
  }
  const fill = (
    parent: THREE.Object3D,
    w: number,
    h: number,
    x: number,
    y: number,
    segments: DoorNode['segments'],
  ) => {
    if (w <= 0 || h <= 0) return
    addLeafSegmentContent({
      addLeafBox: (material, bw, bh, d, bx, by, z, geometry) =>
        addBox(parent, material, bw, bh, d, bx + x, by, z, geometry),
      leafWidth: w,
      leafHeight: h,
      leafCenterX: 0,
      leafCenterY: y,
      leafDepth: SLIDING_LEAF_DEPTH,
      segments,
      contentPadding: look.contentPadding,
      keepFrameWhenEmpty: true,
    })
  }
  const [firstRow] = look.segments
  const singleLite =
    look.segments.length === 1 && firstRow?.type === 'glass' && firstRow.columnRatios.length === 1
  const paneled = doorStylesOf(node).includes('paneled-glass')
  for (const [side, extra] of [
    [-1, node.sidelightLeft ?? 0],
    [1, node.sidelightRight ?? 0],
  ] as const) {
    if (!extra) continue
    const outerX = side < 0 ? left + f / 2 : right - f / 2
    box('frame', f, node.height, outerX, 0)
    const x = side * (node.width / 2 + extra / 2 - f / 2)
    const w = extra - f
    box('frame', extra, f, side * (node.width / 2 + extra / 2), node.height / 2 - f / 2)
    if (automatic) {
      const part = light(side < 0 ? 'left' : 'right')
      const lightBottom = bottom + f
      const lightTop = node.height / 2 - f
      box('frame', w, f, x, bottom + f / 2)
      // A single tall lite keeps the safety rail across it at mid height.
      if (singleLite && node.height > 1.2) {
        const mid = (lightBottom + lightTop) / 2
        box('frame', w, f, x, mid, part)
        fill(part, w, mid - f / 2 - lightBottom, x, (lightBottom + mid - f / 2) / 2, look.segments)
        fill(part, w, lightTop - mid - f / 2, x, (lightTop + mid + f / 2) / 2, look.segments)
      } else fill(part, w, lightTop - lightBottom, x, (lightTop + lightBottom) / 2, look.segments)
      continue
    }
    const glassBottom = bottom + (paneled ? 0.3 : f)
    const glassTop = node.height / 2 - f
    box(paneled ? 'panel' : 'frame', w, paneled ? 0.3 : f, x, bottom + (paneled ? 0.15 : f / 2))
    const mid = node.height > 1.2 ? (glassBottom + glassTop) / 2 : undefined
    if (mid === undefined) box('glass', w, glassTop - glassBottom, x, (glassTop + glassBottom) / 2)
    else {
      box('frame', w, f, x, mid)
      box('glass', w, mid - f / 2 - glassBottom, x, (glassBottom + mid - f / 2) / 2)
      box('glass', w, glassTop - mid - f / 2, x, (glassTop + mid + f / 2) / 2)
    }
  }
  // The transom stands on the operator box's head, which the operator builder fills.
  const transom = size.height - node.height - size.headHeight
  const sill = node.height / 2 + size.headHeight
  if (transom > 0) {
    box('frame', size.width, f, -size.leafOffsetX, sill - f / 2)
    box('frame', size.width, f, -size.leafOffsetX, top - f / 2)
    box('frame', f, transom, left + f / 2, sill + transom / 2)
    box('frame', f, transom, right - f / 2, sill + transom / 2)
    if (automatic && firstRow) {
      // One bay over each side panel and one over the leaves, glazed or solid as the leaf's top row.
      const part = light('transom')
      const row = {
        ...firstRow,
        type: firstRow.type === 'empty' ? 'glass' : firstRow.type,
        heightRatio: 1,
        columnRatios: [1],
      }
      const edges = [
        left + f,
        ...(node.sidelightLeft ? [-node.width / 2] : []),
        ...(node.sidelightRight ? [node.width / 2] : []),
        right - f,
      ]
      for (let i = 0; i < edges.length - 1; i++) {
        const [l, r] = [edges[i]!, edges[i + 1]!]
        fill(part, r - l, transom - f, (l + r) / 2, sill + (transom - f) / 2, [row])
      }
    } else
      box('glass', size.width - 2 * f, transom - f, -size.leafOffsetX, sill + (transom - f) / 2)
  }
  currentDoorSlot = undefined
}

function isPreservedDoorGroup(object: THREE.Object3D): boolean {
  if (object.userData?.pascalSwingLeaf) return true
  const name = object.name
  if (!name) return false
  return (
    name === 'door-fixed-lights' ||
    name.startsWith(FIXED_LIGHT_NAME) ||
    name === POCKET_LEAF_NAME ||
    name === BARN_LEAF_NAME ||
    name === TILTUP_LEAF_NAME ||
    name === ROLLUP_CURTAIN_NAME ||
    name.startsWith(FOLDING_PANEL_NAME) ||
    name.startsWith(SECTIONAL_PANEL_NAME) ||
    name.startsWith(SLIDING_ACTIVE_PANEL_NAME) ||
    name.startsWith(SLIDING_LEAF_NAME)
  )
}

function classifyDoorMesh(mesh: THREE.Mesh): MergePlainPartSpec | null {
  if (mesh.name === 'cutout') return null
  const pos = mesh.geometry?.getAttribute('position')
  if (!pos || pos.count === 0) return null
  const slotId = mesh.userData?.slotId as string | undefined
  if (slotId === 'casing-a' || slotId === 'casing-b') {
    return {
      slotId,
      name: OPENING_CASING_MESH_NAME,
      surfaceRole: 'joinery',
      ifcRole: 'frame',
      occluder: true,
    }
  }
  if (slotId === 'operator') {
    return {
      slotId,
      name: mesh.name,
      surfaceRole: 'joinery',
      ifcRole: 'frame',
      occluder: true,
    }
  }
  if (mesh.name === FLOOR_GUIDE_NAME) {
    return {
      slotId: 'hardware',
      name: mesh.name,
      surfaceRole: 'joinery',
      ifcRole: 'hardware',
      occluder: true,
    }
  }
  if (mesh.material === glassMaterial || slotId === 'glass') {
    return {
      slotId: 'glass',
      surfaceRole: 'glazing',
      ifcRole: 'glazing',
      occluder: false,
    }
  }
  if (mesh.material === hardwareMaterial || slotId === 'hardware') {
    return {
      slotId: 'hardware',
      surfaceRole: 'joinery',
      ifcRole: 'hardware',
      occluder: true,
    }
  }
  if (mesh.material === revealMaterial) {
    return {
      slotId: 'reveal',
      paintSlotId: null,
      surfaceRole: 'joinery',
      ifcRole: 'panel',
      occluder: true,
    }
  }
  if (mesh.material === frameMaterial || slotId === 'frame') {
    return {
      slotId: 'frame',
      pickSubId: mesh.userData.frameMember,
      surfaceRole: 'joinery',
      ifcRole: 'frame',
      occluder: true,
    }
  }
  return {
    slotId: 'panel',
    surfaceRole: 'joinery',
    ifcRole: 'panel',
    occluder: true,
  }
}

/**
 * Pure pre-merge draft hierarchy of a door in door-local coordinates (used by
 * `buildPlainDoorGeometry` and geometry parity checks). Caller owns transient
 * non-shared geometries inside the returned group.
 */
export function buildDoorDraft(rawNode: DoorNode, deps: DoorGeometryDeps = {}): THREE.Group {
  const normalized = normalizeDoorNodeForRender(rawNode)
  const wallThickness = deps.wallThickness ?? DEFAULT_WALL_THICKNESS
  const node: DoorNode & { frameDepth: number } = {
    ...normalized,
    frameDepth: resolveOpeningFrameDepth(normalized, wallThickness),
  }
  const root = new THREE.Group()
  currentDoorSlot = undefined

  try {
    if (deps.casingHost) {
      for (const casing of buildOpeningCasingMeshes(node, deps.casingHost, frameMaterial)) {
        root.add(casing)
      }
    }

    const {
      width,
      height,
      openingKind,
      openingShape: rawOpeningShape,
      frameThickness,
      frameDepth,
      threshold,
      thresholdHeight,
      segments: storedSegments,
      handle,
      handleHeight,
      handleSide,
      doorCloser,
      panicBar,
      panicBarStyle,
      panicBarRods,
      panicBarHeight,
      contentPadding: storedPadding,
      hingesSide,
      swingDirection,
      swingAngle: nodeSwingAngle = 0,
      doorType = 'hinged',
      operationState: nodeOperationState = 0,
      leafCount = 1,
      slideDirection = 'left',
      slidingStyle,
      garagePanelCount = 4,
    } = node
    const { segments, contentPadding } = isLegacyDefaultDoorLook({
      segments: storedSegments,
      contentPadding: storedPadding,
    })
      ? doorStyleLook('panel')
      : { segments: storedSegments, contentPadding: storedPadding }
    const openingShape = getEffectiveOpeningShape(node) ?? rawOpeningShape
    const swingAngle = deps.swingAngle ?? nodeSwingAngle
    const operationState = deps.operationState ?? nodeOperationState
    const clampedSwingAngle = Math.max(0, Math.min(Math.PI / 2, swingAngle))

    if (openingKind === 'opening' || deps.renderContent === false) {
      return root
    }

    if (openingShape === 'circle') {
      addCircularDoor(root, node, clampedSwingAngle)
      return root
    }

    const insideWidth = width - 2 * frameThickness
    const leafH = height - frameThickness
    const leafDepth = 0.04
    const leafCenterY = -frameThickness / 2
    const swingDirectionSign = swingDirection === 'inward' ? 1 : -1

    // ── Frame members ──
    currentDoorSlot = 'frame'
    if (openingShape === 'arch') {
      const frameBottom = -height / 2
      const frameTop = height / 2
      const frameArchHeight = getClampedArchHeight(width, height, node.archHeight)
      const frameSpringY = frameTop - frameArchHeight
      const frameInnerTopY = frameTop - frameThickness
      const frameInnerSpringY = Math.min(frameSpringY + frameThickness, frameInnerTopY)
      const useShallowHeadBar = frameArchHeight <= frameThickness * 2
      const frameHeadBottomY = useShallowHeadBar ? frameSpringY - frameThickness : frameSpringY
      const postHeight = Math.max(frameHeadBottomY - frameBottom, 0.01)

      addBox(
        root,
        frameMaterial,
        frameThickness,
        postHeight,
        frameDepth,
        -width / 2 + frameThickness / 2,
        frameBottom + postHeight / 2,
        0,
      ).userData.frameMember = 'jamb.l'
      addBox(
        root,
        frameMaterial,
        frameThickness,
        postHeight,
        frameDepth,
        width / 2 - frameThickness / 2,
        frameBottom + postHeight / 2,
        0,
      ).userData.frameMember = 'jamb.r'
      addShape(
        root,
        frameMaterial,
        useShallowHeadBar
          ? createArchHeadBarShape(width, frameHeadBottomY, frameSpringY, frameTop)
          : createArchBandShape(
              width,
              frameSpringY,
              frameTop,
              frameInnerSpringY,
              frameInnerTopY,
              frameThickness,
            ),
        frameDepth,
      ).userData.frameMember = 'head'
    } else if (openingShape === 'rounded') {
      addShape(
        root,
        frameMaterial,
        createRoundedDoorFrameShape(
          width,
          height,
          frameThickness,
          getDoorTopRadii(node, width, height),
        ),
        frameDepth,
      )
    } else {
      addBox(
        root,
        frameMaterial,
        frameThickness,
        height,
        frameDepth,
        -width / 2 + frameThickness / 2,
        0,
        0,
      ).userData.frameMember = 'jamb.l'
      addBox(
        root,
        frameMaterial,
        frameThickness,
        height,
        frameDepth,
        width / 2 - frameThickness / 2,
        0,
        0,
      ).userData.frameMember = 'jamb.r'
      addBox(
        root,
        frameMaterial,
        width,
        frameThickness,
        frameDepth,
        0,
        height / 2 - frameThickness / 2,
        0,
      ).userData.frameMember = 'head'
    }

    if (openingShape === 'rectangle' && ['hinged', 'double', 'french'].includes(doorType)) {
      const stopZ = -swingDirectionSign * (leafDepth / 2 + 0.016)
      for (const side of [-1, 1]) {
        const stop = addBox(
          root,
          frameMaterial,
          0.012,
          leafH,
          0.032,
          side * (insideWidth / 2 - 0.006),
          leafCenterY,
          stopZ,
        )
        stop.name = 'door-jamb-stop'
        stop.userData.frameMember = side < 0 ? 'jamb.l.stop' : 'jamb.r.stop'
      }
      const headStop = addBox(
        root,
        frameMaterial,
        insideWidth - 0.024,
        0.012,
        0.032,
        0,
        height / 2 - frameThickness - 0.006,
        stopZ,
      )
      headStop.name = 'door-jamb-stop'
      headStop.userData.frameMember = 'head.stop'
    }

    if (threshold) {
      currentDoorSlot = 'frame'
      addBox(
        root,
        frameMaterial,
        insideWidth,
        thresholdHeight,
        frameDepth,
        0,
        -height / 2 + thresholdHeight / 2,
        0,
      ).userData.frameMember = 'threshold'
    }

    if (doorType === 'garage-sectional') {
      addGarageSectionalDoor(root as unknown as THREE.Mesh, {
        insideWidth,
        leafHeight: leafH,
        leafCenterY,
        leafDepth,
        frameThickness,
        frameDepth,
        garagePanelCount,
      })
    } else if (doorType === 'garage-rollup') {
      addGarageRollupDoor(root as unknown as THREE.Mesh, {
        insideWidth,
        leafHeight: leafH,
        leafCenterY,
        leafDepth,
        frameThickness,
        frameDepth,
        operationState,
      })
    } else if (doorType === 'garage-tiltup') {
      addGarageTiltupDoor(root as unknown as THREE.Mesh, {
        insideWidth,
        leafHeight: leafH,
        leafCenterY,
        leafDepth,
        frameThickness,
        frameDepth,
      })
    } else if (doorType === 'folding') {
      addFoldingDoor(root as unknown as THREE.Mesh, {
        insideWidth,
        leafHeight: leafH,
        leafCenterY,
        leafDepth,
        frameThickness,
        frameDepth,
        leafCount,
        slideDirection,
        doorHeight: height,
        handleHeight,
        segments,
        contentPadding,
      })
    } else if (doorType === 'pocket') {
      addPocketDoor(root as unknown as THREE.Mesh, {
        insideWidth,
        leafHeight: leafH,
        leafCenterY,
        leafDepth,
        frameThickness,
        frameDepth,
        slideDirection,
        doorHeight: height,
        handleHeight,
        segments,
        contentPadding,
      })
    } else if (doorType === 'barn') {
      addBarnDoor(root as unknown as THREE.Mesh, {
        insideWidth,
        leafHeight: leafH,
        leafCenterY,
        leafDepth,
        frameThickness,
        frameDepth,
        slideDirection,
        doorHeight: height,
        handleHeight,
        segments,
        contentPadding,
      })
    } else if (doorType === 'sliding' && isOutboardSlidingStyle(slidingStyle)) {
      addOutboardSlidingDoor(root as unknown as THREE.Mesh, node, {
        handleY: handleHeight - height / 2,
        segments,
        contentPadding,
        wallThickness,
      })
    } else if (doorType === 'sliding') {
      addSlidingDoor(root as unknown as THREE.Mesh, {
        insideWidth,
        leafHeight: leafH,
        leafCenterY,
        leafDepth,
        frameThickness,
        frameDepth,
        slideDirection,
        leafCount,
        slidingStyle,
        doorHeight: height,
        handleHeight,
        segments,
        contentPadding,
      })
    } else if (doorType === 'double' || doorType === 'french') {
      const doubleLeafW = insideWidth / 2
      const fullLeafTopRadii = getDoorTopRadii(node, insideWidth, leafH)
      const roundedBoundary =
        openingShape === 'rounded'
          ? {
              fullLeft: -insideWidth / 2,
              fullRight: insideWidth / 2,
              radii: fullLeafTopRadii,
            }
          : undefined
      addDoorLeaf(root as unknown as THREE.Mesh, {
        leafWidth: doubleLeafW,
        leafHeight: leafH,
        leafCenterX: -insideWidth / 4,
        leafCenterY,
        leafDepth,
        frameDepth,
        hingeX: -insideWidth / 2,
        hingeSide: 'left',
        swingRotation: -clampedSwingAngle * swingDirectionSign,
        openRotationY: (-Math.PI / 2) * swingDirectionSign,
        segments,
        contentPadding,
        handle,
        handleStyle: doorHandleStyle(node),
        handleBothSides: doorType === 'double' || doorType === 'french',
        handleHeight,
        handleSide: 'right',
        doorCloser,
        panicBar,
        panicBarStyle,
        panicBarRods,
        panicBarHeight,
        doorHeight: height,
        openingShape,
        openingTopRadii:
          openingShape === 'rounded'
            ? { topLeft: fullLeafTopRadii.topLeft, topRight: 0 }
            : fullLeafTopRadii,
        archHeight: node.archHeight ?? 0.45,
        roundedBoundary,
        archOuterSide: openingShape === 'arch' ? 'left' : undefined,
      })
      addDoorLeaf(root as unknown as THREE.Mesh, {
        leafWidth: doubleLeafW,
        leafHeight: leafH,
        leafCenterX: insideWidth / 4,
        leafCenterY,
        leafDepth,
        frameDepth,
        hingeX: insideWidth / 2,
        hingeSide: 'right',
        swingRotation: clampedSwingAngle * swingDirectionSign,
        openRotationY: (Math.PI / 2) * swingDirectionSign,
        segments,
        contentPadding,
        handle,
        handleStyle: doorHandleStyle(node),
        handleBothSides: doorType === 'double' || doorType === 'french',
        handleHeight,
        handleSide: 'left',
        doorCloser: false,
        panicBar,
        panicBarStyle,
        panicBarRods,
        panicBarHeight,
        doorHeight: height,
        openingShape,
        openingTopRadii:
          openingShape === 'rounded'
            ? { topLeft: 0, topRight: fullLeafTopRadii.topRight }
            : fullLeafTopRadii,
        archHeight: node.archHeight ?? 0.45,
        roundedBoundary,
        archOuterSide: openingShape === 'arch' ? 'right' : undefined,
      })
    } else {
      const hingeX = hingesSide === 'right' ? insideWidth / 2 : -insideWidth / 2
      const hingeDirectionSign = hingesSide === 'right' ? 1 : -1
      addDoorLeaf(root as unknown as THREE.Mesh, {
        leafWidth: insideWidth,
        leafHeight: leafH,
        leafCenterX: 0,
        leafCenterY,
        leafDepth,
        frameDepth,
        hingeX,
        hingeSide: hingesSide,
        swingRotation: clampedSwingAngle * swingDirectionSign * hingeDirectionSign,
        openRotationY: (Math.PI / 2) * swingDirectionSign * hingeDirectionSign,
        segments,
        contentPadding,
        handle,
        handleStyle: doorHandleStyle(node),
        handleBothSides: doorType === 'hinged',
        handleHeight,
        handleSide,
        doorCloser,
        panicBar,
        panicBarStyle,
        panicBarRods,
        panicBarHeight,
        doorHeight: height,
        openingShape,
        openingTopRadii: getDoorTopRadii(node, insideWidth, leafH),
        archHeight: node.archHeight ?? 0.45,
      })
    }

    if (doorType !== 'garage-rollup') {
      poseDoorMovingParts(node, root, operationState)
    }

    addDoorFixedLights(node, root as unknown as THREE.Mesh, { segments, contentPadding })
    return root
  } finally {
    currentDoorSlot = undefined
  }
}

export function buildPlainDoorGeometry(input: PlainGeometryInput<DoorNode>): PlainGeometryResult {
  const deps = (input.deps as DoorGeometryDeps | undefined) ?? {}
  const normalized = normalizeDoorNodeForRender(input.node)
  const draft = buildDoorDraft(normalized, deps)
  // What stops the light in the daylight model stops the sun too.
  draft.traverse((part) => {
    if (part instanceof THREE.Mesh) part.castShadow = classifyDoorMesh(part)?.occluder === true
  })
  return mergePlainTree(draft, {
    builderId: 'door',
    builderVersion: 2,
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
    materialSlots: doorMaterialSlots(normalized),
    preserveGroup: isPreservedDoorGroup,
    classifyMesh: classifyDoorMesh,
  })
}
