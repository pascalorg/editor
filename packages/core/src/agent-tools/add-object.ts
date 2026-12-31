import { z } from 'zod'
import { geometryMetaFields } from '../schema/geometry-metadata'
import { GeometryScriptLanguage } from '../schema/geometry-source'
import { TRANSVERSAL_KINDS } from '../schema/nodes/transversal'
import { measurement } from './measurement'
import { NodeId } from './node-id'

const DESCRIPTION = `Author parametric Three.js furniture, decor and custom objects of any shape, dimensions or style, whether or not the catalog holds something similar (the catalog is a limited set that varies by server). Examples include a low oak table, a slatted bench, a paper lantern, built-ins, custom columns and capitals, mouldings and trim, panels, exposed beams, ceiling bodies, canopies, a porch and railings. Pascal runs the module in a sandbox, stores the result and places it as one object the user can move, paint, and ask you to edit again.

Module shape (import THREE from the three package as usual; the addons below too):
  // also available: three/addons/utils/BufferGeometryUtils.js, three/addons/geometries/{RoundedBoxGeometry,ConvexGeometry,LoftGeometry,ParametricGeometry}.js, three-bvh-csg (Brush, Evaluator, SUBTRACTION, ADDITION, INTERSECTION)
  export const params = { width: { default: 4.8, min: 3, max: 8, step: 0.1, unit: 'm', label: 'Width' } }
  export const mount = 'floor'   // 'floor' | 'wall-side' (on a wall face) | 'wall' (through a wall, like a window) | 'ceiling'
  export default function build({ params, THREE }) { const group = new THREE.Group(); /* … */ return group }

One object is one feature that changes together: a table, a bench, a porch, a railing run, a fireplace surround, a ceiling with its beams. Never a whole house, and never walls, rooms, floors, roofs, stairs, doors or windows: those have their own tools. A new object's reason records its design intent: what the authored shape, dimensions or style contributes to the request. The scene check lists every authored object with its reason; no catalog-exhaustion proof is required. On a floor, a plain box with a wall's size or a floor plate is refused with the tool to use (use_walls, use_slab); a detailed object with a wall's size (a bookcase, a screen), or one named after something Pascal builds, is built with a hint naming the tool.

Conventions (they make the object work in Pascal; follow them):
- Metres, Y up, modelled in its installed orientation. Floor and wall mounts put the bottom-centre of the visible bounds at the placement point. Ceiling mounts put the top-centre there: visible geometry extends down in negative local Y, with its top at Y = 0. Wall-side mounts put the bottom-centre of the back face there (back at Z = 0, facing +Z). Normalization translates geometry; it does not flip it.
- Paint: name every material slot_<finish> (slot_trim, slot_frame, slot_metal) and reuse one material per finish. Slot names matching /glass/i default to library:preset-glass unless painted. A slot's colour is shown as the library finish it matches (wood, metal, the nearest flat colour); exact: true keeps each colour as written. Prefer textured PBR library:* finishes on large surfaces.
- Consolidate static meshes by material slot. Aim for <= 32 meshes per object, including <= 12 emissive meshes. Reuse identical objects via duplicate_node to share their artifact.
- Parts: name the few groups a person would point at part:<id> (part:column_left, part:canopy, part:landing), usually 2–24, a group per part, not every mesh. Set userData.type on parts someone would look for: column, beam, slab, roof, railing, panel, trim, step, light.
- Lights: add a THREE.PointLight or SpotLight named light:<id> where the bulb is; it becomes a switchable light. A SpotLight keeps its aim (its target), angle and penumbra (a sconce's cone, a recessed downlight). Reserve castShadow = true for hero lights that shape the room. userData.glow = { size, strength } draws a soft halo around the lamp in its colour (size across in metres, about 0.15 for a sconce to 0.4 for a lantern; strength default 1), strongest at dusk and night.
- Motion: put THREE.AnimationClips on the returned group's .animations, as in any three.js project; tracks target <objectName>.<property> or <object.uuid>.<property> and may use any transform property (position, rotation, rotation[y], quaternion, scale); material and visibility tracks do not animate. A clip named open becomes the object's open/close control (close plays a clip named close, or open reversed); a clip named loop runs continuously; every other clip gets its own play toggle labelled with its name (name it for the person: "Twirl", "Music"). Write as many clips as the object needs.
- Cuts: a mesh named cutout cuts only the mounted host; cut:wall, cut:ceiling and cut:slab require that host kind (floor items cut their support slab). The hidden cutter must reach the host; walls use its real shape, ceilings and slabs its through-hole footprint.
- Sockets: an empty Object3D named anchor:<id> marks where other things attach.
- No textures, network or DOM. At most 300k triangles (every instance of an InstancedMesh counts), 32 materials, 60 m per side.

Blender instead (language 'bpy'): when the shape is easier with Blender's modelling (bevelled or rounded edges, subdivision-smooth and organic forms, booleans, curves and text, solidify, array, screw and other modifiers), write a bpy module:
  import bpy, bmesh
  PARAMS = {"width": {"default": 1.8, "min": 1.2, "max": 2.6, "step": 0.05, "unit": "m", "label": "Width"}}
  MOUNT = "floor"
  def build(params): ...   # add objects to the empty scene; everything in it is exported, modifiers applied
The same conventions in Blender terms: metres, Z up, the front faces -Y (Blender's Front view); part:<id>, light:<id> (a point or spot light object; its custom properties intensity sets the brightness, default 2, shadows = True casts shadows, glow = {"size": 0.2, "strength": 1} draws the halo), anchor:<id> (an empty), cutout, cut:wall|ceiling|slab and collider are object names; userData is the object's custom properties (obj["type"] = "panel"); slot_<finish> are material names. A clip is one action named open, close, loop or anything else, assigned to every object that moves in it. Use the data API and bmesh, not operators that need a 3D viewport. A Blender build takes a few seconds.

Several objects: they do not depend on each other, so several add_object calls can go in one step, or in one run_batch call (a call per object; each is reported on its own with its receipt, and one that fails does not stop the others).

From words instead of code: pass piece (what it is in your own words, its size and mount) with name, category and reason. Pascal's own model writes its module in the background under these conventions, compile-checked and repaired, many at a time; the call answers at once with the piece's id and status pending, so go on working. Where the host offers it; each piece spends credits. Given position (or parentId), the object is placed there when its module lands; given neither, it is only made, and author_scene items place it, as many times as they name its id (piece). A piece that fails comes back in author_scene's report.

Edit: pass nodeId with new code and/or params (params alone rebuild the stored script; get_source provides the current code and params when needed); identity, placement, paint and the params you leave out are kept. The result lists the size, parts, slots, lights, animations and params.`

