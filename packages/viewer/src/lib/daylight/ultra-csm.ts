import {
  Box3,
  type Camera,
  type DirectionalLight,
  Group,
  type PerspectiveCamera,
  type Vector2,
  Vector3,
  Vector4,
  WebGLCoordinateSystem,
} from 'three'
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js'
import { Fn, If, positionView, renderGroup, uniform, vec4, velocity } from 'three/tsl'
import type { Node, NodeBuilder, NodeFrame, ShadowNode } from 'three/webgpu'
import { isCameraMoving } from '../../engine/view-motion'
import type { RenderContext, RenderQuality } from '../../store/use-viewer'
import { requestViewerFrame } from '../frame-demand'
import { SHADOW_ONLY_LAYER } from '../layers'
import { recordExternalShadowRender, shadowChangeVersions } from '../shadow-cache'
import type { ShadowCascades } from '../shadow-cascades'
import { isDerivedGeometryChange } from '../shadow-urgency'
import { drawDepthOnly } from './depth-only-shadow'
import { setShadowJitterPhase } from './shadow-pcss'
import {
  fitFollower,
  lightMarginFor,
  mapCovers,
  placeOnSunFit,
  reachTowardsSun,
  readSunFit,
  sameSunFit,
  splitUltraCascades,
  ULTRA_CSM_CASCADES,
  ULTRA_CSM_LIGHT_MARGIN,
  ULTRA_CSM_MAP_SIZE,
  ULTRA_CSM_MAX_FAR,
  ULTRA_CSM_WORLD_CASCADE,
} from './ultra-csm-fit'

export {
  ULTRA_CSM_CASCADES,
  ULTRA_CSM_LIGHT_MARGIN,
  ULTRA_CSM_MAP_SIZE,
  ULTRA_CSM_MAX_FAR,
  ULTRA_CSM_SPLITS_M,
  ULTRA_CSM_WORLD_CASCADE,
} from './ultra-csm-fit'

/** Both walking and drone flight set walkthroughMode. The movement preference alone can be stale. */
export function isStaticPresentationUltra(
  state: {
    renderQuality: RenderQuality
    renderContext: RenderContext
    walkthroughMode: boolean
    ultraSupported?: boolean
  },
  search = globalThis.window?.location?.search ?? '',
) {
  return (
    state.renderQuality === 'ultra' &&
    // A host may set the tier itself.
    state.ultraSupported !== false &&
    (state.renderContext === 'viewer' ||
      state.walkthroughMode ||
      (search.includes('ultraEditor') && new URLSearchParams(search).get('ultraEditor') === '1'))
  )
}

/** Bounded Eevee-style jittered shadow burst after camera/sun/edit motion, then frozen at rest. */
export const ULTRA_JITTER_BURST_FRAMES = 10

// Per eye-following cascade: translation hysteresis (m), so micro-jitter never thrashes the maps.
const CASCADE_POS_HYSTERESIS_M = [0.22, 1.8] as const
// Per eye-following cascade: look direction threshold (~0.45 deg / 1.4 deg).
const CASCADE_DIR_DOT_THRESHOLD = [
  Math.cos((0.45 * Math.PI) / 180),
  Math.cos((1.4 * Math.PI) / 180),
] as const
// How much wider a map drawn in motion is, so that it lasts until the view has left it. The near one
// doubles its slack, up to the limit, while the view outruns it.
const MOTION_SLACK = 0.25
const MAX_MOTION_SLACK = [1, 0.25] as const
const OUTRUN_FRAMES = 8
/** The moon shines at 0.18 at most. So dim a key has its softest shadows: the world map is enough. */
const DIM_KEY_INTENSITY = 0.2

// Low-discrepancy golden-ratio sequence for temporally accumulated jittered soft shadows.
const GOLDEN_PHASE = 0.61803398875

type SunShadow = DirectionalLight['shadow'] & { shadowNode?: unknown }

/** The split needs a perspective depth. Orthographic views keep the sun's single fitted map. */
export function supportsUltraCsm(camera: Camera, renderer: unknown) {
  const { backend } = (renderer ?? {}) as { backend?: { isWebGPUBackend?: boolean } }
  return 'isPerspectiveCamera' in camera && backend?.isWebGPUBackend === true
}

