import { structureChangeBatch } from '../../commands/structure/shared'
import { expandFloorIntentChanges } from '../../lib/floor-intent-changes'
import { openingOwner } from '../../lib/floor-opening-intent'
import { area, difference, intersection, union } from '../../lib/polygon-boolean'
import { createStructurePreview } from '../../lib/structure-preview'
import { editRecord } from '../../runtime/record-edits'
import type { AnyNode, AnyNodeId, FloorOpeningNode } from '../../schema'
import { hasNativeTrait } from '../../schema/element-base-kinds'
import useLiveNodeOverrides from '../../store/use-live-node-overrides'
import useLiveTransforms from '../../store/use-live-transforms'
import useScene from '../../store/use-scene'
import { areSemanticValuesEqual } from '../../utils/semantic-equal'
import { isOpeningSurface } from '../automatic-openings'
import { changedInputs, isElevatorOpeningInput, isStairOpeningInput } from '../document-reconcile'
import { cutsFloors, planOwnedFloorOpenings } from '../owned-floor-openings'
import { syncStairRises } from './stair-rise-query'

const FIELDS = ['holes', 'holeMetadata'] as const
const OWNER = 'floor-opening-preview'
const isOpeningInput = (node: AnyNode | undefined) =>
  isStairOpeningInput(node) || isElevatorOpeningInput(node)
type Values = Record<string, unknown>
type Point = [number, number]
/** A floor or ceiling moved by itself is drawn off its outline by as much. */
const moved = (ring: Point[], [x, , z]: readonly number[], by = 1) =>
  ring.map((at): Point => [at[0] + x! * by, at[1] + z! * by])

/**
 * Shows the holes of stairs and lifts that dropping what is being dragged or resized leaves,
 * whatever it is: the openings by the plan the commit makes of what the plan reads, the surfaces by
 * its reconciliation, of the scene as every gesture shows it now.
 */
