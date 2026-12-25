import type {
  AnyNodeId,
  CabinetModuleNode as CabinetModuleNodeType,
  CabinetNode as CabinetNodeType,
  SceneApi,
} from '@pascal-app/core'
import { cascadeDirty } from '@pascal-app/core'
import { planCabinetHostedEdit } from './hosted-resize'
import {
  metadataForSelectedWidth,
  metadataWithPresetWidthDebt,
  presetNominalWidth,
  presetWidthDebt,
  recordedPresetNominalWidth,
} from './preset-width-debt'
import { MAX_CABINET_WIDTH } from './resize-limits'
import { runWallConstraints } from './run-layout'
import {
  backAlignZ,
  bumpCabinetRunLayoutRevision,
  cabinetMetadataRecord,
  cabinetModulesForRun,
  nestedCornerRunPositionOverrides,
  resolveCabinetType,
  runModuleBaseY,
  syncCornerRunsFromRunSources,
  syncCornerStyleGroupFromRun,
  wallChildOf,
} from './run-ops'
import {
  backAnchoredModuleZ,
  minCabinetCarcassHeightForStack,
  reflowCabinetRunModules,
  stackForCabinet,
} from './stack'

export type CabinetEditableNode = CabinetNodeType | CabinetModuleNodeType

const RUN_POSITION_PATCH_KEYS = new Set<keyof CabinetNodeType>(['showPlinth', 'plinthHeight'])
const RUN_MODULE_SYNC_PATCH_KEYS = new Set<keyof CabinetNodeType>([
  'frontStyle',
  'frontOverlay',
  'handleStyle',
  'handlePosition',
  'frontGap',
])
const RUN_DEPTH_PATCH_KEY = 'depth'
const MIN_TRIMMED_CORNER_PRESET_WIDTH = 0.05

function canDonatePresetWidth(module: CabinetModuleNodeType, run: CabinetNodeType): boolean {
  return (
    resolveCabinetType(module, run) === 'base' &&
    stackForCabinet(module).every(
      (compartment) =>
        compartment.type === 'door' ||
        compartment.type === 'drawer' ||
        compartment.type === 'shelf',
    )
  )
}

function hasLinkedCornerRun(module: CabinetModuleNodeType): boolean {
  const value = cabinetMetadataRecord(module.metadata).cabinetCornerSourceLink
  return (
    Boolean(value && typeof value === 'object' && !Array.isArray(value)) &&
    Array.isArray((value as { linkedRunIds?: unknown }).linkedRunIds) &&
    (value as { linkedRunIds: unknown[] }).linkedRunIds.length > 0
  )
}

export function planCabinetPresetReflow({
  modules,
  parentRun,
  patch,
  sceneApi,
  selected,
}: {
  modules: CabinetModuleNodeType[]
  parentRun: CabinetNodeType
  patch: Partial<CabinetModuleNodeType>
  sceneApi: SceneApi
  selected: CabinetModuleNodeType
}) {
  const wallConstraints = runWallConstraints(parentRun, modules, sceneApi.nodes(), {
    widthGrowth: Math.max(0, (patch.width ?? selected.width) - selected.width),
  })
  const sortedModules = [...modules].sort((a, b) => a.position[0] - b.position[0])
  const leftCornerAnchored = Boolean(sortedModules[0] && hasLinkedCornerRun(sortedModules[0]))
  const rightCornerAnchored = Boolean(
    sortedModules.at(-1) && hasLinkedCornerRun(sortedModules.at(-1)!),
  )
  const effectiveWallConstraints = {
    left:
      leftCornerAnchored && wallConstraints.left.constrained
        ? { constrained: true, slack: 0 }
        : wallConstraints.left,
    right:
      rightCornerAnchored && wallConstraints.right.constrained
        ? { constrained: true, slack: 0 }
        : wallConstraints.right,
  }
  const eligibleDonorIds = new Set(
    modules.filter((module) => canDonatePresetWidth(module, parentRun)).map((module) => module.id),
  )
  const preserveExtent =
    effectiveWallConstraints.left.constrained && effectiveWallConstraints.right.constrained
  const selectedWillShrink = (patch.width ?? selected.width) < selected.width - 1e-4
  const nominalWidthById = new Map(
    modules.map((module) => [module.id, recordedPresetNominalWidth(module)]),
  )
  const maximumWidthById = new Map(modules.map((module) => [module.id, presetNominalWidth(module)]))
  const originalDonorIds = new Set(
    modules
      .filter(
        (module) => eligibleDonorIds.has(module.id) && presetWidthDebt(module, selected.id) > 1e-4,
      )
      .map((module) => module.id),
  )
  if (preserveExtent && selectedWillShrink) {
    const sorted = [...modules].sort((a, b) => a.position[0] - b.position[0])
    const selectedIndex = sorted.findIndex((module) => module.id === selected.id)
    const fallbackCandidates = sorted
      .map((module, index) => ({ index, module }))
      .filter(({ module }) => module.id !== selected.id && eligibleDonorIds.has(module.id))
      .sort((a, b) => {
        const distance = Math.abs(a.index - selectedIndex) - Math.abs(b.index - selectedIndex)
        return distance !== 0 ? distance : b.index - a.index
      })
    const freedWidth = selected.width - (patch.width ?? selected.width)
    const ordinaryCapacity = fallbackCandidates.reduce((total, { module }) => {
      const maximumWidth = maximumWidthById.get(module.id) ?? MAX_CABINET_WIDTH
      return total + Math.max(0, maximumWidth - module.width)
    }, 0)
    let extraCapacity = Math.max(0, freedWidth - ordinaryCapacity)
    const extensionCandidates = [...fallbackCandidates].sort((a, b) => {
      const donorOrder =
        Number(originalDonorIds.has(a.module.id)) - Number(originalDonorIds.has(b.module.id))
      return donorOrder !== 0 ? donorOrder : 0
    })
    for (const { module } of extensionCandidates) {
      if (extraCapacity <= 1e-4) break
      const nominalWidth = maximumWidthById.get(module.id) ?? MAX_CABINET_WIDTH
      const addedCapacity = Math.min(extraCapacity, MAX_CABINET_WIDTH - nominalWidth)
      maximumWidthById.set(module.id, nominalWidth + addedCapacity)
      extraCapacity -= addedCapacity
    }
  }
  const reflowed = reflowCabinetRunModules(modules, selected.id, patch.width ?? selected.width, {
    wallConstraints: effectiveWallConstraints,
    eligibleDonorIds,
    minimumWidthById: new Map(
      modules
        .filter(hasLinkedCornerRun)
        .map((module) => [module.id, MIN_TRIMMED_CORNER_PRESET_WIDTH]),
    ),
    maximumWidth: MAX_CABINET_WIDTH,
    maximumWidthById,
    nominalWidthById,
    restorableWidthById: new Map(
      modules.map((module) => [module.id, presetWidthDebt(module, selected.id)]),
    ),
  })
  return reflowed
}

