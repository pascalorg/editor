import { useThree } from '@react-three/fiber'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ACESFilmicToneMapping,
  Color,
  HalfFloatType,
  Layers,
  Matrix4,
  NeutralToneMapping,
  type Object3D,
  RGFormat,
  Scene,
  UnsignedByteType,
  Vector3,
} from 'three'
import { bloom } from 'three/addons/tsl/display/BloomNode.js'
import { fxaa } from 'three/addons/tsl/display/FXAANode.js'
import { ao as gtao } from 'three/addons/tsl/display/GTAONode.js'
import { traa } from 'three/addons/tsl/display/TRAANode.js'
import {
  add,
  convertToTexture,
  diffuseColor,
  Fn,
  If,
  ivec2,
  mix,
  normalView,
  normalWorldGeometry,
  oscSine,
  output,
  premultiplyAlpha,
  renderOutput,
  sample,
  saturation,
  screenUV,
  smoothstep,
  time,
  color as tslColor,
  float as tslFloat,
  length as tslLength,
  uniform,
  vec3,
  vec4,
  velocity,
} from 'three/tsl'
import { RenderPipeline, type WebGPURenderer } from 'three/webgpu'
import { backdropColors, backdropGradient, flatBackdropOutput } from '../../lib/backdrop'
import {
  blueHourGain,
  IndirectAOScenePass,
  indirectDiffuseAttachment,
  warmDisplayShadows,
} from '../../lib/daylight/indirect-ao'
import {
  DAYLIGHT_BLOOM,
  DAYLIGHT_GRADE,
  DAYLIGHT_INK_BACKDROP,
  daylightGradeRgb,
  isDaylightAtmosphere as isDaylight,
} from '../../lib/daylight/look'
import { subscribeRoomMaterials } from '../../lib/daylight/material-events'
import { daylightRoomContext, supportsRoomProbes } from '../../lib/daylight/room-context'
import {
  createBeautyLightingPrewarmer,
  subscribeRoomShadowSpots,
} from '../../lib/daylight/room-shadow-lighting'
import { setShadowMotionFactor } from '../../lib/daylight/shadow-pcss'
import { buildDebugAovDisplayRgb } from '../../lib/debug-aov'
import { edgeColorFor, edgeOpacityScaleFor } from '../../lib/edge-style'
import { createEdgeDepthSampler, inkedEdges } from '../../lib/ink-edges'
import { refreshIsolation } from '../../lib/isolation'
import { LayerPassIndex, LayerPassNode } from '../../lib/layer-pass'
import { OVERLAY_LAYER, SCENE_LAYER, scenePassLayers, ZONE_LAYER } from '../../lib/layers'
import { isLiveFrameHeld } from '../../lib/live-frame-hold'
import { mergedOutline } from '../../lib/merged-outline-node'
import { setOverlaySceneDepth } from '../../lib/overlay-scene-depth'
import { advanceTemporalTail } from '../../lib/perf-temporal-tail'
import { PostProcessingResources } from '../../lib/post-processing-resources'
import { renderDirect } from '../../lib/render-direct'
import { sceneLightingMask, scenePassMrt } from '../../lib/scene-pass-mrt'
import { packNormalToRGB, unpackRGBToNormal } from '../../lib/tsl-compat'
import {
  earthNow,
  UNDERGROUND_VIGNETTE,
  undergroundAmbianceNode,
  undergroundBackdrop,
  undergroundDissolve,
  undergroundDissolveGrain,
  undergroundEarthNode,
  undergroundFogAmount,
  undergroundVignette,
  worldPositionFromDepth,
} from '../../lib/underground-ambiance'
import useViewer, { lightingQuality } from '../../store/use-viewer'
import { useSceneAtmosphere } from './scene-atmosphere'
import { useViewerEngine } from './viewer-island'

/** Tighter contact GTAO over the scene pass (grounds legs, tires and wall plinths without smudging walls). */
const AO_BLEND = 0.68
const NEIGHBOURS_3X3 = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
] as const

// A mild mid-gray contrast and saturation lift separates surfaces before the
// output transform. Saved project looks can turn it off.
export const GRADE_PARAMS = {
  contrast: 1.05,
  saturation: 1.1,
}

// Settings exported for callers that build the original SSGI look.
export const SSGI_PARAMS = {
  enabled: true,
  sliceCount: 1,
  stepCount: 4,
  radius: 1,
  expFactor: 1.5,
  thickness: 0.5,
  backfaceLighting: 0.5,
  aoIntensity: 1.5,
  giIntensity: 0,
  useLinearThickness: false,
  useScreenSpaceSampling: true,
  useTemporalFiltering: false,
}

// Diagnostic toggles for thermal A/B testing. Add
// `?disable=ao,outline,postFx`
// to the URL (any subset) and reload to skip those passes. Each flag prevents
// allocation + per-frame work for that stage, so device temperature deltas
// across combos isolate which pass is the actual culprit. Picked up once at
// pipeline build; reload after changing the URL.
//   - ao:      skip ambient occlusion entirely
//   - outline: skip the merged-outline node and its 14 internal RTs
//   - postFx:  bypass the whole RenderPipeline and use renderer.render(scene, camera)
//              directly — isolates raw scene-render cost from any post-FX overhead
//   - draw:    skip the render call entirely — frames still tick (useFrame
//              systems, scene-ready) but no draw is ever submitted. For
//              consumers that only need the built scene graph, never pixels:
//              the headless bake worker renders on SwiftShader (CPU), where
//              per-frame vertex/draw cost dominates the whole capture.
function readPerfDisableFlags() {
  if (typeof window === 'undefined') {
    return {
      ao: false,
      outline: false,
      postFx: false,
    }
  }
  const raw = new URLSearchParams(window.location.search).get('disable') ?? ''
  const set = new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  return {
    ao: set.has('ao'),
    outline: set.has('outline'),
    postFx: set.has('postFx'),
  }
}

const PERF_POST_FX_DISABLED =
  typeof window !== 'undefined' &&
  new Set(
    (new URLSearchParams(window.location.search).get('disable') ?? '')
      .split(',')
      .map((s) => s.trim()),
  ).has('postFx')

const PERF_DRAW_DISABLED =
  typeof window !== 'undefined' &&
  new Set(
    (new URLSearchParams(window.location.search).get('disable') ?? '')
      .split(',')
      .map((s) => s.trim()),
  ).has('draw')

// Stand-in scene for `?disable=draw` frames — cleared, never populated.
const emptyScene = new Scene()

function noop() {}

const MAX_PIPELINE_RETRIES = 3
const RETRY_DELAY_MS = 500

export type HoverStyle = {
  visibleColor: number
  hiddenColor: number
  strength: number
  pulse: boolean
}

export type HoverStyles = {
  default: HoverStyle
} & Record<string, HoverStyle>

const DEFAULT_HOVER_STYLE: HoverStyle = {
  visibleColor: 0x00_aa_ff,
  hiddenColor: 0xf3_ff_47,
  strength: 5,
  pulse: true,
}

