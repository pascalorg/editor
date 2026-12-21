import {
  normalizeRoofSegmentTrim,
  type RoofSegmentNode,
  SKYLIGHT_TYPE_PRESETS,
  type SkylightNode,
  type SkylightOpeningSide,
} from '@pascal-app/core'
import type {
  JsonValue,
  MaterialSlotDescriptor,
  PlainGeometryBuilder,
} from '@pascal-app/core/geometry'
import {
  clipGeometryBySegmentTrim,
  getRoofOuterSurfaceFrameAtPoint,
  mergePlainTree,
} from '@pascal-app/viewer/geometry'
import {
  BoxGeometry,
  type BufferGeometry,
  CylinderGeometry,
  Euler,
  Group,
  Matrix4,
  Mesh,
  Quaternion,
  Vector3,
} from 'three'
import { surfaceQuatFromNormal } from '../shared/roof-surface'
import { buildFrameGeometry } from './frame-csg'
import { buildLanternGlassGeometry, clamp01, paneSize } from './geometry'

export type SkylightGeometryDeps = {
  segment?: JsonValue
}

const Y_AXIS = new Vector3(0, 1, 0)
const UNIT_SCALE = new Vector3(1, 1, 1)

function hasSegmentTrim(segment: RoofSegmentNode | undefined): boolean {
  if (!segment) return false
  const t = normalizeRoofSegmentTrim(segment)
  return (
    t.left > 0 ||
    t.right > 0 ||
    t.front > 0 ||
    t.back > 0 ||
    t.frontLeftX > 0 ||
    t.frontLeftZ > 0 ||
    t.frontRightX > 0 ||
    t.frontRightZ > 0 ||
    t.backLeftX > 0 ||
    t.backLeftZ > 0 ||
    t.backRightX > 0 ||
    t.backRightZ > 0
  )
}

function isDegenerateClippedPlaceholder(geometry: BufferGeometry): boolean {
  const position = geometry.getAttribute('position')
  const count = geometry.index?.count ?? position?.count ?? 0
  if (!position || count === 0) return true
  if (geometry.index || position.count !== 3) return false
  for (let i = 0; i < 3; i += 1) {
    if (position.getX(i) !== 0 || position.getY(i) !== 0 || position.getZ(i) !== 0) {
      return false
    }
  }
  return true
}

function clipGeometryToSegment(
  geometry: BufferGeometry,
  segment: RoofSegmentNode | undefined,
  localToSegment: Matrix4 | undefined,
): BufferGeometry | null {
  if (!(segment && localToSegment && hasSegmentTrim(segment))) return geometry
  const baked = geometry.clone()
  baked.applyMatrix4(localToSegment)
  const clipped = clipGeometryBySegmentTrim(baked, segment)
  if (!clipped) {
    baked.dispose()
    return geometry
  }
  if (clipped !== baked) baked.dispose()
  geometry.dispose()
  if (isDegenerateClippedPlaceholder(clipped)) {
    clipped.dispose()
    return null
  }
  const inverse = new Matrix4().copy(localToSegment).invert()
  clipped.applyMatrix4(inverse)
  clipped.computeVertexNormals()
  return clipped
}

export function skylightSegmentLocalPose(
  node: Pick<SkylightNode, 'position' | 'rotation'>,
  segment: RoofSegmentNode,
): { position: [number, number, number]; quaternion: Quaternion; matrix: Matrix4 } {
  const x = node.position[0] ?? 0
  const z = node.position[2] ?? 0
  const frame = getRoofOuterSurfaceFrameAtPoint(segment, x, z)
  const surfaceQuat = surfaceQuatFromNormal(frame.normal, new Quaternion())
  const quaternion = surfaceQuat
    .clone()
    .multiply(new Quaternion().setFromAxisAngle(Y_AXIS, node.rotation ?? 0))
  const position: [number, number, number] = [x, frame.point.y, z]
  const matrix = new Matrix4().compose(new Vector3(...position), quaternion, UNIT_SCALE)
  return { position, quaternion, matrix }
}

