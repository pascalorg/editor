/**
 * Build tools that always place on the Site ground under the cursor, whatever level is selected:
 * the garden kinds. The grid lies on the ground for them and the Build panel says so.
 */
export const SITE_GROUND_TOOLS: ReadonlySet<string> = new Set(['hedge', 'planting', 'rock', 'tree'])

export function placesOnSiteGround(tool: string | null | undefined): boolean {
  return tool != null && SITE_GROUND_TOOLS.has(tool)
}
