import type { SiteNode } from '@pascal-app/core'
import type { useViewer } from '@pascal-app/viewer'

type GroundShown = Pick<ReturnType<typeof useViewer.getState>, 'belowGrade' | 'gradeStanding'>

/**
 * Whether the land past the lot (the apron of hills, the water) is drawn over the level shown.
 *
 * `belowGrade` alone does not say the ground is cut away: it is also set for a floor only partly
 * under the terrain (a walk-out, an earth-sheltered house with its door on the valley), and there
 * the ground stands solid round the house, so the land goes on to the horizon. A level wholly
 * below grade is looked at through a hole in the ground, on the plain disc. An author's
 * `showGround: false` keeps the land off, also while the site's ground stands in for theirs.
 */
export function surroundShown(site: Pick<SiteNode, 'showGround'>, shown: GroundShown): boolean {
  if (site.showGround === false) return false
  return !shown.belowGrade || shown.gradeStanding === 'partly-below-grade'
}
