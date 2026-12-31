import { groupPlanner as planGroup } from '@pascal-app/core'
import { wordedWallEdit } from '../../lib/wall-edit'

/** What carrying or turning a group makes of the scene, in words. */
export function groupPlanner(
  ...group: Parameters<typeof planGroup>
): (...at: Parameters<ReturnType<typeof planGroup>>) => ReturnType<typeof wordedWallEdit> {
  const plan = planGroup(...group)
  return (...at: Parameters<typeof plan>) => wordedWallEdit(plan(...at))
}
