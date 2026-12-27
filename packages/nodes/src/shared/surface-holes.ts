import {
  type AnyNode,
  type AnyNodeId,
  authorStairOpeningPatches,
  type CeilingNode,
  type FloorOpeningNode,
  formatFixed,
  getAreaUnitLabel,
  type CanonicalHandleDescriptor as HandleDescriptor,
  isDerivedNode,
  type NodeQuickAction,
  type ParametricTargetContext,
  type ParamField,
  type ParamListItem,
  type ParamText,
  type ParamValues,
  type SceneApi,
  type SlabNode,
  squareMetersToAreaUnit,
  surfaceHoleOwner,
  useLiveNodeOverrides,
} from '@pascal-app/core'
import {
  endItemEdit,
  holeEditScope,
  holeItemKey,
  polygonPointHandles,
  selectOwnedNode,
  startOpeningDraft,
  useEditor,
  useInteractionScope,
} from '@pascal-app/editor'
import type { Ring } from '../floor-opening/floorplan'
import { openingShapeHandles } from '../floor-opening/shape'

// The holes of a slab and of a ceiling: one set of rows, actions and handles for both.

type Surface = SlabNode | CeilingNode

export function ringArea(ring: ReadonlyArray<readonly [number, number]>): number {
  let area = 0
  for (const [i, a] of ring.entries()) {
    const b = ring[(i + 1) % ring.length]!
    area += a[0] * b[1] - b[0] * a[1]
  }
  return Math.abs(area) / 2
}

const isManual = (surface: Surface, index: number) =>
  (surface.holeMetadata?.[index]?.source ?? 'manual') === 'manual'

// ─── Rows ────────────────────────────────────────────────────────────

const SOURCE: Record<string, ParamText> = {
  elevator: /* i18n */ { id: 'node.cutout.autoElevator', message: 'Auto elevator cutout' },
  stair: /* i18n */ { id: 'node.cutout.autoStair', message: 'Auto stair cutout' },
  opening: /* i18n */ { id: 'node.cutout.opening', message: 'Opening' },
  room: /* i18n */ { id: 'node.cutout.room', message: 'Room cutout' },
  manual: /* i18n */ { id: 'node.hole.manual', message: 'Manual' },
}

/** Takes a hand-drawn hole out; what someone else drew at its place meanwhile stays. */
function removeHole(sceneApi: SceneApi, surface: Surface, index: number) {
  const live = sceneApi.get(surface.id as AnyNodeId) as Surface | undefined
  if (!live || !isManual(live, index)) return
  if (JSON.stringify(live.holes[index]) !== JSON.stringify(surface.holes[index])) return
  endItemEdit(surface.id)
  const metadata = live.holes.map((_, i) => live.holeMetadata?.[i] ?? { source: 'manual' as const })
  sceneApi.update(
    surface.id as AnyNodeId,
    {
      holes: live.holes.filter((_, i) => i !== index),
      holeMetadata: metadata.filter((_, i) => i !== index),
    } as Partial<AnyNode>,
  )
}

/**
 * One row per hole: its area, points and where it comes from. Selecting a hand-drawn hole edits it;
 * selecting an automatic one goes to the stair, lift or opening it belongs to.
 */
export function surfaceHoleField(
  surface: Surface,
  { sceneApi, select, display }: ParametricTargetContext,
): ParamField<ParamValues> {
  const nodes = sceneApi.nodes()
  const unit = display?.unit ?? 'metric'
  // A person's cut in a room's plate is an opening; one in a footprint's floor is a hole.
  const derivedPlate =
    surface.type === 'slab' && isDerivedNode(surface) && surface.plateRole !== 'base'
  const items = surface.holes.map((hole, index): ParamListItem => {
    const owner = surfaceHoleOwner(nodes, surface, index)
    const manual = isManual(surface, index) && !derivedPlate
    const source = manual ? 'manual' : (owner?.source ?? (owner?.opening ? 'opening' : 'room'))
    const { source: ownerKind, ownerId, opening } = owner ?? {}
    return {
      key: holeItemKey(surface.id, index),
      label: /* i18n */ {
        id: 'node.holeNumber',
        message: 'Hole {number}',
        values: { number: index + 1 },
      },
      detail: /* i18n */ {
        id: 'node.holeSummary',
        message:
          '{area} {unit} · {count, plural, one {{points} pt} other {{points} pts}} · {source}',
        values: {
          area: formatFixed(squareMetersToAreaUnit(ringArea(hole), unit), 2, display?.locale),
          unit: getAreaUnitLabel(unit),
          count: hole.length,
          points: String(hole.length),
          source: SOURCE[source],
        },
      },
      ...(manual
        ? {
            onSelect: () =>
              useInteractionScope
                .getState()
                .begin(holeEditScope({ nodeId: surface.id, holeIndex: index })),
            onRemove: () => removeHole(sceneApi, surface, index),
          }
        : ownerKind && ownerId
          ? { onSelect: () => selectOwnedNode(ownerId, ownerKind) }
          : opening
            ? { onSelect: () => select(opening.id as AnyNodeId) }
            : {}),
    }
  })
  return {
    key: 'holes',
    kind: 'list',
    items,
    empty: /* i18n */ { id: 'node.slab.panel.noHoles', message: 'No holes' },
  }
}

