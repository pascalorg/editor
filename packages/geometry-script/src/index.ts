export {
  type AssetCompilerDiagnostic,
  type AssetCompilerPipelineOptions,
  collectHeavyRepeatDiagnostics,
  compileAssetPipeline,
  runAutoLodPass,
} from './asset-compiler-pipeline'
export {
  AUTO_LOD_TRIANGLE_THRESHOLD,
  HEAVY_REPEAT_WITHOUT_LOD_THRESHOLD,
  type LodPolicy,
} from './auto-lod'
export { type AutoUvReport, hasDegenerateUvs, runAutoUvPass } from './auto-uv'
export {
  compileGeometryScript,
  GEOMETRY_SCRIPT_LIMITS,
  type GeometryScriptCompileInput,
  type GeometryScriptCompileOutput,
  type GeometryScriptMount,
  inspectGeometryUvs,
} from './compile'
export { compileDeferredLods } from './deferred-lods'
export {
  collectSceneEmbeddedTextureStats,
  inspectGlbEmbeddedTextures,
} from './embedded-texture-stats'
export {
  createOpticalMaterial,
  OPTICAL_PBR_PRESETS,
  type OpticalPbrPresetId,
  opticalPreset,
} from './optical-presets'
export { moduleKey, transformModule } from './transform'
export {
  applyHardSurfaceWeathering,
  HARD_SURFACE_WEATHERING_PRESETS,
  type HardSurfaceWeathering,
  type HardSurfaceWeatheringPresetId,
} from './weathering-bake'
