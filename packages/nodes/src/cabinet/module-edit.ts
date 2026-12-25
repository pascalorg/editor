import {
  type AnyNodeId,
  CabinetModuleNode,
  type CabinetNode,
  type SceneApi,
} from '@pascal-app/core'
import { applyCabinetModuleInsertion, cabinetModuleForRunInsertion } from './insertion'
import { cabinetModulePanelContext } from './panel-context'
import { cabinetModuleSupportsPresets } from './panel-visibility'
import { type CabinetPresetId, cabinetPresetById } from './presets'
import { type CabinetEditableNode, planCabinetPresetReflow, reflowRunModules } from './run-edit'
import { moduleMaxX, moduleMinX, planRunModuleInsertion, runWallConstraints } from './run-layout'
import {
  applyCabinetModuleFrontPatch,
  backAlignZ,
  bumpCabinetRunLayoutRevision,
  type CabinetRunStylePatch,
  cabinetModulesForRun,
  cornerPinnedEndsForRun,
  runModuleBaseY,
  syncCornerRunsFromRunSources,
  syncCornerRunsFromSourceModule,
  syncCornerStyleGroupFromRun,
  wallChildOf,
} from './run-ops'
import {
  backAnchoredModuleZ,
  type CabinetCompartment,
  clampCabinetCarcassHeightForStack,
  minCabinetCarcassHeightForStack,
} from './stack'
import { type StagedEdit, stageSceneEdit } from './stage-edit'

type Nodes = ReturnType<SceneApi['nodes']>
type ModulePatch = Partial<CabinetModuleNode>
export type PlannedModule = Pick<CabinetModuleNode, 'id' | 'position' | 'width'>

const RUN_LAYOUT_KEYS = ['stack', 'carcassHeight', 'cabinetType', 'position', 'depth', 'width']
const FRONT_KEYS = ['frontStyle', 'frontOverlay', 'handleStyle', 'handlePosition'] as const

const runOf = (module: CabinetModuleNode, nodes: Nodes) =>
  cabinetModulePanelContext(module, nodes)?.parentRun

function shareFrontGap(scene: SceneApi, run: CabinetNode, frontGap: number) {
  scene.update(run.id, { frontGap })
  for (const module of cabinetModulesForRun(run, scene.nodes())) {
    scene.update(module.id, { frontGap })
    const wall = wallChildOf(module, scene.nodes())
    if (wall) scene.update(wall.id, { frontGap })
  }
  bumpCabinetRunLayoutRevision(scene, scene.get<CabinetNode>(run.id) ?? run)
  syncCornerStyleGroupFromRun({ run, patch: { frontGap }, sceneApi: scene })
}

/**
 * Writes fields of a module (or of a run without modules) and what they carry along: neighbours
 * make room, the wall cabinet stays against the wall, corner legs follow. False when the run has no
 * room for it; the caller drops the edit.
 */
export function writeCabinetModule(
  scene: SceneApi,
  node: CabinetEditableNode,
  input: Partial<CabinetEditableNode>,
): boolean {
  if (node.type === 'cabinet') {
    scene.update(node.id, input)
    return true
  }
  const patch = { ...input } as ModulePatch
  const context = cabinetModulePanelContext(node, scene.nodes())
  const run = context?.parentRun
  if (typeof patch.carcassHeight === 'number')
    patch.carcassHeight = clampCabinetCarcassHeightForStack(node, patch.carcassHeight, patch.stack)
  const front = Object.fromEntries(
    FRONT_KEYS.filter((key) => key in patch).map((key) => [key, patch[key]]),
  ) as CabinetRunStylePatch
  if (Object.keys(front).length)
    applyCabinetModuleFrontPatch({ module: node, patch: front, sceneApi: scene })
  if (run && typeof patch.frontGap === 'number') {
    shareFrontGap(scene, run, patch.frontGap)
    return true
  }
  if (context?.reflowModule && typeof patch.width === 'number')
    return reflowRunModules({
      modules: cabinetModulesForRun(context.parentRun, scene.nodes()),
      parentRun: context.parentRun,
      patch,
      sceneApi: scene,
      selected: node,
    })
  if (run && typeof patch.depth === 'number')
    patch.position = [
      patch.position?.[0] ?? node.position[0],
      patch.position?.[1] ?? node.position[1],
      backAnchoredModuleZ(node.position[2], node.depth, patch.depth),
    ]
  scene.update(node.id, patch)
  const live = scene.get<CabinetModuleNode>(node.id)!
  if (context?.reflowModule && RUN_LAYOUT_KEYS.some((key) => key in patch)) {
    bumpCabinetRunLayoutRevision(scene, context.parentRun)
    syncCornerRunsFromSourceModule({
      module: live,
      previousModule: node,
      run: scene.get<CabinetNode>(context.parentRun.id) ?? context.parentRun,
      sceneApi: scene,
    })
  }
  const wall = 'depth' in patch ? wallChildOf(live, scene.nodes()) : null
  if (wall)
    scene.update(wall.id, {
      position: [wall.position[0], wall.position[1], backAlignZ(live.depth, wall.depth)],
    })
  return true
}

