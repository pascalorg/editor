import { AgentRefusal, isAgentRefusal, refuse } from '../agent-tools/refusal'
import { equal } from '../document/values'
import type {
  AnyNode,
  AnyNodeId,
  CompiledGeometryScript,
  ItemNode,
  LevelNode,
  TransversalHost,
  TransversalKind,
} from '../schema'
import { getScaledDimensions, TRANSVERSAL_HOSTS } from '../schema'
import { isRoofLevel } from '../services/roof-level'
import { getLevelElevations } from '../services/storey'
import { transversalBriefRefusal } from './design-brief'
import { stageWrites } from './staged-writes'
import type { AgentContext, NodeWrite, SceneNodes } from './types'

type Manifest = CompiledGeometryScript['manifest']

/** The object as it would stand: a build's, or a stored node's after an edit. */
export type TransversalObject = {
  /** The kind the call names, which a host that takes none refuses. */
  stated?: TransversalKind
  transversal?: TransversalKind
  name?: string
  category?: string
  manifest?: Manifest
  /** Its bottom and top in the host's coordinates. */
  yRange: [number, number]
  /** A catalog piece no one calls a transversal: the open site takes it. */
  loose?: boolean
  /** It is in the scene already: leaving a transversal host means clearing its kind. */
  standing?: boolean
}

/** What the host and the turn's brief permit. A brief left out is not asked for. */
export type TransversalPolicy = Pick<AgentContext, 'designBrief' | 'allowedTransversals'>

const round = (value: number) => Math.round(value * 1000) / 1000

/**
 * Interior/furnishing/per-floor-trim categories that must NEVER be hosted outside a floor
 * hierarchy as a building or site transversal.
 */
const FORBIDDEN_TRANSVERSAL_CATEGORY =
  /\b(sofa|couch|chair|armchair|stool|bench|table|desk|bed|nightstand|wardrobe|dresser|cabinet|shelf|bookshelf|rug|carpet|mat|lamp|sconce|chandelier|pendant|plant|toilet|sink|vanity|shower|bathtub|tub|fridge|refrigerator|oven|stove|washer|dryer|dishwasher|appliance|furniture|decor|art|painting|mirror|tv|television|trim|casing|moulding|molding|skirting|baseboard|shutter)\b/i

const TRANSVERSAL_OVERLAP_MIN = 0.15
const TRANSVERSAL_BELOW_GRADE_MIN = 0.25
const TRANSVERSAL_GAP_MAX = 0.25

export type TransversalSummary = {
  transversal: TransversalKind
  hostType: TransversalHost
  yRange: [number, number]
  spannedLevels?: string[]
}

/**
 * Detects disconnected per-storey pieces disguised as one transversal (e.g. stacked window casings
 * with empty air between floors). Returns the largest empty vertical gap > TRANSVERSAL_GAP_MAX, or 0.
 */
function verticalDiscontinuityGap(manifest: Manifest): number {
  const partIntervals = manifest.parts
    .filter((part): part is typeof part & { bounds: NonNullable<typeof part.bounds> } =>
      Boolean(part.bounds),
    )
    .map((part) => [part.bounds.min[1], part.bounds.max[1]] as [number, number])
  const intervals =
    partIntervals.length >= 2
      ? partIntervals
      : (manifest.shape?.bands ?? [])
          .filter((band) => band.polygons.length > 0)
          .map((band) => [band.y0, band.y1] as [number, number])
  if (intervals.length < 2) return 0
  intervals.sort((a, b) => a[0] - b[0])
  let maxEnd = intervals[0]![1]
  let maxGap = 0
  for (let i = 1; i < intervals.length; i++) {
    const [start, end] = intervals[i]!
    if (start > maxEnd) maxGap = Math.max(maxGap, start - maxEnd)
    if (end > maxEnd) maxEnd = end
  }
  return maxGap > TRANSVERSAL_GAP_MAX ? maxGap : 0
}

