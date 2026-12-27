import { normalizeIncomingNode } from '../ingress/normalize-scene'
import {
  elementContracts,
  resolveElementTransform,
  validateElementSurfaceFrame,
} from '../lib/element-transform'
import { placementIndex } from '../lib/placement-table'
import { hostContainer, readElementType, resolveElementHost } from '../registry/element-host'
import { generateId } from '../schema/base'
import { isNativeConstruction } from '../schema/element-base-kinds'
import type { BimClass } from '../schema/element-classes'
import {
  bimClassOf,
  elementTypeFor,
  isElementNode,
  isGeneralElement,
} from '../schema/element-classes'
import type { ElementLike } from '../schema/nodes/element'
import {
  type AssemblyPartSpec,
  type ElementAddress,
  type ElementContracts,
  type ElementNodeId,
  type ElementShapeSource,
  type ElementTypeId,
  ElementTypeNode,
  type HostedByRef,
  type ParamSpec,
  type ParamValue,
  PlacementGenerator,
  PlacementRow,
  PlacementTable,
  type Pose6,
  type Vec3,
} from '../schema/nodes/element'
import type { Provenance } from '../schema/provenance'
import type { AnyNode, AnyNodeId, PartKey } from '../schema/types'
import type { SceneDocument } from './scene-document'
import type { CommitMeta, DocumentCommit, DocumentReader, DocumentTx } from './types'

export type HostedPolicy = 'error' | 'delete-hosted' | 'detach-host'

type BuildUp = Pick<ElementTypeNode, 'layerSet' | 'profileSet'>
export type BuildUpPatch = { [K in keyof BuildUp]?: BuildUp[K] | null }

export type DefineElementTypeInput = BuildUp & {
  id?: ElementTypeId
  name?: string
  bimClass: BimClass
  predefinedType?: string
  shape: ElementTypeNode['shapeSource']
  paramSchema?: readonly ParamSpec[]
  params?: Readonly<Record<string, ParamValue>>
  slots?: Readonly<Record<string, string>>
  contracts?: ElementContracts
  parts?: readonly AssemblyPartSpec[]
  visible?: boolean
  metadata?: Record<string, unknown>
  provenance?: Provenance
}

export type UpdateElementTypePatch = BuildUpPatch & {
  name?: string | null
  bimClass?: BimClass
  predefinedType?: string | null
  shape?: ElementTypeNode['shapeSource']
  paramSchema?: readonly ParamSpec[]
  params?: Readonly<Record<string, ParamValue | null>>
  slots?: Readonly<Record<string, string | null>>
  contracts?: ElementContracts | null
  parts?: readonly AssemblyPartSpec[] | null
  visible?: boolean
  metadata?: Record<string, unknown>
  provenance?: Provenance | null
}

export type PlaceElementInput = BuildUp & {
  id?: ElementNodeId
  name?: string
  bimClass?: BimClass
  predefinedType?: string
  containedIn?: AnyNodeId | null
  partOf?: { assemblyId: ElementNodeId; partId: string }
  hostedBy?: HostedByRef
  supportedBy?: { nodeId: AnyNodeId | 'ground'; surfaceId?: string; offset?: number }
  typeId?: ElementTypeId
  shape?: ElementShapeSource
  position?: Vec3
  rotation?: Vec3
  params?: Readonly<Record<string, ParamValue>>
  slots?: Readonly<Record<string, string>>
  contracts?: ElementContracts
  visible?: boolean
  metadata?: Record<string, unknown>
  provenance?: Provenance
}

export type ExplicitPlacementInput = {
  placementId?: string
  slotKey?: string
  name?: string
  nameMode?: 'generated' | 'custom'
  pose: Pose6
  poseMode?: 'generated' | 'offset'
  poseDelta?: Pose6
  paramOverrides?: Readonly<Record<string, ParamValue>>
  slotOverrides?: Readonly<Record<string, string>>
  partOverrides?: PlacementRow['partOverrides']
  detachedParts?: readonly string[]
  suppressed?: boolean
}

export type PlaceElementSetInput = PlaceElementInput & {
  generator: PlacementGenerator
  rows?: readonly ExplicitPlacementInput[]
}

export type SetRepetitionOptions = {
  hostedPolicy?: HostedPolicy
  rows?: readonly ExplicitPlacementInput[]
  meta?: Partial<CommitMeta>
}

export type SetRepetitionResult = {
  node: ElementLike
  removedPlacementIds: string[]
  deletedHostedIds: ElementNodeId[]
  detachedHostedIds: ElementNodeId[]
  commit: DocumentCommit | null
}

export type PlacementOverride = {
  name?: string | null
  pose?: Pose6
  poseDelta?: Pose6 | null
  paramOverrides?: Readonly<Record<string, ParamValue | null>>
  slotOverrides?: Readonly<Record<string, string | null>>
}

export type OverridePlacementResult = {
  node: ElementLike
  row: PlacementRow
  commit: DocumentCommit | null
}

export type DetachPartOptions = {
  id?: ElementNodeId
  name?: string
  meta?: Partial<CommitMeta>
}

export type DetachPartResult = {
  node: ElementLike
  sourceId: ElementNodeId
  reanchoredOpeningIds: ElementNodeId[]
  commit: DocumentCommit | null
}

export type CutOpeningInput = {
  id?: ElementNodeId
  name?: string
  bimClass?: BimClass
  predefinedType?: string
  hostId: ElementNodeId
  hostPlacementId?: string
  surfaceId: string
  cutMode?: HostedByRef['cutMode']
  depth?: number
  taper?: number
  partKey?: PartKey
  position?: Vec3
  rotation?: Vec3
  typeId?: ElementTypeId
  shape?: ElementShapeSource
  params?: Readonly<Record<string, ParamValue>>
  slots?: Readonly<Record<string, string>>
  supportedBy?: { nodeId: AnyNodeId | 'ground'; surfaceId?: string; offset?: number }
  partOf?: { assemblyId: ElementNodeId; partId: string }
  visible?: boolean
  metadata?: Record<string, unknown>
  provenance?: Provenance
}

export type ElementOpResult<T extends ElementLike | ElementTypeNode> = {
  node: T
  commit: DocumentCommit | null
}

type GeneratedSlot = {
  slotKey: string
  basePose: Pose6
  defaultName: string
}

type ReconcileTarget = {
  slotKey?: string
  requestedPlacementId?: string
  basePose: Pose6
  defaultName?: string
  nameMode?: 'generated' | 'custom'
  poseMode?: 'generated' | 'offset'
  poseDelta?: Pose6
  paramOverrides?: Readonly<Record<string, ParamValue>>
  slotOverrides?: Readonly<Record<string, string>>
  partOverrides?: PlacementRow['partOverrides']
  detachedParts?: readonly string[]
  suppressed?: boolean
  fallbackIdSeed: string
}

/**
 * Single partKey convention for composite assembly openings:
 * `${partId}/${role}/${station}` where segment 0 is the assembly `partId`.
 */
function assemblyPartIdFromPartKey(partKey: PartKey | undefined): string | undefined {
  if (!partKey) return undefined
  const segments = partKey.split('/')
  if (segments.length < 3 || segments.some((segment) => segment.length === 0)) return undefined
  return segments[0]
}

type NameVars = {
  i?: number
  n?: number
  r?: number
  c?: number
  slotKey?: string
  partId?: string
  parent?: string
}

type SurfaceFrame = NonNullable<ElementContracts['hostsOpening']>[number]['frame']

const PROBE_NODE_ID = 'element___frame_probe__' as ElementNodeId

function commitMeta(label: string, meta?: Partial<CommitMeta>): CommitMeta {
  return {
    origin: meta?.origin ?? 'local',
    history: meta?.history ?? 'record',
    label: meta?.label ?? label,
    ...(meta?.author !== undefined ? { author: meta.author } : {}),
  }
}

function cleanZero(value: number): number {
  return value === 0 ? 0 : value
}

function cleanTrig(value: number): number {
  return Math.abs(value) < 1e-15 ? 0 : value
}

function cleanVec3(vec: readonly [number, number, number]): Vec3 {
  return [cleanZero(vec[0]), cleanZero(vec[1]), cleanZero(vec[2])]
}

function cleanPose6(pose: readonly [number, number, number, number, number, number]): Pose6 {
  return [
    cleanZero(pose[0]),
    cleanZero(pose[1]),
    cleanZero(pose[2]),
    cleanZero(pose[3]),
    cleanZero(pose[4]),
    cleanZero(pose[5]),
  ]
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return out as T
}

function assertNoForbiddenFields(input: Record<string, unknown>, isType: boolean): void {
  if ('scale' in input) throw new Error('Element transforms do not support scale')
  if (isType && 'children' in input)
    throw new Error('Element types cannot contain spatial children')
  if (isType && 'parentId' in input && input.parentId !== null)
    throw new Error('Element types must remain root nodes')
}

function validateParamSchema(paramSchema: readonly ParamSpec[]): void {
  const ids = new Set<string>()
  for (const spec of paramSchema) {
    if (ids.has(spec.id)) throw new Error(`Duplicate parameter id: ${spec.id}`)
    ids.add(spec.id)
    if (spec.kind === 'number') {
      if (typeof spec.default !== 'number' || !Number.isFinite(spec.default))
        throw new Error(`Invalid number default for parameter: ${spec.id}`)
    } else if (spec.kind === 'boolean') {
      if (typeof spec.default !== 'boolean')
        throw new Error(`Invalid boolean default for parameter: ${spec.id}`)
    } else if (spec.kind === 'string') {
      if (typeof spec.default !== 'string')
        throw new Error(`Invalid string default for parameter: ${spec.id}`)
    } else if (spec.kind === 'enum') {
      if (
        typeof spec.default !== 'string' ||
        (spec.options && !spec.options.includes(spec.default))
      )
        throw new Error(`Invalid enum default for parameter: ${spec.id}`)
    }
  }
}

