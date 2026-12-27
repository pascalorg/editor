import {
  type AnyNode,
  type AnyNodeId,
  CABINET_METRIC_DEFAULTS,
  type CabinetModuleNode,
  type CabinetNode,
  calculateWallMiters,
  cloneNodesInto,
  getWallPlanFootprint,
  isNativeWall,
  nodeRegistry,
  resolveLevelId,
  type SceneApi,
  selectionProxyIdFromMetadata,
  type WallNode,
} from '@pascal-app/core'
import { MAX_CABINET_WIDTH, MIN_CABINET_WIDTH } from './resize-limits'
import {
  moduleMaxX,
  moduleMinX,
  planRunModuleInsertion,
  planRunModuleWidthEqualization,
  planToRunLocal,
  runLocalToPlan,
  runLocalXExtent,
  runWallConstraints,
  sideInsertX,
  sortRunModules,
} from './run-layout'
import {
  CabinetModuleNode as CabinetModuleNodeSchema,
  CabinetNode as CabinetNodeSchema,
} from './schema'
import {
  backAnchoredModuleZ,
  DEFAULT_CEILING_HEIGHT,
  defaultCabinetStack,
  hoodCompartmentHeight,
  newCabinetCompartment,
  stackForCabinet,
} from './stack'

/**
 * Kind-owned cabinet run mutations, shared by the properties panel, the
 * quick-action menu, and the placement tool. Everything routes through
 * `SceneApi` so each caller (panel with `useScene`, actions with the
 * registry's api) gets identical behavior — these used to be copy-pasted
 * per surface and had already drifted (gap checks, hood support, revision
 * scope).
 */

export const CABINET_BASE_WIDTH = 0.5
export const CABINET_WALL_DEPTH = 0.32
export const CABINET_BASE_DEPTH = CABINET_METRIC_DEFAULTS.depth
export const CABINET_WALL_CARCASS_HEIGHT = CABINET_METRIC_DEFAULTS.carcassHeight
export const CABINET_TALL_DEPTH = CABINET_METRIC_DEFAULTS.depth
export const CABINET_TALL_PLINTH_HEIGHT = CABINET_METRIC_DEFAULTS.plinthHeight
export const CABINET_TALL_CARCASS_HEIGHT = 2.07
export const CABINET_EDGE_EPSILON = 1e-4
const MIN_CORNER_CONNECTED_WIDTH = 0.3
const MIN_TRIMMED_CORNER_CONNECTED_WIDTH = 0.05
const MIN_CORNER_BRIDGE_WIDTH = 0.05
const CORNER_WIDTH_SEARCH_STEP = 0.01
const WALL_CLEARANCE_EPSILON = 1e-5

export type CabinetEditableNode = CabinetNode | CabinetModuleNode
type CornerSide = 'left' | 'right'
type CornerDerivedRunRole = 'base-leg' | 'wall-leg' | 'bridge'

type CornerSourceLink = {
  side: CornerSide
  linkedRunIds: AnyNodeId[]
}

type CornerDerivedRunLink = {
  role: CornerDerivedRunRole
  side: CornerSide
  turnSide: CornerSide
  sourceModuleId: AnyNodeId
  sourceRunId: AnyNodeId
}

export type WallCornerDepthIndex = ReadonlyArray<{
  baseLegRunId?: AnyNodeId
  bridgeRunId?: AnyNodeId
  side: CornerSide
  sourceModuleId: AnyNodeId
  sourceRunId: AnyNodeId
  turnSide: CornerSide
  wallLegRunId: AnyNodeId
}>

export type CabinetRunStylePatch = Pick<
  Partial<CabinetNode>,
  'frontStyle' | 'frontOverlay' | 'handleStyle' | 'handlePosition' | 'frontGap'
>

export function cabinetMetadataRecord(
  metadata: CabinetEditableNode['metadata'],
): Record<string, unknown> {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {}
}

function withSelectionProxyMetadata(
  metadata: CabinetEditableNode['metadata'],
  proxyId: AnyNodeId,
): Record<string, unknown> {
  return {
    ...cabinetMetadataRecord(metadata),
    nodeSelectionProxyId: proxyId,
  }
}

function cornerSourceLink(metadata: CabinetEditableNode['metadata']): CornerSourceLink | null {
  const record = cabinetMetadataRecord(metadata)
  const value = record.cabinetCornerSourceLink
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const side = (value as { side?: unknown }).side
  const linkedRunIds = (value as { linkedRunIds?: unknown }).linkedRunIds
  if ((side !== 'left' && side !== 'right') || !Array.isArray(linkedRunIds)) return null
  return {
    side,
    linkedRunIds: linkedRunIds.filter(
      (id): id is AnyNodeId => typeof id === 'string',
    ) as AnyNodeId[],
  }
}

function cornerDerivedRunLink(
  metadata: CabinetEditableNode['metadata'],
): CornerDerivedRunLink | null {
  const record = cabinetMetadataRecord(metadata)
  const value = record.cabinetCornerDerivedRun
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const role = (value as { role?: unknown }).role
  const side = (value as { side?: unknown }).side
  const turnSide = (value as { turnSide?: unknown }).turnSide
  const sourceModuleId = (value as { sourceModuleId?: unknown }).sourceModuleId
  const sourceRunId = (value as { sourceRunId?: unknown }).sourceRunId
  if (
    (role !== 'base-leg' && role !== 'wall-leg' && role !== 'bridge') ||
    (side !== 'left' && side !== 'right') ||
    typeof sourceModuleId !== 'string' ||
    typeof sourceRunId !== 'string'
  ) {
    return null
  }
  return {
    role,
    side,
    turnSide: turnSide === 'left' || turnSide === 'right' ? turnSide : side,
    sourceModuleId: sourceModuleId as AnyNodeId,
    sourceRunId: sourceRunId as AnyNodeId,
  }
}

export function buildWallCornerDepthIndex(
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): WallCornerDepthIndex {
  const groups = new Map<
    string,
    {
      link: CornerDerivedRunLink
      runIdsByRole: Partial<Record<CornerDerivedRunRole, AnyNodeId>>
    }
  >()

  for (const node of Object.values(nodes)) {
    if (node?.type !== 'cabinet') continue
    const link = cornerDerivedRunLink(node.metadata)
    if (!link) continue
    const key = [link.sourceRunId, link.sourceModuleId, link.side, link.turnSide].join('\u0000')
    const group = groups.get(key) ?? { link, runIdsByRole: {} }
    group.runIdsByRole[link.role] = node.id as AnyNodeId
    groups.set(key, group)
  }

  return [...groups.values()].flatMap(({ link, runIdsByRole }) => {
    const wallLegRunId = runIdsByRole['wall-leg']
    if (!wallLegRunId) return []
    return [
      {
        baseLegRunId: runIdsByRole['base-leg'],
        bridgeRunId: runIdsByRole.bridge,
        side: link.side,
        sourceModuleId: link.sourceModuleId,
        sourceRunId: link.sourceRunId,
        turnSide: link.turnSide,
        wallLegRunId,
      },
    ]
  })
}

/**
 * Deleting one member of an L-corner group removes ONLY that node (plus its
 * normal descendants) — never the other corner runs. These patches keep the
 * metadata links consistent afterwards:
 *  - deleting a derived leg run → drop its id from the source module's
 *    `cabinetCornerSourceLink.linkedRunIds` (drop the link when empty);
 *  - deleting the source module → strip `cabinetCornerDerivedRun` from the
 *    surviving legs so they become plain independent runs.
 * Patches targeting nodes that are also being deleted are skipped by the
 * store, so deleting the whole source run (subtree cascade) stays clean.
 */
export function cabinetCornerUnlinkPatchesOnDelete(
  node: CabinetNode | CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): Array<{ id: AnyNodeId; data: Partial<AnyNode> }> {
  const patches: Array<{ id: AnyNodeId; data: Partial<AnyNode> }> = []

  const sourceLink = cornerSourceLink(node.metadata)
  if (sourceLink) {
    for (const runId of sourceLink.linkedRunIds) {
      const linkedRun = nodes[runId]
      if (linkedRun?.type !== 'cabinet') continue
      const metadata = cabinetMetadataRecord(linkedRun.metadata)
      if (!('cabinetCornerDerivedRun' in metadata)) continue
      const { cabinetCornerDerivedRun: _dropped, ...rest } = metadata
      patches.push({ id: runId, data: { metadata: rest } as Partial<AnyNode> })
    }
  }

  const derivedLink = cornerDerivedRunLink(node.metadata)
  if (derivedLink) {
    const sourceModule = nodes[derivedLink.sourceModuleId]
    if (sourceModule?.type === 'cabinet-module') {
      const sourceModuleLink = cornerSourceLink(sourceModule.metadata)
      if (sourceModuleLink) {
        const remaining = sourceModuleLink.linkedRunIds.filter((id) => id !== node.id)
        const metadata = cabinetMetadataRecord(sourceModule.metadata)
        const { cabinetCornerSourceLink: _dropped, ...rest } = metadata
        patches.push({
          id: sourceModule.id as AnyNodeId,
          data: {
            metadata:
              remaining.length > 0
                ? {
                    ...rest,
                    cabinetCornerSourceLink: {
                      side: sourceModuleLink.side,
                      linkedRunIds: remaining,
                    },
                  }
                : rest,
          } as Partial<AnyNode>,
        })
      }
    }
  }

  return patches
}

/**
 * A cabinet run is a grouping container — once its last child is deleted
 * the empty run must go too, so no orphan group lingers in the scene graph
 * or the persisted data. Children may be modules or derived corner leg
 * runs (which position themselves relative to the run). Hosted assets do not
 * keep an empty run alive. `pendingDeleteIds` covers multi-select deletes:
 * siblings already part of the same gesture count as gone.
 */
export function cabinetEmptyRunCascadeDeleteIds(
  node: CabinetEditableNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
  pendingDeleteIds: ReadonlySet<AnyNodeId>,
): AnyNodeId[] {
  const parent = node.parentId ? nodes[node.parentId as AnyNodeId] : undefined
  if (parent?.type !== 'cabinet') return []
  const hasSurvivingChild = (parent.children ?? []).some((childId) => {
    const id = childId as AnyNodeId
    if (id === node.id || pendingDeleteIds.has(id)) return false
    return nodes[id]?.type === 'cabinet' || nodes[id]?.type === 'cabinet-module'
  })
  return hasSurvivingChild ? [] : [parent.id as AnyNodeId]
}

/**
 * Bump the run's layout revision — the geometryKey input that forces its
 * composite geometry (spans, countertop, plinth) to re-flow when a child
 * module changes in a way the run's own fields don't capture. Sibling runs
 * are re-keyed separately by the adjacency watcher in `system.tsx`, so no
 * level-wide sweep is needed here.
 */
export function bumpCabinetRunLayoutRevision(sceneApi: SceneApi, run: CabinetNode) {
  const live = sceneApi.get<CabinetNode>(run.id as AnyNodeId) ?? run
  const metadata = cabinetMetadataRecord(live.metadata)
  const currentRevision =
    typeof metadata.cabinetLayoutRevision === 'number' ? metadata.cabinetLayoutRevision : 0
  sceneApi.update(
    run.id as AnyNodeId,
    {
      metadata: { ...metadata, cabinetLayoutRevision: currentRevision + 1 },
    } as Partial<AnyNode>,
  )
  sceneApi.markDirty(run.id as AnyNodeId)
}

export function runModuleBaseY(run: Pick<CabinetNode, 'showPlinth' | 'plinthHeight'>) {
  return run.showPlinth ? run.plinthHeight : 0
}

export function totalCabinetHeight(
  node: Pick<
    CabinetEditableNode,
    'showPlinth' | 'plinthHeight' | 'carcassHeight' | 'withCountertop' | 'countertopThickness'
  >,
) {
  return (
    (node.showPlinth ? node.plinthHeight : 0) +
    node.carcassHeight +
    (node.withCountertop ? node.countertopThickness : 0)
  )
}

export function cabinetModuleTotalHeight(node: CabinetModuleNode): number {
  return (
    totalCabinetHeight(node) +
    (node.topFinish === 'top-cabinet' || node.topFinish === 'trim' ? node.topFinishHeight : 0)
  )
}

/** Y where a wall cabinet's bottom lands so its top aligns with a tall unit's top. */
export function wallBottomHeightForTallAlignment() {
  return (
    totalCabinetHeight({
      showPlinth: true,
      plinthHeight: CABINET_TALL_PLINTH_HEIGHT,
      carcassHeight: CABINET_TALL_CARCASS_HEIGHT,
      withCountertop: false,
      countertopThickness: 0,
    }) - CABINET_WALL_CARCASS_HEIGHT
  )
}

/** Resolve the remaining vertical space above a wall/tall module. */
function cabinetCeilingContext(
  node: CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): { ceilingHeight: number; worldY: number } {
  let worldY = node.position[1]
  let current: AnyNode = node
  const visited = new Set<AnyNodeId>()
  let level: AnyNode | undefined

  while (current.parentId) {
    const currentId = current.id as AnyNodeId
    if (visited.has(currentId)) break
    visited.add(currentId)
    const parent: AnyNode | undefined = nodes[current.parentId as AnyNodeId]
    if (!parent) break
    if (parent.type === 'level') {
      level = parent
      break
    }
    if (parent.type !== 'cabinet' && parent.type !== 'cabinet-module') break
    worldY += parent.position[1]
    current = parent
  }

  const ceilingHeight =
    level?.type === 'level' && typeof level.height === 'number'
      ? level.height
      : DEFAULT_CEILING_HEIGHT
  return { ceilingHeight, worldY }
}

/** Resolve the remaining vertical space above a wall/tall module. */
export function cabinetCeilingGap(
  node: CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): number {
  const { ceilingHeight, worldY } = cabinetCeilingContext(node, nodes)
  const currentTop =
    worldY + node.carcassHeight + (node.withCountertop ? node.countertopThickness : 0)
  return Math.min(1.2, Math.max(0, ceilingHeight - currentTop))
}

/** Resolve how far a module's carcass and top finish extend above the ceiling. */
export function cabinetModuleCeilingOverflow(
  node: CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): number {
  const { ceilingHeight, worldY } = cabinetCeilingContext(node, nodes)
  const currentTop =
    worldY +
    node.carcassHeight +
    (node.withCountertop ? node.countertopThickness : 0) +
    (node.topFinish === 'top-cabinet' || node.topFinish === 'trim' ? node.topFinishHeight : 0)
  return Math.max(0, currentTop - ceilingHeight)
}

/** Local Z offset that makes a shallower wall cabinet's back flush with its deeper base. */
export function backAlignZ(baseDepth: number, wallDepth: number) {
  return -(baseDepth - wallDepth) / 2
}

export function wallChildOf(
  module: CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): CabinetModuleNode | null {
  for (const childId of module.children ?? []) {
    const child = nodes[childId as AnyNodeId]
    if (child?.type === 'cabinet-module') return child
  }
  return null
}

export function nestedCornerRunPositionOverrides(
  module: CabinetModuleNode,
  nextPosition: CabinetModuleNode['position'],
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]> {
  const dx = nextPosition[0] - module.position[0]
  const dy = nextPosition[1] - module.position[1]
  const dz = nextPosition[2] - module.position[2]
  if (
    Math.abs(dx) <= CABINET_EDGE_EPSILON &&
    Math.abs(dy) <= CABINET_EDGE_EPSILON &&
    Math.abs(dz) <= CABINET_EDGE_EPSILON
  ) {
    return []
  }

  const cos = Math.cos(module.rotation)
  const sin = Math.sin(module.rotation)
  return Object.values(nodes).flatMap((node) => {
    if (node?.type !== 'cabinet' || node.parentId !== module.id) return []
    const link = cornerDerivedRunLink(node.metadata)
    if (link?.role !== 'bridge' && link?.role !== 'wall-leg') return []
    return [
      [
        node.id as AnyNodeId,
        {
          position: [
            node.position[0] - (dx * cos - dz * sin),
            node.position[1] - dy,
            node.position[2] - (dx * sin + dz * cos),
          ],
        } as Partial<AnyNode>,
      ] as const,
    ]
  })
}

