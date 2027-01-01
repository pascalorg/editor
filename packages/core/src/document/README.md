# Scene document

`@pascal-app/core/document` is a standalone, plain TypeScript document. It does not import
React or zustand at runtime. The scene and live-preview hooks now expose it through the E-019 facade.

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

Intent bindings use an ordinary replay-enabled settler: indexed delete freezes, then resolution
of changed nodes and their followers. The facade attaches it after its writer bridge so existing
rounds dispatch the resolved followers and their ids. It refreshes the retained facade view after
binding writes, including net-zero edits for which the existing no-commit dispatch is used. No
additional dispatch or settlement phase is involved. Repeated resolution writes nothing when
values already match. Loads resolve caches at ingress; worker replicas consume resolved patches.
History and carried drafts restore authored components only, retaining resolved components and
freezing references whose targets have been deleted.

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

Before each replayed patch, history captures live build images into the patch for the return trip.
Replay keeps matching live images first, then matching carried images, and drops images of another
build, including when restoring deleted nodes. Annotation commits still add no history step.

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

### Invalid stored scenes

Loading is a data boundary, not an edit: schema-invalid fields, missing parents, dangling child
references and parent cycles remain available to scene validation and repair tools. Loading does
not validate topology or replace malformed `children` values with empty arrays. Ancestry indexes
stop at missing parents or repeated ancestors; nodes without a reachable level are indexed under
`null`. The snapshot envelope must still contain its node, collection and material records and
unique order lists. Clone, migration or envelope failures leave the previous document intact.

Edits validate node identity, changed collection membership and changed parent/order relationships.
A new or moved node must have an existing direct parent and reciprocal order membership; deletion
must remove its membership and children. Changed order membership must agree with parent links.
Ancestor walks reject cycles containing a newly created or changed parent link, while allowing
unchanged cycles above the edited subtree. Existing inconsistencies are carried, not silently
repaired, and ordinary field edits need not repair unrelated topology. Deleting a cyclic subtree
visits each node once. Patch replay uses the same checks, including undo/redo: it cannot introduce
a new inconsistency, even when replaying an inverse of a repair to an invalid scene.

The facade loads migrated snapshots directly instead of recreating them through edit operations.
Existing legacy migrations still apply their own policy. Compatibility writes retain explicit
`undefined` fields; removing a property is a separate operation. This preserves cleanup results
and leaves malformed stored data visible to validators after unrelated edits.

Store writes requested during a load's legacy subscription notification are queued until the load
action and history reset finish. They then run synchronously, in order, as one published transaction
with ignored history. Functional `setState` updaters read the preceding queued writes. A failed
queued transaction rolls back its writes and throws to the load caller; the loaded scene remains.

A legacy store facade must bridge synchronous subscription writers **before** final document
notification: dispatch its staged-state write phase through a registered settler, route writes into
the active transaction, and make legacy pause/resume scoped facade bookkeeping during that phase.
Nested derived writes then belong to the outer edit's patches and undo entry. Do not forward those
pause calls to document history while a transaction is active. Ordinary document observers remain
post-commit. That bridge, legacy normalization, idempotent pause semantics and restoration flags
are covered by `store/document-facade.test.ts` and the store/system integration suites. The facade opts its bridge into replay notifications so restoration flags are visible before legacy listeners run. Ordinary document settlers still skip replay and load.

Run focused checks from the core package:

```sh
bun test src/document
bun run check-types
bun run src/document/__bench__/scene-document.bench.ts
```

The opt-in benchmark measures edit/create/delete/reparent and undo with 1,000 and 10,000 children
under one parent, plus 500- and 2,000-node batches. It reports patch bytes and work counters and
asserts bounded structural validation, one node write per created node, and no snapshot builds.

## Legacy facade

`useScene.document` provides document diagnostics and transient ownership; scene writes use the facade.
Detached stores own independent documents.
Public `getState()`, hook selectors and subscription boundaries retain lazily materialized plain
`nodes`, `collections` and `materials` records, so structured cloning and existing whole-map readers
continue to work. Retained boundaries never change. The document owns copies of input nodes;
loading or replay does not promise identity with the caller's input objects.

