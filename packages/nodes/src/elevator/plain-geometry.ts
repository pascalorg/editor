import {
  type AnyNode,
  type AnyNodeId,
  ELEVATOR_CAB_SLOT_DEFAULT,
  ELEVATOR_DOORS_SLOT_DEFAULT,
  ELEVATOR_GLASS_SLOT_DEFAULT,
  ELEVATOR_SHAFT_SLOT_DEFAULT,
  type ElevatorNode,
  type ElevatorSlotId,
  getElevatorDoorLeafSides,
  getElevatorDoorLeafWidth,
  getElevatorDoorLeafX,
  getLevelElevations,
  getResolvedElevatorDoorPanelStyle,
  getResolvedElevatorDoorStyle,
  getResolvedElevatorShaftStyle,
  resolveElevatorDimensions,
  resolveElevatorLevels,
} from '@pascal-app/core'
import type { MaterialSlotDescriptor, PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { mergePlainTree } from '@pascal-app/viewer/geometry'
import { BoxGeometry, Group, Mesh } from 'three'

const SHAFT_TOP_FRAME_CLEARANCE = 0.006

export type ElevatorLevelEntryDep = {
  readonly id: string
  readonly label: string
  readonly baseY: number
}

export type ElevatorGeometryDeps = {
  readonly entries?: readonly ElevatorLevelEntryDep[]
  readonly defaultEntryBaseY?: number
  readonly shaftBaseY?: number
  readonly totalHeight?: number
}

type ElevatorPlainSlotId = ElevatorSlotId | 'panel'

export function resolveElevatorGeometryDependenciesForNodes(
  node: ElevatorNode,
  nodes: Readonly<Record<string, AnyNode>>,
): ElevatorGeometryDeps {
  const resolved = resolveElevatorLevels(node, nodes as Record<AnyNodeId, AnyNode>)
  const parent = node.parentId ? nodes[node.parentId] : undefined
  // Legacy level-parented elevators inherit their parent storey's baseY from the
  // hierarchy, so subtract it from building-relative elevations to avoid doubling.
  const parentBaseY =
    parent?.type === 'level' && resolved.entries.length > 0
      ? (getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(parent.id)?.baseY ?? 0)
      : 0
  return {
    entries: resolved.entries.map((entry) => ({
      id: entry.id,
      label: entry.label,
      baseY: entry.baseY - parentBaseY,
    })),
    defaultEntryBaseY:
      (resolved.defaultEntry?.baseY ?? resolved.entries[0]?.baseY ?? 0) - parentBaseY,
    shaftBaseY: resolved.shaftBaseY - parentBaseY,
    totalHeight: resolved.totalHeight,
  }
}

export function elevatorMaterialSlots(node: Pick<ElevatorNode, 'slots'>): MaterialSlotDescriptor[] {
  return [
    {
      slotId: 'shaft',
      materialRef: node.slots?.shaft,
      defaultRef: ELEVATOR_SHAFT_SLOT_DEFAULT,
      surfaceRole: 'joinery',
      shader: 'default',
      default: { color: '#f2f0ed', metalness: 0.12, roughness: 0.56 },
    },
    {
      slotId: 'cab',
      materialRef: node.slots?.cab,
      defaultRef: ELEVATOR_CAB_SLOT_DEFAULT,
      surfaceRole: 'joinery',
      shader: 'default',
      default: { color: '#f2f0ed', metalness: 0.2, roughness: 0.48 },
    },
    {
      slotId: 'doors',
      materialRef: node.slots?.doors,
      defaultRef: ELEVATOR_DOORS_SLOT_DEFAULT,
      surfaceRole: 'joinery',
      shader: 'default',
      default: { color: '#8e98a6', metalness: 0.34, roughness: 0.34 },
    },
    {
      slotId: 'glass',
      materialRef: node.slots?.glass,
      defaultRef: ELEVATOR_GLASS_SLOT_DEFAULT,
      surfaceRole: 'glazing',
      shader: 'glass',
      default: {
        color: '#f8fafc',
        metalness: 0,
        roughness: 0.08,
        opacity: 0.2,
        transparent: true,
      },
    },
    {
      slotId: 'panel',
      surfaceRole: 'joinery',
      shader: 'standard',
      default: { color: '#1f2937', metalness: 0.3, roughness: 0.38 },
    },
  ]
}

function createElevatorBox(width: number, height: number, depth: number): BoxGeometry {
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
  for (let face = 0; face < 6; face += 1) {
    const [u, v] = faceSpans[face]!
    for (let vertex = face * 4; vertex < face * 4 + 4; vertex += 1) {
      uv.setXY(vertex, uv.getX(vertex) * u!, uv.getY(vertex) * v!)
    }
  }
  return box
}

function addBox(
  parent: Group,
  slotId: ElevatorPlainSlotId,
  scale: readonly [number, number, number],
  position: readonly [number, number, number] = [0, 0, 0],
  options: { castShadow?: boolean; receiveShadow?: boolean } = {},
) {
  if (scale[0] <= 1e-6 || scale[1] <= 1e-6 || scale[2] <= 1e-6) return
  const mesh = new Mesh(createElevatorBox(scale[0], scale[1], scale[2]))
  mesh.position.set(position[0], position[1], position[2])
  mesh.userData.slotId = slotId
  mesh.castShadow = options.castShadow ?? slotId !== 'glass'
  mesh.receiveShadow = options.receiveShadow ?? true
  parent.add(mesh)
}

function addDoorLeaves(
  parent: Group,
  options: {
    doorStyle: ElevatorNode['doorStyle']
    doorPanelStyle: ElevatorNode['doorPanelStyle']
    width: number
    height: number
    y: number
    z: number
  },
) {
  const leafWidth = getElevatorDoorLeafWidth(options.width, options.doorStyle)
  const resolvedPanelStyle = getResolvedElevatorDoorPanelStyle(options.doorPanelStyle)
  const railHeight = Math.min(0.09, Math.max(0.055, options.height * 0.04))
  const stileWidth = Math.min(0.07, Math.max(0.04, leafWidth * 0.18))
  const glassWidth = Math.max(leafWidth - stileWidth * 2.2, 0.03)
  const glassHeight = Math.max(options.height - railHeight * 3, 0.2)
  const panelInsetWidth = Math.max(leafWidth - 0.12, 0.05)
  const panelInsetHeight = Math.max(options.height - 0.26, 0.2)
  const segmentCount = 4
  const segmentSpacing = panelInsetHeight / segmentCount

  for (const side of getElevatorDoorLeafSides(options.doorStyle)) {
    const leafGroup = new Group()
    const leafX = getElevatorDoorLeafX(side, options.width, 0, options.doorStyle)
    leafGroup.position.set(leafX, options.y + options.height / 2, options.z)

    if (resolvedPanelStyle === 'glass-frame') {
      addBox(
        leafGroup,
        'doors',
        [leafWidth, railHeight, 0.05],
        [0, options.height / 2 - railHeight / 2, 0],
      )
      addBox(
        leafGroup,
        'doors',
        [leafWidth, railHeight, 0.05],
        [0, -options.height / 2 + railHeight / 2, 0],
      )
      addBox(
        leafGroup,
        'doors',
        [stileWidth, options.height, 0.05],
        [-leafWidth / 2 + stileWidth / 2, 0, 0],
      )
      addBox(
        leafGroup,
        'doors',
        [stileWidth, options.height, 0.05],
        [leafWidth / 2 - stileWidth / 2, 0, 0],
      )
      addBox(leafGroup, 'glass', [glassWidth, glassHeight, 0.012], [0, 0, -0.004], {
        castShadow: false,
        receiveShadow: false,
      })
    } else {
      addBox(leafGroup, 'doors', [leafWidth, options.height, 0.05], [0, 0, 0])
      addBox(leafGroup, 'doors', [0.018, panelInsetHeight, 0.01], [0, 0, -0.028], {
        castShadow: false,
      })
      if (resolvedPanelStyle === 'segmented-panel') {
        for (let index = 0; index < segmentCount - 1; index += 1) {
          addBox(
            leafGroup,
            'doors',
            [panelInsetWidth, 0.018, 0.012],
            [0, -panelInsetHeight / 2 + segmentSpacing * (index + 1), -0.03],
            { castShadow: false },
          )
        }
      }
      addBox(
        leafGroup,
        'doors',
        [panelInsetWidth, 0.012, 0.01],
        [0, panelInsetHeight / 2, -0.029],
        {
          castShadow: false,
        },
      )
      addBox(
        leafGroup,
        'doors',
        [panelInsetWidth, 0.012, 0.01],
        [0, -panelInsetHeight / 2, -0.029],
        {
          castShadow: false,
        },
      )
    }

    parent.add(leafGroup)
  }
}

function addLandingDoorFrame(
  parent: Group,
  options: {
    doorHeight: number
    doorWidth: number
    levelTopY: number
    levelY: number
    shaftWidth: number
    wallDepth: number
    z: number
  },
) {
  const levelHeight = Math.max(options.levelTopY - options.levelY, 0.01)
  const jambWidth = Math.max((options.shaftWidth - options.doorWidth) / 2, 0.08)
  const jambCenterOffset = options.doorWidth / 2 + jambWidth / 2
  const headerHeight = Math.max(options.levelTopY - (options.levelY + options.doorHeight), 0)
  const trim = 0.055
  const pocketDepth = 0.07
  const faceDepth = (options.wallDepth - pocketDepth) / 2
  const faceOffset = (pocketDepth + faceDepth) / 2

  for (const side of [-1, 1] as const) {
    for (const face of [-1, 1] as const) {
      addBox(
        parent,
        'shaft',
        [jambWidth, levelHeight, faceDepth],
        [side * jambCenterOffset, options.levelY + levelHeight / 2, options.z + face * faceOffset],
      )
    }
  }
  if (headerHeight > 0.01) {
    addBox(
      parent,
      'shaft',
      [options.shaftWidth, headerHeight, options.wallDepth],
      [0, options.levelY + options.doorHeight + headerHeight / 2, options.z],
    )
  }
  addBox(
    parent,
    'shaft',
    [options.doorWidth + trim * 2, trim, options.wallDepth * 1.12],
    [0, options.levelY + trim / 2, options.z - 0.006],
  )
  addBox(
    parent,
    'shaft',
    [trim, options.doorHeight, options.wallDepth * 1.12],
    [-options.doorWidth / 2 - trim / 2, options.levelY + options.doorHeight / 2, options.z - 0.006],
  )
  addBox(
    parent,
    'shaft',
    [trim, options.doorHeight, options.wallDepth * 1.12],
    [options.doorWidth / 2 + trim / 2, options.levelY + options.doorHeight / 2, options.z - 0.006],
  )
  addBox(
    parent,
    'shaft',
    [options.doorWidth + trim * 2, trim, options.wallDepth * 1.12],
    [0, options.levelY + options.doorHeight + trim / 2, options.z - 0.006],
  )
}

export const buildPlainElevatorGeometry: PlainGeometryBuilder<
  ElevatorNode,
  ElevatorGeometryDeps
> = (input) => {
  const { node } = input
  const {
    width: cabWidth,
    depth: cabDepth,
    shaftWidth,
    shaftDepth,
    cabHeight,
    shaftWallThickness,
    doorWidth,
    doorHeight,
  } = resolveElevatorDimensions(node)

  const doorPanelStyle = getResolvedElevatorDoorPanelStyle(node.doorPanelStyle)
  const doorStyle = getResolvedElevatorDoorStyle(node.doorStyle)
  const shaftStyle = getResolvedElevatorShaftStyle(node.shaftStyle)
  const shaftShellSlot: ElevatorSlotId = shaftStyle === 'glass' ? 'glass' : 'shaft'

  const topClearance = Math.max(0.3, shaftWallThickness + 0.01)
  const entries = input.deps?.entries ?? []
  const shaftBaseY = input.deps?.shaftBaseY ?? entries[0]?.baseY ?? 0
  const totalHeight = input.deps?.totalHeight ?? cabHeight + topClearance
  const shaftHeight = Math.max(totalHeight, cabHeight + 0.3)
  const shaftBodyHeight = Math.max(shaftHeight - shaftWallThickness, 0.01)
  const shaftBodyCenterY = shaftBaseY + shaftBodyHeight / 2
  const shaftTopCapBottomY = shaftBaseY + shaftHeight - shaftWallThickness
  const shaftFrameTopY = Math.max(shaftBaseY, shaftTopCapBottomY - SHAFT_TOP_FRAME_CLEARANCE)
  const cabBaseY = input.deps?.defaultEntryBaseY ?? entries[0]?.baseY ?? shaftBaseY

  const frontWallDepth = Math.max(shaftWallThickness, 0.13)
  const frontWallZ = -shaftDepth / 2 - frontWallDepth / 2
  const landingDoorZ = frontWallZ
  const cabDoorZ = -shaftDepth / 2 + 0.055
  const frontZ = -shaftDepth / 2 - frontWallDepth
  const jambWidth = (shaftWidth - doorWidth) / 2
  const landingPanelWidth = Math.min(0.18, jambWidth - 0.02)
  const landingPanelX = (shaftWidth + doorWidth) / 4
  const cabReturnWidth = (cabWidth - doorWidth) / 2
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
  const cabPanelWidth = cabButtonColumns * cabButtonSpacingX + 0.13 + cabDoorButtonOffsetX
  const cabPanelHeight = cabButtonRows * cabButtonSpacingY + 0.12
  const panelRelativeY = Math.min(Math.max(doorHeight * 0.6, 0.95), cabHeight - 0.35)

  const root = new Group()

  // Outer shaft walls + top cap
  addBox(
    root,
    shaftShellSlot,
    [shaftWidth + shaftWallThickness * 2, shaftBodyHeight, shaftWallThickness],
    [0, shaftBodyCenterY, shaftDepth / 2 + shaftWallThickness / 2],
  )
  addBox(
    root,
    shaftShellSlot,
    [shaftWallThickness, shaftBodyHeight, shaftDepth + shaftWallThickness * 2],
    [-shaftWidth / 2 - shaftWallThickness / 2, shaftBodyCenterY, 0],
  )
  addBox(
    root,
    shaftShellSlot,
    [shaftWallThickness, shaftBodyHeight, shaftDepth + shaftWallThickness * 2],
    [shaftWidth / 2 + shaftWallThickness / 2, shaftBodyCenterY, 0],
  )
  addBox(
    root,
    'shaft',
    [shaftWidth + shaftWallThickness * 2, shaftWallThickness, shaftDepth + shaftWallThickness * 2],
    [0, shaftBaseY + shaftHeight - shaftWallThickness / 2, 0],
  )

  // Cab assembly at resting level
  const cabGroup = new Group()
  cabGroup.position.set(0, cabBaseY, 0)
  addBox(cabGroup, 'cab', [cabWidth, 0.08, cabDepth], [0, 0.04, cabCenterZ])
  addBox(cabGroup, 'cab', [cabWidth, 0.08, cabDepth], [0, cabHeight - 0.04, cabCenterZ])
  addBox(
    cabGroup,
    'cab',
    [cabWidth, cabHeight, 0.08],
    [0, cabHeight / 2, cabCenterZ + cabDepth / 2 - 0.04],
  )
  addBox(
    cabGroup,
    'cab',
    [0.08, cabHeight, cabDepth],
    [-cabWidth / 2 + 0.04, cabHeight / 2, cabCenterZ],
  )
  addBox(
    cabGroup,
    'cab',
    [0.08, cabHeight, cabDepth],
    [cabWidth / 2 - 0.04, cabHeight / 2, cabCenterZ],
  )

  for (const side of [-1, 1] as const) {
    addBox(
      cabGroup,
      'cab',
      [cabReturnWidth, cabHeight, 0.025],
      [side * (doorWidth / 2 + cabReturnWidth / 2), cabHeight / 2, cabDoorZ + 0.065],
    )
  }
  addBox(
    cabGroup,
    'cab',
    [doorWidth, cabHeight - doorHeight, 0.025],
    [0, (doorHeight + cabHeight) / 2, cabDoorZ + 0.065],
  )
  addDoorLeaves(cabGroup, {
    doorStyle,
    doorPanelStyle,
    width: doorWidth,
    height: doorHeight,
    y: 0,
    z: cabDoorZ,
  })
  // Cab floor indicator housing + interior control panel
  addBox(
    cabGroup,
    'panel',
    [0.42 * 0.78, 0.16 * 0.78, 0.045 * 0.78],
    [0, doorHeight + 0.13, cabDoorZ + 0.075],
  )
  const cabPanelGroup = new Group()
  cabPanelGroup.position.set(cabPanelX, panelRelativeY, cabPanelZ)
  cabPanelGroup.rotation.y = -Math.PI / 2
  addBox(cabPanelGroup, 'panel', [cabPanelWidth, cabPanelHeight, 0.045], [0, 0, 0])
  cabGroup.add(cabPanelGroup)
  root.add(cabGroup)

  // Landing frames, doors, indicators, and call panels for each served storey
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!
    const nextEntry = entries[index + 1]
    const minDoorFrameTopY = entry.baseY + doorHeight + 0.12
    const targetTopY = Math.max(nextEntry?.baseY ?? shaftFrameTopY, minDoorFrameTopY)
    const levelTopY = nextEntry ? targetTopY : Math.min(targetTopY, shaftFrameTopY)

    addLandingDoorFrame(root, {
      doorHeight,
      doorWidth,
      levelTopY,
      levelY: entry.baseY,
      shaftWidth,
      wallDepth: frontWallDepth,
      z: frontWallZ,
    })
    addDoorLeaves(root, {
      doorStyle,
      doorPanelStyle,
      width: doorWidth,
      height: doorHeight,
      y: entry.baseY,
      z: landingDoorZ,
    })
    addBox(
      root,
      'panel',
      [0.42 * 0.62, 0.16 * 0.62, 0.045 * 0.62],
      [0, entry.baseY + doorHeight + 0.16, frontZ - 0.055],
    )
    if (landingPanelWidth > 0.01) {
      addBox(
        root,
        'panel',
        [landingPanelWidth, 0.42, 0.04],
        [landingPanelX, entry.baseY + panelRelativeY, frontZ - 0.035],
      )
    }
  }

  const slots = new Map(elevatorMaterialSlots(node).map((slot) => [slot.slotId, slot]))
  return mergePlainTree(root, {
    builderId: 'elevator',
    builderVersion: 1,
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
    materialSlots: slots,
    classifyMesh: (mesh) => {
      const slotId = (mesh.userData.slotId as ElevatorPlainSlotId) ?? 'shaft'
      return {
        slotId,
        name: `elevator-${slotId}`,
        paintSlotId: slotId === 'panel' ? null : slotId,
        surfaceRole: slotId === 'glass' ? 'glazing' : 'joinery',
        occluder: slotId !== 'glass',
      }
    },
  })
}