function poseMatrix(position: readonly number[], rotation: readonly number[]): Float64Array {
  const [x = 0, y = 0, z = 0] = rotation
  const a = Math.cos(x)
  const b = Math.sin(x)
  const c = Math.cos(y)
  const d = Math.sin(y)
  const e = Math.cos(z)
  const f = Math.sin(z)
  return new Float64Array([
    c * e,
    a * f + b * e * d,
    b * f - a * e * d,
    0,
    -c * f,
    a * e - b * f * d,
    b * e + a * f * d,
    0,
    d,
    -b * c,
    a * c,
    0,
    position[0]!,
    position[1]!,
    position[2]!,
    1,
  ])
}

function fromPose(pose: Pose6): Float64Array {
  return poseMatrix([pose[0], pose[1], pose[2]], [pose[3], pose[4], pose[5]])
}

function composeMatrix(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(16)
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row]! * b[col * 4 + k]!
      out[col * 4 + row] = sum
    }
  }
  return out
}

function invertRigidMatrix(m: Float64Array): Float64Array {
  const tx = m[12]!
  const ty = m[13]!
  const tz = m[14]!
  return new Float64Array([
    m[0]!,
    m[4]!,
    m[8]!,
    0,
    m[1]!,
    m[5]!,
    m[9]!,
    0,
    m[2]!,
    m[6]!,
    m[10]!,
    0,
    -(m[0]! * tx + m[1]! * ty + m[2]! * tz),
    -(m[4]! * tx + m[5]! * ty + m[6]! * tz),
    -(m[8]! * tx + m[9]! * ty + m[10]! * tz),
    1,
  ])
}

function matrixToPose(m: Float64Array): Pose6 {
  const m11 = m[0]!
  const m12 = m[4]!
  const m22 = m[5]!
  const m32 = m[6]!
  const m13 = m[8]!
  const m23 = m[9]!
  const m33 = m[10]!
  // Derive cos(ry) directly from the orthogonal matrix entries so near-gimbal pitch preserves
  // float64 precision and only enters the singular branch at true singularity.
  const cosY = 0.5 * (Math.hypot(m11, m12) + Math.hypot(m23, m33))
  const ry = Math.atan2(m13, cosY)
  let rx: number
  let rz: number
  if (cosY > 1e-12) {
    if (cosY >= 1e-4) {
      rx = Math.atan2(cleanTrig(-m23), cleanTrig(m33))
      rz = Math.atan2(cleanTrig(-m12), cleanTrig(m11))
    } else {
      rx = Math.atan2(-m23, m33)
      rz = Math.atan2(-m12, m11)
      const sign = m13 >= 0 ? 1 : -1
      const diff = sign - m13
      const sum = Math.atan2(
        m32 + diff * Math.cos(rx) * Math.sin(rz),
        m22 - diff * Math.sin(rx) * Math.sin(rz),
      )
      const residual = sum - (rx + sign * rz)
      const halfErr = Math.atan2(Math.sin(residual), Math.cos(residual)) * 0.5
      rx = Math.atan2(Math.sin(rx + halfErr), Math.cos(rx + halfErr))
      rz = Math.atan2(Math.sin(rz + sign * halfErr), Math.cos(rz + sign * halfErr))
    }
  } else {
    rx = Math.atan2(cleanTrig(m32), cleanTrig(m22))
    rz = 0
  }
  return [
    cleanTrig(m[12]!),
    cleanTrig(m[13]!),
    cleanTrig(m[14]!),
    cleanTrig(rx),
    cleanTrig(ry),
    cleanTrig(rz),
  ]
}

function composePose6(a: Pose6, b: Pose6): Pose6 {
  return matrixToPose(composeMatrix(fromPose(a), fromPose(b)))
}

function invertPose6(a: Pose6): Pose6 {
  return matrixToPose(invertRigidMatrix(fromPose(a)))
}

function surfaceMatrix(frame: SurfaceFrame): Float64Array {
  validateElementSurfaceFrame(frame)
  const { origin: o, uAxis: u, normal: n } = frame
  const v: Vec3 = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]]
  return new Float64Array([...u, 0, ...v, 0, ...n, 0, ...o, 1])
}

/** Resolve any ancestor/container world frame through `resolveElementTransform`. */
function ancestorWorldMatrix(doc: SceneDocument, ancestorId: AnyNodeId | null): Float64Array {
  if (ancestorId === null) return poseMatrix([0, 0, 0], [0, 0, 0])
  const probe = {
    id: PROBE_NODE_ID,
    object: 'node',
    type: 'element',
    bimClass: 'building-element-proxy',
    parentId: ancestorId,
    containedIn: null,
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    params: {},
    slots: {},
    children: [],
  } as unknown as ElementLike
  return resolveElementTransform(
    {
      get: (id) => (id === PROBE_NODE_ID ? probe : doc.get(id)),
      query: (predicate) => doc.query(predicate),
      view: () => doc.view(),
    },
    { nodeId: PROBE_NODE_ID },
  )
}