// ─── Actions ─────────────────────────────────────────────────────────

/** The room an opening in the surface is cut from: the one being edited, else the surface's own. */
function openingRoomOf(surface: Surface): string | undefined {
  if (surface.type === 'ceiling') return surface.zoneId
  if (!isDerivedNode(surface) || surface.plateRole === 'base') return undefined
  const room = useEditor.getState().room
  return room && surface.zoneIds?.includes(room.zoneId) ? room.zoneId : surface.zoneIds?.[0]
}

/**
 * What cuts the surface, the same from the inspector and from the action menu of either view: a
 * hole in a surface drawn by hand; in a room's floor or ceiling an opening, or a mezzanine's hatch.
 */
export function surfaceHoleActions(surface: Surface): NodeQuickAction[] {
  const icon = { kind: 'iconify', name: 'carbon:cut-out' } as const
  const drawHole = (shape: 'rectangle' | 'polygon') =>
    useInteractionScope.getState().begin(
      holeEditScope({
        nodeId: surface.id,
        holeIndex: -1,
        ...(shape === 'rectangle' && { outline: shape }),
      }),
    )
  if (!openingRoomOf(surface))
    return [
      {
        id: 'add-hole',
        label: 'Add hole',
        icon,
        run: () => {
          drawHole('polygon')
          return undefined
        },
      },
    ]
  const hatch = surface.type === 'slab' && surface.support === 'open'
  return (['rectangle', 'polygon'] as const).map((shape) => ({
    id: `cut-${shape}`,
    label: `${hatch ? 'Cut hatch' : 'Cut opening'}: ${shape}`,
    icon,
    run: () => {
      const zoneId = openingRoomOf(surface)
      const side = surface.type === 'ceiling' ? 'ceiling' : 'floor'
      // A ceiling over a mezzanine has no opening of its own: it takes a hole, drawn the same way.
      if (!zoneId || !startOpeningDraft(zoneId, side, shape)) drawHole(shape)
      return undefined
    },
  }))
}

// ─── Handles ─────────────────────────────────────────────────────────

/** A hole its stair or lift cut, shaped like any other: what is written is its owner's opening. */
function ownedHoleHandles<N extends Surface>(
  surface: N,
  index: number,
  opening: FloorOpeningNode,
  nodes: Readonly<Record<string, AnyNode>>,
  height: number | ((x: number, z: number) => number),
): HandleDescriptor<N>[] {
  const side = surface.type === 'ceiling' ? 'ceiling' : 'floor'
  // While it is dragged the hole itself is the shape, in the order its corners started in. A
  // storey's opening that still cuts both its floor and its ceiling is drawn as the one, so the
  // other's outline is its hole too.
  const live = useLiveNodeOverrides.getState().get(surface.id) as Partial<Surface> | undefined
  const ring = (
    live?.holes?.[index] || opening.drawnOn !== side ? surface.holes[index] : opening.polygon
  ) as Ring
  return openingShapeHandles<N>({
    node: surface,
    opening,
    nodes,
    ring,
    height,
    side,
    field: `holes.${index}`,
    ringOf: (patch) => patch.holes?.[index] as Ring | undefined,
    withRing: (node, ring) => ({
      ...node,
      holes: node.holes.map((hole, i) => (i === index ? ring : hole)),
    }),
  })
}

/**
 * Handles for every hole a person may shape, in both views: a hand-drawn hole's own points, and the
 * outline of a stair's or lift's hole. Openings drawn in a room are shaped once selected; a hole around
 * a room follows the room.
 */
export function surfaceHoleHandles<N extends Surface>(
  surface: N,
  height: number | ((x: number, z: number) => number),
  sceneApi?: SceneApi,
): HandleDescriptor<N>[] {
  const nodes = sceneApi?.nodes?.()
  const shown = new Set<string>()
  return surface.holes.flatMap((hole, index): HandleDescriptor<N>[] => {
    if (isManual(surface, index))
      return polygonPointHandles(surface, `holes.${index}`, hole as Ring, height)
    const opening = nodes && surfaceHoleOwner(nodes, surface, index)?.opening
    if (!opening || shown.has(opening.id)) return []
    // Only what a stair or lift owns takes a drawn shape through its owner.
    const side = surface.type === 'ceiling' ? 'ceiling' : 'floor'
    if (!authorStairOpeningPatches(nodes, opening.id, opening.polygon, side).length) return []
    shown.add(opening.id)
    return ownedHoleHandles(surface, index, opening, nodes, height)
  })
}
