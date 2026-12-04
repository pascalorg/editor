# Plain geometry

`@pascal-app/core/geometry` has no runtime package dependencies. A builder receives a node,
a detail level and JSON dependency data resolved by its caller. Results contain triangle
buffers, material slots and request freshness metadata. The v1 plugin manifest is unchanged;
`createPlainGeometryRegistry()` creates an independent, explicitly populated dispatch table.

Positions and part bounds are in part coordinates. `localMatrix` is an optional column-major
affine transform into result coordinates; result bounds contain those transformed positions.
Pick ranges address triangle-aligned indices, or vertices when there is no index buffer.
Empty results have no parts and bounds `[0, 0, 0, 0, 0, 0]`.

Builders project only shape-affecting parameters into `geometryHash`, along with a builder ID,
builder version and detail. Include construction choices that change vertices, but exclude
placement, appearance, element IDs and request freshness. Material descriptors and part matrices
can change while the shape hash stays the same: do not reuse an entire result by hash alone.
The hash is a deterministic, non-cryptographic cache key. Bump the builder version when its
geometry algorithm changes. Builders may initially produce identical detail levels.
Elements retain shape-only hashes on each bucket and include the row/part instance layout and
multiplicity in the result hash. Material-driven bucket splits do not change that layout hash.

The caller compares `depsVersion` and `previewGeneration` with its current request before
accepting a worker result. These fields are not part of shape identity.

`validateGeometryResult` throws for invalid attributes, indices, pick ranges, matrices, bounds,
material references or freshness fields. `geometryBounds` computes bounds from transformed
positions. `collectGeometryTransferables` deduplicates the backing ArrayBuffers, including UVs,
indices and matrices, without transferring them. SharedArrayBuffers are not supported.

Transferring consumes **all views of each backing buffer**, including views outside the result.
Call `cloneGeometryResult(cached)` before transferring if the cache or another consumer still
owns a view. The clone preserves shared views within the copy but shares nothing with its source.
Do not transfer a live cached result directly.
