import {
  activeItemAnimationCount,
  sceneRegistry,
  useDrawnOverrides,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import {
  BackSide,
  Box3,
  type Camera,
  Color,
  DoubleSide,
  FrontSide,
  Frustum,
  type Material,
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
  cos,
  dot,
  float,
  frontFacing,
  materialColor,
  materialOpacity,
  max,
  mix,
  normalize,
  normalWorldGeometry,
  positionWorld,
  pow,
  reflect,
  reflector,
  refract,
  screenUV,
  select,
  sin,
  smoothstep,
  time,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import { MeshStandardNodeMaterial, type Node, type RenderTarget } from 'three/webgpu'
import type { SceneAtmosphereSource } from '../../components/viewer/scene-atmosphere'
import useViewer, { type RenderQuality } from '../../store/use-viewer'
import { skippedDraws } from '../deferred-programs'
import { getLayoutRevision } from '../layer-pass'
import { scenePassLayers } from '../layers'
import { liveTransformEdits } from '../live-edits'
import { ambianceNow, earthNow } from '../underground-ambiance'
import { viewerShadowSignature } from '../xray'
import { DrawnPoses, openingsSwinging } from './opening-swing'
import {
  captureReflection,
  clipAtMirror,
  insideReflectionCapture,
  shareViewPrograms,
} from './reflection-capture'
import { daylightRooms } from './rooms'
import { getActiveDaylightAtmosphere } from './runtime'
import {
  registerWaterBody,
  surfaceFromBelow,
  underwaterFactorNode,
  WaterBody,
} from './underwater-volume'
import { waterCaustics } from './water-caustics'

export type AttachedWaterReflector = {
  material: MeshStandardNodeMaterial
  target: Object3D
  dispose: () => void
}

// Limit latency on a camera cut. Gentle motion can share a capture for four frames.
const MIN_CAPTURE_ROTATION_DOT = Math.cos((8 * Math.PI) / 360)
const WORLD_UP_PLANE_QUAT = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2)

function cloneToStandardNodeMaterial(source: Material): MeshStandardNodeMaterial {
  if ((source as { isMeshStandardNodeMaterial?: boolean }).isMeshStandardNodeMaterial) {
    return (source as MeshStandardNodeMaterial).clone()
  }
  const src = source as Material & {
    color?: Color
    roughness?: number
    metalness?: number
    map?: any
    normalMap?: any
    roughnessMap?: any
  }
  return new MeshStandardNodeMaterial({
    name: source.name,
    side: source.side,
    transparent: true,
    opacity: source.opacity,
    color: src.color ? src.color.clone() : new Color('#22a6b8'),
    roughness: src.roughness ?? 0.03,
    metalness: 0,
    ...(src.map ? { map: src.map } : {}),
    ...(src.normalMap ? { normalMap: src.normalMap } : {}),
    ...(src.roughnessMap ? { roughnessMap: src.roughnessMap } : {}),
  })
}

function orientTargetToWorldTop(
  mesh: Mesh,
  target: Object3D,
  worldBox: Box3,
  fallbackTopLocalY: number,
): void {
  const topWorld = target.position
  if (mesh.matrixWorld.determinant() !== 0 && !worldBox.isEmpty()) {
    worldBox.getCenter(topWorld)
    topWorld.y = worldBox.max.y
  } else {
    topWorld.set(0, fallbackTopLocalY, 0).applyMatrix4(mesh.matrixWorld)
  }
  // Compute world-up plane detached from mesh hierarchy so non-uniform parent scale cannot skew it.
  target.quaternion.copy(WORLD_UP_PLANE_QUAT)
  target.scale.set(1, 1, 1)
  target.matrix.compose(target.position, target.quaternion, target.scale)
  target.matrixWorld.copy(target.matrix)
}

/**
 * Attach a real-time planar `ReflectorNode` mirror pass to a horizontal architectural water surface.
 * Clones the material into a dedicated shader program (`isWaterReflector: true`, `noRooms: true`)
 * so it never shares glass programs or triggers room-IBL double counting.
 */
export function createWaterReflectorMaterial({
  source,
  mesh,
  topLocalY,
  resolutionScale,
}: {
  source: Material
  mesh: Mesh
  topLocalY: number
  resolutionScale?: number
}): AttachedWaterReflector {
  const target = new Object3D()
  target.name = 'water-reflector-plane'
  target.matrixAutoUpdate = false
  mesh.updateWorldMatrix(true, false)
  const worldBox = new Box3().setFromObject(mesh)
  // Thin sheets model the surface only. Prefer an authored basin depth, then a
  // solid water volume, and finally a shallow pool for a surface without a bed.
  const basinDepth = () => {
    const depth = mesh.userData.waterDepthM ?? source.userData.waterDepthM
    if (Number.isFinite(depth) && depth >= 0) return depth as number
    const height = worldBox.max.y - worldBox.min.y
    return height > 0.25 ? height : 1.2
  }
  const depth = uniform(basinDepth())
  const body = new WaterBody(mesh, false, (surfaceY) => surfaceY - basinDepth())
  const releaseBody = registerWaterBody(body)
  const boundsMatrix = mesh.matrixWorld.clone()
  let boundsGeometry = mesh.geometry
  let boundsRevision = useViewer.getState().geometryRevision
  orientTargetToWorldTop(mesh, target, worldBox, topLocalY)

  const scaleFor = (quality: RenderQuality) => resolutionScale ?? (quality === 'ultra' ? 0.75 : 0.5)
  const refl = reflector({
    target,
    resolutionScale: scaleFor(useViewer.getState().renderQuality),
    samples: 0,
    bounces: false,
    generateMipmaps: false,
  })

  const baseReflector = refl.reflector as unknown as {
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
  let lastCamera: Camera | null = null
  let lastCaptureFrame = -1
  const drawSize = new Vector2()
  const captureView = new Matrix4()
  const captureEye = new Vector3()
  const captureRotation = new Quaternion()
  const eyeRotation = new Quaternion()
  let capturedCamera: Camera | null = null
  let capturedExposure = 0
  let capturedRoomVersion = -1
  let capturedInputs: unknown[] = []
  const drawnPoses = new DrawnPoses()
  let capturedLayout = -1
  /** Nothing was left out of it, waiting for its program. */
  let captureComplete = true
  const previousView = new Matrix4()
  let loggedRenderFailure = false

  baseReflector.updateBefore = function (frame: any) {
    // `false` leaves the node due, so its turn in the main view still comes this frame.
    if (insideReflectionCapture()) return false
    const { renderer, camera } = frame
    const viewer = useViewer.getState()
    refl.reflector.resolutionScale = scaleFor(viewer.renderQuality)
    const revision = viewer.geometryRevision
    const interaction = useInteractive.getState()
    mesh.updateWorldMatrix(true, false)
    const boundsChanged =
      (boundsRevision !== revision && !openingsSwinging(interaction)) ||
      boundsGeometry !== mesh.geometry ||
      !boundsMatrix.equals(mesh.matrixWorld)
    if (boundsChanged) {
      capturedCamera = null
      boundsRevision = revision
      boundsGeometry = mesh.geometry
      boundsMatrix.copy(mesh.matrixWorld)
      worldBox.setFromObject(mesh)
      orientTargetToWorldTop(mesh, target, worldBox, topLocalY)
      body.follow()
    }
    depth.value = basinDepth()
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    frustum.setFromProjectionMatrix(viewProjection, camera.coordinateSystem, camera.reversedDepth)
    eye.setFromMatrixPosition(camera.matrixWorld)
    if (!worldBox.isEmpty() && !frustum.intersectsBox(worldBox)) {
      capturedCamera = null
      return
    }
    // Below the plane three clears a previously populated texture once.
    // Let it handle this transition without ever drawing the mirrored scene.
    const moving = camera === lastCamera && !previousView.equals(camera.matrixWorld)
    previousView.copy(camera.matrixWorld)
    lastCamera = camera
    const live = liveTransformEdits() > 0 || useDrawnOverrides.getState().overrides.size > 0
    const atmosphere = getActiveDaylightAtmosphere() as Partial<SceneAtmosphereSource> | null
    const sun = atmosphere?.sunDirection
    renderer.getDrawingBufferSize(drawSize)
    const layout = getLayoutRevision()
    // TRAA offsets the projection matrix every sample. Lens parameters remain stable.
    const inputs = [
      camera.fov,
      camera.aspect,
      camera.filmOffset,
      camera.left,
      camera.right,
      camera.top,
      camera.bottom,
      camera.zoom,
      camera.near,
      camera.far,
      refl.reflector.resolutionScale,
      drawSize.x,
      drawSize.y,
      viewerShadowSignature(viewer),
      useScene.getState().nodes,
      frame.scene,
      frame.scene.environment,
      frame.scene.environment?.version,
      atmosphere,
      sun?.x,
      sun?.y,
      sun?.z,
      ambianceNow(),
      earthNow(),
      interaction.lampDefault,
      interaction.items,
      interaction.elevators,
      interaction.procedural,
      activeItemAnimationCount(),
      sceneRegistry.revision,
      daylightRooms.lightingRevision,
      viewer.selection.levelId,
      viewer.levelMode,
      viewer.hideLevelsAboveSelection,
      viewer.wallMode,
      viewer.weather,
      viewer.timeOfDay,
      viewer.timeOfDayMinutes,
      viewer.textures,
      viewer.colorPreset,
      viewer.sceneTheme,
    ]
    if (
      !live &&
      camera === capturedCamera &&
      Math.abs(renderer.toneMappingExposure - capturedExposure) <= 0.001 * capturedExposure &&
      (capturedRoomVersion === daylightRooms.dataVersion || daylightRooms.gi.blend.value < 1) &&
      // The sheet cannot drop its resolution as a mirror does: it holds its picture for the run.
      drawnPoses.current(interaction, revision) &&
      inputs.every((value, i) => value === capturedInputs[i])
    ) {
      const age = frame.frameId - lastCaptureFrame
      // An eye that moves changes the detail and the set of the models drawn most frames.
      const current =
        captureComplete && (capturedLayout === layout || openingsSwinging(interaction))
      if (current && captureView.equals(camera.matrixWorld)) {
        if (!activeItemAnimationCount() || age < 5) return
      } else if ((moving || !captureComplete) && age > 0 && age < 4 && eye.y > target.position.y) {
        const maxTravel = Math.max(0.25, worldBox.distanceToPoint(eye) * 0.2)
        camera.getWorldQuaternion(eyeRotation)
        if (
          eye.distanceToSquared(captureEye) < maxTravel * maxTravel &&
          Math.abs(eyeRotation.dot(captureRotation)) > MIN_CAPTURE_ROTATION_DOT
        )
          return
      }
    }

    capturedCamera = null
    const virtualCamera = baseReflector.getVirtualCamera(camera)
    const outputs = shareViewPrograms(baseReflector, virtualCamera, renderer)
    const prevLayerMask = virtualCamera.layers.mask
    virtualCamera.layers.mask = allowedLayersMask
    renderer.getClearColor(prevClearColor)
    const prevClearAlpha = renderer.getClearAlpha()
    renderer.setClearColor(0x000000, 0)

    // Shield ReflectorBaseNode's internal `_inReflector`, MRT, and renderTarget restoration from
    // transient exceptions inside nested `renderer.render(scene, virtualCamera)`.
    const origRender = renderer.render
    let renderError: unknown = null
    renderer.render = function (renderScene: any, renderCamera: any) {
      try {
        renderer.setMRT(outputs)
        clipAtMirror(renderCamera, camera, target)
        const skipped = skippedDraws()
        const rendered = origRender.call(this, renderScene, renderCamera)
        lastCaptureFrame = frame.frameId
        captureComplete = skipped === skippedDraws()
        if (!live) {
          capturedCamera = camera
          captureView.copy(camera.matrixWorld)
          captureEye.copy(eye)
          camera.getWorldQuaternion(captureRotation)
          capturedExposure = renderer.toneMappingExposure
          capturedRoomVersion = daylightRooms.gi.blend.value < 1 ? -1 : daylightRooms.dataVersion
          capturedInputs = inputs
          drawnPoses.take(interaction, revision)
          capturedLayout = layout
        }
        return rendered
      } catch (err) {
        renderError = err
      }
    }
    try {
      const result = captureReflection(renderer, () => origUpdateBefore.call(this, frame))
      if (renderError !== null && !loggedRenderFailure) {
        loggedRenderFailure = true
        console.error('[viewer/water-reflector] reflection render failed:', renderError)
      }
      return result
    } finally {
      renderer.render = origRender
      virtualCamera.layers.mask = prevLayerMask
      renderer.setClearColor(prevClearColor, prevClearAlpha)
    }
  }

  const clone = cloneToStandardNodeMaterial(source)
  clone.userData = {
    ...source.userData,
    isWaterReflector: true,
    noRooms: true,
  }
  clone.envMapIntensity = 0
  clone.roughness = Math.max(0.03, clone.roughness ?? 0.03)
  clone.metalness = 0
  clone.transparent = true
  clone.depthWrite = false

  // Restrict reflection & normal ripples to the upward-facing horizontal water top surface.
  const topMask = smoothstep(float(0.55), float(0.85), normalWorldGeometry.y)
  const xz = positionWorld.xz
  const w1 = sin(xz.x.mul(1.8).add(time.mul(0.85))).mul(cos(xz.y.mul(1.4).sub(time.mul(0.65))))
  const w2 = sin(xz.x.mul(3.7).sub(xz.y.mul(2.9)).add(time.mul(1.25))).mul(0.55)
  const w3 = cos(xz.x.mul(0.9).add(xz.y.mul(2.1)).sub(time.mul(0.55))).mul(0.5)
  const rippleX = w1.add(w2).mul(topMask)
  const rippleZ = w2.sub(w3).mul(topMask)

  const rippleUv = vec2(rippleX, rippleZ).mul(0.004)
  refl.uvNode = clamp(screenUV.flipX().add(rippleUv), vec2(0.002), vec2(0.998))

  const N = normalize(vec3(rippleX.mul(0.045), float(1), rippleZ.mul(0.045)))
  const viewDir = normalize(positionWorld.sub(cameraPosition))
  const V = viewDir.negate()
  const reflDirRaw = reflect(viewDir, N)
  const reflDir = vec3(reflDirRaw.x, max(reflDirRaw.y, 0.005), reflDirRaw.z)

  const atmosphere = getActiveDaylightAtmosphere() as Partial<SceneAtmosphereSource> | null
  const skyRefl =
    atmosphere?.reflectionRadiance?.(reflDir) ??
    atmosphere?.skyRadiance?.(reflDir) ??
    vec3(0.35, 0.48, 0.65)
  const reflColor = refl.rgb.add(skyRefl.mul(refl.a.oneMinus()))

  const ndotv = max(dot(N, V), 0)
  // Schlick for water: 2 % looking straight down into the basin, a mirror at grazing angles.
  const fresnel = clamp(float(0.02).add(pow(ndotv.oneMinus(), 5).mul(0.98)), 0.02, 0.97)

  // Project through the mean plane so the bed stays put under the moving ripples.
  // The receiver is lit by the existing PBR path. Only the mirror owns Fresnel.
  const ray = refract(viewDir, vec3(0, 1, 0), 1 / 1.333)
  const path = depth.div(ray.y.negate().max(0.1))
  const bed = positionWorld.add(ray.mul(path))
  const base = vec4((clone.colorNode ?? materialColor) as Node<'vec4'>)
  const submerged = waterCaustics(base.rgb, path, { world: bed, strength: 2.4 })
  const surfaceColor = mix(base.rgb, submerged.mul(fresnel.oneMinus()), topMask)
  const surfaceOpacity = clamp(mix(materialOpacity, float(0.95), fresnel.mul(topMask)), 0.35, 0.96)

  // From below, only to an eye in water: the sky in Snell's window, and the depths around it. Any
  // other eye sees the sheet from the sides it always did.
  const inWater = underwaterFactorNode().greaterThan(0)
  const underside = inWater.and(frontFacing.not()).and(topMask.greaterThan(0.5))
  if (source.side === FrontSide) {
    clone.side = DoubleSide
    clone.forceSinglePass = true
    clone.shadowSide = source.shadowSide ?? BackSide
    clone.maskNode = frontFacing.or(underside)
  }
  const travel = positionWorld.sub(cameraPosition).length()
  const { above, below, reflected } = surfaceFromBelow(xz, viewDir, travel.mul(0.001))
  clone.colorNode = vec4(select(underside, vec3(0), surfaceColor), base.a)
  clone.emissiveNode = select(
    underside,
    mix(above, below, reflected),
    reflColor.mul(fresnel).mul(topMask),
  )
  clone.opacityNode = select(underside, float(0.98), surfaceOpacity)
  clone.needsUpdate = true

  let disposed = false
  return {
    material: clone,
    target,
    dispose: () => {
      if (disposed) return
      disposed = true
      releaseBody()
      refl.dispose()
      clone.dispose()
    },
  }
}
