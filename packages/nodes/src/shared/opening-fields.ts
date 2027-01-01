import {
  type AnyNode,
  type AnyNodeId,
  clampRectToRoofWallFace,
  type DoorNode,
  defaultI18n,
  getDormerWallHorizontalBoundsAtHeight,
  getDormerWallOpeningVerticalBounds,
  getRoofSegmentWallFace,
  isAutoFrameDepth,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  type MessageDescriptor,
  openingCasingWidth,
  openingFitsWall,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamValues,
  resolveHostedOpeningFrameDepth,
  resolveOpeningCasingHost,
  useInteractive,
  useLiveNodeOverrides,
  type WindowNode,
  writePlacementEditPlan,
} from '@pascal-app/core'
import { clampDoorToWall, clampWindowToWall } from '@pascal-app/core/building'
import { useFloorplanMode } from '@pascal-app/editor'
import {
  constrainCurtainOpening,
  curtainOpeningLimits,
  wallRoomBeside,
} from './curtain-opening-limits'
import { openingCasingFaceLabels } from './opening-casing'

// What a door's and a window's inspector share: how an edit is constrained and written, where the
// opening may stand on its host, and the rows both kinds have.

type Opening = DoorNode | WindowNode
type Nodes = Readonly<Record<AnyNodeId, AnyNode>>
type Field = ParamField<ParamValues>
export type OpeningFields = (Field | false | null | undefined)[]
type Range = { min?: number; max?: number }

const INCH = 0.0254
const FAR = 1e4
const isImperial = ({ display }: ParametricTargetContext) => display?.unit === 'imperial'

/** Lengths read in inches on an imperial plan (feet would show 2 in as 0.17). */
export const smallLength = (context: ParametricTargetContext, metric = 0.005, inches = 0.25) =>
  isImperial(context)
    ? ({ kind: 'number', unit: 'in', step: inches * INCH } as const)
    : ({ kind: 'number', unit: 'm', step: metric, precision: 3 } as const)

export const length = (step: number, precision = 2) =>
  ({ kind: 'number', unit: 'm', step, precision }) as const

export function openingGroup(
  label: string,
  fields: OpeningFields,
  defaultExpanded?: boolean,
): ParamGroup<ParamValues>[] {
  const shown = fields.filter((field): field is Field => !!field)
  return shown.length ? [{ label, fields: shown, defaultExpanded }] : []
}

const LEAST_SHARE = 0.05

/**
 * `shares` with one entry given its own share exactly. The neighbour takes or gives the
 * difference; what it cannot give without going under the least share comes from the others.
 */
export function withShare(shares: readonly number[], index: number, share: number): number[] {
  const sum = shares.reduce((total, value) => total + value, 0)
  const next = shares.map((value) => value / sum)
  if (next[index] === undefined || next.length < 2) return next
  const given = Math.max(LEAST_SHARE, Math.min(1 - LEAST_SHARE * (next.length - 1), share))
  const others = next.map((_, at) => at).filter((at) => at !== index)
  const neighbour = index < next.length - 1 ? index + 1 : index - 1
  let left = given - next[index]
  next[index] = given
  if (left < 0) next[neighbour]! -= left
  else
    for (const at of [neighbour, ...others.filter((other) => other !== neighbour)]) {
      const taken = Math.min(left, Math.max(0, next[at]! - LEAST_SHARE))
      next[at]! -= taken
      left -= taken
    }
  return next
}

export const sharePercent = (shares: readonly number[], index: number) =>
  Math.round((shares[index]! / shares.reduce((total, value) => total + value, 0)) * 1000) / 10

export const equalShares = (count: unknown) => {
  const n = Math.max(1, Math.min(8, Math.round(Number(count))))
  return Array<number>(n).fill(1 / n)
}

