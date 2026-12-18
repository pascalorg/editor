import { z } from 'zod'
import { FOUNDATION_BY_REGION_NOTE } from '../lib/foundation-construction'
import { measurement } from './measurement'
import { NodeId } from './node-id'

export const listLevelsTool = {
  name: 'list_levels',
  title: 'List levels',
  description:
    'List every level of every building in floor order: id, name, floorIndex, building (parentId), role (occupied storey, roof-only level or support level), child count, gradeStanding (at-grade, partly-below-grade or below-grade against the ground line and the terrain), isGroundLevel, and which one the person is viewing (isActive); groundLevels names, per building, the level at grade (levelId, whether the building names it, floorElevation, gradeElevation, floorOverGrade, seated). A roof-only level is the roof, not a storey.',
  input: {},
}

// `level` is the chat's older name for the same parameter; threads and habits still use it.
export const levelTarget = {
  levelId: NodeId.optional().describe(
    'The level, by an id list_levels returned; an id made up from a name ("level_1", "level_ground") does not exist. Default: the floor the person is viewing, else the lowest floor.',
  ),
  level: NodeId.optional().describe('Same as levelId.'),
}

export const getLevelSummaryTool = {
  name: 'get_level_summary',
  title: 'Get level summary',
  description:
    "Summarise one level so nothing on it goes unseen: its role and counts, then walls (length, heights, doors and windows), zones (name, area, size, floor_choices), slabs, ceilings, items (floor, wall and ceiling), floor openings, stairs, roofs, and anything else by type. Zone polygons: get_zones; a node's full data: get_node.",
  input: levelTarget,
}

export const getWallsTool = {
  name: 'get_walls',
  title: 'Get walls',
  description:
    'Get the walls of a level: start and end in metres, length, stored and resolved height, thickness, wallType (standard, railing or curtain; standard when absent), type ({ id, label } for a known assembly preset or project wall type, null otherwise), and their doors and windows. wallTypes lists available assembly type ids and labels for add_wall.type and set_wall_type. wallFaceChains gives base-chain provenance for geometric faces a (left of start → end) and b (right): ref (authored face slot), legacy (inline spec), or default (declared fallback ref). These are not final rendered finishes: room intent, face paint regions, exterior assembly cladding and reference availability can change appearance. A chosen white or default-matching ref is legitimate; fallback alone is not a defect or a requirement to paint.',
  input: levelTarget,
}

export const getZonesTool = {
  name: 'get_zones',
  title: 'Get zones',
  description:
    'Get the zones (rooms) of a level: name, colour, polygon and holes in metres, area in m² (holes taken out), bounding size, roomType (room when absent, porch, deck or patio), floor.drop (step-down in metres, 0 when absent; an explicit floor.elevation takes precedence), porchFraming (auto, postSize, postSpacing in metres, beamSize, postCount and beamCount of existing generated parts; null when no outdoor/framing intent), and decking (boardSize, gap in metres, direction; resolved defaults for decks or when settings exist). auto follows porchFraming.auto; absent, on for a covered porch, off for decks/patios. false leaves framing to hand edits. These names and units match set_zone_intent. Includes the unit it belongs to (unitId and unit, its name; null: common area), and floor_choices: available floor plates (key, plateId, name, current; drawn and mezzanine flags). A room shares its floor plate with adjacent rooms unless detached. Persisted wall intent is wallMaterial (string, null when absent) and wallOverrides (wallId, geometric face a or b, finish; [] when absent), not a final rendered finish: local overrides and face paint can take precedence; absent intent is not a defect or a requirement to paint.',
  input: levelTarget,
}

export const addLevelTool = {
  name: 'add_level',
  title: 'Add level',
  description:
    "Add an empty level to a building as the editor does, above its top storey or below its lowest for a basement, and return its id, floor index and height. Above, it goes under the building's roof level, which moves up one so the roof stays on top; a basement goes one storey under the lowest level, every existing level keeping its place, the ground floor included. On a scene with no building (a new or cleared scene), it starts the scene as the editor does: a site, a building and its ground level. A level that ends up below grade says in its result how a new wall on it is built (wallConstruction): a wall against the ground is a foundation wall, " +
    FOUNDATION_BY_REGION_NOTE +
    ', a partition is an ordinary wall. To copy a floor with its content, use duplicate_level.',
  input: {
    buildingId: NodeId.optional().describe(
      "The building. Default: the building of the floor the person is viewing, else the scene's only building.",
    ),
    position: z
      .enum(['above', 'below'])
      .optional()
      .describe(
        'above (default): over the top storey, under the roof level; below: under the lowest, a basement.',
      ),
    name: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe('Name of the level, e.g. "Basement", "Attic".'),
    height: measurement('length', 'm', {
      positive: true,
      description: 'Floor-to-floor storey height (default 2.5 m).',
    }).optional(),
  },
}