export function applyCabinetModuleFrontPatch({
  module,
  patch,
  sceneApi,
}: {
  module: CabinetModuleNode
  patch: CabinetRunStylePatch
  sceneApi: SceneApi
}) {
  sceneApi.update(module.id as AnyNodeId, patch as Partial<AnyNode>)
  const wallChild = wallChildOf(module, sceneApi.nodes())
  if (wallChild) {
    sceneApi.update(wallChild.id as AnyNodeId, patch as Partial<AnyNode>)
  }
}

export function resolveCabinetType(module: CabinetModuleNode, run?: CabinetNode): 'base' | 'tall' {
  if (module.cabinetType) return module.cabinetType
  return run?.runTier === 'tall' ? 'tall' : 'base'
}

/** The modules of a run from left to right, whatever order they are stored in. */
export function cabinetModulesForRun(
  run: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): CabinetModuleNode[] {
  return sortRunModules(
    (run.children ?? [])
      .map((id) => nodes[id as AnyNodeId])
      .filter((child): child is CabinetModuleNode => child?.type === 'cabinet-module'),
  )
}

const EQUALIZABLE_CABINET_COMPARTMENTS = new Set(['shelf', 'drawer', 'door'])

export function cabinetModuleCanEqualizeWidth(
  module: CabinetModuleNode,
  run: CabinetNode,
): boolean {
  return (
    module.moduleKind === 'standard' &&
    resolveCabinetType(module, run) === 'base' &&
    stackForCabinet(module).every((compartment) =>
      EQUALIZABLE_CABINET_COMPARTMENTS.has(compartment.type),
    )
  )
}

export function cabinetRunWidthEqualizationPlan(
  run: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
) {
  const modules = cabinetModulesForRun(run, nodes)
  const equalizedIds = new Set(
    modules
      .filter((module) => cabinetModuleCanEqualizeWidth(module, run))
      .map((module) => module.id),
  )
  const minimumWidthById = new Map(
    modules
      .filter((module) => equalizedIds.has(module.id))
      .map((module) => [
        module.id,
        cornerSourceLink(module.metadata) ? MIN_TRIMMED_CORNER_CONNECTED_WIDTH : MIN_CABINET_WIDTH,
      ]),
  )
  const maximumWidthById = new Map(
    modules
      .filter((module) => equalizedIds.has(module.id))
      .map((module) => [module.id, MAX_CABINET_WIDTH]),
  )
  return planRunModuleWidthEqualization({
    modules,
    equalizedIds,
    minimumWidthById,
    maximumWidthById,
  })
}

export function equalizeCabinetRunWidths({
  run,
  sceneApi,
}: {
  run: CabinetNode
  sceneApi: SceneApi
}): boolean {
  const liveRun = sceneApi.get<CabinetNode>(run.id as AnyNodeId)
  if (!liveRun) return false
  const previousModules = cabinetModulesForRun(liveRun, sceneApi.nodes())
  const plan = cabinetRunWidthEqualizationPlan(liveRun, sceneApi.nodes())
  if (!plan.ok || !plan.changed) return false

  sceneApi.pauseHistory()
  try {
    for (const planned of plan.modules) {
      const module = sceneApi.get<CabinetModuleNode>(planned.id as AnyNodeId)
      if (!module || module.parentId !== liveRun.id) throw new Error('Cabinet run changed')
      const nextPosition: CabinetModuleNode['position'] = [
        planned.position[0],
        module.position[1],
        planned.position[2],
      ]
      const nestedCornerOverrides = nestedCornerRunPositionOverrides(
        module,
        nextPosition,
        sceneApi.nodes(),
      )
      sceneApi.update(module.id as AnyNodeId, {
        position: nextPosition,
        width: planned.width,
      })
      for (const [id, override] of nestedCornerOverrides) sceneApi.update(id, override)

      const wallChild = wallChildOf(module, sceneApi.nodes())
      if (wallChild) {
        sceneApi.update(wallChild.id as AnyNodeId, {
          position: [0, wallChild.position[1], backAlignZ(module.depth, wallChild.depth)],
          width: planned.width,
        })
      }
    }
    syncCornerRunsFromRunSources({
      baseLayout: 'width-only',
      previousModules,
      run: sceneApi.get<CabinetNode>(liveRun.id as AnyNodeId) ?? liveRun,
      sceneApi,
    })
    bumpCabinetRunLayoutRevision(sceneApi, liveRun)
    sceneApi.resumeHistory()
    return true
  } catch {
    sceneApi.restoreAll()
    sceneApi.resumeHistory()
    return false
  }
}

export type CabinetRunArrayDirection = 'left' | 'right'

export type CabinetRunArrayPlan =
  | {
      ok: true
      sourceModuleId: AnyNodeId
      positions: CabinetModuleNode['position'][]
    }
  | {
      ok: false
      reason: 'no-source' | 'invalid-options' | 'no-space'
    }

export function cabinetRunArrayPlan(
  run: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
  options: {
    sourceModuleId: AnyNodeId | null
    copyCount: number
    spacing: number
    direction: CabinetRunArrayDirection
  },
): CabinetRunArrayPlan {
  if (!options.sourceModuleId) return { ok: false, reason: 'no-source' }
  if (
    !Number.isInteger(options.copyCount) ||
    options.copyCount < 1 ||
    options.copyCount > 20 ||
    !Number.isFinite(options.spacing) ||
    options.spacing < 0 ||
    options.spacing > 2
  ) {
    return { ok: false, reason: 'invalid-options' }
  }

  const modules = cabinetModulesForRun(run, nodes)
  const source = modules.find((module) => module.id === options.sourceModuleId)
  if (source?.moduleKind !== 'standard') {
    return { ok: false, reason: 'no-source' }
  }

  const direction = options.direction === 'left' ? -1 : 1
  const step = source.width + options.spacing
  const positions = Array.from(
    { length: options.copyCount },
    (_, index) =>
      [
        source.position[0] + direction * step * (index + 1),
        source.position[1],
        source.position[2],
      ] as CabinetModuleNode['position'],
  )
  const epsilon = CABINET_EDGE_EPSILON

  for (const position of positions) {
    const minX = position[0] - source.width / 2
    const maxX = position[0] + source.width / 2
    const overlaps = modules.some((module) => {
      if (module.id === source.id) return false
      return moduleMinX(module) < maxX - epsilon && moduleMaxX(module) > minX + epsilon
    })
    if (overlaps) return { ok: false, reason: 'no-space' }
  }

  const constraints = runWallConstraints(run, modules, nodes)
  const currentMinX = Math.min(...modules.map(moduleMinX))
  const currentMaxX = Math.max(...modules.map(moduleMaxX))
  const plannedMinX = Math.min(
    currentMinX,
    ...positions.map((position) => position[0] - source.width / 2),
  )
  const plannedMaxX = Math.max(
    currentMaxX,
    ...positions.map((position) => position[0] + source.width / 2),
  )
  if (
    (constraints.left.constrained &&
      currentMinX - plannedMinX > constraints.left.slack + epsilon) ||
    (constraints.right.constrained && plannedMaxX - currentMaxX > constraints.right.slack + epsilon)
  ) {
    return { ok: false, reason: 'no-space' }
  }

  return { ok: true, sourceModuleId: source.id, positions }
}

function cleanCabinetArrayMetadata(metadata: CabinetEditableNode['metadata']) {
  const {
    cabinetCornerDerivedRun: _derived,
    cabinetCornerSourceLink: _source,
    isNew: _isNew,
    nodeSelectionProxyId: _proxy,
    ...rest
  } = cabinetMetadataRecord(metadata)
  return rest
}

function cabinetArrayCloneNodes(
  source: CabinetModuleNode,
  position: CabinetModuleNode['position'],
  sceneApi: SceneApi,
): AnyNode[] | null {
  const subtree = sceneApi.getSubtree(source.id as AnyNodeId)
  if (!subtree) return null

  const duplicable = nodeRegistry.forNode(source)?.capabilities?.duplicable
  const prepared =
    duplicable && typeof duplicable === 'object' && duplicable.prepareSubtreeClone
      ? duplicable.prepareSubtreeClone({
          root: subtree.root,
          descendants: subtree.descendants,
          rootId: source.id as AnyNodeId,
          rootPatch: { position },
          nodes: sceneApi.nodes(),
        })
      : null
  const root = {
    ...(prepared?.root ?? subtree.root),
    metadata: cleanCabinetArrayMetadata((prepared?.root ?? subtree.root).metadata),
  } as CabinetModuleNode
  root.position = position
  const descendants = (prepared?.descendants ?? subtree.descendants).map(
    (node) =>
      ({
        ...node,
        metadata: cleanCabinetArrayMetadata(node.metadata),
      }) as AnyNode,
  )
  return cloneNodesInto([root, ...descendants], {
    parentId: source.parentId as AnyNodeId,
    rootId: source.id as AnyNodeId,
    position,
  }).nodes
}

export function duplicateCabinetModuleAlongRun({
  run,
  sceneApi,
  sourceModuleId,
  copyCount,
  spacing,
  direction,
}: {
  run: CabinetNode
  sceneApi: SceneApi
  sourceModuleId: AnyNodeId | null
  copyCount: number
  spacing: number
  direction: CabinetRunArrayDirection
}): AnyNodeId[] | null {
  const liveRun = sceneApi.get<CabinetNode>(run.id as AnyNodeId)
  if (!liveRun) return null
  const plan = cabinetRunArrayPlan(liveRun, sceneApi.nodes(), {
    copyCount,
    direction,
    sourceModuleId,
    spacing,
  })
  if (!plan.ok) return null
  const source = sceneApi.get<CabinetModuleNode>(plan.sourceModuleId)
  if (!source) return null

  const clonedNodes: AnyNode[] = []
  const clonedRootIds: AnyNodeId[] = []
  for (const position of plan.positions) {
    const clone = cabinetArrayCloneNodes(source, position, sceneApi)
    if (!clone || clone.length === 0) return null
    clonedRootIds.push(clone[0]!.id as AnyNodeId)
    clonedNodes.push(...clone)
  }

  sceneApi.pauseHistory()
  try {
    const createMany = sceneApi.createMany
    const clonedRootIdSet = new Set(clonedRootIds)
    if (createMany) {
      createMany(
        clonedNodes.map((node) =>
          clonedRootIdSet.has(node.id as AnyNodeId)
            ? { node, parentId: liveRun.id as AnyNodeId }
            : { node },
        ),
      )
    } else {
      for (const node of clonedNodes) {
        const isRoot = clonedRootIdSet.has(node.id as AnyNodeId)
        sceneApi.upsert(node, isRoot ? (liveRun.id as AnyNodeId) : undefined)
      }
    }
    bumpCabinetRunLayoutRevision(sceneApi, liveRun)
    sceneApi.resumeHistory()
    return clonedRootIds
  } catch {
    sceneApi.restoreAll()
    sceneApi.resumeHistory()
    return null
  }
}

export function backAlignedRunDepthOverrides(
  run: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
  depth: number,
): ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]> {
  const modules = cabinetModulesForRun(run, nodes)
  if (modules.length === 0) return []
  const backZ = runBackLineZ(modules)
  const overrides: Array<readonly [AnyNodeId, Partial<AnyNode>]> = []
  for (const module of modules) {
    const positionZ = backZ + depth / 2
    const parentShiftZ = positionZ - module.position[2]
    overrides.push([
      module.id as AnyNodeId,
      {
        depth,
        position: [module.position[0], module.position[1], positionZ],
      } as Partial<AnyNode>,
    ])
    for (const childId of module.children ?? []) {
      const child = nodes[childId as AnyNodeId]
      if (child?.type !== 'cabinet') continue
      overrides.push([
        child.id as AnyNodeId,
        {
          position: [child.position[0], child.position[1], child.position[2] - parentShiftZ],
        } as Partial<AnyNode>,
      ])
    }
    const wallChild = wallChildOf(module, nodes)
    if (wallChild) {
      overrides.push([
        wallChild.id as AnyNodeId,
        {
          position: [
            wallChild.position[0],
            wallChild.position[1],
            backAlignZ(depth, wallChild.depth),
          ],
        } as Partial<AnyNode>,
      ])
    }
  }
  return overrides
}

