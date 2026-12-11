# Spatial Queries

*Placement validation for tools — `canPlaceOnFloor`, `canPlaceOnWall`, `canPlaceOnCeiling`.*

Applies to: `packages/editor/src/components/tools/**` and `packages/editor/src/lib/placement-family.ts`.

`useSpatialQuery()` validates whether an item can be placed at a given position without overlapping existing items. Every placement tool must call it before committing a node to the scene.

**Source**: `packages/core/src/hooks/spatial-grid/use-spatial-query.ts`

## Hook

```ts
const { canPlaceOnFloor, canPlaceOnWall, canPlaceOnCeiling } = useSpatialQuery()
```

All three methods return `{ valid: boolean; conflictIds: string[] }`.
`canPlaceOnWall` additionally returns `adjustedY: number` (snapped height).

---

## canPlaceOnFloor

```ts
canPlaceOnFloor(
  levelId: string,
  position: [number, number, number],
  dimensions: [number, number, number],   // scaled width/height/depth
  rotation: [number, number, number],
  ignoreIds?: string[],                   // pass [draftItem.id] to exclude self
): { valid: boolean; conflictIds: string[] }
```

**Usage in a tool:**
```ts
const pos: [number, number, number] = [x, 0, z]
const { valid } = canPlaceOnFloor(levelId, pos, getScaledDimensions(item), item.rotation, [item.id])
if (valid) createNode(item, levelId)
```

---

## canPlaceOnWall

```ts
canPlaceOnWall(
  levelId: string,
  wallId: string,
  localX: number,          // distance along wall from start
  localY: number,          // height from floor
  dimensions: [number, number, number],
  attachType: 'wall' | 'wall-side',  // 'wall' needs clearance both sides; 'wall-side' only one
  side?: 'front' | 'back',
  ignoreIds?: string[],
): { valid: boolean; conflictIds: string[]; adjustedY: number }
```

`adjustedY` contains the snapped Y so items sit flush on the slab — always use it instead of the raw `localY`:

```ts
const { valid, adjustedY } = canPlaceOnWall(levelId, wallId, x, y, dims, 'wall', undefined, [item.id])
if (valid) updateNode(item.id, { wallT: x, wallY: adjustedY })
```

---

## canPlaceOnCeiling

```ts
canPlaceOnCeiling(
  ceilingId: string,
  position: [number, number, number],
  dimensions: [number, number, number],
  rotation: [number, number, number],
  ignoreIds?: string[],
): { valid: boolean; conflictIds: string[] }
```

---

## Slab Elevation

When items rest on a slab (not flat ground), use these to get the correct Y:

```ts
import { spatialGridManager } from '@pascal-app/core'

// Y at a single point
const y = spatialGridManager.getSlabElevationAt(levelId, x, z)

// Y considering the item's full footprint (highest slab point under item)
const y = spatialGridManager.getSlabElevationForItem(levelId, position, dimensions, rotation)
```

---

## Rules

- **Always pass `[item.id]` in `ignoreIds`** when validating a draft item that already exists in the scene — otherwise it collides with itself.
- **Use `adjustedY` from `canPlaceOnWall`** — don't use the raw cursor Y for wall-mounted items.
- **Use `getScaledDimensions(item)`** (`packages/core/src/schema/nodes/item.ts`) to account for item scale, not the raw `asset.dimensions`.
- Validate on every pointer move for live feedback (highlight ghost red/green). Only `createNode` / `updateNode` on pointer up or click.

The `place-on-surface` family (`packages/editor/src/lib/placement-family.ts`) is the reference implementation: one proposal per pointer event, a red ghost with its `reason` on refusal, and a single commit.

## Resting on host surfaces

`resolveSurfacePlacement` checks the footprint centre after the active snapping and rotation,
expressed in the surface frame. It transforms the midpoint of the scaled local bounds; omitted
bounds default to a bottom-centred box. Projecting a rotated box onto XZ preserves that centre.
The outer boundary includes the existing small tolerance; hole boundaries and interiors refuse.
Overhang and a child larger than its host are valid. The fit check never clamps or moves the pose.
Hit-derived surfaces use the host's local bounds rectangle when dimensions are available.

The catalog and registry movers use this predicate for placement and movement. Leaving the region
unlinks through the existing floor/support preview path. Refusals retain machine-readable reasons
and the normal invalid preview colour, with no text label. The paired grid event cannot turn a
refused surface preview into a hidden floor commit. Procedural attachment validation uses the same
centre rule so a permitted overhang survives validation. Floorplan retention shares the resolver;
its existing detach behaviour is unchanged.
