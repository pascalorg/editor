import type { ManifestLodsV1 } from '../schema'

/** How much of a model is drawn: 0 is the whole of it, 2 what is seen from afar. */
export type AssetTierLevel = 0 | 1 | 2

/** A box, by its lowest and its highest corner. */
export type AssetBounds = {
  min: readonly [x: number, y: number, z: number]
  max: readonly [x: number, y: number, z: number]
}

/** The mesh a model shows at one level of detail. */
export type AssetTierMesh<N> = {
  /** Names it: placements and levels with equal keys show one mesh. */
  key: string
  /** Where it is fetched from. Loads of one file take their turn together. */
  file: string
  /** `placed` as `compiledAsset.load` must be given it to load this mesh. */
  load: (placed: N) => N
}

/** What may stand in for a model until the mesh its place needs is there. */
export type AssetStandIns = {
  /** The whole model is fetched as fast as a lighter mesh. */
  direct: boolean
  /** It has a middle mesh of its own. */
  mid: boolean
  /** Its far mesh, `chunky` when it reads as blocks once large. Null for one that is no silhouette. */
  far: 'clear' | 'chunky' | null
}

/**
 * The levels of detail of one placement's model: what there is to show, never which of it to show.
 * The viewer picks a level for the camera, waits for a turn to load it and lets it go.
 */
export type AssetTiers<N> = {
  /** What the whole model takes up, scaled, in the frame of the node. */
  bounds: () => AssetBounds
  /** What its meshes cost, where that was measured. It says how close the far one may show. */
  lods?: ManifestLodsV1
  standIns: () => AssetStandIns
  /** Null where nothing is drawn at that level. */
  mesh: (level: AssetTierLevel) => AssetTierMesh<N> | null
}
