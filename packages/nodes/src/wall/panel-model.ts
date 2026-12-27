import {
  type AnyNode,
  type AnyNodeId,
  type Assembly,
  BRICK_AIR_SPACE,
  BRICK_VENEER,
  DEFAULT_WALL_THICKNESS,
  FIBER_CEMENT,
  faceOnLine,
  formatLinearMeasurement,
  justificationForFaceOnLine,
  planWallJustification,
  projectWallTypes,
  roomSideFaces,
  SIDING_LAP,
  STONE_VENEER_UNVERIFIED,
  STUCCO_3_COAT,
  useScene,
  WALL_ASSEMBLY_PRESETS,
  type WallAssemblyExteriorFinish,
  type WallNode,
  wallAssemblyFromLegacy,
  wallAssemblyPatch,
  wallAssemblyToLegacy,
} from '@pascal-app/core'
import { editByHand, type MultiPanelControl } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'

export type WallReferenceValue = 'outside' | 'center' | 'inside' | 'left' | 'right'
export type WallReferenceOption = { label: string; value: WallReferenceValue }

const ROOM_REFERENCE_OPTIONS: WallReferenceOption[] = [
  { label: 'Outside face', value: 'outside' },
  { label: 'Center', value: 'center' },
  { label: 'Inside face', value: 'inside' },
]
const DIRECTION_REFERENCE_OPTIONS: WallReferenceOption[] = [
  { label: 'Left', value: 'left' },
  { label: 'Center', value: 'center' },
  { label: 'Right', value: 'right' },
]

/** Faces a wall's reference choices name: its room sides when a room is on exactly one side. */
function referenceFaces(wall: WallNode, nodes: Record<AnyNodeId, AnyNode>) {
  const sides = roomSideFaces(nodes, wall.id)
  return sides.inside && sides.outside
    ? ({ kind: 'room', outside: sides.outside, inside: sides.inside } as const)
    : ({ kind: 'direction' } as const)
}

/**
 * The Reference control for one or more walls. The drawn line never moves; the
 * choice picks which face sits on it. Walls with a room on exactly one side read
 * Outside face / Center / Inside face; otherwise Left / Center / Right along the
 * drawing direction (left is face a). A selection shows the room labels only
 * when every wall has them, applies each choice to each wall's own faces, and
 * shows no active option when the walls disagree.
 */
export function wallReferenceModel(walls: readonly WallNode[], nodes: Record<AnyNodeId, AnyNode>) {
  const faces = walls.map((wall) => referenceFaces(wall, nodes))
  const room = faces.length > 0 && faces.every((entry) => entry.kind === 'room')
  const options = room ? ROOM_REFERENCE_OPTIONS : DIRECTION_REFERENCE_OPTIONS
  const faceFor = (index: number, value: WallReferenceValue): 'a' | 'b' | 'center' => {
    if (value === 'center') return 'center'
    if (value === 'left') return 'a'
    if (value === 'right') return 'b'
    const entry = faces[index]!
    return entry.kind === 'room' ? entry[value] : 'center'
  }
  const current = walls.map((wall, index): WallReferenceValue => {
    const face = faceOnLine(wall)
    if (face === 'center') return 'center'
    const entry = faces[index]!
    if (room && entry.kind === 'room') return face === entry.outside ? 'outside' : 'inside'
    return face === 'a' ? 'left' : 'right'
  })
  const value = current.every((entry) => entry === current[0]) ? (current[0] ?? null) : null
  return {
    options,
    value,
    apply: (next: WallReferenceValue) => {
      const scene = useScene.getState()
      const updates = walls.flatMap((wall, index) =>
        planWallJustification(
          scene.nodes,
          wall.id,
          justificationForFaceOnLine(faceFor(index, next)),
        ),
      )
      editByHand(updates)
    },
  }
}

export const EXTERIOR_FINISH_OPTIONS: Array<{ value: WallAssemblyExteriorFinish; label: string }> =
  [
    { value: 'none', label: 'None' },
    { value: 'siding', label: 'Lap siding' },
    { value: 'fiber-cement', label: 'Fiber cement' },
    { value: 'stucco', label: 'Stucco' },
    { value: 'brick', label: 'Brick veneer' },
    { value: 'stone', label: 'Stone veneer' },
  ]

/** Cited default thickness for a finish the user just switched to. */
export const EXTERIOR_FINISH_DEFAULT: Record<WallAssemblyExteriorFinish, number> = {
  none: 0,
  siding: SIDING_LAP,
  'fiber-cement': FIBER_CEMENT,
  stucco: STUCCO_3_COAT,
  brick: BRICK_VENEER + BRICK_AIR_SPACE,
  stone: STONE_VENEER_UNVERIFIED,
}

const PLAIN_PRESET = 'none'
const CUSTOM_PRESET = 'custom'

