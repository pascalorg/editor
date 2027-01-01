import { isCaptureSessionOn } from '@pascal-app/core'
import { useThree } from '@react-three/fiber'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ACESFilmicToneMapping,
  Color,
  HalfFloatType,
  Layers,
  Matrix4,
  NeutralToneMapping,
  type OrthographicCamera,
  type PerspectiveCamera,
  RGFormat,
  Scene,
  type Texture,
  UnsignedByteType,
  Vector2,
  Vector3,
} from 'three'
import BloomNode from 'three/addons/tsl/display/BloomNode.js'
import { fxaa } from 'three/addons/tsl/display/FXAANode.js'
import { ao as gtao } from 'three/addons/tsl/display/GTAONode.js'
import {
  add,
  diffuseColor,
  Fn,
  If,
  int,
  mix,
  normalView,
  normalWorldGeometry,
  oscSine,
  output,
  premultiplyAlpha,
  renderGroup,
  renderOutput,
  sample,
  saturation,
  screenSize,
  screenUV,
  smoothstep,
  time,
  color as tslColor,
  float as tslFloat,
  length as tslLength,
  uniform,
  vec2,
  vec3,
  vec4,
  velocity,
} from 'three/tsl'
import {
  type Node,
  type NodeBuilder,
  type NodeFrame,
  type PassNode,
  RenderPipeline,
  RTTNode,
  TextureNode,
  type ViewportTextureNode,
  type WebGPURenderer,
} from 'three/webgpu'
import { backdropColors, flatBackdropOutput } from '../../lib/backdrop'
import { daylightAerialPerspective } from '../../lib/daylight/aerial-perspective'
import { createContactShadows } from '../../lib/daylight/contact-shadows'
import {
  historyState,
  invalidateHistory,
  isCameraCut,
  projectionChanged,
} from '../../lib/daylight/frame-history'
import {
  blueHourGain,
  CONTACT_SKY_BOUNCE,
  ContactAO,
  daylightDetailAttachments,
  IndirectAOScenePass,
  indirectDiffuseAttachment,
  warmDisplayShadows,
} from '../../lib/daylight/indirect-ao'
import {
  DAYLIGHT_BLOOM,
  DAYLIGHT_GRADE,
  daylightGradeRgb,
  isDaylightAtmosphere as isDaylight,
} from '../../lib/daylight/look'
import { installMainPass } from '../../lib/daylight/main-pass-uniforms'
import { startPipelineProfilePrewarm } from '../../lib/daylight/pipeline-profile-prewarm'
import { rcasSharpen } from '../../lib/daylight/rcas-sharpen'
import { daylightRoomContext, supportsRoomProbes } from '../../lib/daylight/room-context'
import { roomSpotMode } from '../../lib/daylight/room-spot-gate'
import { daylightRooms } from '../../lib/daylight/rooms'
import { daylightUniforms, setUltraWeathering } from '../../lib/daylight/runtime'
import { supportsUltra } from '../../lib/daylight/sampler-budget'
import { setShadowMotionFactor } from '../../lib/daylight/shadow-pcss'
import { paneTintNode, WEATHER_COVER } from '../../lib/daylight/sky'
import { solarGlareNode } from '../../lib/daylight/solar-glare'
import { isStaticPresentationUltra } from '../../lib/daylight/ultra-csm'
import { lookBloom, ultraGradeRgb } from '../../lib/daylight/ultra-look'
import { createSdfTrace } from '../../lib/daylight/ultra-sdf-trace'
import {
  describeMaterial,
  type PassKey,
  rendererResidency,
  structuralKey,
  type VariantRepresentative,
} from '../../lib/daylight/variant-registry'
import { volumetricClouds } from '../../lib/daylight/volumetric-clouds'
import { volumetricGodrays } from '../../lib/daylight/volumetric-godrays'
import { WalkthroughLens } from '../../lib/daylight/walkthrough-lens'
import { bindUnderwaterSdf } from '../../lib/daylight/water-caustics'
import { bindRainCover } from '../../lib/daylight/weather-rain'
import {
  addBloomLight,
  backdropDirection,
  windowGainNode,
  windowGlow,
} from '../../lib/daylight/window-radiance'
import { buildDebugAovDisplayRgb } from '../../lib/debug-aov'
import { tierCapabilities } from '../../lib/device-tier'
import { edgeColorFor, edgeOpacityScaleFor } from '../../lib/edge-style'
import { createEdgeDepthSampler, inkedEdges } from '../../lib/ink-edges'
import { refreshIsolation } from '../../lib/isolation'
import { LayerPassIndex, LayerPassNode } from '../../lib/layer-pass'
import {
  LAMP_GLOW_LAYER,
  OVERLAY_LAYER,
  SCENE_LAYER,
  scenePassLayers,
  ZONE_LAYER,
} from '../../lib/layers'
import { isLiveFrameHeld } from '../../lib/live-frame-hold'
import { LookTransition } from '../../lib/look-transition'
import { mergedOutline, sanitizeOutlineObjects } from '../../lib/merged-outline-node'
import {
  attachOcclusionCuller,
  type CullingPipeline,
  createOcclusionCuller,
} from '../../lib/occlusion-culler'
import { setOverlaySceneDepth } from '../../lib/overlay-scene-depth'
import { advanceTemporalTail } from '../../lib/perf-temporal-tail'
import { GRADE_PARAMS } from '../../lib/post-fx-params'
import { PostProcessingResources } from '../../lib/post-processing-resources'
import { renderDirect } from '../../lib/render-direct'
import {
  LampGlowPass,
  overwritesAttachments,
  sceneLightingMask,
  scenePassMrt,
} from '../../lib/scene-pass-mrt'
import { SceneTemporal } from '../../lib/scene-temporal'
import { sectionActive, sectionSignature } from '../../lib/section'
import { packNormalToRGB, unpackRGBToNormal } from '../../lib/tsl-compat'
import {
  earthNow,
  UNDERGROUND_VIGNETTE,
  undergroundAmbianceNode,
  undergroundBackdrop,
  undergroundDissolve,
  undergroundDissolveGrain,
  undergroundEarthNode,
  undergroundVignette,
} from '../../lib/underground-ambiance'
import { lod0Locked } from '../../lib/visual-lod'
import { xrayActive } from '../../lib/xray'
import useViewer, { lightingQuality } from '../../store/use-viewer'
import { buildGuardedCompositedScene } from './composited-scene'
import { useSceneAtmosphere } from './scene-atmosphere'
import { useViewerEngine } from './viewer-island'

/** Tighter contact GTAO over the scene pass (grounds legs, tires and wall plinths without smudging walls). */
const AO_BLEND = 0.68

// Reload with ?disable=ao,outline,postFx,draw to isolate individual stages.
// draw keeps the scene ticking without submitting pixels on headless bake workers.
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
    postFx: set.has('postFx') || set.has('postfx'),
  }
}

const PERF_POST_FX_DISABLED = readPerfDisableFlags().postFx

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

const isWebGPU = (renderer: unknown) =>
  (renderer as { backend?: { isWebGPUBackend?: boolean } }).backend?.isWebGPUBackend === true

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

export function hasRenderableViewportSize(size: { width: number; height: number }): boolean {
  return Math.floor(size.width) >= 1 && Math.floor(size.height) >= 1
}