export const percent = {
  kind: 'number',
  min: 0,
  max: 100,
  step: 5,
  precision: 0,
  unit: '%',
} as const
/** One of `count` shares: the others keep the least each may have. */
export const shareOf = (count: number) =>
  ({
    kind: 'number',
    min: LEAST_SHARE * 100,
    max: Math.round((1 - LEAST_SHARE * Math.max(1, count - 1)) * 100),
    step: 1,
    precision: 1,
    unit: '%',
  }) as const

/** The entry of an array field a key like `rowRatios/2` names. */
export function indexedKey(key: string): [field: string, index: number] | null {
  const [field, index, rest] = key.split('/')
  return field && index !== undefined && rest === undefined ? [field, Number(index)] : null
}

/** Where the opening's centre may go on what carries it; the ends placing it stops at. */
export function openingPositionRange(node: Opening, nodes: Nodes): { x: Range; y: Range } {
  const [x, y] = node.position
  const { width, height } = node
  const host = nodes[(node.parentId ?? '') as AnyNodeId]
  // One placed past an end keeps its place until it is moved.
  const range = (min: number, max: number, current: number): Range =>
    Number.isFinite(min) && Number.isFinite(max) && min <= max
      ? { min: Math.min(min, current), max: Math.max(max, current) }
      : {}
  if (isNativeWall(host)) {
    if (isNativeDoor(node)) {
      const at = (value: number) =>
        clampDoorToWall(host, value, width, height, node, nodes).clampedX
      return { x: range(at(-FAR), at(FAR), x), y: {} }
    }
    const at = (alongX: number, alongY: number) =>
      clampWindowToWall(host, alongX, alongY, width, height, nodes)
    return {
      x: range(at(-FAR, y).clampedX, at(FAR, y).clampedX, x),
      y: range(at(x, -FAR).clampedY, at(x, FAR).clampedY, y),
    }
  }
  if (host?.type === 'roof-segment' && node.roofFace) {
    const face = getRoofSegmentWallFace(host, node.roofFace)
    // Sliding along one axis keeps the other where it is.
    const along = (u: number) =>
      clampRectToRoofWallFace(face, u, y, width, height, { lockV: true })?.u ?? Number.NaN
    return { x: range(along(-FAR), along(FAR), x), y: {} }
  }
  if (host?.type === 'dormer' && isNativeWindow(node)) {
    const face = node.dormerFace ?? 'front'
    const across = getDormerWallHorizontalBoundsAtHeight(host, face, y + height / 2)
    const up = getDormerWallOpeningVerticalBounds(host, face, x, width)
    return {
      x: range(across.min + width / 2, across.max - width / 2, x),
      y: range(up.min + height / 2, up.max - height / 2, y),
    }
  }
  return { x: {}, y: {} }
}

const WALL_LIMIT_HINT: Record<Opening['type'], MessageDescriptor> = {
  door: /* i18n */ {
    id: 'node.door.panel.sizeIsLimitedToTheWall',
    message: 'Size is limited to the wall, including clearance for the opening frame.',
  },
  window: /* i18n */ {
    id: 'node.window.panel.sizeIsLimitedToTheWall',
    message: 'Size is limited to the wall, including clearance for the opening frame.',
  },
}

/** What its wall leaves the opening's size around where it stands, and the line that says so. */
export function openingSizeLimits(node: Opening, nodes: Nodes) {
  const hint = { hint: WALL_LIMIT_HINT[node.type] }
  const curtain = curtainOpeningLimits(node, nodes)
  if (curtain) return { width: curtain.width, height: curtain.height, hint }
  const beside = wallRoomBeside(node, nodes)
  if (!beside) return {}
  const width = node.width + 2 * Math.min(beside.left, beside.right)
  return {
    width,
    widthHint: width - node.width < 1e-6 ? hint : {},
    /** What a sidelight can still take beside the leaf. */
    beside,
  }
}

const NO_ROOM: Record<Opening['type'], MessageDescriptor> = {
  door: /* i18n */ {
    id: 'node.shared.openingNoRoom.door',
    message: 'The wall has no room for this door, so nothing was changed.',
  },
  window: /* i18n */ {
    id: 'node.shared.openingNoRoom.window',
    message: 'The wall has no room for this window, so nothing was changed.',
  },
}