export function reflowRunModules({
  modules,
  parentRun,
  patch,
  sceneApi,
  selected,
}: {
  modules: CabinetModuleNodeType[]
  parentRun: CabinetNodeType
  patch: Partial<CabinetModuleNodeType>
  sceneApi: SceneApi
  selected: CabinetModuleNodeType
}): boolean {
  const reflowed = planCabinetPresetReflow({ modules, parentRun, patch, sceneApi, selected })
  if (reflowed.length === 0) return false

  const reflowById = new Map(reflowed.map((entry) => [entry.id, entry]))
  for (const module of [...modules].sort((a, b) => a.position[0] - b.position[0])) {
    const reflow = reflowById.get(module.id)
    if (!reflow) continue
    const isSelected = module.id === selected.id
    const nextPatch: Partial<CabinetModuleNodeType> = isSelected
      ? { ...patch, width: reflow.width }
      : { width: reflow.width }
    const widthDelta = reflow.width - module.width
    if (isSelected && Math.abs(widthDelta) > 1e-4) {
      nextPatch.metadata = metadataForSelectedWidth(module, reflow.width, nextPatch.metadata)
    }
    if (!isSelected && Math.abs(widthDelta) > 1e-4) {
      nextPatch.metadata = metadataWithPresetWidthDebt(module, selected.id, widthDelta)
    }
    const nextPosition: CabinetModuleNodeType['position'] = [
      reflow.position[0],
      isSelected && patch.position ? patch.position[1] : reflow.position[1],
      isSelected && typeof patch.depth === 'number'
        ? backAnchoredModuleZ(module.position[2], module.depth, patch.depth)
        : reflow.position[2],
    ]

    if (isSelected) {
      const cabinetType = patch.cabinetType ?? module.cabinetType
      const convertsToBase =
        cabinetType === 'base' && resolveCabinetType(module, parentRun) !== 'base'
      if (convertsToBase) {
        nextPatch.depth = patch.depth ?? parentRun.depth
        nextPatch.carcassHeight = patch.carcassHeight ?? parentRun.carcassHeight
        nextPatch.plinthHeight = patch.plinthHeight ?? parentRun.plinthHeight
        nextPatch.toeKickDepth = patch.toeKickDepth ?? parentRun.toeKickDepth
        nextPatch.countertopThickness = patch.countertopThickness ?? parentRun.countertopThickness
        nextPatch.countertopOverhang = patch.countertopOverhang ?? parentRun.countertopOverhang
      }
    }

    nextPatch.position = nextPosition
    const nestedCornerOverrides = nestedCornerRunPositionOverrides(
      module,
      nextPosition,
      sceneApi.nodes(),
    )
    sceneApi.update(module.id as AnyNodeId, nextPatch)
    for (const [id, override] of nestedCornerOverrides) {
      sceneApi.update(id, override)
    }

    const wallChild = wallChildOf(module, sceneApi.nodes())
    if (wallChild) {
      sceneApi.update(wallChild.id as AnyNodeId, {
        position: [
          0,
          wallChild.position[1],
          backAlignZ(nextPatch.depth ?? module.depth, wallChild.depth),
        ],
        width: reflow.width,
      })
      sceneApi.markDirty(module.id as AnyNodeId)
    }
  }

  syncCornerRunsFromRunSources({
    baseLayout: 'width-only',
    previousModules: modules,
    run: sceneApi.get<CabinetNodeType>(parentRun.id) ?? parentRun,
    sceneApi,
  })
  bumpCabinetRunLayoutRevision(sceneApi, parentRun)
  sceneApi.markDirty(parentRun.id)
  return true
}