function relativePose(
  doc: SceneDocument,
  worldTarget: Float64Array,
  parentId: AnyNodeId | null,
): { position: Vec3; rotation: Vec3 } {
  const local = composeMatrix(invertRigidMatrix(ancestorWorldMatrix(doc, parentId)), worldTarget)
  const pose = matrixToPose(local)
  return {
    position: [pose[0], pose[1], pose[2]],
    rotation: [pose[3], pose[4], pose[5]],
  }
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

export function formatNamePattern(pattern: string, vars: NameVars): string {
  if (!pattern.includes('{')) return pattern
  return pattern.replace(
    /\{([a-zA-Z]+)(?::0(\d+))?\}/g,
    (match, token: string, widthRaw?: string) => {
      const width = widthRaw ? Number.parseInt(widthRaw, 10) : 0
      const fmt = (value: number | undefined) => {
        if (value === undefined) return match
        return width > 0 ? pad(value, width) : String(value)
      }
      switch (token) {
        case 'i':
          return fmt(vars.i)
        case 'n':
        case 'bay':
          return fmt(vars.n)
        case 'nn':
          return vars.n !== undefined ? pad(vars.n, Math.max(2, width)) : match
        case 'r':
          return fmt(vars.r)
        case 'row':
          return fmt(vars.r !== undefined ? vars.r + 1 : undefined)
        case 'rr':
          return vars.r !== undefined ? pad(vars.r + 1, Math.max(2, width)) : match
        case 'c':
          return fmt(vars.c)
        case 'col':
          return fmt(vars.c !== undefined ? vars.c + 1 : undefined)
        case 'cc':
          return vars.c !== undefined ? pad(vars.c + 1, Math.max(2, width)) : match
        case 'slotKey':
          return vars.slotKey ?? match
        case 'partId':
          return vars.partId ?? match
        case 'parent':
          return vars.parent ?? match
        default:
          return match
      }
    },
  )
}

export function varsFromSlotKey(slotKey: string | undefined): NameVars {
  if (!slotKey) return {}
  const linear = /^i:(\d+)$/.exec(slotKey)
  if (linear) {
    const i = Number.parseInt(linear[1]!, 10)
    return { i, n: i + 1, slotKey }
  }
  const bay = /^bay:(\d+)$/.exec(slotKey)
  if (bay) {
    const i = Number.parseInt(bay[1]!, 10)
    return { i, n: i + 1, slotKey }
  }
  const grid = /^r:(\d+):c:(\d+)$/.exec(slotKey)
  if (grid) {
    const r = Number.parseInt(grid[1]!, 10)
    const c = Number.parseInt(grid[2]!, 10)
    return { r, c, slotKey }
  }
  return { slotKey }
}

function generatePlacementSlots(
  generator: PlacementGenerator,
  onlySlotKey?: string,
): GeneratedSlot[] {
  const parsed = PlacementGenerator.parse(generator)
  const requested = onlySlotKey === undefined ? undefined : varsFromSlotKey(onlySlotKey)
  if (parsed.kind === 'explicit') return []
  if (parsed.kind === 'linear') {
    const [ax, ay, az] = parsed.axis
    const len = Math.hypot(ax, ay, az)
    if (!Number.isFinite(len) || len <= 1e-12)
      throw new Error('Linear placement generator axis must be non-zero')
    const hasPitch = parsed.pitch !== undefined
    const hasSpan = parsed.span !== undefined
    if (hasPitch === hasSpan)
      throw new Error('Linear placement generator requires exactly one of pitch or span')
    if (hasPitch && !Number.isFinite(parsed.pitch!))
      throw new Error('Linear placement generator pitch must be finite')
    if (hasSpan && !Number.isFinite(parsed.span!))
      throw new Error('Linear placement generator span must be finite')
    const dir: Vec3 = [ax / len, ay / len, az / len]
    const step = hasPitch ? parsed.pitch! : parsed.count > 1 ? parsed.span! / (parsed.count - 1) : 0
    const slots: GeneratedSlot[] = []
    if (requested && (!onlySlotKey!.startsWith('i:') || requested.i === undefined)) return []
    for (
      let k = requested?.i ?? 0;
      k < Math.min(parsed.count, requested ? requested.i! + 1 : parsed.count);
      k++
    ) {
      const offset =
        parsed.align === 'start'
          ? k * step
          : parsed.align === 'end'
            ? (k - (parsed.count - 1)) * step
            : (k - (parsed.count - 1) / 2) * step
      const slotKey = `i:${k}`
      slots.push({
        slotKey,
        basePose: [
          cleanTrig(dir[0] * offset),
          cleanTrig(dir[1] * offset),
          cleanTrig(dir[2] * offset),
          0,
          0,
          0,
        ],
        defaultName: formatNamePattern(parsed.namePattern, { i: k, n: k + 1, slotKey }),
      })
    }
    return slots
  }
  if (parsed.kind === 'grid') {
    if (!Number.isFinite(parsed.pitchX) || !Number.isFinite(parsed.pitchZ))
      throw new Error('Grid placement generator pitch values must be finite')
    const slots: GeneratedSlot[] = []
    if (requested && (requested.r === undefined || requested.c === undefined)) return []
    for (
      let r = requested?.r ?? 0;
      r < Math.min(parsed.countZ, requested ? requested.r! + 1 : parsed.countZ);
      r++
    ) {
      for (
        let c = requested?.c ?? 0;
        c < Math.min(parsed.countX, requested ? requested.c! + 1 : parsed.countX);
        c++
      ) {
        const index = r * parsed.countX + c
        const x =
          parsed.align === 'center'
            ? (c - (parsed.countX - 1) / 2) * parsed.pitchX
            : c * parsed.pitchX
        const z =
          parsed.align === 'center'
            ? (r - (parsed.countZ - 1) / 2) * parsed.pitchZ
            : r * parsed.pitchZ
        const slotKey = `r:${r}:c:${c}`
        slots.push({
          slotKey,
          basePose: [cleanTrig(x), 0, cleanTrig(z), 0, 0, 0],
          defaultName: formatNamePattern(parsed.namePattern, {
            i: index,
            n: index + 1,
            r,
            c,
            slotKey,
          }),
        })
      }
    }
    return slots
  }
  // ellipse
  if (
    !Number.isFinite(parsed.rx) ||
    !Number.isFinite(parsed.rz) ||
    !Number.isFinite(parsed.startAngle) ||
    !Number.isFinite(parsed.sweep)
  )
    throw new Error('Ellipse placement generator dimensions and angles must be finite')
  const sign = parsed.faceOutward ? 1 : -1
  const slots: GeneratedSlot[] = []
  if (requested && (!onlySlotKey!.startsWith('bay:') || requested.i === undefined)) return []
  for (
    let k = requested?.i ?? 0;
    k < Math.min(parsed.count, requested ? requested.i! + 1 : parsed.count);
    k++
  ) {
    const theta = parsed.startAngle + (k * parsed.sweep) / parsed.count
    const x = parsed.rx * Math.cos(theta)
    const z = parsed.rz * Math.sin(theta)
    const nx = cleanTrig(sign * parsed.rz * Math.cos(theta))
    const nz = cleanTrig(sign * parsed.rx * Math.sin(theta))
    const ry = Math.atan2(nx, nz)
    const slotKey = `bay:${k}`
    slots.push({
      slotKey,
      basePose: [cleanTrig(x), 0, cleanTrig(z), 0, cleanTrig(ry), 0],
      defaultName: formatNamePattern(parsed.namePattern, { i: k, n: k + 1, slotKey }),
    })
  }
  return slots
}

function deterministicPlacementId(slotKey: string, used: Set<string>): string {
  const base = `pl_${slotKey.replace(/[^a-zA-Z0-9_-]+/g, '_')}`
  let candidate = base
  let suffix = 1
  while (used.has(candidate)) {
    candidate = `${base}_${suffix++}`
  }
  used.add(candidate)
  return candidate
}

function isCustomRowName(row: PlacementRow, defaultName?: string): boolean {
  if (row.nameMode === 'custom') return true
  if (row.nameMode === 'generated') return false
  return row.name !== undefined && defaultName !== undefined && row.name !== defaultName
}

function rowHasOverridesOrTombstones(row: PlacementRow, defaultName?: string): boolean {
  if (row.suppressed) return true
  if (row.detachedParts && row.detachedParts.length > 0) return true
  if (row.poseMode === 'offset' || row.poseDelta !== undefined) return true
  if (row.paramOverrides && Object.keys(row.paramOverrides).length > 0) return true
  if (row.slotOverrides && Object.keys(row.slotOverrides).length > 0) return true
  if (row.partOverrides && Object.keys(row.partOverrides).length > 0) return true
  if (isCustomRowName(row, defaultName)) return true
  return false
}

function cleanRow(row: PlacementRow): PlacementRow {
  const out: Record<string, unknown> = {
    placementId: row.placementId,
    pose: cleanPose6(row.pose),
  }
  if (row.slotKey !== undefined) out.slotKey = row.slotKey
  if (row.name !== undefined) out.name = row.name
  if (row.nameMode !== undefined) out.nameMode = row.nameMode
  if (row.poseMode !== undefined) out.poseMode = row.poseMode
  if (row.poseDelta !== undefined) out.poseDelta = cleanPose6(row.poseDelta)
  if (row.paramOverrides && Object.keys(row.paramOverrides).length > 0)
    out.paramOverrides = { ...row.paramOverrides }
  if (row.slotOverrides && Object.keys(row.slotOverrides).length > 0)
    out.slotOverrides = { ...row.slotOverrides }
  if (row.partOverrides && Object.keys(row.partOverrides).length > 0) {
    const cleanedParts: NonNullable<PlacementRow['partOverrides']> = {}
    for (const [partId, entry] of Object.entries(row.partOverrides)) {
      const cleanedEntry: NonNullable<PlacementRow['partOverrides']>[string] = {}
      if (entry.paramOverrides && Object.keys(entry.paramOverrides).length > 0)
        cleanedEntry.paramOverrides = { ...entry.paramOverrides }
      if (entry.slotOverrides && Object.keys(entry.slotOverrides).length > 0)
        cleanedEntry.slotOverrides = { ...entry.slotOverrides }
      if (entry.poseDelta !== undefined) cleanedEntry.poseDelta = cleanPose6(entry.poseDelta)
      if (Object.keys(cleanedEntry).length > 0) cleanedParts[partId] = cleanedEntry
    }
    if (Object.keys(cleanedParts).length > 0) out.partOverrides = cleanedParts
  }
  if (row.detachedParts && row.detachedParts.length > 0) out.detachedParts = [...row.detachedParts]
  if (row.suppressed) out.suppressed = true
  return PlacementRow.parse(out)
}

function mergePartOverrides(
  base: PlacementRow['partOverrides'],
  override: PlacementRow['partOverrides'],
): PlacementRow['partOverrides'] {
  if (!base && !override) return undefined
  const out: NonNullable<PlacementRow['partOverrides']> = {}
  const keys = new Set([...Object.keys(base ?? {}), ...Object.keys(override ?? {})])
  for (const partId of keys) {
    const b = base?.[partId]
    const o = override?.[partId]
    const paramOverrides =
      b?.paramOverrides || o?.paramOverrides
        ? { ...(b?.paramOverrides ?? {}), ...(o?.paramOverrides ?? {}) }
        : undefined
    const slotOverrides =
      b?.slotOverrides || o?.slotOverrides
        ? { ...(b?.slotOverrides ?? {}), ...(o?.slotOverrides ?? {}) }
        : undefined
    const poseDelta = o?.poseDelta ?? b?.poseDelta
    const entry: NonNullable<PlacementRow['partOverrides']>[string] = {}
    if (paramOverrides && Object.keys(paramOverrides).length > 0)
      entry.paramOverrides = paramOverrides
    if (slotOverrides && Object.keys(slotOverrides).length > 0) entry.slotOverrides = slotOverrides
    if (poseDelta !== undefined) entry.poseDelta = cleanPose6(poseDelta)
    if (Object.keys(entry).length > 0) out[partId] = entry
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function targetsFromExplicitInputs(inputs: readonly ExplicitPlacementInput[]): ReconcileTarget[] {
  return inputs.map((input, index) => ({
    slotKey: input.slotKey,
    requestedPlacementId: input.placementId,
    basePose: cleanPose6(input.pose),
    defaultName: input.name,
    nameMode: input.nameMode,
    poseMode: input.poseMode,
    poseDelta: input.poseDelta ? cleanPose6(input.poseDelta) : undefined,
    paramOverrides: input.paramOverrides,
    slotOverrides: input.slotOverrides,
    partOverrides: input.partOverrides,
    detachedParts: input.detachedParts,
    suppressed: input.suppressed,
    fallbackIdSeed: input.slotKey ?? String(index),
  }))
}

function targetsFromGenerator(generator: PlacementGenerator): ReconcileTarget[] {
  return generatePlacementSlots(generator).map((slot) => ({
    slotKey: slot.slotKey,
    basePose: slot.basePose,
    defaultName: slot.defaultName !== '' ? slot.defaultName : undefined,
    poseMode: 'generated' as const,
    fallbackIdSeed: slot.slotKey,
  }))
}

function reconcilePlacementRows(
  prevRows: readonly PlacementRow[],
  nextRetained: Record<string, PlacementRow>,
  targets: readonly ReconcileTarget[],
  prevDefaultNames: ReadonlyMap<string, string>,
): { nextRows: PlacementRow[]; removedRows: PlacementRow[] } {
  const seenSlotKeys = new Set<string>()
  const seenRequestedIds = new Set<string>()
  for (const target of targets) {
    if (target.slotKey !== undefined) {
      if (seenSlotKeys.has(target.slotKey)) throw new Error('Duplicate placementId or slotKey')
      seenSlotKeys.add(target.slotKey)
    }
    if (target.requestedPlacementId !== undefined) {
      if (seenRequestedIds.has(target.requestedPlacementId))
        throw new Error('Duplicate placementId or slotKey')
      seenRequestedIds.add(target.requestedPlacementId)
    }
  }

  const existingBySlotKey = new Map<string, PlacementRow>()
  const existingById = new Map<string, PlacementRow>()
  for (const row of prevRows) {
    existingById.set(row.placementId, row)
    if (row.slotKey !== undefined) existingBySlotKey.set(row.slotKey, row)
  }

  const retainedSlotById = new Map<string, string>()
  for (const [slotKey, row] of Object.entries(nextRetained)) {
    retainedSlotById.set(row.placementId, slotKey)
  }

  type ReconcileMatch =
    | { kind: 'existing'; row: PlacementRow }
    | { kind: 'retained'; slotKey: string; row: PlacementRow }
    | { kind: 'new' }

  const matchedPrevIds = new Set<string>()
  const matchedRetainedSlotKeys = new Set<string>()
  const matches: ReconcileMatch[] = targets.map((target) => {
    let existing = target.slotKey !== undefined ? existingBySlotKey.get(target.slotKey) : undefined
    if (!existing && target.requestedPlacementId !== undefined) {
      const candidate = existingById.get(target.requestedPlacementId)
      if (candidate && (candidate.slotKey === undefined || candidate.slotKey === target.slotKey)) {
        existing = candidate
      }
    }
    if (existing && !matchedPrevIds.has(existing.placementId)) {
      matchedPrevIds.add(existing.placementId)
      return { kind: 'existing', row: existing }
    }

    let retainedKey =
      target.slotKey !== undefined && Object.hasOwn(nextRetained, target.slotKey)
        ? target.slotKey
        : undefined
    if (retainedKey === undefined && target.requestedPlacementId !== undefined) {
      const candidateKey = retainedSlotById.get(target.requestedPlacementId)
      if (
        candidateKey !== undefined &&
        (target.slotKey === undefined || candidateKey === target.slotKey)
      ) {
        retainedKey = candidateKey
      }
    }
    if (retainedKey !== undefined && !matchedRetainedSlotKeys.has(retainedKey)) {
      matchedRetainedSlotKeys.add(retainedKey)
      return { kind: 'retained', slotKey: retainedKey, row: nextRetained[retainedKey]! }
    }

    return { kind: 'new' }
  })

  for (const slotKey of matchedRetainedSlotKeys) {
    delete nextRetained[slotKey]
  }

  const removedRows = prevRows.filter((row) => !matchedPrevIds.has(row.placementId))

  // Reserve placementIds of active matches, explicit new IDs, and all retained rows (including newly
  // shrunk ones) so fresh deterministic IDs can never collide with retained placements.
  const usedPlacementIds = new Set<string>()
  for (let i = 0; i < targets.length; i++) {
    const match = matches[i]!
    if (match.kind !== 'new') {
      usedPlacementIds.add(match.row.placementId)
    } else if (targets[i]!.requestedPlacementId !== undefined) {
      usedPlacementIds.add(targets[i]!.requestedPlacementId!)
    }
  }
  for (const row of Object.values(nextRetained)) {
    usedPlacementIds.add(row.placementId)
  }
  for (const row of removedRows) {
    if (row.slotKey === undefined) continue
    const prevDefault = prevDefaultNames.get(row.slotKey)
    if (!rowHasOverridesOrTombstones(row, prevDefault)) continue
    const retainedRow =
      isCustomRowName(row, prevDefault) && row.nameMode !== 'custom'
        ? cleanRow({ ...row, nameMode: 'custom' })
        : cleanRow(row)
    nextRetained[row.slotKey] = retainedRow
    usedPlacementIds.add(retainedRow.placementId)
  }

  const nextRows = targets.map((target, index) => {
    const match = matches[index]!
    if (match.kind === 'new') {
      const placementId =
        target.requestedPlacementId ??
        deterministicPlacementId(target.fallbackIdSeed, usedPlacementIds)
      return cleanRow({
        placementId,
        ...(target.slotKey !== undefined ? { slotKey: target.slotKey } : {}),
        ...(target.defaultName !== undefined ? { name: target.defaultName } : {}),
        ...(target.nameMode !== undefined ? { nameMode: target.nameMode } : {}),
        pose: target.basePose,
        ...(target.poseMode !== undefined ? { poseMode: target.poseMode } : {}),
        ...(target.poseDelta !== undefined ? { poseDelta: target.poseDelta } : {}),
        ...(target.paramOverrides ? { paramOverrides: { ...target.paramOverrides } } : {}),
        ...(target.slotOverrides ? { slotOverrides: { ...target.slotOverrides } } : {}),
        ...(target.partOverrides ? { partOverrides: target.partOverrides } : {}),
        ...(target.detachedParts ? { detachedParts: [...target.detachedParts] } : {}),
        ...(target.suppressed ? { suppressed: true } : {}),
      })
    }

    const prior = match.row
    const prevDefault =
      match.kind === 'existing' && prior.slotKey !== undefined
        ? prevDefaultNames.get(prior.slotKey)
        : undefined
    const customName = isCustomRowName(prior, prevDefault)
    const name = customName ? prior.name : target.defaultName
    const nameMode = customName ? 'custom' : target.nameMode

    const targetBasePose =
      target.poseMode === 'offset' && target.poseDelta
        ? composePose6(target.basePose, invertPose6(target.poseDelta))
        : target.basePose
    let pose: Pose6
    let poseMode: PlacementRow['poseMode']
    let poseDelta: PlacementRow['poseDelta']
    if (prior.poseMode === 'offset' && prior.poseDelta) {
      pose = composePose6(targetBasePose, prior.poseDelta)
      poseMode = 'offset'
      poseDelta = prior.poseDelta
    } else if (target.poseMode === 'offset' && target.poseDelta) {
      pose = target.basePose
      poseMode = 'offset'
      poseDelta = target.poseDelta
    } else {
      pose = targetBasePose
      poseMode = target.poseMode
      poseDelta = undefined
    }

    const paramOverrides =
      target.paramOverrides || prior.paramOverrides
        ? { ...(target.paramOverrides ?? {}), ...(prior.paramOverrides ?? {}) }
        : undefined
    const slotOverrides =
      target.slotOverrides || prior.slotOverrides
        ? { ...(target.slotOverrides ?? {}), ...(prior.slotOverrides ?? {}) }
        : undefined
    const partOverrides = mergePartOverrides(target.partOverrides, prior.partOverrides)
    const detachedParts =
      target.detachedParts || prior.detachedParts
        ? [...new Set([...(prior.detachedParts ?? []), ...(target.detachedParts ?? [])])]
        : undefined
    const suppressed = prior.suppressed || target.suppressed ? true : undefined

    return cleanRow({
      placementId: prior.placementId,
      slotKey: target.slotKey ?? prior.slotKey,
      name,
      nameMode,
      pose,
      poseMode,
      poseDelta,
      paramOverrides,
      slotOverrides,
      partOverrides,
      detachedParts,
      suppressed,
    })
  })

  return { nextRows, removedRows }
}

function mergeRecord<T>(
  base: Readonly<Record<string, T>> | undefined,
  patch: Readonly<Record<string, T | null>>,
): Record<string, T> {
  const next: Record<string, T> = { ...(base ?? {}) }
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete next[k]
    else next[k] = v
  }
  return next
}

function resolveTypeNode(tx: DocumentReader, typeId: ElementTypeId): ElementTypeNode {
  const node = readElementType(tx, typeId)
  if (!node) throw new Error(`Missing element type: ${typeId}`)
  return node
}

function resolveElementNode(tx: DocumentTx, nodeId: ElementNodeId): ElementLike {
  const node = tx.get(nodeId)
  if (!isGeneralElement(node)) throw new Error(`Missing element: ${nodeId}`)
  return node
}

function resolveContainedIn(
  tx: DocumentTx,
  input: Pick<PlaceElementInput, 'containedIn' | 'hostedBy' | 'partOf'>,
): AnyNodeId | null {
  if (input.containedIn !== undefined) return input.containedIn
  if (input.hostedBy) {
    const get = (id: string) => tx.get(id)
    return hostContainer(resolveElementHost(get, input.hostedBy).host, get)
  }
  if (input.partOf) return resolveElementNode(tx, input.partOf.assemblyId).containedIn
  return null
}

function effectiveParamsForNode(
  type: ElementTypeNode | undefined,
  node: ElementLike,
  row?: PlacementRow,
): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {}
  if (type) {
    for (const spec of type.paramSchema) out[spec.id] = spec.default
    Object.assign(out, type.params)
  }
  Object.assign(out, node.params)
  if (row?.paramOverrides) Object.assign(out, row.paramOverrides)
  return out
}

function effectiveSlotsForNode(
  type: ElementTypeNode | undefined,
  node: ElementLike,
  row?: PlacementRow,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (type) Object.assign(out, type.slots)
  Object.assign(out, node.slots)
  if (row?.slotOverrides) Object.assign(out, row.slotOverrides)
  return out
}

function effectiveParamsForPart(
  assemblyType: ElementTypeNode,
  assemblyNode: ElementLike,
  row: PlacementRow,
  part: AssemblyPartSpec,
  partType: ElementTypeNode | undefined,
): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {}
  if (partType) {
    for (const spec of partType.paramSchema) out[spec.id] = spec.default
    Object.assign(out, partType.params)
  }
  const assemblyParams = effectiveParamsForNode(assemblyType, assemblyNode, row)
  for (const [partParam, assemblyParam] of Object.entries(part.paramBindings ?? {})) {
    if (Object.hasOwn(assemblyParams, assemblyParam))
      out[partParam] = assemblyParams[assemblyParam]!
  }
  const override = row.partOverrides?.[part.partId]?.paramOverrides
  if (override) Object.assign(out, override)
  return out
}

