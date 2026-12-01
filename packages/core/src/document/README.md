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
order until no writes occur, with a 32-round limit. Every settler in a round receives the same
previous-round delta; its transaction reads include all writes staged so far. Failure is checked
after each settler, before invoking the next. Node field diffs are cached when needed, and the
final commit includes all rounds. A failure rolls back all writes and indexes.

Listeners run after settlement and history recording; their exceptions are reported, without
undoing the committed change. Writes during document or history notifications are rejected.
Commits carry `kind: 'edit' | 'undo' | 'redo' | 'load'`, separately from origin and history policy.

## Structural patches and cost

`DocumentPatch` uses node field writes plus `orderChanges`: each order change identifies a child,
a parent (`null` for roots), and preceding/following sibling anchors, or a null position to remove
it. Emitted patches never carry full sibling arrays. An empty `children` field can preserve the
presence of that property; order deltas carry its contents. Legacy numeric `position` fields are
`-1` placeholders; document replay uses the anchors. Do not send these patches to the legacy
operation interpreter. Explicit `rootNodeIds` and `childOrders` remain accepted replacement inputs
and are converted to deltas when committed. `removeFields` removes properties; `null` remains a
value. Unknown fields survive edits and replay.

Sibling order is maintained in an indexed persistent tree, so individual insertions, removals and
moves use logarithmic tree work and validate only affected nodes and ancestor paths. Batch creation
writes each new node once, even when all children share a parent. Explicit whole-order replacement,
subtree movement/deletion, collection replacement and requested whole-scene reads still cost the
amount of data they touch. Subtree deletion removes collection members in one batch per collection.
Child arrays are materialized lazily when read; retained node views keep their original order.

`apply` checks epoch and sequence before writing and rejects stale revisions atomically. It replays
patches without settlers or migrations. Undo and redo also replay the derived writes already
recorded in the transaction. History replay skips updates/deletes of nodes subsequently removed by
unrecorded writes; ordinary `apply` remains strict. Anchored structural undo preserves unrelated
unrecorded siblings. This is not general collaboration conflict resolution: overlapping field
writes still use the recorded values, and incompatible node identities/parents can reject replay.

## History and previews

History retains 50 entries. Ignored and paused commits preserve redo and break gesture adjacency.
`pause`/`resume` nest; `isPaused` and `resetPauses` expose that state, and `clear`/`load` reset pauses.
`beginGesture(key)` returns an idempotent release function. Overlapping owners, including distinct
keys, share one step until the last release. Net-zero gestures leave no undo step. A failed replay
preserves stacks and gesture ownership. `undo(steps)` and `redo(steps)` each produce one atomic
commit for the requested available entries.

`history.subscribe(listener)` observes stack and pause changes. `entries()` returns frozen
`{ past, future }` arrays of stable, read-only tokens in stack order (the top is last).
`materialize(token)` lazily returns the exact state before a past entry or after a future entry,
including the boundaries of an entire gesture. Persistent records retain those boundaries without
copying the scene on each edit. Materialization is cached at each boundary, costs a full scene read,
and does not include later ignored writes. Tokens expire on eviction, clear, load, or branching.

`transient.publish(owner, preview)` carries transforms, overrides and draft nodes independently
of commits, revisions and history. `entries()` enumerates owned previews; `clear(owner)` affects
one owner and `clearAll()` emits once if anything was present. A successful load clears all previews;
a failed load preserves them. Already-owned unchanged preview subtrees may be passed back by
reference to avoid cloning them. New input subtrees are copied. Cycles are supported. Typed-array
buffers are copied but not frozen, since JavaScript cannot freeze non-empty typed arrays; consumers
must treat returned buffer views as read-only.

## Reads, loading and facade integration

Nodes are indexed by kind, direct parent, nearest level (including a level itself), and collection.
Collection records are authoritative for membership; actions also maintain item membership mirrors.
Moving a subtree refreshes descendants' level membership. Ordinary field edits do not walk unrelated
nodes. Node/kind subscribers include parents whose child order changed; root-only order changes
still notify all-commit subscribers.

`snapshot()` materializes canonical content lazily and caches it until the next revision. `load()`
accepts canonical snapshots and optionally runs the constructor's explicit migrations once each.
It skips settlers, replaces the revision epoch and clears history, pauses and previews, including on
an identical load. Existing legacy migrations and action-specific policy have not moved here.
`dispose()` releases listeners, settlers, previews and history and rejects subsequent writes.

A legacy store facade must bridge synchronous subscription writers **before** final document
notification: dispatch its staged-state write phase through a registered settler, route writes into
the active transaction, and make legacy pause/resume scoped facade bookkeeping during that phase.
Nested derived writes then belong to the outer edit's patches and undo entry. Do not forward those
pause calls to document history while a transaction is active. Ordinary document observers remain
post-commit. That bridge, legacy normalization, idempotent pause semantics and restoration flags
need facade integration tests; they are not implemented by this standalone module.

Run focused checks from the core package:

```sh
bun test src/document
bun run check-types
bun run src/document/__bench__/scene-document.bench.ts
```

The opt-in benchmark measures edit/create/delete/reparent and undo with 1,000 and 10,000 children
under one parent, plus 500- and 2,000-node batches. It reports patch bytes and work counters and
asserts bounded structural validation, one node write per created node, and no snapshot builds.
