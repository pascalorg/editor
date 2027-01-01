'use client'
import {
  type AnyNode,
  type AnyNodeId,
  ELEVATOR_CAB_SLOT_DEFAULT,
  ELEVATOR_DOORS_SLOT_DEFAULT,
  ELEVATOR_GLASS_SLOT_DEFAULT,
  ELEVATOR_SHAFT_SLOT_DEFAULT,
  type ElevatorDoorSide,
  type ElevatorNode,
  type ElevatorSlotId,
  getElevatorDoorLeafSides,
  getElevatorDoorLeafWidth,
  getElevatorDoorLeafX,
  getResolvedElevatorDoorPanelStyle as getResolvedDoorPanelStyle,
  getResolvedElevatorDoorStyle as getResolvedDoorStyle,
  getResolvedElevatorShaftStyle as getResolvedShaftStyle,
  isNativeSlab,
  isNativeWall,
  resolveElevatorDimensions,
  resolveElevatorLevels,
  useDrawnOverrides,
  useDrawnTransforms,
  useInteractive,
  useRegistry,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import {
  type ColorPreset,
  createDefaultMaterial,
  createSurfaceRoleMaterial,
  markPureRaycast,
  materialCastsShadow,
  notifyRoomMaterialsChanged,
  type RenderShading,
  resolveMaterialRef,
  resolveSlotDefaultMaterial,
  resolveTransversalPresentation,
  SCENE_LAYER,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { useFrame, useThree } from '@react-three/fiber'
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import {
  BoxGeometry,
  type BufferGeometry,
  type Color,
  CylinderGeometry,
  Group,
  type Material,
  Mesh,
  Plane,
  TorusGeometry,
  Vector3,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { ClippingGroup } from 'three/webgpu'
import { useShallow } from 'zustand/react/shallow'
import { PartOverlay } from '../shared/part-inspection'
import { useElevatorCutaway } from './inspection'
import { createPrivacyUpdater, withElevatorGlassTransparency } from './privacy-glass'

const SHAFT_WALL_COLOR = '#dad6ce'
const SHAFT_SIDE_COLOR = '#d6d1c8'
const SHAFT_TRIM_COLOR = '#c9c2b4'
const CAB_COLOR = '#d6d1c8'
const GLASS_COLOR = '#b0c5c3'
const PANEL_COLOR = '#1f2937'

type Vector3Tuple = [number, number, number]

const UNIT_BOX_GEOMETRY = new BoxGeometry(1, 1, 1)
const BUTTON_FACE_GEOMETRY = new CylinderGeometry(1, 0.92, 1, 12)
const BUTTON_GLOW_GEOMETRY = new CylinderGeometry(1.42, 1.42, 1, 12)
const BUTTON_RING_GEOMETRY = new TorusGeometry(1.12, 0.12, 6, 12)
const TRANSVERSAL_CLIP_OPEN = 1e6
const SHAFT_TOP_FRAME_CLEARANCE = 0.006

type ElevatorMaterial = Material & {
  color?: Color
  depthWrite?: boolean
  emissive?: { set: (color: string) => void }
  emissiveIntensity?: number
  metalness?: number
  opacity?: number
  roughness?: number
  transparent?: boolean
}

type ElevatorMaterialParams = {
  color: string
  depthWrite?: boolean
  emissive?: string
  emissiveIntensity?: number
  metalness?: number
  opacity?: number
  roughness?: number
  transparent?: boolean
}

function createElevatorMaterial(params: ElevatorMaterialParams, shading: RenderShading): Material {
  const material = createDefaultMaterial(
    params.color,
    params.roughness ?? 0.5,
    shading,
  ) as ElevatorMaterial

  if ('metalness' in material) material.metalness = params.metalness ?? 0
  if ('roughness' in material && params.roughness !== undefined) {
    material.roughness = params.roughness
  }
  if (params.depthWrite !== undefined) material.depthWrite = params.depthWrite
  if (params.opacity !== undefined) material.opacity = params.opacity
  if (params.transparent !== undefined) material.transparent = params.transparent
  if (params.emissive && material.emissive) material.emissive.set(params.emissive)
  if ('emissiveIntensity' in material && params.emissiveIntensity !== undefined) {
    material.emissiveIntensity = params.emissiveIntensity
  }
  material.needsUpdate = true
  return material
}

function createElevatorMaterials(
  shading: RenderShading,
  textures = true,
  colorPreset: ColorPreset = 'clay',
) {
  if (!textures) {
    const material = createSurfaceRoleMaterial('joinery', colorPreset)
    return {
      SHAFT_WALL_MATERIAL: material,
      SHAFT_SIDE_MATERIAL: material,
      SHAFT_TRIM_MATERIAL: material,
      CAB_MATERIAL: material,
      CAB_SOFFIT_MATERIAL: material,
      DOOR_MATERIAL: material,
      GLASS_MATERIAL: material,
      PANEL_MATERIAL: material,
      LANDING_PANEL_MATERIAL: material,
      INDICATOR_SCREEN_MATERIALS: {
        active: material,
        idle: material,
      },
      INDICATOR_GLYPH_MATERIALS: {
        active: material,
        idle: material,
      },
      BUTTON_FACE_MATERIALS: {
        active: material,
        queued: material,
        idle: material,
        disabled: material,
      },
      BUTTON_RING_MATERIALS: {
        active: material,
        queued: material,
        idle: material,
        disabled: material,
      },
      BUTTON_GLOW_MATERIALS: {
        active: material,
        queued: material,
      },
      BUTTON_LABEL_MATERIALS: {
        lit: material,
        idle: material,
        disabled: material,
      },
      QUEUE_STRIP_MATERIALS: {
        queued: material,
        idle: material,
      },
    }
  }

  const trim = createElevatorMaterial(
    { color: SHAFT_TRIM_COLOR, metalness: 0.35, roughness: 0.38 },
    shading,
  )
  return {
    SHAFT_WALL_MATERIAL: createElevatorMaterial(
      { color: SHAFT_WALL_COLOR, metalness: 0, roughness: 0.56 },
      shading,
    ),
    SHAFT_SIDE_MATERIAL: createElevatorMaterial(
      { color: SHAFT_SIDE_COLOR, metalness: 0, roughness: 0.58 },
      shading,
    ),
    SHAFT_TRIM_MATERIAL: trim,
    CAB_MATERIAL: createElevatorMaterial({ color: CAB_COLOR, roughness: 0.48 }, shading),
    CAB_SOFFIT_MATERIAL: createElevatorMaterial(
      { color: '#b8a58d', emissive: '#ffd79e', emissiveIntensity: 0.6, roughness: 0.42 },
      shading,
    ),
    DOOR_MATERIAL: trim,
    GLASS_MATERIAL: createElevatorMaterial(
      {
        color: GLASS_COLOR,
        depthWrite: false,
        metalness: 0,
        opacity: 0.2,
        roughness: 0.08,
        transparent: true,
      },
      shading,
    ),
    PANEL_MATERIAL: createElevatorMaterial(
      { color: PANEL_COLOR, metalness: 0.32, roughness: 0.36 },
      shading,
    ),
    LANDING_PANEL_MATERIAL: createElevatorMaterial(
      { color: PANEL_COLOR, metalness: 0.25, roughness: 0.4 },
      shading,
    ),
    INDICATOR_SCREEN_MATERIALS: {
      active: createElevatorMaterial(
        {
          color: '#041f2f',
          emissive: '#0ea5e9',
          emissiveIntensity: 0.16,
          metalness: 0.12,
          roughness: 0.38,
        },
        shading,
      ),
      idle: createElevatorMaterial({ color: '#111827', metalness: 0.12, roughness: 0.38 }, shading),
    },
    INDICATOR_GLYPH_MATERIALS: {
      active: createElevatorMaterial(
        {
          color: '#38bdf8',
          emissive: '#38bdf8',
          emissiveIntensity: 0.36,
          metalness: 0.08,
          roughness: 0.32,
        },
        shading,
      ),
      idle: createElevatorMaterial(
        {
          color: '#94a3b8',
          emissive: '#94a3b8',
          emissiveIntensity: 0.18,
          metalness: 0.08,
          roughness: 0.32,
        },
        shading,
      ),
    },
    BUTTON_FACE_MATERIALS: {
      active: createElevatorMaterial(
        {
          color: '#38bdf8',
          emissive: '#38bdf8',
          emissiveIntensity: 0.28,
          metalness: 0.22,
          roughness: 0.3,
        },
        shading,
      ),
      queued: createElevatorMaterial(
        {
          color: '#fbbf24',
          emissive: '#fbbf24',
          emissiveIntensity: 0.18,
          metalness: 0.22,
          roughness: 0.3,
        },
        shading,
      ),
      idle: createElevatorMaterial({ color: '#d6dde7', metalness: 0.22, roughness: 0.3 }, shading),
      disabled: createElevatorMaterial(
        { color: '#475569', metalness: 0.12, roughness: 0.52 },
        shading,
      ),
    },
    BUTTON_RING_MATERIALS: {
      active: createElevatorMaterial(
        {
          color: '#0ea5e9',
          emissive: '#0ea5e9',
          emissiveIntensity: 0.16,
          metalness: 0.48,
          roughness: 0.28,
        },
        shading,
      ),
      queued: createElevatorMaterial(
        {
          color: '#f59e0b',
          emissive: '#f59e0b',
          emissiveIntensity: 0.1,
          metalness: 0.48,
          roughness: 0.28,
        },
        shading,
      ),
      idle: createElevatorMaterial({ color: '#64748b', metalness: 0.48, roughness: 0.28 }, shading),
      disabled: createElevatorMaterial(
        { color: '#334155', metalness: 0.28, roughness: 0.5 },
        shading,
      ),
    },
    BUTTON_GLOW_MATERIALS: {
      active: createElevatorMaterial(
        {
          color: '#38bdf8',
          depthWrite: false,
          emissive: '#38bdf8',
          emissiveIntensity: 0.28,
          opacity: 0.58,
          transparent: true,
        },
        shading,
      ),
      queued: createElevatorMaterial(
        {
          color: '#fbbf24',
          depthWrite: false,
          emissive: '#fbbf24',
          emissiveIntensity: 0.18,
          opacity: 0.58,
          transparent: true,
        },
        shading,
      ),
    },
    BUTTON_LABEL_MATERIALS: {
      lit: createElevatorMaterial({ color: '#111827', metalness: 0.12, roughness: 0.34 }, shading),
      idle: createElevatorMaterial({ color: '#334155', metalness: 0.12, roughness: 0.34 }, shading),
      disabled: createElevatorMaterial(
        { color: '#94a3b8', metalness: 0.08, roughness: 0.5 },
        shading,
      ),
    },
    QUEUE_STRIP_MATERIALS: {
      queued: createElevatorMaterial(
        {
          color: '#fbbf24',
          emissive: '#fbbf24',
          emissiveIntensity: 0.16,
          metalness: 0.18,
          roughness: 0.42,
        },
        shading,
      ),
      idle: createElevatorMaterial({ color: '#64748b', metalness: 0.18, roughness: 0.42 }, shading),
    },
  }
}

type ElevatorMaterialSet = ReturnType<typeof createElevatorMaterials>

const elevatorMaterialsCache = new Map<string, ElevatorMaterialSet>()

function getElevatorMaterials(
  shading: RenderShading,
  textures = true,
  colorPreset: ColorPreset = 'clay',
): ElevatorMaterialSet {
  const cacheKey = `${shading}-${textures}-${colorPreset}`
  const cached = elevatorMaterialsCache.get(cacheKey)
  if (cached) return cached

  const materials = createElevatorMaterials(shading, textures, colorPreset)
  elevatorMaterialsCache.set(cacheKey, materials)
  return materials
}

type ElevatorSceneMaterials = ReturnType<typeof useScene.getState>['materials']

function getResolvedElevatorMaterials(
  slots: ElevatorNode['slots'],
  doorPanelStyle: ElevatorNode['doorPanelStyle'],
  shading: RenderShading,
  textures: boolean,
  colorPreset: ColorPreset,
  sceneMaterials: ElevatorSceneMaterials,
): ElevatorMaterialSet {
  const materials = getElevatorMaterials(shading, textures, colorPreset)
  if (!textures)
    return {
      ...materials,
      GLASS_MATERIAL: withElevatorGlassTransparency(materials.GLASS_MATERIAL, true),
    }

  function finish(slot: ElevatorSlotId, slotDefault: string, roughness: number) {
    const painted = resolveMaterialRef(slots?.[slot], sceneMaterials, shading)
    if (painted) return painted
    const fallback = resolveSlotDefaultMaterial(slotDefault, shading, roughness)
    if (slot === 'doors' && getResolvedDoorPanelStyle(doorPanelStyle) !== 'glass-frame')
      return fallback
    // Both resolvers share the preset cache. Only replace the stock preset, never
    // an authored ref or a slot default substituted by the capture renderer.
    return fallback === resolveMaterialRef(slotDefault, sceneMaterials, shading) ? null : fallback
  }

  const cab = finish('cab', ELEVATOR_CAB_SLOT_DEFAULT, 0.48)
  const shaft = finish('shaft', ELEVATOR_SHAFT_SLOT_DEFAULT, 0.56)
  const glass = finish('glass', ELEVATOR_GLASS_SLOT_DEFAULT, 0.08)
  const doors = finish('doors', ELEVATOR_DOORS_SLOT_DEFAULT, 0.34)

  return {
    ...materials,
    SHAFT_WALL_MATERIAL: shaft ?? materials.SHAFT_WALL_MATERIAL,
    SHAFT_SIDE_MATERIAL: shaft ?? materials.SHAFT_SIDE_MATERIAL,
    SHAFT_TRIM_MATERIAL: shaft ?? materials.SHAFT_TRIM_MATERIAL,
    CAB_MATERIAL: cab ?? materials.CAB_MATERIAL,
    DOOR_MATERIAL: doors ?? materials.DOOR_MATERIAL,
    GLASS_MATERIAL: withElevatorGlassTransparency(
      glass ?? materials.GLASS_MATERIAL,
      !glass || slots?.glass === ELEVATOR_GLASS_SLOT_DEFAULT,
    ),
  }
}

const DEFAULT_ELEVATOR_MATERIALS = getElevatorMaterials('rendered')
const ElevatorMaterialsContext = createContext<ElevatorMaterialSet>(DEFAULT_ELEVATOR_MATERIALS)

function useElevatorMaterialSet(): ElevatorMaterialSet {
  return useContext(ElevatorMaterialsContext)
}

const ELEVATOR_SLOT_USER_DATA: Record<ElevatorSlotId, { slotId: ElevatorSlotId }> = {
  cab: { slotId: 'cab' },
  doors: { slotId: 'doors' },
  shaft: { slotId: 'shaft' },
  glass: { slotId: 'glass' },
}

type SegmentName =
  | 'bottom'
  | 'lowerLeft'
  | 'lowerRight'
  | 'middle'
  | 'top'
  | 'upperLeft'
  | 'upperRight'

const DIGIT_SEGMENTS: Record<string, readonly SegmentName[]> = {
  '0': ['top', 'upperLeft', 'upperRight', 'lowerLeft', 'lowerRight', 'bottom'],
  '1': ['upperRight', 'lowerRight'],
  '2': ['top', 'upperRight', 'middle', 'lowerLeft', 'bottom'],
  '3': ['top', 'upperRight', 'middle', 'lowerRight', 'bottom'],
  '4': ['upperLeft', 'upperRight', 'middle', 'lowerRight'],
  '5': ['top', 'upperLeft', 'middle', 'lowerRight', 'bottom'],
  '6': ['top', 'upperLeft', 'middle', 'lowerLeft', 'lowerRight', 'bottom'],
  '7': ['top', 'upperRight', 'lowerRight'],
  '8': ['top', 'upperLeft', 'upperRight', 'middle', 'lowerLeft', 'lowerRight', 'bottom'],
  '9': ['top', 'upperLeft', 'upperRight', 'middle', 'lowerRight', 'bottom'],
  '-': ['middle'],
}

const SEGMENT_PROPS: Record<
  SegmentName,
  { position: [number, number, number]; size: [number, number, number] }
> = {
  bottom: { position: [0, -0.44, 0], size: [0.56, 0.11, 0.018] },
  lowerLeft: { position: [-0.32, -0.22, 0], size: [0.11, 0.42, 0.018] },
  lowerRight: { position: [0.32, -0.22, 0], size: [0.11, 0.42, 0.018] },
  middle: { position: [0, 0, 0], size: [0.52, 0.1, 0.018] },
  top: { position: [0, 0.44, 0], size: [0.56, 0.11, 0.018] },
  upperLeft: { position: [-0.32, 0.22, 0], size: [0.11, 0.42, 0.018] },
  upperRight: { position: [0.32, 0.22, 0], size: [0.11, 0.42, 0.018] },
}

function createElevatorBox(width: number, height: number, depth: number) {
  const box = new BoxGeometry(width, height, depth)
  const uv = box.getAttribute('uv')
  const faceSpans = [
    [depth, height],
    [depth, height],
    [width, depth],
    [width, depth],
    [width, height],
    [width, height],
  ]
  for (let face = 0; face < 6; face++) {
    const [u, v] = faceSpans[face]!
    for (let vertex = face * 4; vertex < face * 4 + 4; vertex++) {
      uv.setXY(vertex, uv.getX(vertex) * u!, uv.getY(vertex) * v!)
    }
  }
  return box
}

type Part = {
  material: Material
  position: Vector3Tuple
  size: Vector3Tuple
  rotation?: Vector3Tuple
  shape?: BufferGeometry
  button?: Group
}

// Keep one indexed draw per finish, including on the multi-material control panels.
// Three reports faceIndex in the merged index buffer even for material groups.
function mergeParts(parts: Part[], metreUVs: boolean) {
  const finishes = new Map<Material, Part[]>()
  for (const part of parts) {
    let list = finishes.get(part.material)
    if (!list) {
      list = []
      finishes.set(part.material, list)
    }
    list.push(part)
  }
  const pieces: BufferGeometry[] = []
  const groups: { start: number; count: number }[] = []
  const targets: { end: number; button: Group }[] = []
  let offset = 0
  for (const list of finishes.values()) {
    const start = offset
    for (const { position, size, rotation, shape, button } of list) {
      const piece = metreUVs
        ? createElevatorBox(...size)
        : (shape ?? UNIT_BOX_GEOMETRY).clone().scale(...size)
      if (rotation) piece.rotateX(rotation[0]).rotateY(rotation[1]).rotateZ(rotation[2])
      pieces.push(piece.translate(...position))
      offset += piece.index!.count
      if (button) targets.push({ end: offset / 3, button })
    }
    groups.push({ start, count: offset - start })
  }
  const geometry = mergeGeometries(pieces)!
  geometry.computeBoundingBox()
  for (const piece of pieces) piece.dispose()
  const palette = [...finishes.keys()]
  if (palette.length > 1)
    for (const [index, { start, count }] of groups.entries()) geometry.addGroup(start, count, index)
  return { geometry, material: palette.length === 1 ? palette[0]! : palette, targets }
}

const ClipContext = createContext<ClippingGroup | null>(null)

function Batch({
  parts,
  slotId,
  castShadow = false,
  receiveShadow = false,
  visible = true,
}: {
  parts: Part[]
  slotId?: ElevatorSlotId
  castShadow?: boolean
  receiveShadow?: boolean
  visible?: boolean
}) {
  const clip = useContext(ClipContext)
  const { geometry, material, targets } = useMemo(
    () => mergeParts(parts, !!slotId),
    [parts, slotId],
  )
  useEffect(() => () => geometry.dispose(), [geometry])
  // GPU clipping doesn't affect Three raycasts. Return the original logical button
  // as the target so pointer and Walkthrough resolve exactly the same landing.
  const raycast = useMemo(
    () =>
      markPureRaycast(function raycast(this: Mesh, ray, hits) {
        if (!this.visible || !this.parent?.visible || !clip?.parent?.visible) return
        const start = hits.length
        Mesh.prototype.raycast.call(this, ray, hits)
        for (let i = hits.length - 1; i >= start; i--) {
          const hit = hits[i]!
          if (
            clip.enabled &&
            clip.clippingPlanes.some((plane) => plane.distanceToPoint(hit.point) < 0)
          ) {
            hits.splice(i, 1)
          } else if (targets.length && hit.faceIndex != null) {
            // The storey display reuses this raycast on compacted triangle buffers.
            // Button ranges refer to the original batch, including for faces split by a cut.
            const face = this.geometry.userData.storeySourceFaces?.[hit.faceIndex] ?? hit.faceIndex
            hit.object = targets.find((target) => face < target.end)!.button
          }
        }
      }),
    [clip, targets],
  )
  return (
    <mesh
      castShadow={castShadow && (Array.isArray(material) || materialCastsShadow(material))}
      receiveShadow={receiveShadow}
      geometry={geometry}
      material={material}
      dispose={null}
      raycast={raycast}
      visible={visible}
      userData={
        slotId ? ELEVATOR_SLOT_USER_DATA[slotId] : { elevatorButtonBatch: targets.length > 0 }
      }
    />
  )
}

type ShaftProps = {
  entries: readonly { baseY: number }[]
  dimensions: ReturnType<typeof resolveElevatorDimensions>
  baseY: number
  height: number
  glass: boolean
  cutaway: boolean
  frontZ: number
  wallDepth: number
}

function Shaft({
  entries,
  dimensions,
  baseY,
  height,
  glass,
  cutaway,
  frontZ,
  wallDepth,
}: ShaftProps) {
  const {
    SHAFT_WALL_MATERIAL: shaft,
    SHAFT_SIDE_MATERIAL: sideWall,
    SHAFT_TRIM_MATERIAL: trimFinish,
    GLASS_MATERIAL,
  } = useElevatorMaterialSet()
  const {
    shaftWidth: width,
    shaftDepth: depth,
    shaftWallThickness: thickness,
    doorWidth,
    doorHeight,
  } = dimensions
  const { shell, frame } = useMemo(() => {
    const bodyHeight = Math.max(height - thickness, 0.01)
    const centerY = baseY + bodyHeight / 2
    const top = baseY + height - thickness
    const shell: Part[] = []
    const frame: Part[] = []
    shell.push({
      material: glass ? GLASS_MATERIAL : shaft,
      position: [0, centerY, depth / 2 + thickness / 2],
      size: [width + thickness * 2, bodyHeight, thickness],
    })
    for (const side of [-1, 1]) {
      shell.push({
        material: glass ? GLASS_MATERIAL : sideWall,
        position: [(side * (width + thickness)) / 2, centerY, 0],
        size: [thickness, bodyHeight, depth + thickness * 2],
      })
    }
    const box = (position: Vector3Tuple, size: Vector3Tuple, material = shaft) =>
      frame.push({ material, position, size })
    box([0, top + thickness / 2, 0], [width + thickness * 2, thickness, depth + thickness * 2])
    const jambWidth = Math.max((width - doorWidth) / 2, 0.08)
    const trim = 0.055
    const pocket = 0.07
    const faceDepth = (wallDepth - pocket) / 2
    const frameTop = Math.max(baseY, top - SHAFT_TOP_FRAME_CLEARANCE)
    for (const [index, entry] of entries.entries()) {
      const y = entry.baseY
      const next = entries[index + 1]
      const levelTop = next ? Math.max(next.baseY, y + doorHeight + 0.12) : frameTop
      const span = Math.max(levelTop - y, 0.01)
      const header = levelTop - y - doorHeight
      for (const side of [-1, 1]) {
        for (const face of [-1, 1]) {
          box(
            [
              (side * (doorWidth + jambWidth)) / 2,
              y + span / 2,
              frontZ + (face * (pocket + faceDepth)) / 2,
            ],
            [jambWidth, span, faceDepth],
          )
        }
        box(
          [(side * (doorWidth + trim)) / 2, y + doorHeight / 2, frontZ - 0.006],
          [trim, doorHeight, wallDepth * 1.12],
          trimFinish,
        )
      }
      if (header > 0.01) box([0, y + doorHeight + header / 2, frontZ], [width, header, wallDepth])
      for (const dy of [0, doorHeight])
        box(
          [0, y + dy + trim / 2, frontZ - 0.006],
          [doorWidth + trim * 2, trim, wallDepth * 1.12],
          trimFinish,
        )
    }
    if (!glass) frame.push(...shell)
    return { shell, frame }
  }, [
    GLASS_MATERIAL,
    shaft,
    sideWall,
    trimFinish,
    baseY,
    height,
    width,
    depth,
    thickness,
    doorWidth,
    doorHeight,
    entries,
    frontZ,
    wallDepth,
    glass,
  ])
  return (
    <>
      {glass && <Batch parts={shell} slotId="glass" visible={!cutaway} receiveShadow />}
      <Batch parts={frame} slotId="shaft" visible={!cutaway} castShadow receiveShadow />
    </>
  )
}

function Cab({ dimensions, z }: { dimensions: ShaftProps['dimensions']; z: number }) {
  const { CAB_MATERIAL: material } = useElevatorMaterialSet()
  const { width, depth, cabHeight: height, shaftDepth, doorWidth, doorHeight } = dimensions
  const parts = useMemo(() => {
    const centerZ = (depth - shaftDepth) / 2
    const returns = (width - doorWidth) / 2
    const boxes: Part[] = []
    const box = (position: Vector3Tuple, size: Vector3Tuple) =>
      boxes.push({ material, position, size })
    for (const y of [0.04, height - 0.04]) box([0, y, centerZ], [width, 0.08, depth])
    box([0, height / 2, centerZ + depth / 2 - 0.04], [width, height, 0.08])
    for (const side of [-1, 1]) {
      box([side * (width / 2 - 0.04), height / 2, centerZ], [0.08, height, depth])
      box([(side * (doorWidth + returns)) / 2, height / 2, z + 0.065], [returns, height, 0.025])
    }
    box([0, (doorHeight + height) / 2, z + 0.065], [doorWidth, height - doorHeight, 0.025])
    return boxes
  }, [material, width, depth, height, shaftDepth, doorWidth, doorHeight, z])
  return <Batch parts={parts} slotId="cab" castShadow receiveShadow />
}

type DoorProps = {
  node: ElevatorNode
  width: number
  height: number
}

function DoorPanels({
  node,
  width,
  height,
  landings,
}: DoorProps & { landings?: readonly { baseY: number }[] }) {
  const { DOOR_MATERIAL, GLASS_MATERIAL } = useElevatorMaterialSet()
  const style = getResolvedDoorStyle(node.doorStyle)
  const panel = getResolvedDoorPanelStyle(node.doorPanelStyle)
  const { frames, inserts } = useMemo(() => {
    const frames: Part[] = []
    const inserts: Part[] = []
    const leaf = getElevatorDoorLeafWidth(width, style)
    const rail = Math.min(0.09, Math.max(0.055, height * 0.04))
    const stile = Math.min(0.07, Math.max(0.04, leaf * 0.18))
    const insetWidth = Math.max(leaf - 0.12, 0.05)
    const insetHeight = Math.max(height - 0.26, 0.2)
    function addLeaf(x: number, y: number) {
      const frame = (dx: number, dy: number, w: number, h: number) =>
        frames.push({ material: DOOR_MATERIAL, position: [x + dx, y + dy, 0], size: [w, h, 0.05] })
      if (panel === 'glass-frame') {
        for (const side of [-1, 1]) {
          frame(0, (side * (height - rail)) / 2, leaf, rail)
          frame((side * (leaf - stile)) / 2, 0, stile, height)
        }
        inserts.push({
          material: GLASS_MATERIAL,
          position: [x, y, -0.004],
          size: [Math.max(leaf - stile * 2, 0.03), Math.max(height - rail * 2, 0.2), 0.012],
        })
      } else {
        frame(0, 0, leaf, height)
        const groove = (dy: number, z: number, size: Vector3Tuple) =>
          inserts.push({ material: DOOR_MATERIAL, position: [x, y + dy, z], size })
        groove(0, -0.028, [0.018, insetHeight, 0.01])
        if (panel === 'segmented-panel') {
          for (const i of [-1, 0, 1])
            groove((i * insetHeight) / 4, -0.03, [insetWidth, 0.018, 0.012])
        }
        for (const side of [-1, 1])
          groove((side * insetHeight) / 2, -0.029, [insetWidth, 0.012, 0.01])
      }
    }
    if (!landings) addLeaf(0, 0)
    else
      for (const { baseY } of landings) {
        for (const side of getElevatorDoorLeafSides(style))
          addLeaf(getElevatorDoorLeafX(side, width, 0, style), baseY + height / 2)
      }
    return { frames, inserts }
  }, [DOOR_MATERIAL, GLASS_MATERIAL, height, width, style, panel, landings])
  if (!frames.length) return null
  return (
    <>
      <Batch parts={frames} slotId="doors" castShadow receiveShadow />
      <Batch parts={inserts} slotId={panel === 'glass-frame' ? 'glass' : 'doors'} />
    </>
  )
}

function MovingLeaf({
  node,
  width,
  height,
  side,
  landing,
  z,
}: DoorProps & {
  side: ElevatorDoorSide
  landing?: { id: string; baseY: number }
  z: number
}) {
  const ref = useRef<Group>(null)
  const leafX = () => {
    const runtime = useInteractive.getState().elevators[node.id]
    const open = !landing || runtime?.currentLevelId === landing.id ? (runtime?.doorOpen ?? 0) : 0
    const x = getElevatorDoorLeafX(side, width, open, node.doorStyle)
    if (
      landing ||
      !runtime?.transitPrivacy ||
      getResolvedDoorStyle(node.doorStyle) !== 'center-opening'
    )
      return x
    // Close the cab's meeting gap too, or the floor swap flashes through the seam.
    const inset = width / 4 - getElevatorDoorLeafWidth(width, node.doorStyle) / 2
    return x - Math.sign(x) * inset * runtime.transitPrivacy
  }
  useFrame(() => {
    if (ref.current) ref.current.position.x = leafX()
  }, 2.6)
  return (
    <group
      name={`${landing ? 'landing' : 'cab'}-door-${side}`}
      ref={ref}
      position={[leafX(), (landing?.baseY ?? 0) + height / 2, z]}
    >
      <DoorPanels node={node} width={width} height={height} />
    </group>
  )
}

type Direction = 'up' | 'down' | null

function addLabel(
  parts: Part[],
  material: Material,
  label: string,
  [x, y, z]: Vector3Tuple,
  scale: number,
  sign: number,
  button?: Group,
) {
  const characters = label.split('').filter((character) => DIGIT_SEGMENTS[character])
  for (const [index, character] of characters.entries()) {
    const center = (index - (characters.length - 1) / 2) * 0.72
    for (const segment of DIGIT_SEGMENTS[character]!) {
      const { position, size } = SEGMENT_PROPS[segment]
      parts.push({
        material,
        position: [x + sign * (center + position[0]) * scale, y + position[1] * scale, z],
        size: [size[0] * scale, size[1] * scale, size[2]],
        button,
      })
    }
  }
}

function addIndicator(
  plates: Part[],
  display: Part[],
  materials: ElevatorMaterialSet,
  y: number,
  z: number,
  sign: number,
  active: boolean,
  direction: Direction,
  label?: string,
) {
  const state = active ? 'active' : 'idle'
  const material = materials.INDICATOR_GLYPH_MATERIALS[state]
  const scale = sign === 1 ? 0.78 : 0.62
  const glyphZ = z + sign * 0.041 * scale
  plates.push({
    material: materials.PANEL_MATERIAL,
    position: [0, y, z],
    size: [0.42 * scale, 0.16 * scale, 0.045 * scale],
  })
  display.push({
    material: materials.INDICATOR_SCREEN_MATERIALS[state],
    position: [0, y, z + sign * 0.026 * scale],
    size: [0.34 * scale, 0.095 * scale, 0.012 * scale],
  })
  const x = -0.115 * sign * scale
  if (label === undefined) {
    display.push({ material, position: [0, y, glyphZ], size: [0.13 * scale, 0.018 * scale, 0.018] })
    return
  }
  if (direction) {
    const dy = direction === 'up' ? -1 : 1
    for (const side of [-1, 1]) {
      display.push({
        material,
        position: [x + side * 0.04 * scale, y - 0.02 * dy * scale, glyphZ],
        rotation: [0, 0, (side * dy * Math.PI) / 4],
        size: [0.16 * scale, 0.035 * scale, 0.018],
      })
    }
  } else {
    display.push({ material, position: [x, y, glyphZ], size: [0.08 * scale, 0.08 * scale, 0.018] })
  }
  addLabel(display, material, label || '-', [0.075 * sign * scale, y, glyphZ], 0.055 * scale, sign)
}

type Button = {
  position: Vector3Tuple
  radius: number
  active: boolean
  disabled?: boolean
  queued?: boolean
  levelId?: AnyNodeId
  label?: string
}

function Buttons({
  kind,
  buttons,
  elevatorId,
  enabled,
}: {
  kind: 'cab' | 'landing'
  buttons: Button[]
  elevatorId: AnyNodeId
  enabled: boolean
}) {
  const materials = useElevatorMaterialSet()
  const details = useRef<Group>(null)
  const { faces, rings, labels, glows, anchors } = useMemo(() => {
    const faces: Part[] = [],
      rings: Part[] = [],
      labels: Part[] = [],
      glows: Part[] = []
    const sign = kind === 'cab' ? 1 : -1
    const anchors = buttons.map(
      ({ position, radius: r, active, disabled, queued, levelId, label }) => {
        const button = new Group()
        button.position.set(...position)
        button.userData.elevatorButton = {
          action: levelId ? 'request-level' : 'open-door',
          disabled: !!disabled || !enabled,
          elevatorId,
          kind,
          levelId,
        }
        const state = disabled ? 'disabled' : active ? 'active' : queued ? 'queued' : 'idle'
        const depth = active ? 0.028 : 0.04
        const [x, y, z] = position
        faces.push({
          button,
          material: materials.BUTTON_FACE_MATERIALS[state],
          shape: BUTTON_FACE_GEOMETRY,
          rotation: [Math.PI / 2, 0, 0],
          position,
          size: [r, depth, r],
        })
        rings.push({
          button,
          material: materials.BUTTON_RING_MATERIALS[state],
          shape: BUTTON_RING_GEOMETRY,
          position: [x, y, z + sign * (depth / 2 + 0.003)],
          size: [r, r, r],
        })
        if (state === 'active' || state === 'queued') {
          glows.push({
            button,
            material: materials.BUTTON_GLOW_MATERIALS[state],
            shape: BUTTON_GLOW_GEOMETRY,
            rotation: [Math.PI / 2, 0, 0],
            position: [x, y, z + sign * (depth + 0.004)],
            size: [r, 0.012, r],
          })
        }
        const material =
          materials.BUTTON_LABEL_MATERIALS[
            disabled ? 'disabled' : active || queued ? 'lit' : 'idle'
          ]
        const faceZ = z + sign * (depth / 2 + 0.004)
        if (label) addLabel(labels, material, label, [x, y, faceZ], r * 0.72, sign, button)
        else if (!levelId) {
          const s = r / 0.055
          for (const side of [-1, 1]) {
            labels.push({
              button,
              material,
              position: [x + side * 0.014 * s, y, faceZ],
              size: [0.006 * s, 0.052 * s, 0.012],
            })
            for (const angle of [-Math.PI / 4, Math.PI / 4]) {
              labels.push({
                button,
                material,
                position: [x + side * 0.033 * s, y, faceZ],
                rotation: [0, 0, angle],
                size: [0.026 * s, 0.005 * s, 0.012],
              })
            }
          }
        }
        return button
      },
    )
    return { faces, rings, labels, glows, anchors }
  }, [buttons, elevatorId, enabled, kind, materials])
  const eye = useMemo(() => new Vector3(), [])
  useFrame(({ camera }) => {
    const group = details.current
    if (!group) return
    group.worldToLocal(camera.getWorldPosition(eye))
    const ortho = 'isOrthographicCamera' in camera && camera.isOrthographicCamera
    group.visible = anchors.some((anchor, index) =>
      ortho
        ? camera.zoom * buttons[index]!.radius >= 0.5
        : eye.distanceToSquared(anchor.position) < 18 * 18,
    )
  })
  if (!faces.length) return null
  return (
    <>
      {anchors.map((button) => (
        <primitive object={button} key={button.uuid} />
      ))}
      <Batch parts={faces} castShadow receiveShadow />
      <group ref={details}>
        <Batch parts={rings} castShadow receiveShadow />
        {labels.length > 0 && <Batch parts={labels} />}
        {glows.length > 0 && <Batch parts={glows} receiveShadow />}
      </group>
    </>
  )
}

function getElevatorLevelContextNodes(
  elevator: ElevatorNode,
  nodes: ReturnType<typeof useScene.getState>['nodes'],
): Record<AnyNodeId, AnyNode> {
  const result: Record<string, AnyNode> = {}
  const building = elevator.parentId ? nodes[elevator.parentId as AnyNodeId] : null
  if (building?.type !== 'building') return result as Record<AnyNodeId, AnyNode>

  result[building.id] = building

  for (const childId of building.children) {
    const level = nodes[childId as AnyNodeId]
    if (level?.type !== 'level') continue

    result[level.id] = level
    for (const levelChildId of level.children) {
      const child = nodes[levelChildId as AnyNodeId]
      if (child?.type === 'ceiling' || isNativeWall(child) || isNativeSlab(child)) {
        result[child.id] = child
      }
    }
  }

  return result as Record<AnyNodeId, AnyNode>
}

export const ElevatorRenderer = ({
  node,
  interactionEnabled = true,
}: {
  node: ElevatorNode
  interactionEnabled?: boolean
}) => {
  const cutaway = useElevatorCutaway((state) => state.nodeId === node.id)
  const ref = useRef<Group>(null!)
  const cabRef = useRef<Group>(null)
  const handlers = useNodeEvents(node, 'elevator')
  const shading = useViewer((state) => state.shading)
  const textures = useViewer((state) => state.textures)
  const colorPreset = useViewer((state) => state.colorPreset)
  const sceneMaterials = useScene((state) => state.materials)
  const liveOverrides = useDrawnOverrides((state) => state.get(node.id))
  const liveTransform = useDrawnTransforms((state) => state.get(node.id))
  const renderNode = useMemo(
    () => (liveOverrides ? ({ ...node, ...liveOverrides } as ElevatorNode) : node),
    [liveOverrides, node],
  )
  const levelContextNodes = useSceneNodeSelector(
    useShallow((nodes) => getElevatorLevelContextNodes(renderNode, nodes)),
  )
  const materials = useMemo(
    () =>
      getResolvedElevatorMaterials(
        renderNode.slots,
        renderNode.doorPanelStyle,
        shading,
        textures,
        colorPreset,
        sceneMaterials,
      ),
    [colorPreset, renderNode.slots, renderNode.doorPanelStyle, sceneMaterials, shading, textures],
  )
  const updatePrivacy = useMemo(() => createPrivacyUpdater(materials.GLASS_MATERIAL), [materials])
  useEffect(() => () => materials.GLASS_MATERIAL.dispose(), [materials])
  // biome-ignore lint/correctness/useExhaustiveDependencies: publish after React installs the replacement materials.
  useLayoutEffect(() => {
    if (ref.current) notifyRoomMaterialsChanged(ref.current)
  }, [materials])
  useRegistry(node.id, 'elevator', ref)

  const { entries, defaultEntry, shaftBaseY, totalHeight } = useMemo(
    () => resolveElevatorLevels(renderNode, levelContextNodes),
    [renderNode, levelContextNodes],
  )
  const elevatorId = node.id as AnyNodeId
  const runtimeStatus = useInteractive(
    useShallow((state) => {
      const runtime = state.elevators[elevatorId]
      if (!runtime) return null
      return {
        currentLevelId: runtime.currentLevelId,
        phase: runtime.phase,
        landingOpen: runtime.doorOpen > 0.5,
        doorOpenActive: runtime.doorOpen > 0.12,
        queue: runtime.queue,
        targetLevelId: runtime.targetLevelId,
      }
    }),
  )

  useFrame(() => {
    const runtime = useInteractive.getState().elevators[elevatorId]
    updatePrivacy(runtime?.transitPrivacy ?? 0)
    if (cabRef.current && runtime) cabRef.current.position.y = runtime.carY
  }, 2.6)

  const dimensions = resolveElevatorDimensions(renderNode)
  const {
    width: cabWidth,
    depth: cabDepth,
    shaftWidth,
    shaftDepth,
    cabHeight,
    shaftWallThickness,
    doorWidth,
    doorHeight,
  } = dimensions
  const doorStyle = getResolvedDoorStyle(renderNode.doorStyle)
  const shaftStyle = getResolvedShaftStyle(renderNode.shaftStyle)
  const shaftHeight = Math.max(totalHeight, cabHeight + 0.3)
  const levelMode = useViewer((state) => state.levelMode)
  const hideAbove = useViewer((state) => state.hideLevelsAboveSelection)
  const selectedLevelId = useViewer((state) => state.selection.levelId)
  const walkthrough = useViewer((state) => state.walkthroughMode)
  const presentation = useMemo(
    () =>
      resolveTransversalPresentation(renderNode, levelContextNodes, {
        levelMode: walkthrough ? 'stacked' : levelMode,
        hideAbove,
        selectedLevelId: walkthrough ? null : selectedLevelId,
      }),
    [renderNode, levelContextNodes, levelMode, hideAbove, selectedLevelId, walkthrough],
  )
  const clipGroup = useMemo(() => {
    const group = new ClippingGroup()
    group.clippingPlanes = [new Plane(new Vector3(0, -1, 0)), new Plane(new Vector3(0, 1, 0))]
    group.clipShadows = false
    return group
  }, [])
  const invalidate = useThree((state) => state.invalidate)
  useLayoutEffect(() => {
    ref.current.userData.transversalClipGroup = clipGroup
    const band = presentation.clipBand
    clipGroup.enabled = band != null && (band.minY != null || band.maxY != null)
    clipGroup.clippingPlanes[0]!.constant = band?.maxY ?? TRANSVERSAL_CLIP_OPEN
    clipGroup.clippingPlanes[1]!.constant = band?.minY != null ? -band.minY : TRANSVERSAL_CLIP_OPEN
    clipGroup.layers.mask = clipGroup.enabled ? -1 : 1 << SCENE_LAYER
    invalidate()
  }, [clipGroup, presentation, invalidate])
  const runtimeSnapshot = useInteractive.getState().elevators[elevatorId]
  const cabBaseY = runtimeSnapshot?.carY ?? defaultEntry?.baseY ?? 0
  const activeLevelId =
    runtimeStatus?.currentLevelId ?? runtimeSnapshot?.currentLevelId ?? defaultEntry?.id ?? null
  const pendingLevelId =
    runtimeStatus?.targetLevelId ??
    runtimeSnapshot?.targetLevelId ??
    runtimeStatus?.queue[0] ??
    runtimeSnapshot?.queue[0] ??
    null
  const currentEntry = entries.find((entry) => entry.id === activeLevelId)
  const pendingEntry = pendingLevelId ? entries.find((entry) => entry.id === pendingLevelId) : null
  const indicatorEntry = pendingEntry ?? currentEntry
  const indicatorDirection =
    currentEntry && pendingEntry && Math.abs(pendingEntry.baseY - currentEntry.baseY) > 0.001
      ? pendingEntry.baseY > currentEntry.baseY
        ? 'up'
        : 'down'
      : null
  const indicatorActive = Boolean(
    pendingEntry ||
      runtimeStatus?.phase === 'moving' ||
      runtimeSnapshot?.phase === 'moving' ||
      runtimeStatus?.phase === 'opening' ||
      runtimeSnapshot?.phase === 'opening',
  )
  const queuedLevelIds = useMemo(() => {
    const next = new Set<string>()
    for (const levelId of runtimeStatus?.queue ?? runtimeSnapshot?.queue ?? []) next.add(levelId)
    const targetLevelId = runtimeStatus?.targetLevelId ?? runtimeSnapshot?.targetLevelId
    if (targetLevelId) next.add(targetLevelId)
    return next
  }, [
    runtimeSnapshot?.queue,
    runtimeSnapshot?.targetLevelId,
    runtimeStatus?.queue,
    runtimeStatus?.targetLevelId,
  ])
  const disabledLevelIds = useMemo(
    () => new Set(renderNode.disabledLevelIds ?? []),
    [renderNode.disabledLevelIds],
  )
  const serviceOnlyLevelIds = useMemo(
    () => new Set(renderNode.serviceOnlyLevelIds ?? []),
    [renderNode.serviceOnlyLevelIds],
  )
  const landingOpen = runtimeStatus?.landingOpen ?? false
  const doorOpenButtonActive =
    runtimeStatus?.doorOpenActive === true ||
    runtimeStatus?.phase === 'opening' ||
    runtimeSnapshot?.phase === 'opening' ||
    runtimeStatus?.phase === 'open' ||
    runtimeSnapshot?.phase === 'open'
  const frontWallDepth = Math.max(shaftWallThickness, 0.13)
  const frontWallZ = -shaftDepth / 2 - frontWallDepth / 2
  const landingDoorZ = frontWallZ
  const cabDoorZ = -shaftDepth / 2 + 0.055
  const frontZ = -shaftDepth / 2 - frontWallDepth
  const jambWidth = (shaftWidth - doorWidth) / 2
  const landingPanelWidth = Math.min(0.18, jambWidth - 0.02)
  const landingPanelX = (shaftWidth + doorWidth) / 4
  const cabCenterZ = -shaftDepth / 2 + cabDepth / 2
  const cabPanelX = cabWidth / 2 - 0.075
  const cabPanelZ = cabCenterZ - cabDepth / 2 + 0.36
  const maxButtonRows = Math.max(1, Math.floor((cabHeight - 0.65) / 0.15))
  const cabButtonColumns = Math.max(
    entries.length > 1 ? 2 : 1,
    Math.ceil(entries.length / maxButtonRows),
  )
  const cabButtonRows = Math.max(1, Math.ceil(entries.length / cabButtonColumns))
  const cabButtonSpacingX = Math.min(
    0.14,
    Math.max(0.035, (cabDepth - 0.65) / (cabButtonColumns + 1)),
  )
  const cabButtonSpacingY = Math.min(0.15, (cabHeight - 0.65) / (cabButtonRows + 1))
  const cabDoorButtonOffsetX = 0.17
  const cabFloorButtonOffsetX = entries.length > 0 ? -cabDoorButtonOffsetX / 2 : 0
  const cabDoorButtonX =
    cabFloorButtonOffsetX + ((cabButtonColumns - 1) / 2) * cabButtonSpacingX + cabDoorButtonOffsetX
  const cabDoorButtonY = -((cabButtonRows - 1) / 2) * cabButtonSpacingY
  const cabPanelWidth = cabButtonColumns * cabButtonSpacingX + 0.13 + cabDoorButtonOffsetX
  const cabPanelHeight = cabButtonRows * cabButtonSpacingY + 0.12
  const panelRelativeY = Math.min(Math.max(doorHeight * 0.6, 0.95), cabHeight - 0.35)
  const cabPanelY = panelRelativeY
  const closed = useMemo(
    () => entries.filter((entry) => entry.id !== activeLevelId),
    [entries, activeLevelId],
  )
  const controls = useMemo(() => {
    const cabPlates: Part[] = [],
      cabDisplay: Part[] = [],
      cabButtons: Button[] = []
    const landingPlates: Part[] = [],
      landingDisplay: Part[] = [],
      landingButtons: Button[] = []
    addIndicator(
      cabPlates,
      cabDisplay,
      materials,
      doorHeight + 0.13,
      cabDoorZ + 0.075,
      1,
      indicatorActive,
      indicatorDirection,
      indicatorEntry?.label ?? '-',
    )
    // The 2800 K diffuser shares the moving, non-shadowing display batch. Keep it
    // separate from the paintable cab and just below the 80 mm ceiling slab.
    const soffitY = cabHeight - 0.095
    const span = cabWidth - 0.36
    const run = cabDepth - 0.4
    const strip = 0.055
    for (const side of [-1, 1]) {
      cabDisplay.push(
        {
          material: materials.CAB_SOFFIT_MATERIAL,
          position: [0, soffitY, cabCenterZ + (side * (run - strip)) / 2],
          size: [span, 0.03, strip],
        },
        {
          material: materials.CAB_SOFFIT_MATERIAL,
          position: [(side * (span - strip)) / 2, soffitY, cabCenterZ],
          size: [strip, 0.03, run - 2 * strip],
        },
      )
    }
    // Cab panel faces -X. Its button coordinates stay panel-local.
    cabPlates.push({
      material: materials.PANEL_MATERIAL,
      position: [cabPanelX, cabPanelY, cabPanelZ],
      rotation: [0, -Math.PI / 2, 0],
      size: [cabPanelWidth, cabPanelHeight, 0.045],
    })
    for (const [index, entry] of entries.entries()) {
      const current = entry.id === activeLevelId
      const disabled = disabledLevelIds.has(entry.id)
      const queued = !disabled && queuedLevelIds.has(entry.id)
      const show = current || queued || entry.id === pendingLevelId
      const column = index % cabButtonColumns
      const row = Math.floor(index / cabButtonColumns)
      cabButtons.push({
        active: !disabled && current,
        disabled,
        queued,
        levelId: entry.id,
        label: entry.label,
        position: [
          cabFloorButtonOffsetX + (column - (cabButtonColumns - 1) / 2) * cabButtonSpacingX,
          (row - (cabButtonRows - 1) / 2) * cabButtonSpacingY,
          0.045,
        ],
        radius: Math.min(0.055, cabButtonSpacingX * 0.36, cabButtonSpacingY * 0.36),
      })
      addIndicator(
        landingPlates,
        landingDisplay,
        materials,
        entry.baseY + doorHeight + 0.16,
        frontZ - 0.055,
        -1,
        show,
        indicatorDirection,
        show ? entry.label : undefined,
      )
      const panelY = entry.baseY + panelRelativeY
      landingPlates.push({
        material: materials.LANDING_PANEL_MATERIAL,
        position: [landingPanelX, panelY, frontZ - 0.035],
        size: [landingPanelWidth, 0.42, 0.04],
      })
      const unavailable = disabled || serviceOnlyLevelIds.has(entry.id)
      landingButtons.push({
        active: !unavailable && current && landingOpen,
        disabled: unavailable,
        queued,
        levelId: entry.id,
        position: [0, entry.baseY + 0.06, -0.045],
        radius: Math.min(0.045, landingPanelWidth * 0.3),
      })
      landingDisplay.push({
        material: materials.QUEUE_STRIP_MATERIALS[queued ? 'queued' : 'idle'],
        position: [landingPanelX, panelY - 0.12, frontZ - 0.07],
        size: [Math.min(0.095, landingPanelWidth * 0.6), 0.025, 0.012],
      })
    }
    cabButtons.push({
      active: doorOpenButtonActive,
      position: [cabDoorButtonX, cabDoorButtonY, 0.045],
      radius: 0.047,
    })
    return { cabPlates, cabDisplay, cabButtons, landingPlates, landingDisplay, landingButtons }
  }, [
    entries,
    activeLevelId,
    disabledLevelIds,
    queuedLevelIds,
    serviceOnlyLevelIds,
    pendingLevelId,
    indicatorActive,
    indicatorDirection,
    indicatorEntry?.label,
    landingOpen,
    doorOpenButtonActive,
    materials,
    cabCenterZ,
    cabDepth,
    cabHeight,
    cabWidth,
    cabButtonColumns,
    cabButtonRows,
    cabButtonSpacingX,
    cabButtonSpacingY,
    cabDoorButtonX,
    cabDoorButtonY,
    cabFloorButtonOffsetX,
    cabPanelX,
    cabPanelY,
    cabPanelZ,
    cabPanelWidth,
    cabPanelHeight,
    landingPanelX,
    landingPanelWidth,
    panelRelativeY,
    frontZ,
    doorHeight,
    cabDoorZ,
  ])
  const sides = getElevatorDoorLeafSides(doorStyle)
  const doors = { node: renderNode, width: doorWidth, height: doorHeight }
  return (
    <ElevatorMaterialsContext.Provider value={materials}>
      <ClipContext.Provider value={clipGroup}>
        <group
          position={liveTransform?.position ?? renderNode.position}
          ref={ref}
          rotation-y={liveTransform?.rotation ?? renderNode.rotation}
          visible={renderNode.visible && presentation.visible}
          {...handlers}
        >
          <primitive object={clipGroup}>
            <Shaft
              entries={entries}
              dimensions={dimensions}
              baseY={shaftBaseY}
              height={shaftHeight}
              glass={shaftStyle === 'glass'}
              cutaway={cutaway}
              frontZ={frontWallZ}
              wallDepth={frontWallDepth}
            />
            <group ref={cabRef} name="elevator-cab" position={[0, cabBaseY, 0]}>
              <Cab dimensions={dimensions} z={cabDoorZ} />
              {sides.map((side) => (
                <MovingLeaf key={side} {...doors} side={side} z={cabDoorZ} />
              ))}
              <Batch parts={controls.cabPlates} castShadow receiveShadow />
              <Batch parts={controls.cabDisplay} />
              <group position={[cabPanelX, cabPanelY, cabPanelZ]} rotation-y={-Math.PI / 2}>
                <Buttons
                  kind="cab"
                  buttons={controls.cabButtons}
                  elevatorId={elevatorId}
                  enabled={interactionEnabled}
                />
              </group>
            </group>
            <group name="closed-landings" position-z={landingDoorZ}>
              <DoorPanels {...doors} landings={closed} />
            </group>
            {currentEntry &&
              sides.map((side) => (
                <MovingLeaf
                  key={side}
                  {...doors}
                  side={side}
                  landing={currentEntry}
                  z={landingDoorZ}
                />
              ))}
            {entries.length > 0 && (
              <>
                <Batch parts={controls.landingPlates} castShadow receiveShadow />
                <Batch parts={controls.landingDisplay} />
                <group
                  name="landing-call-panel"
                  position={[landingPanelX, panelRelativeY, frontZ - 0.035]}
                >
                  <Buttons
                    kind="landing"
                    buttons={controls.landingButtons}
                    elevatorId={elevatorId}
                    enabled={interactionEnabled}
                  />
                </group>
              </>
            )}
            <PartOverlay
              body={ref}
              node={renderNode}
              nodeId={node.id}
              position={[0, 0, 0]}
              rotation={0}
            />
          </primitive>
        </group>
      </ClipContext.Provider>
    </ElevatorMaterialsContext.Provider>
  )
}

export default ElevatorRenderer
