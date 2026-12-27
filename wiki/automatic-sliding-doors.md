# Automatic sliding doors

An automatic sliding door is the powered glass entrance of shops, offices and hospitals: its leaves slide *out* of the opening, behind fixed side panels or along the wall, so the whole opening becomes passage. Pascal models it as a sliding door with one of four **outboard** sliding styles. It is still a door node: the same Door tool, placement rules, door panel, plan, schedules and exports apply. Patio and bypass doors, whose leaves stay inside the opening, are unchanged.

Select a door and choose **Type → Sliding**, then a **Layout** in the Slide section.

## Terms

- **Leaf**: a moving glass panel.
- **Side panel**: a fixed panel beside the opening, stored as the door's `sidelightLeft` / `sidelightRight`. In the reveal, the open leaves park behind it.
- **Transom**: a fixed panel above the leaves (`transomHeight`).
- **Bi-parting**: two sides that part from the centre.
- **Telescopic**: several leaves on their own parallel tracks that move at different speeds and end stacked, so a narrow side panel can take them.
- **Reveal / face mounting**: the leaves stand in the wall opening, or on one face of the wall.
- **Operator**: the motor and track housing over the leaves.
- **Clear width**: the width a person can walk through with the door fully open.

## Layouts

The Layout row offers Patio, Bypass, **Single** and **Bi-parting**. For Single and Bi-parting, the **Panels** row sets the leaf count; more than one leaf per side makes the door telescopic.

| Layout | Panels | `slidingStyle` | `leafCount` | Preset width | Preset side panel |
| --- | --- | --- | --- | --- | --- |
| Single | 1 | `single` | 1 | 1.00 m | 1.03 m, on the parking side |
| Single | 2 | `telescopic` | 2 | 1.20 m | 0.70 m, on the parking side |
| Single | 3 | `telescopic` | 3 | 1.50 m | 0.60 m, on the parking side |
| Bi-parting | 2 | `bi-parting` | 2 | 1.10 m | 0.60 m each side |
| Bi-parting | 4 (2 + 2) | `telescopic-bi-parting` | 4 | 2.00 m | 0.60 m each side |
| Bi-parting | 6 (3 + 3) | `telescopic-bi-parting` | 6 | 2.40 m | 0.50 m each side |

Choosing a layout or a panel count writes that preset: width, side panels sized so the open leaves clear the whole opening, the **All glass** style (unless you picked another style yourself), no pull handle and an exposed operator (a flush or hidden operator is kept when you switch between automatic layouts). These are generic market sizes, not values from a standard. The **Panel** row (Left / Right) sets which way a one-sided door opens (`slideDirection`) and moves its side panel to the new parking side, so the order of the two rows does not matter; a bi-parting door has no such row.

Going back to Patio removes the side panels and every automatic-door field (operator, mounting, floor guide), and gives the door its 1.5 m width and handle back. Changing the door type removes the side panels, operator, mounting and floor guide.

The side panels and the transom take the leaf's look: each side panel repeats the leaf's style or custom segments, and the transom is glazed or solid like the leaf's top row, split over the side panels. They wear the door's frame and glass paint.

## Settings

All of these are in the door panel's Slide section. Every field is optional: a door that does not set it stores nothing, so existing scenes load unchanged.

- **Width** (Dimensions): the opening the leaves close, 0.5 to 3 m.
- **Left / Right sidelight** (Dimensions): the side panels, from 0 up to the door's width plus 0.03 m (a leaf and its lap). Swing-door sidelights keep their 0.6 m cap.
- **Transom** (Dimensions): 0 to 0.6 m.
- **Operator**: None (a manual door, no housing), **Exposed** (a header box over the leaves), **Flush** (built into the head; only a cover strip shows over the leaves) or **Hidden** (nothing shows). Exposed and flush add an **Operator** paint slot; the exposed box is in the frame's finish until painted.
- **Operator height** (exposed only): 0.05 to 0.5 m, default 0.15 m.
- **Mounting**: **In the reveal** (default) or **On the face**. A face-mounted door stands on the wall face the door faces.
- **Overlap** (face only): how far the closed leaves lap past each jamb and the head, 0 to 0.3 m, default 0.05 m.
- **Offset from wall** (face only): the gap between the wall face and the leaves beyond a fixed 3 cm that keeps them clear of a casing on that face, 0 to 0.2 m, default 0.02 m (the leaves stand 5 cm off the face).
- **Floor guide**: **Pins** by the jambs (default), a floor **Track** under the whole run, or **None**.
- **Open**: how far the leaves are open, the `operationState` that animates them.
- **Clear width**: read-only, the passage fully open, whatever the Open slider shows. It is off-centre when a side panel is too narrow to hold its parked leaves.

## How it is computed

Each side of the opening is split into equal pitches, one per leaf. Leaf `i`, counted from the parking side, rides track `i` and travels `i` pitches, so telescopic leaves move at 1 : 2 : … : n and end stacked. In the reveal, a leaf can park only within its side panel, minus the panel's frame member. When the panel is too narrow, the parked stack still covers part of the opening, and the clear width shrinks accordingly; once the stack intrudes by more than a pitch, the leaf nearest the jamb stays still. So, with no side panel, a single or bi-parting door in the reveal does not open, and a telescopic one opens only part way. On the face, the leaves park on the wall beside the opening and always clear it.

The 3D door, the plan, the panel's clear width, the agent tools and the usage checks all read this one computation (`packages/core/src/lib/door-sliding.ts`).