export function skylightMaterialSlots(
  node: Pick<SkylightNode, 'material' | 'materialPreset' | 'glassMaterial' | 'glassMaterialPreset'>,
): MaterialSlotDescriptor[] {
  return [
    {
      slotId: 'frame',
      material: node.material,
      presetRef: node.material ? undefined : node.materialPreset,
      surfaceRole: 'joinery',
      shader: node.material || node.materialPreset ? 'standard' : 'default',
      default: { color: '#ffffff', roughness: 0.3, metalness: 0.5 },
    },
    {
      slotId: 'glass',
      material: node.glassMaterial,
      presetRef: node.glassMaterial ? undefined : node.glassMaterialPreset,
      surfaceRole: 'glazing',
      shader: 'glass',
      default: {
        color: '#87ceeb',
        roughness: 0.1,
        metalness: 0,
        opacity: 0.3,
        transparent: true,
      },
    },
  ]
}

function addDraftMesh(
  parent: Group,
  geometry: BufferGeometry,
  slotId: 'frame' | 'glass',
  options: {
    position?: readonly [number, number, number]
    rotation?: readonly [number, number, number]
    quaternion?: Quaternion
  } = {},
) {
  const mesh = new Mesh(geometry)
  mesh.name = slotId === 'glass' ? 'skylight-glass' : 'skylight-surface'
  mesh.userData.slotId = slotId
  mesh.castShadow = slotId === 'frame'
  mesh.receiveShadow = true
  if (options.position)
    mesh.position.set(options.position[0], options.position[1], options.position[2])
  if (options.rotation)
    mesh.rotation.set(options.rotation[0], options.rotation[1], options.rotation[2])
  if (options.quaternion) mesh.quaternion.copy(options.quaternion)
  parent.add(mesh)
}

function addFrameBar(
  parent: Group,
  start: readonly [number, number, number],
  end: readonly [number, number, number],
  radius: number,
) {
  const startPoint = new Vector3(start[0], start[1], start[2])
  const endPoint = new Vector3(end[0], end[1], end[2])
  const direction = endPoint.clone().sub(startPoint)
  const length = direction.length()
  if (length <= 1e-6) return
  const midpoint = startPoint.clone().add(endPoint).multiplyScalar(0.5)
  const quaternion = new Quaternion().setFromUnitVectors(Y_AXIS, direction.normalize())
  addDraftMesh(parent, new CylinderGeometry(radius, radius, length, 8), 'frame', {
    position: [midpoint.x, midpoint.y, midpoint.z],
    quaternion,
  })
}

function addGlassPane(
  parent: Group,
  options: {
    width: number
    glassThickness: number
    paneDepth: number
    position?: readonly [number, number, number]
    rotation?: readonly [number, number, number]
    segment?: RoofSegmentNode
    parentToSegment?: Matrix4
  },
) {
  const raw = new BoxGeometry(
    paneSize(options.width),
    paneSize(options.glassThickness),
    paneSize(options.paneDepth),
  )
  const pos = options.position ?? [0, 0, 0]
  const rot = options.rotation ?? [0, 0, 0]
  let geometry: BufferGeometry | null = raw
  if (options.segment && options.parentToSegment && hasSegmentTrim(options.segment)) {
    const localToSegment = new Matrix4()
      .copy(options.parentToSegment)
      .multiply(
        new Matrix4().compose(
          new Vector3(pos[0], pos[1], pos[2]),
          new Quaternion().setFromEuler(new Euler(rot[0], rot[1], rot[2])),
          UNIT_SCALE,
        ),
      )
    geometry = clipGeometryToSegment(raw, options.segment, localToSegment)
  }
  if (!geometry) return
  addDraftMesh(parent, geometry, 'glass', { position: pos, rotation: rot })
}

function addPaneFrame(
  parent: Group,
  options: {
    width: number
    depth: number
    railHeight: number
    railWidth: number
    position?: readonly [number, number, number]
  },
) {
  const container = new Group()
  if (options.position) {
    container.position.set(options.position[0], options.position[1], options.position[2])
  }
  const halfW = options.width / 2
  const halfD = options.depth / 2
  const y = options.railHeight / 2
  addDraftMesh(
    container,
    new BoxGeometry(
      paneSize(options.width + options.railWidth),
      options.railHeight,
      options.railWidth,
    ),
    'frame',
    { position: [0, y, halfD] },
  )
  addDraftMesh(
    container,
    new BoxGeometry(
      paneSize(options.width + options.railWidth),
      options.railHeight,
      options.railWidth,
    ),
    'frame',
    { position: [0, y, -halfD] },
  )
  addDraftMesh(
    container,
    new BoxGeometry(
      options.railWidth,
      options.railHeight,
      paneSize(options.depth + options.railWidth),
    ),
    'frame',
    { position: [-halfW, y, 0] },
  )
  addDraftMesh(
    container,
    new BoxGeometry(
      options.railWidth,
      options.railHeight,
      paneSize(options.depth + options.railWidth),
    ),
    'frame',
    { position: [halfW, y, 0] },
  )
  parent.add(container)
}

