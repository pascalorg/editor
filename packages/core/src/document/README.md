# Scene document

`@pascal-app/core/document` is a standalone, plain TypeScript document. It does not import the
React or zustand stores at runtime. Existing store consumers are unchanged.

```ts
const document = new SceneDocument(canonicalSnapshot)
const { commit } = document.transact(
  { origin: 'local', history: 'record', label: 'Rename' },
  tx => tx.updateNode(nodeId, { name: 'New name' }),
)
document.history.undo()
```

Transactions expose staged reads and node, collection, material and plugin writes. Nested
transactions use the outer metadata and emit one commit. Any failed nested transaction poisons
the outer transaction even if its exception is caught. Callbacks and settlers must be synchronous;
a transaction handle cannot be used after its transaction. Registered settlers run in registration
order until no writes occur, with a 32-round limit. A failure rolls back all writes and indexes.
Listeners run after settlement and history recording; their exceptions are reported, without
undoing the committed change. Writes during notification are rejected.

Patches and inverses are captured on touched records while writing, including optional-field
removal, root and child ordering, collections, materials and explicit plugin state. `DocumentPatch`
extends `SceneOperationPatch`, but its structural writes are **exact**: parents and roots are
included explicitly, without inferring sibling changes during replay. Apply these patches with
`SceneDocument.apply`, not the legacy store interpreter. `childOrders` can specify an explicit
child sequence; emitted patches represent children in node field updates. `removeFields` deletes
properties; `null` remains a value. Unknown node fields survive edits and replay.

`apply` checks both epoch and sequence before writing and rejects stale revisions atomically.
It replays exact patches without settlers or migrations. Undo and redo also replay exact patches,
including derived writes already recorded in the original transaction. History retains 50 entries.
`pause` and `resume` nest. `beginGesture(key)` returns an idempotent release function; owners
sharing a key group their adjacent recorded commits into one undo step. Ignored or paused writes
break grouping and invalidate redo. History is local patch history; it does not rebase edits over
subsequent remote changes.

Nodes are indexed by kind, direct parent, nearest level (including a level itself), and collection.
Collection records are authoritative for membership; collection actions also maintain item
membership mirrors. Moving a subtree refreshes its descendants' level membership. Ordinary field
edits do not walk unrelated nodes. Node/kind subscribers are notified only for changed nodes/kinds;
root order and other document-only changes still notify all-commit subscribers.

Inputs are copied and owned values are frozen. `snapshot()` materializes the complete canonical
scene lazily and caches it until the next revision. `load()` accepts canonical snapshots and
optionally applies the constructor's explicit `migrations` once each, in order. Legacy callers must
supply their migrations or an already canonical snapshot. Loading skips settlers, replaces the
revision epoch and clears history, including on an identical load. The existing legacy store's
migration pipeline has not moved into this module.

`transient.publish(owner, preview)` carries transforms, overrides and draft nodes independently
of document commits, revisions and history. Clearing an owner affects only that owner's preview.
`dispose()` releases listeners, settlers, previews and history and rejects subsequent writes.

Run focused checks from the core package:

```sh
bun test src/document/scene-document.test.ts
bun run check-types
bun run src/document/__bench__/scene-document.bench.ts
```

The benchmark is opt-in. It measures single-node edits and undo on 1,000- and 10,000-node documents,
checks unchanged node identities, and asserts one node write per operation and no snapshot builds.