/** Writes fields shared by a run on the run, its modules, their wall cabinets and its corner legs. */
export function writeCabinetRun(
  sceneApi: SceneApi,
  node: CabinetNodeType,
  patch: Partial<CabinetNodeType>,
) {
  const nodes = sceneApi.nodes()
  const modules = cabinetModulesForRun(node, nodes)
  const nextPatch = { ...patch }
  if (typeof nextPatch.carcassHeight === 'number') {
    const minModuleHeight = Math.max(
      0.4,
      ...modules.map((module) => minCabinetCarcassHeightForStack(module)),
    )
    nextPatch.carcassHeight = Math.max(nextPatch.carcassHeight, minModuleHeight)
  }
  const nextNode = { ...node, ...nextPatch }
  sceneApi.update(node.id, nextPatch)

  const shouldSyncDepth = RUN_DEPTH_PATCH_KEY in nextPatch
  const shouldSyncHeight = 'carcassHeight' in nextPatch
  const shouldSyncPosition = Object.keys(nextPatch).some((key) =>
    RUN_POSITION_PATCH_KEYS.has(key as keyof CabinetNodeType),
  )
  const shouldSyncModules = Object.keys(nextPatch).some((key) =>
    RUN_MODULE_SYNC_PATCH_KEYS.has(key as keyof CabinetNodeType),
  )
  if (!shouldSyncDepth && !shouldSyncHeight && !shouldSyncPosition && !shouldSyncModules) return

  const stylePatch: Partial<CabinetNodeType> = {}
  if ('frontStyle' in nextPatch) stylePatch.frontStyle = nextNode.frontStyle
  if ('frontOverlay' in nextPatch) stylePatch.frontOverlay = nextNode.frontOverlay
  if ('handleStyle' in nextPatch) stylePatch.handleStyle = nextNode.handleStyle
  if ('handlePosition' in nextPatch) stylePatch.handlePosition = nextNode.handlePosition
  if ('frontGap' in nextPatch) stylePatch.frontGap = nextNode.frontGap

  for (const module of modules) {
    const modulePatch: Partial<CabinetModuleNodeType> = {}
    if (shouldSyncDepth) {
      modulePatch.depth = nextNode.depth
    }
    if (shouldSyncHeight) {
      modulePatch.carcassHeight = Math.max(
        nextNode.carcassHeight,
        minCabinetCarcassHeightForStack(module),
      )
    }
    if (shouldSyncPosition) {
      modulePatch.position = [module.position[0], runModuleBaseY(nextNode), module.position[2]]
    }
    if (shouldSyncModules) {
      if ('frontStyle' in nextPatch) modulePatch.frontStyle = nextNode.frontStyle
      if ('frontOverlay' in nextPatch) modulePatch.frontOverlay = nextNode.frontOverlay
      if ('handleStyle' in nextPatch) modulePatch.handleStyle = nextNode.handleStyle
      if ('handlePosition' in nextPatch) modulePatch.handlePosition = nextNode.handlePosition
      if ('frontGap' in nextPatch) modulePatch.frontGap = nextNode.frontGap
    }
    sceneApi.update(module.id, modulePatch)

    if (shouldSyncModules) {
      const wallChild = wallChildOf(module, nodes)
      if (wallChild) {
        sceneApi.update(wallChild.id, {
          frontStyle: nextNode.frontStyle,
          frontOverlay: nextNode.frontOverlay,
          handleStyle: nextNode.handleStyle,
          handlePosition: nextNode.handlePosition,
          ...('frontGap' in nextPatch ? { frontGap: nextNode.frontGap } : {}),
        })
      }
    }
  }

  if (shouldSyncModules) {
    syncCornerStyleGroupFromRun({
      run: nextNode,
      patch: stylePatch,
      sceneApi,
    })
  } else {
    syncCornerRunsFromRunSources({ run: nextNode, sceneApi })
  }
}

/** A run edit with what stands on its worktop, in one undoable step; none when that would fall off. */
export function updateCabinetRun(
  sceneApi: SceneApi,
  node: CabinetNodeType,
  patch: Partial<CabinetNodeType>,
) {
  const updates = planCabinetRunEdit(sceneApi, node, patch)
  if (!updates) return
  sceneApi.applyChanges!({ update: updates.map(([id, data]) => ({ id, data })) })
  for (const id of cascadeDirty(node.id, { scene: sceneApi })) sceneApi.markDirty(id)
}

export const planCabinetRunEdit = (
  sceneApi: SceneApi,
  node: CabinetNodeType,
  patch: Partial<CabinetNodeType>,
) => planCabinetHostedEdit(sceneApi, (staged) => writeCabinetRun(staged, node, patch))