const pieceLength = (axis: string) =>
  measurement('length', 'm', { description: axis, positive: true })

/** A piece Pascal's own model writes from its description (`add_object`'s `piece`). */
export const objectPiece = z
  .object({
    description: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .describe(
        'The object in your own words: what it is, its form, materials, colours and details, as you would brief a modeller.',
      ),
    size: z
      .object({
        width: pieceLength('Along X.'),
        height: pieceLength('Along Y.'),
        depth: pieceLength('Along Z, its front toward +Z.'),
      })
      .describe('Its visible bounds in its own frame.'),
    mount: z
      .enum(['floor', 'wall-side', 'ceiling'])
      .default('floor')
      .describe(
        'floor (default), wall-side (its back on a wall face) or ceiling (hanging, its top on the ceiling).',
      ),
    id: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
      .optional()
      .describe(
        'Your own id for it (letters, digits, - and _), which author_scene items name; default: one is made. A new piece with an id used before replaces it.',
      ),
  })
  .strict()
export type ObjectPiece = z.infer<typeof objectPiece>

/** The `params` field every scripted tool shares (add_object, add_window, add_door, add_column). */
export const scriptParams = z
  .record(z.string(), z.union([z.number(), z.boolean(), z.string()]))
  .optional()
  .describe(
    "Values for the params the module declares; on an edit, each one you leave out keeps its current value (clamped to the param's range) and a param new to the code starts at its default.",
  )

/** The `language` field every scripted tool shares. */
export const scriptLanguage = GeometryScriptLanguage.optional().describe(
  "The code's language: 'three' (default) for a three.js module, 'bpy' for a Blender module (see add_object). On an edit it defaults to the language the object was built in.",
)

