import {
  type AnyNode,
  type DuctSegmentNode,
  generateId,
  placementEditChanges,
} from '@pascal-app/core'
import type {
  RunBodyHit,
  RunPoint,
  RunSurfaceTarget,
  ScenePort,
} from '@pascal-app/editor/distribution'
import type { DuctProfile } from '../../shared/auto-fitting'
import { planDuctLeg } from '../draw-plan'

export function planDuctDraw(
  start: RunPoint,
  end: RunPoint,
  startPort: ScenePort | null,
  startBody: RunBodyHit | null,
  endPort: ScenePort | null,
  endBody: RunBodyHit | null,
  profile: DuctProfile,
  nodes: Readonly<Record<string, AnyNode>>,
  surface: RunSurfaceTarget | null = null,
  autoHangers = false,
  defaults: Partial<DuctSegmentNode> = {},
) {
  const plan = planDuctLeg({
    nodes,
    parentId: surface?.levelId ?? null,
    surface,
    id: generateId,
    start: { point: start, port: startPort, body: startBody },
    sample: { point: end, port: endPort, body: endBody },
    options: { ...defaults, ...profile, autoHangers },
  })
  return {
    ...plan,
    ducts: plan.runs,
    updates: plan.edit ? placementEditChanges(plan.edit).update : [],
  }
}
