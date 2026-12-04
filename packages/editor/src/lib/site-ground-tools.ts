import { nodeRegistry } from '@pascal-app/core'

/**
 * True for a Build tool that always places on the Site ground under the cursor, whatever level is
 * selected: a kind whose definition can be hosted by the Site and by nothing else (the garden
 * kinds and Lawn). Read from the kind's own `hostable` capability, so a new Site-only kind gets
 * the ground banner and ground grid without a second list to keep in step.
 */
export function placesOnSiteGround(tool: string | null | undefined): boolean {
  if (!tool) return false
  const parents = nodeRegistry.get(tool)?.capabilities.hostable?.parents
  return parents !== undefined && parents.length > 0 && parents.every((parent) => parent === 'site')
}