/**
 * The wall types a wall's Preset can be: the cited presets, then the project's own
 * (`SiteNode.wallTypes`, by label), each applied the same way (`wallAssemblyPatch`).
 */
function wallPresetChoices(): Array<{ id: string; label: string; assembly: Assembly }> {
  const { nodes, rootNodeIds } = useScene.getState()
  return [...WALL_ASSEMBLY_PRESETS, ...projectWallTypes(nodes, rootNodeIds)]
}

/**
 * The assembly preset a wall shows: its preset or project type, a custom stack
 * (also one from a project type this project does not have), or none (a single layer).
 */
function wallPresetValue(wall: WallNode, known: ReadonlySet<string>): string {
  const presetId = wall.assembly?.presetId
  if (presetId && known.has(presetId)) return presetId
  return wall.assembly ? CUSTOM_PRESET : PLAIN_PRESET
}

function shared<T>(values: readonly T[]): T | null {
  return values.length > 0 && values.every((value) => value === values[0]) ? values[0]! : null
}

function writeWalls(updates: Array<{ id: AnyNodeId; data: Partial<WallNode> }>) {
  editByHand(updates)
}

/**
 * The wall's assembly and thickness controls for a multi-selection, as the
 * single panel offers them: the Preset (wall type) and the Exterior cladding,
 * each applied to every selected standard wall in one undo step, and the
 * thickness of the walls whose assembly sets it, which the selection reads but
 * cannot type over (the Thickness field edits the others). Curtain walls and
 * railings take no assembly and are left out of all three.
 */
export function wallAssemblyMultiControls(selection: readonly WallNode[]): MultiPanelControl[] {
  const walls = selection.filter(
    (wall) => wall.wallType !== 'curtain' && wall.wallType !== 'railing',
  )
  if (walls.length === 0) return []
  const controls: MultiPanelControl[] = []
  const withAssembly = walls.filter((wall) => wall.assembly)
  if (withAssembly.length > 0) {
    const { unit, metricNotation } = useViewer.getState()
    const thickness = shared(
      withAssembly.map((wall) => Math.round((wall.thickness ?? DEFAULT_WALL_THICKNESS) * 1e6)),
    )
    // Only the walls with an assembly: the Thickness field edits the rest.
    const every = withAssembly.length === selection.length
    controls.push({
      id: 'wall-thickness-assembly',
      kind: 'readout',
      section: 'Dimensions',
      label: every ? 'Thickness' : 'Assembly walls',
      value:
        thickness === null
          ? 'Mixed'
          : formatLinearMeasurement(thickness / 1e6, unit, metricNotation),
      detail: every
        ? 'from assembly'
        : `${withAssembly.length} of ${selection.length}, from assembly`,
    })
  }
  const choices = wallPresetChoices()
  const known = new Set(choices.map((choice) => choice.id))
  const preset = shared(walls.map((wall) => wallPresetValue(wall, known)))
  controls.push({
    id: 'wall-assembly-preset',
    kind: 'select',
    section: 'Assembly',
    label: 'Preset',
    options: [
      { value: PLAIN_PRESET, label: 'None (single layer)' },
      ...(preset === CUSTOM_PRESET ? [{ value: CUSTOM_PRESET, label: 'Custom' }] : []),
      ...choices.map((entry) => ({ value: entry.id, label: entry.label })),
    ],
    value: preset,
    onChange: (value) => {
      if (value === CUSTOM_PRESET) return
      const chosen = choices.find((entry) => entry.id === value)
      writeWalls(
        walls.map((wall) => ({
          id: wall.id as AnyNodeId,
          data: chosen
            ? wallAssemblyPatch(structuredClone(chosen.assembly))
            : { assembly: undefined },
        })),
      )
    },
  })
  // The cladding edit works on the WS5 view of each stack, as the single panel's
  // Exterior row does; it shows only when every wall has one.
  const legacy = walls.map((wall) => (wall.assembly ? wallAssemblyToLegacy(wall.assembly) : null))
  if (legacy.every((entry) => entry !== null)) {
    controls.push({
      id: 'wall-assembly-exterior',
      kind: 'select',
      section: 'Assembly',
      label: 'Exterior',
      options: EXTERIOR_FINISH_OPTIONS,
      value: shared(legacy.map((entry) => entry!.exterior?.finish ?? 'none')),
      onChange: (value) => {
        const finish = value as WallAssemblyExteriorFinish
        writeWalls(
          walls.map((wall, index) => ({
            id: wall.id as AnyNodeId,
            data: wallAssemblyPatch(
              wallAssemblyFromLegacy({
                ...legacy[index]!,
                exterior: { finish, thickness: EXTERIOR_FINISH_DEFAULT[finish] },
                preset: undefined,
              }),
            ),
          })),
        )
      },
    })
  }
  return controls
}