Actions use tracked copy-on-write records and forward changed fields inside a transaction. Explicit
`setState` on document fields performs a full compatibility diff and increments
`useScene.diagnostics.fullDiffs`, including a cloned no-op that still notifies legacy listeners.
Canonical roots include every parentless node; compatibility writes repair reciprocal child order.
A following operation can flush settlers inside an outer transaction when it needs a derived read.
Paused detection/roof derivations explicitly amend the originating history entry.

Temporal arrays expose stable entry tokens. Reading a token's `nodes` materializes its exact history
boundary; `temporal.setState` can restore retained token arrays for cancellation. The legacy boolean
pause/resume API owns at most one document pause. Pauses inside the settler bridge are scoped facade
bookkeeping. Fresh/carry drafts use a history projection; that compatibility path can enumerate the
scene, while ordinary actions and undo do not. Build images are annotations, and source changes keep
only images of their own artifact. The legacy operation interpreter forwards explicit
`source.images` writes and removals to document transactions before its whole-source compatibility
write, so journal annotation changes remain exact while ordinary same-build source edits keep images.

Preview owners merge in publication order, with newer transform/terrain entries taking precedence
and override fields merging. Legacy clear methods clear only their own owner; loading clears every
owner, including terrain. Legacy preview publishing transfers ownership of already immutable terrain
fields to preserve stroke/snapshot identity. Direct document publishing copies values by default.

Run `bun run src/store/__bench__/use-scene.bench.ts` from core to measure the facade at 1k/10k nodes.
It asserts zero compatibility diffs and zero snapshot builds for ordinary edit/undo, with two node
writes per edit/undo pair. Subscribers that explicitly read whole maps still pay for that read.

`document.view().nodes`, `document.snapshot().nodes` and `useScene.getState().nodes` share one
frozen plain record per node version, materialized only on first access. Identity-keyed caches
therefore work across store, selector and frame-system reads. Retained records keep their query
and wall-adjacency indexes. Core settlement and draft bookkeeping use the internal `retainedView()`
boundary for indexed reads without materializing a dictionary; history entries remain lazy.

React consumers can use `useNode(id)`, `useNodes(ids)`, `useChildIds(id)` and
`useNodesOfKind(kind)` for scoped document subscriptions. `useSceneNodeSelector(nodes => ...)`
supports derived graph reads: it tracks the ids resolved synchronously by the selector, including
missing nodes and changing parent chains. Return the selected values, not the record itself or a
callback that will read it later. A single-kind `queryNodes` read, optionally filtered by parent,
uses the retained index in scene order. It checks changed IDs against previous matches and the
predicate so even an empty selection sees new matches. Read the parent's `children` as well
when sibling order matters. A load rechecks queries even if only record order changed.
Enumeration and queries without a single kind restart on the shared plain snapshot and follow
all commits. Each evaluation discovers its dependencies anew so a selector can narrow again.
Keep selectors pure. Work before a whole-record read can run twice per edit. Inline selectors
retain their subscription source. Changed render inputs are read on the next render.
Use the kind hook for kind-wide queries. Its array is shared by all consumers and stays
identical across unrelated commits. Memoize recursive node dispatchers so a
parent edit does not render unchanged descendants. Frame systems read the current dirty set inside their frame
callback rather than subscribing React to every dirty-set update.

`useScene.subscribeChanges((state, previous, changedIds) => ...)` is the facade's settlement
subscription for derived systems. It supplies retained, indexed records without materializing the
whole scene, including paused writes and history replay. Derivations can write synchronously into
the originating transaction. Durable observers such as autosave use `subscribeSceneCommits` and
its `patch`/`inverse` instead; reading a commit's legacy `before`/`current` dictionaries still
materializes a cloneable snapshot on demand. `readSceneSnapshot(commit.before)` (or `current`)
provides retained indexed records for patch consumers; scope lookups to the patch's changed ids.