export const DEFAULT_HOVER_STYLES: HoverStyles = {
  default: DEFAULT_HOVER_STYLE,
}

function sanitizeOutlineObjects(objects: Object3D[]) {
  let nextIndex = 0

  for (const object of objects) {
    if (!(object && typeof object.id === 'number' && object.parent)) {
      continue
    }

    objects[nextIndex] = object
    nextIndex++
  }

  objects.length = nextIndex
}

export function hasRenderableViewportSize(size: { width: number; height: number }): boolean {
  return Math.floor(size.width) >= 1 && Math.floor(size.height) >= 1
}

export function resolveScenePassMrtPlan({
  inkEnabled,
  aoTier,
  temporalAA,
  bloomEnabled,
  diagnosticAov,
}: {
  inkEnabled: boolean
  aoTier: 'ultra' | 'high' | 'medium' | null
  temporalAA: boolean
  bloomEnabled: boolean
  diagnosticAov: string | null
}) {
  // High and Medium both compute ½-res contact GTAO directly from main scene depth
  // (reconstructing normals in-shader when ink/AOV don't need a normal MRT), avoiding
  // HalfResolutionNormalPass's extra opaque scene redraw. Ultra retains dual-scale prepass AO.
  const mediumBeauty = (aoTier === 'medium' || aoTier === 'high') && diagnosticAov === null
  const needsNormalMRT = inkEnabled || diagnosticAov !== null
  const needsAlbedoMRT = diagnosticAov === 'albedo'
  const needsLightingMRT = mediumBeauty || bloomEnabled || diagnosticAov !== null
  // When `mediumBeauty` uses `lighting` for HDR indirect diffuse, keep bloom's highlight mask
  // in an RGBA8 `bloomMask` attachment (total <= 24 bytes/px, within WebGPU's 32-byte floor).
  const needsBloomMaskMRT = mediumBeauty && bloomEnabled
  const needsVelocityMRT = temporalAA
  const needsMRT =
    needsNormalMRT || needsAlbedoMRT || needsLightingMRT || needsBloomMaskMRT || needsVelocityMRT
  return {
    mediumBeauty,
    needsNormalMRT,
    needsAlbedoMRT,
    needsLightingMRT,
    needsBloomMaskMRT,
    needsVelocityMRT,
    needsMRT,
  }
}

export function buildGuardedCompositedScene({
  contentAlpha,
  sceneRgb,
  scenePassDepth,
  camProjInv,
  camWorld,
  atmosphere,
  backdropUniforms,
  graded,
  gradeRgb,
  transparentBackground,
}: {
  contentAlpha: any
  sceneRgb: any
  scenePassDepth: any
  camProjInv: any
  camWorld: any
  atmosphere: { skyRadiance: (dir: any) => any } | null
  backdropUniforms: {
    background: any
    haze: any
    sky: any
    skyDeep: any
  }
  graded: boolean
  gradeRgb: (rgb: any) => any
  transparentBackground: boolean
}) {
  const computeWorldDir = () => {
    const ndc = vec4(
      screenUV.x.mul(2).sub(1),
      tslFloat(1).sub(screenUV.y).mul(2).sub(1),
      1,
      1,
    ) as any
    const viewRay = camProjInv.mul(ndc)
    return camWorld.mul(vec4(viewRay.xyz, 0)).xyz.normalize()
  }

  // Backdrop: world-space view ray per pixel → background / horizon haze / sky gradient
  // (shared formula in lib/backdrop.ts). Guarded behind contentAlpha < 0.999 so opaque
  // geometry pixels skip skyRadiance()'s 10-octave cloud fbm and starfield.
  const bgGradient = Fn(([alpha]: [any]) => {
    const result = vec3(0).toVar()
    If(alpha.lessThan(0.999), () => {
      const worldDir = computeWorldDir()
      let bg = atmosphere
        ? atmosphere.skyRadiance(worldDir)
        : backdropGradient({
            dirY: worldDir.y,
            background: backdropUniforms.background,
            haze: backdropUniforms.haze,
            sky: backdropUniforms.sky,
            skyDeep: backdropUniforms.skyDeep,
          })
      if (graded) {
        bg = gradeRgb(bg)
      }
      if (!transparentBackground) {
        const bgVar = bg.toVar()
        // Under the ground the backdrop follows the earth factor (guarded so above-ground
        // frames skip both undergroundBackdrop and undergroundDissolveGrain).
        If(undergroundEarthNode().greaterThan(0), () => {
          const grain = undergroundDissolveGrain()
          const earthDive = undergroundDissolve(screenUV, undergroundEarthNode(), grain)
          const dark = undergroundBackdrop(worldDir.y)
          const leaving = smoothstep(tslFloat(0), tslFloat(0.5), undergroundEarthNode())
          const day = saturation(bgVar, tslFloat(1).sub(leaving)).mul(
            tslFloat(1).sub(leaving.mul(0.35)),
          )
          bgVar.assign(mix(day, dark, earthDive))
        })
        bg = bgVar
      }
      result.assign(bg)
    })
    return result
  })(contentAlpha)

  let sceneComposite = sceneRgb
  if (!transparentBackground) {
    sceneComposite = Fn(([baseRgb]: [any]) => {
      const out = baseRgb.toVar()
      // Uniform-guarded: above ground (factor == 0) skips depth reconstruction, fog distance,
      // and underground dissolve grain completely.
      If(undergroundAmbianceNode().greaterThan(0), () => {
        const worldDir = computeWorldDir()
        const dark = undergroundBackdrop(worldDir.y)
        const grain = undergroundDissolveGrain()
        const dive = undergroundDissolve(screenUV, undergroundAmbianceNode(), grain)
        const worldPosition = worldPositionFromDepth(
          scenePassDepth.sample(screenUV).r,
          camProjInv,
          camWorld,
        )
        out.assign(mix(out, dark, undergroundFogAmount(worldPosition).mul(dive)))
      })
      return out
    })(sceneRgb)
  }

  const composited = mix(bgGradient, sceneComposite, contentAlpha)
  return { composited, sceneComposite }
}