/** Gives the sun its cascades. The returned function gives it back its own map. */
export function attachUltraCsm(sun: DirectionalLight, camera: Camera) {
  const node = new UltraCsmShadowNode(sun, camera)
  const shadow = sun.shadow as SunShadow
  shadow.shadowNode = node
  const detach = () => {
    if (shadow.shadowNode === node) shadow.shadowNode = undefined
    // r187 keeps one light node per light, with the compiled shadow inside. Only the light's own
    // `dispose` event clears it. A replacement would otherwise never be compiled, and the scene
    // would keep updating the disposed cascades.
    sun.dispatchEvent({ type: 'dispose' })
    node.dispose()
  }
  return { node, detach }
}

export type UltraCsmSyncInputs = {
  geometryRevision: number
  shadowSignature: string
  /** Only without the engine's scene walk, which reports caster changes to `needsRender`. */
  casterVersion?: number
  sunDirection: Vector3
  shadowRadius: number
  /** World box of the building. Extends every cascade's reach towards the sun. */
  bounds?: Box3
}

// These r187 addon hooks are present at runtime but absent from @types/three.
type CsmContext = {
  camera: Camera
  renderer: { coordinateSystem: number; reversedDepthBuffer: boolean }
}
const R187Csm = CSMShadowNode as unknown as new (
  ...args: ConstructorParameters<typeof CSMShadowNode>
) => CSMShadowNode & {
  _init(context: CsmContext): void
  _setupFade(): Node
  setupShadowPosition(builder: NodeBuilder): void
  _cascades: Vector2[]
  _shadowNodes: (ShadowNode & { shadowMap: DirectionalLight['shadow']['map'] })[]
}

/** What a cascade's map was drawn from. */
type Drawn = {
  map: unknown
  content: number
  radius: number
  /** The sun's own fit. World cascade only. */
  fit: number[]
  // Eye-following cascades only.
  sun: Vector3
  eye: Vector3
  forward: Vector3
  up: Vector3
  lens: string
  margin: number
  slack: number
  frame: number
}

/**
 * Stationary-safe Cascaded Shadow Maps for Ultra daylight:
 * - Cascade 0 (`0–42 m`, 2048²) anchors umbrellas, loungers, pergolas, palms & interior mullions.
 * - Cascade 1 (`42–130 m`, 2048²) covers terraces and mid-ground facades.
 * - The world cascade copies the sun's own fit (`fitShadowToBounds`), so it holds every shadow of
 *   the building and never redraws for the camera. It also serves every other camera: probe
 *   faces, mirrors and captures, whose depth says nothing about the eye's cascades.
 * - `autoUpdate = false` on every cascade: `Shd = 0` and `idleFrames = 0` at rest.
 * - A map holds world positions, so a moving view keeps the maps that still cover it. What it left
 *   behind (a sharper fit, a derived change) is drawn once it rests. Edits and the sun never wait.
 * - Under the moon the world cascade serves the eye too, so motion draws nothing. A dark key draws
 *   nothing at all.
 * - Bounded 10-frame jittered PCSS phase burst after motion/edits for smooth temporal integration,
 *   frozen cleanly at phase 0 once settled.
 * - The maps are depth only: no filter reads the colour of a shadow map.
 * - Full cascade ShadowNode + LightShadow disposal on teardown (prevents r187 CSM leak).
 */
