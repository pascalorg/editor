import { type AssetCompilerPipelineOptions, prepareAssetPipeline } from './asset-compiler-pipeline'
import { weldVertices } from './build-geometry'
import { mergeByPartAndMaterial, visibleBounds } from './compile'
import { decodeLod0 } from './decode-lod0'

/**
 * The visual tiers of a build that answered `lodDeferred`, made from its frozen LOD0: its bytes and
 * hash stay the ones the scene holds. A script's own `buildLod` tiers came with the LOD0 and are not
 * remade; embedded images need a browser to decode. CPU-bound: a server runs it off its event loop.
 * Null when the LOD0 can have none (it is animated) or making them failed.
 */
export async function compileDeferredLods(
  glb: ArrayBuffer,
  options: Omit<AssetCompilerPipelineOptions, 'lodBudgetMs' | 'deferLod'> = {},
) {
  const root = await decodeLod0(glb)
  const passes = await prepareAssetPipeline(
    root,
    { ...options, lodBudgetMs: undefined, deferLod: false },
    { eligible: !root.animations.length, bounds: visibleBounds(root) },
  )
  const mid = passes.candidates[0]
  if (mid) {
    mergeByPartAndMaterial(mid.root, new Set())
    weldVertices(mid.root)
  }
  mergeByPartAndMaterial(root, new Set())
  weldVertices(root)
  return passes.encodeLods(glb)
}