const PostProcessingPasses = ({
  hoverStyles = DEFAULT_HOVER_STYLES,
  disablePostFx = false,
}: {
  hoverStyles?: HoverStyles
  /** Host-controlled equivalent of `?disable=postFx` — see the Viewer prop. */
  disablePostFx?: boolean
}) => {
  const { gl: renderer, invalidate, scene, camera, size } = useThree()
  const sizeRef = useRef(size)
  sizeRef.current = size
  const hasViewportSize = hasRenderableViewportSize(size)
  const engine = useViewerEngine()
  const resourcesRef = useRef<PostProcessingResources | null>(null)
  const frameRef = useRef<{
    drawing: boolean
    direct: boolean
    previousBackgroundNode: Scene['backgroundNode']
    restoreAtmosphere: () => void
  }>({ drawing: false, direct: false, previousBackgroundNode: null, restoreAtmosphere: noop })
  const atmosphere = useSceneAtmosphere()
  // Under the ground the sky is the dark mode's: the same mix the pipeline's backdrop makes.
  const directSkyNode = useMemo(
    () =>
      atmosphere
        ? mix(
            atmosphere.skyRadiance(normalWorldGeometry),
            undergroundBackdrop(normalWorldGeometry.y),
            undergroundEarthNode(),
          )
        : null,
    [atmosphere],
  )
  const hasPipelineErrorRef = useRef(false)
  const retryCountRef = useRef(0)
  const rebuildTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const skippedZeroSizeRef = useRef(false)

  // Background color uniform — updated every frame via lerp, read by the TSL pipeline.
  // Initialised from the current scene theme so there's no flash on first render.
  const initTheme = useViewer.getState().sceneAppearance
  const initBackdrop = backdropColors(initTheme)
  const initBg = initTheme.background
  const bgUniform = useRef(uniform(new Color(initBg)))
  const bgCurrent = useRef(new Color(initBg))
  const bgTarget = useRef(new Color())
  // Zenith colour of the backdrop gradient (falls back to the flat background).
  const initSky = initBackdrop.sky
  const bgSkyUniform = useRef(uniform(new Color(initSky)))
  const bgSkyCurrent = useRef(new Color(initSky))
  const bgSkyTarget = useRef(new Color())
  // Horizon haze band + deep zenith (derived — see lib/backdrop.ts).
  const initHaze = initBackdrop.haze
  const bgHazeUniform = useRef(uniform(new Color(initHaze)))
  const bgHazeCurrent = useRef(new Color(initHaze))
  const bgHazeTarget = useRef(new Color())
  const initSkyDeep = initBackdrop.skyDeep
  const bgSkyDeepUniform = useRef(uniform(new Color(initSkyDeep)))
  const bgSkyDeepCurrent = useRef(new Color(initSkyDeep))
  const bgSkyDeepTarget = useRef(new Color())
  // Scene-camera matrices for the backdrop: the pipeline's fullscreen quad has
  // its own camera, so the sky gradient reconstructs each pixel's world-space
  // view ray from these to find the true horizon (dir.y = 0).
  const camProjInvUniform = useRef(uniform(new Matrix4()))
  const camWorldUniform = useRef(uniform(new Matrix4()))
  // The clear colour of the no-pipeline fallback under the ground (scratch, and the dark mode's tone).
  const fallbackClear = useRef(new Color())
  const fallbackEarth = useRef(new Color(UNDERGROUND_VIGNETTE))

  // Ink-line colour follows the scene-theme background luminance (dark lines on
  // light scenes, light on dark), refreshed each frame like the background.
  // Dark scenes also scale the ink opacity down (see edge-style.ts).
  const inkColorUniform = useRef(uniform(new Color(edgeColorFor(initBg))))
  const inkOpacityScaleUniform = useRef(uniform(edgeOpacityScaleFor(initBg)))

  const zoneLayers = useMemo(() => {
    const l = new Layers()
    l.enable(ZONE_LAYER)
    l.disable(SCENE_LAYER)
    return l
  }, [])
  // Scene pass renders the main geometry layer plus the grid. The default camera
  // mask also has the overlay layer enabled (custom controls enable it for
  // picking), so without this the gizmos/handles/tool previews land in the
  // depth+normal MRT and get inked / AO'd as if they were geometry. The grid is
  // kept in here (not the overlay pass) so scene geometry depth-occludes it; it's
  // a flat, depth-non-writing plane. The dust shares the layer and writes alpha 0 to
  // the normal and diffuse attachments, which `scenePassMrt` blends, so the ink
  // never sees its quads.
  const sceneOnlyLayers = useMemo(scenePassLayers, [])
  // Editor overlays render in their own pass, composited on top after the ink
  // and outlines so they read as crisp UI rather than scene geometry.
  const overlayLayers = useMemo(() => {
    const l = new Layers()
    l.set(OVERLAY_LAYER)
    return l
  }, [])
  const hoverMode = useViewer((s) => s.hoverHighlightMode)
  // Elements a chat chip points at draw in the `point` style whatever the editor's hover mode is.
  const hasPointedIds = useViewer((s) => s.pointedIds.length > 0)
  const hoverHighlightMode = hasPointedIds ? 'point' : hoverMode
  const hoverVisibleColor = useMemo(() => uniform(new Color(DEFAULT_HOVER_STYLE.visibleColor)), [])
  const hoverHiddenColor = useMemo(() => uniform(new Color(DEFAULT_HOVER_STYLE.hiddenColor)), [])
  const hoverStrength = useMemo(() => uniform(DEFAULT_HOVER_STYLE.strength), [])
  const hoverPulseMix = useMemo(() => uniform(DEFAULT_HOVER_STYLE.pulse ? 0 : 1), [])

  // Subscribe to projectId so the pipeline rebuilds on project switch
  const projectId = useViewer((s) => s.projectId)
  const ambientOcclusion = useViewer(
    (s) => s.sceneAppearance.postprocessing?.ambientOcclusion !== false,
  )
  const colorGrading = useViewer((s) => s.sceneAppearance.postprocessing?.colorGrading !== false)
  const flatBackground = useViewer((s) => s.sceneAppearance.backgroundSky === null)
  const edges = useViewer((s) => s.edges)
  const inkOpacityOverride = useViewer((s) => s.inkOpacity)
  const transparentBackground = useViewer((s) => s.transparentBackground)
  const rawRenderQuality = useViewer((s) => s.renderQuality)
  const renderQuality = lightingQuality(rawRenderQuality)
  const debugAov = useViewer((s) => s.debugAov)
  // Daylight look uniforms, refreshed every frame from the atmosphere/exposure.
  const shadowGain = useMemo(() => uniform(0), [])
  const whiteBalance = useMemo(() => uniform(new Vector3(1, 1, 1)), [])
  // 1 / exposure: the bloom threshold (only display-white blooms) and the daylight look's
  // compensation of unlit overlays (zones, editor overlays), which keep their designed brightness.
  const exposureInverse = useMemo(() => uniform(1), [])
  const lastProjectIdRef = useRef(projectId)
  const prevCameraWorldRef = useRef(new Matrix4())
  const hasPrevCameraRef = useRef(false)

  // Bump this to force a pipeline rebuild (used by retry logic)
  const [pipelineVersion, setPipelineVersion] = useState(0)

  const requestPipelineRebuild = useCallback(() => {
    if (rebuildTimeoutRef.current !== null) {
      clearTimeout(rebuildTimeoutRef.current)
      rebuildTimeoutRef.current = null
    }

    setPipelineVersion((v) => v + 1)
  }, [])

  const disposePipeline = useCallback(() => {
    setOverlaySceneDepth(null)
    resourcesRef.current?.dispose()
    resourcesRef.current = null
  }, [])

  // Reset retry state when project changes
  useEffect(() => {
    if (lastProjectIdRef.current === projectId) return
    lastProjectIdRef.current = projectId
    hasPrevCameraRef.current = false
    retryCountRef.current = 0
    if (rebuildTimeoutRef.current !== null) {
      clearTimeout(rebuildTimeoutRef.current)
      rebuildTimeoutRef.current = null
    }
  }, [projectId])

  useEffect(() => {
    return () => {
      hasPrevCameraRef.current = false
      setShadowMotionFactor(0)
      if (rebuildTimeoutRef.current !== null) {
        clearTimeout(rebuildTimeoutRef.current)
        rebuildTimeoutRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const style = hoverStyles[hoverHighlightMode] ?? hoverStyles.default
    hoverVisibleColor.value.setHex(style.visibleColor)
    hoverHiddenColor.value.setHex(style.hiddenColor)
    hoverStrength.value = style.strength
    hoverPulseMix.value = style.pulse ? 0 : 1
    invalidate()
  }, [
    hoverHiddenColor,
    hoverHighlightMode,
    hoverPulseMix,
    hoverStrength,
    hoverStyles,
    hoverVisibleColor,
    invalidate,
  ])

  // The pipeline is built for a canvas with area, not for its size: every pass
  // resizes its own targets to the drawing buffer each frame, so a resize keeps
  // the pipeline (compiled shaders, temporal history) instead of rebuilding it
  // for every step of a window or pane drag.
  const hasArea = Math.floor(size.width) >= 1 && Math.floor(size.height) >= 1

  // Build / rebuild the post-processing pipeline
  useEffect(() => {
    const width = Math.floor(sizeRef.current.width)
    const height = Math.floor(sizeRef.current.height)

    if (!(renderer && scene && camera)) {
      console.warn('[viewer/post-processing] Skipping pipeline build — missing dependency.', {
        hasRenderer: !!renderer,
        hasScene: !!scene,
        hasCamera: !!camera,
      })
      return
    }

    if (!hasViewportSize) {
      skippedZeroSizeRef.current = true
      hasPipelineErrorRef.current = false
      disposePipeline()
      return
    }

    if (skippedZeroSizeRef.current) {
      skippedZeroSizeRef.current = false
    }

    const perfDisable = readPerfDisableFlags()

    // postFx off (host prop or ?disable=postFx): never allocate the pipeline —
    // the frame's null-pipeline branch direct-renders. Before this check the
    // URL flag only skipped the pipeline at render time; the build still
    // allocated every pass.
    if (disablePostFx || perfDisable.postFx) {
      hasPipelineErrorRef.current = false
      disposePipeline()
      return
    }
    // Quality tiers (both appearances; the enhanced-viewer reference):
    //  ultra  — half-resolution opaque prepass, dual-scale GTAO in forward lighting, TRAA, bloom
    //  high   — single half-resolution contact GTAO from beauty depth, TRAA, bloom + planar reflections
    //  medium — single half-resolution contact GTAO from beauty depth, TRAA
    //  low    — no AO, FXAA
    // The colored appearance adds the daylight look: Neutral tone mapping, white balance, grade
    // and a display-space vignette. Ink edges belong to the monochrome appearance only.
    const daylight = isDaylight(atmosphere)
    renderer.toneMapping = daylight ? NeutralToneMapping : ACESFilmicToneMapping
    const diagnosticAov = debugAov !== 'beauty' ? debugAov : null
    const aoTier =
      ambientOcclusion && !perfDisable.ao && rawRenderQuality !== 'low' ? rawRenderQuality : null
    const temporalAA = !transparentBackground && renderQuality !== 'low' && diagnosticAov === null
    const fxaaEnabled = !transparentBackground && renderQuality === 'low'
    const bloomEnabled = daylight && !transparentBackground && renderQuality === 'high'
    const outlineEnabled = !perfDisable.outline
    const inkEnabled = !daylight && edges !== 'off'
    const {
      mediumBeauty,
      needsNormalMRT,
      needsAlbedoMRT,
      needsLightingMRT,
      needsBloomMaskMRT,
      needsVelocityMRT,
      needsMRT,
    } = resolveScenePassMrtPlan({
      inkEnabled,
      aoTier,
      temporalAA,
      bloomEnabled,
      diagnosticAov,
    })
    // Ink: thin (1px sample radius) and faint (50% opacity).
    const inkRadius = 1
    const inkOpacity = inkOpacityOverride ?? 0.5

    console.log('[viewer/post-processing] Building pipeline', {
      version: pipelineVersion,
      quality: rawRenderQuality,
      aoTier,
      outline: outlineEnabled,
      perfDisable,
      projectId,
      ambientOcclusion,
      colorGrading,
      transparentBackground,
      rendererCtor: (renderer as any).constructor?.name,
    })

    hasPipelineErrorRef.current = false

    // WebGPU availability check: GTAO, TRAA, and RenderPipeline are all
    // WebGPU-only APIs. When the browser falls back to WebGL2 (no
    // `navigator.gpu`, or the device couldn't be created), building the
    // pipeline either throws silently or produces a broken output where
    // the scene renders for a few frames and then goes black as the retry
    // loop fights the direct-render fallback path. Short-circuit here so
    // the frame uses the direct `renderer.render(scene, camera)` path
    // exclusively and never attempts the TSL pipeline.
    const hasWebGPU = typeof navigator !== 'undefined' && 'gpu' in navigator
    if (!hasWebGPU) {
      hasPipelineErrorRef.current = true
      resourcesRef.current = null
      return
    }

    // Clear outliner arrays synchronously to prevent stale Object3D refs
    // from the previous project leaking into the new pipeline's outline passes.
    const outliner = useViewer.getState().outliner
    sanitizeOutlineObjects(outliner.selectedObjects)
    sanitizeOutlineObjects(outliner.hoveredObjects)
    outliner.selectedObjects.length = 0
    outliner.hoveredObjects.length = 0

    const resources = new PostProcessingResources()
    resourcesRef.current = resources
    try {
      const layerIndex = new LayerPassIndex(scene, [ZONE_LAYER, OVERLAY_LAYER])
      resources.layerIndex = layerIndex
      // Temporal AA / FXAA replace MSAA, and the ½-res GTAO gathers from this depth (no multisampled
      // `textureGather`): both want a single-sampled scene pass.
      const singleSampled = temporalAA || fxaaEnabled || aoTier !== null || diagnosticAov !== null
      const scenePass = new IndirectAOScenePass(
        'color',
        scene,
        camera,
        singleSampled ? { samples: 0 } : undefined,
      )
      resources.passes.push(scenePass)
      scenePass.setLayers(sceneOnlyLayers)
      const zonePass = new LayerPassNode(layerIndex, camera, ZONE_LAYER, scenePass)
      resources.passes.push(zonePass)
      zonePass.setLayers(zoneLayers)
      // Editor overlays (gizmos, move handles, tool previews, grid) on their own
      // layer, kept out of the depth/normal MRT above so the ink + AO ignore
      // them, then composited on top of the final image below.
      const overlayPass = new LayerPassNode(layerIndex, camera, OVERLAY_LAYER, scenePass)
      resources.passes.push(overlayPass)
      overlayPass.setLayers(overlayLayers)
      const overlayColor = overlayPass.getTextureNode('output')

      const scenePassColor = scenePass.getTextureNode('output')

      // Background detection via alpha: renderer clears with alpha=0 (setClearAlpha(0) in drawFrame),
      // so background pixels have scenePassColor.a=0 while geometry pixels have output.a=1.
      // WebGPU only applies clearColorValue to MRT attachment 0 (output), so scenePassColor.a
      // is the reliable geometry mask — no normals, no flicker.
      const hasGeometry = scenePassColor.a
      const contentAlpha = hasGeometry.max(zonePass.a)

      // Zone tint bypasses scene lighting and contact shadows.
      const zoneRgb = daylight ? zonePass.rgb.mul(exposureInverse) : zonePass.rgb
      let sceneColor = vec4(
        add(scenePassColor.rgb, zoneRgb),
        contentAlpha,
      ) as unknown as ReturnType<typeof vec4>

      // Scene depth is shared by AO, ink, and outlines.
      // The normal MRT is only built when the medium AO, TRAA or ink needs it.
      const scenePassDepth = scenePass.getTextureNode('depth')
      // Overlay materials that hide or dim behind the scene read its depth (`overlay-scene-depth.ts`).
      // Only expose a single-sampled depth texture so WGSL `textureSample` stays valid when MSAA is on.
      const overlayDepth =
        singleSampled || ((renderer as { samples?: number }).samples ?? 0) <= 1
          ? scenePass.getTexture('depth')
          : null
      setOverlaySceneDepth(overlayDepth)
      const sampleEdgeDepth = createEdgeDepthSampler(scenePassDepth, camera)
      let scenePassNormal: any = null
      let scenePassLighting: any = null
      let scenePassBloomMask: any = null
      if (needsMRT) {
        scenePass.setMRT(
          scenePassMrt({
            output,
            ...(needsAlbedoMRT ? { diffuseColor } : {}),
            ...(needsNormalMRT ? { normal: packNormalToRGB(normalView) } : {}),
            ...(needsLightingMRT
              ? {
                  lighting: mediumBeauty
                    ? indirectDiffuseAttachment(scenePass)
                    : sceneLightingMask(),
                }
              : {}),
            ...(needsBloomMaskMRT ? { bloomMask: sceneLightingMask() } : {}),
            ...(needsVelocityMRT ? { velocity } : {}),
          }),
        )
        if (needsAlbedoMRT) {
          scenePass.getTexture('diffuseColor').type = UnsignedByteType
        }
        if (needsNormalMRT) {
          scenePassNormal = scenePass.getTextureNode('normal')
          scenePass.getTexture('normal').type = UnsignedByteType
        }
        if (needsLightingMRT) {
          scenePassLighting = scenePass.getTextureNode('lighting')
          // Single-pass contact AO uses this slot for HDR indirect diffuse; Ultra/AOV use the mask.
          scenePass.getTexture('lighting').type = mediumBeauty ? HalfFloatType : UnsignedByteType
        }
        if (needsBloomMaskMRT) {
          scenePassBloomMask = scenePass.getTextureNode('bloomMask')
          scenePass.getTexture('bloomMask').type = UnsignedByteType
        }
        if (needsVelocityMRT) {
          // Motion vectors only carry XY NDC deltas: RG16F halves velocity RT bandwidth vs RGBA16F.
          const velocityTexture = scenePass.getTexture('velocity')
          velocityTexture.format = RGFormat
          velocityTexture.type = HalfFloatType
        }
      }
      // Extract normal from color-encoded texture (GTAO consumes the node form).
      const normalNode = scenePassNormal
      const sceneNormal = normalNode
        ? sample((uv) => unpackRGBToNormal(normalNode.sample(uv)))
        : null

      if (daylight) {
        const probesEnabled = renderQuality === 'high' && supportsRoomProbes(renderer)
        scenePass.contextNode = daylightRoomContext(probesEnabled)
        if (probesEnabled) scenePass.enableRetainedRoomLighting()
      }
      if (
        !PERF_DRAW_DISABLED &&
        typeof (renderer as unknown as { compileAsync?: unknown }).compileAsync === 'function'
      ) {
        const prewarmer = createBeautyLightingPrewarmer({
          renderer: renderer as unknown as WebGPURenderer,
          scene,
          camera,
          scenePass,
          layers: sceneOnlyLayers,
          invalidate,
        })
        const stopRoomMaterials = subscribeRoomMaterials(() => prewarmer.schedule(350))
        const stopSpotSubscription = subscribeRoomShadowSpots(scene, () => prewarmer.schedule(250))
        const stopViewerSubscription = useViewer.subscribe((next, previous) => {
          if (
            next.geometryRevision !== previous.geometryRevision ||
            next.selection.levelId !== previous.selection.levelId ||
            next.levelMode !== previous.levelMode ||
            next.hideLevelsAboveSelection !== previous.hideLevelsAboveSelection ||
            next.wallMode !== previous.wallMode ||
            next.shadows !== previous.shadows
          ) {
            prewarmer.schedule(350)
          }
        })
        resources.prewarmer = {
          dispose() {
            stopRoomMaterials()
            stopSpotSubscription()
            stopViewerSubscription()
            return prewarmer.dispose()
          },
        }
        scenePass.setOnFirstLiveFrame(() => prewarmer.schedule(250))
      }
      let temporalDepth: any = null
      let temporalVelocity: any = null
      let aoSample: any = null
      if (aoTier === 'ultra') {
        aoSample = scenePass.enableIndirectAO()
      } else if (aoTier === 'high' || aoTier === 'medium') {
        // When `sceneNormal` is null (daylight High/Medium), GTAONode reconstructs view-space
        // normals directly from `scenePassDepth`, avoiding both a prepass and a normal MRT.
        const contact = gtao(scenePassDepth, sceneNormal as never, camera)
        contact.radius.value = 0.35
        contact.thickness.value = 0.85
        contact.samples.value = 16
        contact.resolutionScale = 0.5
        resources.effects.push(contact)
        // Fade contact AO to 1 at far depth (matching Ultra's calibrated 0.9994–0.9998 domain)
        // so quantized far depth never produces horizon-grazing barcode stripes.
        const farFade = smoothstep(tslFloat(0.9994), tslFloat(0.9998), sampleEdgeDepth(screenUV))
        aoSample = mix(contact.getTextureNode().sample(screenUV).r, tslFloat(1), farFade)
        if (mediumBeauty && scenePassLighting) {
          const occluded = scenePassLighting.rgb.mul(aoSample.oneMinus().mul(AO_BLEND))
          sceneColor = vec4(scenePassColor.rgb.sub(occluded).max(0).add(zoneRgb), contentAlpha)
        }
      } else if (diagnosticAov === 'ao' && sceneNormal && scenePassDepth) {
        const aoDiag = gtao(scenePassDepth, sceneNormal, camera) as any
        aoDiag.radius.value = 0.35
        aoDiag.thickness.value = 0.85
        aoDiag.distanceExponent.value = 1.6
        aoDiag.samples.value = 12
        aoDiag.resolutionScale = 1
        resources.effects.push(aoDiag)
        aoSample = aoDiag.getTextureNode().sample(screenUV).r
      }
      if (needsVelocityMRT && !temporalVelocity) {
        temporalDepth = scenePassDepth
        temporalVelocity = scenePass.getTextureNode('velocity')
      }

      // Screen-space ink outline (SketchUp look) — depth/normal edge detection
      // over the composited scene. Topology-agnostic, so it handles CSG-cut
      // walls cleanly. Applied before the selection outline + background mix.
      if (inkEnabled && scenePassDepth && scenePassNormal) {
        sceneColor = vec4(
          inkedEdges({
            sceneRgb: sceneColor.rgb,
            sampleDepth: sampleEdgeDepth,
            normalTex: scenePassNormal,
            inkColor: inkColorUniform.current,
            radius: inkRadius,
            opacity: tslFloat(inkOpacity).mul(inkOpacityScaleUniform.current),
          }),
          sceneColor.a,
        )
      }

      // Bloom on the HDR image; the threshold follows exposure so only display-white blooms.
      if (bloomEnabled) {
        // Editor highlights stay out of it (`markHighlight`): they must not haze over the object.
        const bloomWeight = scenePassBloomMask
          ? scenePassBloomMask.g
          : scenePassLighting
            ? scenePassLighting.g
            : tslFloat(1)
        const glow = bloom(
          vec4(sceneColor.rgb.mul(bloomWeight), sceneColor.a),
          DAYLIGHT_BLOOM.strength,
          DAYLIGHT_BLOOM.radius,
          exposureInverse,
        ) as any
        glow.smoothWidth.value = DAYLIGHT_BLOOM.softKnee
        resources.effects.push(glow)
        sceneColor = vec4(sceneColor.rgb.add(glow.rgb), sceneColor.a)
      }

      // Scene-referred grade (contrast around mid-gray + saturation) before the
      // pipeline's output tone mapping. The same transform is applied to the
      // backdrop below so geometry that fades to the background colour (the
      // horizon disc) matches it exactly. The daylight look adds eye-like white
      // balance (sky and scene alike).
      const gradeRgb = (rgb: any) =>
        daylight
          ? daylightGradeRgb(rgb, whiteBalance)
          : saturation(
              rgb.div(0.18).pow(vec3(GRADE_PARAMS.contrast)).mul(0.18),
              GRADE_PARAMS.saturation,
            )
      const graded = colorGrading
      if (graded) {
        sceneColor = vec4(gradeRgb(sceneColor.rgb), sceneColor.a)
      }

      // Reused scene depth lets outlined groups occlude each other; materials
      // with depthWrite=false (including glazing) no longer occlude outlines.
      const outliner = useViewer.getState().outliner
      let compositeWithOutlines = sceneColor
      let visualAlpha = contentAlpha
      if (outlineEnabled) {
        const outlineNode = mergedOutline(scene, camera, {
          sceneDepthNode: scenePassDepth,
          primaryObjects: outliner.selectedObjects,
          secondaryObjects: outliner.hoveredObjects,
          primaryEdgeThickness: uniform(1),
          secondaryEdgeThickness: uniform(1.5),
        })

        resources.outline = outlineNode

        // Selected: white visible, yellow hidden
        const selectedVisibleColor = uniform(new Color(0xff_ff_ff))
        const selectedHiddenColor = uniform(new Color(0xf3_ff_47))
        const selectedStrength = uniform(3)
        const selectedOutline = outlineNode.primaryVisibleEdge
          .mul(selectedVisibleColor)
          .add(outlineNode.primaryHiddenEdge.mul(selectedHiddenColor))
          .mul(selectedStrength)

        // Hovered: blue visible, yellow hidden, pulsing
        const pulsePeriod = uniform(3)
        const oscillating = oscSine(time.div(pulsePeriod).mul(2)).mul(0.5).add(0.5)
        const osc = mix(oscillating, tslFloat(1), hoverPulseMix)
        const hoverOutline = outlineNode.secondaryVisibleEdge
          .mul(hoverVisibleColor)
          .add(outlineNode.secondaryHiddenEdge.mul(hoverHiddenColor))
          .mul(hoverStrength)
          .mul(osc)

        const outlineAlpha = outlineNode.primaryVisibleEdge
          .max(outlineNode.primaryHiddenEdge)
          .max(outlineNode.secondaryVisibleEdge)
          .max(outlineNode.secondaryHiddenEdge)
        visualAlpha = visualAlpha.max(outlineAlpha)
        compositeWithOutlines = vec4(
          add(
            sceneColor.rgb,
            daylight
              ? selectedOutline.add(hoverOutline).mul(exposureInverse)
              : selectedOutline.add(hoverOutline),
          ),
          sceneColor.a,
        )
      }

      let { composited, sceneComposite } = buildGuardedCompositedScene({
        contentAlpha,
        sceneRgb: compositeWithOutlines.rgb,
        scenePassDepth,
        camProjInv: camProjInvUniform.current,
        camWorld: camWorldUniform.current,
        atmosphere,
        backdropUniforms: {
          background: bgUniform.current,
          haze: bgHazeUniform.current,
          sky: bgSkyUniform.current,
          skyDeep: bgSkyDeepUniform.current,
        },
        graded,
        gradeRgb,
        transparentBackground,
      })
      // Temporal AA resolves the whole picture, so silhouettes against the sky are smoothed too.
      // Materialize `composited` into one RTT shared by TRAA and the sky-passthrough mix so
      // skyRadiance, bloom, grade, and outlines never evaluate twice per frame.
      // Its history is only valid where the 3×3 neighbourhood holds geometry (open sky, at the far
      // plane, resolves to black), so the sky away from geometry keeps the direct backdrop.
      if (temporalAA && temporalVelocity && temporalDepth) {
        const preTraa = convertToTexture(vec4(composited, 1))
        resources.effects.push(preTraa)
        const temporal = traa(preTraa, temporalDepth, temporalVelocity, camera) as any
        resources.effects.push(temporal)
        let nearGeometry: any = contentAlpha
        for (const [x, y] of NEIGHBOURS_3X3) {
          nearGeometry = nearGeometry.max(scenePassColor.offset(ivec2(x, y)).a)
        }
        composited = mix(preTraa.rgb, temporal.rgb, nearGeometry.greaterThan(0).select(1, 0))
      }
      // The screen's edges close in with it.
      if (!transparentBackground) {
        composited = Fn(([baseRgb]: [any]) => {
          const out = baseRgb.toVar()
          If(undergroundAmbianceNode().greaterThan(0), () => {
            const vignetteDive = undergroundDissolve(
              screenUV,
              undergroundAmbianceNode(),
              undergroundDissolveGrain(),
            )
            out.assign(
              mix(out, tslColor(UNDERGROUND_VIGNETTE), undergroundVignette().mul(vignetteDive)),
            )
          })
          return out
        })(composited)
      }
      // Display-space picture: tone mapping + colour space, then the daylight vignette (after the
      // tone mapping, as in the reference). Editor overlays are painted on top by their own alpha —
      // they never get inked, AO'd, outlined or vignetted, and always read crisp.
      const toDisplay = (rgb: any) =>
        renderOutput(vec4(rgb, 1), renderer.toneMapping, renderer.outputColorSpace)
      let displayScene: any = toDisplay(composited)
      if (daylight) {
        const vignette = tslLength(screenUV.sub(0.5))
          .mul(1.35)
          .pow(2.5)
          .mul(DAYLIGHT_GRADE.vignette)
        displayScene = vec4(
          warmDisplayShadows(displayScene.rgb, shadowGain).mul(tslFloat(1).sub(vignette)),
          1,
        )
      }
      let finalOutput: RenderPipeline['outputNode'] = vec4(
        mix(
          displayScene.rgb,
          toDisplay(daylight ? overlayColor.rgb.mul(exposureInverse) : overlayColor.rgb).rgb,
          overlayColor.a,
        ),
        tslFloat(1),
      )
      if (transparentBackground) {
        const overlayAlpha = overlayColor.a
        const alpha = overlayAlpha.add(visualAlpha.mul(overlayAlpha.oneMinus()))
        const straightRgb = overlayColor.rgb
          .mul(overlayAlpha)
          .add(sceneComposite.mul(visualAlpha).mul(overlayAlpha.oneMinus()))
          .div(alpha.max(tslFloat(0.00001)))
        const display = renderOutput(vec4(straightRgb, alpha))
        finalOutput = premultiplyAlpha(
          daylight
            ? vec4(warmDisplayShadows(display.rgb, shadowGain.mul(overlayAlpha.oneMinus())), alpha)
            : display,
        )
      } else if (flatBackground && !atmosphere) {
        const backdrop = flatBackdropOutput({
          background: bgUniform.current,
          foreground: sceneComposite,
          alpha: contentAlpha,
          toneMapping: renderer.toneMapping,
          outputColorSpace: renderer.outputColorSpace,
        })
        const overlay = renderOutput(
          vec4(overlayColor.rgb, 1),
          renderer.toneMapping,
          renderer.outputColorSpace,
        )
        finalOutput = vec4(mix(backdrop.rgb, overlay.rgb, overlayColor.a), 1)
      }

      // Low tier: FXAA on the display image (no temporal AA, no MSAA).
      if (fxaaEnabled && diagnosticAov === null) {
        const antialias = fxaa(finalOutput)
        // FXAANode does not dispose the RTTNode it creates for its input.
        resources.effects.push(antialias.textureNode, antialias)
        finalOutput = antialias
      }

      if (diagnosticAov !== null && scenePassNormal && scenePassLighting) {
        finalOutput = vec4(
          buildDebugAovDisplayRgb(diagnosticAov, {
            albedoRgb: needsAlbedoMRT ? scenePass.getTextureNode('diffuseColor').rgb : vec3(0),
            normalPackedRgb: scenePassNormal.rgb,
            aoScalar: aoSample ?? tslFloat(1),
            rawDepth: sampleEdgeDepth(screenUV),
            hdrRgb: scenePassColor.rgb,
            lightingMaskRgb: scenePassLighting.rgb,
            hasGeometry,
            outputColorSpace: renderer.outputColorSpace,
          }),
          tslFloat(1),
        )
      }

      const renderPipeline = new RenderPipeline(renderer as unknown as WebGPURenderer)
      resources.pipeline = renderPipeline
      // Every branch above ends in display space.
      renderPipeline.outputColorTransform = false
      renderPipeline.outputNode = finalOutput
    } catch (error) {
      hasPipelineErrorRef.current = true
      console.error(
        '[viewer/post-processing] Failed to set up post-processing pipeline. Rendering without post FX.',
        {
          version: pipelineVersion,
          rendererCtor: (renderer as any).constructor?.name,
        },
        error,
      )
      disposePipeline()
    }

    return disposePipeline
  }, [
    // NOTE: hoverHighlightMode intentionally excluded — the hover style is
    // pushed to uniforms in a separate effect, so a hover must NOT rebuild the
    // whole pipeline. The uniform refs below are stable (useMemo), so they
    // never trigger a rebuild either.
    atmosphere,
    camera,
    disablePostFx,
    disposePipeline,
    hoverHiddenColor,
    hoverPulseMix,
    hoverStrength,
    hoverVisibleColor,
    edges,
    inkOpacityOverride,
    pipelineVersion,
    projectId,
    renderer,
    scene,
    ambientOcclusion,
    colorGrading,
    flatBackground,
    transparentBackground,
    rawRenderQuality,
    renderQuality,
    debugAov,
    whiteBalance,
    shadowGain,
    exposureInverse,
    // Rebuild only on zero↔non-zero viewport transitions; live resizes are handled in-place by
    // PassNode, RTTNode, TRAANode, GTAONode, BloomNode, and MergedOutlineNode updateBefore().
    hasViewportSize,
    zoneLayers,
    sceneOnlyLayers,
    overlayLayers,
    invalidate,
  ])

  // One frame in three steps around the engine's single draw: the render phase eases the
  // backdrop, pushes uniforms and applies isolation; the render pass draws (the engine wraps it
  // in `renderWithSceneMatrices` and times it); the post phase puts the scene back.
  const prepareFrame = (delta: number) => {
    const frame = frameRef.current
    if (frame.drawing) finishFrame()
    if (size.width < 1 || size.height < 1) return

    // A capture is working on the shared scene: keep settled shadow quality and hold last frame.
    if (isLiveFrameHeld()) {
      hasPrevCameraRef.current = false
      setShadowMotionFactor(0)
      return
    }

    camera.updateMatrixWorld()
    const ae = camera.matrixWorld.elements
    const be = prevCameraWorldRef.current.elements
    let cameraMoved = false
    if (hasPrevCameraRef.current) {
      for (let i = 0; i < 16; i++) {
        if (Math.abs(ae[i]! - be[i]!) > 1e-5) {
          cameraMoved = true
          break
        }
      }
    }
    prevCameraWorldRef.current.copy(camera.matrixWorld)
    hasPrevCameraRef.current = true

    const viewerState = useViewer.getState()
    setShadowMotionFactor(viewerState.cameraDragging || cameraMoved ? 1 : 0)

    // `?disable=draw`: nothing downstream wants pixels, and the engine draws nothing. Clear an
    // EMPTY scene instead, as the viewer always has: per-frame vertex/draw cost drops to a
    // single 64x64 clear, which is what makes headless bakes viable on SwiftShader (CPU).
    if (PERF_DRAW_DISABLED) {
      try {
        ;(renderer as any).render(emptyScene, camera)
      } catch {
        // A failed empty draw changes nothing — systems keep ticking.
      }
      return
    }

    // Animate background colour toward the current scene theme target (same lerp as AnimatedBackground)
    const bgTheme = useViewer.getState().sceneAppearance
    const backdrop = backdropColors(bgTheme)
    bgTarget.current.set(bgTheme.background)
    bgCurrent.current.lerp(bgTarget.current, Math.min(delta, 0.1) * 4)
    bgUniform.current.value.copy(bgCurrent.current)
    bgSkyTarget.current.set(backdrop.sky)
    bgSkyCurrent.current.lerp(bgSkyTarget.current, Math.min(delta, 0.1) * 4)
    bgSkyUniform.current.value.copy(bgSkyCurrent.current)
    bgHazeTarget.current.set(backdrop.haze)
    bgHazeCurrent.current.lerp(bgHazeTarget.current, Math.min(delta, 0.1) * 4)
    bgHazeUniform.current.value.copy(bgHazeCurrent.current)
    bgSkyDeepTarget.current.set(backdrop.skyDeep)
    bgSkyDeepCurrent.current.lerp(bgSkyDeepTarget.current, Math.min(delta, 0.1) * 4)
    bgSkyDeepUniform.current.value.copy(bgSkyDeepCurrent.current)
    if (isDaylight(atmosphere)) {
      whiteBalance.value.copy(atmosphere.whiteBalance)
      shadowGain.value = blueHourGain(atmosphere.elevation)
    }
    if (
      colorsApart(bgCurrent.current, bgTarget.current) ||
      colorsApart(bgSkyCurrent.current, bgSkyTarget.current) ||
      colorsApart(bgHazeCurrent.current, bgHazeTarget.current) ||
      colorsApart(bgSkyDeepCurrent.current, bgSkyDeepTarget.current)
    ) {
      invalidate()
    }
    exposureInverse.value = 1 / Math.max(renderer.toneMappingExposure, 1e-3)
    camProjInvUniform.current.value.copy(camera.projectionMatrixInverse)
    camWorldUniform.current.value.copy(camera.matrixWorld)
    // Ink colour follows the (lerping) background luminance — snaps dark/light. The daylight
    // look ignores the scene theme: its edges are always the light-backdrop ink.
    const bgHex = isDaylight(atmosphere)
      ? DAYLIGHT_INK_BACKDROP
      : `#${bgCurrent.current.getHexString()}`
    inkColorUniform.current.value.set(edgeColorFor(bgHex))
    inkOpacityScaleUniform.current.value = edgeOpacityScaleFor(bgHex)

    const outliner = useViewer.getState().outliner
    frame.restoreAtmosphere = refreshIsolation(scene)
    sanitizeOutlineObjects(outliner.selectedObjects)
    sanitizeOutlineObjects(outliner.hoveredObjects)

    frame.direct =
      disablePostFx ||
      PERF_POST_FX_DISABLED ||
      hasPipelineErrorRef.current ||
      !resourcesRef.current?.pipeline
    frame.previousBackgroundNode = scene.backgroundNode
    if (frame.direct && directSkyNode && !transparentBackground) {
      scene.backgroundNode = directSkyNode
    }
    frame.drawing = true
  }

  const drawFrame = () => {
    if (!frameRef.current.drawing) return
    if (frameRef.current.direct) {
      try {
        const clearAlpha = transparentBackground ? 0 : 1
        // Without the pipeline there is no fog and no vignette: the clear colour is the dark mode's.
        const underground = transparentBackground ? 0 : earthNow()
        const clearColor =
          underground > 0 ? fallbackClear.current.copy(bgCurrent.current) : bgCurrent.current
        if (underground > 0) clearColor.lerp(fallbackEarth.current, underground)
        if ((renderer as any).setClearColor) {
          ;(renderer as any).setClearColor(clearColor, clearAlpha)
        } else if ((renderer as any).setClearAlpha) {
          ;(renderer as any).setClearAlpha(clearAlpha)
        }
        renderDirect(renderer, scene, camera)
      } catch (fallbackError) {
        console.error('[viewer/post-processing] Fallback render failed.', fallbackError)
      }
      return
    }

    const pipeline = resourcesRef.current?.pipeline
    if (!pipeline) return
    try {
      // Clear alpha=0 so background pixels in the output MRT attachment (index 0) get a=0,
      // making scenePassColor.a a reliable geometry mask (geometry pixels write a=1 via output node).
      ;(renderer as any).setClearAlpha(0)
      advanceTemporalTail(!transparentBackground && renderQuality !== 'low' ? 32 : 0)
      pipeline.render()
      retryCountRef.current = 0
    } catch (error) {
      hasPipelineErrorRef.current = true
      // A failed MRT pass may leave its target bound; clear it before the fallback render.
      ;(renderer as any).setRenderTarget?.(null)
      console.error('[viewer/post-processing] Render pass failed.', {
        retryCount: retryCountRef.current,
        rendererCtor: (renderer as any).constructor?.name,
        error,
      })
      disposePipeline()

      if (retryCountRef.current < MAX_PIPELINE_RETRIES) {
        // Auto-retry: schedule a pipeline rebuild if we haven't exceeded the retry limit
        retryCountRef.current++
        if (rebuildTimeoutRef.current !== null) {
          clearTimeout(rebuildTimeoutRef.current)
        }
        rebuildTimeoutRef.current = setTimeout(requestPipelineRebuild, RETRY_DELAY_MS)
      } else {
        console.error(
          '[viewer/post-processing] Retries exhausted. Rendering without post FX for this session.',
        )
      }
    }
  }

  const finishFrame = () => {
    const frame = frameRef.current
    if (!frame.drawing) return
    frame.drawing = false
    scene.backgroundNode = frame.previousBackgroundNode
    frame.previousBackgroundNode = null
    const restoreAtmosphere = frame.restoreAtmosphere
    frame.restoreAtmosphere = noop
    restoreAtmosphere()
  }

  const frameSteps = useRef({ prepareFrame, drawFrame, finishFrame })
  frameSteps.current = { prepareFrame, drawFrame, finishFrame }
  useLayoutEffect(() => {
    if (!engine) return
    const stops = [
      engine.onFrame('render', (dt) => frameSteps.current.prepareFrame(dt)),
      engine.onFrame('post', () => frameSteps.current.finishFrame()),
    ]
    engine.setRenderPass(() => frameSteps.current.drawFrame())
    return () => {
      for (const stop of stops) stop()
      engine.setRenderPass(null)
      frameSteps.current.finishFrame()
    }
  }, [engine])

  return null
}

export { renderDirect }
export default PostProcessingPasses

/** Whether an easing background colour is still visibly short of its target. */
function colorsApart(
  a: { r: number; g: number; b: number },
  b: { r: number; g: number; b: number },
): boolean {
  return Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b) > 1 / 256
}