export class UltraCsmShadowNode extends R187Csm implements ShadowCascades {
  declare light: DirectionalLight
  declare lights: DirectionalLight[]
  private mainCamera: Camera | null = null
  private disposed = false
  private initialized = false
  private syncedSignature?: string
  private syncedGeometry?: number
  private seenRequests = { any: 0, urgent: 0, far: 0 }
  /** Counts the changes of the casters, and holds the count at the last one that cannot wait. */
  private content = 1
  private urgentContent = 1
  /** The same for the cascades past the nearest: a car on the move is too small to be seen in them. */
  private farContent = 1
  private readonly syncedSun = new Vector3(0, 1, 0)
  private readonly syncedBounds = new Box3()
  private syncedRadius = 2
  private lastProjKey = ''
  private burstRemaining = 0
  private burstStep = 0
  /** Cascades the next beauty render draws. */
  private readonly stale = Array.from({ length: ULTRA_CSM_CASCADES }, () => true)
  /** Empty for a cascade whose map shows nothing usable. */
  private readonly drawn: (Drawn | undefined)[] = []
  /** Half the width of each slice, whatever its direction. */
  private readonly halfWidths: number[] = []
  private worldFit: number[] = []
  /** How far the building reaches towards the sun. */
  private boundsTop = -Infinity
  private wasMoving = false
  private frames = 0
  /** Holds the cascade lights outside the scene: they are neither content nor topology. */
  private readonly rig = new Group()
  /** `(start, 1 / width)` in metres of the two crossfades. */
  private readonly fadeRange = new Vector4()
  private readonly curUp = new Vector3()
  private readonly curEye = new Vector3()
  private readonly curFwd = new Vector3()
  private readonly curSun = new Vector3()

  constructor(light: DirectionalLight, mainCamera?: Camera) {
    super(light, {
      cascades: ULTRA_CSM_CASCADES,
      maxFar: ULTRA_CSM_MAX_FAR,
      lightMargin: ULTRA_CSM_LIGHT_MARGIN,
      mode: 'custom',
      customSplitsCallback: splitUltraCascades,
    })
    this.fade = true
    this.mainCamera = mainCamera ?? null
  }

  setMainCamera(camera: Camera | null) {
    this.mainCamera = camera
  }

  syncInputs(inputs: UltraCsmSyncInputs) {
    const { geometryRevision } = inputs
    const signature = `${inputs.shadowSignature}:${inputs.casterVersion ?? ''}`
    if (signature !== this.syncedSignature || geometryRevision !== this.syncedGeometry) {
      const derived =
        signature === this.syncedSignature &&
        isDerivedGeometryChange(this.syncedGeometry, geometryRevision)
      this.changeContent(!derived)
      this.syncedSignature = signature
      this.syncedGeometry = geometryRevision
    }
    this.syncedSun.copy(inputs.sunDirection).normalize()
    this.syncedRadius = inputs.shadowRadius
    if (inputs.bounds) this.syncedBounds.copy(inputs.bounds)
  }

  private changeContent(urgent: boolean, far = urgent) {
    this.content++
    if (urgent) this.urgentContent = this.content
    if (far) this.farContent = this.content
  }

  /** Trigger a bounded jittered-shadow convergence burst (called on edits/camera/sun change). */
  triggerJitterBurst() {
    this.burstRemaining = ULTRA_JITTER_BURST_FRAMES
    this.burstStep = 0
  }

  get remainingJitterFrames() {
    return this.burstRemaining
  }

  override _init(ctx: CsmContext) {
    if (this.initialized || this.disposed) return
    const initCamera = this.mainCamera ?? ctx.camera
    super._init({ ...ctx, camera: initCamera })
    const parentShadow = this.light.shadow as DirectionalLight['shadow'] & { filterNode?: unknown }
    for (let i = 0; i < this.lights.length; i++) {
      const light = this.lights[i]!
      this.rig.add(light.target, light)
      const lShadow = light.shadow as DirectionalLight['shadow'] & { filterNode?: unknown }
      lShadow.mapSize.set(ULTRA_CSM_MAP_SIZE, ULTRA_CSM_MAP_SIZE)
      lShadow.autoUpdate = false
      lShadow.needsUpdate = true
      lShadow.radius = this.syncedRadius
      lShadow.intensity = parentShadow.intensity
      // r187 LightShadow.copy() omits filterNode; propagate contactShadowFilter explicitly.
      if (parentShadow.filterNode !== undefined) lShadow.filterNode = parentShadow.filterNode
      lShadow.camera.layers.enable(SHADOW_ONLY_LAYER)
      drawDepthOnly(this._shadowNodes[i]!)
    }
    this.initialized = true
    this.triggerJitterBurst()
  }

  /** Whether the eye reads the maps that follow it. A key below the horizon has no use for them. */
  private get followsEye() {
    const { intensity, position, target } = this.light
    return intensity > DIM_KEY_INTENSITY && position.y > target.position.y
  }

