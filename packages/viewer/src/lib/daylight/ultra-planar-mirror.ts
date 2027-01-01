import {
  activeItemAnimationCount,
  sceneRegistry,
  useDrawnOverrides,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import {
  Box3,
  type Camera,
  Color,
  Frustum,
  type Material,
  Matrix3,
  Matrix4,
  type Mesh,
  Object3D,
  Quaternion,
  Vector2,
  Vector3,
} from 'three'
import {
  cameraPosition,
  clamp,
  dot,
  float,
  max,
  mix,
  normalize,
  normalWorldGeometry,
  positionWorld,
  pow,
  reflect,
  reflector,
  screenUV,
  uniform,
  vec2,
  vec3,
} from 'three/tsl'
import { MeshStandardNodeMaterial, type RenderTarget } from 'three/webgpu'
import type { SceneAtmosphereSource } from '../../components/viewer/scene-atmosphere'
import { refreshCompiledSource } from '../../engine/compiler/stand-in'
import useViewer from '../../store/use-viewer'
import { skippedDraws } from '../deferred-programs'
import { requestViewerFrame } from '../frame-demand'
import { scenePassLayers } from '../layers'
import { liveTransformEdits } from '../live-edits'
import { getMaterialTextureVersion, materialTextureLoadState } from '../materials'
import { sectionActive, sectionSignature } from '../section'
import { viewerShadowSignature } from '../xray'
import { DrawnPoses, openingsSwinging } from './opening-swing'
import { probePublication } from './probe-publication'
import {
  captureReflection,
  clipAtMirror,
  insideReflectionCapture,
  shareViewPrograms,
} from './reflection-capture'
import { daylightRooms } from './rooms'
import { getActiveDaylightAtmosphere } from './runtime'
import { paneTintNode } from './sky'
import { isStaticPresentationUltra } from './ultra-csm'
import { windowGainNode } from './window-radiance'

export type AttachedPlanarMirror = {
  material: MeshStandardNodeMaterial
  target: Object3D
  dispose: () => void
}

const MIN_CAPTURE_ROTATION_DOT = Math.cos((6 * Math.PI) / 360)
const DEFAULT_FORWARD = new Vector3(0, 0, 1)
/** Resolution while the picture changes. A mirror at rest is redrawn once in full, then kept. */
const BUSY_SCALE = 0.5

/**
 * Orient a detached mirror plane target from a mirror mesh's world bounds and local front normal.
 * Defaults to local `+Z` (standard wall-mounted mirror glass plane).
 */
function orientMirrorTarget(mesh: Mesh, target: Object3D, worldBox: Box3, localNormal: Vector3) {
  mesh.updateWorldMatrix(true, false)
  worldBox.setFromObject(mesh)
  if (!worldBox.isEmpty()) worldBox.getCenter(target.position)
  else target.position.setFromMatrixPosition(mesh.matrixWorld)

  const worldNormal = localNormal
    .clone()
    .applyNormalMatrix(new Matrix3().getNormalMatrix(mesh.matrixWorld))
  target.quaternion.setFromUnitVectors(DEFAULT_FORWARD, worldNormal)
  target.scale.set(1, 1, 1)
  target.matrix.compose(target.position, target.quaternion, target.scale)
  target.matrixWorld.copy(target.matrix)
}

/**
 * Dedicated planar reflection pass for interior mirrors (`userData.isMirror = true`)
 * on Ultra quality.
 *
 * - Mirrors are frustum-culled and cached while the camera & lighting stay stationary (`0` passes
 *   at rest, `idleFrames = 0`).
 * - Renders only `scenePassLayers` without touching scene environment or room IBL double-counting.
 * - Cleanly disposes its `ReflectorNode` and cloned material on teardown or quality switch.
 */
export function createPlanarMirrorMaterial({
  source,
  mesh,
  localNormal = DEFAULT_FORWARD,
  tint = new Color('#f6f8fa'),
  reflectivity = 0.94,
  maxResolutionScale = 1,
  updateStride = 1,
  updatePhase = 0,
  soften = 0,
}: {
  source: Material
  mesh: Mesh
  localNormal?: Vector3
  tint?: Color
  reflectivity?: number
  maxResolutionScale?: number
  /** Mirrors that are always in motion take turns: one frame in `updateStride` is this one's. */
  updateStride?: number
  updatePhase?: number
  /** Sub-texel tent softening radius (in mirror texels) to smooth low-res mirrors (0 = off). */
  soften?: number
}): AttachedPlanarMirror {
  const target = new Object3D()
  target.name = 'ultra-planar-mirror-plane'
  target.matrixAutoUpdate = false
  const worldBox = new Box3()
  const normalVec = localNormal.clone().normalize()
  orientMirrorTarget(mesh, target, worldBox, normalVec)

  const refl = reflector({
    target,
    resolutionScale: 1,
    samples: 0,
    bounces: false,
    generateMipmaps: false,
  })

  const baseReflector = refl.reflector as unknown as {
    resolutionScale: number
    updateBefore: (frame: any) => unknown
    getVirtualCamera: (camera: any) => Camera
    renderTargets: Map<unknown, RenderTarget>
  }
  const origUpdateBefore = baseReflector.updateBefore
  const prevClearColor = new Color()
  const allowedLayersMask = scenePassLayers().mask
  const frustum = new Frustum()
  const viewProjection = new Matrix4()
  const eye = new Vector3()
  const mirrorNormal = new Vector3()
  const toEye = new Vector3()
  const drawSize = new Vector2()
  const blurStep = soften > 0 ? uniform(new Vector2(0.0025 * soften, 0.0025 * soften)) : null
  const captureView = new Matrix4()
  const captureEye = new Vector3()
  const captureRotation = new Quaternion()
  const eyeRotation = new Quaternion()
  const previousView = new Matrix4()
  const boundsMatrix = mesh.matrixWorld.clone()
  let boundsGeometry = mesh.geometry
  let lastCamera: Camera | null = null
  let lastCaptureFrame = -1
  let capturedCamera: Camera | null = null
  let capturedExposure = 0
  let capturedInputs: unknown[] = []
  const drawnPoses = new DrawnPoses()
  let capturedRoomVersion = -1
  let capturedScale = 1
  let loggedError = false

  baseReflector.updateBefore = function (frame: any) {
    // `false` leaves the node due, so its turn in the main view still comes this frame.
    if (insideReflectionCapture()) return false
    const { renderer, camera } = frame
    const viewer = useViewer.getState()
    if (disposed || !isStaticPresentationUltra(viewer)) return

    refreshCompiledSource(mesh)
    mesh.updateWorldMatrix(true, false)
    if (boundsGeometry !== mesh.geometry || !boundsMatrix.equals(mesh.matrixWorld)) {
      capturedCamera = null
      boundsGeometry = mesh.geometry
      boundsMatrix.copy(mesh.matrixWorld)
      orientMirrorTarget(mesh, target, worldBox, normalVec)
    }

    // Backface + frustum cull: skip mirror pass completely when behind or off-screen.
    eye.setFromMatrixPosition(camera.matrixWorld)
    mirrorNormal.copy(DEFAULT_FORWARD).applyQuaternion(target.quaternion)
    toEye.subVectors(eye, target.position)
    if (toEye.dot(mirrorNormal) <= 0.01) {
      capturedCamera = null
      return
    }
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    frustum.setFromProjectionMatrix(viewProjection, camera.coordinateSystem, camera.reversedDepth)
    if (!worldBox.isEmpty() && !frustum.intersectsBox(worldBox)) {
      capturedCamera = null
      return
    }

    const moving = camera === lastCamera && !previousView.equals(camera.matrixWorld)
    previousView.copy(camera.matrixWorld)
    lastCamera = camera
    const live = liveTransformEdits() > 0 || useDrawnOverrides.getState().overrides.size > 0
    const interaction = useInteractive.getState()
    const animated = activeItemAnimationCount() > 0 || openingsSwinging(interaction)
    const scale = Math.min(maxResolutionScale, moving || live || animated ? BUSY_SCALE : 1)
    renderer.getDrawingBufferSize(drawSize)
    const inputs = [
      useScene.getState().nodes,
      sceneRegistry.revision,
      getMaterialTextureVersion(),
      // An image map sits in its slot, drawn as black, until its pixels land.
      materialTextureLoadState().pending,
      camera.zoom,
      camera.left,
      camera.right,
      camera.top,
      camera.bottom,
      camera.filmOffset,
      camera.fov,
      camera.aspect,
      camera.near,
      camera.far,
      drawSize.x,
      drawSize.y,
      sectionActive(viewer) ? sectionSignature(viewer) : '',
      viewerShadowSignature(viewer),
      daylightRooms.lightingRevision,
      daylightRooms.skyVersion,
      interaction.lampDefault,
      interaction.items,
      viewer.weather,
      viewer.timeOfDay,
      viewer.timeOfDayMinutes,
      ...probePublication(renderer),
    ]
    if (
      !live &&
      camera === capturedCamera &&
      Math.abs(renderer.toneMappingExposure - capturedExposure) <= 0.001 * capturedExposure &&
      // While a new room bake fades in, wait: one pass once it has settled.
      (capturedRoomVersion === daylightRooms.dataVersion || daylightRooms.gi.blend.value < 1) &&
      drawnPoses.current(interaction, viewer.geometryRevision) &&
      inputs.every((value, i) => value === capturedInputs[i])
    ) {
      const age = frame.frameId - lastCaptureFrame
      if (captureView.equals(camera.matrixWorld)) {
        if (animated ? age < 5 : capturedScale >= scale) return
      } else if (moving && age > 0 && age < 3) {
        camera.getWorldQuaternion(eyeRotation)
        if (
          eye.distanceToSquared(captureEye) < 0.04 &&
          Math.abs(eyeRotation.dot(captureRotation)) > MIN_CAPTURE_ROTATION_DOT
        )
          return
      }
    }

    if (frame.frameId % updateStride !== updatePhase) {
      requestViewerFrame('planar-mirror')
      return
    }

    capturedCamera = null
    const virtualCamera = baseReflector.getVirtualCamera(camera)
    const outputs = shareViewPrograms(baseReflector, virtualCamera, renderer)
    const prevLayerMask = virtualCamera.layers.mask
    virtualCamera.layers.mask = allowedLayersMask
    renderer.getClearColor(prevClearColor)
    const prevClearAlpha = renderer.getClearAlpha()
    // Transparent, so the material can tell where nothing was drawn and show the sky there.
    renderer.setClearColor(0x000000, 0)
    baseReflector.resolutionScale = scale
    if (blurStep) {
      const mw = Math.max(1, drawSize.x * scale)
      const mh = Math.max(1, drawSize.y * scale)
      blurStep.value.set(soften / mw, soften / mh)
    }

    // The mirror stays out of its own reflection. A compiled one is drawn by its page, not by
    // `mesh`, so its material hides too.
    const prevVisible = mesh.visible
    mesh.visible = false
    clone.visible = false
    const origRender = renderer.render
    let renderError: unknown = null
    renderer.render = function (renderScene: any, renderCamera: any) {
      try {
        renderer.setMRT(outputs)
        clipAtMirror(renderCamera, camera, target)
        const skipped = skippedDraws()
        const rendered = origRender.call(this, renderScene, renderCamera)
        lastCaptureFrame = frame.frameId
        capturedScale = scale
        // The frame that finds the eye at rest draws the sharp picture.
        if (moving) requestViewerFrame('planar-mirror')
        if (!live && skipped === skippedDraws()) {
          capturedCamera = camera
          captureView.copy(camera.matrixWorld)
          captureEye.copy(eye)
          camera.getWorldQuaternion(captureRotation)
          capturedExposure = renderer.toneMappingExposure
          capturedInputs = inputs
          drawnPoses.take(interaction, viewer.geometryRevision)
          capturedRoomVersion = daylightRooms.gi.blend.value < 1 ? -1 : daylightRooms.dataVersion
        }
        return rendered
      } catch (err) {
        renderError = err
      }
    }
    try {
      const result = captureReflection(renderer, () => origUpdateBefore.call(this, frame))
      if (renderError !== null && !loggedError) {
        loggedError = true
        console.error('[viewer/ultra-planar-mirror] reflection render failed:', renderError)
      }
      return result
    } finally {
      mesh.visible = prevVisible
      clone.visible = true
      renderer.render = origRender
      virtualCamera.layers.mask = prevLayerMask
      renderer.setClearColor(prevClearColor, prevClearAlpha)
    }
  }

  const clone = new MeshStandardNodeMaterial({
    name: `${source.name || 'mirror'}_UltraPlanarMirror`,
    color: new Color(0x080a0c),
    roughness: 0.02,
    metalness: 0.05,
    envMapIntensity: 0,
  })
  clone.userData = {
    ...source.userData,
    isMirror: true,
    isPlanarMirror: true,
    noRooms: true,
  }
  const uvMin = vec2(0.002, 0.002)
  const uvMax = vec2(0.998, 0.998)
  const baseUV = clamp(screenUV.flipX(), uvMin, uvMax)
  refl.uvNode = baseUV

  const sampled = blurStep
    ? refl
        .mul(0.36)
        .add(refl.sample(clamp(baseUV.add(vec2(blurStep.x, blurStep.y)), uvMin, uvMax)).mul(0.16))
        .add(
          refl
            .sample(clamp(baseUV.add(vec2(blurStep.x.negate(), blurStep.y)), uvMin, uvMax))
            .mul(0.16),
        )
        .add(
          refl
            .sample(clamp(baseUV.add(vec2(blurStep.x, blurStep.y.negate())), uvMin, uvMax))
            .mul(0.16),
        )
        .add(
          refl
            .sample(clamp(baseUV.add(vec2(blurStep.x.negate(), blurStep.y.negate())), uvMin, uvMax))
            .mul(0.16),
        )
    : refl

  const V = normalize(cameraPosition.sub(positionWorld))
  const N = normalize(normalWorldGeometry)
  const ndotv = max(dot(N, V), 0)
  const fresnel = clamp(
    float(reflectivity).add(pow(ndotv.oneMinus(), 5).mul(1 - reflectivity)),
    0,
    0.99,
  )
  const mirrorTint = vec3(tint.r, tint.g, tint.b)
  const atmosphere = getActiveDaylightAtmosphere() as Partial<SceneAtmosphereSource> | null
  const sky = atmosphere?.reflectionRadiance?.(reflect(V.negate(), N))
  const window = windowGainNode().mul(paneTintNode())
  const reflected = sky ? sampled.rgb.add(sky.mul(window).mul(sampled.a.oneMinus())) : sampled.rgb
  clone.emissiveNode = mix(vec3(0.02), reflected.mul(mirrorTint), fresnel)
  clone.needsUpdate = true

  let disposed = false
  return {
    material: clone,
    target,
    dispose() {
      if (disposed) return
      disposed = true
      refl.dispose()
      clone.dispose()
    },
  }
}