/**
 * Enforces all strict invariants for building- and site-hosted transversal assemblies:
 * 1. `transversal` is required on building/site and refused on levels/walls/ceilings/items.
 * 2. Trade permissions (`allowedTransversals`) and upfront `design_brief.transversals` declaration.
 * 3. No furnishing/decor/per-floor-trim categories.
 * 4. Continuous vertical body (no stacked disconnected per-storey pieces).
 * 5. Genuine multi-storey span (or below-grade cliff/foundation/subterranean extension for `structure` / `shaft`) on buildings.
 */
export function validateTransversal(
  nodes: SceneNodes,
  parent: AnyNode,
  object: TransversalObject,
  policy: TransversalPolicy,
): TransversalSummary | null {
  if (!TRANSVERSAL_HOSTS.some((type) => type === parent.type)) {
    if (object.stated !== undefined) {
      refuse(
        'transversal_wrong_host',
        `\`transversal: "${object.stated}"\` is only for objects hosted on a buildingId or siteId, not on a ${parent.type} (${parent.id}). Pass parentId of the building or site (from list_levels), or ${object.standing ? 'clear it with `transversal: null` in the same edit' : 'omit `transversal`'} for a single-storey item.`,
        { parentId: parent.id, parentType: parent.type, transversal: object.stated },
      )
    }
    return null
  }
  const hostType = parent.type as TransversalHost
  const onOpenSite = parent.type === 'site'
  if (onOpenSite && object.loose && !policy.allowedTransversals) return null
  const { transversal } = object
  const briefRefusal = transversalBriefRefusal(
    hostType,
    transversal,
    policy.designBrief,
    policy.allowedTransversals,
  )
  if (briefRefusal) throw briefRefusal
  const kind = transversal!
  const label = object.name ?? object.category ?? 'The object'
  const categoryText = `${object.category ?? ''} ${object.name ?? ''}`
  if (FORBIDDEN_TRANSVERSAL_CATEGORY.test(categoryText)) {
    refuse(
      'transversal_invalid_category',
      `"${label}" is interior furnishing, fixture or per-floor trim, not a transversal building assembly: place it on a levelId, wallId or ceilingId instead of on ${parent.id}.`,
      { hostType, transversal: kind, category: object.category },
    )
  }

  const gap = object.manifest ? verticalDiscontinuityGap(object.manifest) : 0
  if (gap > 0) {
    refuse(
      'disconnected_storeys',
      `"${label}" has a ${round(gap)} m empty vertical gap between disconnected parts: stacked per-storey elements (such as separate window trims) must be placed one per storey on their own levelId, not bundled on ${parent.id}.`,
      { hostType, transversal: kind, gap: round(gap) },
    )
  }

  const [yMin, yMax] = object.yRange
  if (onOpenSite) {
    return { transversal: kind, hostType, yRange: [round(yMin), round(yMax)] }
  }

  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const buildingLevels = [...elevations.entries()]
    .filter(([, entry]) => entry.buildingId === parent.id)
    .sort(([, a], [, b]) => a.ordinal - b.ordinal)
    .map(([id, entry]) => {
      const level = nodes[id] as LevelNode | undefined
      return {
        id,
        name: level?.name ?? id,
        baseY: entry.baseY,
        height: entry.height,
        roof: level ? isRoofLevel(level) : false,
      }
    })
  const spanned = buildingLevels.filter((level, idx) => {
    const next = buildingLevels[idx + 1]
    const topY = next
      ? next.baseY
      : level.roof
        ? Number.POSITIVE_INFINITY
        : level.baseY + level.height
    return Math.min(yMax, topY) - Math.max(yMin, level.baseY) > TRANSVERSAL_OVERLAP_MIN
  })
  const occupied = buildingLevels.filter((level) => !level.roof)
  const lowestOccupiedBase = occupied.length > 0 ? occupied[0]!.baseY : null
  const extendsBelowLowest =
    (kind === 'structure' || kind === 'shaft') &&
    lowestOccupiedBase !== null &&
    yMin < lowestOccupiedBase - TRANSVERSAL_BELOW_GRADE_MIN

  if (buildingLevels.length >= 2 && spanned.length < 2 && !extendsBelowLowest) {
    const fallback =
      spanned[0] ??
      buildingLevels.reduce((best, candidate) =>
        Math.abs(candidate.baseY - yMin) < Math.abs(best.baseY - yMin) ? candidate : best,
      )
    const localY = round(yMin - fallback.baseY)
    refuse(
      'not_transversal',
      `"${label}" (${round(yMin)} m to ${round(yMax)} m in building coordinates) stays within a single storey (${fallback.name}): place it on parentId "${fallback.id}" at y = ${localY} m instead of on "${parent.id}". Building transversals are strictly for continuous elements that span at least two storeys (or below-grade structure/shaft under the lowest floor).`,
      { hostType, transversal: kind, suggestedLevelId: fallback.id, suggestedY: localY },
    )
  }

  return {
    transversal: kind,
    hostType,
    yRange: [round(yMin), round(yMax)],
    spannedLevels: spanned.map((l) => l.name),
  }
}