const SHAPE_LABELS = {
  rectangle: /* i18n */ { id: 'node.shared.openingShape.rect', message: 'Rect' },
  rounded: /* i18n */ { id: 'node.shared.openingShape.rounded', message: 'Rounded' },
  arch: /* i18n */ { id: 'node.shared.openingShape.arch', message: 'Arch' },
  circle: /* i18n */ { id: 'node.shared.openingShape.circle', message: 'Circle' },
}
export type OpeningShape = keyof typeof SHAPE_LABELS
const CORNER_LABELS: MessageDescriptor[] = [
  /* i18n */ { id: 'node.cornerRadius.topLeft', message: 'Top left' },
  /* i18n */ { id: 'node.cornerRadius.topRight', message: 'Top right' },
  /* i18n */ { id: 'node.cornerRadius.bottomRight', message: 'Bottom right' },
  /* i18n */ { id: 'node.cornerRadius.bottomLeft', message: 'Bottom left' },
]

/** The opening's outline: one of `shapes`, then that shape's own sizes. */
export function openingShapeFields(
  node: Opening,
  corners: 'openingTopRadii' | 'openingCornerRadii',
  maxRadius: number,
  shapes = Object.keys(SHAPE_LABELS) as OpeningShape[],
): OpeningFields {
  const shape = node.openingShape ?? 'rectangle'
  const radius = { ...length(0.05), min: 0, max: Math.max(0.01, maxRadius) }
  const count = corners === 'openingTopRadii' ? 2 : 4
  return [
    {
      key: 'openingShape',
      kind: 'enum',
      display: 'segmented',
      options: shapes,
      optionLabels: SHAPE_LABELS,
    },
    ...(shape === 'rounded'
      ? ([
          {
            key: 'openingRadiusMode',
            kind: 'enum',
            display: 'segmented',
            options: ['all', 'individual'],
            optionLabels: {
              all: /* i18n */ { id: 'node.shared.openingShape.all', message: 'All' },
              individual: /* i18n */ {
                id: 'node.shared.openingShape.individual',
                message: 'Individual',
              },
            },
          },
          ...(node.openingRadiusMode === 'individual'
            ? CORNER_LABELS.slice(0, count).map((label, index) => ({
                ...radius,
                key: `${corners}/${index}`,
                label,
              }))
            : [
                {
                  ...radius,
                  key: 'cornerRadius',
                  label: /* i18n */ {
                    id: 'node.shared.openingShape.cornerRadius',
                    message: 'Corner radius',
                  },
                },
              ]),
          {
            ...length(0.005, 3),
            key: 'openingRevealRadius',
            min: 0,
            max: 0.08,
            label: /* i18n */ {
              id: 'node.shared.openingShape.revealRadius',
              message: 'Reveal radius',
            },
          },
        ] satisfies OpeningFields)
      : []),
    shape === 'arch' && {
      ...length(0.05),
      key: 'archHeight',
      min: 0.05,
      max: Math.max(0.05, node.height),
      label: /* i18n */ { id: 'node.shared.openingShape.archHeight', message: 'Arch height' },
    },
  ]
}