function getHingedPaneTransform(
  side: SkylightOpeningSide,
  width: number,
  depth: number,
  openingAngle: number,
): {
  hingePosition: [number, number, number]
  panePosition: [number, number, number]
  rotation: [number, number, number]
} {
  if (side === 'bottom') {
    return {
      hingePosition: [0, 0, -depth / 2],
      panePosition: [0, 0, depth / 2],
      rotation: [-openingAngle, 0, 0],
    }
  }
  if (side === 'left') {
    return {
      hingePosition: [-width / 2, 0, 0],
      panePosition: [width / 2, 0, 0],
      rotation: [0, 0, openingAngle],
    }
  }
  if (side === 'right') {
    return {
      hingePosition: [width / 2, 0, 0],
      panePosition: [-width / 2, 0, 0],
      rotation: [0, 0, -openingAngle],
    }
  }
  return {
    hingePosition: [0, 0, depth / 2],
    panePosition: [0, 0, -depth / 2],
    rotation: [openingAngle, 0, 0],
  }
}

function addLantern(
  root: Group,
  node: SkylightNode,
  curbHeight: number,
  segment: RoofSegmentNode | undefined,
  localToSegment: Matrix4 | undefined,
) {
  const preset = SKYLIGHT_TYPE_PRESETS.lantern
  const width = node.width - 0.01
  const depth = node.height - 0.01
  const height = Math.max(0.05, node.lanternHeight ?? preset.lanternHeight)
  const topScale = clamp01(node.lanternTopScale ?? preset.lanternTopScale)
  const baseHalfW = paneSize(width) / 2
  const baseHalfD = paneSize(depth) / 2
  const topHalfW = baseHalfW * topScale
  const topHalfD = baseHalfD * topScale
  const frameRadius = Math.max(0.008, node.frameThickness * 0.16)
  const baseCorners: [number, number, number][] = [
    [-baseHalfW, 0, baseHalfD],
    [baseHalfW, 0, baseHalfD],
    [baseHalfW, 0, -baseHalfD],
    [-baseHalfW, 0, -baseHalfD],
  ]
  const topCorners: [number, number, number][] =
    topScale <= 1e-4
      ? [
          [0, height, 0],
          [0, height, 0],
          [0, height, 0],
          [0, height, 0],
        ]
      : [
          [-topHalfW, height, topHalfD],
          [topHalfW, height, topHalfD],
          [topHalfW, height, -topHalfD],
          [-topHalfW, height, -topHalfD],
        ]

  const group = new Group()
  group.position.set(0, curbHeight, 0)

  const glassParentToSegment =
    segment && localToSegment
      ? new Matrix4().copy(localToSegment).multiply(new Matrix4().makeTranslation(0, curbHeight, 0))
      : undefined
  const glassGeo = clipGeometryToSegment(
    buildLanternGlassGeometry(width, depth, height, topScale),
    segment,
    glassParentToSegment,
  )
  if (glassGeo) addDraftMesh(group, glassGeo, 'glass')

  for (let index = 0; index < baseCorners.length; index += 1) {
    const corner = baseCorners[index]!
    const nextCorner = baseCorners[(index + 1) % baseCorners.length]!
    addFrameBar(group, corner, nextCorner, frameRadius)
    addFrameBar(group, corner, topCorners[index]!, frameRadius)
    if (topScale > 1e-4) {
      addFrameBar(
        group,
        topCorners[index]!,
        topCorners[(index + 1) % topCorners.length]!,
        frameRadius,
      )
    }
  }
  root.add(group)
}