export function wallCornerWidthOverridesForDepthTargets({
  clampWidths = true,
  cornerIndex,
  depth,
  nodes,
  targets,
  widthMode = 'bridge',
}: {
  clampWidths?: boolean
  cornerIndex?: WallCornerDepthIndex
  depth: number
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
  targets: readonly CabinetEditableNode[]
  widthMode?: 'bridge' | 'corner-pair'
}): ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]> {
  const initialDepth = targets[0]?.depth
  if (typeof initialDepth !== 'number') return []
  const depthDelta = depth - initialDepth

  const targetIds = new Set(targets.map((target) => target.id as AnyNodeId))
  const indexedCorners = cornerIndex ?? buildWallCornerDepthIndex(nodes)
  const overrides = new Map<AnyNodeId, Partial<AnyNode>>()
  const setWidth = (
    node: CabinetModuleNode | null,
    requestedWidth: number,
    anchor: 'min' | 'max',
  ) => {
    if (!node) return
    const existing = overrides.get(node.id as AnyNodeId) as Partial<CabinetModuleNode> | undefined
    const existingPosition = existing?.position
    const currentWidth = typeof existing?.width === 'number' ? existing.width : node.width
    const width = clampWidths ? Math.max(0, requestedWidth) : requestedWidth
    const appliedWidthDelta = width - currentWidth
    const centerDelta = anchor === 'min' ? appliedWidthDelta / 2 : -appliedWidthDelta / 2
    overrides.set(node.id as AnyNodeId, {
      ...existing,
      width,
      position: [
        (existingPosition?.[0] ?? node.position[0]) + centerDelta,
        existingPosition?.[1] ?? node.position[1],
        existingPosition?.[2] ?? node.position[2],
      ],
    })
  }

  for (const corner of indexedCorners) {
    const wallLegRun = nodes[corner.wallLegRunId]
    if (wallLegRun?.type !== 'cabinet') continue
    const baseLegRun = corner.baseLegRunId ? nodes[corner.baseLegRunId] : undefined
    const bridgeRun = corner.bridgeRunId ? nodes[corner.bridgeRunId] : undefined
    const sourceModule = nodes[corner.sourceModuleId]
    const sourceRun = nodes[corner.sourceRunId]
    if (sourceModule?.type !== 'cabinet-module') continue
    const sourceWall = wallChildOf(sourceModule, nodes)
    const wallLegModules = cabinetModulesForRun(wallLegRun, nodes)
    const cornerWallFiller =
      wallLegModules.find((module) => module.name === 'Corner Wall Filler') ?? null
    const connectedWallInRun =
      wallLegModules.find((module) => module.name === 'Wall Cabinet') ?? null
    const connectedBase =
      baseLegRun?.type === 'cabinet'
        ? (cabinetModulesForRun(baseLegRun, nodes).find(
            (module) => module.name === 'Base Cabinet',
          ) ?? null)
        : null
    const connectedWall =
      connectedWallInRun ?? (connectedBase ? wallChildOf(connectedBase, nodes) : null)
    const bridgeModules =
      bridgeRun?.type === 'cabinet' ? cabinetModulesForRun(bridgeRun, nodes) : []
    const bridgeFiller =
      bridgeModules.find((module) => module.name === 'Wall Bridge Filler') ?? null
    const standaloneBridgeFiller = bridgeModules.length === 1 && bridgeModules[0] === bridgeFiller
    const anchor =
      bridgeFiller?.openSide === 'left'
        ? 'min'
        : bridgeFiller?.openSide === 'right'
          ? 'max'
          : corner.side === 'right'
            ? 'min'
            : 'max'
    const sourceDirectionChanged =
      (sourceWall && targetIds.has(sourceWall.id as AnyNodeId)) ||
      (bridgeRun?.type === 'cabinet' && targetIds.has(bridgeRun.id as AnyNodeId))
    const connectedDirectionChanged =
      (connectedWall && targetIds.has(connectedWall.id as AnyNodeId)) ||
      targetIds.has(wallLegRun.id as AnyNodeId)

    if (widthMode === 'bridge' && (sourceDirectionChanged || connectedDirectionChanged)) {
      const depthReferenceRun =
        connectedDirectionChanged && baseLegRun?.type === 'cabinet'
          ? baseLegRun
          : sourceRun?.type === 'cabinet'
            ? sourceRun
            : null
      const requestedWidth =
        depthReferenceRun?.type === 'cabinet'
          ? depthReferenceRun.depth - depth
          : (bridgeFiller?.width ?? 0) - depthDelta
      setWidth(bridgeFiller, requestedWidth, anchor)
      if (
        standaloneBridgeFiller &&
        bridgeRun?.type === 'cabinet' &&
        bridgeFiller &&
        sourceRun?.type === 'cabinet'
      ) {
        const fillerPatch = overrides.get(bridgeFiller.id as AnyNodeId) as
          | Partial<CabinetModuleNode>
          | undefined
        const bridgeWidth = fillerPatch?.width ?? bridgeFiller.width
        overrides.set(
          bridgeFiller.id as AnyNodeId,
          {
            ...fillerPatch,
            position: [0, bridgeFiller.position[1], 0],
          } as Partial<AnyNode>,
        )
        const bridgeSide =
          bridgeFiller.openSide === 'left'
            ? 'right'
            : bridgeFiller.openSide === 'right'
              ? 'left'
              : corner.side
        const bridgeWorldPosition = anchoredBridgeRunWorldPosition({
          sourceWallTop: sourceWall,
          sourceRun,
          bridgeWidth,
          side: bridgeSide,
          fallbackPosition: resolveCabinetWorldTransform(bridgeRun, nodes).position,
          nodes,
        })
        const frameParent = cabinetFrameParent(bridgeRun, nodes)
        overrides.set(
          bridgeRun.id as AnyNodeId,
          {
            ...(overrides.get(bridgeRun.id as AnyNodeId) ?? {}),
            position: frameParent
              ? worldToCabinetLocalPosition(frameParent, nodes, bridgeWorldPosition)
              : bridgeWorldPosition,
          } as Partial<AnyNode>,
        )
      }
    }
    if (
      widthMode === 'corner-pair' &&
      (sourceDirectionChanged || connectedDirectionChanged) &&
      cornerWallFiller &&
      connectedWall
    ) {
      const cornerAnchor = corner.side === 'right' ? 'min' : 'max'
      const connectedAnchor = corner.side === 'right' ? 'max' : 'min'
      setWidth(cornerWallFiller, cornerWallFiller.width + depthDelta, cornerAnchor)
      setWidth(connectedWall, connectedWall.width - depthDelta, connectedAnchor)
    }
  }

  return [...overrides] as ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
}

export function cornerSourceWidthOverridesForDerivedDepth(
  run: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
  depth: number,
): ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]> {
  const link = cornerDerivedRunLink(run.metadata)
  if (link?.role !== 'base-leg' || link.turnSide !== link.side) return []
  const sourceModule = nodes[link.sourceModuleId]
  const sourceRun = nodes[link.sourceRunId]
  if (sourceModule?.type !== 'cabinet-module' || sourceRun?.type !== 'cabinet') return []

  const width = Math.max(
    MIN_TRIMMED_CORNER_CONNECTED_WIDTH,
    sourceModule.width - (depth - run.depth),
  )
  const widthDelta = width - sourceModule.width
  const direction = link.side === 'right' ? 1 : -1
  const overrides: Array<readonly [AnyNodeId, Partial<AnyNode>]> = [
    [
      sourceModule.id as AnyNodeId,
      {
        width,
        position: [
          sourceModule.position[0] + (direction * widthDelta) / 2,
          sourceModule.position[1],
          sourceModule.position[2],
        ],
      } as Partial<AnyNode>,
    ],
  ]
  const wallChild = wallChildOf(sourceModule, nodes)
  if (wallChild) {
    overrides.push([
      wallChild.id as AnyNodeId,
      {
        width,
        position: [0, wallChild.position[1], backAlignZ(sourceModule.depth, wallChild.depth)],
      } as Partial<AnyNode>,
    ])
  }
  const sourceLink = cornerSourceLink(sourceModule.metadata)
  for (const linkedRunId of sourceLink?.linkedRunIds ?? []) {
    const linkedRun = nodes[linkedRunId]
    if (linkedRun?.type !== 'cabinet') continue
    const derivedLink = cornerDerivedRunLink(linkedRun.metadata)
    if (
      derivedLink?.role !== 'bridge' ||
      derivedLink.side !== link.side ||
      derivedLink.sourceModuleId !== sourceModule.id
    ) {
      continue
    }
    const bridge = cabinetModulesForRun(linkedRun, nodes).find(
      (module) => module.name === 'Wall Bridge Filler',
    )
    if (!bridge) continue
    const bridgeWidth = Math.max(0.01, bridge.width - widthDelta)
    const bridgeWidthDelta = bridgeWidth - bridge.width
    overrides.push([
      bridge.id as AnyNodeId,
      {
        width: bridgeWidth,
        position: [
          bridge.position[0] - (direction * bridgeWidthDelta) / 2,
          bridge.position[1],
          bridge.position[2],
        ],
      } as Partial<AnyNode>,
    ])
    const linkedMetadata = cabinetMetadataRecord(linkedRun.metadata)
    const linkedRevision =
      typeof linkedMetadata.cabinetLayoutRevision === 'number'
        ? linkedMetadata.cabinetLayoutRevision
        : 0
    overrides.push([
      linkedRun.id as AnyNodeId,
      {
        metadata: {
          ...linkedMetadata,
          cabinetLayoutRevision: linkedRevision + 1,
        },
      } as Partial<AnyNode>,
    ])
  }
  const metadata = cabinetMetadataRecord(sourceRun.metadata)
  const revision =
    typeof metadata.cabinetLayoutRevision === 'number' ? metadata.cabinetLayoutRevision : 0
  overrides.push([
    sourceRun.id as AnyNodeId,
    { metadata: { ...metadata, cabinetLayoutRevision: revision + 1 } } as Partial<AnyNode>,
  ])
  return overrides
}

export function cornerSourceModulesForRun(
  run: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): CabinetModuleNode[] {
  return cabinetModulesForRun(run, nodes).filter(
    (module) => cornerSourceLink(module.metadata) != null,
  )
}

export function cornerPinnedEndsForRun(
  modules: readonly CabinetModuleNode[],
): Partial<Record<'left' | 'right', boolean>> {
  if (modules.length === 0) return {}
  const sorted = sortRunModules(modules)
  const leftEdge = moduleMinX(sorted[0]!)
  const rightEdge = moduleMaxX(sorted.at(-1)!)
  const pinned: Partial<Record<'left' | 'right', boolean>> = {}
  for (const module of sorted) {
    const side = cornerSourceLink(module.metadata)?.side
    if (side === 'left' && Math.abs(moduleMinX(module) - leftEdge) <= CABINET_EDGE_EPSILON) {
      pinned.left = true
    }
    if (side === 'right' && Math.abs(moduleMaxX(module) - rightEdge) <= CABINET_EDGE_EPSILON) {
      pinned.right = true
    }
  }
  return pinned
}

function doorStack(shelfCount: number) {
  return [{ ...newCabinetCompartment('door'), shelfCount }]
}

function cloneCabinetStack(module: CabinetModuleNode): CabinetModuleNode['stack'] {
  return stackForCabinet(module).map((compartment) => ({
    ...compartment,
    id: newCabinetCompartment(compartment.type).id,
  }))
}

const STORAGE_COMPARTMENT_TYPES = new Set(['shelf', 'drawer', 'door'])

function sideAdditionStack(module: CabinetModuleNode): CabinetModuleNode['stack'] | undefined {
  const stack = stackForCabinet(module)
  return stack.every((compartment) => STORAGE_COMPARTMENT_TYPES.has(compartment.type))
    ? cloneCabinetStack(module)
    : defaultCabinetStack(module)
}

function cloneWallCabinetStack(
  sourceWallTop: CabinetModuleNode | null,
  shelfCount: number,
): CabinetModuleNode['stack'] {
  if (!sourceWallTop) return doorStack(shelfCount)
  return stackForCabinet(sourceWallTop).map((compartment) => ({ ...compartment }))
}

function inheritedShelfCount(module: CabinetModuleNode): number {
  const door = stackForCabinet(module).find((compartment) => compartment.type === 'door')
  return typeof door?.shelfCount === 'number' && door.shelfCount >= 0 ? door.shelfCount : 1
}

function runBackLineZ(modules: readonly Pick<CabinetModuleNode, 'position' | 'depth'>[]) {
  return Math.min(...modules.map((module) => module.position[2] - module.depth / 2))
}

export function cornerLinkedSourceModuleForRun(
  run: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): CabinetModuleNode | null {
  return cornerSourceModulesForRun(run, nodes)[0] ?? null
}

export function cornerStyleSourceForRun(
  run: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): { module: CabinetModuleNode; run: CabinetNode } | null {
  const directSourceModule = cornerLinkedSourceModuleForRun(run, nodes)
  if (directSourceModule) return { module: directSourceModule, run }

  const derivedLink = cornerDerivedRunLink(run.metadata)
  if (!derivedLink) return null

  const sourceRun = nodes[derivedLink.sourceRunId]
  const sourceModule = nodes[derivedLink.sourceModuleId]
  if (sourceRun?.type !== 'cabinet' || sourceModule?.type !== 'cabinet-module') return null
  return { module: sourceModule, run: sourceRun }
}

function applyCabinetRunStylePatch(
  sceneApi: SceneApi,
  run: CabinetNode,
  patch: CabinetRunStylePatch,
) {
  if (Object.keys(patch).length === 0) return

  sceneApi.update(run.id as AnyNodeId, patch as Partial<AnyNode>)
  for (const module of cabinetModulesForRun(run, sceneApi.nodes())) {
    sceneApi.update(module.id as AnyNodeId, patch as Partial<AnyNode>)
    const wallChild = wallChildOf(module, sceneApi.nodes())
    if (wallChild) {
      sceneApi.update(wallChild.id as AnyNodeId, patch as Partial<AnyNode>)
    }
  }
}

/**
 * Push a style patch onto every corner run linked to a source module. Styles
 * must reach the legs even when `syncDerivedCornerRun`'s geometric re-layout
 * bails (a wall drawn later blocks the layout, a leg gained extra modules),
 * so this applies the patch directly instead of riding on the layout sync.
 */
function applyStylePatchToLinkedCornerRuns(
  sceneApi: SceneApi,
  sourceModule: CabinetModuleNode,
  patch: CabinetRunStylePatch,
) {
  const link = cornerSourceLink(sourceModule.metadata)
  if (!link) return
  for (const runId of link.linkedRunIds) {
    const linkedRun = sceneApi.get<CabinetNode>(runId)
    if (linkedRun?.type !== 'cabinet') continue
    applyCabinetRunStylePatch(sceneApi, linkedRun, patch)
  }
}

export function syncCornerStyleGroupFromRun({
  run,
  patch,
  sceneApi,
}: {
  run: CabinetNode
  patch: CabinetRunStylePatch
  sceneApi: SceneApi
}): boolean {
  if (Object.keys(patch).length === 0) return false

  const source = cornerStyleSourceForRun(run, sceneApi.nodes())
  if (!source) return false

  const sourceRun = sceneApi.get<CabinetNode>(source.run.id as AnyNodeId) ?? source.run

  applyCabinetRunStylePatch(sceneApi, sourceRun, patch)
  const cornerSources = cornerSourceModulesForRun(sourceRun, sceneApi.nodes())
  const sourceModules =
    cornerSources.length > 0
      ? cornerSources
      : [sceneApi.get<CabinetModuleNode>(source.module.id as AnyNodeId) ?? source.module]

  for (const sourceModule of sourceModules) {
    const liveModule = sceneApi.get<CabinetModuleNode>(sourceModule.id as AnyNodeId) ?? sourceModule
    applyStylePatchToLinkedCornerRuns(sceneApi, liveModule, patch)
    syncCornerRunsFromSourceModule({
      module: liveModule,
      run: sceneApi.get<CabinetNode>(sourceRun.id as AnyNodeId) ?? sourceRun,
      sceneApi,
    })
  }
  return true
}

function chainModuleCenters(widths: number[]): number[] {
  const centers: number[] = []
  for (let index = 0; index < widths.length; index += 1) {
    if (index === 0) {
      centers.push(0)
      continue
    }
    centers.push(centers[index - 1]! + (widths[index - 1]! + widths[index]!) / 2)
  }
  return centers
}

function moduleWidthsFromPatches(
  patches: Array<{
    width: number
  }>,
): number[] {
  return patches.map((patch) => patch.width)
}

function rangesOverlap(minA: number, maxA: number, minB: number, maxB: number, epsilon = 1e-4) {
  return Math.min(maxA, maxB) - Math.max(minA, minB) > epsilon
}

function angleDelta(a: number, b: number) {
  return Math.atan2(Math.sin(a - b), Math.cos(a - b))
}

function runPositionFromBackLeft({
  backLeft,
  rotation,
  firstWidth,
  depth,
  y,
}: {
  backLeft: readonly [number, number]
  rotation: number
  firstWidth: number
  depth: number
  y: number
}): [number, number, number] {
  const pseudoRun = {
    position: [backLeft[0], y, backLeft[1]] as [number, number, number],
    rotation,
  }
  return runLocalToPlan(pseudoRun, [firstWidth / 2, 0, depth / 2])
}

function composePose(
  parentPosition: readonly [number, number, number],
  parentRotation: number,
  childPosition: readonly [number, number, number],
  childRotation = 0,
) {
  const cos = Math.cos(parentRotation)
  const sin = Math.sin(parentRotation)
  const [lx, ly, lz] = childPosition
  return {
    position: [
      parentPosition[0] + lx * cos + lz * sin,
      parentPosition[1] + ly,
      parentPosition[2] - lx * sin + lz * cos,
    ] as [number, number, number],
    rotation: parentRotation + childRotation,
  }
}

function resolveCabinetWorldTransform(
  node: CabinetNode | CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): { position: [number, number, number]; rotation: number } {
  const parent = node.parentId ? nodes[node.parentId as AnyNodeId] : null
  if (parent?.type === 'cabinet' || parent?.type === 'cabinet-module') {
    const worldParent: { position: [number, number, number]; rotation: number } =
      resolveCabinetWorldTransform(parent, nodes)
    return composePose(worldParent.position, worldParent.rotation, node.position, node.rotation)
  }
  return {
    position: [...node.position] as [number, number, number],
    rotation: node.rotation,
  }
}

