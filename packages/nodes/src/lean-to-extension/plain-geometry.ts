import {
  type AnyNode,
  type ColumnNode,
  type DownspoutNode,
  downspoutMount,
  type GutterNode,
  gutterSegment,
  isNativeWall,
  LEAN_TO_SLOT_DEFAULTS,
  type LeanToExtensionNode,
  type LeanToSlotId,
  type RoofNode,
  type RoofSegmentNode,
  type WallNode,
} from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { mergePlainTree } from '@pascal-app/viewer/geometry'
import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { buildPlainColumnGeometry } from '../column/plain-geometry'
import {
  buildPlainDownspoutGeometry,
  downspoutSegmentLocalPose,
  resolveDownspoutDependencies,
} from '../downspout/plain-geometry'
import {
  buildPlainGutterGeometry,
  gutterSegmentLocalPose,
  resolveGutterDependencies,
} from '../gutter/plain-geometry'
import { buildPlainRoofGeometry } from '../roof/plain-geometry'
import { buildLeanToFramingDraft } from './framing-draft'
import { resolveLeanToParentPose } from './layout'
import { synthesizeMissingLeanToChildren } from './reconcile'

const Y_AXIS = new Vector3(0, 1, 0)
const UNIT_SCALE = new Vector3(1, 1, 1)
const IDENTITY = new Matrix4()

export type LeanToExtensionGeometryDeps = {
  readonly effectiveLeanTo?: JsonValue
  readonly roof?: JsonValue
  readonly persistedRoof?: JsonValue
  readonly persistedSegments?: readonly JsonValue[]
  readonly persistedGutters?: readonly JsonValue[]
  readonly segments?: readonly JsonValue[]
  readonly gutters?: readonly JsonValue[]
  readonly downspouts?: readonly JsonValue[]
  readonly posts?: readonly JsonValue[]
}

export function leanToParentLocalPoseMatrix(
  effectiveLeanTo: LeanToExtensionNode,
  parent: AnyNode | undefined,
): Matrix4 {
  const pose = isNativeWall(parent)
    ? resolveLeanToParentPose(parent as WallNode, effectiveLeanTo)
    : { position: effectiveLeanTo.position, rotationY: effectiveLeanTo.rotation[1] }
  return new Matrix4().compose(
    new Vector3(pose.position[0], pose.position[1], pose.position[2]),
    new Quaternion().setFromEuler(
      new Euler(effectiveLeanTo.rotation[0], pose.rotationY, effectiveLeanTo.rotation[2]),
    ),
    UNIT_SCALE,
  )
}

export function resolveLeanToGeometryDependenciesForNodes(
  node: LeanToExtensionNode,
  nodes: Readonly<Record<string, AnyNode>>,
): LeanToExtensionGeometryDeps {
  const synth = synthesizeMissingLeanToChildren(node, nodes)
  return {
    effectiveLeanTo: synth.effectiveLeanTo as unknown as JsonValue,
    ...(synth.roof ? { roof: synth.roof as unknown as JsonValue } : {}),
    ...(synth.persistedRoof ? { persistedRoof: synth.persistedRoof as unknown as JsonValue } : {}),
    ...(synth.persistedSegments.length > 0
      ? { persistedSegments: synth.persistedSegments as unknown as readonly JsonValue[] }
      : {}),
    ...(synth.persistedGutters.length > 0
      ? { persistedGutters: synth.persistedGutters as unknown as readonly JsonValue[] }
      : {}),
    segments: synth.segments as unknown as readonly JsonValue[],
    gutters: synth.gutters as unknown as readonly JsonValue[],
    downspouts: synth.downspouts as unknown as readonly JsonValue[],
    posts: synth.posts as unknown as readonly JsonValue[],
  }
}

function leanToFramingMaterialSlots(
  node: LeanToExtensionNode,
): Map<string, MaterialSlotDescriptor> {
  const entries: Array<[LeanToSlotId, string]> = [
    ['flashing', 'roof'],
    ['ledger', 'wall'],
    ['beam', 'wall'],
    ['framing', 'wall'],
    ['posts', 'joinery'],
    ['footings', 'joinery'],
  ]
  const map = new Map<string, MaterialSlotDescriptor>()
  for (const [slotId, surfaceRole] of entries) {
    map.set(slotId, {
      slotId,
      materialRef: node.slots?.[slotId],
      defaultRef: LEAN_TO_SLOT_DEFAULTS[slotId],
      surfaceRole,
      shader: 'default',
      default: { color: '#d4cec6', roughness: 0.72, metalness: 0.1 },
    })
  }
  return map
}

function isIdentityMatrix(matrix: Matrix4): boolean {
  const e = matrix.elements
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs(e[i]! - IDENTITY.elements[i]!) > 1e-7) return false
  }
  return true
}