/** The kinds that stand on a floor or on another object, and so on a building or site only as a transversal. */
const PLACED_OBJECTS: ReadonlySet<string> = new Set(['item', 'procedural-item'])

/** What makes an object another one where it stands: its kind, its model, its script, its size. */
const BODY_FIELDS = ['type', 'asset', 'source', 'recipe', 'scale'] as const
const CHECKED_FIELDS: readonly string[] = ['parentId', 'transversal', ...BODY_FIELDS]

/**
 * Holds raw writes to what `add_object` asks: an object they create, move to another host or give
 * another `transversal` is refused where add_object would refuse to place it, and one whose body
 * they replace where it stands is refused as add_object refuses a rebuild. An id deleted and created
 * again is a new object. One they only touch otherwise is left as it stands. A catalog piece on the
 * open site (a car, a planter) is no transversal, unless the host limits what this session may host
 * there.
 */
export function guardTransversalHosts(
  nodes: SceneNodes,
  writes: readonly NodeWrite[],
  policy: TransversalPolicy,
): void {
  const { nodes: after, created, fields } = stageWrites(nodes, writes)
  const edited = [...fields].flatMap(([id, set]) =>
    CHECKED_FIELDS.some((field) => set.has(field)) ? [id] : [],
  )
  for (const id of new Set([...created, ...edited])) {
    const node = after[id]
    if (!node || !PLACED_OBJECTS.has(node.type)) continue
    const { asset, source, transversal, position } = node as Partial<ItemNode>
    const was = created.has(id) ? undefined : (nodes[id] as ItemNode | undefined)
    const stays = was?.parentId === node.parentId && was?.transversal === transversal
    const sameBody = BODY_FIELDS.every((field) =>
      equal(was?.[field as keyof ItemNode], node[field as keyof AnyNode]),
    )
    if (was && stays && sameBody) continue
    const parent = after[node.parentId ?? '']
    if (!parent) continue
    const y = position?.[1] ?? 0
    try {
      validateTransversal(
        after,
        parent,
        {
          stated: transversal,
          // Only an authored or catalog object can be one.
          transversal: asset && transversal,
          name: node.name ?? asset?.name,
          category: asset?.category,
          manifest: source?.manifest,
          loose: !transversal && !source,
          yRange: [y, y + (asset ? getScaledDimensions(node as ItemNode)[1] : 0)],
          standing: true,
        },
        // A rebuild where it stands places nothing: the brief is not asked for again.
        was && stays ? { allowedTransversals: policy.allowedTransversals } : policy,
      )
    } catch (error) {
      if (!isAgentRefusal(error)) throw error
      throw new AgentRefusal(error.code, error.message, { ...error.details, id })
    }
  }
}