export function resolveScenePassMrtPlan({
  inkEnabled,
  aoTier,
  temporalAA,
  bloomEnabled,
  diagnosticAov,
  daylightTier,
}: {
  inkEnabled: boolean
  aoTier: 'ultra' | 'high' | 'medium' | null
  temporalAA: boolean
  bloomEnabled: boolean
  diagnosticAov: string | null
  daylightTier?: 'high' | 'ultra'
}) {
  // High and Medium both compute ½-res contact GTAO directly from main scene depth
  // (reconstructing normals in-shader when ink/AOV don't need a normal MRT), avoiding
  // HalfResolutionNormalPass's extra opaque scene redraw. Ultra runs its dual-scale GTAO on the
  // previous frame's beauty depth (`IndirectAOScenePass` frame history) unless an experiment flag
  // (bent normals / sun contact) needs the half-resolution prepass.
  const mediumBeauty = (aoTier === 'medium' || aoTier === 'high') && diagnosticAov === null
  const details =
    daylightTier &&
    temporalAA &&
    !inkEnabled &&
    !diagnosticAov &&
    bloomEnabled &&
    (daylightTier === aoTier || (daylightTier === 'ultra' && aoTier === null))
      ? daylightTier
      : undefined
  const needsNormalMRT = inkEnabled || diagnosticAov !== null || !!details
  const needsAlbedoMRT = diagnosticAov === 'albedo'
  const needsLightingMRT = mediumBeauty || (bloomEnabled && !details) || diagnosticAov !== null
  // When `mediumBeauty` uses `lighting` for HDR indirect diffuse, keep bloom's highlight mask
  // in an RGBA8 `bloomMask` attachment (28 bytes/px in all, within WebGPU's 32-byte floor).
  const needsBloomMaskMRT = mediumBeauty && bloomEnabled && !details
  const needsVelocityMRT = temporalAA
  const needsMRT =
    needsNormalMRT || needsAlbedoMRT || needsLightingMRT || needsBloomMaskMRT || needsVelocityMRT
  return {
    ...(details ? { details, sunContact: aoTier !== null } : {}),
    mediumBeauty,
    needsNormalMRT,
    needsAlbedoMRT,
    needsLightingMRT,
    needsBloomMaskMRT,
    needsVelocityMRT,
    needsMRT,
  }
}

type ScenePassMrtPlan = ReturnType<typeof resolveScenePassMrtPlan>

/**
 * Viewer-owned scene snapshot seam. Plugins that composite against the viewport (screen-space
 * effects, picking overlays, capture previews) read the beauty pass's HDR colour and depth as
 * texture nodes instead of re-rendering the scene. Both nodes are owned by the viewer: never
 * dispose them, and re-read them after `onViewerSceneSnapshotChange` fires, because a quality /
 * attachment-plan change (or teardown) replaces the pass. Rebuilds with an unchanged attachment
 * plan keep the same pass, so the nodes stay identical across them.
 */
export type ViewerSceneSnapshotNodes = {
  /** Scene pass HDR colour (`output` attachment; alpha 0 where nothing was drawn). */
  color: ReturnType<PassNode['getTextureNode']>
  /** Scene pass depth (single-sampled whenever AO, temporal AA, FXAA or an AOV is active). */
  depth: ReturnType<PassNode['getTextureNode']>
  /** The pass itself, for `getTextureNode(name)` on the other MRT attachments it was built with. */
  pass: PassNode
}

/** Colour + depth texture nodes of any scene pass (the viewer's or a plugin's own). */
export function sceneSnapshotNodes(pass: PassNode): ViewerSceneSnapshotNodes {
  return { color: pass.getTextureNode('output'), depth: pass.getTextureNode('depth'), pass }
}

let viewerSceneSnapshot: ViewerSceneSnapshotNodes | null = null
const viewerSceneSnapshotListeners = new Set<(nodes: ViewerSceneSnapshotNodes | null) => void>()

function publishViewerSceneSnapshot(pass: PassNode | null) {
  if ((viewerSceneSnapshot?.pass ?? null) === pass) return
  viewerSceneSnapshot = pass ? sceneSnapshotNodes(pass) : null
  for (const listener of viewerSceneSnapshotListeners) listener(viewerSceneSnapshot)
}

const sceneVariantKeys = new WeakMap<PassNode, string>()

/** The engine's bounded queue supplies the actual representative and draw layout (including
 * lights, clipping and winding). A controller change alone contributes no pipeline state. */
export function prepareSceneVariant(
  engine: Pick<NonNullable<ReturnType<typeof useViewerEngine>>, 'prepareVariant'>,
  draw: PassKey,
  representative: Pick<VariantRepresentative, 'material' | 'compile'> & { pass: PassNode },
  signal?: AbortSignal,
) {
  const { pass, material, compile } = representative
  const key = sceneVariantKeys.get(pass)
  if (!key) return Promise.reject(new Error('Scene pass has been retired'))
  const scope = { pass: key, draw }
  const descriptor = material ? describeMaterial(material, scope).key : undefined
  const verify = () => {
    if (
      sceneVariantKeys.get(pass) !== key ||
      (material && describeMaterial(material, scope).key !== descriptor)
    )
      throw new DOMException('Scene variant changed', 'AbortError')
  }
  return engine.prepareVariant(
    descriptor ?? scope,
    async (pending) => {
      verify()
      await compile(pending)
      verify()
    },
    signal,
  )
}

/** The live viewport's scene snapshot nodes, or `null` while no post-processing pipeline runs. */
export function getViewerSceneSnapshot(): ViewerSceneSnapshotNodes | null {
  return viewerSceneSnapshot
}

/** Notifies when the viewer replaces (or drops) its scene pass. Returns the unsubscribe. */
export function onViewerSceneSnapshotChange(
  listener: (nodes: ViewerSceneSnapshotNodes | null) => void,
): () => void {
  viewerSceneSnapshotListeners.add(listener)
  return () => {
    viewerSceneSnapshotListeners.delete(listener)
  }
}

/** TRAA builds the same HDR input in the pipeline and again in its resolve material.
 * r187 RTTNode.setup dirties the producer quad on each visit. Configure the immutable
 * quad once, while still setting up the sampled texture separately for each builder. */
export class SceneComposite extends RTTNode {
  #configured = false
  override setup(builder: NodeBuilder) {
    if (this.#configured) return TextureNode.prototype.setup.call(this, builder)
    const result = super.setup(builder)
    this.#configured = true
    return result
  }
}

// r187 caches viewport color/depth copies per target in a WeakMap, but never disposes
// those copies. Observe only this pass's viewport nodes, including plugin water shaders.
// Shared viewport textures return their default for every target and belong to Three.
export class ViewerScenePass extends IndirectAOScenePass {
  private readonly copies = new Set<Texture>()

  private readonly releaseCopies = () => {
    this.renderTarget.removeEventListener('dispose', this.releaseCopies)
    for (const texture of this.copies) texture.dispose()
    this.copies.clear()
  }

  override updateBefore(frame: NodeFrame) {
    const update = frame.updateBeforeNode
    const target = this.renderTarget
    // Scope observation to the synchronous beauty draw. A reflector can render another
    // camera and target inside it, and other frame consumers may have installed hooks.
    frame.updateBeforeNode = (node) => {
      const viewport = node as ViewportTextureNode
      if (viewport.isOutputTextureNode && frame.renderer?.getRenderTarget() === target) {
        const copy = viewport.getTextureForReference(target)
        if (copy !== viewport.getTextureForReference()) {
          if (!this.copies.size) target.addEventListener('dispose', this.releaseCopies)
          this.copies.add(copy)
        }
      }
      return update.call(frame, node)
    }
    try {
      return super.updateBefore(frame)
    } finally {
      frame.updateBeforeNode = update
    }
  }
}

/** LayerPassNode uses the scene camera. The overlay bypasses TRAA, so it
 * must also bypass the corresponding subpixel shift, including during DRS. */
class SceneOverlay extends LayerPassNode {
  constructor(
    index: LayerPassIndex,
    private readonly beauty: PassNode,
    private readonly temporal: { current: SceneTemporal | null },
  ) {
    super(index, beauty.camera, OVERLAY_LAYER, beauty)
  }