function quantizeMatrix(matrix: Float64Array | undefined): number[] | null {
  if (!matrix) return null
  const out = new Array<number>(matrix.length)
  for (let i = 0; i < matrix.length; i += 1) {
    const rounded = Math.round(matrix[i]! * 1e6)
    out[i] = rounded === 0 ? 0 : rounded
  }
  return out
}

function roofLocalMatrix(roof: RoofNode): Matrix4 {
  return new Matrix4().compose(
    new Vector3(roof.position[0] ?? 0, roof.position[1] ?? 0, roof.position[2] ?? 0),
    new Quaternion().setFromAxisAngle(Y_AXIS, roof.rotation ?? 0),
    UNIT_SCALE,
  )
}

function segmentLocalMatrix(segment: RoofSegmentNode): Matrix4 {
  return new Matrix4().compose(
    new Vector3(segment.position[0] ?? 0, segment.position[1] ?? 0, segment.position[2] ?? 0),
    new Quaternion().setFromAxisAngle(Y_AXIS, segment.rotation ?? 0),
    UNIT_SCALE,
  )
}

function postLocalMatrix(post: ColumnNode): Matrix4 {
  return new Matrix4().compose(
    new Vector3(post.position[0] ?? 0, post.position[1] ?? 0, post.position[2] ?? 0),
    new Quaternion().setFromAxisAngle(Y_AXIS, post.rotation ?? 0),
    UNIT_SCALE,
  )
}

function appendChildResult(
  targetParts: PlainMeshPart[],
  targetSlots: Map<string, MaterialSlotDescriptor>,
  result: PlainGeometryResult,
  prefix: string,
  childToCanopy: Matrix4,
) {
  const slotMap = new Map(result.materialSlots.map((slot) => [slot.slotId, slot]))
  for (let index = 0; index < result.parts.length; index += 1) {
    const part = result.parts[index]!
    if (part.visible === false || part.positions.length < 9) continue
    const namespacedSlotId = `${prefix}:${part.materialSlot}`
    if (!targetSlots.has(namespacedSlotId)) {
      const descriptor = slotMap.get(part.materialSlot)
      if (descriptor) {
        targetSlots.set(namespacedSlotId, {
          ...structuredClone(descriptor),
          slotId: namespacedSlotId,
        })
      }
    }
    const base = part.localMatrix ? new Matrix4().fromArray(part.localMatrix) : IDENTITY
    const combined = childToCanopy.clone().multiply(base)
    const localMatrix = isIdentityMatrix(combined) ? undefined : new Float64Array(combined.elements)
    targetParts.push({
      ...part,
      partId: `${prefix}:part:${index}`,
      parentId: undefined,
      materialSlot: namespacedSlotId,
      localMatrix,
    })
  }
}

export const buildPlainLeanToExtensionGeometry: PlainGeometryBuilder<
  LeanToExtensionNode,
  LeanToExtensionGeometryDeps
