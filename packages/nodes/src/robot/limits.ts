/**
 * What one robot may cost the editor. Past any of these a robot fails with the limit as its
 * reason, instead of holding the scene or the tab. Generous for real robots: a humanoid's catalog
 * entry is a URDF of a few hundred kilobytes, a few dozen links and mesh files, about 34 MB of
 * meshes in all and up to some 20 MB in one file.
 */

/** One robot's whole load: host lookup, description, every mesh read, loader import and parse. */
export const ROBOT_LOAD_DEADLINE_MS = 120_000

/** A URDF, read or handed inline by a host. */
export const ROBOT_DESCRIPTION_MAX_BYTES = 4 * 1024 * 1024

/** One mesh file, counted as it streams in. */
export const ROBOT_MESH_MAX_BYTES = 64 * 1024 * 1024
/** Every mesh of one robot as decoded geometry, a file named many times counted once. */
export const ROBOT_MESHES_MAX_BYTES = 512 * 1024 * 1024

export const ROBOT_MAX_LINKS = 1_000
export const ROBOT_MAX_JOINTS = 1_000
/** Visual and collision elements, counted together. */
export const ROBOT_MAX_VISUALS = 5_000
/** Distinct mesh file paths. */
export const ROBOT_MAX_MESH_FILES = 1_000

export const megabytes = (bytes: number) => `${bytes / (1024 * 1024)} MB`