function addHinged(
  root: Group,
  node: SkylightNode,
  curbHeight: number,
  glassThickness: number,
  openAmount: number,
  segment: RoofSegmentNode | undefined,
  localToSegment: Matrix4 | undefined,
) {
  const preset = SKYLIGHT_TYPE_PRESETS.opening
  const side = node.openingSide ?? preset.openingSide
  const openingAngle = Math.max(0, node.openingAngle ?? preset.openingAngle) * clamp01(openAmount)
  const width = node.width - 0.01
  const depth = node.height - 0.01
  const transform = getHingedPaneTransform(side, width, depth, openingAngle)
  const frameRadius = Math.max(0.006, node.frameThickness * 0.13)
  const sashRailWidth = Math.max(0.018, node.frameThickness * 0.42)
  const sashRailHeight = Math.max(glassThickness * 1.4, node.frameThickness * 0.2)
  const showSupport = side === 'top' && openingAngle > 0.04
  const supportX = width / 2 + node.frameThickness * 0.35
  const supportStartZ = -depth / 2 + Math.min(0.12, depth * 0.12)
  const supportTravel = depth * 0.78
  const supportEndY = curbHeight + glassThickness + Math.sin(openingAngle) * supportTravel
  const supportEndZ = depth / 2 - Math.cos(openingAngle) * supportTravel

  const hingeGroup = new Group()
  hingeGroup.position.set(
    transform.hingePosition[0],
    curbHeight + glassThickness / 2,
    transform.hingePosition[2],
  )
  hingeGroup.rotation.set(transform.rotation[0], transform.rotation[1], transform.rotation[2])

  const hingeToSegment =
    segment && localToSegment
      ? new Matrix4()
          .copy(localToSegment)
          .multiply(
            new Matrix4().compose(
              hingeGroup.position.clone(),
              new Quaternion().setFromEuler(hingeGroup.rotation),
              UNIT_SCALE,
            ),
          )
      : undefined

  addGlassPane(hingeGroup, {
    width,
    glassThickness,
    paneDepth: depth,
    position: transform.panePosition,
    segment,
    parentToSegment: hingeToSegment,
  })
  addPaneFrame(hingeGroup, {
    width,
    depth,
    railHeight: sashRailHeight,
    railWidth: sashRailWidth,
    position: transform.panePosition,
  })
  root.add(hingeGroup)

  if (showSupport) {
    addFrameBar(
      root,
      [-supportX, curbHeight + 0.018, supportStartZ],
      [-supportX, supportEndY, supportEndZ],
      frameRadius * 0.72,
    )
    addFrameBar(
      root,
      [supportX, curbHeight + 0.018, supportStartZ],
      [supportX, supportEndY, supportEndZ],
      frameRadius * 0.72,
    )
  }

  if (node.motorHousing) {
    const size = Math.max(0.03, node.motorHousingSize ?? preset.motorHousingSize)
    const y = curbHeight + glassThickness + size / 2
    const isHorizontalHinge = side === 'top' || side === 'bottom'
    addDraftMesh(
      root,
      new BoxGeometry(
        isHorizontalHinge ? paneSize(node.width) : size,
        size,
        isHorizontalHinge ? size : paneSize(node.height),
      ),
      'frame',
      {
        position: [
          side === 'left' ? -node.width / 2 : side === 'right' ? node.width / 2 : 0,
          y,
          side === 'top' ? node.height / 2 : side === 'bottom' ? -node.height / 2 : 0,
        ],
      },
    )
  }
}

