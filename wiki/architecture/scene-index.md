# Scene objects and building quantities

The object browser and `query_bim` both read [the core scene index](../../packages/core/src/services/scene-index.ts). Every graph node has a row, including type definitions, spatial roots and hidden references. Node IDs stay stable through property edits. A catalog item ID identifies a reusable preset. The source IFC GUID identifies the imported occurrence. These identifiers serve different purposes.

## Ownership and editing

Keep the level and parent tree for spatial containment. Surface bindings and native hosted relationships determine what follows a host. Imported host IDs provide navigation where an actual constraint is unavailable. A host link alone does not ensure movement. Native surface adapters honor a vertical item's stored yaw. A normal-mounted catalog item faces the surface normal.

Use native pipe and duct properties for diameter and material. A typed element may reference a shared shape. Edit the instance's profile parameters or placement overrides for local changes. A source mesh keeps its authored shape. The optional `distribution` record carries per-occurrence discipline, system, run category, material, specification and one review comment. Keep the original evidence in `metadata.bim`. An editor material description alone does not change a render material.

## System navigation

The inspection editor derives a [system index](../../packages/editor/src/components/editor/building-systems.ts) from the document snapshot and collections. It assigns each occurrence one leaf and maps every ancestor to its members. Groups are temporary views. Component actions continue to use the original IDs. An occurrence-level system edit takes precedence over a source circuit. A linked device inherits a display group only when the trade and building match and the network is unambiguous. These inferred memberships and source-family folders do not establish connectivity. [Group resolution](../../packages/core/src/services/distribution-groups.ts) runs in the core scene index so the tree, object search and assistant use the same group names and membership. `groupBasis` distinguishes recorded systems, source families, served devices, network hosts, assembly parts and reciprocal IFC carrier ports. The last group uses imported port evidence and does not recalculate physical connections after an edit. A component can have a group while its actual system remains unknown.

A system selection isolates its physical members, leaving the component selection empty until a drill-down. Clicking a group label frames its members. The disclosure arrow only expands the branch. Back restores the previous page, search text and choice of expansion or isolation. Object search isolation follows refinements and only includes visible physical members. Hidden sources stay searchable. The first click on an unassigned member focuses its trade. The inspection presets do not rewrite saved visibility. X-ray context is excluded from picking. The renderer composes exploded assembly lifts with transient poses in the same coordinate space used by the picking, outlining and drawing paths. Level separation still belongs to the level system.

## Query contract

- `query_bim({"run":"cable","limit":0})` returns total modeled cable length, missing counts and the first 50 material and specification groups. Inspect `omittedGroups` before claiming a complete breakdown. A carrier is a separate route category.
- `query_bim({"discipline":"Electrical","search":"NM-B","limit":20})` returns matching node IDs and evidence. The system, discipline and class filters are case-insensitive exact matches. Search terms match together. Use `offset` for the next page. Results respect the persisted visibility flag only when `visibleOnly` is true.
- `query_bim({"discipline":"Electrical","systemGroup":"Circuit L1"})` includes components grouped under that label. Use `system` to require a recorded assignment, including an individual name in a multi-system IFC assignment. An explicit reassignment supersedes those imported names. Display names may repeat across buildings, so check occurrence IDs before editing.
- To comment, use an authorized `apply_patch` update with `data` equal to `{"distribution":{"comment":"Check the circuit label"}}`. The shared patch validator merges those fields. Read the node back by ID. This field is a single editable annotation. Use the host's normal collaboration tools for threaded discussions.

Read totals before pagination. Native paths use the 3D distance between successive points. Explicit and generated profile placements contribute each unsuppressed leg once. Suppressing every leg removes the active route quantity. Duplicate reference geometry marked `quantityOwner: false` remains searchable and is excluded from service counts. For imports, use checked source geometry where available. A two-port span is an estimate and must be identified as such. Missing lengths stay unknown. Fittings, carrier routes and suppressed type templates do not contribute to cable quantities. A length is a modeled route distance and excludes procurement allowances. Imported records may be stale after an unrelated mesh or connection edit. Preserve source and verification flags in generated answers.

## Design references

The separation of occurrence, system and quantity draws on [IFC distribution systems](https://standards.buildingsmart.org/IFC/RELEASE/IFC4_3/HTML/lexical/IfcDistributionSystem.htm) and [cable segment quantities](https://standards.buildingsmart.org/IFC/DEV/IFC4_3/HTML/lexical/Qto_CableSegmentBaseQuantities.html). [That Open](https://thatopen.com/bim-software-open-source/), [Revit System Browser](https://help.autodesk.com/cloudhelp/2024/ENU/Revit-MEPEng/files/GUID-66FB7394-007F-47F4-9107-A2DAAB533C77.htm) and [IPX](https://developers.integrated-projects.com/documentation/get-started) are reference points for browsing and data access. IFC class labels in the index do not guarantee a lossless IFC round trip.

## Inspection imports

The editor and viewer opt in through `inspectionInfo(site)` on the root site.
An importer supplies `metadata.inspection` with two nonempty strings. The
`key` distinguishes the scene for transient selections and `source` names the
import source. Neither value grants access. Incomplete tags leave normal
projects alone. The viewer also requires collections. Omit the tag when
creating an ordinary project. Keep authored visibility and node IDs intact.

Use native node kinds and distribution properties for editable data. Put
source evidence under `metadata.bim`. Older imports can also use descriptive
collection names as display hints. These names are not stable identifiers
or evidence that a measurement was verified. A fitted roof plane can contain
up to 20,000 vertices and 40,000 triangles. Store larger source surveys as
referenced assets. The fitted outline is active for unglazed shed planes and
is retained if the user switches the roof type and switches back.