  override updateBefore(frame: NodeFrame): undefined {
    const view = this.temporal.current?.overlayView
    if (view === undefined) return super.updateBefore(frame)
    // The base layer requires beauty first. Submit it with jitter still active.
    frame.updateBeforeNode(this.beauty)
    const camera = this.camera as PerspectiveCamera | OrthographicCamera
    const jitter = camera.view
    camera.view = view
    camera.updateProjectionMatrix()
    try {
      return super.updateBefore(frame)
    } finally {
      camera.view = jitter
      camera.updateProjectionMatrix()
    }
  }
}

/** r187 appends five blur materials on every BloomNode.setup(). The source graph,
 * layer targets and exposure uniform all live for the same scene pass. */
export class SceneBloom extends BloomNode {
  #output?: ReturnType<BloomNode['setup']>
  #width = 0
  #height = 0
  #scale = 0

  // Keep the calibrated five mips. r187 otherwise resets eleven target viewports
  // and five inverse-size uniforms on every frame, even at a fixed drawing size.
  override setSize(width: number, height: number) {
    const scale = this.getResolutionScale()
    if (width === this.#width && height === this.#height && scale === this.#scale) return
    super.setSize(width, height)
    this.#width = width
    this.#height = height
    this.#scale = scale
  }

  override setup(builder: NodeBuilder) {
    this.#output ??= super.setup(builder)
    return this.#output
  }
}

/** A scene pass kept across pipeline rebuilds while its attachment plan stays the same. */
type RetainedScenePass = {
  key: string
  scene: Scene
  camera: object
  owner: object
  contact?: ContactAO
  microShadow?: ReturnType<typeof createContactShadows>
  sdf?: ReturnType<typeof createSdfTrace>
  bloomLook?: Parameters<typeof lookBloom>[3]
  bloom?: SceneBloom
  bloomAtmosphere?: ReturnType<typeof useSceneAtmosphere>
  layers?: LayerPassIndex
  zone?: LayerPassNode
  lampGlow?: LampGlowPass
  overlay?: LayerPassNode
  pass: IndirectAOScenePass
  /** Ultra's AO visibility (screen-space), created once with the pass. */
  ultraAo: ReturnType<IndirectAOScenePass['enableIndirectAO']> | null
}

function setSceneResolution(retained: RetainedScenePass, scale: number) {
  retained.pass.setResolutionScale(scale)
  retained.zone?.setResolutionScale(scale)
  retained.lampGlow?.setResolutionScale(scale)
  retained.bloom?.setResolutionScale(0.5 * scale)
  retained.microShadow?.setResolutionScale(0.5 * scale)
  if (retained.contact) retained.contact.resolutionScale = 0.5 * scale
}

/** Everything that shapes the scene pass's targets, MRT graph, lighting context and AO producers. */
export function scenePassPlanKey(
  plan: ScenePassMrtPlan,
  extra: { singleSampled: boolean; ultraAO: boolean; daylight: boolean },
): string {
  return [
    extra.singleSampled,
    extra.ultraAO,
    extra.daylight,
    plan.details === 'high',
    plan.details === 'ultra',
    plan.sunContact,
    plan.mediumBeauty,
    plan.needsNormalMRT,
    plan.needsAlbedoMRT,
    plan.needsLightingMRT,
    plan.needsBloomMaskMRT,
    plan.needsVelocityMRT,
  ]
    .map((flag) => (flag ? 1 : 0))
    .join('')
}

function createViewerScenePass({
  renderer,
  scene,
  camera,
  plan,
  singleSampled,
  ultraAO,
  daylight,
  roomProbes,
  sunView,
}: {
  renderer: WebGPURenderer
  scene: Scene
  camera: ConstructorParameters<typeof IndirectAOScenePass>[2]
  plan: ScenePassMrtPlan
  singleSampled: boolean
  ultraAO: boolean
  daylight: boolean
  roomProbes: boolean
  sunView: Node<'vec3'>
}): Omit<RetainedScenePass, 'key' | 'scene' | 'camera' | 'owner'> {
  const pass = new ViewerScenePass(
    'color',
    scene,
    camera,
    singleSampled ? { samples: 0 } : undefined,
  )
  pass.reconstructAoNormals = !!plan.details
  if (plan.needsMRT) {
    // At most 32 attachment cost bytes even counting RGBA8 as eight:
    // beauty 8 + normal 8 + indirect diffuse OR specular 8 + velocity 4
    // + two RG8 targets (key RG, key B and bloom/F0) 4.
    const extra = plan.details
      ? daylightDetailAttachments(
          pass,
          plan.sunContact ? sunView : undefined,
          sceneLightingMask().g,
          plan.details === 'ultra',
        )
      : null
    pass.setMRT(
      scenePassMrt({
        output,
        ...(plan.needsAlbedoMRT ? { diffuseColor } : {}),
        ...(plan.needsNormalMRT ? { normal: packNormalToRGB(normalView) } : {}),
        ...(plan.needsLightingMRT
          ? {
              lighting: plan.mediumBeauty ? indirectDiffuseAttachment(pass) : sceneLightingMask(),
            }
          : {}),
        ...(plan.needsBloomMaskMRT ? { bloomMask: sceneLightingMask() } : {}),
        ...extra,
        ...(plan.needsVelocityMRT
          ? { velocity: (velocity as unknown as Node<'vec2'>).clamp(-2, 2) }
          : {}),
      }),
    )
    if (plan.needsAlbedoMRT) pass.getTexture('diffuseColor').type = UnsignedByteType
    if (plan.needsNormalMRT) pass.getTexture('normal').type = UnsignedByteType
    // Single-pass contact AO uses this slot for HDR indirect diffuse; Ultra/AOV use the mask.
    if (plan.needsLightingMRT) {
      pass.getTexture('lighting').type = plan.mediumBeauty ? HalfFloatType : UnsignedByteType
    }
    if (plan.needsBloomMaskMRT) pass.getTexture('bloomMask').type = UnsignedByteType
    if (extra) {
      if (extra.reflection) pass.getTexture('reflection').type = HalfFloatType
      for (const name of extra.keyRG ? ['keyRG', 'surface'] : ['surface']) {
        const tex = pass.getTexture(name)
        tex.format = RGFormat
        tex.type = UnsignedByteType
      }
    }
    if (plan.needsVelocityMRT) {
      // Motion vectors only carry XY NDC deltas: RG16F halves velocity RT bandwidth vs RGBA16F.
      const velocityTexture = pass.getTexture('velocity')
      velocityTexture.format = RGFormat
      velocityTexture.type = HalfFloatType
    }
  }
  installMainPass(pass, renderer, daylight ? daylightRoomContext(roomProbes) : null)
  // Viewport frames are consecutive, so Ultra may take its GTAO from the previous frame's
  // beauty depth (no prepass draw) and skip every AO producer while camera + draws are idle.
  const ultraAo = ultraAO
    ? pass.enableIndirectAO(undefined, { renderer, frameHistory: true, primeHistory: true })
    : null
  return { pass, ultraAo }
}

const PostProcessingPasses = ({
  hoverStyles = DEFAULT_HOVER_STYLES,
  disablePostFx = false,
}: {
  hoverStyles?: HoverStyles
  /** Host-controlled equivalent of `?disable=postFx` — see the Viewer prop. */
  disablePostFx?: boolean
}) => {
  const { gl: renderer, invalidate, scene, camera, size, get: getThree } = useThree()
  const hasViewportSize = hasRenderableViewportSize(size)
  const engine = useViewerEngine()
  const resourcesRef = useRef<PostProcessingResources | null>(null)
  const temporalRef = useRef<SceneTemporal | null>(null)
  const upscaleInput = useRef<RTTNode | null>(null)
  const texelSize = useMemo(() => uniform(new Vector2(1, 1)), [])
  const rcasStrength = useMemo(() => uniform(0), [])
  const edgeStrength = useMemo(() => uniform(0), [])
  const lens = useMemo(() => new WalkthroughLens(), [])
  const sunView = useMemo(() => uniform(new Vector3()).setGroup(renderGroup), [])
  const sunWorld = useMemo(() => uniform(new Vector3()), [])
  const outdoors = useMemo(() => uniform(0), [])
  const fogEnd = useMemo(() => uniform(2600), [])
  const frameHistory = useRef({
    revision: 0,
    clip: '',
    projection: new Matrix4(),
    content: null as object | number | null,
  })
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
  const transition = useMemo(() => new LookTransition(), [])
  const retryCountRef = useRef(0)
  const rebuildTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const skippedZeroSizeRef = useRef(false)

  // Background color uniform — updated every frame via lerp, read by the TSL pipeline.
  // Initialised from the current scene theme so there's no flash on first render.
  const initTheme = useViewer.getState().sceneAppearance
  const initBackdrop = useMemo(() => backdropColors(initTheme), [initTheme])
  const previousTheme = useRef(initTheme)
  const initBg = initTheme.background
  const bgUniform = useRef(uniform(new Color(initBg)))
  const bgCurrent = useRef(new Color(initBg))
  const bgTarget = useRef(new Color(initBg))
  // Zenith colour of the backdrop gradient (falls back to the flat background).
  const initSky = initBackdrop.sky
  const bgSkyUniform = useRef(uniform(new Color(initSky)))
  const bgSkyCurrent = useRef(new Color(initSky))
  const bgSkyTarget = useRef(new Color(initSky))
  // Horizon haze band + deep zenith (derived — see lib/backdrop.ts).
  const initHaze = initBackdrop.haze
  const bgHazeUniform = useRef(uniform(new Color(initHaze)))
  const bgHazeCurrent = useRef(new Color(initHaze))
  const bgHazeTarget = useRef(new Color(initHaze))
  const initSkyDeep = initBackdrop.skyDeep
  const bgSkyDeepUniform = useRef(uniform(new Color(initSkyDeep)))
  const bgSkyDeepCurrent = useRef(new Color(initSkyDeep))
  const bgSkyDeepTarget = useRef(new Color(initSkyDeep))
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
  const lastInkBackground = useRef(-1)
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

  // Subscribe to projectId to reset retry/outline state on project switch (no pipeline rebuild).
  const projectId = useViewer((s) => s.projectId)
  const ambientOcclusion = useViewer(
    (s) => s.sceneAppearance.postprocessing?.ambientOcclusion !== false,
  )
  const colorGrading = useViewer((s) => s.sceneAppearance.postprocessing?.colorGrading !== false)
  const flatBackground = useViewer((s) => s.sceneAppearance.backgroundSky === null) && !atmosphere
  const inkEnabled = useViewer((s) => s.edges !== 'off') && !isDaylight(atmosphere)
  const inkOpacity = useMemo(() => uniform(0.5), [])
  const transparentBackground = useViewer((s) => s.transparentBackground)
  // Editing shares High's attachments and contact shadows. Keep the requested Ultra display grade.
  const rawRenderQuality = useViewer((s) =>
    isStaticPresentationUltra(s) && supportsUltra(renderer)
      ? 'ultra'
      : lightingQuality(s.renderQuality),
  )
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
  // Live parametric scenes use `RenderCompiler.cullCellsForCamera` with ~0.1ms CPU cost;
  // software CPU occlusion is opt-in (`?occlusion=1`) here while baked GLB scenes keep it on by default.
  const occlusionEnabled = useMemo(
    () =>
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('occlusion') === '1',
    [],
  )
  useEffect(() => {
    const pipeline = (renderer as unknown as { drawingPipeline?: CullingPipeline }).drawingPipeline
    if (!occlusionEnabled || !pipeline) return
    const culler = createOcclusionCuller(scene)
    const detach = attachOcclusionCuller({
      scene,
      pipeline,
      culler,
      getCamera: () => getThree().camera,
      isEnabled: () =>
        !scene.userData.__glbOcclusionActive &&
        !isLiveFrameHeld() &&
        !sectionActive(useViewer.getState()) &&
        !xrayActive(useViewer.getState()),
    })
    return () => {
      detach()
      culler.dispose()
    }
  }, [scene, renderer, getThree, occlusionEnabled])

  // Bump this to force a pipeline rebuild (used by retry logic)
  const [pipelineVersion, setPipelineVersion] = useState(0)

  // In the commit that changes the lights, so that no frame draws with half of the new tier.
  const presentedQuality = useRef(rawRenderQuality)
  useLayoutEffect(() => {
    if (presentedQuality.current === rawRenderQuality) return
    presentedQuality.current = rawRenderQuality
    if (engine && !disablePostFx && !PERF_POST_FX_DISABLED && isWebGPU(renderer)) transition.begin()
  }, [engine, renderer, disablePostFx, rawRenderQuality, transition])
  useEffect(() => () => transition.end(), [transition])

  const requestPipelineRebuild = useCallback(() => {
    if (rebuildTimeoutRef.current !== null) {
      clearTimeout(rebuildTimeoutRef.current)
      rebuildTimeoutRef.current = null
    }

    setPipelineVersion((v) => v + 1)
  }, [])

  const retainedScenePassRef = useRef<RetainedScenePass | null>(null)
  const disposePipeline = useCallback(() => {
    setOverlaySceneDepth(null)
    temporalRef.current = null
    if (upscaleInput.current) {
      upscaleInput.current = null
      const retained = retainedScenePassRef.current
      if (retained) setSceneResolution(retained, 1)
    }
    resourcesRef.current?.dispose()
    resourcesRef.current = null
  }, [])

  // The scene pass outlives pipeline rebuilds (see `scenePassPlanKey`); only a plan change,
  // a failure, post-FX turning off or unmount releases it.
  const disposeRetainedScenePass = useCallback(() => {
    const retained = retainedScenePassRef.current
    retainedScenePassRef.current = null
    if (!retained) return
    if (viewerSceneSnapshot?.pass === retained.pass) publishViewerSceneSnapshot(null)
    sceneVariantKeys.delete(retained.pass)
    retained.layers?.dispose()
    retained.zone?.dispose()
    retained.lampGlow?.dispose()
    retained.overlay?.dispose()
    retained.bloom?.dispose()
    retained.contact?.dispose()
    retained.microShadow?.dispose()
    bindRainCover(null)
    retained.sdf?.dispose()
    bindUnderwaterSdf(null)
    retained.pass.dispose()
    daylightUniforms.ultraMicroTile.value = 0
    setUltraWeathering(false)
  }, [])
  useEffect(() => disposeRetainedScenePass, [disposeRetainedScenePass])

  // Reset retry state when project changes. The pipeline is NOT rebuilt for a project switch:
  // its passes resize/clear per frame and the AO history re-keys on the new draws, so a cold load
  // (null → id) no longer constructs and disposes the whole RenderPipeline twice.
  useEffect(() => {
    if (lastProjectIdRef.current === projectId) return
    lastProjectIdRef.current = projectId
    invalidateHistory(camera, 'project')
    hasPrevCameraRef.current = false
    retryCountRef.current = 0
    if (rebuildTimeoutRef.current !== null) {
      clearTimeout(rebuildTimeoutRef.current)
      rebuildTimeoutRef.current = null
    }
    // Drop the previous project's outline targets (the build used to do this on every switch).
    const outliner = useViewer.getState().outliner
    outliner.selectedObjects.length = 0
    outliner.hoveredObjects.length = 0
  }, [projectId, camera])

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

  // Layout effects publish atmosphere ownership on mount. Coalesce superseded builds
  // (including StrictMode replay) before allocating any passes, targets or pipeline.
  const buildPipeline = useCallback(() => {
    daylightUniforms.ultraMicroTile.value = 0
    setUltraWeathering(false)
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
      // The pass is kept for the area's return, but no pipeline draws it meanwhile.
      if (viewerSceneSnapshot?.pass === retainedScenePassRef.current?.pass)
        publishViewerSceneSnapshot(null)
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
      disposeRetainedScenePass()
      return
    }
    // Quality tiers (both appearances; the enhanced-viewer reference):
    //  ultra  — dual-scale GTAO from the previous frame's beauty depth (reprojected, idle-cached)
    //           in forward lighting, TRAA, daylight bloom + sun contact + Hi-Z reflections
    //  high   — single half-resolution contact GTAO from beauty depth, TRAA, daylight bloom + sun contact
    //  medium — single half-resolution contact GTAO from beauty depth, TRAA
    //  low    — no AO, FXAA
    // The colored appearance adds the daylight look: Neutral tone mapping, white balance, grade
    // and a display-space vignette. Ink edges belong to the monochrome appearance only.
    const daylight = isDaylight(atmosphere)
    renderer.toneMapping = daylight ? NeutralToneMapping : ACESFilmicToneMapping
    // A browser can expose navigator.gpu yet fail device creation. Three then keeps
    // the WebGPURenderer facade but switches its backend to WebGL2. Use the same
    // direct path as a browser without WebGPU, without scheduling pipeline retries.
    const backend = (renderer as { backend?: { isWebGLBackend?: boolean } }).backend
    const webgpu = engine?.backend
      ? engine.backend === 'webgpu'
      : typeof navigator !== 'undefined' && 'gpu' in navigator
    if (!webgpu || backend?.isWebGLBackend) {
      hasPipelineErrorRef.current = false
      disposePipeline()
      disposeRetainedScenePass()
      return
    }
    const diagnosticAov = debugAov !== 'beauty' ? debugAov : null
    const aoTier =
      ambientOcclusion && !perfDisable.ao && rawRenderQuality !== 'low' ? rawRenderQuality : null
    const temporalAA = !transparentBackground && renderQuality !== 'low' && diagnosticAov === null
    const fxaaEnabled = !transparentBackground && renderQuality === 'low'
    const bloomEnabled = daylight && !transparentBackground && renderQuality === 'high'
    const outlineEnabled = !perfDisable.outline
    const gpu = renderer as unknown as WebGPURenderer
    const daylightWebGPU =
      daylight &&
      !!gpu.backend &&
      'isWebGPUBackend' in gpu.backend &&
      gpu.backend.isWebGPUBackend === true &&
      !gpu.logarithmicDepthBuffer
    const plan = resolveScenePassMrtPlan({
      inkEnabled,
      aoTier,
      temporalAA,
      bloomEnabled,
      diagnosticAov,
      daylightTier:
        daylightWebGPU && (rawRenderQuality === 'high' || rawRenderQuality === 'ultra')
          ? rawRenderQuality
          : undefined,
    })
    const {
      mediumBeauty,
      needsNormalMRT,
      needsAlbedoMRT,
      needsLightingMRT,
      needsBloomMaskMRT,
      needsVelocityMRT,
    } = plan
    // Ink: thin (1px sample radius) and faint (50% opacity).
    const inkRadius = 1

    console.log('[viewer/post-processing] Building pipeline', {
      version: pipelineVersion,
      quality: rawRenderQuality,
      aoTier,
      outline: outlineEnabled,
      perfDisable,
      projectId: lastProjectIdRef.current,
      ambientOcclusion,
      colorGrading,
      transparentBackground,
      rendererCtor: (renderer as any).constructor?.name,
    })

    hasPipelineErrorRef.current = false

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
      // Temporal AA / FXAA replace MSAA, and the ½-res GTAO gathers from this depth (no multisampled
      // `textureGather`): both want a single-sampled scene pass.
      const singleSampled = temporalAA || fxaaEnabled || aoTier !== null || diagnosticAov !== null
      // The scene pass (targets, MRT graph, room context, AO producers) survives rebuilds whose
      // attachment plan is unchanged: an ink, grade, backdrop or AOV-display toggle rebuilds
      // only the composite, and plugins keep the same snapshot nodes.
      const ultraAO = aoTier === 'ultra'
      const roomProbes = renderQuality === 'high' && supportsRoomProbes(renderer)
      const aerial = daylightWebGPU && !transparentBackground && diagnosticAov === null
      const passKey = structuralKey({
        plan: scenePassPlanKey(plan, { singleSampled, ultraAO, daylight }),
        roomProbes,
        samples: singleSampled ? 0 : ((renderer as { samples?: number }).samples ?? 0),
        camera: camera.type,
        aerial,
        reversedDepth: gpu.reversedDepthBuffer === true,
        logarithmicDepth: gpu.logarithmicDepthBuffer === true,
        output: renderer.outputColorSpace,
        toneMapping: renderer.toneMapping,
      })
      const owner = rendererResidency(renderer)
      if (!owner) throw new Error('Renderer device lost')
      let retained = retainedScenePassRef.current
      if (
        retained &&
        (retained.owner !== owner ||
          retained.key !== passKey ||
          retained.scene !== scene ||
          retained.camera !== camera)
      ) {
        disposeRetainedScenePass()
        retained = null
      }
      if (!retained) {
        retained = {
          key: passKey,
          owner,
          scene,
          camera,
          ...createViewerScenePass({
            renderer: gpu,
            scene,
            camera,
            plan,
            singleSampled,
            ultraAO,
            daylight,
            roomProbes,
            sunView,
          }),
        }
        retainedScenePassRef.current = retained
      }
      const scenePass = retained.pass
      scenePass.compositeFog = aerial
      sceneVariantKeys.set(scenePass, passKey)
      publishViewerSceneSnapshot(scenePass)
      scenePass.setLayers(sceneOnlyLayers)
      retained.layers ??= new LayerPassIndex(scene, [ZONE_LAYER, OVERLAY_LAYER, LAMP_GLOW_LAYER])
      const layerIndex = retained.layers
      retained.zone ??= new LayerPassNode(layerIndex, camera, ZONE_LAYER, scenePass)
      const zonePass = retained.zone
      zonePass.setLayers(zoneLayers)
      if (overwritesAttachments(scenePass.getMRT()))
        retained.lampGlow ??= new LampGlowPass(layerIndex, scenePass)
      const { lampGlow } = retained
      if (lampGlow) lampGlow.options.samples = 0 // Halos test the beauty depth: MSAA adds only memory.
      // Editor overlays (gizmos, move handles, tool previews, grid) on their own
      // layer, kept out of the depth/normal MRT above so the ink + AO ignore
      // them, then composited on top of the final image below.
      retained.overlay ??= new SceneOverlay(layerIndex, scenePass, temporalRef)
      const overlayPass = retained.overlay
      overlayPass.setLayers(overlayLayers)
      const overlayColor = overlayPass.getTextureNode('output')

      const scenePassColor = scenePass.getTextureNode('output')

      // Background detection via alpha: renderer clears with alpha=0 (setClearAlpha(0) in drawFrame),
      // so background pixels have scenePassColor.a=0 while geometry pixels have output.a=1.
      // WebGPU only applies clearColorValue to MRT attachment 0 (output), so scenePassColor.a
      // is the reliable geometry mask — no normals, no flicker.
      const hasGeometry = scenePassColor.a
      const drawnAlpha = hasGeometry.max(zonePass.a)
      const contentAlpha = lampGlow ? drawnAlpha.max(lampGlow.a.saturate()) : drawnAlpha

      // Zone tint bypasses scene lighting and contact shadows.
      const zoneRgb = daylight ? zonePass.rgb.mul(exposureInverse) : zonePass.rgb
      let lit = scenePassColor.rgb

      // Scene depth is shared by AO, ink, and outlines.
      // Daylight rays sample the material normal. AO can still use depth alone.
      const scenePassDepth = scenePass.getTextureNode('depth')
      // Overlay materials that hide or dim behind the scene read its depth (`overlay-scene-depth.ts`).
      // Only expose a single-sampled depth texture so WGSL `textureSample` stays valid when MSAA is on.
      const overlayDepth =
        singleSampled || ((renderer as { samples?: number }).samples ?? 0) <= 1
          ? scenePass.getTexture('depth')
          : null
      setOverlaySceneDepth(overlayDepth)
      const sampleEdgeDepth = createEdgeDepthSampler(
        scenePassDepth,
        camera,
        gpu.reversedDepthBuffer,
      )
      const scenePassNormal: any = needsNormalMRT ? scenePass.getTextureNode('normal') : null
      const scenePassLighting: any = needsLightingMRT ? scenePass.getTextureNode('lighting') : null
      const scenePassBloomMask: any = needsBloomMaskMRT
        ? scenePass.getTextureNode('bloomMask')
        : null
      // Extract normal from color-encoded texture (GTAO consumes the node form).
      const normalNode = scenePassNormal
      const sceneNormal = normalNode
        ? sample((uv) => unpackRGBToNormal(normalNode.sample(uv)))
        : null

      if (daylight && roomProbes) {
        scenePass.enableRetainedRoomLighting(roomSpotMode() !== 'toggled')
        // Only with `?prewarm=1`.
        if (!PERF_DRAW_DISABLED)
          resources.prewarmer = startPipelineProfilePrewarm({
            renderer,
            scene,
            camera,
            scenePass,
            layers: sceneOnlyLayers,
          })
      }
      let temporalDepth: any = null
      let temporalVelocity: any = null
      let aoSample: any = null
      if (aoTier === 'ultra') {
        aoSample = retained.ultraAo
      } else if (aoTier === 'high' || aoTier === 'medium') {
        // When `sceneNormal` is null (daylight High/Medium), GTAONode reconstructs view-space
        // normals directly from `scenePassDepth`, avoiding both a prepass and a normal MRT.
        // The scene pass owns its contact and bloom targets across composite rebuilds.
        // Their formats/lifetimes differ, so they cannot alias each other within a frame.
        retained.contact ??= new ContactAO(
          scenePass,
          scenePassDepth,
          plan.details ? null : sceneNormal,
        )
        const contact = retained.contact
        // Fade contact AO to 1 at far depth (matching Ultra's calibrated 0.9994–0.9998 domain)
        // so quantized far depth never produces horizon-grazing barcode stripes.
        const farFade = smoothstep(tslFloat(0.9994), tslFloat(0.9998), sampleEdgeDepth(screenUV))
        aoSample = mix(contact.getTextureNode().sample(screenUV).r, tslFloat(1), farFade)
        if (mediumBeauty && scenePassLighting) {
          const blocked = aoSample.oneMinus().mul(AO_BLEND)
          const occluded = scenePassLighting.rgb.mul(
            daylight ? CONTACT_SKY_BOUNCE.oneMinus().mul(blocked) : blocked,
          )
          lit = lit.sub(occluded).max(0)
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
      const surface = plan.details ? scenePass.getTextureNode('surface') : null
      if (surface && scenePassNormal) {
        const ultra = plan.details === 'ultra'
        // The opt-in forward PCSS contact experiment already shades the sun.
        if (
          plan.sunContact &&
          !(scenePass.contextNode?.value as { getSunContact?: unknown })?.getSunContact
        ) {
          retained.microShadow ??= createContactShadows({
            renderer: gpu,
            camera,
            depth: scenePassDepth,
            normal: scenePassNormal,
            reflection: ultra ? scenePass.getTextureNode('reflection') : undefined,
            ultra,
            high: plan.details === 'high',
            lightDirectionView: sunView,
            steps: 4,
          })?.setResolutionScale(0.5)
          if (retained.microShadow) {
            const key = vec3(scenePass.getTextureNode('keyRG').rg, surface.r).mul(
              scenePassColor.rgb,
            )
            lit = lit.sub(key.mul(retained.microShadow.r.oneMinus()))
          }
        }
        if (ultra && isDaylight(atmosphere)) {
          retained.sdf ??= createSdfTrace(scenePass, atmosphere, Boolean(plan.sunContact), {
            reversedDepth: gpu.reversedDepthBuffer === true,
            onSnapshotReady: invalidate,
            staticPresentation: true,
          })
          retained.sdf.volume.setLight(atmosphere)
          bindRainCover(retained.sdf.volume)
          bindUnderwaterSdf(retained.sdf.volume)
          lit = lit.add(retained.sdf.delta).mul(retained.sdf.contact).add(retained.sdf.bevel)
        }
        lit = lit.max(0)
      }
      const polish = tierCapabilities(rawRenderQuality)
      daylightUniforms.ultraMicroTile.value =
        daylightWebGPU && temporalAA && !inkEnabled && polish.microTile ? 1 : 0
      setUltraWeathering(daylightWebGPU && !inkEnabled && polish.weathering)
      // After the resolve: the halos are in front of the surfaces it relights.
      if (lampGlow) lit = lit.add(lampGlow.rgb)
      if (aerial && atmosphere) {
        lit = daylightAerialPerspective(
          lit,
          scenePassDepth.r,
          camera,
          outdoors,
          sunWorld,
          atmosphere.fogRadiance,
          fogEnd,
        )
      }
      let sceneColor = vec4(lit.add(zoneRgb), contentAlpha)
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
            camera,
            sceneRgb: sceneColor.rgb,
            sampleDepth: sampleEdgeDepth,
            normalTex: scenePassNormal,
            inkColor: inkColorUniform.current,
            radius: inkRadius,
            opacity: inkOpacity.mul(inkOpacityScaleUniform.current),
          }),
          sceneColor.a,
        )
      }