function worldToCabinetLocalPosition(
  parent: CabinetNode | CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
  worldPosition: [number, number, number],
): [number, number, number] {
  const frame = resolveCabinetWorldTransform(parent, nodes)
  return planToRunLocal(
    frame,
    worldPosition[0],
    worldPosition[1] - frame.position[1],
    worldPosition[2],
  )
}

function worldToCabinetLocalRotation(
  parent: CabinetNode | CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
  worldRotation: number,
) {
  return worldRotation - resolveCabinetWorldTransform(parent, nodes).rotation
}

function positionAlongWorldAxis(
  origin: readonly [number, number, number],
  axis: readonly [number, number],
  distance: number,
): [number, number, number] {
  return [origin[0] + axis[0] * distance, origin[1], origin[2] + axis[1] * distance]
}

function anchoredBridgeRunWorldPosition({
  sourceWallTop,
  sourceRun,
  bridgeWidth,
  side,
  fallbackPosition,
  nodes,
}: {
  sourceWallTop: CabinetModuleNode | null
  sourceRun: CabinetNode
  bridgeWidth: number
  side: CornerSide
  fallbackPosition: [number, number, number]
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
}): [number, number, number] {
  const sourceWallWorld =
    sourceWallTop?.type === 'cabinet-module'
      ? resolveCabinetWorldTransform(sourceWallTop, nodes)
      : null
  const sourceRunWorld = resolveCabinetWorldTransform(sourceRun, nodes)
  const sourceAxis: [number, number] = [
    Math.cos(sourceRunWorld.rotation),
    -Math.sin(sourceRunWorld.rotation),
  ]

  return sourceWallWorld && typeof sourceWallTop?.width === 'number'
    ? positionAlongWorldAxis(
        sourceWallWorld.position,
        sourceAxis,
        (side === 'right' ? 1 : -1) * (sourceWallTop.width / 2 + bridgeWidth / 2),
      )
    : fallbackPosition
}

/** The cabinet-frame parent a derived corner run's placement is local to. */
function cabinetFrameParent(
  node: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): CabinetNode | CabinetModuleNode | null {
  const parent = node.parentId ? nodes[node.parentId as AnyNodeId] : null
  return parent?.type === 'cabinet' || parent?.type === 'cabinet-module' ? parent : null
}

function cornerSourceModulePatch({
  module,
  side,
  width,
}: {
  module: CabinetModuleNode
  side: CornerSide
  width: number
}): Pick<CabinetModuleNode, 'position' | 'width'> {
  const anchoredEdge = side === 'right' ? moduleMinX(module) : moduleMaxX(module)
  return {
    width,
    position: [
      side === 'right' ? anchoredEdge + width / 2 : anchoredEdge - width / 2,
      module.position[1],
      module.position[2],
    ],
  }
}

function adjustedCornerSourceModule(
  module: CabinetModuleNode,
  side: CornerSide,
  width: number,
): CabinetModuleNode {
  return {
    ...module,
    ...cornerSourceModulePatch({ module, side, width }),
  }
}

function resolveCornerEndSide({
  module,
  modules,
  preferredSide,
}: {
  module: CabinetModuleNode
  modules: CabinetModuleNode[]
  preferredSide: CornerSide
}): CornerSide | null {
  const extent = runLocalXExtent(modules)
  if (!extent) return null
  const atLeftEnd = Math.abs(moduleMinX(module) - extent.minX) <= CABINET_EDGE_EPSILON
  const atRightEnd = Math.abs(moduleMaxX(module) - extent.maxX) <= CABINET_EDGE_EPSILON

  if (preferredSide === 'left' && atLeftEnd) return 'left'
  if (preferredSide === 'right' && atRightEnd) return 'right'
  if (atLeftEnd !== atRightEnd) return atLeftEnd ? 'left' : 'right'
  return null
}

function resolveCabinetHostLevelId(
  node: CabinetNode | CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): AnyNodeId | null {
  const levelId = resolveLevelId(node as AnyNode, nodes as Record<string, AnyNode>)
  return levelId ? (levelId as AnyNodeId) : null
}

function overlappingPolygonXRangeWithinStrip(
  points: ReadonlyArray<{ x: number; z: number }>,
  minZ: number,
  maxZ: number,
): { minX: number; maxX: number } | null {
  const xs: number[] = []
  const withinStrip = (z: number) =>
    z >= minZ - WALL_CLEARANCE_EPSILON && z <= maxZ + WALL_CLEARANCE_EPSILON

  for (const point of points) {
    if (withinStrip(point.z)) xs.push(point.x)
  }

  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]!
    const b = points[(index + 1) % points.length]!
    const dz = b.z - a.z
    if (Math.abs(dz) <= WALL_CLEARANCE_EPSILON) continue
    for (const boundary of [minZ, maxZ]) {
      const t = (boundary - a.z) / dz
      if (t < -WALL_CLEARANCE_EPSILON || t > 1 + WALL_CLEARANCE_EPSILON) continue
      xs.push(a.x + (b.x - a.x) * t)
    }
  }

  if (xs.length === 0) return null
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
  }
}

function resolveWallLimitedWidth({
  backLeft,
  desiredWidth,
  depth,
  leadingOffset,
  nodes,
  rotation,
  sourceNode,
}: {
  backLeft: readonly [number, number]
  desiredWidth: number
  depth: number
  leadingOffset: number
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
  rotation: number
  sourceNode: CabinetNode | CabinetModuleNode
}): number {
  const hostLevelId = resolveCabinetHostLevelId(sourceNode, nodes)
  if (!hostLevelId) return desiredWidth

  const walls = Object.values(nodes).filter(
    (node): node is WallNode =>
      isNativeWall(node) && resolveLevelId(node, nodes as Record<string, AnyNode>) === hostLevelId,
  )
  if (walls.length === 0) return desiredWidth

  const candidateRun = {
    position: [backLeft[0], 0, backLeft[1]] as [number, number, number],
    rotation,
  }
  const runAxis: readonly [number, number] = [Math.cos(rotation), -Math.sin(rotation)]
  const miterData = calculateWallMiters(walls)
  let blockingDistance = Number.POSITIVE_INFINITY

  for (const wall of walls) {
    const wallDx = wall.end[0] - wall.start[0]
    const wallDz = wall.end[1] - wall.start[1]
    const wallLength = Math.hypot(wallDx, wallDz)
    if (wallLength <= WALL_CLEARANCE_EPSILON) continue
    const axisDot = (wallDx * runAxis[0] + wallDz * runAxis[1]) / wallLength
    if (Math.abs(axisDot) > 0.2) continue
    const footprint = getWallPlanFootprint(wall, miterData)
    if (footprint.length < 3) continue

    const localFootprint = footprint.map((point) => {
      const local = planToRunLocal(candidateRun, point.x, 0, point.y)
      return { x: local[0], z: local[2] }
    })
    const overlaps = [
      overlappingPolygonXRangeWithinStrip(localFootprint, 0, depth),
      overlappingPolygonXRangeWithinStrip(localFootprint, -depth, 0),
    ].filter((overlap): overlap is { minX: number; maxX: number } => overlap != null)
    if (overlaps.length === 0) continue

    for (const overlap of overlaps) {
      if (overlap.maxX <= WALL_CLEARANCE_EPSILON || overlap.minX <= WALL_CLEARANCE_EPSILON) {
        continue
      }
      blockingDistance = Math.min(blockingDistance, Math.max(0, overlap.minX))
    }
  }

  if (!Number.isFinite(blockingDistance)) return desiredWidth
  const cappedWidth = Math.min(desiredWidth, blockingDistance - leadingOffset)
  return Math.max(0, cappedWidth)
}

function resolveSideAddedModuleWidth({
  centerX,
  centerZ,
  depth,
  desiredWidth,
  nodes,
  run,
  side,
  sourceNode,
}: {
  centerX: number
  centerZ: number
  depth: number
  desiredWidth: number
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
  run: CabinetNode
  side: 'left' | 'right'
  sourceNode: CabinetNode | CabinetModuleNode
}): number {
  const hostLevelId = resolveCabinetHostLevelId(sourceNode, nodes)
  if (!hostLevelId) {
    return desiredWidth
  }

  const walls = Object.values(nodes).filter(
    (node): node is WallNode =>
      isNativeWall(node) && resolveLevelId(node, nodes as Record<string, AnyNode>) === hostLevelId,
  )
  if (walls.length === 0) return desiredWidth

  const runWorld = resolveCabinetWorldTransform(run, nodes)
  const miterData = calculateWallMiters(walls)
  const minZ = centerZ - depth / 2
  const maxZ = centerZ + depth / 2
  const anchorEdge = side === 'right' ? centerX - desiredWidth / 2 : centerX + desiredWidth / 2
  let cappedWidth = desiredWidth

  for (const wall of walls) {
    const footprint = getWallPlanFootprint(wall, miterData)
    if (footprint.length < 3) continue

    const overlap = overlappingPolygonXRangeWithinStrip(
      footprint.map((point) => {
        const local = planToRunLocal(runWorld, point.x, 0, point.y)
        return { x: local[0], z: local[2] }
      }),
      minZ,
      maxZ,
    )
    if (!overlap) continue

    if (side === 'right') {
      if (overlap.minX <= anchorEdge + WALL_CLEARANCE_EPSILON) continue
      cappedWidth = Math.min(cappedWidth, Math.max(0, overlap.minX - anchorEdge))
      continue
    }

    if (overlap.maxX >= anchorEdge - WALL_CLEARANCE_EPSILON) continue
    cappedWidth = Math.min(cappedWidth, Math.max(0, anchorEdge - overlap.maxX))
  }

  return cappedWidth
}

function resolveCornerSourceSideWallLimitedWidth({
  desiredWidth,
  module,
  nodes,
  run,
  side,
}: {
  desiredWidth: number
  module: CabinetModuleNode
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
  run: CabinetNode
  side: CornerSide
}): number {
  const hostLevelId = resolveCabinetHostLevelId(module, nodes)
  if (!hostLevelId) return desiredWidth

  const walls = Object.values(nodes).filter(
    (node): node is WallNode =>
      isNativeWall(node) && resolveLevelId(node, nodes as Record<string, AnyNode>) === hostLevelId,
  )
  if (walls.length === 0) return desiredWidth

  const runWorld = resolveCabinetWorldTransform(run, nodes)
  const miterData = calculateWallMiters(walls)
  const minZ = module.position[2] - module.depth / 2
  const maxZ = module.position[2] + module.depth / 2
  const centerZ = module.position[2]
  const fixedEdge = side === 'right' ? moduleMinX(module) : moduleMaxX(module)
  let cappedWidth = desiredWidth

  for (const wall of walls) {
    const footprint = getWallPlanFootprint(wall, miterData)
    if (footprint.length < 3) continue

    const localFootprint = footprint.map((point) => {
      const local = planToRunLocal(runWorld, point.x, 0, point.y)
      return { x: local[0], z: local[2] }
    })
    const footprintMinZ = Math.min(...localFootprint.map((point) => point.z))
    const footprintMaxZ = Math.max(...localFootprint.map((point) => point.z))
    if (
      centerZ < footprintMinZ - WALL_CLEARANCE_EPSILON ||
      centerZ > footprintMaxZ + WALL_CLEARANCE_EPSILON
    ) {
      continue
    }

    const overlap = overlappingPolygonXRangeWithinStrip(localFootprint, minZ, maxZ)
    if (!overlap) continue

    if (side === 'right') {
      if (overlap.maxX <= fixedEdge + WALL_CLEARANCE_EPSILON) continue
      const maxSourceRight = overlap.minX - module.depth
      if (maxSourceRight <= fixedEdge + desiredWidth + WALL_CLEARANCE_EPSILON) {
        cappedWidth = Math.min(cappedWidth, Math.max(0, maxSourceRight - fixedEdge))
      }
      continue
    }

    if (overlap.minX >= fixedEdge - WALL_CLEARANCE_EPSILON) continue
    const minSourceLeft = overlap.maxX + module.depth
    if (minSourceLeft >= fixedEdge - desiredWidth - WALL_CLEARANCE_EPSILON) {
      cappedWidth = Math.min(cappedWidth, Math.max(0, fixedEdge - minSourceLeft))
    }
  }

  return cappedWidth
}

function computeCornerRunLayout({
  module,
  run,
  nodes,
  side,
  turnSide = side,
  sourceModuleOverride,
  baseLegDepthOverride,
  minConnectedWidth = MIN_CORNER_CONNECTED_WIDTH,
}: {
  module: CabinetModuleNode
  run: CabinetNode
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
  side: CornerSide
  turnSide?: CornerSide
  sourceModuleOverride?: CabinetModuleNode
  baseLegDepthOverride?: number
  minConnectedWidth?: number
}) {
  const sourceModule = sourceModuleOverride ?? module
  const sourceDepth = sourceModule.depth
  const baseLegDepth = baseLegDepthOverride ?? CABINET_BASE_DEPTH
  const wallDepth = wallChildOf(sourceModule, nodes)?.depth ?? CABINET_WALL_DEPTH
  const wallCornerSpan = wallDepth
  const modules = cabinetModulesForRun(run, nodes).map((entry) =>
    entry.id === sourceModule.id ? sourceModule : entry,
  )
  const extent = runLocalXExtent(modules)
  if (!extent || modules.length === 0) return null
  const runWorld = resolveCabinetWorldTransform(run, nodes)

  const backZ = runBackLineZ(modules)
  const cornerX = side === 'right' ? extent.maxX : extent.minX
  const corner = runLocalToPlan(runWorld, [cornerX, 0, backZ])
  const sourceAxis: [number, number] = [Math.cos(runWorld.rotation), -Math.sin(runWorld.rotation)]
  const sign = side === 'right' ? 1 : -1
  const sourceWallConstraint = runWallConstraints(run, modules, nodes, {
    widthGrowth: baseLegDepth,
  })[side]
  const sideWallInset =
    turnSide === side && sourceWallConstraint.constrained
      ? Math.max(0, baseLegDepth - sourceWallConstraint.slack)
      : 0
  const shiftedCorner: [number, number] = [
    corner[0] + sign * (baseLegDepth - sideWallInset) * sourceAxis[0],
    corner[2] + sign * (baseLegDepth - sideWallInset) * sourceAxis[1],
  ]
  const legRotation =
    turnSide === 'right' ? runWorld.rotation - Math.PI / 2 : runWorld.rotation + Math.PI / 2
  const legAxis: [number, number] = [Math.cos(legRotation), -Math.sin(legRotation)]
  const connectedWidth = resolveWallLimitedWidth({
    backLeft:
      side === 'right'
        ? shiftedCorner
        : [
            shiftedCorner[0] - legAxis[0] * (sourceDepth + sourceModule.width),
            shiftedCorner[1] - legAxis[1] * (sourceDepth + sourceModule.width),
          ],
    desiredWidth: sourceModule.width,
    depth: baseLegDepth,
    leadingOffset: sourceDepth,
    nodes,
    rotation: legRotation,
    sourceNode: sourceModule,
  })
  if (connectedWidth < minConnectedWidth - WALL_CLEARANCE_EPSILON) return null
  const connectedShelfCount = inheritedShelfCount(module)

  const baseLegLength = sourceDepth + connectedWidth
  const baseFirstWidth = side === 'right' ? sourceDepth : connectedWidth
  const baseBackLeft: [number, number] =
    side === 'right'
      ? shiftedCorner
      : [
          shiftedCorner[0] - legAxis[0] * baseLegLength,
          shiftedCorner[1] - legAxis[1] * baseLegLength,
        ]
  const baseRunPosition = runPositionFromBackLeft({
    backLeft: baseBackLeft,
    rotation: legRotation,
    firstWidth: baseFirstWidth,
    depth: baseLegDepth,
    y: runWorld.position[1],
  })

  const wallLegLength = wallCornerSpan + connectedWidth
  const wallFirstWidth = side === 'right' ? wallCornerSpan : connectedWidth
  const wallBackLeft: [number, number] =
    side === 'right'
      ? shiftedCorner
      : [
          shiftedCorner[0] - legAxis[0] * wallLegLength,
          shiftedCorner[1] - legAxis[1] * wallLegLength,
        ]
  const wallRunPosition = runPositionFromBackLeft({
    backLeft: wallBackLeft,
    rotation: legRotation,
    firstWidth: wallFirstWidth,
    depth: CABINET_WALL_DEPTH,
    y: runWorld.position[1] + wallBottomHeightForTallAlignment(),
  })

  const bridgeWidth = Math.max(0, baseLegDepth - CABINET_WALL_DEPTH)
  const sourceCornerModule = side === 'right' ? modules.at(-1) : modules[0]
  if (!sourceCornerModule) return null
  const bridgeStartX =
    side === 'right' ? moduleMinX(sourceCornerModule) : moduleMinX(sourceCornerModule) - bridgeWidth
  const bridgeBackLeftPlan = runLocalToPlan(runWorld, [bridgeStartX, 0, backZ])
  const bridgeRunPosition = runPositionFromBackLeft({
    backLeft: [bridgeBackLeftPlan[0], bridgeBackLeftPlan[2]],
    rotation: runWorld.rotation,
    firstWidth: side === 'right' ? sourceCornerModule.width : bridgeWidth,
    depth: CABINET_WALL_DEPTH,
    y: runWorld.position[1] + wallBottomHeightForTallAlignment(),
  })
  const bridgeFillerStartX =
    side === 'right' ? moduleMaxX(sourceCornerModule) : moduleMinX(sourceCornerModule) - bridgeWidth
  const bridgeFillerBackLeftPlan = runLocalToPlan(runWorld, [bridgeFillerStartX, 0, backZ])
  const bridgeFillerRunPosition = runPositionFromBackLeft({
    backLeft: [bridgeFillerBackLeftPlan[0], bridgeFillerBackLeftPlan[2]],
    rotation: runWorld.rotation,
    firstWidth: bridgeWidth,
    depth: CABINET_WALL_DEPTH,
    y: runWorld.position[1] + wallBottomHeightForTallAlignment(),
  })

  return {
    baseRunPosition,
    wallRunPosition,
    bridgeRunPosition,
    bridgeFillerRunPosition,
    legRotation,
    connectedWidth,
    connectedShelfCount,
    bridgeWidth,
    sourceDepth,
    baseLegDepth,
    wallDepth,
    wallCornerSpan,
    sourceCornerWidth: sourceCornerModule.width,
  }
}

