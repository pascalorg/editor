import {
  type AnyNode,
  evaluateSurface,
  getActiveRoofHeight,
  getRoofSegmentSurfaceY,
  type ParametricDescriptor,
  type ParametricTarget,
  type ParamField,
  type ParamGroup,
  type ParamValues,
  type RoofSegmentNode,
  relativeSurfaceFrame,
  resolveNodeSurfacePose,
  roofSurfaceFeatureAt,
  type SurfaceBinding,
  surfaceCoordinates,
  surfaceFeatures,
  worldPoses,
} from '@pascal-app/core'

type Vec3 = [number, number, number]

export type RoofVentParametricNode = AnyNode & {
  roofSegmentId?: string
  surfaceBinding?: SurfaceBinding
  surfaceRotation?: number
  position: Vec3
  rotation: number
}

function clampToRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

function toHostLocalPoint(
  point: Vec3,
  parentId: string | null,
  hostId: string,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): Vec3 {
  if (parentId === hostId) return point
  const poses = worldPoses(nodes as Readonly<Record<string, AnyNode>>, {
    explicitParents: true,
    builtinOnly: true,
  })
  const parentPose = parentId ? poses.pose(parentId) : undefined
  const worldPos: Vec3 = parentPose
    ? [
        parentPose.position[0] +
          parentPose.axes[0][0] * point[0] +
          parentPose.axes[1][0] * point[1] +
          parentPose.axes[2][0] * point[2],
        parentPose.position[1] +
          parentPose.axes[0][1] * point[0] +
          parentPose.axes[1][1] * point[1] +
          parentPose.axes[2][1] * point[2],
        parentPose.position[2] +
          parentPose.axes[0][2] * point[0] +
          parentPose.axes[1][2] * point[1] +
          parentPose.axes[2][2] * point[2],
      ]
    : point
  const hostPose = poses.pose(hostId)
  if (!hostPose) return worldPos
  return relativeSurfaceFrame(
    {
      position: worldPos,
      axes: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    },
    hostPose,
  ).position
}

function selectRoofSlopeFeature(
  host: RoofSegmentNode,
  hostPoint: Vec3,
  prevFeature: string,
  get: (id: string) => AnyNode | undefined,
): string | null {
  const available = surfaceFeatures(host, get)
  const prevAvailable = available.includes(prevFeature)
  const picked = roofSurfaceFeatureAt(host, hostPoint)
  if (picked && picked !== prevFeature) {
    if (prevAvailable) {
      // Keep the current slope when sitting directly on a shared ridge or hip seam.
      const at: Vec3 = [
        hostPoint[0],
        getRoofSegmentSurfaceY(host, hostPoint[0], hostPoint[2]),
        hostPoint[2],
      ]
      if (Math.abs(surfaceCoordinates(host, prevFeature, at, get).offset) <= 1e-6) {
        return prevFeature
      }
    }
    return picked
  }
  if (picked) return picked
  if (prevAvailable) return prevFeature
  return available.find((f) => f.startsWith('slope:')) ?? null
}

/**
 * Inverts `evaluateSurface(host, feature, u, v).position + offset * normal = hostPoint`
 * on a roof slope. Exact in one step for all planar slopes, and refined via 2D Newton
 * for curved (barrel/conical) slopes.
 */