/** The frame's rows both kinds have after its thickness: its depth, and where it stands in the wall. */
export function frameDepthFields(
  node: Opening,
  context: ParametricTargetContext,
  range: Range,
): OpeningFields {
  const nodes = context.sceneApi.nodes()
  const thickness = node.roofSegmentId
    ? undefined
    : resolveOpeningCasingHost(node, nodes)?.thickness
  // One set further out (a photo-profiled slider) keeps its value in range.
  const half =
    thickness === undefined ? 0 : Math.max(thickness / 2, Math.abs(node.position[2] ?? 0))
  return [
    {
      ...length(0.01, 3),
      ...range,
      key: 'frameDepth',
      label: isAutoFrameDepth(node)
        ? /* i18n */ { id: 'node.shared.openingFrame.depthAuto', message: 'Depth (auto)' }
        : /* i18n */ { id: 'node.shared.openingFrame.depth', message: 'Depth' },
    },
    {
      key: 'frameDepthMode',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.shared.openingFrame.depthMode', message: 'Frame depth' },
      options: ['auto', 'custom'],
      optionLabels: {
        auto: /* i18n */ { id: 'node.shared.openingFrame.auto', message: 'Follows the wall' },
        custom: /* i18n */ { id: 'node.shared.openingFrame.custom', message: 'Custom' },
      },
    },
    thickness !== undefined && {
      ...smallLength(context),
      key: 'position/2',
      min: -half,
      max: half,
      label: /* i18n */ {
        id: 'node.shared.openingDepthPosition.depthPosition',
        message: 'Depth position',
      },
    },
  ]
}

/** Casing on each face of the host; nothing where the opening takes none. */
export function casingFields(node: Opening, context: ParametricTargetContext): OpeningFields {
  const nodes = context.sceneApi.nodes()
  if (!resolveOpeningCasingHost(node, nodes)) return []
  const labels = openingCasingFaceLabels(nodes, node)
  return [
    { key: 'casingFaceA', kind: 'boolean', label: labels.a },
    { key: 'casingFaceB', kind: 'boolean', label: labels.b },
    (node.casingFaceA || node.casingFaceB) && {
      ...smallLength(context),
      key: 'casingWidth',
      min: 0.5 * INCH,
      max: 8 * INCH,
      label: /* i18n */ { id: 'node.shared.openingCasingSection.width', message: 'Width' },
    },
  ]
}

/** What a shared row shows; undefined for a row the kind reads itself. */
export function openingFieldValue(node: Opening, key: string, context: ParametricTargetContext) {
  if (key === 'openingShape') return node.openingShape ?? 'rectangle'
  if (key === 'openingRadiusMode') return node.openingRadiusMode ?? 'all'
  if (key === 'frameDepth') return resolveHostedOpeningFrameDepth(node, context.sceneApi.nodes())
  if (key === 'frameDepthMode') return isAutoFrameDepth(node) ? 'auto' : 'custom'
  if (key === 'casingWidth') return openingCasingWidth(node)
  const entry = indexedKey(key)
  const list = entry && (node as Record<string, unknown>)[entry[0]]
  return Array.isArray(list) ? list[entry![1]] : (node as Record<string, unknown>)[key]
}

/** A shared row's edit as stored fields: one entry of a list, or a mode that writes several. */
export function openingFieldPatch(
  node: Opening,
  patch: ParamValues,
  nodes: Nodes,
): Record<string, unknown> {
  const [key, value] = Object.entries(patch)[0] ?? []
  if (key === undefined) return {}
  if (key === 'frameDepthMode')
    return {
      frameDepth: value === 'auto' ? undefined : resolveHostedOpeningFrameDepth(node, nodes),
    }
  const entry = indexedKey(key)
  if (!entry) return patch
  const [field, index] = entry
  const list = [...((node as unknown as Record<string, unknown[] | undefined>)[field] ?? [])]
  list[index] = value
  return { [field]: list }
}

const sameValue = (a: unknown, b: unknown): boolean =>
  typeof a === 'number' && typeof b === 'number'
    ? Math.abs(a - b) < 1e-6
    : Array.isArray(a) && Array.isArray(b)
      ? a.length === b.length && a.every((value, index) => sameValue(value, b[index]))
      : Object.is(a, b)

const POSES = ['doors', 'doorAnimations', 'windows', 'windowAnimations'] as const
const keptPoses = new Set<AnyNodeId>()