function resolveCornerAdditionLayout({
  module,
  run,
  nodes,
  side,
}: {
  module: CabinetModuleNode
  run: CabinetNode
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
  side: CornerSide
}): {
  sourceModule: CabinetModuleNode
  layout: NonNullable<ReturnType<typeof computeCornerRunLayout>>
  endSide: CornerSide
  turnSide: CornerSide
} | null {
  const modules = cabinetModulesForRun(run, nodes)
  const endSide = resolveCornerEndSide({ module, modules, preferredSide: side })
  if (!endSide) return null
  const turnSide = side
  const maxSourceWidth = resolveCornerSourceSideWallLimitedWidth({
    desiredWidth: module.width,
    module,
    nodes,
    run,
    side: endSide,
  })
  const sourceWasSideWallTrimmed = maxSourceWidth < module.width - CABINET_EDGE_EPSILON
  const minConnectedWidth = sourceWasSideWallTrimmed
    ? MIN_TRIMMED_CORNER_CONNECTED_WIDTH
    : MIN_CORNER_CONNECTED_WIDTH
  if (maxSourceWidth < minConnectedWidth - WALL_CLEARANCE_EPSILON) return null
  const initialSourceModule = sourceWasSideWallTrimmed
    ? adjustedCornerSourceModule(module, endSide, Number(maxSourceWidth.toFixed(4)))
    : module
  const directLayout = computeCornerRunLayout({
    module,
    run,
    nodes,
    side: endSide,
    turnSide,
    sourceModuleOverride: initialSourceModule,
    minConnectedWidth,
  })
  if (directLayout)
    return { sourceModule: initialSourceModule, layout: directLayout, endSide, turnSide }

  for (
    let sourceWidth = initialSourceModule.width - CORNER_WIDTH_SEARCH_STEP;
    sourceWidth >= minConnectedWidth - WALL_CLEARANCE_EPSILON;
    sourceWidth -= CORNER_WIDTH_SEARCH_STEP
  ) {
    const candidateModule = adjustedCornerSourceModule(
      module,
      endSide,
      Number(sourceWidth.toFixed(4)),
    )
    const layout = computeCornerRunLayout({
      module,
      run,
      nodes,
      side: endSide,
      turnSide,
      sourceModuleOverride: candidateModule,
      minConnectedWidth,
    })
    if (layout) return { sourceModule: candidateModule, layout, endSide, turnSide }
  }

  return null
}

type CabinetModulePatch = {
  name: string
  width: number
  moduleKind?: CabinetModuleNode['moduleKind']
  openSide?: CabinetModuleNode['openSide']
  cornerShelf?: boolean
  stack?: CabinetModuleNode['stack']
}

function uncoveredWallRunSegments({
  depth,
  modulePatches,
  parentId,
  position,
  rotation,
  sceneApi,
}: {
  depth: number
  modulePatches: CabinetModulePatch[]
  parentId: AnyNodeId
  position: [number, number, number]
  rotation: number
  sceneApi: SceneApi
}): Array<{ modulePatches: CabinetModulePatch[]; position: [number, number, number] }> {
  const moduleWidths = moduleWidthsFromPatches(modulePatches)
  const centers = chainModuleCenters(moduleWidths)
  const candidateModules = centers.map((center, index) => ({
    index,
    minX: center - moduleWidths[index]! / 2,
    maxX: center + moduleWidths[index]! / 2,
    minZ: -depth / 2,
    maxZ: depth / 2,
  }))

  const candidateRun = { position, rotation }
  const existingModules: Array<{
    minX: number
    maxX: number
    minZ: number
    maxZ: number
  }> = []

  for (const node of Object.values(sceneApi.nodes())) {
    if (node.type !== 'cabinet' || node.runTier !== 'wall') continue
    const nodeWorld = resolveCabinetWorldTransform(node, sceneApi.nodes())
    if (Math.abs(angleDelta(nodeWorld.rotation, rotation)) > 1e-3) continue
    if (Math.abs(nodeWorld.position[1] - position[1]) > 1e-3) continue

    const modules = cabinetModulesForRun(node, sceneApi.nodes())
    if (modules.length === 0) continue
    existingModules.push(
      ...modules.map((module) => {
        const world = runLocalToPlan(nodeWorld, module.position)
        const local = planToRunLocal(candidateRun, world[0], 0, world[2])
        return {
          minX: local[0] - module.width / 2,
          maxX: local[0] + module.width / 2,
          minZ: local[2] - module.depth / 2,
          maxZ: local[2] + module.depth / 2,
        }
      }),
    )
  }

  const uncoveredIndices = candidateModules
    .filter(
      (candidate) =>
        !existingModules.some(
          (existing) =>
            rangesOverlap(candidate.minX, candidate.maxX, existing.minX, existing.maxX) &&
            rangesOverlap(candidate.minZ, candidate.maxZ, existing.minZ, existing.maxZ),
        ),
    )
    .map((candidate) => candidate.index)

  if (uncoveredIndices.length === 0) return []

  const segments: Array<{
    modulePatches: CabinetModulePatch[]
    position: [number, number, number]
  }> = []
  let segmentStart = uncoveredIndices[0]!
  let previous = uncoveredIndices[0]!

  const pushSegment = (startIndex: number, endIndex: number) => {
    segments.push({
      modulePatches: modulePatches.slice(startIndex, endIndex + 1),
      position: runLocalToPlan(candidateRun, [centers[startIndex] ?? 0, 0, 0]),
    })
  }

  for (let index = 1; index < uncoveredIndices.length; index += 1) {
    const current = uncoveredIndices[index]!
    if (current === previous + 1) {
      previous = current
      continue
    }
    pushSegment(segmentStart, previous)
    segmentStart = current
    previous = current
  }

  pushSegment(segmentStart, previous)
  return segments
}

function upsertCabinetRunWithModules({
  depth,
  modulePatches,
  name,
  parentId,
  position,
  rotation,
  runTier,
  sceneApi,
  sourceRun,
}: {
  depth: number
  modulePatches: CabinetModulePatch[]
  name: string
  parentId: AnyNodeId
  position: [number, number, number]
  rotation: number
  runTier: CabinetNode['runTier']
  sceneApi: SceneApi
  sourceRun: CabinetNode
}): { runId: AnyNodeId; moduleIds: AnyNodeId[] } {
  const run = CabinetNodeSchema.parse({
    ...sourceRun,
    id: undefined,
    children: [],
    parentId,
    name,
    position,
    rotation,
    runTier,
    depth,
    carcassHeight: runTier === 'wall' ? CABINET_WALL_CARCASS_HEIGHT : sourceRun.carcassHeight,
    plinthHeight: runTier === 'base' ? sourceRun.plinthHeight : 0,
    toeKickDepth: runTier === 'base' ? sourceRun.toeKickDepth : 0,
    countertopThickness: runTier === 'base' ? sourceRun.countertopThickness : 0,
    countertopOverhang: runTier === 'base' ? sourceRun.countertopOverhang : 0,
    countertopBackOverhang: runTier === 'base' ? sourceRun.countertopBackOverhang : 0,
    withFinishedBack: runTier === 'base' ? sourceRun.withFinishedBack : false,
    showPlinth: runTier === 'base' ? sourceRun.showPlinth : false,
    withCountertop: runTier === 'base' ? sourceRun.withCountertop : false,
    barLedge: undefined,
    withWaterfall: false,
  })
  sceneApi.upsert(run as AnyNode, parentId)

  const centers = chainModuleCenters(modulePatches.map((module) => module.width))
  const moduleIds = modulePatches.map((patch, index) => {
    const module = CabinetModuleNodeSchema.parse({
      ...CabinetModuleNodeSchema.parse({}),
      name: patch.name,
      parentId: run.id,
      position: [centers[index] ?? 0, runTier === 'base' ? runModuleBaseY(run) : 0, 0],
      cabinetType: runTier === 'tall' ? 'tall' : 'base',
      width: patch.width,
      depth,
      carcassHeight: runTier === 'wall' ? CABINET_WALL_CARCASS_HEIGHT : run.carcassHeight,
      plinthHeight: 0,
      toeKickDepth: runTier === 'base' ? sourceRun.toeKickDepth : 0,
      countertopThickness: runTier === 'base' ? sourceRun.countertopThickness : 0,
      countertopOverhang: runTier === 'base' ? sourceRun.countertopOverhang : 0,
      showPlinth: false,
      withCountertop: false,
      frontGap: sourceRun.frontGap,
      frontStyle: sourceRun.frontStyle,
      frontOverlay: sourceRun.frontOverlay,
      handleStyle: sourceRun.handleStyle,
      handlePosition: sourceRun.handlePosition,
      moduleKind: patch.moduleKind ?? 'standard',
      ...(patch.openSide ? { openSide: patch.openSide } : {}),
      ...(patch.cornerShelf ? { cornerShelf: true } : {}),
      ...(patch.stack ? { stack: patch.stack } : {}),
    })
    sceneApi.upsert(module as AnyNode, run.id as AnyNodeId)
    return module.id as AnyNodeId
  })

  return { runId: run.id as AnyNodeId, moduleIds }
}

function childModuleByName(
  parent: CabinetNode | CabinetModuleNode,
  name: string,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
): CabinetModuleNode | null {
  for (const childId of parent.children ?? []) {
    const child = nodes[childId as AnyNodeId]
    if (child?.type === 'cabinet-module' && child.name === name) return child
  }
  return null
}

export function previewCornerAdditionLayout({
  module,
  run,
  nodes,
  side,
}: {
  module: CabinetModuleNode
  run: CabinetNode
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
  side: CornerSide
}): {
  connectedWidth: number
  sourceWidth: number
} | null {
  const resolved = resolveCornerAdditionLayout({ module, run, nodes, side })
  if (!resolved) return null
  return {
    connectedWidth: resolved.layout.connectedWidth,
    sourceWidth: Math.min(resolved.sourceModule.width, resolved.layout.connectedWidth),
  }
}

function setCabinetSelectionProxy(sceneApi: SceneApi, id: AnyNodeId, proxyId: AnyNodeId) {
  const live = sceneApi.get<CabinetNode | CabinetModuleNode>(id)
  if (!live || (live.type !== 'cabinet' && live.type !== 'cabinet-module')) return
  sceneApi.update(id, {
    metadata: withSelectionProxyMetadata(live.metadata, proxyId),
  } as Partial<AnyNode>)
}

function cornerSelectionRootId(sourceRun: CabinetNode, derivedRunId: AnyNodeId): AnyNodeId {
  return selectionProxyIdFromMetadata(sourceRun.metadata)
    ? derivedRunId
    : (sourceRun.id as AnyNodeId)
}

type CornerBaseLayout = 'full' | 'width-only' | 'preserve-connected-widths'