/** A tall cabinet stands where its wall cabinet hung. */
function clearAbove(scene: SceneApi, node: CabinetEditableNode, patch: ModulePatch) {
  if (node.type !== 'cabinet-module' || patch.cabinetType !== 'tall') return
  const wall = wallChildOf(node, scene.nodes())
  if (wall) scene.delete(wall.id)
}

export function writeCabinetStack(
  scene: SceneApi,
  node: CabinetEditableNode,
  stack: CabinetCompartment[],
  extra: ModulePatch = {},
): boolean {
  const patch: ModulePatch = { ...extra, stack }
  const minimum = minCabinetCarcassHeightForStack({ ...node, stack })
  if ((patch.carcassHeight ?? node.carcassHeight) < minimum) patch.carcassHeight = minimum
  if (!writeCabinetModule(scene, node, patch as Partial<CabinetEditableNode>)) return false
  clearAbove(scene, node, patch)
  return true
}

/** The kitchen item a module becomes, in its place; false when the run has no room for it. */
export function writeKitchenReplacement(
  scene: SceneApi,
  node: CabinetModuleNode,
  presetId: CabinetPresetId,
): boolean {
  if (!cabinetModuleSupportsPresets(node)) return false
  const context = cabinetModulePanelContext(node, scene.nodes())
  const item = cabinetPresetById(presetId).createPatch(context?.parentRun)
  const patch: ModulePatch = {
    ...item,
    position: [
      node.position[0],
      context?.reflowModule ? runModuleBaseY(context.parentRun) : node.position[1],
      typeof item.depth === 'number'
        ? backAnchoredModuleZ(node.position[2], node.depth, item.depth)
        : node.position[2],
    ],
  }
  const written = context?.reflowModule
    ? reflowRunModules({
        modules: cabinetModulesForRun(context.parentRun, scene.nodes()),
        parentRun: context.parentRun,
        patch,
        sceneApi: scene,
        selected: node,
      })
    : writeCabinetModule(scene, node, patch)
  if (written) clearAbove(scene, node, item)
  return written
}

/**
 * The modules of a run once one of them takes `width`, from the room beside it or from its
 * neighbours; null when there is none.
 */
export function planModuleWidth(
  scene: SceneApi,
  node: CabinetModuleNode,
  width: number,
): readonly PlannedModule[] | null {
  const context = cabinetModulePanelContext(node, scene.nodes())
  if (!context?.reflowModule) return []
  const planned = planCabinetPresetReflow({
    modules: cabinetModulesForRun(context.parentRun, scene.nodes()),
    parentRun: context.parentRun,
    patch: { width },
    sceneApi: scene,
    selected: node,
  })
  return planned.length ? planned : null
}

/** Where a kitchen item goes beside a module, its neighbours pushed along. */
export function planKitchenAddition(
  nodes: Nodes,
  node: CabinetModuleNode,
  presetId: CabinetPresetId,
  side: 'left' | 'right',
) {
  const run = runOf(node, nodes)
  if (!run || node.parentId !== run.id) return null
  const item = cabinetPresetById(presetId).createPatch(run)
  const width = item.width ?? 0.5
  const module = cabinetModuleForRunInsertion(
    CabinetModuleNode.parse({
      ...item,
      parentId: run.id,
      position: [
        side === 'left' ? moduleMinX(node) - width / 2 : moduleMaxX(node) + width / 2,
        runModuleBaseY(run),
        backAnchoredModuleZ(node.position[2], node.depth, item.depth ?? run.depth),
      ],
    }),
    run,
  )
  const modules = cabinetModulesForRun(run, nodes)
  const plan = planRunModuleInsertion({
    modules,
    insertion: module,
    wallConstraints: runWallConstraints(run, modules, nodes, { widthGrowth: module.width }),
    fillerIds: new Set(
      modules.filter((entry) => entry.moduleKind === 'corner-filler').map((entry) => entry.id),
    ),
    preserveEnds: cornerPinnedEndsForRun(modules),
    anchorInsertionSide: side === 'left' ? 'right' : 'left',
  })
  return plan.ok ? { module, plan, run } : null
}

/** Adds a kitchen item beside a module; its id, or null when it does not fit. */
export function writeKitchenAddition(
  scene: SceneApi,
  node: CabinetModuleNode,
  presetId: CabinetPresetId,
  side: 'left' | 'right',
): AnyNodeId | null {
  const planned = planKitchenAddition(scene.nodes(), node, presetId, side)
  if (!planned) return null
  const id = applyCabinetModuleInsertion({ ...planned, sceneApi: scene })
  if (!id) return null
  syncCornerRunsFromRunSources({
    run: scene.get<CabinetNode>(planned.run.id) ?? planned.run,
    sceneApi: scene,
  })
  bumpCabinetRunLayoutRevision(scene, scene.get<CabinetNode>(planned.run.id) ?? planned.run)
  return id
}

/** Stages a write that can be refused; null when it was. */
export function stageCabinetEdit(
  scene: SceneApi,
  write: (staged: SceneApi) => boolean,
): StagedEdit | null {
  let written = false
  const edit = stageSceneEdit(scene.nodes(), (staged) => {
    written = write(staged)
  })
  return written ? edit : null
}
