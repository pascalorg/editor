import { verticalLevelIndexes } from '../intent/level-index'
import { isShaft } from '../intent/vertical-levels'
import { liftedManualSlab } from '../lib/floor-construction-lift'
import { type CutPublisher, cutRing, cutsOnHost, throughCut } from '../lib/host-cuts'
import { intersection } from '../lib/polygon-boolean'
import { roomVolumes } from '../lib/room-volume'
import type { EditRule } from '../registry/edit-rules'
import { queryNodes } from '../runtime/node-queries'
import { editRecord, onlyChildListChanged } from '../runtime/record-edits'
import type {
  AnyNode,
  CeilingNode,
  FloorOpeningNode,
  SlabNode,
  SurfaceHoleMetadata,
} from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { resolveCeilingHeight } from '../services/level-height'
import { getLevelElevations } from '../services/storey'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import {
  openingEnvironment,
  openingSurfaces,
  isOpeningSurface as surface,
} from './automatic-openings'

type Nodes = Readonly<Record<string, AnyNode>>
type Surface = SlabNode | CeilingNode

/** Whether a ceiling is over the floor an opening of another storey is in: its room goes up there. */
const overFloorOf = (host: Surface, opening: FloorOpeningNode, nodes: Nodes) =>
  opening.drawnOn === 'floor' &&
  opening.parentId !== host.parentId &&
  roomVolumes(nodes).open.some((room) => room.id === (host as CeilingNode).zoneId)

export function openingRings(host: Surface, opening: FloorOpeningNode, nodes: Nodes) {
  if (!isShaft(opening) && overFloorOf(host, opening, nodes)) return []
  return cutsOnHost(host, opening, nodes, floorOpeningCuts)
    .filter(
      (cut) =>
        cut.depth === 'through' &&
        cut.host.surfaceId === (isNativeSlab(host) ? 'top' : 'underside'),
    )
    .map((cut) => cutRing(cut.shape))
}
export const floorOpeningCuts: CutPublisher = (node, { host }) => {
  if (node.type !== 'floor-opening') return []
  // Room floors are split by the cut before their plate identities exist.
  if (host?.type === 'level') return [throughCut(host.id, 'floor', node.polygon)]
  if (!surface(host)) return []
  const face = isNativeSlab(host) ? 'top' : 'underside'
  const legacy = face === 'top' ? node.legacyPlateCuts : node.legacyCeilingCuts
  const rings = legacy ? (legacy[host.id] ?? []) : [node.polygon]
  return rings.map((ring) => throughCut(host.id, face, ring))
}

/** Shaft ends are finished storey datums. The base floor remains walkable and the arrival
 * floor opens, including each deck sharing its datum. */
export function shaftUpdates(nodes: Nodes, before?: Nodes) {
  const shafts = queryNodes<FloorOpeningNode>(nodes, { type: 'floor-opening' }).filter(isShaft)
  const ids = new Set<string>(shafts.map((n) => n.id))
  if (before)
    for (const old of queryNodes<FloorOpeningNode>(before, { type: 'floor-opening' }))
      if (isShaft(old)) ids.add(old.id)
  if (!ids.size) return []
  const levels = verticalLevelIndexes(nodes)
  const elevations = getLevelElevations(nodes)
  const updates: { id: Surface['id']; data: Pick<Surface, 'holes' | 'holeMetadata'> }[] = []
  for (const host of openingSurfaces(nodes)) {
    if (!host.parentId) continue
    const datum = elevations.get(host.parentId)
    const holes: Surface['holes'] = []
    const holeMetadata: SurfaceHoleMetadata[] = []
    let had = false
    for (const [i, ring] of (host.holes ?? []).entries()) {
      const meta = host.holeMetadata?.[i] ?? { source: 'manual' as const }
      if (meta.openingId && ids.has(meta.openingId)) {
        had = true
        continue
      }
      holes.push(ring)
      holeMetadata.push(meta)
    }
    if (datum)
      for (const id of [...(levels.crossedLevels.get(host.parentId) ?? [])].sort()) {
        const shaft = nodes[id]
        if (!isShaft(shaft)) continue
        const span = levels.members.get(id)!
        const floor = isNativeSlab(host)
        const y =
          datum.baseY +
          (floor ? liftedManualSlab(nodes, host).elevation : resolveCeilingHeight(host, nodes))
        const lower = floor ? y - host.thickness : y
        if (floor && Math.abs(datum.baseY - span.baseY) < 0.001) continue
        if (
          y <= span.baseY + 0.001 ||
          (lower > span.topY + 0.001 && (!floor || Math.abs(datum.baseY - span.topY) > 0.001))
        )
          continue
        for (const ring of openingRings(host, shaft, nodes)) {
          for (const part of intersection(ring, host.polygon)) {
            holes.push(part.outer)
            holeMetadata.push({ source: 'floor-opening', openingId: id })
          }
        }
      }
    if (!had && holes.length === (host.holes ?? []).length) continue
    if (
      !areSemanticValuesEqual(holes, host.holes) ||
      !areSemanticValuesEqual(holeMetadata, host.holeMetadata)
    )
      updates.push({ id: host.id, data: { holes, holeMetadata } })
  }
  return updates
}

export const shaftRule: EditRule = {
  id: 'pascal:shaft-openings',
  settle({ before, after, changed, partial }) {
    const affected = (node: AnyNode | undefined) => isShaft(node) || openingEnvironment(node)
    for (const id of changed) {
      if (onlyChildListChanged(before[id], after[id])) continue
      if (!affected(before[id]) && !affected(after[id])) continue
      // A removed endpoint freezes at its last height in the surviving parent frame.
      const frozen: { id: string; data: Partial<FloorOpeningNode> }[] = []
      let draft = after
      if (!partial)
        for (const shaft of queryNodes<FloorOpeningNode>(after, { type: 'floor-opening' })) {
          if (!isShaft(shaft) || !shaft.parentId) continue
          const data: Partial<FloorOpeningNode> = {}
          for (const key of ['base', 'top'] as const) {
            const binding = shaft[key]
            if (after[binding.target] || !before[binding.target]) continue
            const member = verticalLevelIndexes(before).members.get(shaft.id)
            const parent = getLevelElevations(after).get(shaft.parentId)
            if (!member || !parent) continue
            data[key] = {
              target: shaft.parentId,
              feature: 'elevation',
              offset: (key === 'base' ? member.baseY : member.topY) - parent.baseY,
            }
          }
          if (Object.keys(data).length) {
            if (draft === after) draft = editRecord(after)
            ;(draft as Record<string, AnyNode>)[shaft.id] = { ...shaft, ...data }
            frozen.push({ id: shaft.id, data })
          }
        }
      return { update: [...frozen, ...shaftUpdates(draft, before)] }
    }
    return null
  },
}