  /** r187 picks cascades from the rendering camera's own depth, which only suits the main view. */
  override _setupFade() {
    const range = uniform(this.fadeRange).setGroup(renderGroup)
    const eye = uniform(1)
      .setName('csmMainView')
      .setGroup(renderGroup)
      .onRenderUpdate(({ camera }: NodeFrame) =>
        this.followsEye && (!this.mainCamera || camera === this.mainCamera) ? 1 : 0,
      )
    const depth = positionView.z.negate()
    const past0 = depth.sub(range.x).mul(range.y).saturate()
    const past1 = depth.sub(range.z).mul(range.w).saturate()
    return Fn((builder: NodeBuilder) => {
      this.setupShadowPosition(builder)
      const shade = vec4(1).toVar('shadowValue')
      const near = eye.mul(past0.oneMinus()).toVar()
      const mid = eye.mul(past0).mul(past1.oneMinus()).toVar()
      const weights = [near, mid, near.add(mid).oneMinus().toVar()]
      weights.forEach((weight, i) => {
        If(weight.greaterThan(1e-4), () => {
          const lit = this._shadowNodes[i] as unknown as Node<'vec4'>
          shade.subAssign(lit.oneMinus().mul(weight))
        })
      })
      return shade
    })() as unknown as Node
  }

  override updateFrustums() {
    const camera = this.camera as PerspectiveCamera
    const main = this.mainFrustum
    if (!camera || !main || this.disposed) return
    const { near } = camera
    const far = Math.min(camera.far, this.maxFar)
    if (far <= near) return
    this.breaks.length = 0
    this.customSplitsCallback(this.cascades, near, far, this.breaks)
    // Fit the unjittered lens without modifying the projection during a render.
    main.zNear = camera.reversedDepth
      ? 1
      : camera.coordinateSystem === WebGLCoordinateSystem
        ? -1
        : 0
    main.zFar = camera.reversedDepth ? 0 : 1
    main.setFromProjectionMatrix(velocity.projectionMatrix ?? camera.projectionMatrix, far)
    // r187 places a light for each frustum here. The world cascade follows the sun's fit instead.
    main.split(this.breaks.slice(0, ULTRA_CSM_WORLD_CASCADE), this.frustums)
    let start = 0
    for (let i = 0; i < ULTRA_CSM_WORLD_CASCADE; i++) {
      const end = (this.breaks[i]! * far - near) / (far - near)
      this._cascades[i]!.set(start, end)
      // The crossfade is 0.25 * edge² wide and centred on the edge. Both halves must be covered.
      const lo = Math.max(0, start - 0.125 * start ** 2)
      const hi = Math.min(1, end + 0.125 * end ** 2)
      const corners = this.frustums[i]!.vertices
      for (let j = 0; j < 4; j++) {
        const a = main.vertices.near[j]!
        const b = main.vertices.far[j]!
        corners.near[j]!.lerpVectors(a, b, lo)
        corners.far[j]!.lerpVectors(a, b, hi)
      }
      const width = 0.25 * end ** 2 * (far - near)
      const from = near + end * (far - near) - width / 2
      if (i === 0) Object.assign(this.fadeRange, { x: from, y: 1 / width })
      else Object.assign(this.fadeRange, { z: from, w: 1 / width })
      const points = [...corners.near, ...corners.far]
      let diameter = 0
      for (const a of points) {
        for (const b of points) diameter = Math.max(diameter, a.distanceTo(b))
      }
      // r187 snaps down by up to one texel. Pad for both that and cached camera motion.
      const radius = Math.max(...points.map((v) => v.length()))
      const motion =
        CASCADE_POS_HYSTERESIS_M[i]! + radius * Math.sqrt(2 * (1 - CASCADE_DIR_DOT_THRESHOLD[i]!))
      this.halfWidths[i] = (diameter / 2 + motion) / (1 - 2 / ULTRA_CSM_MAP_SIZE)
      start = end
    }
    this._cascades[ULTRA_CSM_WORLD_CASCADE]!.set(start, 1)
  }