function effectiveSlotsForPart(
  assemblyType: ElementTypeNode,
  assemblyNode: ElementLike,
  row: PlacementRow,
  part: AssemblyPartSpec,
  partType: ElementTypeNode | undefined,
): Record<string, string> {
  const out: Record<string, string> = partType
    ? { ...partType.slots }
    : effectiveSlotsForNode(assemblyType, assemblyNode, row)
  const override = row.partOverrides?.[part.partId]?.slotOverrides
  if (override) Object.assign(out, override)
  return out
}

function parseElement(bimClass: BimClass, data: Record<string, unknown>): ElementLike {
  const type = elementTypeFor(bimClass)
  return normalizeIncomingNode({
    ...data,
    id: data.id ?? generateId(type),
    ...(type === bimClass ? { type } : { type, bimClass }),
  }) as ElementLike
}

function buildElementNode(
  tx: DocumentTx,
  input: PlaceElementInput,
  placements?: PlacementTable,
): ElementLike {
  assertNoForbiddenFields(input as Record<string, unknown>, false)
  const type = input.typeId ? resolveTypeNode(tx, input.typeId) : undefined
  const bimClass = input.bimClass ?? type?.bimClass
  if (!bimClass) throw new Error('Element requires bimClass or typeId')
  if (type && (isNativeConstruction(type) || (tx.elementBaseActive && type.bimClass !== bimClass)))
    throw new Error('Element type class or construction mismatch')
  const containedIn = resolveContainedIn(tx, input)
  const parentId = input.hostedBy?.hostId ?? input.partOf?.assemblyId ?? containedIn
  const candidate = stripUndefined({
    id: input.id,
    name: input.name,
    parentId,
    predefinedType: input.predefinedType,
    containedIn,
    partOf: input.partOf,
    hostedBy: input.hostedBy ? stripUndefined({ ...input.hostedBy }) : undefined,
    supportedBy: input.supportedBy ? stripUndefined({ ...input.supportedBy }) : undefined,
    typeId: input.typeId,
    layerSet: input.layerSet,
    profileSet: input.profileSet,
    shapeSource: input.shape,
    position: input.position ? cleanVec3(input.position) : [0, 0, 0],
    rotation: input.rotation ? cleanVec3(input.rotation) : [0, 0, 0],
    params: input.params ? { ...input.params } : {},
    slots: input.slots ? { ...input.slots } : {},
    contracts: input.contracts,
    placements,
    visible: input.visible,
    metadata: input.metadata,
    provenance: input.provenance,
  })
  return parseElement(bimClass, candidate)
}