function addSliding(
  root: Group,
  node: SkylightNode,
  curbHeight: number,
  glassThickness: number,
  openAmount: number,
  segment: RoofSegmentNode | undefined,
  localToSegment: Matrix4 | undefined,
) {
  const preset = SKYLIGHT_TYPE_PRESETS.sliding
  const slideDirection = node.slideDirection ?? preset.slideDirection
  const slideFraction = clamp01(openAmount)
  const trackWidth = Math.max(0.02, node.trackWidth ?? preset.trackWidth)
  const y = curbHeight + glassThickness / 2
  const railY = curbHeight + glassThickness + trackWidth / 2
  const sashRailWidth = Math.max(0.016, node.frameThickness * 0.36)
  const sashRailHeight = Math.max(glassThickness * 1.25, node.frameThickness * 0.18)

  if (slideDirection === 'x') {
    const paneWidth = (node.width - trackWidth) / 2
    const fixedPos: [number, number, number] = [-node.width / 4, y, 0]
    const movingPos: [number, number, number] = [
      node.width / 4 - slideFraction * paneWidth,
      y + glassThickness + 0.003,
      0,
    ]
    for (const position of [fixedPos, movingPos]) {
      addGlassPane(root, {
        width: paneWidth,
        glassThickness,
        paneDepth: node.height - 0.01,
        position,
        segment,
        parentToSegment: localToSegment,
      })
      addPaneFrame(root, {
        width: paneWidth,
        depth: node.height - 0.01,
        railHeight: sashRailHeight,
        railWidth: sashRailWidth,
        position,
      })
    }
    for (const z of [node.height / 2, -node.height / 2]) {
      addDraftMesh(
        root,
        new BoxGeometry(paneSize(node.width + trackWidth * 2), trackWidth, trackWidth),
        'frame',
        { position: [0, railY, z] },
      )
    }
    return
  }

  const paneDepth = (node.height - trackWidth) / 2
  const fixedPos: [number, number, number] = [0, y, -node.height / 4]
  const movingPos: [number, number, number] = [
    0,
    y + glassThickness + 0.003,
    node.height / 4 - slideFraction * paneDepth,
  ]
  for (const position of [fixedPos, movingPos]) {
    addGlassPane(root, {
      width: node.width - 0.01,
      glassThickness,
      paneDepth,
      position,
      segment,
      parentToSegment: localToSegment,
    })
    addPaneFrame(root, {
      width: node.width - 0.01,
      depth: paneDepth,
      railHeight: sashRailHeight,
      railWidth: sashRailWidth,
      position,
    })
  }
  for (const x of [node.width / 2, -node.width / 2]) {
    addDraftMesh(
      root,
      new BoxGeometry(trackWidth, trackWidth, paneSize(node.height + trackWidth * 2)),
      'frame',
      { position: [x, railY, 0] },
    )
  }
}

export const buildPlainSkylightGeometry: PlainGeometryBuilder<
  SkylightNode,
  SkylightGeometryDeps
> = (input) => {
  const { node } = input
  const segment = input.deps?.segment as RoofSegmentNode | undefined
  const localToSegment = segment ? skylightSegmentLocalPose(node, segment).matrix : undefined
  const root = new Group()

  const rawFrame = buildFrameGeometry({
    curb: node.curb,
    curbHeight: node.curbHeight,
    frameDepth: node.frameDepth,
    frameThickness: node.frameThickness,
    height: node.height,
    width: node.width,
  })
  if (rawFrame) {
    const frameGeo = clipGeometryToSegment(rawFrame, segment, localToSegment)
    if (frameGeo) addDraftMesh(root, frameGeo, 'frame')
  }

  const activeType = node.skylightType ?? 'flat'
  const typePreset = SKYLIGHT_TYPE_PRESETS[activeType]
  const glassThickness = Math.max(0.002, node.glassThickness ?? typePreset.glassThickness)
  const openAmount = node.operationState ?? typePreset.operationState
  const curbH = node.curb ? Math.max(0, node.curbHeight ?? 0.1) : 0

  if (activeType === 'lantern') {
    addLantern(root, node, curbH, segment, localToSegment)
  } else if (activeType === 'sliding') {
    addSliding(root, node, curbH, glassThickness, openAmount, segment, localToSegment)
  } else if (activeType === 'opening') {
    addHinged(root, node, curbH, glassThickness, openAmount, segment, localToSegment)
  } else {
    addGlassPane(root, {
      width: node.width + 0.004,
      glassThickness,
      paneDepth: node.height + 0.004,
      position: [0, curbH + glassThickness / 2, 0],
      segment,
      parentToSegment: localToSegment,
    })
  }

  const slots = new Map(skylightMaterialSlots(node).map((slot) => [slot.slotId, slot]))
  return mergePlainTree(root, {
    builderId: 'skylight',
    builderVersion: 1,
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
    materialSlots: slots,
    classifyMesh: (mesh) => {
      const slotId = mesh.userData.slotId === 'glass' ? 'glass' : 'frame'
      return {
        slotId,
        name: slotId === 'glass' ? 'skylight-glass' : 'skylight-surface',
        surfaceRole: slotId === 'glass' ? 'glazing' : 'joinery',
        ifcRole: 'IfcWindow',
        occluder: slotId === 'frame',
        side: slotId === 'glass' ? 'double' : 'front',
      }
    },
  })
}