  private slackFor(i: number) {
    const last = this.drawn[i]
    if (i === ULTRA_CSM_WORLD_CASCADE || !isCameraMoving()) return 0
    const outrun = last && last.slack > 0 && this.frames - last.frame < OUTRUN_FRAMES
    return outrun ? Math.min(MAX_MOTION_SLACK[i]!, last.slack * 2) : MOTION_SLACK
  }

  /** Finds the cascades to draw now. Those that can wait for a still view ask for its frames. */
  private refresh(camera: PerspectiveCamera) {
    this.camera = camera
    camera.getWorldPosition(this.curEye)
    camera.getWorldDirection(this.curFwd)
    this.curUp.setFromMatrixColumn(camera.matrixWorld, 1).normalize()
    this.curSun.subVectors(this.light.target.position, this.light.position)
    if (this.curSun.lengthSq() > 1e-8) this.curSun.normalize()
    else this.curSun.copy(this.syncedSun).negate()

    const lens = velocity.projectionMatrix ?? camera.projectionMatrix
    const projKey = `${camera.near}:${Math.min(camera.far, this.maxFar)}:${lens.elements.join(',')}`
    if (projKey !== this.lastProjKey) this.updateFrustums()
    this.lastProjKey = projKey
    this.boundsTop = this.syncedBounds.isEmpty()
      ? -Infinity
      : reachTowardsSun(this.syncedBounds, this.curSun)
    this.lightMargin = lightMarginFor(
      this.lightMargin,
      this.frustums,
      camera,
      this.curSun,
      this.boundsTop,
    )
    const requests = shadowChangeVersions()
    if (requests.any !== this.seenRequests.any)
      this.changeContent(
        requests.urgent !== this.seenRequests.urgent,
        requests.far !== this.seenRequests.far,
      )
    this.seenRequests = requests
    this.worldFit = readSunFit(this.light)

    const moving = isCameraMoving()
    let waiting = false
    for (let i = 0; i < this.lights.length; i++) {
      const follower = i !== ULTRA_CSM_WORLD_CASCADE
      const { shadow } = this.lights[i]!
      const drawn = this.drawn[i]
      if (follower && !this.followsEye) {
        // Nothing reads this map. It has to be drawn before anything does again.
        shadow.needsUpdate = false
        this.drawn[i] = undefined
        this.stale[i] = false
        continue
      }
      // r187 replaces the map when it recompiles the shadow. The new one starts out blank.
      const wrong =
        !drawn ||
        shadow.needsUpdate ||
        drawn.map !== (shadow.map ?? null) ||
        drawn.content < (i === 0 ? this.urgentContent : this.farContent) ||
        Math.abs(drawn.radius - this.syncedRadius) > 5e-3 ||
        (follower
          ? drawn.sun.distanceToSquared(this.curSun) > 1e-8
          : !sameSunFit(this.worldFit, drawn.fit))
      const late = !wrong && (drawn.content < this.content || (follower && this.leftPose(i, drawn)))
      this.stale[i] =
        wrong ||
        (late && !moving) ||
        (follower &&
          moving &&
          !mapCovers(this.lights[i]!, this.frustums[i]!, camera, this.curSun, this.boundsTop))
      waiting ||= moving && (late || (follower && this.stale[i]!))
    }
    // On demand, the view's last moving frame would otherwise be the last frame drawn.
    if (waiting) requestViewerFrame('shadow-deferred')
    return this.stale.includes(true)
  }

  /** Whether a still view deserves a new, tight map. */
  private leftPose(i: number, { eye, forward, up, lens, margin, slack }: Drawn) {
    const reach = CASCADE_POS_HYSTERESIS_M[i]!
    const dirDot = CASCADE_DIR_DOT_THRESHOLD[i]!
    return (
      slack > 0 ||
      lens !== this.lastProjKey ||
      margin !== this.lightMargin ||
      eye.distanceToSquared(this.curEye) > reach * reach ||
      forward.dot(this.curFwd) < dirDot ||
      up.dot(this.curUp) < dirDot
    )
  }

  private perspectiveView() {
    const camera = (this.mainCamera ?? this.camera) as PerspectiveCamera | null
    return camera?.isPerspectiveCamera ? camera : null
  }

