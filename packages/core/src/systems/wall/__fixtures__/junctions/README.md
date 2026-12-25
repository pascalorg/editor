# Wall junction observations

`observations.json` freezes the geometric solver at editor revision `0bf2713eb` with Bun 1.5.0. The test reads the 20 plate-corpus files named by the ingress baseline. It also builds the wall geometry and containers for two corridor buildings (30 and 50 storeys) and ten storeys without walls. Each source is checked raw and after `prepareSceneSnapshot`.

To reproduce the observations independently of the link reader, walk levels in source order and walls in child order. For a missing child list use parent membership in source order. Run `calculateLevelMiters` at 0 and 0.025 m. Record each group in map order with its key, exact meeting point, ordered wall-index and role pairs, and both ordered intersection maps with wall indices in place of ids. Count one pair for every two ends and every end with each through wall.

Hash compact `JSON.stringify` output, numbers rounded, with SHA-256 throughout. For each padding hash the ordered array of `getWallPlanFootprint` results. Hash `{ groups, footprints }` in the field order shown in `layout`, then hash the ordered array of `[levelId, wallIds, layoutHash]` triples, including empty levels. Every number is rounded to 1e-9 before hashing, because the last bit of `Math.atan2` and its kin differs between platforms. Keep these digests fixed when changing the link implementation.