> = (input) => {
  const hasResolvedDeps = input.deps?.effectiveLeanTo !== undefined
  const resolved = hasResolvedDeps
    ? {
        effectiveLeanTo: input.deps.effectiveLeanTo as unknown as LeanToExtensionNode,
        roof: input.deps.roof as unknown as RoofNode | undefined,
        persistedRoof: input.deps.persistedRoof as unknown as RoofNode | undefined,
        persistedSegments: (input.deps.persistedSegments ??
          []) as unknown as readonly RoofSegmentNode[],
        persistedGutters: (input.deps.persistedGutters ?? []) as unknown as readonly GutterNode[],
        segments: (input.deps.segments ?? []) as unknown as readonly RoofSegmentNode[],
        gutters: (input.deps.gutters ?? []) as unknown as readonly GutterNode[],
        downspouts: (input.deps.downspouts ?? []) as unknown as readonly DownspoutNode[],
        posts: (input.deps.posts ?? []) as unknown as readonly ColumnNode[],
      }
    : synthesizeMissingLeanToChildren(input.node, { [input.node.id]: input.node })

  const {
    effectiveLeanTo,
    roof,
    persistedRoof,
    persistedSegments,
    persistedGutters,
    segments,
    gutters,
    downspouts,
    posts,
  } = resolved
  const parts: PlainMeshPart[] = []
  const slots = new Map<string, MaterialSlotDescriptor>()

  // 1. Canopy's own framing: beams, high beam/ledger, rafters/purlins, braces, side flashing
  const framingRoot = buildLeanToFramingDraft(effectiveLeanTo, {
    includePreviewRoofAndPosts: false,
  })
  const framingSlots = leanToFramingMaterialSlots(effectiveLeanTo)
  const framingResult = mergePlainTree(framingRoot, {
    builderId: 'lean-to-framing',
    builderVersion: 1,
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
    materialSlots: framingSlots,
    classifyMesh: (mesh) => {
      const slotId = (mesh.userData.slotId as LeanToSlotId | undefined) ?? 'framing'
      const surfaceRole = (mesh.userData.surfaceRole as string | undefined) ?? 'joinery'
      return {
        slotId,
        name: `canopy-${slotId}`,
        surfaceRole,
        occluder: true,
      }
    },
  })
  appendChildResult(parts, slots, framingResult, 'frame', IDENTITY)

  // 2. Synthesized missing managed roof segments + drainage (only missing children from plan.create)
  const roofShellBase = roof ?? persistedRoof
  if (roofShellBase && (segments.length > 0 || gutters.length > 0 || downspouts.length > 0)) {
    const roofMatrix = roofLocalMatrix(roofShellBase)
    // Drainage needs the full roof graph, but the mesh below owns only missing planes.
    const synthRoof: RoofNode = {
      ...roofShellBase,
      children: [...persistedSegments, ...segments].map((seg) => seg.id),
    }
    const synthNodes: Record<string, AnyNode> = {
      [effectiveLeanTo.id]: effectiveLeanTo,
      [synthRoof.id]: synthRoof,
    }
    for (const seg of persistedSegments) synthNodes[seg.id] = seg
    for (const seg of segments) synthNodes[seg.id] = seg
    for (const gutter of persistedGutters) synthNodes[gutter.id] = gutter
    for (const gutter of gutters) {
      synthNodes[gutter.id] = gutter
      const host = gutterSegment(gutter, synthNodes)
      if (host && !host.children.includes(gutter.id)) {
        synthNodes[host.id] = { ...host, children: [...host.children, gutter.id] }
      }
    }
    for (const downspout of downspouts) synthNodes[downspout.id] = downspout

    if (segments.length > 0) {
      const roofResult = buildPlainRoofGeometry({
        node: { ...synthRoof, children: segments.map((seg) => seg.id) },
        deps: {
          nodes: synthNodes as unknown as Record<string, JsonValue>,
          cuts: {},
        },
        detail: input.detail,
        depsVersion: input.depsVersion,
        previewGeneration: input.previewGeneration,
      })
      appendChildResult(parts, slots, roofResult, 'roof', roofMatrix)
    }

    for (let index = 0; index < gutters.length; index += 1) {
      const gutter = gutters[index]!
      if (gutter.visible === false) continue
      const segment = gutterSegment(gutter, synthNodes)
      if (!segment) continue
      const gutterDeps = resolveGutterDependencies(gutter, synthNodes)
      const gutterResult = buildPlainGutterGeometry({
        node: gutter,
        deps: gutterDeps,
        detail: input.detail,
        depsVersion: input.depsVersion,
        previewGeneration: input.previewGeneration,
      })
      const matrix = roofMatrix
        .clone()
        .multiply(segmentLocalMatrix(segment))
        .multiply(gutterSegmentLocalPose(gutter, segment, gutterDeps.sharedEaveY).matrix)
      appendChildResult(parts, slots, gutterResult, `gutter-${index}`, matrix)
    }

    for (let index = 0; index < downspouts.length; index += 1) {
      const downspout = downspouts[index]!
      if (downspout.visible === false) continue
      const { gutterId } = downspoutMount(downspout)
      const gutter = gutterId ? synthNodes[gutterId] : undefined
      if (gutter?.type !== 'gutter') continue
      const segment = gutterSegment(gutter, synthNodes)
      if (!segment) continue
      const downspoutDeps = resolveDownspoutDependencies(downspout, synthNodes)
      if (!downspoutDeps.outlet) continue
      const downspoutResult = buildPlainDownspoutGeometry({
        node: downspout,
        deps: downspoutDeps,
        detail: input.detail,
        depsVersion: input.depsVersion,
        previewGeneration: input.previewGeneration,
      })
      const matrix = roofMatrix
        .clone()
        .multiply(segmentLocalMatrix(segment))
        .multiply(
          downspoutSegmentLocalPose(
            gutter,
            segment,
            downspoutDeps.outlet,
            downspoutDeps.sharedEaveY,
          ).matrix,
        )
      appendChildResult(parts, slots, downspoutResult, `downspout-${index}`, matrix)
    }
  }

  // 3. Synthesized managed column posts (only when not already persisted in the scene)
  for (let index = 0; index < posts.length; index += 1) {
    const post = posts[index]!
    const postResult = buildPlainColumnGeometry({
      node: post,
      deps: {},
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    })
    appendChildResult(parts, slots, postResult, `post-${index}`, postLocalMatrix(post))
  }

  const shapePayload = parts.map((part) => ({
    partId: part.partId,
    buffers: part.bufferHash ?? geometryBufferHash(part),
    matrix: quantizeMatrix(part.localMatrix),
  }))

  return {
    parts,
    materialSlots: [...slots.values()],
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'lean-to-extension',
      builderVersion: 1,
      detail: input.detail,
      geometry: shapePayload,
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
