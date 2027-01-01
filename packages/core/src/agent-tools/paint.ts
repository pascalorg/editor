import { z } from 'zod'
import { MaterialClass, MaterialProperties, MaterialSchema } from '../schema/material'
import { acknowledgeInput, PAINT_GUARDS } from './acknowledge'
import { NodeId } from './node-id'

/** Without the schema's scalar defaults: beside a map, a scalar left out is 1, not 0.5 or 0. */
const NativeMaterial = MaterialSchema.extend({
  properties: MaterialProperties.extend({
    roughness: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('Multiplies roughnessMap: leave it out beside one (1). Alone, default 0.5.'),
    metalness: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('Multiplies metalnessMap: leave it out beside one (1). Alone, default 0.'),
  }).optional(),
})

export const paintTool = {
  name: 'paint',
  title: 'Paint',
  description:
    "Give walls, slabs, ceilings, roofs, columns, fences, doors, windows, stairs, blocks, cabinets, shelves, items and the other built parts a finish in one call, as the editor's Paint does. Give one finish: color (#rrggbb, painted with the nearest of the library's flat colours, said with how near; with exact: true, that colour itself, a flat mapless matte scene:* material suited to trims, hardware or brand accents); material, a library:<id> (find it with search_materials) or scene:<id> ref, or a native material {properties: {color, roughness, metalness}} for an exact finish, kept as a scene material (materialName names a new one) and reused when the scene holds an equal one; or erase: true, back to the surface's default. For large walls, floors, stone, wood and fabrics, prefer textured library:* finishes or generate_material. role picks the surface: a wall's face a or b, or exterior and interior (the faces turned out of its rooms or into them, else by its stored sides; a partition is interior on both; a wall whose sides are unknown, or with rooms along only part of a face, is refused: name its face, a or b), its trims aSkirting, bSkirting, aCrown, bCrown, aChairRail, bChairRail (skirting, crown or chairRail: that trim on both faces), a curtain wall's curtain-frame, curtain-glass, curtain-solid; a slab's surface, side, edge, riser, underside or foundation; a ceiling's surface; a roof's top (the covering), edge (the gable ends and the trim band), wall (the soffit and the deck edge, and the fascia and rake boards unless they have their own) or fascia (the fascia and rake boards, a fascia band); a glazed roof's glazing-frame, glazing-glass or glazing-solid; a column's shaft, base, capital or frame; a fence's posts, infill, base or rail; a door's panel, frame, glass or hardware; a window's frame, glass, hardware or shutters; a stair's treads, body or railing; a block's body; a cabinet's front, carcass, countertop, plinth, hardware or glass; another part's own slots, which a refusal names; an item's surfaces by the names its model gives them (its painted ones are in get_node's slots), which paint cannot check. Without a role: both faces of a wall, a slab's or a ceiling's surface, a roof's top, a glazed roof's frame and solid panels, a column's shaft, a whole fence, a door's panel and frame, a window's frame, a block's body, a part's one surface. A roof shows one finish per surface: a segment's finish goes on its roof, and a roof's on all of its segments. A glazed segment holds its own glazing finishes: a roof's glazing roles go on its glazed segments, its other roles on the roof, and without a role both. A wall face is painted whole, over the wall finish of the room it faces; its painted parts keep their own, named in the note. A ceiling renders its full finish (colour and PBR texture) on its room-facing underside. The result says the finish written, and the scene material when there is one. A target that is not in the scene, a role it lacks or an unknown material refuses the whole call: nothing is painted.",
  input: {
    targets: z.array(NodeId).min(1).max(200).describe('The nodes to paint.'),
    role: z.string().min(1).optional().describe('The surface: see the description.'),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional()
      .describe(
        'A colour, #rrggbb: painted with the nearest library colour, or as given with exact.',
      ),
    exact: z
      .boolean()
      .optional()
      .describe(
        'With color: paint that colour itself, a matte scene material, not the nearest library colour (a brand colour, a colour matched to a photo).',
      ),
    material: z
      .union([z.string().min(1), NativeMaterial])
      .optional()
      .describe(
        "A library:<id> or scene:<id> ref, or a native material kept as a scene material: properties color, roughness, metalness, optional clearcoat, iridescence (thickness in nm), anisotropy (rotation in radians), sheen and transmission. Use texture { url (https, or artifact://<sha256> of an image stored with the project), repeat [u, v] (tiles per metre), offset [u, v] (in tiles), normalMap, normalScale, bumpMap, bumpScale, roughnessMap, metalnessMap, aoMap, clearcoatMap, clearcoatRoughnessMap, iridescenceMap, iridescenceThicknessMap, anisotropyMap (RG direction + B strength), sheenColorMap (sRGB), sheenRoughnessMap, thicknessMap }, its maps sharing the image's repeat and offset. roughness and metalness multiply their maps: with roughnessMap or metalnessMap, leave that scalar out and the map shows as authored; one below 1 is refused (material_scalar_over_map). Surfaces are laid in level metres: a floor, a slab's top or a ceiling at u = plan x, v = −z; a wall face at u = x for a wall running along x (−x on its face turned to −z), z for one running along z (−z on its face turned to −x), v = 1 − the height above the level's floor. A joint at c along u or v: offset = frac(−c × repeat).",
      ),
    materialName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe(
        'The name of a new native or tinted material; an equal one already in the scene keeps its own.',
      ),
    materialClass: MaterialClass.optional().describe(
      'With a native material: what it is, kept with it. Cloth and padding (cushions, upholstery, throws, a sofa seat) take a textile, a leather or a plain colour; another class there is refused (material_class_mismatch).',
    ),
    tint: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional()
      .describe(
        'Optional #rrggbb tint multiplied onto a textured library:<id> or scene:<id> material, creating a deduplicated scene material that keeps all PBR texture maps intact (passes roof_material_flat_or_unset).',
      ),
    erase: z.literal(true).optional().describe("Back to the surface's default."),
    acknowledge: acknowledgeInput(PAINT_GUARDS),
  },
}