      const presentation = rawRenderQuality === 'ultra' && daylight && !transparentBackground
      let glow: SceneBloom | undefined
      // Bloom on the HDR image; the threshold follows exposure so only display-white blooms.
      if (bloomEnabled) {
        // Editor highlights stay out of it (`markHighlight`): they must not haze over the object.
        const surfaceWeight = surface
          ? surface.g.greaterThan(0).select(1, 0)
          : scenePassBloomMask
            ? scenePassBloomMask.g
            : scenePassLighting
              ? scenePassLighting.g
              : tslFloat(1)
        const bloomWeight = lampGlow
          ? tslFloat(surfaceWeight).max(lampGlow.a.saturate())
          : surfaceWeight
        const look = presentation ? 'ultra' : 'daylight'
        const input = vec4(sceneColor.rgb.mul(bloomWeight), sceneColor.a)
        // Bloom only runs for daylight (no ink). The scene attachment plan fixes
        // both the AO input and the highlight mask, independently of the final grade.
        // A replaced sky owns different fog uniforms in this bloom input.
        if (retained.bloomAtmosphere !== atmosphere || retained.bloomLook !== look) {
          retained.bloomLook = look
          retained.bloom?.dispose()
          retained.bloom = undefined
          retained.bloomAtmosphere = atmosphere
        }
        if (!retained.bloom) {
          retained.bloom = lookBloom(SceneBloom, input, exposureInverse, look)
          if (presentation && atmosphere) {
            const light = windowGlow({
              coverage: contentAlpha,
              direction: backdropDirection(camProjInvUniform.current, camWorldUniform.current),
              sky: (direction) => atmosphere.reflectionRadiance(direction),
              exposureInverse,
            })
            addBloomLight(retained.bloom, light)
          }
        }
        glow = retained.bloom
        glow.smoothWidth.value = DAYLIGHT_BLOOM.softKnee
        sceneColor = vec4(sceneColor.rgb.add(glow.rgb), sceneColor.a)
      }

