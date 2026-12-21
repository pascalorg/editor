# Opening schedules and change review

In Edit, choose a level and switch to Select. Open **Data** from More views or run **Find objects in Data** from the command palette (⌘K or Ctrl+K). The command keeps the scene beside the schedule. The view bar can swap the plan and 3D while the schedule stays open.

## Try it

1. Select a wall or one of its windows. **Select windows on this wall** shows how many selectable windows it will pick. The palette offers the same command. A corner assembly or inconsistent wall ownership prevents this action.
2. Open **Data** and choose **Selection**. Try **Windows**, **Doors**, or **All** for the current level. Search accepts a mark such as `W-101`, a name, an ID or terms such as `exterior doors`, `200 mm walls` or `rooms kitchen`. Dimension searches include the sill and head, including negative elevations. Room and wall results appear when searching. Words for kinds and exterior faces are English. Unknown exterior status never counts as exterior.
3. Pick a mark to select and frame the object. Shift, Ctrl or ⌘ toggles membership. Use the arrow keys from the search field to visit marks. Enter in search chooses a unique result only. **Select similar** matches opening family and nominal dimensions, or wall type and thickness.
4. Click a dimension to edit that opening. To edit the whole selection, use a dimension button beside the selected count. Enter `1600mm`, `+50mm` or `×2`. Plain numbers use the unit shown beside the input. A negative sill like `-100mm` sets an elevation below the support. Use `-=50mm` to lower each sill by 50 mm. Window height changes keep the sill fixed. The head is derived. Rough opening dimensions remain independent.
5. Choose **Review**. Compare old and proposed values and switch between **Before** and **After** in a split view. Select a row to frame a problem. A failed row blocks the whole request. Correct the value or explicitly uncheck rows and review again. **Cancel** or Escape in the form clears the preview.
6. **Apply** commits one scene edit. Undo once to restore the openings. After a scene change, review again. If selection changed, restore the selected IDs or cancel and start with the new selection.

## Implementation and limits

- The [floorplan extension](../../packages/editor/src/lib/floorplan/floorplan-extension.ts) opts kinds into Data. The built-in nodes provide space, host and opening roles. The opening definitions specify size limits, sill support and door handle scaling. Pair the editor and nodes packages from the same release. Hosts without an opening contribution keep their existing views.

- The [query](../../packages/editor/src/lib/opening-review/query.ts) reads active-level, visible, selectable objects. It excludes transient nodes, selection proxies and session-group members. The [schedule](../../packages/editor/src/lib/floorplan/schedules.ts) resolves marks before filtering, with grouping off. IDs survive sort, filtering and mark changes.
- The [planner](../../packages/core/src/building/opening-review.ts) supports ordinary rectangular openings on straight standard walls. It checks horizontal and vertical fit, support, locks and sibling overlap against the complete proposed set. Scripted, corner, non-rectangular, roof, curtain wall and compound door cases require their own tools.
- The [review](../../packages/editor/src/components/ui/opening-data/review.tsx) publishes temporary overrides under its own owner. Apply rechecks the document, current selection, edit permissions and history state before one batched update. The host retains its own save and collaboration lifecycle. Only [the editor](../../packages/editor/src/lib/opening-review/edits.ts) can apply this proposal.
- Run `bun test packages/editor/src/lib/opening-review packages/editor/src/components/ui/opening-data` after building the workspace dependencies. The nine-window example starts at a height of 800 mm with a sill of 800 mm. At a height of 1600 mm the head is at 2400 mm and the center at 1600 mm.

## Preview from an agent

Use `find_by_type` to identify objects, then ask `review_openings` about one level. An example request for two windows follows.

```json
{ "levelId": "level_main", "openingIds": ["window_1", "window_2"], "height": "1600 mm" }
```

An agent can review 1–50 unique IDs and exactly one absolute dimension. Use unit-bearing text or numbers in metres. This operation checks geometry on the current snapshot. Each row includes its ID, wall ID, before and proposed dimensions and any issue. Rows marked `unchanged` already meet the target. Any other issue blocks the batch and leaves `proposedIds` and `affectedWallIds` empty. A ready result predicts geometry only. The tool never applies changes, grants permission or reserves the objects. To commit, review the selection and values in Data against the current scene.