function syncDerivedCornerRun({
  baseLayout,
  role,
  run,
  sourceModule,
  sourceRun,
  side,
  turnSide,
  sceneApi,
}: {
  baseLayout: CornerBaseLayout
  role: CornerDerivedRunRole
  run: CabinetNode
  sourceModule: CabinetModuleNode
  sourceRun: CabinetNode
  side: CornerSide
  turnSide: CornerSide
  sceneApi: SceneApi
}) {
  if (baseLayout !== 'full' && role === 'bridge') return

  const sourceDepth = sourceModule.depth

  const layout = computeCornerRunLayout({
    module: sourceModule,
    run: sourceRun,
    nodes: sceneApi.nodes(),
    side,
    turnSide,
    baseLegDepthOverride: role === 'base-leg' ? run.depth : undefined,
  })
  if (!layout) return

  const modules = cabinetModulesForRun(run, sceneApi.nodes())
  if (modules.length === 0) return

  const fullSpecs =
    role === 'base-leg'
      ? side === 'right'
        ? [
            ['Corner Filler', sourceDepth, 'right', 'corner-filler', true],
            ['Base Cabinet', layout.connectedWidth, 'left', 'standard', false],
          ]
        : [
            ['Base Cabinet', layout.connectedWidth, 'right', 'standard', false],
            ['Corner Filler', sourceDepth, 'left', 'corner-filler', true],
          ]
      : role === 'wall-leg'
        ? side === 'right'
          ? [
              ['Corner Wall Filler', layout.wallCornerSpan, 'right', 'corner-filler', true],
              ['Wall Cabinet', layout.connectedWidth, 'left', 'standard', false],
            ]
          : [
              ['Wall Cabinet', layout.connectedWidth, 'right', 'standard', false],
              ['Corner Wall Filler', layout.wallCornerSpan, 'left', 'corner-filler', true],
            ]
        : side === 'right'
          ? [
              ['Wall Corner Cabinet', layout.sourceCornerWidth, 'right', 'standard', false],
              ['Wall Bridge Filler', layout.bridgeWidth, 'left', 'corner-filler', true],
            ]
          : [
              ['Wall Bridge Filler', layout.bridgeWidth, 'right', 'corner-filler', true],
              ['Wall Corner Cabinet', layout.sourceCornerWidth, 'left', 'standard', false],
            ]

  const fullNames = fullSpecs.map(([name]) => name)
  const fullWidths = fullSpecs.map(([, width]) => width as number)
  const fullCenters = chainModuleCenters(fullWidths)
  const specByName = new Map(
    fullSpecs.map(([name, width, openSide, moduleKind, cornerShelf]) => [
      name,
      {
        width: width as number,
        openSide: openSide as CabinetModuleNode['openSide'],
        moduleKind: moduleKind as CabinetModuleNode['moduleKind'],
        cornerShelf: cornerShelf as boolean,
      },
    ]),
  )

  const currentSpecs = modules
    .map((entry) => {
      const spec = specByName.get(entry.name)
      if (spec) return { ...spec }
      if (baseLayout === 'full') return null
      return {
        width: entry.width,
        openSide: entry.openSide,
        moduleKind: entry.moduleKind,
        cornerShelf: entry.cornerShelf,
      }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry != null)
  if (currentSpecs.length !== modules.length) return
  if (baseLayout === 'preserve-connected-widths' && (role === 'base-leg' || role === 'wall-leg')) {
    const fillerName = role === 'base-leg' ? 'Corner Filler' : 'Corner Wall Filler'
    modules.forEach((entry, index) => {
      if (entry.name !== fillerName) currentSpecs[index]!.width = entry.width
    })
  }
  if (baseLayout === 'width-only' && (role === 'base-leg' || role === 'wall-leg')) {
    const fillerName = role === 'base-leg' ? 'Corner Filler' : 'Corner Wall Filler'
    const connectedName = role === 'base-leg' ? 'Base Cabinet' : 'Wall Cabinet'
    const fillerIndex = modules.findIndex((entry) => entry.name === fillerName)
    const connectedIndex = modules.findIndex((entry) => entry.name === connectedName)
    if (fillerIndex >= 0 && connectedIndex >= 0) {
      const pairWidth = modules[fillerIndex]!.width + modules[connectedIndex]!.width
      const currentConnectedWidth = modules[connectedIndex]!.width
      const minConnectedWidth = Math.min(currentConnectedWidth, MIN_CABINET_WIDTH)
      const maxConnectedWidth = Math.max(currentConnectedWidth, MAX_CABINET_WIDTH)
      currentSpecs[connectedIndex]!.width = Math.min(
        maxConnectedWidth,
        Math.max(minConnectedWidth, pairWidth - currentSpecs[fillerIndex]!.width),
      )
    }
  }
  const currentWidths = currentSpecs.map((entry) => entry.width)
  const currentCenters = chainModuleCenters(currentWidths)

  if (baseLayout !== 'full' && (role === 'base-leg' || role === 'wall-leg')) {
    const nextTotalWidth = currentWidths.reduce((sum, width) => sum + width, 0)
    const fixedEdge =
      side === 'right'
        ? Math.min(...modules.map((entry) => entry.position[0] - entry.width / 2))
        : Math.max(...modules.map((entry) => entry.position[0] + entry.width / 2)) - nextTotalWidth
    let cursor = fixedEdge
    const nextPositions = currentWidths.map((width) => {
      const positionX = cursor + width / 2
      cursor += width
      return positionX
    })
    const fillerName = role === 'base-leg' ? 'Corner Filler' : 'Corner Wall Filler'
    const anchorModuleIndex = modules.findIndex((entry) => entry.name === fillerName)
    const anchorModule = modules[anchorModuleIndex]
    const canonicalAnchorIndex = anchorModule ? fullNames.indexOf(anchorModule.name) : -1
    if (anchorModule && canonicalAnchorIndex >= 0) {
      const rotation = layout.legRotation
      const layoutRunPosition =
        role === 'base-leg' ? layout.baseRunPosition : layout.wallRunPosition
      const anchorWorldPosition = runLocalToPlan({ position: layoutRunPosition, rotation }, [
        fullCenters[canonicalAnchorIndex] ?? 0,
        0,
        0,
      ])
      const runWorldPosition = runLocalToPlan({ position: anchorWorldPosition, rotation }, [
        -(nextPositions[anchorModuleIndex] ?? 0),
        0,
        -anchorModule.position[2],
      ])
      const frameParent = cabinetFrameParent(run, sceneApi.nodes()) ?? sourceRun
      const runPosition = worldToCabinetLocalPosition(
        frameParent,
        sceneApi.nodes(),
        runWorldPosition,
      )
      const localRotation = worldToCabinetLocalRotation(frameParent, sceneApi.nodes(), rotation)
      const positionChanged = runPosition.some(
        (value, index) => Math.abs(value - run.position[index]!) > CABINET_EDGE_EPSILON,
      )
      if (
        positionChanged ||
        Math.abs(angleDelta(localRotation, run.rotation)) > CABINET_EDGE_EPSILON
      ) {
        sceneApi.update(
          run.id as AnyNodeId,
          { position: runPosition, rotation: localRotation } as Partial<AnyNode>,
        )
      }
    }
    modules.forEach((entry, index) => {
      const spec = currentSpecs[index]
      if (!spec) return
      const positionX = nextPositions[index] ?? entry.position[0]
      sceneApi.update(
        entry.id as AnyNodeId,
        {
          width: spec.width,
          position: [positionX, entry.position[1], entry.position[2]],
        } as Partial<AnyNode>,
      )
      const parentShiftX = positionX - entry.position[0]
      const sourceLink = cornerSourceLink(entry.metadata)
      const sourceEdgeShift =
        sourceLink?.side === 'right'
          ? positionX + spec.width / 2 - (entry.position[0] + entry.width / 2)
          : sourceLink?.side === 'left'
            ? positionX - spec.width / 2 - (entry.position[0] - entry.width / 2)
            : parentShiftX
      for (const childId of entry.children ?? []) {
        const child = sceneApi.get<CabinetNode>(childId as AnyNodeId)
        if (child?.type !== 'cabinet') continue
        const derivedLink = cornerDerivedRunLink(child.metadata)
        if (derivedLink?.sourceModuleId === entry.id && derivedLink.sourceRunId === run.id) {
          sceneApi.update(
            child.id as AnyNodeId,
            {
              position: [
                child.position[0] + sourceEdgeShift - parentShiftX,
                child.position[1],
                child.position[2],
              ],
            } as Partial<AnyNode>,
          )
          continue
        }
        sceneApi.update(
          child.id as AnyNodeId,
          {
            position: [child.position[0] - parentShiftX, child.position[1], child.position[2]],
          } as Partial<AnyNode>,
        )
      }
      const liveRun = sceneApi.get<CabinetNode>(run.id as AnyNodeId) ?? run
      for (const childId of liveRun.children ?? []) {
        const child = sceneApi.get<CabinetNode>(childId as AnyNodeId)
        if (child?.type !== 'cabinet') continue
        const derivedLink = cornerDerivedRunLink(child.metadata)
        if (
          derivedLink?.role !== 'base-leg' ||
          derivedLink.sourceModuleId !== entry.id ||
          derivedLink.sourceRunId !== run.id
        ) {
          continue
        }
        sceneApi.update(
          child.id as AnyNodeId,
          {
            position: [child.position[0] + sourceEdgeShift, child.position[1], child.position[2]],
          } as Partial<AnyNode>,
        )
      }
      const wallChild = wallChildOf(entry, sceneApi.nodes())
      if (wallChild) {
        const offsetX =
          role === 'base-leg' && entry.name === 'Base Cabinet'
            ? (side === 'right' ? 1 : -1) * (layout.wallCornerSpan - sourceDepth)
            : 0
        sceneApi.update(
          wallChild.id as AnyNodeId,
          {
            width: spec.width,
            position: [offsetX, wallChild.position[1], wallChild.position[2]],
          } as Partial<AnyNode>,
        )
      }
    })
    bumpCabinetRunLayoutRevision(sceneApi, sceneApi.get<CabinetNode>(run.id as AnyNodeId) ?? run)
    return
  }

  const firstName = modules[0]!.name
  const firstIndex = fullNames.indexOf(firstName)
  if (firstIndex < 0) return

  const sourceWallTop = wallChildOf(sourceModule, sceneApi.nodes())
  const isStandaloneBridgeFillerRun =
    role === 'bridge' && modules.length === 1 && modules[0]?.name === 'Wall Bridge Filler'
  const bridgeAnchorPosition = isStandaloneBridgeFillerRun
    ? anchoredBridgeRunWorldPosition({
        sourceWallTop,
        sourceRun,
        bridgeWidth: layout.bridgeWidth,
        side,
        fallbackPosition: layout.bridgeFillerRunPosition,
        nodes: sceneApi.nodes(),
      })
    : null

  const anchorPosition =
    role === 'base-leg'
      ? layout.baseRunPosition
      : role === 'wall-leg'
        ? layout.wallRunPosition
        : isStandaloneBridgeFillerRun
          ? (bridgeAnchorPosition ?? layout.bridgeFillerRunPosition)
          : layout.bridgeRunPosition
  const sourceRunWorld = resolveCabinetWorldTransform(sourceRun, sceneApi.nodes())
  const rotation = role === 'bridge' ? sourceRunWorld.rotation : layout.legRotation
  const depth = role === 'bridge' ? layout.wallDepth : run.depth
  const depthAdjustedAnchorPosition =
    role !== 'base-leg' && !isStandaloneBridgeFillerRun
      ? runLocalToPlan({ position: anchorPosition, rotation }, [
          0,
          0,
          (depth - layout.wallDepth) / 2,
        ])
      : anchorPosition
  const runWorldPosition = isStandaloneBridgeFillerRun
    ? depthAdjustedAnchorPosition
    : runLocalToPlan({ position: depthAdjustedAnchorPosition, rotation }, [
        fullCenters[firstIndex] ?? 0,
        0,
        0,
      ])
  const frameParent = cabinetFrameParent(run, sceneApi.nodes()) ?? sourceRun
  const runPosition = worldToCabinetLocalPosition(frameParent, sceneApi.nodes(), runWorldPosition)
  const localRotation = worldToCabinetLocalRotation(frameParent, sceneApi.nodes(), rotation)

  sceneApi.update(
    run.id as AnyNodeId,
    {
      position: runPosition,
      rotation: localRotation,
      depth,
      carcassHeight: role === 'base-leg' ? sourceRun.carcassHeight : CABINET_WALL_CARCASS_HEIGHT,
      plinthHeight: role === 'base-leg' ? sourceRun.plinthHeight : 0,
      toeKickDepth: role === 'base-leg' ? sourceRun.toeKickDepth : 0,
      countertopThickness: role === 'base-leg' ? sourceRun.countertopThickness : 0,
      countertopOverhang: role === 'base-leg' ? sourceRun.countertopOverhang : 0,
      countertopBackOverhang: role === 'base-leg' ? sourceRun.countertopBackOverhang : 0,
      withFinishedBack: role === 'base-leg' ? sourceRun.withFinishedBack : false,
      showPlinth: role === 'base-leg' ? sourceRun.showPlinth : false,
      withCountertop: role === 'base-leg' ? sourceRun.withCountertop : false,
      frontStyle: sourceRun.frontStyle,
      frontOverlay: sourceRun.frontOverlay,
      handleStyle: sourceRun.handleStyle,
      handlePosition: sourceRun.handlePosition,
    } as Partial<AnyNode>,
  )

  modules.forEach((entry, index) => {
    const spec = specByName.get(entry.name)
    if (!spec) return
    sceneApi.update(
      entry.id as AnyNodeId,
      {
        width: spec.width,
        depth,
        carcassHeight: role === 'base-leg' ? sourceRun.carcassHeight : CABINET_WALL_CARCASS_HEIGHT,
        position: [
          currentCenters[index] ?? 0,
          role === 'base-leg' ? runModuleBaseY(sourceRun) : 0,
          role === 'base-leg' ? backAnchoredModuleZ(entry.position[2], entry.depth, depth) : 0,
        ],
        toeKickDepth: role === 'base-leg' ? sourceRun.toeKickDepth : 0,
        countertopThickness: role === 'base-leg' ? sourceRun.countertopThickness : 0,
        countertopOverhang: role === 'base-leg' ? sourceRun.countertopOverhang : 0,
        moduleKind: spec.moduleKind,
        openSide: spec.openSide,
        cornerShelf: spec.cornerShelf,
        frontStyle: sourceRun.frontStyle,
        frontOverlay: sourceRun.frontOverlay,
        handleStyle: sourceRun.handleStyle,
        handlePosition: sourceRun.handlePosition,
        stack:
          role === 'base-leg' && entry.name === 'Base Cabinet'
            ? cloneCabinetStack(sourceModule)
            : doorStack(layout.connectedShelfCount),
        metadata: entry.metadata,
      } as Partial<AnyNode>,
    )
  })

  if (role === 'base-leg') {
    const connectedBaseModule = childModuleByName(
      sceneApi.get<CabinetNode>(run.id as AnyNodeId) ?? run,
      'Base Cabinet',
      sceneApi.nodes(),
    )
    if (connectedBaseModule) {
      ensureWallCabinetAbove({
        module: connectedBaseModule,
        run: sceneApi.get<CabinetNode>(run.id as AnyNodeId) ?? run,
        sceneApi,
        shelfCount: layout.connectedShelfCount,
        openSide: connectedBaseModule.openSide,
        offsetX: (side === 'right' ? 1 : -1) * (layout.wallCornerSpan - layout.sourceDepth),
        wallDepth: CABINET_WALL_DEPTH,
      })
    }
  }

  bumpCabinetRunLayoutRevision(sceneApi, sceneApi.get<CabinetNode>(run.id as AnyNodeId) ?? run)
}

export function syncCornerRunsFromSourceModule({
  baseLayout = 'full',
  module,
  previousModule,
  run,
  sceneApi,
}: {
  baseLayout?: CornerBaseLayout
  module: CabinetModuleNode
  previousModule?: CabinetModuleNode
  run: CabinetNode
  sceneApi: SceneApi
}) {
  const link = cornerSourceLink(module.metadata)
  if (!link) return
  if (previousModule) {
    const previousEdge =
      link.side === 'left' ? moduleMinX(previousModule) : moduleMaxX(previousModule)
    const nextEdge = link.side === 'left' ? moduleMinX(module) : moduleMaxX(module)
    const edgeShift = nextEdge - previousEdge
    if (Math.abs(edgeShift) > CABINET_EDGE_EPSILON) {
      for (const runId of link.linkedRunIds) {
        const linkedRun = sceneApi.get<CabinetNode>(runId)
        if (linkedRun?.type !== 'cabinet' || linkedRun.parentId !== run.id) continue
        sceneApi.update(
          linkedRun.id as AnyNodeId,
          {
            position: [
              linkedRun.position[0] + edgeShift,
              linkedRun.position[1],
              linkedRun.position[2],
            ],
          } as Partial<AnyNode>,
        )
      }
    }
  }
  for (const runId of link.linkedRunIds) {
    const linkedRun = sceneApi.get<CabinetNode>(runId)
    if (linkedRun?.type !== 'cabinet') continue
    const derivedLink = cornerDerivedRunLink(linkedRun.metadata)
    if (!derivedLink) continue
    syncDerivedCornerRun({
      baseLayout,
      role: derivedLink.role,
      run: linkedRun,
      sourceModule: module,
      sourceRun: run,
      side: derivedLink.side,
      turnSide: derivedLink.turnSide,
      sceneApi,
    })
  }
}

export function syncCornerRunsFromRunSources({
  baseLayout = 'full',
  previousModules = [],
  run,
  sceneApi,
}: {
  baseLayout?: CornerBaseLayout
  previousModules?: readonly CabinetModuleNode[]
  run: CabinetNode
  sceneApi: SceneApi
}) {
  const effectiveBaseLayout =
    baseLayout === 'width-only' && !cornerDerivedRunLink(run.metadata)
      ? 'preserve-connected-widths'
      : baseLayout
  const previousModulesById = new Map(previousModules.map((module) => [module.id, module]))
  for (const sourceModule of cornerSourceModulesForRun(run, sceneApi.nodes())) {
    const previousModule = previousModulesById.get(sourceModule.id)
    const sourceLink = previousModule ? cornerSourceLink(sourceModule.metadata) : null
    if (previousModule && sourceLink) {
      const previousEdge =
        sourceLink.side === 'left' ? moduleMinX(previousModule) : moduleMaxX(previousModule)
      const nextEdge =
        sourceLink.side === 'left' ? moduleMinX(sourceModule) : moduleMaxX(sourceModule)
      const edgeShift = nextEdge - previousEdge
      if (Math.abs(edgeShift) > CABINET_EDGE_EPSILON) {
        // Move the direct leg first so it stays attached even when a wall makes
        // the canonical corner re-layout reject the otherwise valid live shape.
        for (const linkedRunId of sourceLink.linkedRunIds) {
          const linkedRun = sceneApi.get<CabinetNode>(linkedRunId)
          if (linkedRun?.type !== 'cabinet' || linkedRun.parentId !== run.id) continue
          sceneApi.update(
            linkedRun.id as AnyNodeId,
            {
              position: [
                linkedRun.position[0] + edgeShift,
                linkedRun.position[1],
                linkedRun.position[2],
              ],
            } as Partial<AnyNode>,
          )
        }
      }
    }
    syncCornerRunsFromSourceModule({
      baseLayout: effectiveBaseLayout,
      module: sourceModule,
      run,
      sceneApi,
    })
  }
}

export function previewCornerRunsFromRunSources({
  baseLayout = 'full',
  initialOverrides = [],
  previousModules = [],
  run,
  sceneApi,
}: {
  baseLayout?: CornerBaseLayout
  initialOverrides?: ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
  previousModules?: readonly CabinetModuleNode[]
  run: CabinetNode
  sceneApi: SceneApi
}): ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]> {
  const overrides = new Map<AnyNodeId, Partial<AnyNode>>()
  for (const [id, patch] of initialOverrides) {
    overrides.set(id, { ...(overrides.get(id) ?? {}), ...patch } as Partial<AnyNode>)
  }
  const previewNodes = { ...sceneApi.nodes() }
  for (const [id, patch] of overrides) {
    const current = previewNodes[id]
    if (current) previewNodes[id] = { ...current, ...patch } as AnyNode
  }
  const previewSceneApi: SceneApi = {
    ...sceneApi,
    get: <N extends AnyNode = AnyNode>(id: AnyNodeId) => previewNodes[id] as N | undefined,
    nodes: () => previewNodes,
    update: (id, patch) => {
      overrides.set(id, { ...(overrides.get(id) ?? {}), ...patch } as Partial<AnyNode>)
      const current = previewNodes[id]
      if (current) previewNodes[id] = { ...current, ...patch } as AnyNode
    },
    markDirty: () => {},
  }

  syncCornerRunsFromRunSources({
    baseLayout,
    previousModules,
    run,
    sceneApi: previewSceneApi,
  })
  return [...overrides]
}

