import { type CutPublisher, hasNativeTrait, isNativeRoofSegment } from '@pascal-app/core'
import { solidCut, wallOpeningCuts } from '@pascal-app/viewer/geometry'
import { buildDormerRoofCut } from '../dormer/csg-geometry'
import { buildSkylightRoofCut } from '../skylight/roof-cut'
import { buildRoofWallOpeningCut } from './roof-wall-opening-cut'

export const roofAccessoryCuts: CutPublisher = (node, ctx) => {
  const host = ctx.host ?? ctx.nodes[node.parentId ?? '']
  if (!isNativeRoofSegment(host)) return wallOpeningCuts(node, ctx)
  if (hasNativeTrait(node, 'wallCut'))
    return solidCut(host, buildRoofWallOpeningCut(node, host), 'face:' + node.roofFace)
  if (node.type === 'skylight') return solidCut(host, buildSkylightRoofCut(node, host))
  if (node.type === 'dormer') return solidCut(host, buildDormerRoofCut(node))
  return []
}