function hostedChildrenForPlacements(
  tx: Pick<DocumentReader, 'byParent'>,
  hostId: ElementNodeId,
  placementIds: ReadonlySet<string>,
): ElementLike[] {
  if (placementIds.size === 0) return []
  const matches: ElementLike[] = []
  for (const child of tx.byParent(hostId)) {
    if (
      isGeneralElement(child) &&
      child.hostedBy?.hostId === hostId &&
      child.hostedBy.hostPlacementId !== undefined &&
      placementIds.has(child.hostedBy.hostPlacementId)
    ) {
      matches.push(child)
    }
  }
  return matches
}

function buildLineageProvenance(
  existing: Provenance | undefined,
  fromIds: readonly ElementNodeId[],
): Provenance {
  const unique = [...new Set(fromIds)]
  return {
    refs: existing?.refs ? [...existing.refs] : [],
    lineage: {
      op: 'make-independent',
      fromIds: unique,
    },
  }
}

export function defineElementType(
  doc: SceneDocument,
  input: DefineElementTypeInput,
  meta?: Partial<CommitMeta>,
): ElementOpResult<ElementTypeNode> {
  const { result, commit } = doc.transact(commitMeta('Define element type', meta), (tx) => {
    assertNoForbiddenFields(input as Record<string, unknown>, true)
    if (input.paramSchema) validateParamSchema(input.paramSchema)
    const candidate = stripUndefined({
      id: input.id,
      name: input.name,
      parentId: null,
      bimClass: input.bimClass,
      predefinedType: input.predefinedType,
      layerSet: input.layerSet,
      profileSet: input.profileSet,
      shapeSource: input.shape,
      paramSchema: input.paramSchema ? [...input.paramSchema] : [],
      params: input.params ? { ...input.params } : {},
      slots: input.slots ? { ...input.slots } : {},
      contracts: input.contracts,
      parts: input.parts ? input.parts.map((part) => stripUndefined({ ...part })) : undefined,
      visible: input.visible,
      metadata: input.metadata,
      provenance: input.provenance,
    })
    const node = ElementTypeNode.parse(candidate)
    tx.createNode(node)
    return tx.get(node.id) as ElementTypeNode
  })
  return { node: result, commit }
}

export function updateElementType(
  doc: SceneDocument,
  typeId: ElementTypeId,
  patch: UpdateElementTypePatch,
  meta?: Partial<CommitMeta>,
): ElementOpResult<ElementTypeNode> {
  const { result, commit } = doc.transact(commitMeta('Update element type', meta), (tx) => {
    assertNoForbiddenFields(patch as Record<string, unknown>, true)
    if ('id' in patch || 'type' in patch) throw new Error('Cannot change element type identity')
    const current = resolveTypeNode(tx, typeId)
    if (patch.paramSchema) validateParamSchema(patch.paramSchema)
    const data: Record<string, unknown> = {}
    const removeFields: string[] = []
    applyBuildUp(patch, data, removeFields)
    if (patch.name !== undefined) {
      if (patch.name === null) removeFields.push('name')
      else data.name = patch.name
    }
    if (patch.bimClass !== undefined) data.bimClass = patch.bimClass
    if (patch.predefinedType !== undefined) {
      if (patch.predefinedType === null) removeFields.push('predefinedType')
      else data.predefinedType = patch.predefinedType
    }
    if (patch.shape !== undefined) data.shapeSource = patch.shape
    if (patch.paramSchema !== undefined) data.paramSchema = [...patch.paramSchema]
    if (patch.params !== undefined) data.params = mergeRecord(current.params, patch.params)
    if (patch.slots !== undefined) data.slots = mergeRecord(current.slots, patch.slots)
    if (patch.contracts !== undefined) {
      if (patch.contracts === null) removeFields.push('contracts')
      else data.contracts = patch.contracts
    }
    if (patch.parts !== undefined) {
      if (patch.parts === null) removeFields.push('parts')
      else data.parts = patch.parts.map((part) => stripUndefined({ ...part }))
    }
    if (patch.visible !== undefined) data.visible = patch.visible
    if (patch.metadata !== undefined) data.metadata = patch.metadata
    if (patch.provenance !== undefined) {
      if (patch.provenance === null) removeFields.push('provenance')
      else data.provenance = patch.provenance
    }
    tx.updateNode(typeId, data as Partial<AnyNode>, removeFields)
    return tx.get(typeId) as ElementTypeNode
  })
  return { node: result, commit }
}

function occurrence(reader: DocumentReader, id: string) {
  const node = reader.get(id)
  if (!isElementNode(node)) throw new Error(`Missing element: ${id}`)
  return node
}

export function elementBuildUp(
  reader: DocumentReader,
  id: string,
): BuildUp & { following?: false; reason?: 'scripted' } {
  const node = occurrence(reader, id)
  if (('source' in node && node.source) || node.shapeSource?.kind === 'script')
    return { following: false, reason: 'scripted' }
  return effectiveBuildUp(reader, id)
}

function effectiveBuildUp(reader: DocumentReader, id: string): BuildUp {
  const node = occurrence(reader, id)
  const type = node.typeId ? readElementType(reader, node.typeId) : undefined
  return stripUndefined({
    layerSet:
      node.layerSet ??
      (node.layerSet === null ? undefined : type?.layerSet) ??
      ('assembly' in node ? node.assembly : undefined),
    profileSet:
      node.profileSet ??
      (node.profileSet === null ? undefined : type?.profileSet) ??
      ('section' in node ? node.section : undefined),
  })
}

function applyBuildUp(patch: BuildUpPatch, data: Record<string, unknown>, remove: string[]) {
  for (const key of ['layerSet', 'profileSet'] as const) {
    if (patch[key] === null) remove.push(key)
    else if (patch[key] !== undefined) data[key] = patch[key]
  }
}

/** Null removes the instance override and resumes inheritance. */
export function overrideElementBuildUp(
  doc: SceneDocument,
  id: string,
  patch: BuildUpPatch,
  meta?: Partial<CommitMeta>,
) {
  return doc.transact(commitMeta('Override construction', meta), (tx) => {
    const node = occurrence(tx, id)
    const data = {},
      remove: string[] = []
    applyBuildUp(patch, data, remove)
    if (!node.typeId) {
      if (node.layerSet && patch.layerSet === null && 'assembly' in node) remove.push('assembly')
      if (node.profileSet && patch.profileSet === null && 'section' in node) remove.push('section')
    }
    tx.updateNode(id, data, remove)
  }).commit
}

