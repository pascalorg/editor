import type { AnyNode, AnyNodeId, CabinetModuleNode, CabinetNode, SceneApi } from '@pascal-app/core'

export function cabinetModuleForRunInsertion(
  module: CabinetModuleNode,
  run: CabinetNode,
): CabinetModuleNode {
  return {
    ...module,
    parentId: run.id,
    plinthHeight: run.plinthHeight,
    showPlinth: false,
    countertopThickness: 0,
    countertopOverhang: run.countertopOverhang,
    countertopBackOverhang: run.countertopBackOverhang,
    withCountertop: false,
  }
}

export function applyCabinetModuleInsertion({
  module,
  plan,
  run,
  sceneApi,
}: {
  module: CabinetModuleNode
  plan: {
    modules: ReadonlyArray<{
      id: AnyNodeId
      position: [number, number, number]
      width: number
    }>
    inserted: {
      position: [number, number, number]
      width: number
    }
  }
  run: CabinetNode
  sceneApi: SceneApi
}): AnyNodeId | null {
  const liveRun = sceneApi.get<CabinetNode>(run.id as AnyNodeId)
  if (!liveRun) return null

  for (const planned of plan.modules) {
    const current = sceneApi.get<CabinetModuleNode>(planned.id as AnyNodeId)
    if (!current || current.parentId !== liveRun.id) return null
  }
  for (const planned of plan.modules) {
    sceneApi.update(planned.id as AnyNodeId, {
      position: planned.position,
      width: planned.width,
    })
  }

  const inserted = {
    ...cabinetModuleForRunInsertion(module, liveRun),
    position: plan.inserted.position,
    width: plan.inserted.width,
  }
  sceneApi.upsert(inserted as CabinetModuleNode as AnyNode, liveRun.id as AnyNodeId)

  // Beside its neighbour in the stored list. The others keep their places there, in whatever order:
  // an edit that adds one and also reorders the rest cannot be shared.
  const ordered = [...plan.modules].sort((a, b) => a.position[0] - b.position[0])
  const left = ordered.filter((entry) => entry.position[0] < inserted.position[0]).at(-1)
  const children = (liveRun.children ?? []).filter((id) => id !== inserted.id)
  const beside = children.indexOf((left ?? ordered[0])?.id as (typeof children)[number])
  children.splice(beside < 0 ? children.length : left ? beside + 1 : beside, 0, inserted.id)
  const allModules = [
    ...plan.modules.map((entry) => ({ width: entry.width, x: entry.position[0] })),
    { width: inserted.width, x: inserted.position[0] },
  ]
  const minX = Math.min(...allModules.map(({ x, width }) => x - width / 2))
  const maxX = Math.max(...allModules.map(({ x, width }) => x + width / 2))
  sceneApi.update(liveRun.id as AnyNodeId, {
    children,
    width: maxX - minX,
  })
  return inserted.id as AnyNodeId
}