/** Gives a node back how it stood (open, moving, shuttered) once none of `fields` is previewed. */
function keepPose(id: AnyNodeId, fields: readonly string[]) {
  if (keptPoses.has(id)) return
  keptPoses.add(id)
  const before = useInteractive.getState()
  const parts = Object.entries(before.mechanismParts).filter(([key]) => key.startsWith(`${id}:`))
  const stop = useLiveNodeOverrides.subscribe(({ overrides }) => {
    const shown = overrides.get(id)
    if (shown && fields.some((field) => field in shown)) return
    stop()
    keptPoses.delete(id)
    useInteractive.setState((state) => {
      const poses = POSES.filter((pose) => state[pose][id] !== before[pose][id]).map((pose) => {
        const { [id]: _, ...rest } = state[pose]
        return [pose, before[pose][id] ? { ...rest, [id]: before[pose][id] } : rest]
      })
      return {
        ...Object.fromEntries(poses),
        ...(parts.length && {
          mechanismParts: { ...state.mechanismParts, ...Object.fromEntries(parts) },
        }),
      }
    })
  })
}

/**
 * The preview and the write of an opening's rows, from one plan: `edit` gives the fields a row's
 * value stands for (null when the wall has no room for them), the wall bounds them, and `partner`
 * gives what the other window of a corner takes with them. `opened` hears of an edit first, where a
 * live opening state would hide it; a preview let go of gives that state back. An edit the wall
 * refuses writes nothing and says why.
 */
export function openingTarget<T extends Opening>({
  edit,
  partner,
  opened,
}: {
  edit: (node: T, patch: ParamValues, nodes: Nodes) => Partial<T> | null
  partner?: (
    node: T,
    data: Partial<T>,
    patch: ParamValues,
    nodes: Nodes,
  ) => readonly [AnyNodeId, Partial<AnyNode>] | null
  opened: (node: T, data: Partial<T>) => void
}): Pick<ParametricTarget<T>, 'preview' | 'previewOverrides' | 'commit'> {
  const plan = (node: T, patch: ParamValues, nodes: Nodes): Partial<T> | null => {
    const wanted = edit(node, patch, nodes)
    if (!wanted) return null
    const data = constrainCurtainOpening(node, wanted, nodes)
    if (Object.keys(wanted).length && !Object.keys(data).length) return null
    return openingFitsWall({ ...node, ...data } as AnyNode, nodes) ? data : null
  }
  return {
    preview: (node, patch, { sceneApi }) => {
      const nodes = sceneApi.nodes()
      const data = plan(node, patch, nodes) ?? {}
      keepPose(node.id as AnyNodeId, Object.keys(data))
      opened(node, data)
      const host = nodes[(node.parentId ?? '') as AnyNodeId]
      // A curtain wall's shadow is rebuilt on release, not on every step.
      return isNativeWall(host) && host.wallType === 'curtain'
        ? { ...data, metadata: { ...(node.metadata as object), deferParentRebuild: true } }
        : data
    },
    previewOverrides: (node, patch, { sceneApi }) => {
      const nodes = sceneApi.nodes()
      const data = plan(node, patch, nodes)
      const other = data && partner?.(node, data, patch, nodes)
      return other ? [other] : []
    },
    commit: (_node, patch, { sceneApi }) => {
      const node = sceneApi.get<T>(_node.id as AnyNodeId)
      if (!node) return
      const nodes = sceneApi.nodes()
      const data = plan(node, patch, nodes)
      if (!data) {
        useFloorplanMode.getState().showNotice(defaultI18n._(NO_ROOM[node.type]))
        return
      }
      const other = partner?.(node, data, patch, nodes)
      const changes = [
        { id: node.id as AnyNodeId, data: data as Partial<AnyNode> },
        ...(other ? [{ id: other[0], data: other[1] }] : []),
      ].filter(({ id, data: next }) =>
        Object.entries(next).some(
          ([key, value]) => !sameValue((nodes[id] as Record<string, unknown>)[key], value),
        ),
      )
      if (!changes.length) return
      opened(node, data)
      writePlacementEditPlan(sceneApi, { changes })
    },
  }
}