function invertRoofSlopeSurfaceBinding(
  host: RoofSegmentNode,
  feature: string,
  hostPoint: Vec3,
  yChanged: boolean,
  prevOffset: number,
  get: (id: string) => AnyNode | undefined,
): { u: number; v: number; offset: number } {
  const evalResidual = (u: number, v: number) => {
    const f = evaluateSurface(host, feature, u, v, get)
    const n = f.axes[1]
    const offset = yChanged ? dot(subtract(hostPoint, f.position), n) : prevOffset
    return {
      offset,
      rx: f.position[0] + offset * n[0] - hostPoint[0],
      rz: f.position[2] + offset * n[2] - hostPoint[2],
      n,
    }
  }

  const initial = evalResidual(hostPoint[0], hostPoint[2])
  let u = hostPoint[0] - initial.offset * initial.n[0]
  let v = hostPoint[2] - initial.offset * initial.n[2]
  let offset = initial.offset

  if (host.roofType !== 'barrel' && host.roofType !== 'conical') {
    return { u, v, offset }
  }

  const eps = 1e-4
  for (let i = 0; i < 12; i++) {
    const cur = evalResidual(u, v)
    offset = cur.offset
    if (Math.hypot(cur.rx, cur.rz) < 1e-10) break
    const du = evalResidual(u + eps, v)
    const dv = evalResidual(u, v + eps)
    const j00 = (du.rx - cur.rx) / eps
    const j01 = (dv.rx - cur.rx) / eps
    const j10 = (du.rz - cur.rz) / eps
    const j11 = (dv.rz - cur.rz) / eps
    const det = j00 * j11 - j01 * j10
    if (Math.abs(det) < 1e-12) {
      u -= cur.rx
      v -= cur.rz
    } else {
      u -= (j11 * cur.rx - j01 * cur.rz) / det
      v -= (-j10 * cur.rx + j00 * cur.rz) / det
    }
  }
  return { u, v, offset: evalResidual(u, v).offset }
}

/**
 * Shared inspector derivation for surface-bound roof vents (box, eyebrow, turbine, cupola).
 * Clamps plan/Y bounds to the host segment, rebinds across ridge/hip boundaries, inverts the
 * complete offset surface pose, and returns the exact resolved pose for both preview and commit.
 */
export function deriveRoofVentPositionPatch<N extends RoofVentParametricNode>(
  next: N,
  patch: Partial<N>,
  previous?: N,
  nodes: Readonly<Record<string, AnyNode | undefined>> = {},
): Partial<N> {
  const prev = previous ?? next
  const out: Partial<N> = {}

  let effectiveSurfaceRotation = prev.surfaceRotation ?? 0
  if ('rotation' in patch && prev.surfaceBinding?.pose === 'normal') {
    effectiveSurfaceRotation =
      (prev.surfaceRotation ?? 0) + ((next.rotation ?? 0) - (prev.rotation ?? 0))
    out.surfaceRotation = effectiveSurfaceRotation
  }

  if ('position' in patch) {
    const hostId = prev.surfaceBinding?.target ?? next.roofSegmentId ?? next.parentId ?? undefined
    const host = hostId ? nodes[hostId] : undefined
    let position: Vec3 = [next.position[0] ?? 0, next.position[1] ?? 0, next.position[2] ?? 0]
    if (host?.type === 'roof-segment') {
      const halfW = Math.round(((host.width ?? 10) / 2) * 100) / 100
      const halfD = Math.round(((host.depth ?? 10) / 2) * 100) / 100
      const prevY = prev.position[1] ?? 0
      const minY = Math.min(0, prevY - 0.5)
      const maxY = Math.max((host.wallHeight ?? 3) + getActiveRoofHeight(host) + 2, prevY + 0.1)
      position = [
        clampToRange(position[0], -halfW, halfW),
        clampToRange(position[1], minY, maxY),
        clampToRange(position[2], -halfD, halfD),
      ]
      out.position = position
    }

    if (prev.surfaceBinding) {
      const bindingHost = nodes[prev.surfaceBinding.target]
      if (bindingHost) {
        const get = (id: string) => nodes[id]
        const hostPoint = toHostLocalPoint(position, prev.parentId, bindingHost.id, nodes)
        const yChanged = Math.abs(position[1] - (prev.position[1] ?? 0)) > 1e-6

        const isRoofSlope =
          bindingHost.type === 'roof-segment' && prev.surfaceBinding.feature.startsWith('slope:')
        const feature = isRoofSlope
          ? selectRoofSlopeFeature(bindingHost, hostPoint, prev.surfaceBinding.feature, get)
          : surfaceFeatures(bindingHost, get).includes(prev.surfaceBinding.feature)
            ? prev.surfaceBinding.feature
            : null

        if (feature) {
          const coords =
            bindingHost.type === 'roof-segment' && feature.startsWith('slope:')
              ? invertRoofSlopeSurfaceBinding(
                  bindingHost,
                  feature,
                  hostPoint,
                  yChanged,
                  prev.surfaceBinding.offset,
                  get,
                )
              : (() => {
                  const c = surfaceCoordinates(bindingHost, feature, hostPoint, get)
                  return {
                    u: c.u,
                    v: c.v,
                    offset: yChanged ? c.offset : prev.surfaceBinding.offset,
                  }
                })()

          const nextBinding: SurfaceBinding = {
            ...prev.surfaceBinding,
            feature,
            u: coords.u,
            v: coords.v,
            offset: coords.offset,
          }
          const resolved = resolveNodeSurfacePose(
            { ...prev, ...out, surfaceBinding: nextBinding } as AnyNode,
            nextBinding,
            prev.parentId,
            nodes as Readonly<Record<string, AnyNode>>,
            effectiveSurfaceRotation,
          )
          out.surfaceBinding = nextBinding
          out.position = resolved.position
          if (typeof resolved.rotation === 'number') {
            out.rotation = resolved.rotation
          }
        }
      }
    }
  } else if ('rotation' in patch && prev.surfaceBinding?.pose === 'normal') {
    const bindingHost = nodes[prev.surfaceBinding.target]
    if (
      bindingHost &&
      surfaceFeatures(bindingHost, (id) => nodes[id]).includes(prev.surfaceBinding.feature)
    ) {
      const resolved = resolveNodeSurfacePose(
        prev,
        prev.surfaceBinding,
        prev.parentId,
        nodes as Readonly<Record<string, AnyNode>>,
        effectiveSurfaceRotation,
      )
      if (typeof resolved.rotation === 'number') {
        out.rotation = resolved.rotation
      }
    }
  }

  return out
}