Retained views support `queryNodes` by kind and parent. Wall history invalidation queries spatial
cells at both boundaries to include former junctions. `document.diagnostics.nodeEnumerations`
counts whole-node-record reads, while `useScene.diagnostics.fullDiffs` counts arbitrary document
`setState` calls. Draft history projects touched IDs and keeps carry-owned fields through replay.
`useScene.temporal.getState().createdNodeIdsSince(entry)` inspects entry patches without reading
its lazy snapshot. Serialization remains part of an actual save, load, or explicit snapshot read.

### Large documents and placement rows

Placement table patches use indexed node fields (`placements.rows.12`) plus a final
`placements.rows.length` when the table changes size. Generator and retained overrides
use `placements.generator` and `placements.retainedOverrides`. A row edit carries only
that row in each direction; unchanged rows retain their identity. These fields follow
the same read/write interpreter as `source.images`. Canonical snapshots still contain
ordinary placement arrays. Repetition changes can touch many rows; replay copies their
array once per node update. Indices address a specific revision, not a collaboration
merge across reordered tables.

`loadChunked(snapshot, { budgetMs, yieldTask, onChunk, signal })` stages owned values,
orders and query indexes before publishing one load commit. Its default task budget is
8 ms. Edits or another load during hydration reject the staged result instead of
replacing newer work. Invalid stored fields remain available for repair. Synchronous
`load` uses the same hydration path. Loaded history starts from an immutable baseline;
its persistent tree contains subsequent edits, and baseline query indexes are lazy.
User migration callbacks, arbitrary subscriber work, and non-plain binary values can
still be indivisible work; the final chunk includes publication and subscriber time.

`serializeSceneSnapshot` is a pure JSON encoder. `SceneSaveReplica` accepts an initial
snapshot and revision, then `saveReplicaPatch(commit)` envelopes, including undo/redo.
It rejects revision gaps before mutation and returns revision-tagged checkpoints. A host
can run the replica and encoding in a worker: per-edit transport clones only the patch.
`DocumentWorkerPool` implements the transport: snapshots stream in bounded node/row chunks,
then edits and undo/redo send only patches. Each queued and returned job is revision checked;
termination rejects pending work. Geometry hosts use two workers on smaller machines, up to
four with additional CPU cores, divided between legacy/page work and registered builders.
Workers transfer owned geometry arrays; their caches never lose buffers to a transfer.
Construction, transport and runtime failures reject the affected work so callers can use their
main-thread implementation. A failed pool restarts once from the current snapshot; a second failure
terminates its ports and subscription. Revision gaps request a fresh snapshot before further work.
Each worker must answer `hello` before it receives jobs. A worker whose script never evaluates may
raise no `error`, so silence past `DOCUMENT_WORKER_HANDSHAKE_MS` sends its work to the main thread
without a restart; the progressive load worker uses the same handshake. Worker entries import
`@pascal-app/core/worker-scope` first: Next compiles worker chunks as client code, where
`typeof window` becomes `"object"`, and the alias keeps guarded `window` reads (three) valid.

`SceneSerializer` maintains one save worker. `checkpoint()` returns the canonical snapshot JSON
(including explicit plugin-install state) and the saved node count, with main-thread serialization
as the fallback when the worker fails.
The editor's `onSaveSerialized` callback receives that payload; the original `onSave` callback
continues to accept a graph. Draft projections and synchronous exit flushes retain the existing
save guards. Storage and network acknowledgement remain host responsibilities.

`loadSceneProgressively` parses, migrates and validates in a worker using the synchronous loader's
preparation function. It publishes the requested active level and its dependencies first, then the
complete document through `loadChunked`, retaining one load epoch. The first stage includes all
level records so upper-storey elevations are final. A superseding load aborts this load; a later
stage failure restores the preceding snapshot only while this load still owns the document.
Worker failures use the same preparation and staged publication on the main thread. Hosts must keep editing and
saving locked until the final stage. A signal cancels transport and unfinished hydration.
Registered plugin defaults are applied to bounded chunks by the host; custom executable schemas
are not cloned into the worker.

Run `PASCAL_BLENDER=/nonexistent bun run src/document/__bench__/scene-document.bench.ts --scale`
from core for 10k/30k/50k load and 10k-row edit/undo, checkpoint serialization, worker
message preparation, and measured hydration chunks. Timings are observations, not hard
real-time guarantees under GC or competing work.