  /** Whether the next beauty render redraws a cascade. The scene walk opens its shadow gates for it. */
  needsRender(sceneChanged = false) {
    if (this.disposed) return false
    if (sceneChanged) this.changeContent(true)
    if (this.light.intensity <= 0) return false
    if (!this.initialized) return true
    const camera = this.perspectiveView()
    if (!camera) return this.lights.some((light) => light.shadow.needsUpdate)
    return this.refresh(camera)
  }

  override updateBefore(frame: NodeFrame): undefined {
    if (this.disposed || !this.initialized) return
    // Probe faces, mirrors and captures read the world cascade as it stands.
    const view = this.mainCamera ?? this.camera
    if (!view || (frame.camera && frame.camera !== view)) return
    // r187 draws no shadow map while precompiling. Submitting now would lose the redraw.
    const { _precompilationState } = (frame.renderer ?? {}) as { _precompilationState?: unknown }
    if (_precompilationState) return
    const camera = this.perspectiveView()
    if (!camera) {
      setShadowJitterPhase(0)
      return
    }

    this.frames++
    if (this.light.intensity <= 0) {
      this.lights.forEach(({ shadow }, i) => {
        if (shadow.needsUpdate) this.drawn[i] = undefined
        shadow.needsUpdate = false
      })
    } else if (this.refresh(camera)) {
      const slacks = this.lights.map((_, i) => this.slackFor(i))
      for (let i = 0; i < ULTRA_CSM_WORLD_CASCADE; i++)
        if (this.stale[i])
          fitFollower(this.lights[i]!, i, this.halfWidths[i]!, slacks[i]!, this.lightMargin)
      // Position the eye's cascades and snap them to their texel grid.
      super.updateBefore(frame)
      if (this.stale[ULTRA_CSM_WORLD_CASCADE])
        placeOnSunFit(this.light, this.lights[ULTRA_CSM_WORLD_CASCADE]!)
      let renderedCount = 0
      for (let i = 0; i < this.lights.length; i++) {
        const light = this.lights[i]!
        const { shadow } = light
        shadow.radius = this.syncedRadius
        shadow.intensity = this.light.shadow.intensity
        if (!this.stale[i]) continue
        this.stale[i] = false
        shadow.needsUpdate = true
        // As r187 will, right before it draws. `covers` reads the matrix until the next draw.
        shadow.updateMatrices(light)
        this.drawn[i] = {
          map: shadow.map ?? null,
          content: this.content,
          radius: this.syncedRadius,
          fit: this.worldFit,
          sun: this.curSun.clone(),
          eye: this.curEye.clone(),
          forward: this.curFwd.clone(),
          up: this.curUp.clone(),
          lens: this.lastProjKey,
          margin: this.lightMargin,
          slack: slacks[i]!,
          frame: this.frames,
        }
        renderedCount++
      }
      recordExternalShadowRender('UltraCSM', renderedCount)
      this.triggerJitterBurst()
    }

    // A view that comes to rest resolves its shadows again, also from maps it did not redraw.
    if (this.wasMoving && !isCameraMoving()) this.triggerJitterBurst()
    this.wasMoving = isCameraMoving()

    // Advance bounded jittered PCSS phase during burst, then freeze cleanly at 0 when settled.
    if (this.burstRemaining > 0) {
      this.burstStep++
      this.burstRemaining--
      setShadowJitterPhase((this.burstStep * GOLDEN_PHASE) % 1)
    } else {
      setShadowJitterPhase(0)
    }
  }

  override dispose() {
    if (this.disposed) return
    this.disposed = true
    setShadowJitterPhase(0)
    for (let i = 0; i < this._shadowNodes.length; i++) {
      const node = this._shadowNodes[i]!
      const shadow = this.lights[i]!.shadow
      // ShadowNode owns the same target as LightShadow.map in r187. Dispose it once.
      if (shadow.map === node.shadowMap) shadow.map = null
      shadow.needsUpdate = false
      node.dispose()
      shadow.dispose()
    }
    this._shadowNodes.length = 0
    this._cascades.length = 0
    this.frustums.length = 0
    this.mainCamera = null
    // Keep `camera`: r187 reads `camera.near` through draws compiled before the replacement.
    super.dispose()
    this.lights.length = 0
  }
}
