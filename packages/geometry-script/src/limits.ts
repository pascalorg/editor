/**
 * Bounds against a runaway script, not against big objects: a stadium roof or a
 * 200 m facade is a legitimate build. The host stops a script that runs too long
 * (it compiles in a worker it can kill); these bound what a finished build may
 * hold in memory and ask the GPU to draw. Mesh and emissive-mesh counts are not
 * bounded: published items draw 155 meshes or 56 emissive ones, so the manifest
 * reports them in `stats` instead.
 */
export const GEOMETRY_SCRIPT_LIMITS = {
  /** Triangles stored: an InstancedMesh's geometry counts once, however many copies it draws. */
  triangles: 300_000,
  /** Copies drawn by InstancedMeshes, over the whole build. */
  instances: 200_000,
  /** Triangles drawn: every copy of an InstancedMesh counts. */
  drawnTriangles: 10_000_000,
  materials: 32,
} as const