      // Scene-referred grade (contrast around mid-gray + saturation) before the
      // pipeline's output tone mapping. The same transform is applied to the
      // backdrop below so geometry that fades to the background colour (the
      // horizon disc) matches it exactly. The daylight look adds eye-like white
      // balance (sky and scene alike).
      const gradeRgb = (rgb: any) =>
        daylight
          ? (presentation ? ultraGradeRgb : daylightGradeRgb)(rgb, whiteBalance)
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
        premultiplied: presentation,
        glow: presentation ? glow?.rgb : undefined,
      })
      if (isDaylight(atmosphere) && scenePassDepth)
        composited = volumetricClouds(composited, {
          enabled:
            presentation && aerial && (camera as PerspectiveCamera).isPerspectiveCamera === true,
          depth: scenePassDepth.r,
          coverage: visualAlpha,
          projectionInverse: camProjInvUniform.current,
          cameraWorld: camWorldUniform.current,
          horizon: atmosphere.fogRadiance,
          outdoors,
          cameraOutside: daylightUniforms.cameraOutside,
          gain: windowGainNode().mul(paneTintNode()),
          grade: graded ? gradeRgb : undefined,
        })
      if (isDaylight(atmosphere))
        composited = volumetricGodrays({
          color: composited,
          beauty: scenePass,
          scene,
          sun: atmosphere,
          weatherCover: () => WEATHER_COVER[useViewer.getState().weather],
          effects: resources.effects,
          enabled: presentation && aerial,
        })
      if (isDaylight(atmosphere) && scenePassDepth)
        composited = solarGlareNode({
          color: composited,
          depth: scenePassDepth,
          camera,
          sun: atmosphere,
          weatherCover: () => WEATHER_COVER[useViewer.getState().weather],
          exposureInverse,
          enabled: presentation,
        })
      // Temporal AA resolves the whole picture, so silhouettes against the sky are smoothed too.
      // Materialize `composited` into one RTT shared by TRAA and the sky-passthrough mix so
      // skyRadiance, bloom, grade, and outlines never evaluate twice per frame.
      // Its history is only valid where the 3×3 neighbourhood holds geometry (open sky, at the far
      // plane, resolves to black), so the sky away from geometry keeps the direct backdrop.
      let resolved: TextureNode | undefined
      let geometryMask: Node<'float'> | undefined
      if (temporalAA && temporalVelocity && temporalDepth) {
        // TRAA clips and weights RGB independently of alpha in r187. Reuse
        // the composite's spare channel for coverage so the native resolve
        // doesn't fetch beauty and zones again for every centre pixel.
        const preTraa = new SceneComposite(vec4(composited, contentAlpha), null, null, {
          depthBuffer: false,
        })
        resources.effects.push(preTraa)
        const temporal = new SceneTemporal(preTraa, temporalDepth, temporalVelocity, camera)
        resolved = temporal.getTextureNode()
        // The authored flat backdrop below bypasses this temporal composite.
        if (!flatBackground) upscaleInput.current = preTraa
        temporalRef.current = temporal
        resources.effects.push(temporal)
        // Alpha is nonnegative. Four bilinear taps at texel corners cover all
        // eight neighbours (including diagonal silhouettes). Opaque pixels need
        // only the centre. Explicit LOD keeps the divergent sky branch derivative-free.
        const nearGeometry = Fn(() => {
          const mask = preTraa.a.toVar()
          If(mask.equal(0), () => {
            const halfPixel = vec2(0.5).div(screenSize)
            const otherDiagonal = halfPixel.mul(vec2(1, -1))
            for (const delta of [halfPixel, otherDiagonal]) {
              const a = scenePassColor.sample(screenUV.add(delta)).level(int(0)).a
              const b = scenePassColor.sample(screenUV.sub(delta)).level(int(0)).a
              mask.assign(mask.max(a.max(b)))
            }
          })
          return mask
        })()
        geometryMask = nearGeometry.greaterThan(0).select(1, 0)
        composited = mix(preTraa.rgb, temporal.rgb, geometryMask)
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
      // TSL evaluates offset samples lazily, while RenderPipeline has temporarily
      // disabled the renderer's output transform. Capture the original settings now.
      const { toneMapping, outputColorSpace } = renderer
      const toDisplay = (rgb: Node<'vec3'>) =>
        renderOutput(vec4(rgb, 1), toneMapping, outputColorSpace)
      let displayScene: any = toDisplay(composited)
      if (resolved && geometryMask) {
        const mask = undergroundAmbianceNode().greaterThan(0).select(0, geometryMask)
        const strength = rcasStrength.mul(mask)
        displayScene = vec4(
          rcasSharpen(
            displayScene.rgb,
            resolved,
            texelSize,
            strength,
            (rgb) => toDisplay(rgb).rgb,
            renderQuality === 'high' ? edgeStrength.mul(mask) : undefined,
          ),
          1,
        )
      }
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
      // A clear overlay still covers the full Retina canvas. Only convert
      // its RGB to display space at pixels that actually contribute.
      const withOverlay = Fn(() => {
        const color = displayScene.rgb.toVar()
        If(overlayColor.a.greaterThan(0), () => {
          const rgb = daylight ? overlayColor.rgb.mul(exposureInverse) : overlayColor.rgb
          color.assign(mix(color, toDisplay(rgb).rgb, overlayColor.a))
        })
        return vec4(color, 1)
      })
      let finalOutput: ReturnType<typeof premultiplyAlpha> | ReturnType<typeof vec4> = withOverlay()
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
      } else if (
        daylight &&
        polish.walkthroughLens &&
        diagnosticAov === null &&
        'isPerspectiveCamera' in camera
      )
        finalOutput = lens.bend(finalOutput) // with its overlay: the rain lies on the scene's depth

      // Low tier: FXAA on the display image (no temporal AA, no MSAA).
      if (fxaaEnabled && diagnosticAov === null) {
        const aa = fxaa(finalOutput)
        // fxaa() already materializes its display-space input in an RTT.
        const input = aa.textureNode as RTTNode
        resources.effects.push(input, aa)
        upscaleInput.current = input
        const color = aa as unknown as Node<'vec4'>
        finalOutput = vec4(rcasSharpen(color.rgb, input, texelSize, rcasStrength), color.a)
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

      const renderPipeline = new RenderPipeline(gpu)
      resources.pipeline = renderPipeline
      // Every branch above ends in display space.
      renderPipeline.outputColorTransform = false
      renderPipeline.outputNode = finalOutput
      invalidate()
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
      disposeRetainedScenePass()
    }
  }, [
    // NOTE: hoverHighlightMode intentionally excluded — the hover style is
    // pushed to uniforms in a separate effect, so a hover must NOT rebuild the
    // whole pipeline. The uniform refs below are stable (useMemo), so they
    // never trigger a rebuild either.
    atmosphere,
    camera,
    invalidate,
    disablePostFx,
    disposePipeline,
    engine,
    disposeRetainedScenePass,
    hoverHiddenColor,
    hoverPulseMix,
    hoverStrength,
    hoverVisibleColor,
    inkEnabled,
    inkOpacity,
    pipelineVersion,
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
    texelSize,
    rcasStrength,
    edgeStrength,
    lens,
    sunView,
    sunWorld,
    outdoors,
    fogEnd,
    exposureInverse,
    // Rebuild only on zero↔non-zero viewport transitions; live resizes are handled in-place by
    // PassNode, RTTNode, TRAANode, GTAONode, BloomNode, and MergedOutlineNode updateBefore().
    hasViewportSize,
    zoneLayers,
    sceneOnlyLayers,
    overlayLayers,
  ])

  useEffect(() => {
    let obsolete = false
    queueMicrotask(() => {
      if (!obsolete) buildPipeline()
    })
    return () => {
      obsolete = true
      disposePipeline()
    }
  }, [buildPipeline, disposePipeline])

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
    const viewerState = useViewer.getState()
    const history = frameHistory.current
    const retained = retainedScenePassRef.current
    // A settled presentation tracks the published document, independent of geometry notifications.
    const content = retained?.sdf?.volume.producer.getSnapshot() ?? viewerState.geometryRevision
    const clip = sectionActive(viewerState) ? sectionSignature(viewerState) : ''
    if (hasPrevCameraRef.current) {
      // This runs before TRAA sets the subpixel camera offset.
      if (isCameraCut(prevCameraWorldRef.current, camera.matrixWorld))
        invalidateHistory(camera, 'cut')
      else if (projectionChanged(history.projection, camera.projectionMatrix))
        invalidateHistory(camera, 'projection')
      else if (history.clip !== clip) invalidateHistory(camera, 'clip')
      else if (history.content !== content) invalidateHistory(camera, 'content')
    }
    history.clip = clip
    history.content = content
    const revision = historyState(camera)?.revision ?? 0
    // r187 restarts TRAA from the current HDR input on a size mismatch.
    if (revision !== history.revision) temporalRef.current?.setSize(1, 1)
    history.revision = revision
    prevCameraWorldRef.current.copy(camera.matrixWorld)
    hasPrevCameraRef.current = true

    const captureActive = engine?.viewRequest?.capture || isCaptureSessionOn() || lod0Locked()
    if (lens.advance(viewerState, camera, delta, captureActive)) invalidate()
    if (captureActive) transition.end()
    if (transition.running) {
      engine?.initialPresentation.startOver()
      if (cameraMoved) transition.move()
    }
    // Dragging can remain latched while the camera is stationary.
    if (retained?.pass.usesFrameHistory) retained.pass.setViewportMotion(cameraMoved, captureActive)
    const input = upscaleInput.current
    const drs = engine?.dynamicResolution
    let scale = 1
    rcasStrength.value = 0
    if (input && retained && drs) {
      // Keep the presentation quad at capped display DPR. Scale only its inputs,
      // so hardware bilinear reconstruction precedes RCAS, even on Retina.
      scale = drs.active && !captureActive ? engine.pixelRatio / drs.displayDpr : 1
      if (input.getResolutionScale() !== scale) {
        input.setResolutionScale(scale)
        setSceneResolution(retained, scale)
        if (temporalRef.current) temporalRef.current.scale = scale
      }
      rcasStrength.value = drs.active && cameraMoved && !captureActive ? drs.rcasStrength : 0
    }
    edgeStrength.value = 0
    if (input && renderQuality === 'high') {
      const dpr = renderer.getPixelRatio() * scale
      edgeStrength.value = dpr <= 1.5 ? 0.66 : cameraMoved ? 0.5 : 0.24
    }
    if (rcasStrength.value > 0 || edgeStrength.value > 0) {
      const buffer = renderer.getDrawingBufferSize(texelSize.value)
      buffer.set(
        1 / Math.max(1, Math.floor(buffer.x * scale)),
        1 / Math.max(1, Math.floor(buffer.y * scale)),
      )
    }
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
    const bgTheme = viewerState.sceneAppearance
    if (bgTheme !== previousTheme.current) {
      previousTheme.current = bgTheme
      const backdrop = backdropColors(bgTheme)
      bgTarget.current.set(backdrop.background)
      bgSkyTarget.current.set(backdrop.sky)
      bgHazeTarget.current.set(backdrop.haze)
      bgSkyDeepTarget.current.set(backdrop.skyDeep)
    }
    const blend = Math.min(delta, 0.1) * 4
    bgCurrent.current.lerp(bgTarget.current, blend)
    bgUniform.current.value.copy(bgCurrent.current)
    bgSkyCurrent.current.lerp(bgSkyTarget.current, blend)
    bgSkyUniform.current.value.copy(bgSkyCurrent.current)
    bgHazeCurrent.current.lerp(bgHazeTarget.current, blend)
    bgHazeUniform.current.value.copy(bgHazeCurrent.current)
    bgSkyDeepCurrent.current.lerp(bgSkyDeepTarget.current, blend)
    bgSkyDeepUniform.current.value.copy(bgSkyDeepCurrent.current)
    if (isDaylight(atmosphere)) {
      if (retained?.pass.compositeFog) {
        sunWorld.value.copy(atmosphere.sunDirection).normalize()
        sunView.value.copy(sunWorld.value).transformDirection(camera.matrixWorldInverse)
        // Clear glass leaves the skyline's depth in the buffer. Keep the distant
        // atmosphere through daylight openings. The aerial pass skips the first 120 m.
        const { room, inside } = daylightRooms.isEnclosedAt(camera.position)
        const seesSky = !inside || (daylightRooms.rooms[room]?.skyVisibility ?? 0) > 0
        outdoors.value = seesSky && earthNow() <= 0 ? 1 : 0
        fogEnd.value = atmosphere.fogEnd
      }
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
    if (inkEnabled) {
      inkOpacity.value = viewerState.inkOpacity ?? 0.5
      const hex = bgCurrent.current.getHex()
      if (lastInkBackground.current !== hex) {
        lastInkBackground.current = hex
        const bgHex = `#${bgCurrent.current.getHexString()}`
        inkColorUniform.current.value.set(edgeColorFor(bgHex))
        inkOpacityScaleUniform.current.value = edgeOpacityScaleFor(bgHex)
      }
    }

    const outliner = viewerState.outliner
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
    // The pipeline of the new tier is built in a moment.
    if (transition.running && !resourcesRef.current?.pipeline && !hasPipelineErrorRef.current)
      return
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
      transition.draw(renderer as unknown as WebGPURenderer, scene, () => pipeline.render())
      retryCountRef.current = 0
    } catch (error) {
      hasPipelineErrorRef.current = true
      transition.end()
      // A thrown draw skips r187's after-render jitter cleanup.
      temporalRef.current?.clearViewOffset()
      // A failed MRT pass may leave its target bound; clear it before the fallback render.
      ;(renderer as any).setRenderTarget?.(null)
      console.error('[viewer/post-processing] Render pass failed.', {
        retryCount: retryCountRef.current,
        rendererCtor: (renderer as any).constructor?.name,
        error,
      })
      disposePipeline()
      // The scene pass may be what failed: the retry builds a fresh one.
      disposeRetainedScenePass()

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
    // r187 adopts the renderer's depth convention on the first draw. TRAA has removed
    // its jitter here, so remember this projection instead of the pre-draw WebGL one.
    frameHistory.current.projection.copy(camera.projectionMatrix)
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
    engine.setRenderPass(
      () => frameSteps.current.drawFrame(),
      () => upscaleInput.current !== null,
    )
    return () => {
      for (const stop of stops) stop()
      engine.setRenderPass(null)
      frameSteps.current.finishFrame()
    }
  }, [engine])

  return null
}

export { renderDirect, SceneTemporal }
export default PostProcessingPasses

/** Whether an easing background colour is still visibly short of its target. */
function colorsApart(
  a: { r: number; g: number; b: number },
  b: { r: number; g: number; b: number },
): boolean {
  return Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b) > 1 / 256
}