export const addObjectTool = {
  name: 'add_object',
  title: 'Build object',
  description: DESCRIPTION,
  input: {
    code: z
      .string()
      .min(1)
      .max(48_000)
      .optional()
      .describe(
        'The module (see the tool description). Required to create, unless piece is given; omit to rebuild an object with new params.',
      ),
    piece: objectPiece
      .optional()
      .describe(
        "Instead of code, to create: the object in words, written by Pascal's model in the background (see the tool description).",
      ),
    language: scriptLanguage,
    params: scriptParams,
    nodeId: NodeId.optional().describe(
      'Edit this existing authored object instead of creating one.',
    ),
    parentId: NodeId.optional().describe(
      'Host for a new object: a level (default: the floor in view), a wall (wall / wall-side mounts), a ceiling, an item it rests on, or a buildingId / siteId ONLY with `transversal` for an indivisible multi-storey or cross-building assembly declared in `design_brief.transversals`.',
    ),
    transversal: z
      .enum(TRANSVERSAL_KINDS)
      .optional()
      .describe(
        "Required ONLY when parentId is a buildingId or siteId (refused on levels/walls/ceilings): 'shaft' (vertical chimney flue, service chase, stair core on building), 'structure' (cliff buttresses, deep piers, multi-storey structural core), or 'envelope' (continuous folded roof-facade shell, monumental dome, double-height curtain wall). Must be declared in design_brief.transversals and span multiple levels (or below grade / across buildings).",
      ),
    position: z
      .array(z.number())
      .length(3)
      .optional()
      .describe(
        'Placement of the mount origin in the host frame, metres. Floor: [x, y, z] locates bottom-centre relative to the supporting slab top — keep y = 0 to rest flush on any slab! Pascal automatically adds the supporting slab elevation (including recessed/sunken slabs with negative elevation and raised terraces/platforms); NEVER pass the slab elevation in position[1] or it will double-apply. Only pass non-zero y on a floor when lifting/lowering relative to the slab surface. Ceiling: [x, y, z] locates the top-centre (y = 0 on the drawn ceiling attachment plane; negative y lowers it). Wall / wall-side: [distance along the wall from its start, height of the bottom, 0]; wall-side also anchors the back face.',
      ),
    rotation: measurement('angle', 'deg', {
      description:
        'Y-axis rotation in the host frame. New wall-side back mounts default to 180° so +Z faces away from the wall; other new objects default to 0°. An edit keeps its saved rotation unless given.',
    }).optional(),
    side: z
      .enum(['front', 'back'])
      .optional()
      .describe('Which wall face a wall-side object sits on.'),
    exact: z
      .boolean()
      .optional()
      .describe(
        "Keep the module's slot colours exactly as written, with their roughness and metalness, instead of the library finishes they match (glass stays glass, a glowing slot its own material). On an edit, the module's colours replace the slots' paint.",
      ),
    ...geometryMetaFields,
    name: geometryMetaFields.name.describe('What the user would call it ("Low oak table").'),
    category: geometryMetaFields.category.describe(
      'What it is, one word or two ("table", "bench", "porch", "lantern", "trim").',
    ),
    reason: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'Design intent: why this authored shape, size or style suits the request ("low oak table for the Japandi seating area"). Required to create; an edit keeps it unless given. No catalog-exhaustion proof is required.',
      ),
  },
}

export const getSourceTool = {
  name: 'get_source',
  title: 'Read object script',
  description:
    "Read the code module a scripted node runs and return it with its language (three.js or Blender bpy) and its params at their current values. It reads the module of an object, or of a window, door or column built from code; a room's id reads its floor or ceiling finish script (pass surface when both have one); a slab's or ceiling's id reads its surface script; a wall's id with face reads that face's script (face may be left out when only one face has one). Optional source evidence when the current module is needed. An edited module can be passed back with the same nodeId: to add_object for an object, to add_window / add_door / add_column for their respective kinds, or to set_finish_script for a surface finish.",
  input: {
    nodeId: NodeId.describe(
      'An object, window, door or column built from code, a room with a floor or ceiling script, a slab or ceiling with a surface script, or a wall with a face script.',
    ),
    face: z
      .enum(['a', 'b'])
      .optional()
      .describe("A wall's face whose script to read; needed when both faces have one."),
    surface: z
      .enum(['floor', 'ceiling'])
      .optional()
      .describe(
        "A room's surface whose finish script to read; needed when both floor and ceiling have one.",
      ),
  },
}