## Wall fit

The cutout is the leaves plus the side panels, the transom and, for an exposed operator in the reveal, the operator box at its top. On the face, whatever the operator, the leaves lap the head by the overlap, the 3 cm rail they hang from sits on them and an exposed box sits on the rail, all on the wall along the rail, so the wall must reach their top there. In the editor, when the wall is too low, only the transom shrinks; the leaves, rail and operator box never do. A wall pasted with its doors leaves out a door it is too low for, as the panel refuses an edit that stops fitting. A door given a sill (`add_door` `sillHeight`) is clamped the same way from its sill: one that carries parts over its cutout slides along a sloped top until they clear, and keeps its sill, where a plain door on a sill is still clamped as a window. Agent tools do not shrink the transom: `add_door`, `move_node` and `author_scene` refuse a door whose cutout, transom included, or face-mounted parts are above the wall top (`wall_too_low`).

## Rendering, plan and exports

- **3D**: each leaf on its own track in front of the frame's face, on the door's front face; fixed side panels and transom in the leaf's look; the operator box or cover strip; pins or track on the floor. The leaves follow the Open slider. The door is included in GLB export, with its leaf look and paint.
- **Plan**: each leaf drawn closed on its own track line, a dashed outline where it parks, and one arrow per moving side. An operator overhead is dashed: an exposed box's outline, or a flush cover's line.
- **Schedules**: the door schedule's operation reads Slide Left / Right (single leaf), Bi-parting, Telescopic Left / Right or Telescopic Bi-parting. Both door schedules list "Automatic operator" in the hardware when it applies.
- **IFC**: an automatic door exports as `OperationType = USERDEFINED`. `UserDefinedOperationType` carries the layout, leaf count and direction, for example `AUTOMATIC_SLIDING_TO_LEFT`, `AUTOMATIC_BI_PARTING_SLIDING`, `AUTOMATIC_TELESCOPIC_3_LEAF_SLIDING_TO_RIGHT` or `AUTOMATIC_TELESCOPIC_6_LEAF_BI_PARTING_SLIDING`. `Pset_DoorCommon.HasDrive` is `true` when the door has an operator. On import, these values are read back as the same layout, leaf count and direction, and `HasDrive` as an exposed operator.

## Agents and MCP

`add_door` takes the same fields as the panel: `doorType: 'sliding'`, `slidingStyle`, `slideDirection`, `leafCount`, `sidelightLeft` / `sidelightRight`, `transomHeight`, `operator`, `operatorHeight`, `mounting`, `mountingOverlap`, `mountingOffset`, `floorGuide` and `style: 'all-glass'`. `author_scene` takes them too, with its own names for three of them: `type: 'sliding'`, `leaves` and `along`. `apply_patch` writes the door node's fields as they are stored; there the look is `segments` / `contentPadding`, not `style`.

- Agent tools write no preset. Pass the side panels, the style and the operator yourself. For the door to clear its whole opening in the reveal, give each side panel at least a leaf's width plus the frame's thickness (`frameThickness`).
- A `leafCount` the style cannot draw is refused by `add_door` (`leaf_count_mismatch`); `author_scene` writes the style's default count and reports it.
- `add_door` returns `clearWidth` (metres, fully open) and `clearSpan` (`{ left, right }`, along the door from its centre). `apply_patch` returns the same, per automatic door it created or updated, in `doorFacts`.

The `pascal-3d` skill carries the same rules for agents.

## Limits

- Width is capped at 3 m in the panel, and the transom at 0.6 m, as for the other sliding doors.
- Clear width is reported only for the automatic styles. Patio, bypass and swing doors report none.
- Different defaults for agents and the panel: `add_door` with an automatic `slidingStyle` and no `style` gives the sliding door's glazed leaves (patio look) with a pull handle and no operator, while the panel's Layout row gives **All glass**, no pull and an exposed operator. Pass `style: 'all-glass'` and `operator` for the panel's look and operator; `add_door` has no field to remove the pull.
- Face mounting keeps the rail and the parked leaves between the wall's ends (a door slides along to stay on it, and a wall too short for them refuses it), but does not reserve that run of wall below the rail, as for the existing sliding doors: keep it clear of other openings, wall items and furniture yourself.
- In the reveal the tracks stand in front of the frame's face, one leaf depth and gap apart, so the leaves never cross the jambs or side panels, whatever the frame depth. With an explicit frame shallower than the wall they run in the reveal; with the default frame (as deep as the wall) the stack stands proud of the wall face. On the face the tracks start from the host wall's face (or from a frame standing proud of it), not from the frame, so a shallow frame in a thick wall does not pull the leaves into the wall.
- A face-mounted operator box sits right over the leaves, so it can hide the bottom of a transom on that face.
- Daylight reads an opening from the bounds of what the door builds, as for barn doors: a face-mounted door's rail, box and parked leaves widen and raise the opening it lets light through, past the cutout. Furniture keep-outs also cover the cutout only, not the run of wall the leaves park along.
- IFC keeps that a door is automatic, not how its operator is housed: flush and hidden operators come back exposed, or hidden where the wall has no room for the box's head.
- An IFC round trip does not bring back the side panels or the transom, nor the mounting, operator height or floor guide. A re-imported automatic door in the reveal therefore has no side panel to park its leaves behind.
- Not modelled: curved and revolving doors, automatic folding doors, airlocks, sensors, safety zones and the operator's mechanism.