/**
 * Insert a new base module flush against the anchor's side (or the run's
 * outer edge with no anchor). A full run is reflowed when the anchor has a
 * flush neighbor, subject to wall and filler capacity.
 */
export function planCabinetModuleSideAddition({
  anchorModule,
  nodes,
  run,
  side,
}: {
  anchorModule: CabinetModuleNode | null
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
  run: CabinetNode
  side: 'left' | 'right'
}): CabinetModuleNode | null {
  const modules = cabinetModulesForRun(run, nodes)
  const directX = sideInsertX({
    anchorModule,
    modules,
    side,
    width: CABINET_BASE_WIDTH,
    epsilon: CABINET_EDGE_EPSILON,
  })
  const x =
    directX ??
    (anchorModule
      ? side === 'left'
        ? moduleMinX(anchorModule) - CABINET_BASE_WIDTH / 2
        : moduleMaxX(anchorModule) + CABINET_BASE_WIDTH / 2
      : null)
  if (x == null) return null
  const sortedModules = sortRunModules(modules)
  const depthSource =
    anchorModule ?? (side === 'left' ? sortedModules[0] : sortedModules.at(-1)) ?? null
  const depth = depthSource?.depth ?? run.depth
  const z = depthSource ? backAnchoredModuleZ(depthSource.position[2], depthSource.depth, depth) : 0
  const structureSource = anchorModule ?? depthSource
  const width = resolveSideAddedModuleWidth({
    centerX: x,
    centerZ: z,
    depth,
    desiredWidth: CABINET_BASE_WIDTH,
    nodes,
    run,
    side,
    sourceNode: depthSource ?? run,
  })
  if (width < MIN_CORNER_CONNECTED_WIDTH - WALL_CLEARANCE_EPSILON) return null
  const module = CabinetModuleNodeSchema.parse({
    name: `Base Cabinet ${modules.length + 1}`,
    parentId: run.id,
    position: [
      side === 'left' ? x + (CABINET_BASE_WIDTH - width) / 2 : x - (CABINET_BASE_WIDTH - width) / 2,
      runModuleBaseY(run),
      z,
    ],
    width,
    depth,
    carcassHeight: run.carcassHeight,
    plinthHeight: run.plinthHeight,
    toeKickDepth: run.toeKickDepth,
    countertopThickness: 0,
    countertopOverhang: run.countertopOverhang,
    showPlinth: false,
    withCountertop: false,
    frontGap: structureSource?.frontGap ?? run.frontGap,
    frontStyle: structureSource?.frontStyle ?? run.frontStyle,
    frontOverlay: structureSource?.frontOverlay ?? run.frontOverlay,
    handleStyle: structureSource?.handleStyle ?? run.handleStyle,
    handlePosition: structureSource?.handlePosition ?? run.handlePosition,
    ...(structureSource ? { stack: sideAdditionStack(structureSource) } : {}),
  })
  if (directX == null && anchorModule) {
    const insertionPlan = planRunModuleInsertion({
      modules,
      insertion: {
        id: module.id,
        position: module.position,
        width: module.width,
      },
      wallConstraints: runWallConstraints(run, modules, nodes),
      fillerIds: new Set(
        modules
          .filter((candidate) => candidate.moduleKind === 'corner-filler')
          .map((candidate) => candidate.id),
      ),
      preserveEnds: cornerPinnedEndsForRun(modules),
    })
    if (!insertionPlan.ok) return null
  }
  return module
}

export function addCabinetModuleSide({
  anchorModule,
  run,
  sceneApi,
  side,
}: {
  anchorModule: CabinetModuleNode | null
  run: CabinetNode
  sceneApi: SceneApi
  side: 'left' | 'right'
}): AnyNodeId | null {
  const nodes = sceneApi.nodes()
  const modules = cabinetModulesForRun(run, nodes)
  const directX = sideInsertX({
    anchorModule,
    modules,
    side,
    width: CABINET_BASE_WIDTH,
    epsilon: CABINET_EDGE_EPSILON,
  })
  const module = planCabinetModuleSideAddition({
    anchorModule,
    nodes,
    run,
    side,
  })
  if (!module) return null
  let committedModule = module
  if (directX == null && anchorModule) {
    const result = planRunModuleInsertion({
      modules,
      insertion: {
        id: module.id,
        position: module.position,
        width: module.width,
      },
      wallConstraints: runWallConstraints(run, modules, nodes),
      fillerIds: new Set(
        modules
          .filter((candidate) => candidate.moduleKind === 'corner-filler')
          .map((candidate) => candidate.id),
      ),
      preserveEnds: cornerPinnedEndsForRun(modules),
    })
    if (!result.ok) return null
    for (const planned of result.modules) {
      sceneApi.update(planned.id as AnyNodeId, {
        position: planned.position,
        width: planned.width,
      })
    }
    committedModule = CabinetModuleNodeSchema.parse({
      ...module,
      position: result.inserted.position,
      width: result.inserted.width,
    })
  }
  sceneApi.upsert(committedModule as AnyNode, run.id as AnyNodeId)
  bumpCabinetRunLayoutRevision(sceneApi, run)
  return committedModule.id
}

/**
 * Spawn an L corner off one open end of a base run: a perpendicular base leg
 * with a corner pocket filler plus cabinet, a matching wall leg, and a short
 * wall bridge above the source run's corner cabinet so the top corner doesn't
 * read empty.
 */
export function addCornerRun({
  module,
  run,
  sceneApi,
  side,
}: {
  module: CabinetModuleNode
  run: CabinetNode
  sceneApi: SceneApi
  side: 'left' | 'right'
}): AnyNodeId | null {
  const liveRun = sceneApi.get<CabinetNode>(run.id as AnyNodeId) ?? run
  const liveModule = sceneApi.get<CabinetModuleNode>(module.id as AnyNodeId) ?? module
  if (liveRun.runTier !== 'base' || resolveCabinetType(liveModule, liveRun) !== 'base') {
    return null
  }

  const resolved = resolveCornerAdditionLayout({
    module: liveModule,
    run: liveRun,
    nodes: sceneApi.nodes(),
    side,
  })
  if (!resolved) return null
  const { layout, sourceModule: resolvedSourceModule, endSide, turnSide } = resolved
  let sourceModule = liveModule
  let sourceRun = liveRun
  if (
    resolvedSourceModule.width < liveModule.width - CABINET_EDGE_EPSILON ||
    layout.connectedWidth < liveModule.width - CABINET_EDGE_EPSILON
  ) {
    const sourcePatch = cornerSourceModulePatch({
      module: liveModule,
      side: endSide,
      width: Math.min(resolvedSourceModule.width, layout.connectedWidth),
    })
    sceneApi.update(liveModule.id as AnyNodeId, sourcePatch as Partial<AnyNode>)
    const existingWallTop = wallChildOf(liveModule, sceneApi.nodes())
    if (existingWallTop) {
      sceneApi.update(
        existingWallTop.id as AnyNodeId,
        {
          width: layout.connectedWidth,
        } as Partial<AnyNode>,
      )
    }
    sourceModule = sceneApi.get<CabinetModuleNode>(liveModule.id as AnyNodeId) ?? liveModule
    sourceRun = sceneApi.get<CabinetNode>(liveRun.id as AnyNodeId) ?? liveRun
  }
  const resolvedLayout = computeCornerRunLayout({
    module: sourceModule,
    run: sourceRun,
    nodes: sceneApi.nodes(),
    side: endSide,
    turnSide,
    minConnectedWidth:
      sourceModule.width < MIN_CORNER_CONNECTED_WIDTH - CABINET_EDGE_EPSILON
        ? MIN_TRIMMED_CORNER_CONNECTED_WIDTH
        : MIN_CORNER_CONNECTED_WIDTH,
  })
  if (!resolvedLayout) return null
  const {
    baseRunPosition,
    wallRunPosition,
    bridgeFillerRunPosition,
    legRotation,
    connectedWidth,
    connectedShelfCount,
    bridgeWidth,
    sourceDepth,
    baseLegDepth,
    wallDepth,
    wallCornerSpan,
  } = resolvedLayout
  const runWorld = resolveCabinetWorldTransform(sourceRun, sceneApi.nodes())
  const sourceWallChildId = ensureWallCabinetAbove({
    module: sourceModule,
    run: sourceRun,
    sceneApi,
    shelfCount: connectedShelfCount,
    openSide: endSide,
  })
  const existingWallTop = sourceWallChildId
    ? (sceneApi.get<CabinetModuleNode>(sourceWallChildId) ?? null)
    : wallChildOf(sourceModule, sceneApi.nodes())
  const baseLocalPosition = worldToCabinetLocalPosition(
    sourceRun,
    sceneApi.nodes(),
    baseRunPosition,
  )
  const baseLocalRotation = worldToCabinetLocalRotation(sourceRun, sceneApi.nodes(), legRotation)
  const baseModules =
    endSide === 'right'
      ? [
          {
            name: 'Corner Filler',
            width: sourceDepth,
            moduleKind: 'corner-filler' as const,
            openSide: 'right' as const,
            cornerShelf: true,
            stack: doorStack(connectedShelfCount),
          },
          {
            name: 'Base Cabinet',
            width: connectedWidth,
            openSide: 'left' as const,
            stack: cloneCabinetStack(sourceModule),
          },
        ]
      : [
          {
            name: 'Base Cabinet',
            width: connectedWidth,
            openSide: 'right' as const,
            stack: cloneCabinetStack(sourceModule),
          },
          {
            name: 'Corner Filler',
            width: sourceDepth,
            moduleKind: 'corner-filler' as const,
            openSide: 'left' as const,
            cornerShelf: true,
            stack: doorStack(connectedShelfCount),
          },
        ]

  const baseLeg = upsertCabinetRunWithModules({
    depth: baseLegDepth,
    modulePatches: baseModules,
    name: 'Corner Base Run',
    parentId: sourceRun.id as AnyNodeId,
    position: baseLocalPosition,
    rotation: baseLocalRotation,
    runTier: 'base',
    sceneApi,
    sourceRun,
  })
  const selectionRootId = cornerSelectionRootId(sourceRun, baseLeg.runId)
  const linkedRunIds: AnyNodeId[] = [baseLeg.runId]
  const baseLegLiveMetadata = sceneApi.get<CabinetNode>(baseLeg.runId)?.metadata ?? {}
  const baseLegMetadata = cabinetMetadataRecord(baseLegLiveMetadata)
  sceneApi.update(baseLeg.runId, {
    metadata: {
      ...(selectionRootId === baseLeg.runId
        ? baseLegMetadata
        : withSelectionProxyMetadata(baseLegLiveMetadata, selectionRootId)),
      cabinetCornerDerivedRun: {
        role: 'base-leg',
        side: endSide,
        turnSide,
        sourceModuleId: sourceModule.id as AnyNodeId,
        sourceRunId: sourceRun.id as AnyNodeId,
      },
    },
  } as Partial<AnyNode>)
  for (const moduleId of baseLeg.moduleIds) {
    setCabinetSelectionProxy(sceneApi, moduleId, selectionRootId)
  }
  const baseLegRunNode = sceneApi.get<CabinetNode>(baseLeg.runId) ?? sourceRun
  const cornerFillerModule =
    childModuleByName(baseLegRunNode, 'Corner Filler', sceneApi.nodes()) ??
    sceneApi.get<CabinetModuleNode>(
      baseLeg.moduleIds[endSide === 'right' ? 0 : 1] ?? baseLeg.moduleIds[0]!,
    )
  const connectedBaseModule =
    childModuleByName(baseLegRunNode, 'Base Cabinet', sceneApi.nodes()) ??
    sceneApi.get<CabinetModuleNode>(
      baseLeg.moduleIds[endSide === 'right' ? 1 : 0] ?? baseLeg.moduleIds[0]!,
    )

  if (cornerFillerModule) {
    if (bridgeWidth >= MIN_CORNER_BRIDGE_WIDTH) {
      const bridgeRunWorldPosition = anchoredBridgeRunWorldPosition({
        sourceWallTop: existingWallTop,
        sourceRun,
        bridgeWidth,
        side: endSide,
        fallbackPosition: bridgeFillerRunPosition,
        nodes: sceneApi.nodes(),
      })
      const bridgeRunLocalPosition = worldToCabinetLocalPosition(
        cornerFillerModule,
        sceneApi.nodes(),
        bridgeRunWorldPosition,
      )
      const bridgeRunLocalRotation = worldToCabinetLocalRotation(
        cornerFillerModule,
        sceneApi.nodes(),
        runWorld.rotation,
      )
      const bridgeRun = upsertCabinetRunWithModules({
        depth: wallDepth,
        modulePatches: [
          {
            name: 'Wall Bridge Filler',
            width: bridgeWidth,
            moduleKind: 'corner-filler',
            openSide: endSide === 'right' ? 'left' : 'right',
            cornerShelf: true,
            stack: doorStack(connectedShelfCount),
          },
        ],
        name: 'Corner Wall Bridge',
        parentId: cornerFillerModule.id as AnyNodeId,
        position: bridgeRunLocalPosition,
        rotation: bridgeRunLocalRotation,
        runTier: 'wall',
        sceneApi,
        sourceRun,
      })
      linkedRunIds.push(bridgeRun.runId)
      const bridgeRunLiveMetadata = sceneApi.get<CabinetNode>(bridgeRun.runId)?.metadata ?? {}
      const bridgeRunMetadata = cabinetMetadataRecord(bridgeRunLiveMetadata)
      sceneApi.update(bridgeRun.runId, {
        metadata: {
          ...(selectionRootId === bridgeRun.runId
            ? bridgeRunMetadata
            : withSelectionProxyMetadata(bridgeRunLiveMetadata, selectionRootId)),
          cabinetCornerDerivedRun: {
            role: 'bridge',
            side: endSide,
            turnSide,
            sourceModuleId: sourceModule.id as AnyNodeId,
            sourceRunId: sourceRun.id as AnyNodeId,
          },
        },
      } as Partial<AnyNode>)
      for (const moduleId of bridgeRun.moduleIds) {
        setCabinetSelectionProxy(sceneApi, moduleId, selectionRootId)
      }
    }
    const wallModuleCenters = chainModuleCenters([wallCornerSpan, connectedWidth])
    const cornerWallFillerCenter =
      endSide === 'right' ? (wallModuleCenters[0] ?? 0) : (wallModuleCenters[1] ?? 0)
    const cornerWallFillerWorldPosition = runLocalToPlan(
      { position: wallRunPosition, rotation: legRotation },
      [cornerWallFillerCenter, 0, 0],
    )
    const wallFillerRun = upsertCabinetRunWithModules({
      depth: CABINET_WALL_DEPTH,
      modulePatches: [
        {
          name: 'Corner Wall Filler',
          width: wallCornerSpan,
          moduleKind: 'corner-filler',
          openSide: endSide === 'right' ? 'right' : 'left',
          cornerShelf: true,
          stack: doorStack(connectedShelfCount),
        },
      ],
      name: 'Corner Wall Run',
      parentId: cornerFillerModule.id as AnyNodeId,
      position: worldToCabinetLocalPosition(
        cornerFillerModule,
        sceneApi.nodes(),
        cornerWallFillerWorldPosition,
      ),
      rotation: worldToCabinetLocalRotation(cornerFillerModule, sceneApi.nodes(), legRotation),
      runTier: 'wall',
      sceneApi,
      sourceRun,
    })
    linkedRunIds.push(wallFillerRun.runId)
    const wallFillerRunLiveMetadata = sceneApi.get<CabinetNode>(wallFillerRun.runId)?.metadata ?? {}
    const wallFillerRunMetadata = cabinetMetadataRecord(wallFillerRunLiveMetadata)
    sceneApi.update(wallFillerRun.runId, {
      metadata: {
        ...(selectionRootId === wallFillerRun.runId
          ? wallFillerRunMetadata
          : withSelectionProxyMetadata(wallFillerRunLiveMetadata, selectionRootId)),
        cabinetCornerDerivedRun: {
          role: 'wall-leg',
          side: endSide,
          turnSide,
          sourceModuleId: sourceModule.id as AnyNodeId,
          sourceRunId: sourceRun.id as AnyNodeId,
        },
      },
    } as Partial<AnyNode>)
    for (const moduleId of wallFillerRun.moduleIds) {
      setCabinetSelectionProxy(sceneApi, moduleId, selectionRootId)
    }
  }

  if (connectedBaseModule) {
    const wallChildId = ensureWallCabinetAbove({
      module: connectedBaseModule,
      run: sceneApi.get<CabinetNode>(baseLeg.runId) ?? baseLegRunNode,
      sceneApi,
      shelfCount: connectedShelfCount,
      openSide: connectedBaseModule.openSide,
      offsetX: (endSide === 'right' ? 1 : -1) * (wallCornerSpan - sourceDepth),
      wallDepth: CABINET_WALL_DEPTH,
    })
    if (wallChildId) {
      setCabinetSelectionProxy(sceneApi, wallChildId, selectionRootId)
    }
  }

  const liveSourceMetadata =
    sceneApi.get<CabinetModuleNode>(sourceModule.id as AnyNodeId)?.metadata ?? {}
  const sourceMetadata = cabinetMetadataRecord(liveSourceMetadata)
  const existingSourceLink = cornerSourceLink(liveSourceMetadata)
  sceneApi.update(
    sourceModule.id as AnyNodeId,
    {
      metadata: {
        ...sourceMetadata,
        cabinetCornerSourceLink: {
          side: endSide,
          linkedRunIds: [
            ...new Set([...(existingSourceLink?.linkedRunIds ?? []), ...linkedRunIds]),
          ],
        },
      },
    } as Partial<AnyNode>,
  )

  bumpCabinetRunLayoutRevision(sceneApi, sourceRun)
  return connectedBaseModule?.id ?? null
}