export function linkElementType(
  doc: SceneDocument,
  id: string,
  typeId: ElementTypeId,
  meta?: Partial<CommitMeta>,
) {
  return doc.transact(commitMeta('Link element type', meta), (tx) => {
    const node = occurrence(tx, id)
    const type = resolveTypeNode(tx, typeId)
    // A general shape has no native dimensions to keep when the next
    // definition leaves a construction choice to the occurrence.
    const kept = isGeneralElement(node) ? effectiveBuildUp(tx, id) : {}
    const remove = node.typeId === typeId ? [] : ['untypedBody']
    for (const key of ['layerSet', 'profileSet'] as const) {
      if (!type[key]) continue
      delete kept[key]
      remove.push(key)
    }
    tx.updateNode(id, { typeId, ...kept }, remove)
  }).commit
}

export function unlinkElementType(doc: SceneDocument, id: string, meta?: Partial<CommitMeta>) {
  return doc.transact(commitMeta('Unlink element type', meta), (tx) => {
    const node = occurrence(tx, id)
    if (!node.typeId) return
    const type = resolveTypeNode(tx, node.typeId)
    if (type.parts?.length) throw new Error('Detach the composite parts before unlinking')
    const data = isGeneralElement(node)
      ? stripUndefined({
          ...effectiveBuildUp(tx, id),
          shapeSource: node.shapeSource ?? type.shapeSource,
          contracts: node.contracts ?? type.contracts,
          aperture: node.aperture ?? type.aperture,
          params: effectiveParamsForNode(type, node),
          slots: effectiveSlotsForNode(type, node),
        })
      : {}
    tx.updateNode(
      id,
      data as Partial<AnyNode>,
      isGeneralElement(node) ? ['typeId'] : ['typeId', 'layerSet', 'profileSet', 'untypedBody'],
    )
  }).commit
}

export function duplicateElementType(
  doc: SceneDocument,
  typeId: ElementTypeId,
  options: { id?: ElementTypeId; name?: string; forNode?: string; meta?: Partial<CommitMeta> } = {},
): ElementOpResult<ElementTypeNode> {
  const { result, commit } = doc.transact(commitMeta('Duplicate type', options.meta), (tx) => {
    const source = resolveTypeNode(tx, typeId)
    const node = ElementTypeNode.parse({
      ...source,
      id: options.id,
      name: options.name ?? source.name,
    })
    tx.createNode(node)
    if (options.forNode !== undefined) {
      if (occurrence(tx, options.forNode).typeId !== typeId) throw new Error('Element type changed')
      tx.updateNode(options.forNode, { typeId: node.id })
    }
    return node
  })
  return { node: result, commit }
}

export function placeElement(
  doc: SceneDocument,
  input: PlaceElementInput,
  meta?: Partial<CommitMeta>,
): ElementOpResult<ElementLike> {
  const { result, commit } = doc.transact(commitMeta('Place element', meta), (tx) => {
    const node = buildElementNode(tx, input)
    tx.createNode(node)
    return tx.get(node.id) as ElementLike
  })
  return { node: result, commit }
}

export function placeElementSet(
  doc: SceneDocument,
  input: PlaceElementSetInput,
  meta?: Partial<CommitMeta>,
): ElementOpResult<ElementLike> {
  const { result, commit } = doc.transact(commitMeta('Place element set', meta), (tx) => {
    const generator = PlacementGenerator.parse(input.generator)
    if (generator.kind !== 'explicit' && input.rows !== undefined)
      throw new Error('Initial rows are only supported for explicit placement generators')
    const targets =
      generator.kind === 'explicit'
        ? targetsFromExplicitInputs(input.rows ?? [])
        : targetsFromGenerator(generator)
    const { nextRows: rows } = reconcilePlacementRows([], {}, targets, new Map())
    const table = PlacementTable.parse({ generator, rows })
    const node = buildElementNode(tx, input, table)
    tx.createNode(node)
    return tx.get(node.id) as ElementLike
  })
  return { node: result, commit }
}

export function setRepetition(
  doc: SceneDocument,
  nodeId: ElementNodeId,
  generatorInput: PlacementGenerator,
  options?: SetRepetitionOptions,
): SetRepetitionResult {
  const hostedPolicy: HostedPolicy = options?.hostedPolicy ?? 'error'
  const { result, commit } = doc.transact(commitMeta('Set repetition', options?.meta), (tx) => {
    const node = resolveElementNode(tx, nodeId)
    const generator = PlacementGenerator.parse(generatorInput)
    if (generator.kind !== 'explicit' && options?.rows !== undefined)
      throw new Error('Explicit rows are only supported for explicit placement generators')
    const previous = node.placements
    const prevRows = previous?.rows ?? []
    const nextRetained: Record<string, PlacementRow> = {}
    for (const [slotKey, row] of Object.entries(previous?.retainedOverrides ?? {})) {
      nextRetained[slotKey] = cleanRow(row)
    }
    const prevDefaultNames = new Map<string, string>()
    if (previous && previous.generator.kind !== 'explicit') {
      for (const slot of generatePlacementSlots(previous.generator)) {
        prevDefaultNames.set(slot.slotKey, slot.defaultName)
      }
    }

    let nextRows: PlacementRow[]
    let removedRows: PlacementRow[]
    if (generator.kind === 'explicit' && options?.rows === undefined) {
      nextRows = prevRows.map((row) => cleanRow(row))
      removedRows = []
    } else {
      const targets =
        generator.kind === 'explicit'
          ? targetsFromExplicitInputs(options!.rows!)
          : targetsFromGenerator(generator)
      const reconciled = reconcilePlacementRows(prevRows, nextRetained, targets, prevDefaultNames)
      nextRows = reconciled.nextRows
      removedRows = reconciled.removedRows
    }

    const removedPlacementIds = removedRows.map((row) => row.placementId)
    const removedSet = new Set(removedPlacementIds)
    const hosted = hostedChildrenForPlacements(tx, nodeId, removedSet)
    const deletedHostedIds: ElementNodeId[] = []
    const detachedHostedIds: ElementNodeId[] = []

    if (hosted.length > 0) {
      if (hostedPolicy === 'error') {
        throw new Error(
          `Cannot remove placement rows with hosted children: ${hosted.map((c) => c.id).join(', ')}`,
        )
      }
      if (hostedPolicy === 'delete-hosted') {
        for (const child of hosted) {
          tx.deleteNode(child.id)
          deletedHostedIds.push(child.id)
        }
      } else {
        // Resolve every hosted child's world frame BEFORE mutating the host placements table.
        const detachedPoses = hosted.map((child) => {
          const nextParentId = child.partOf?.assemblyId ?? child.containedIn
          const world = resolveElementTransform(doc, { nodeId: child.id })
          return {
            child,
            nextParentId,
            ...relativePose(doc, world, nextParentId),
          }
        })
        for (const { child, nextParentId, position, rotation } of detachedPoses) {
          tx.updateNode(
            child.id,
            { parentId: nextParentId, position, rotation } as Partial<AnyNode>,
            ['hostedBy'],
          )
          detachedHostedIds.push(child.id)
        }
      }
    }

    const tableCandidate: PlacementTable = {
      generator,
      rows: nextRows,
      ...(Object.keys(nextRetained).length > 0 ? { retainedOverrides: nextRetained } : {}),
    }
    const table = PlacementTable.parse(tableCandidate)
    tx.updateNode(nodeId, { placements: table } as Partial<AnyNode>)
    return {
      node: tx.get(nodeId) as ElementLike,
      removedPlacementIds,
      deletedHostedIds,
      detachedHostedIds,
    }
  })
  return { ...result, commit }
}