export const duplicateLevelTool = {
  name: 'duplicate_level',
  title: 'Duplicate level',
  description:
    "Duplicate a level above or below the original. In 'copy' mode (default for 1 floor, max 12), materializes independent cloned nodes with fresh ids and remapped links (skipping scans, guides and spawn points). In 'linked' mode (default when count > 1, up to 200), creates lightweight instanced levels referencing the root prototype with zero duplicated child nodes, optional per-floor rotationStepDeg and mirrorAxis / mirrorAlternating, shifting higher floors (including any roof level) up cleanly. Note: linked levels store schema/CoW state without duplicated child meshes in this viewer; call detach_level_instance or use mode: 'copy' to materialize geometry for immediate display.",
  input: {
    levelId: NodeId.optional().describe(
      'The level to duplicate, by an id list_levels returned. Default: the floor the person is viewing.',
    ),
    position: z
      .enum(['above', 'below'])
      .optional()
      .describe('Where the created floor(s) go: above the original (default) or below it.'),
    name: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe(
        'Name of the copy. Default: none, so it reads by its floor like a new level (Floor 1, Ground floor…).',
      ),
    preset: z
      .enum(['everything', 'structure', 'structure-materials', 'structure-furniture'])
      .optional()
      .describe(
        'What to copy in copy mode: everything (default); structure (walls, zones, slabs, ceilings, roofs, stairs, doors, windows) without materials; structure with its materials; or structure and furniture.',
      ),
    mode: z
      .enum(['copy', 'linked'])
      .optional()
      .describe(
        "Duplication mode: 'copy' materializes independent nodes (default when count is omitted or 1); 'linked' creates lightweight instanced levels referencing the prototype with zero duplicated child nodes (default when count > 1).",
      ),
    count: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe('Number of levels to create (1–200 in linked mode; 1–12 in copy mode). Default 1.'),
    rotationStepDeg: z
      .number()
      .finite()
      .optional()
      .describe(
        'Per-floor cumulative Y rotation step in degrees for linked instances (e.g. 5 for a twisting tower). Default 0.',
      ),
    mirrorAxis: z
      .enum(['none', 'x', 'z'])
      .optional()
      .describe(
        "Optional plan mirror axis ('none', 'x', or 'z') applied to linked instances. Default 'none'.",
      ),
    mirrorAlternating: z
      .boolean()
      .optional()
      .describe(
        'When true with mirrorAxis x or z, alternate mirroring across created floors (odd steps mirrored, even steps unmirrored). Default false.',
      ),
    namePrefix: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe(
        'Optional name prefix for multi-floor duplication (e.g. "Typical Floor" -> "Typical Floor 1", "Typical Floor 2", ...).',
      ),
  },
}

export const detachLevelInstanceTool = {
  name: 'detach_level_instance',
  title: 'Detach level instance',
  description:
    'Materialize one linked level instance into an independent editable storey (copy-on-write): clones its prototype subtree with fresh ids, applies its rotationDeg and mirrorAxis transform to the cloned geometry, and clears instanceOf. Sibling linked levels remain linked to the prototype.',
  input: {
    levelId: NodeId.optional().describe(
      'The linked level id from list_levels to detach. Default: the floor the person is viewing.',
    ),
  },
}

export const setGroundLevelTool = {
  name: 'set_ground_level',
  title: 'Set ground level',
  description:
    "Make a level the building's ground floor: the one standing at grade, its floor on the ground. A building's levels stack on a ground line; the levels with a lower floor index are below grade (basements), the ones at or over it are not, and list_levels reads it as groundLevels (levelId, floorElevation, floorOverGrade, seated) and each level's gradeStanding (at-grade, partly-below-grade, below-grade) and isGroundLevel. This names the level on the building, seats the building so that level's floor datum stands on grade (flat site: world Y 0; sculpted terrain: the mean ground height under its floor), moving the building in height only — the plan stays where it is and every level keeps its place relative to the others — and renumbers the floor indices so it is 0 and the ones under it are -1, -2…. A level added below (add_level position below) stacks under the lowest level without moving the ground floor. A roof level or a support level cannot be the ground floor (not_a_storey). One undo step. Refusals: level_not_found, not_a_level, no_building, not_a_storey. Answering unchanged: true when the level is already the named ground floor, on grade, at index 0.",
  input: {
    levelId: NodeId.describe('The level to stand at grade, by an id list_levels returned.'),
  },
}