export function createOpeningPreview() {
  const { transient } = useScene.document
  let structure: ReturnType<typeof createStructurePreview> | undefined
  let scene: Record<string, AnyNode> | undefined
  let last = ''

  // An edit takes away what was shown of the nodes that it changes.
  const ownHoles = (): Record<string, Values> => transient.read(OWNER)?.overrides ?? {}

  const show = (next: Record<string, Values>) => {
    const { overrides } = useLiveNodeOverrides.getState()
    // What another gesture says of the same holes since then came after these.
    const changed = Object.keys({ ...ownHoles(), ...next }).filter((id) => {
      const seen = overrides.get(id) ?? {}
      return !next[id] || FIELDS.some((key) => !areSemanticValuesEqual(seen[key], next[id]![key]))
    })
    if (!changed.length) return
    if (Object.keys(next).length) transient.publish(OWNER, { overrides: next }, { transfer: true })
    else transient.clear(OWNER)
    for (const id of changed) useScene.getState().markDirty(id as AnyNodeId)
  }

  /** What is shown now, but for these holes. */
  const readInputs = (nodes: Record<string, AnyNode>) => {
    const shown = ownHoles()
    const inputs = new Map<string, Values>()
    for (const [id, values] of useLiveNodeOverrides.getState().overrides) {
      const own = shown[id] ?? {}
      const rest = Object.fromEntries(Object.entries(values).filter(([key]) => !(key in own)))
      for (const [owner, { overrides }] of transient.entries())
        if (owner !== OWNER) Object.assign(rest, overrides?.[id])
      if (Object.keys(rest).length) inputs.set(id, rest)
    }
    for (const [id, { position, rotation }] of useLiveTransforms.getState().transforms) {
      const node = nodes[id]
      if (hasNativeTrait(node, 'verticalTravel'))
        inputs.set(id, { ...inputs.get(id), position, rotation })
      if (isOpeningSurface(node))
        inputs.set(id, {
          ...inputs.get(id),
          polygon: moved(node.polygon, position),
          holes: node.holes.map((hole) => moved(hole, position)),
        })
    }
    return inputs
  }

  const refresh = () => {
    const nodes = useScene.document.retainedView().nodes
    const inputs = readInputs(nodes)
    const { transforms } = useLiveTransforms.getState()
    if (!inputs.size || !cutsFloors(nodes)) {
      scene = undefined
      show({})
      return
    }
    // A drag says where it is in two places, one after the other.
    const said = JSON.stringify([...inputs])
    if (scene === nodes && said === last) return show(ownHoles())
    last = said
    if (scene !== nodes || !structure) structure = createStructurePreview(nodes)
    scene = nodes
    const live = editRecord(nodes)
    const update: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
    const write = (id: string, data: object) => {
      const node = live[id] as Values | undefined
      // What follows a drag says what it had where nothing of it changes: that is no edit.
      if (
        !node ||
        Object.entries(data).every(([key, value]) => areSemanticValuesEqual(node[key], value))
      )
        return
      live[id] = { ...node, ...data } as AnyNode
      update.push({ id: id as AnyNodeId, data })
    }
    // A floor put higher takes its thickness, its rooms and their ceilings along, as its edit does.
    const edit = [...inputs].map(([id, data]) => ({ id: id as AnyNodeId, data }))
    for (const { id, data } of expandFloorIntentChanges(nodes, edit)) write(id, data)
    // As the drop asks: nothing is planned again for an edit of what the plan does not read.
    if (!changedInputs(nodes, live, isOpeningInput)) return show({})
    for (const { id, data } of syncStairRises(live)) write(id, data)
    const openings = structureChangeBatch(
      planOwnedFloorOpenings(live, { previous: nodes, placing: useScene.freshDraftIds() }),
    )
    // Carried along by its floor, a hole can come off the stair or lift that it is for.
    const carried = [...inputs].some(([id, { holes }]) => {
      const surface = nodes[id]
      return holes && isOpeningSurface(surface) && !areSemanticValuesEqual(holes, surface.holes)
    })
    if (!carried && !openings.create.length && !openings.update.length && !openings.delete.length)
      return show({})
    const surfaces = (edit: typeof openings, writes = update) => {
      const patches = structure!({ ...edit, update: [...writes, ...edit.update] })
      return new Map(
        patches.flatMap((patch) =>
          patch.op === 'update' ? [[patch.id, patch.data] as const] : [],
        ),
      )
    }
    let uncut: ReturnType<typeof surfaces> | undefined
    const next: Record<string, Values> = {}
    for (const [id, data] of surfaces(openings)) {
      const surface = live[id]
      if (!isOpeningSurface(surface)) continue
      const after = { ...surface, ...data } as typeof surface
      let { polygon } = surface
      if (!areSemanticValuesEqual(polygon, after.polygon)) {
        // A stair's or lift's opening in hand cuts a notch too: it stays as it was stored here.
        const others = update.filter(
          ({ id }) => !openingOwner(nodes[id] as FloorOpeningNode, (owner) => nodes[owner]),
        )
        uncut ??= surfaces({ create: [], update: [], delete: [] }, others)
        polygon = { ...surface, ...uncut.get(id) }.polygon as typeof polygon
      }
      // At the edge of its surface an opening is a notch, which only the drop writes.
      const notches = difference(polygon, after.polygon).flatMap((part) =>
        area([part]) > 1e-6 ? [part.outer] : [],
      )
      let holes = [...after.holes, ...notches]
      // Shown so already, the outline in hand keeps its own corners, and with them its handles.
      const [seen, left] = [surface.holes, holes].map((all) => union(all))
      const more = [difference(seen!, left!), difference(left!, seen!)]
      if (more.every((part) => area(intersection(part, surface.polygon)) < 1e-6)) continue
      const drawnOff = transforms.get(id)?.position
      if (drawnOff) holes = holes.map((hole) => moved(hole, drawnOff, -1))
      next[id] = {
        holes,
        holeMetadata: holes.map((_, i) => after.holeMetadata[i] ?? { source: 'floor-opening' }),
      }
    }
    show(next)
  }
  return { refresh, clear: () => show({}) }
}