function isVisibleField<N>(field: ParamField<N>, node: N): boolean {
  const { visibleIf, appliesTo } = field as {
    visibleIf?: (n: N) => boolean
    appliesTo?: (n: N) => boolean
  }
  return (visibleIf?.(node) ?? true) && (appliesTo?.(node) ?? true)
}

/**
 * Builds a complete `ParametricDescriptor` for roof vents that shares one derivation
 * between multi-select (`derive`), live slider drag preview (`target.preview`), and
 * one-undo commits (`target.commit`).
 */
export function createRoofVentParametricDescriptor<N extends RoofVentParametricNode>(
  groups: ParamGroup<N>[],
): ParametricDescriptor<N> {
  const continuousKeys = new Set<string>()
  for (const group of groups) {
    for (const field of group.fields) {
      if (field.kind === 'number' || field.kind === 'vec3') {
        continuousKeys.add(String(field.key))
      }
    }
  }

  const derive: NonNullable<ParametricDescriptor<N>['derive']> = (
    next,
    patch,
    previous,
    nodes = {},
  ) => deriveRoofVentPositionPatch(next, patch, previous, nodes)

  const target: ParametricTarget<N> = {
    groups: (node) =>
      groups
        .map((group) => ({
          ...group,
          fields: group.fields.filter((field) => isVisibleField(field, node)),
        }))
        .filter((group) => group.fields.length > 0) as ParamGroup<ParamValues>[],
    value: (node, key) => (node as Record<string, unknown>)[key],
    preview: (node, patch, { sceneApi }) => {
      if (!Object.keys(patch).some((key) => continuousKeys.has(key))) return null
      const next = { ...node, ...patch } as N
      const derived = derive(next, patch as Partial<N>, node, sceneApi.nodes())
      return { ...(patch as Partial<N>), ...derived }
    },
    commit: (node, patch, { sceneApi }) => {
      const next = { ...node, ...patch } as N
      const derived = derive(next, patch as Partial<N>, node, sceneApi.nodes())
      sceneApi.update(node.id, { ...(patch as Partial<N>), ...derived } as Partial<AnyNode>)
    },
  }

  return { groups, derive, target }
}