export function overridePlacement(
  doc: SceneDocument,
  address: ElementAddress,
  override: PlacementOverride,
  meta?: Partial<CommitMeta>,
): OverridePlacementResult {
  const { result, commit } = doc.transact(commitMeta('Override placement', meta), (tx) => {
    if (address.placementId === undefined)
      throw new Error('overridePlacement requires a placementId')
    const node = resolveElementNode(tx, address.nodeId)
    const table = node.placements
    if (!table) throw new Error(`Missing element placement: ${address.placementId}`)
    const index = placementIndex(table, address.placementId)
    if (index < 0 || table.rows[index]!.suppressed)
      throw new Error(`Missing element placement: ${address.placementId}`)
    const currentRow = table.rows[index]!

    if (address.partId !== undefined) {
      const type = node.typeId ? resolveTypeNode(tx, node.typeId) : undefined
      const part = type?.parts?.find((p) => p.partId === address.partId)
      if (!part) throw new Error(`Missing element part: ${address.partId}`)
      if (currentRow.detachedParts?.includes(address.partId))
        throw new Error(`Element part is detached: ${address.partId}`)
      if (override.pose !== undefined)
        throw new Error('Part overrides use poseDelta rather than absolute pose')
      if (override.name !== undefined)
        throw new Error('Part overrides cannot rename the parent placement row')

      const prevPartOverrides = currentRow.partOverrides?.[address.partId]
      const nextEntry: NonNullable<PlacementRow['partOverrides']>[string] = {}
      const nextParams =
        override.paramOverrides !== undefined
          ? mergeRecord(prevPartOverrides?.paramOverrides, override.paramOverrides)
          : prevPartOverrides?.paramOverrides
            ? { ...prevPartOverrides.paramOverrides }
            : undefined
      if (nextParams && Object.keys(nextParams).length > 0) nextEntry.paramOverrides = nextParams
      const nextSlots =
        override.slotOverrides !== undefined
          ? mergeRecord(prevPartOverrides?.slotOverrides, override.slotOverrides)
          : prevPartOverrides?.slotOverrides
            ? { ...prevPartOverrides.slotOverrides }
            : undefined
      if (nextSlots && Object.keys(nextSlots).length > 0) nextEntry.slotOverrides = nextSlots
      if (override.poseDelta !== undefined) {
        if (override.poseDelta !== null) nextEntry.poseDelta = cleanPose6(override.poseDelta)
      } else if (prevPartOverrides?.poseDelta !== undefined) {
        nextEntry.poseDelta = cleanPose6(prevPartOverrides.poseDelta)
      }

      const nextPartOverrides: NonNullable<PlacementRow['partOverrides']> = {
        ...(currentRow.partOverrides ?? {}),
      }
      if (Object.keys(nextEntry).length > 0) nextPartOverrides[address.partId] = nextEntry
      else delete nextPartOverrides[address.partId]

      const nextRow = cleanRow({
        ...currentRow,
        partOverrides: Object.keys(nextPartOverrides).length > 0 ? nextPartOverrides : undefined,
      })
      tx.updateNode(node.id, { [`placements.rows.${index}`]: nextRow } as Partial<AnyNode>)
      return { node: tx.get(node.id) as ElementLike, row: nextRow }
    }

    if (override.pose !== undefined && override.poseDelta !== undefined)
      throw new Error('Cannot specify both pose and poseDelta in overridePlacement')

    let slotInfo: GeneratedSlot | undefined
    if (
      table.generator.kind !== 'explicit' &&
      currentRow.slotKey !== undefined &&
      (override.pose !== undefined || override.poseDelta !== undefined || override.name === null)
    ) {
      slotInfo = generatePlacementSlots(table.generator, currentRow.slotKey).find(
        (slot) => slot.slotKey === currentRow.slotKey,
      )
    }
    const basePose: Pose6 =
      slotInfo?.basePose ??
      (currentRow.poseMode === 'offset' && currentRow.poseDelta
        ? composePose6(currentRow.pose, invertPose6(currentRow.poseDelta))
        : currentRow.pose)

    let nextPose = currentRow.pose
    let nextPoseMode = currentRow.poseMode
    let nextPoseDelta = currentRow.poseDelta

    if (override.poseDelta !== undefined) {
      if (override.poseDelta === null) {
        nextPose = basePose
        nextPoseMode = table.generator.kind === 'explicit' ? undefined : 'generated'
        nextPoseDelta = undefined
      } else {
        const delta = cleanPose6(override.poseDelta)
        nextPose = composePose6(basePose, delta)
        nextPoseMode = 'offset'
        nextPoseDelta = delta
      }
    } else if (override.pose !== undefined) {
      const targetPose = cleanPose6(override.pose)
      nextPose = targetPose
      nextPoseMode = 'offset'
      nextPoseDelta = composePose6(invertPose6(basePose), targetPose)
    }

    let nextName = currentRow.name
    let nextNameMode = currentRow.nameMode
    if (override.name !== undefined) {
      if (override.name === null) {
        nextName = slotInfo && slotInfo.defaultName !== '' ? slotInfo.defaultName : undefined
        nextNameMode = undefined
      } else {
        nextName = override.name
        nextNameMode = 'custom'
      }
    }

    const nextParams =
      override.paramOverrides !== undefined
        ? mergeRecord(currentRow.paramOverrides, override.paramOverrides)
        : currentRow.paramOverrides
    const nextSlots =
      override.slotOverrides !== undefined
        ? mergeRecord(currentRow.slotOverrides, override.slotOverrides)
        : currentRow.slotOverrides

    const nextRow = cleanRow({
      ...currentRow,
      name: nextName,
      nameMode: nextNameMode,
      pose: nextPose,
      poseMode: nextPoseMode,
      poseDelta: nextPoseDelta,
      paramOverrides: nextParams && Object.keys(nextParams).length > 0 ? nextParams : undefined,
      slotOverrides: nextSlots && Object.keys(nextSlots).length > 0 ? nextSlots : undefined,
    })

    tx.updateNode(node.id, { [`placements.rows.${index}`]: nextRow } as Partial<AnyNode>)
    return { node: tx.get(node.id) as ElementLike, row: nextRow }
  })
  return { ...result, commit }
}

function detachContainerChild(
  doc: SceneDocument,
  tx: DocumentTx,
  child: ElementLike,
  options?: DetachPartOptions,
): Omit<DetachPartResult, 'commit'> {
  if (!child.partOf) throw new Error(`Element is not a part of an assembly: ${child.id}`)
  const assemblyId = child.partOf.assemblyId
  const provenance = buildLineageProvenance(child.provenance, [assemblyId])
  const data: Record<string, unknown> = { provenance }
  if (options?.name !== undefined) data.name = options.name

  if (!child.hostedBy) {
    const world = resolveElementTransform(doc, { nodeId: child.id })
    const { position, rotation } = relativePose(doc, world, child.containedIn)
    data.parentId = child.containedIn
    data.position = position
    data.rotation = rotation
  }
  tx.updateNode(child.id, data as Partial<AnyNode>, ['partOf'])
  return {
    node: tx.get(child.id) as ElementLike,
    sourceId: assemblyId,
    reanchoredOpeningIds: [],
  }
}

export type DetachEligibility = { ok: true } | { ok: false; reason: string }

/**
 * Whether `detachPart` can detach `address` from the document as it is: the reason it
 * would refuse, without writing. `detachPart` refuses with exactly this reason.
 */
export function canDetachPart(reader: DocumentReader, address: ElementAddress): DetachEligibility {
  const refuse = (reason: string): DetachEligibility => ({ ok: false, reason })
  const source = reader.get(address.nodeId)
  if (!isGeneralElement(source)) return refuse(`Missing element: ${address.nodeId}`)

  if (address.placementId === undefined) {
    if (address.partId === undefined) {
      return source.partOf
        ? { ok: true }
        : refuse(`Element is not a part of an assembly: ${source.id}`)
    }
    const matches = reader
      .byAssembly(source.id)
      .filter(
        (child) =>
          isGeneralElement(child) &&
          child.partOf?.assemblyId === source.id &&
          child.partOf.partId === address.partId,
      )
    if (matches.length === 1) return { ok: true }
    if (matches.length > 1)
      return refuse(
        `Ambiguous assembly partId "${address.partId}"; address the child element directly`,
      )
    return refuse('Detaching a composite assembly part requires a placementId')
  }

  const row = source.placements?.rows.find((r) => r.placementId === address.placementId)
  if (!row || row.suppressed) return refuse(`Missing element placement: ${address.placementId}`)
  if (address.partId === undefined) return { ok: true }

  const sourceType = source.typeId ? readElementType(reader, source.typeId) : undefined
  const part = sourceType?.parts?.find((p) => p.partId === address.partId)
  if (!part) return refuse(`Missing element part: ${address.partId}`)
  if (row.detachedParts?.includes(address.partId))
    return refuse(`Element part is already detached: ${address.partId}`)
  if (part.typeId && !readElementType(reader, part.typeId))
    return refuse(`Missing element type: ${part.typeId}`)
  // Openings hosted on this part move to the standalone element, which must offer their surface.
  const surfaces = elementContracts(reader, {
    typeId: part.typeId,
  } as ElementLike)?.hostsOpening
  for (const child of hostedChildrenForPlacements(reader, source.id, new Set([row.placementId]))) {
    const ref = child.hostedBy!
    if (assemblyPartIdFromPartKey(ref.partKey) !== address.partId) continue
    if (!surfaces?.some((surface) => surface.surfaceId === ref.surfaceId))
      return refuse(
        `Cannot re-anchor opening ${child.id}: detached part lacks surface ${ref.surfaceId}`,
      )
  }
  return { ok: true }
}