type CabinetWorldBox = {
  center: readonly [number, number, number]
  depth: number
  height: number
  rotation: number
  width: number
}

function cabinetWorldBoxesOverlap(a: CabinetWorldBox, b: CabinetWorldBox) {
  const aTop = a.center[1] + a.height
  const bTop = b.center[1] + b.height
  if (Math.min(aTop, bTop) - Math.max(a.center[1], b.center[1]) <= CABINET_EDGE_EPSILON) {
    return false
  }

  const axes = [
    [Math.cos(a.rotation), -Math.sin(a.rotation)],
    [Math.sin(a.rotation), Math.cos(a.rotation)],
    [Math.cos(b.rotation), -Math.sin(b.rotation)],
    [Math.sin(b.rotation), Math.cos(b.rotation)],
  ] as const
  const aXAxis = axes[0]
  const aZAxis = axes[1]
  const bXAxis = axes[2]
  const bZAxis = axes[3]
  const dx = b.center[0] - a.center[0]
  const dz = b.center[2] - a.center[2]

  for (const axis of axes) {
    const centerDistance = Math.abs(dx * axis[0] + dz * axis[1])
    const aRadius =
      (a.width / 2) * Math.abs(aXAxis[0] * axis[0] + aXAxis[1] * axis[1]) +
      (a.depth / 2) * Math.abs(aZAxis[0] * axis[0] + aZAxis[1] * axis[1])
    const bRadius =
      (b.width / 2) * Math.abs(bXAxis[0] * axis[0] + bXAxis[1] * axis[1]) +
      (b.depth / 2) * Math.abs(bZAxis[0] * axis[0] + bZAxis[1] * axis[1])
    if (centerDistance >= aRadius + bRadius - CABINET_EDGE_EPSILON) return false
  }
  return true
}

function isWallTierModule(
  module: CabinetModuleNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
) {
  const parent = module.parentId ? nodes[module.parentId as AnyNodeId] : undefined
  if (parent?.type === 'cabinet') return parent.runTier === 'wall'
  return parent?.type === 'cabinet-module' && wallChildOf(parent, nodes)?.id === module.id
}

export function wallChildAdditionOverlaps(
  module: CabinetModuleNode,
  run: CabinetNode,
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>,
  {
    depth = CABINET_WALL_DEPTH,
    offsetX = 0,
  }: {
    depth?: number
    offsetX?: number
  } = {},
) {
  const hostLevelId = resolveCabinetHostLevelId(run, nodes)
  const moduleWorld = resolveCabinetWorldTransform(module, nodes)
  const candidatePose = composePose(moduleWorld.position, moduleWorld.rotation, [
    offsetX,
    wallBottomHeightForTallAlignment() - module.position[1],
    backAlignZ(module.depth, depth),
  ])
  const candidate: CabinetWorldBox = {
    center: candidatePose.position,
    depth,
    height: CABINET_WALL_CARCASS_HEIGHT,
    rotation: candidatePose.rotation,
    width: module.width,
  }

  return Object.values(nodes).some((node) => {
    if (node?.type !== 'cabinet-module' || !isWallTierModule(node, nodes)) return false
    if (hostLevelId && resolveCabinetHostLevelId(node, nodes) !== hostLevelId) return false
    const pose = resolveCabinetWorldTransform(node, nodes)
    return cabinetWorldBoxesOverlap(candidate, {
      center: pose.position,
      depth: node.depth,
      height: node.carcassHeight,
      rotation: pose.rotation,
      width: node.width,
    })
  })
}

/**
 * Nest a wall cabinet (or chimney hood) above a base module. Returns the new
 * node id, or null when the module already carries one / isn't a base unit.
 */
export function addWallChildAbove({
  kind,
  module,
  run,
  sceneApi,
  openSide,
  frontOverlay = 'full',
  offsetX = 0,
  wallDepth = CABINET_WALL_DEPTH,
}: {
  kind: 'cabinet' | 'hood'
  module: CabinetModuleNode
  run: CabinetNode
  sceneApi: SceneApi
  openSide?: CabinetModuleNode['openSide']
  frontOverlay?: CabinetModuleNode['frontOverlay']
  offsetX?: number
  wallDepth?: number
}): AnyNodeId | null {
  const liveModule = sceneApi.get<CabinetModuleNode>(module.id as AnyNodeId) ?? module
  const liveRun = sceneApi.get<CabinetNode>(run.id as AnyNodeId) ?? run
  if (resolveCabinetType(liveModule, liveRun) !== 'base') return null
  if (wallChildOf(liveModule, sceneApi.nodes())) return null
  if (
    wallChildAdditionOverlaps(liveModule, liveRun, sceneApi.nodes(), {
      depth: wallDepth,
      offsetX,
    })
  ) {
    return null
  }

  const isHood = kind === 'hood'
  const carcassHeight = isHood
    ? Math.max(0.4, hoodCompartmentHeight('hood-pyramid'))
    : CABINET_WALL_CARCASS_HEIGHT
  const wall = CabinetModuleNodeSchema.parse({
    name: isHood ? 'Chimney' : 'Wall Cabinet',
    parentId: module.id,
    // Wall cabinet top aligns with the default tall cabinet top.
    position: [
      offsetX,
      wallBottomHeightForTallAlignment() - liveModule.position[1],
      backAlignZ(liveModule.depth, wallDepth),
    ],
    width: liveModule.width,
    depth: wallDepth,
    carcassHeight,
    plinthHeight: 0,
    toeKickDepth: 0,
    countertopThickness: 0,
    countertopOverhang: 0,
    showPlinth: false,
    withCountertop: false,
    stack: isHood ? [newCabinetCompartment('hood-pyramid')] : doorStack(1),
    frontStyle: liveModule.frontStyle,
    frontOverlay,
    handleStyle: liveModule.handleStyle,
    handlePosition: liveModule.handlePosition,
    ...(openSide ? { openSide } : {}),
  })
  sceneApi.upsert(wall as AnyNode, liveModule.id as AnyNodeId)
  sceneApi.markDirty(liveModule.id as AnyNodeId)
  return wall.id
}

function ensureWallCabinetAbove({
  module,
  run,
  sceneApi,
  shelfCount,
  openSide,
  offsetX = 0,
  wallDepth,
}: {
  module: CabinetModuleNode
  run: CabinetNode
  sceneApi: SceneApi
  shelfCount: number
  openSide?: CabinetModuleNode['openSide']
  offsetX?: number
  wallDepth?: number
}): AnyNodeId | null {
  const existingWall = wallChildOf(module, sceneApi.nodes())
  if (existingWall) {
    const depth = wallDepth ?? existingWall.depth
    sceneApi.update(
      existingWall.id as AnyNodeId,
      {
        width: module.width,
        depth,
        carcassHeight: CABINET_WALL_CARCASS_HEIGHT,
        position: [
          offsetX,
          wallBottomHeightForTallAlignment() - module.position[1],
          backAlignZ(module.depth, depth),
        ],
        frontStyle: module.frontStyle,
        frontOverlay: module.frontOverlay,
        handleStyle: module.handleStyle,
        handlePosition: module.handlePosition,
        stack: cloneWallCabinetStack(existingWall, shelfCount),
        ...(openSide ? { openSide } : {}),
      } as Partial<AnyNode>,
    )
    return existingWall.id as AnyNodeId
  }

  const wallChildId = addWallChildAbove({
    kind: 'cabinet',
    module,
    run,
    sceneApi,
    openSide,
    frontOverlay: module.frontOverlay,
    offsetX,
    wallDepth,
  })
  if (!wallChildId) return null

  const addedWall = sceneApi.get<CabinetModuleNode>(wallChildId)
  const depth = wallDepth ?? addedWall?.depth ?? CABINET_WALL_DEPTH
  sceneApi.update(wallChildId, {
    depth,
    ...(addedWall
      ? {
          position: [offsetX, addedWall.position[1], backAlignZ(module.depth, depth)],
        }
      : {}),
    stack: doorStack(shelfCount),
  } as Partial<AnyNode>)
  return wallChildId
}

/** Convert a base module to a tall unit (deletes any nested wall cabinet). */
export function switchCabinetToTall({
  module,
  run,
  sceneApi,
}: {
  module: CabinetModuleNode
  run: CabinetNode
  sceneApi: SceneApi
}): boolean {
  if (resolveCabinetType(module, run) !== 'base') return false
  const wallChild = wallChildOf(module, sceneApi.nodes())
  if (wallChild) sceneApi.delete(wallChild.id as AnyNodeId)
  sceneApi.update(
    module.id as AnyNodeId,
    {
      name: 'Tall Cabinet',
      cabinetType: 'tall',
      depth: CABINET_TALL_DEPTH,
      position: [
        module.position[0],
        runModuleBaseY(run),
        backAnchoredModuleZ(module.position[2], module.depth, CABINET_TALL_DEPTH),
      ],
      carcassHeight: CABINET_TALL_CARCASS_HEIGHT,
      plinthHeight: CABINET_TALL_PLINTH_HEIGHT,
      toeKickDepth: 0.075,
      showPlinth: false,
      countertopThickness: 0,
      countertopOverhang: run.countertopOverhang,
      withCountertop: false,
      stack: doorStack(3),
    } as Partial<AnyNode>,
  )
  bumpCabinetRunLayoutRevision(sceneApi, run)
  return true
}

/** Convert a tall module back to a base unit matching the run's dimensions. */
export function switchCabinetToBase({
  module,
  run,
  sceneApi,
}: {
  module: CabinetModuleNode
  run: CabinetNode
  sceneApi: SceneApi
}): boolean {
  if (resolveCabinetType(module, run) !== 'tall') return false
  sceneApi.update(
    module.id as AnyNodeId,
    {
      name: 'Base Cabinet',
      cabinetType: 'base',
      depth: run.depth,
      position: [
        module.position[0],
        runModuleBaseY(run),
        backAnchoredModuleZ(module.position[2], module.depth, run.depth),
      ],
      carcassHeight: run.carcassHeight,
      plinthHeight: run.plinthHeight,
      toeKickDepth: run.toeKickDepth,
      showPlinth: false,
      countertopThickness: 0,
      countertopOverhang: run.countertopOverhang,
      withCountertop: false,
      stack: doorStack(1),
    } as Partial<AnyNode>,
  )
  bumpCabinetRunLayoutRevision(sceneApi, run)
  return true
}