export function detachPart(
  doc: SceneDocument,
  address: ElementAddress,
  options?: DetachPartOptions,
): DetachPartResult {
  const { result, commit } = doc.transact(commitMeta('Detach part', options?.meta), (tx) => {
    const eligibility = canDetachPart(tx, address)
    if (!eligibility.ok) throw new Error(eligibility.reason)
    const source = resolveElementNode(tx, address.nodeId)

    // Mode 1: container assembly child (addressed directly by child nodeId or via { assemblyId, partId }).
    if (address.placementId === undefined) {
      if (address.partId === undefined) {
        return detachContainerChild(doc, tx, source, options)
      }
      const matchingChildren = tx
        .byAssembly(source.id)
        .filter(
          (child): child is ElementLike =>
            isGeneralElement(child) &&
            child.partOf?.assemblyId === source.id &&
            child.partOf.partId === address.partId,
        )
      if (matchingChildren.length === 1) {
        return detachContainerChild(doc, tx, matchingChildren[0]!, options)
      }
      if (matchingChildren.length > 1) {
        throw new Error(
          `Ambiguous assembly partId "${address.partId}"; address the child element directly`,
        )
      }
      throw new Error('Detaching a composite assembly part requires a placementId')
    }

    const table = source.placements
    if (!table) throw new Error(`Missing element placement: ${address.placementId}`)
    const rowIndex = placementIndex(table, address.placementId)
    if (rowIndex < 0 || table.rows[rowIndex]!.suppressed)
      throw new Error(`Missing element placement: ${address.placementId}`)
    const row = table.rows[rowIndex]!
    const sourceType = source.typeId ? resolveTypeNode(tx, source.typeId) : undefined

    // Mode 3: composite assembly part on a placement row.
    if (address.partId !== undefined) {
      const part = sourceType?.parts?.find((p) => p.partId === address.partId)
      if (!part) throw new Error(`Missing element part: ${address.partId}`)
      if (row.detachedParts?.includes(address.partId))
        throw new Error(`Element part is already detached: ${address.partId}`)

      const partType = part.typeId ? resolveTypeNode(tx, part.typeId) : undefined
      const worldTarget = resolveElementTransform(doc, address)
      const { position, rotation } = relativePose(doc, worldTarget, source.containedIn)
      const effectiveParams = effectiveParamsForPart(sourceType!, source, row, part, partType)
      const effectiveSlots = effectiveSlotsForPart(sourceType!, source, row, part, partType)
      const defaultName = formatNamePattern(part.namePattern, {
        ...varsFromSlotKey(row.slotKey),
        partId: part.partId,
        parent: row.name ?? source.name,
      })

      const newId = options?.id ?? generateId(elementTypeFor(part.bimClass))
      const fromIds: ElementNodeId[] = source.partOf
        ? [source.id, source.partOf.assemblyId]
        : [source.id]
      const detached = parseElement(
        part.bimClass,
        stripUndefined({
          id: newId,
          name: options?.name ?? (defaultName !== '' ? defaultName : undefined),
          parentId: source.containedIn,
          containedIn: source.containedIn,
          predefinedType: partType?.predefinedType,
          typeId: part.typeId,
          shapeSource: part.shape,
          position,
          rotation,
          params: effectiveParams,
          slots: effectiveSlots,
          provenance: buildLineageProvenance(undefined, fromIds),
        }),
      )

      const partHosted = hostedChildrenForPlacements(
        tx,
        source.id,
        new Set([row.placementId]),
      ).filter((child) => assemblyPartIdFromPartKey(child.hostedBy?.partKey) === address.partId)
      const reanchorPlans = partHosted.map((child) => {
        const ref = child.hostedBy!
        const surface = elementContracts(tx, detached)?.hostsOpening?.find(
          (s) => s.surfaceId === ref.surfaceId,
        )
        if (!surface)
          throw new Error(
            `Cannot re-anchor opening ${child.id}: detached part lacks surface ${ref.surfaceId}`,
          )
        const childWorld = resolveElementTransform(doc, { nodeId: child.id })
        const surfaceWorld = composeMatrix(worldTarget, surfaceMatrix(surface.frame))
        const localPose = matrixToPose(composeMatrix(invertRigidMatrix(surfaceWorld), childWorld))
        const { hostPlacementId: _dropped, ...restHosted } = ref
        return {
          childId: child.id,
          hostedBy: { ...restHosted, hostId: detached.id },
          position: [localPose[0], localPose[1], localPose[2]] as Vec3,
          rotation: [localPose[3], localPose[4], localPose[5]] as Vec3,
        }
      })

      const nextRow = cleanRow({
        ...row,
        detachedParts: [...(row.detachedParts ?? []), address.partId],
      })

      tx.createNode(detached)
      for (const plan of reanchorPlans) {
        tx.updateNode(plan.childId, {
          parentId: detached.id,
          hostedBy: plan.hostedBy,
          position: plan.position,
          rotation: plan.rotation,
        } as Partial<AnyNode>)
      }
      tx.updateNode(source.id, { [`placements.rows.${rowIndex}`]: nextRow } as Partial<AnyNode>)

      return {
        node: tx.get(detached.id) as ElementLike,
        sourceId: source.id,
        reanchoredOpeningIds: reanchorPlans.map((p) => p.childId),
      }
    }

    // Mode 2: whole placement row detach.
    const worldTarget = resolveElementTransform(doc, {
      nodeId: source.id,
      placementId: row.placementId,
    })
    const { position, rotation } = relativePose(doc, worldTarget, source.containedIn)
    const effectiveParams = effectiveParamsForNode(sourceType, source, row)
    const effectiveSlots = effectiveSlotsForNode(sourceType, source, row)
    const fromIds: ElementNodeId[] = source.partOf
      ? [source.id, source.partOf.assemblyId]
      : [source.id]

    const isComposite = Boolean(sourceType?.parts?.length)
    const detachedPlacements = isComposite
      ? PlacementTable.parse({
          generator: { kind: 'explicit' },
          rows: [
            cleanRow({
              placementId: row.placementId,
              ...(row.slotKey !== undefined ? { slotKey: row.slotKey } : {}),
              ...(options?.name !== undefined
                ? { name: options.name }
                : row.name !== undefined
                  ? {
                      name: row.name,
                      ...(row.nameMode !== undefined ? { nameMode: row.nameMode } : {}),
                    }
                  : {}),
              pose: [0, 0, 0, 0, 0, 0],
              ...(row.partOverrides ? { partOverrides: row.partOverrides } : {}),
              ...(row.detachedParts ? { detachedParts: row.detachedParts } : {}),
            }),
          ],
        })
      : undefined

    const newId = options?.id ?? generateId(elementTypeFor(bimClassOf(source)))
    const detached = parseElement(
      bimClassOf(source),
      stripUndefined({
        id: newId,
        name: options?.name ?? row.name ?? source.name,
        parentId: source.containedIn,
        containedIn: source.containedIn,
        predefinedType: source.predefinedType,
        typeId: source.typeId,
        layerSet: source.layerSet,
        profileSet: source.profileSet,
        shapeSource: source.shapeSource,
        contracts: source.contracts,
        supportedBy: source.supportedBy,
        position,
        rotation,
        params: effectiveParams,
        slots: effectiveSlots,
        placements: detachedPlacements,
        provenance: buildLineageProvenance(undefined, fromIds),
      }),
    )

    const hosted = hostedChildrenForPlacements(tx, source.id, new Set([row.placementId]))
    const nextRow = cleanRow({ ...row, suppressed: true })

    tx.createNode(detached)
    const reanchoredOpeningIds: ElementNodeId[] = []
    for (const child of hosted) {
      const { hostPlacementId: _dropped, ...restHosted } = child.hostedBy!
      const nextHostedBy: HostedByRef = isComposite
        ? { ...restHosted, hostId: detached.id, hostPlacementId: row.placementId }
        : { ...restHosted, hostId: detached.id }
      tx.updateNode(child.id, {
        parentId: detached.id,
        hostedBy: nextHostedBy,
      } as Partial<AnyNode>)
      reanchoredOpeningIds.push(child.id)
    }
    tx.updateNode(source.id, { [`placements.rows.${rowIndex}`]: nextRow } as Partial<AnyNode>)

    return {
      node: tx.get(detached.id) as ElementLike,
      sourceId: source.id,
      reanchoredOpeningIds,
    }
  })
  return { ...result, commit }
}

export function cutOpening(
  doc: SceneDocument,
  input: CutOpeningInput,
  meta?: Partial<CommitMeta>,
): ElementOpResult<ElementLike> {
  const { result, commit } = doc.transact(commitMeta('Cut opening', meta), (tx) => {
    assertNoForbiddenFields(input as Record<string, unknown>, false)
    const cutMode = input.cutMode ?? 'through'
    const get = (id: string) => tx.get(id)
    const surface = resolveElementHost(get, {
      hostId: input.hostId,
      hostPlacementId: input.hostPlacementId,
      surfaceId: input.surfaceId,
      cutMode,
    })
    validateElementSurfaceFrame(surface.frame)
    const host = surface.host
    const hostType =
      isElementNode(host) && host.typeId ? resolveTypeNode(tx, host.typeId) : undefined
    const hostRow =
      isElementNode(host) && input.hostPlacementId !== undefined
        ? host.placements?.rows.find((row) => row.placementId === input.hostPlacementId)
        : undefined
    if (input.partKey !== undefined && hostType?.parts?.length) {
      const partId = assemblyPartIdFromPartKey(input.partKey)
      if (!partId || !hostType.parts.some((part) => part.partId === partId)) {
        throw new Error(`Unknown element part in partKey: ${input.partKey}`)
      }
      if (hostRow?.detachedParts?.includes(partId)) {
        throw new Error(`Element part is detached: ${partId}`)
      }
    }
    if (
      cutMode === 'pocket' &&
      (input.depth === undefined || !Number.isFinite(input.depth) || input.depth <= 0)
    ) {
      throw new Error('Pocket opening requires a positive depth')
    }

    const type = input.typeId ? resolveTypeNode(tx, input.typeId) : undefined
    const bimClass: BimClass = input.bimClass ?? type?.bimClass ?? 'opening-element'
    if (
      type &&
      (isNativeConstruction(type) || (tx.elementBaseActive && type.bimClass !== bimClass))
    )
      throw new Error('Element type class or construction mismatch')
    const hostedBy: HostedByRef = stripUndefined({
      hostId: host.id,
      hostPlacementId: input.hostPlacementId,
      surfaceId: input.surfaceId,
      cutMode,
      depth: input.depth,
      taper: input.taper,
      partKey: input.partKey,
    })

    const opening = parseElement(
      bimClass,
      stripUndefined({
        id: input.id,
        name: input.name,
        parentId: host.id,
        containedIn: hostContainer(host, get),
        predefinedType: input.predefinedType,
        hostedBy,
        partOf: input.partOf,
        supportedBy: input.supportedBy ? stripUndefined({ ...input.supportedBy }) : undefined,
        typeId: input.typeId,
        shapeSource: input.shape,
        position: input.position ? cleanVec3(input.position) : [0, 0, 0],
        rotation: input.rotation ? cleanVec3(input.rotation) : [0, 0, 0],
        params: input.params ? { ...input.params } : {},
        slots: input.slots ? { ...input.slots } : {},
        visible: input.visible,
        metadata: input.metadata,
        provenance: input.provenance,
      }),
    )
    tx.createNode(opening)
    return tx.get(opening.id) as ElementLike
  })
  return { node: result, commit }
}
