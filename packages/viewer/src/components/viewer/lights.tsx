import {
  nodeGeometryChanged,
  sceneRegistry,
  useDrawnOverrides,
  useDrawnTerrain,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type {
  AmbientLight,
  DirectionalLight,
  HemisphereLight,
  OrthographicCamera,
} from 'three/webgpu'
import * as THREE from 'three/webgpu'
import { registerBundleBlocker } from '../../engine/render-bundles'
import { willDrawMoving } from '../../engine/view-motion'
import { sceneContents } from '../../engine/visibility-plan'
import { advanceGeometryWait, GEOMETRY_WAIT_TIMEOUT } from '../../lib/daylight/geometry-wait'
import { isDaylightAtmosphere } from '../../lib/daylight/look'
import { supportsRoomShadowSpots } from '../../lib/daylight/room-context'
import { contactShadowFilter, shadowNormalBias } from '../../lib/daylight/shadow-pcss'
import {
  attachUltraCsm,
  isStaticPresentationUltra,
  supportsUltraCsm,
  type UltraCsmShadowNode,
} from '../../lib/daylight/ultra-csm'
import { requestViewerFrame } from '../../lib/frame-demand'
import { getKeyLightDirectionOverride } from '../../lib/key-light-override'
import { getLayoutRevision, isLayoutObserved } from '../../lib/layer-pass'
import { SHADOW_ONLY_LAYER } from '../../lib/layers'
import { liveTransformEdits } from '../../lib/live-edits'
import { pendingPerfWork } from '../../lib/perf-pending-work'
import { getShadowSceneRevision, registerSunSweep } from '../../lib/scene-matrices'
import {
  clearShadowPendingWork,
  requestShadowUpdate,
  stageShadowInputs,
} from '../../lib/shadow-cache'
import { registerSkyLights } from '../../lib/underground-ambiance'
import { syncLodShadow } from '../../lib/visual-lod-shadow'
import { viewerShadowSignature } from '../../lib/xray'
import useViewer, {
  groundVeiled,
  lightingQuality,
  type RenderQuality,
} from '../../store/use-viewer'
import { linkedCullGates } from '../../systems/level/interior-cull/suspension'
import {
  getLinkedProxyRevision,
  getLinkedStructureRevision,
} from '../../systems/level/linked-level-system'
import { hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { getPendingWallRebuildCount } from '../../systems/wall/wall-inputs'
import { CarHeadlights } from './first-person/car-headlights'
import { ActiveRoomShadowLamps } from './room-shadow-lamps'
import { useSceneAtmosphere } from './scene-atmosphere'
import {
  casterSignature,
  collectShadowCasters,
  ShadowBoundsPass,
  storeyMoveRevision,
} from './shadow-bounds-fit'
import { UndergroundAmbiance } from './underground-ambiance'

const readGeometryRevision = () => useViewer.getState().geometryRevision

function diagnostic(key: string, value: string) {
  if (typeof window === 'undefined') return false
  const flags = new URLSearchParams(window.location.search).get(key)
  return flags?.split(',').some((flag) => flag.trim() === value) ?? false
}
const SHADOWS_DISABLED = diagnostic('disable', 'shadows')
const SHADOW_CAMERA_DEBUG = diagnostic('debug', 'shadowcamera')

// Retain key contrast in bright themes while allowing ambient and IBL fill.
const MAX_SHADOW_INTENSITY = 0.75

const SHADOW_DEPTH_BIAS = -0.0005
const THEME_MAP_SIZE = 2048

// Per-frame share of a fit nobody is waiting for: hydration and linked publications.
const BOUNDS_SLICE_MS = 0.5
// Standalone scenes have no layout observer. Poll them, and retry an empty initial fit.
const BOUNDS_REFRESH_INTERVAL = 0.4
// Small standalone captures have no layout observer or engine walk to report direct writes.
const MAX_POLLED_CASTERS = 64
// Extra coverage around the building bounds — the "and a bit nearby" margin so
// shadows don't get clipped right at the walls. Scales with building size.
const SHADOW_MARGIN_SCALE = 1.15
const SHADOW_MARGIN = 3
// Gap between the building bounds sphere and the light / near plane.
const SHADOW_BACKOFF = 10
// Fallback radius when the scene has no building geometry yet (empty scene).
const SHADOW_FALLBACK_RADIUS = 30

/**
 * The live counterpart of the interior capture's lighting: a light that shines from the eye along
 * the view, casting no shadow. Over a veiled ground the floor below grade still lies in the
 * shadow of the storeys above and has no sky: this keeps it from reading as a cave. The
 * underground ambiance owns its intensity (the veil's 1 at rest, brought up as the sky's light
 * comes down when the eye dives, back to rest in a capture); the hemisphere's ground side is
 * lifted in `Lights`.
 */
function UndergroundFill({ lightRef }: { lightRef: RefObject<DirectionalLight | null> }) {
  const look = useMemo(() => new THREE.Vector3(), [])
  useFrame(({ camera }) => {
    const fill = lightRef.current
    if (!fill) return
    camera.getWorldPosition(fill.position)
    fill.target.position.copy(fill.position).add(camera.getWorldDirection(look))
    fill.target.updateMatrixWorld()
  })
  return <directionalLight intensity={0} ref={lightRef} />
}

export function Lights({ inspectionQuality = false }: { inspectionQuality?: boolean } = {}) {
  const theme = useViewer((state) => state.sceneAppearance)
  const shadows = useViewer((state) => state.shadows)
  const isUltra = useViewer(isStaticPresentationUltra)
  const gl = useThree((state) => state.gl)
  const roomShadows =
    useViewer((state) => lightingQuality(state.renderQuality) === 'high') &&
    supportsRoomShadowSpots(gl)
  const veiled = useViewer(groundVeiled)
  // The eye's fill is mounted once, and stays: adding or taking away a light changes every lit
  // material's shader (a runtime compile that lagged the switch to a basement), so it is there
  // from the moment the scene has a level below grade or the eye may dive (or a view first needs
  // it) and only its intensity, the ambiance's, moves.
  const wantsFill = useViewer(
    (state) =>
      state.hasLevelBelowGrade ||
      state.diveAvailable ||
      groundVeiled(state) ||
      state.ambianceActive,
  )
  const fillMounted = useRef(false)
  if (wantsFill) fillMounted.current = true
  const filled = fillMounted.current
  const atmosphere = useSceneAtmosphere()
  // The daylight look lights with one key (sun, or moon at night) and the sky environment only:
  // no moon slot, hemisphere or ambient light (each light costs every material's shader).
  const daylight = isDaylightAtmosphere(atmosphere)
  const keyCastsShadow =
    !SHADOWS_DISABLED && (atmosphere ? true : Boolean(theme.lights[0]?.castShadow))
  const camera = useThree((state) => state.camera)
  const useCsm = daylight && shadows && keyCastsShadow && isUltra && supportsUltraCsm(camera, gl)
  const csmRef = useRef<UltraCsmShadowNode | null>(null)
  const lightSlots = useMemo(
    () =>
      Array.from(
        { length: daylight ? 1 : atmosphere ? 2 : theme.lights.length },
        (_, index) => index,
      ),
    [atmosphere, daylight, theme.lights.length],
  )

  const lightRefs = useRef<Array<DirectionalLight | null>>([])
  const scene = useThree((state) => state.scene)
  useEffect(() => () => void syncLodShadow(camera, null), [camera])
  const renderer = useThree((state) => state.gl)
  const boundsBox = useRef(new THREE.Box3())
  useEffect(
    () =>
      // Outlines have their own pass. RenderBundles excludes interactive meshes individually.
      registerBundleBlocker(scene, () =>
        Boolean(
          useViewer.getState().inputDragging ||
            useScene.getState().dirtyNodes.size ||
            liveTransformEdits() ||
            useDrawnOverrides.getState().overrides.size ||
            useDrawnTerrain.getState().strokes.size ||
            getPendingWallRebuildCount() ||
            hasPendingRoofMerges(),
        ),
      ),
    [scene],
  )
  useEffect(() => {
    const pipeline = (renderer as unknown as THREE.WebGPURenderer).drawingPipeline
    if (!lightSlots.length) return
    const sun = lightRefs.current[0]
    if (pipeline && shadows && sun?.castShadow)
      return registerSunSweep(scene, sun, pipeline, linkedCullGates, boundsBox.current)
  }, [scene, renderer, shadows, lightSlots, useCsm])

  // Attach stationary-safe Cascaded Shadow Maps on Ultra WebGPU daylight, cleanly disposing
  // cascade targets when switching back to High/Medium/Low (`ΔE2000 = 0` on non-Ultra tiers).
  useLayoutEffect(() => {
    const sun = lightRefs.current[0]
    if (!useCsm || !sun) return
    const { node, detach } = attachUltraCsm(sun, camera)
    csmRef.current = node
    return () => {
      csmRef.current = null
      detach()
    }
  }, [useCsm, camera, lightSlots])
  const shadowCamera = useRef<OrthographicCamera>(null)
  // Initial ortho half-size; overridden each refresh to fit the building.
  const shadowCameraSize = 50

  // Building bounds survive camera-driven changes to the set of submitted meshes.
  const shadowFocus = useRef(new THREE.Vector3()) // sphere centre
  const shadowRadius = useRef(SHADOW_FALLBACK_RADIUS) // sphere radius
  const shadowDir = useRef(new THREE.Vector3()) // scratch: key-light direction
  const boundsSphere = useRef(new THREE.Sphere()) // scratch: fitted sphere
  const pendingRefitRef = useRef<ReturnType<typeof pendingPerfWork> | null>(null)
  pendingRefitRef.current ??= pendingPerfWork('shadow-refit')
  const pendingRefit = pendingRefitRef.current
  const refitAfterEdit = useRef(false)
  const geometryWait = useRef(0)
  const geometryTimedOut = useRef(false)
  const boundsReady = useRef(false)
  const boundsPass = useRef<ShadowBoundsPass | null>(null)
  boundsPass.current ??= new ShadowBoundsPass()
  const lastBoundsTime = useRef(-1)
  const emptyFit = useRef('')
  // The key and active room lamps share the same caster-change scan.
  const fallbackCasters = useRef<THREE.Mesh[]>([])
  const casterState = useRef(0)
  const lastCasterRevision = useRef('')
  const lastBoundsRevision = useRef('')
  const fallbackAge = useRef(0)
  const shadowHelpers = useRef<Array<THREE.CameraHelper | null>>([])

  const hemiRef = useRef<HemisphereLight>(null)
  const ambientRef = useRef<AmbientLight>(null)
  const fillRef = useRef<DirectionalLight>(null)
  // What the eye's fill shines at with no ambiance: the veil's own 1 over a veiled ground.
  const fillRest = useRef(0)
  fillRest.current = veiled ? 1 : 0

  // The underground ambiance moves the sky's own light and the eye's fill for the frame it draws.
  useEffect(
    () =>
      registerSkyLights(() => ({
        ambient: ambientRef.current,
        hemisphere: hemiRef.current,
        fill: fillRef.current,
        fillRest: fillRest.current,
      })),
    [],
  )

  // Shadow maps are cached (shadow-cache.ts): edits redraw them, an orbit does not.
  useEffect(() => {
    const invalidate = () => {
      refitAfterEdit.current = true
      geometryWait.current = 0
      requestShadowUpdate('geometry')
      pendingRefit.set(shadows && keyCastsShadow && !theme.lights[0]?.shadow?.camera)
    }
    const stops = [
      useScene.subscribeChanges((next, previous, ids) => {
        if (next.nodes !== previous.nodes && casterEdit(next.nodes, previous.nodes, ids))
          invalidate()
      }),
      useDrawnTransforms.subscribe(invalidate),
      useDrawnOverrides.subscribe(invalidate),
      useDrawnTerrain.subscribe(invalidate),
    ]
    return () => {
      for (const stop of stops) stop()
      pendingRefit.set(false)
      clearShadowPendingWork()
    }
  }, [pendingRefit, shadows, keyCastsShadow, theme])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a toggle rebuilds the maps
  useEffect(() => {
    requestShadowUpdate('toggle')
  }, [shadows])

  const initialized = useRef(false)
  const lightTargets = useRef<THREE.Color[]>([])

  const targets = useMemo(
    () => ({
      hemiSky: new THREE.Color(),
      hemiGround: new THREE.Color(),
      ambColor: new THREE.Color(),
    }),
    [],
  )

  useFrame((state, delta) => {
    const sourceShadow = atmosphere ? undefined : theme.lights[0]?.shadow
    const sourceCamera = sourceShadow?.camera
    const daylightShadow = isDaylightAtmosphere(atmosphere) ? atmosphere.shadow : undefined
    // The automatic sun fit follows the building, independent of the eye.
    const canRefit = shadows && keyCastsShadow && !sourceCamera
    if (!canRefit) pendingRefit.set(false)
    if (shadows) {
      const dirty =
        useScene.getState().dirtyNodes.size > 0 ||
        getPendingWallRebuildCount() > 0 ||
        hasPendingRoofMerges()
      if (canRefit && dirty && refitAfterEdit.current) pendingRefit.set(true)
      geometryWait.current = dirty ? advanceGeometryWait(geometryWait.current, delta) : 0
      const timeout = geometryWait.current >= GEOMETRY_WAIT_TIMEOUT
      const settledEdit =
        (!dirty || timeout) && (refitAfterEdit.current || (!dirty && geometryTimedOut.current))
      const now = state.clock.elapsedTime
      const observed = isLayoutObserved(state.scene)
      const walkedRevision = getShadowSceneRevision(state.scene)
      const linkedRevision = getLinkedProxyRevision()
      const boundsRevision = `${useViewer.getState().geometryRevision}:${sceneRegistry.revision}:${getLinkedStructureRevision()}:${storeyMoveRevision()}`
      const structureChanged = boundsRevision !== lastBoundsRevision.current
      let refresh = false
      if (walkedRevision !== undefined) {
        casterState.current = walkedRevision
        // The engine owns direct transform, buffer, visibility and material changes from here.
        fallbackCasters.current.length = 0
      } else {
        const revision = `${boundsRevision}:${linkedRevision}:${observed ? getLayoutRevision() : -1}`
        if (!observed) fallbackAge.current += delta
        refresh =
          revision !== lastCasterRevision.current || fallbackAge.current >= BOUNDS_REFRESH_INTERVAL
        if (refresh) fallbackAge.current = 0
        lastCasterRevision.current = revision
        const list = fallbackCasters.current
        if (refresh) collectShadowCasters(state.scene, list)
        if (refresh || (!observed && list.length <= MAX_POLLED_CASTERS))
          casterState.current = casterSignature(list)
      }
      // Retry an empty engine fit on publication or caster change, never on a timer.
      const retry =
        observed && !boundsReady.current && !sourceCamera
          ? `${sceneContents(state.scene).revision}:${walkedRevision ?? casterState.current}`
          : ''
      const pass = boundsPass.current!
      if (
        !sourceCamera &&
        (!dirty || timeout) &&
        (!pass.running || settledEdit) &&
        (settledEdit ||
          structureChanged ||
          (observed
            ? !!retry && retry !== emptyFit.current
            : refresh || now - lastBoundsTime.current >= BOUNDS_REFRESH_INTERVAL))
      ) {
        emptyFit.current = retry
        lastBoundsRevision.current = boundsRevision
        lastBoundsTime.current = now
        if (settledEdit) {
          refitAfterEdit.current = false
          requestShadowUpdate('geometry')
        }
        geometryTimedOut.current = dirty
        pendingRefit.set(false)
        pass.begin(!boundsReady.current || structureChanged || settledEdit)
      }
      // An edit and a first fit land in this frame. Any other is measured in slices and waits
      // for a still view: moving the sun's camera redraws its map.
      const immediate = settledEdit || !boundsReady.current || !observed
      const waiting = !sourceCamera && pass.waiting
      if (waiting) pass.advance(state.scene, immediate ? Infinity : BOUNDS_SLICE_MS)
      if (waiting && (pass.running || (!immediate && willDrawMoving(state.camera)))) {
        requestViewerFrame('shadow-fit')
      } else if (waiting) {
        pass.waiting = false
        const box = boundsBox.current.copy(pass.box)
        box.getBoundingSphere(boundsSphere.current)
        const center = boundsSphere.current.center
        const radius = boundsSphere.current.radius
        const finiteBounds =
          !box.isEmpty() &&
          Number.isFinite(center.x) &&
          Number.isFinite(center.y) &&
          Number.isFinite(center.z) &&
          Number.isFinite(radius)
        boundsReady.current = finiteBounds
        if (finiteBounds) {
          shadowFocus.current.copy(center)
          shadowRadius.current = radius
        } else {
          box.makeEmpty()
          shadowFocus.current.set(0, 0, 0)
          shadowRadius.current = SHADOW_FALLBACK_RADIUS
        }
      }

      const light = lightRefs.current[0]
      const themeKey = theme.lights[0]
      const castsShadow = atmosphere ? true : Boolean(themeKey?.castShadow)
      if (light && castsShadow) {
        const focus = shadowFocus.current
        const size =
          shadowRadius.current * SHADOW_MARGIN_SCALE +
          Math.min(SHADOW_MARGIN, shadowRadius.current * 0.25)
        const distance = size + SHADOW_BACKOFF
        const near = SHADOW_BACKOFF
        // Receivers can lie beyond the caster's bounds, especially under a low sun.
        const far = distance + shadowRadius.current * SHADOW_MARGIN_SCALE + SHADOW_MARGIN
        const directionOverride = getKeyLightDirectionOverride()
        if (directionOverride) {
          shadowDir.current.set(...directionOverride)
        } else if (atmosphere) {
          shadowDir.current.copy(atmosphere.sunDirection)
        } else if (themeKey) {
          const [x, y, z] = themeKey.position
          const [tx, ty, tz] = themeKey.target ?? [0, 0, 0]
          shadowDir.current.set(x - tx, y - ty, z - tz)
        } else {
          shadowDir.current.set(0, 1, 0)
        }
        if (shadowDir.current.lengthSq() === 0) shadowDir.current.set(0, 1, 0)
        shadowDir.current.normalize().multiplyScalar(distance)
        const fitted = !sourceCamera && !boundsBox.current.isEmpty()
        if (!sourceCamera && !fitted) {
          light.position.copy(focus).add(shadowDir.current)
          light.target.position.copy(focus)
          light.target.updateMatrixWorld()
        } else if (sourceCamera && directionOverride && themeKey) {
          const [x, y, z] = themeKey.position
          const [tx, ty, tz] = themeKey.target ?? [0, 0, 0]
          shadowDir.current.normalize().multiplyScalar(Math.hypot(x - tx, y - ty, z - tz) || 1)
          light.position.set(tx, ty, tz).add(shadowDir.current)
        }

        const cam = light.shadow?.camera as THREE.OrthographicCamera | undefined
        if (cam) {
          cam.layers.enable(SHADOW_ONLY_LAYER)
          if (fitted) {
            fitShadowToBounds(light, boundsBox.current, shadowDir.current)
          } else {
            cam.left = sourceCamera?.left ?? -size
            cam.right = sourceCamera?.right ?? size
            cam.top = sourceCamera?.top ?? size
            cam.bottom = sourceCamera?.bottom ?? -size
            cam.near = sourceCamera?.near ?? near
            cam.far = sourceCamera?.far ?? far
            cam.updateProjectionMatrix()
          }
          const resolvedShadow = resolveDirectionalShadowConfig({
            shadowRadius: shadowRadius.current,
            renderQuality: useViewer.getState().renderQuality,
            maxTexSize: rendererMaxTextureSize(state.gl),
            daylightShadow,
            sourceShadow,
            cam,
          })
          light.shadow.mapSize.setScalar(resolvedShadow.mapSize)
          light.shadow.bias = resolvedShadow.bias
          light.shadow.normalBias = resolvedShadow.normalBias
          light.shadow.radius = resolvedShadow.radius
          light.updateMatrixWorld()
          const viewer = useViewer.getState()
          if (useCsm && csmRef.current) {
            light.shadow.needsUpdate = false
            csmRef.current.setMainCamera(state.camera)
            csmRef.current.syncInputs({
              geometryRevision: viewer.geometryRevision,
              shadowSignature: viewerShadowSignature(viewer),
              casterVersion: walkedRevision === undefined ? casterState.current : undefined,
              sunDirection: shadowDir.current,
              shadowRadius: resolvedShadow.radius,
              bounds: boundsBox.current,
            })
          } else {
            stageShadowInputs(
              light,
              walkedRevision === undefined ? casterState.current : undefined,
              viewerShadowSignature(viewer),
              viewer.geometryRevision,
              readGeometryRevision,
            )
          }
          if (SHADOW_CAMERA_DEBUG) {
            let helper = shadowHelpers.current[0]
            if (!helper) {
              helper = new THREE.CameraHelper(cam)
              shadowHelpers.current[0] = helper
              state.scene.add(helper)
            }
            helper.update()
          }
        }
      }
    }
    if (syncLodShadow(state.camera, shadows ? lightRefs.current[0] : null)) state.invalidate()
  }, 6)

  useFrame((_, delta) => {
    // Clamp delta to avoid huge jumps on tab switch.
    const dt = Math.min(delta, 0.1) * 4
    const sourceShadow = atmosphere ? undefined : theme.lights[0]?.shadow
    const sourceCamera = sourceShadow?.camera
    // The daylight look: one key (sun or moon) with its own shadow settings, frustum fitted
    // tightly around the building in light space.
    const daylightShadow = isDaylightAtmosphere(atmosphere) ? atmosphere.shadow : undefined

    // Atmosphere directions are stable mutable vectors. Keep both light
    // resources mounted and move them imperatively so time/angle changes never
    // rebuild materials or shadow resources.
    if (atmosphere) {
      for (let index = 0; index < 2; index++) {
        const light = lightRefs.current[index]
        // Keep the shadow-fitted key light placement around `shadowFocus` once initialized so
        // priority-0 GI probe captures do not render sun shadows centered on world origin.
        if (!light || (index === 0 && shadows && !sourceCamera && initialized.current)) continue
        const direction = index === 0 ? atmosphere.sunDirection : atmosphere.moonDirection
        light.position.copy(direction).multiplyScalar(100)
        light.target.position.set(0, 0, 0)
        light.target.updateMatrixWorld()
      }
    } else {
      for (const index of lightSlots) {
        const light = lightRefs.current[index]
        const config = theme.lights[index]
        if (!light || !config || (index === 0 && shadows && !sourceCamera)) continue
        light.position.fromArray(config.position)
        light.target.position.fromArray(config.target ?? [0, 0, 0])
        light.target.updateMatrixWorld()
      }
    }

    for (const index of lightSlots) {
      const light = lightRefs.current[index]
      if (!light) continue
      const config = theme.lights[index]
      const intensity = atmosphere
        ? index === 0
          ? atmosphere.sunIntensity
          : atmosphere.moonIntensity
        : (config?.intensity ?? 0)
      const color = atmosphere
        ? index === 0
          ? atmosphere.sunColor
          : atmosphere.moonColor
        : config?.color

      if (atmosphere || !initialized.current) {
        light.intensity = intensity
        if (color) light.color.set(color)
      } else {
        light.intensity = THREE.MathUtils.lerp(light.intensity, intensity, dt)
        let target = lightTargets.current[index]
        if (!target) {
          target = new THREE.Color()
          lightTargets.current[index] = target
        }
        if (color) target.set(color)
        light.color.lerp(target, dt)
      }

      if (index === 0 && light.shadow?.intensity !== undefined) {
        const strength = daylightShadow
          ? 1
          : (sourceShadow?.intensity ?? (intensity <= 1 ? intensity : MAX_SHADOW_INTENSITY))
        // With the roof lifted, the unfiltered sun casts service silhouettes across desks.
        const shadowIntensity = inspectionQuality ? strength * 0.68 : strength
        light.shadow.intensity =
          atmosphere || !initialized.current
            ? shadowIntensity
            : THREE.MathUtils.lerp(light.shadow.intensity, shadowIntensity, dt)
      }
    }

    const hemiIntensity = atmosphere ? atmosphere.hemisphereIntensity : theme.hemi?.intensity
    const hemiSky = atmosphere ? atmosphere.skyColor : theme.hemi?.sky
    // Over a veiled ground the floor is lit from below as from above, as in an interior capture.
    const hemiGround = veiled ? hemiSky : atmosphere ? atmosphere.groundColor : theme.hemi?.ground
    if (hemiRef.current && hemiIntensity !== undefined && hemiSky && hemiGround) {
      if (atmosphere || !initialized.current) {
        hemiRef.current.intensity = hemiIntensity
        hemiRef.current.color.set(hemiSky)
        hemiRef.current.groundColor.set(hemiGround)
      } else {
        hemiRef.current.intensity = THREE.MathUtils.lerp(
          hemiRef.current.intensity,
          hemiIntensity,
          dt,
        )
        targets.hemiSky.set(hemiSky)
        hemiRef.current.color.lerp(targets.hemiSky, dt)
        targets.hemiGround.set(hemiGround)
        hemiRef.current.groundColor.lerp(targets.hemiGround, dt)
      }
    }

    if (ambientRef.current) {
      const ambientIntensity = atmosphere ? atmosphere.ambientIntensity : theme.ambient.intensity
      const ambientColor = atmosphere ? '#ffffff' : theme.ambient.color
      if (atmosphere || !initialized.current) {
        ambientRef.current.intensity = ambientIntensity
        ambientRef.current.color.set(ambientColor)
      } else {
        ambientRef.current.intensity = THREE.MathUtils.lerp(
          ambientRef.current.intensity,
          ambientIntensity,
          dt,
        )
        targets.ambColor.set(ambientColor)
        ambientRef.current.color.lerp(targets.ambColor, dt)
      }
    }

    initialized.current = true
  }, -1)

  return (
    <>
      {lightSlots.map((index) => {
        const themeLight = theme.lights[index]
        const direction =
          atmosphere && index === 0
            ? atmosphere.sunDirection
            : atmosphere && index === 1
              ? atmosphere.moonDirection
              : null
        return (
          <directionalLight
            castShadow={index === 0 && keyCastsShadow}
            key={index === 0 ? `${index}:${useCsm ? 'csm' : 'std'}` : index}
            position={
              direction
                ? [direction.x * 100, direction.y * 100, direction.z * 100]
                : (themeLight?.position ?? [0, 1, 0])
            }
            ref={(light) => {
              lightRefs.current[index] = light
            }}
            shadow-bias={SHADOW_DEPTH_BIAS}
            shadow-autoUpdate={false}
            shadow-filterNode={contactShadowFilter}
            shadow-mapSize={[THEME_MAP_SIZE, THEME_MAP_SIZE]}
            shadow-radius={2}
          >
            {index === 0 && keyCastsShadow ? (
              <orthographicCamera
                attach="shadow-camera"
                bottom={-shadowCameraSize}
                far={400}
                left={-shadowCameraSize}
                near={1}
                ref={shadowCamera}
                right={shadowCameraSize}
                top={shadowCameraSize}
              />
            ) : null}
          </directionalLight>
        )
      })}

      {!daylight && (atmosphere || theme.hemi) ? <hemisphereLight ref={hemiRef} /> : null}
      {daylight ? null : <ambientLight ref={ambientRef} />}
      {/* Daylight relies on the room lighting + physical lamps; a shadowless headlamp would
          bleach below-grade rooms and violate energy conservation. */}
      {filled && !daylight ? <UndergroundFill lightRef={fillRef} /> : null}
      {daylight && keyCastsShadow && roomShadows ? (
        <ActiveRoomShadowLamps
          casters={casterState}
          enabled={keyCastsShadow}
          fallback={fallbackCasters}
        />
      ) : null}
      <UndergroundAmbiance />
      <CarHeadlights />
    </>
  )
}

const _fitCenter = new THREE.Vector3()
const _fitSize = new THREE.Vector3()
const _fitCorner = new THREE.Vector3()
const _fitBox = new THREE.Box3()
const _fitBounds = new THREE.Box3()
const _fitView = new THREE.Matrix4()
const _fitUp = new THREE.Vector3(0, 1, 0)
const _fitMargin = new THREE.Vector3(2, 0, 2)

/**
 * Fit the building plus 2 m of ground in light space. Extend only depth to the
 * ground intersection of every shadow ray so long shadows retain full resolution.
 */
export function fitShadowToBounds(
  light: THREE.DirectionalLight,
  bounds: THREE.Box3,
  direction: THREE.Vector3,
) {
  if (bounds.isEmpty()) return
  const center = bounds.getCenter(_fitCenter)
  const radius = bounds.getSize(_fitSize).length() / 2 + 2
  const toLight = _fitSize.copy(direction).normalize()
  light.position.copy(center).addScaledVector(toLight, radius * 2)
  light.target.position.copy(center)
  light.target.updateMatrixWorld()
  light.updateMatrixWorld()
  // lookAt only writes the rotation. Inverting the previous scratch matrix fed
  // its rounded homogeneous component back into the next fit, alternating keys.
  _fitView.identity().lookAt(light.position, center, _fitUp).transpose()
  const b = _fitBounds.copy(bounds).expandByVector(_fitMargin)
  const box = _fitBox.makeEmpty()
  // The ground under the casters (the site ground sits just below 0).
  const groundY = Math.min(bounds.min.y, -0.07)
  for (let i = 0; i < 8; i++) {
    const y = i & 2 ? b.max.y : b.min.y
    _fitCorner
      .set(i & 1 ? b.max.x : b.min.x, y, i & 4 ? b.max.z : b.min.z)
      .sub(light.position)
      .applyMatrix4(_fitView)
    box.expandByPoint(_fitCorner)
    // Down the light ray to the ground: same x/y in light space, only deeper.
    if (toLight.y > 0) box.min.z = Math.min(box.min.z, _fitCorner.z - (y - groundY) / toLight.y)
  }
  const cam = light.shadow.camera as THREE.OrthographicCamera
  cam.left = box.min.x - 0.5
  cam.right = box.max.x + 0.5
  cam.bottom = box.min.y - 0.5
  cam.top = box.max.y + 0.5
  cam.near = Math.max(0.1, -box.max.z - 1)
  cam.far = -box.min.z + 1
  cam.updateProjectionMatrix()
}

const TALL_SHADOW_RADIUS_THRESHOLD = 60
const TALL_SHADOW_MAX_MAP_SIZE = 4096
const TALL_SHADOW_REFERENCE_TEXEL_M = 0.03
const TALL_SHADOW_MIN_BIAS = -0.002
const TALL_SHADOW_MAX_NORMAL_BIAS = 0.35

export function rendererMaxTextureSize(gl: unknown): number {
  const anyGl = gl as {
    backend?: { device?: { limits?: { maxTextureDimension2D?: number } } }
    capabilities?: { maxTextureSize?: number }
    getContext?: () => {
      getParameter?: (pname: number) => unknown
      MAX_TEXTURE_SIZE?: number
    } | null
  } | null
  const webgpuMax = anyGl?.backend?.device?.limits?.maxTextureDimension2D
  if (typeof webgpuMax === 'number' && Number.isFinite(webgpuMax) && webgpuMax > 0) return webgpuMax
  const capMax = anyGl?.capabilities?.maxTextureSize
  if (typeof capMax === 'number' && Number.isFinite(capMax) && capMax > 0) return capMax
  const ctx = anyGl?.getContext?.()
  const glMax = ctx?.getParameter?.(ctx.MAX_TEXTURE_SIZE ?? 0x0d33)
  if (typeof glMax === 'number' && Number.isFinite(glMax) && glMax > 0) return glMax
  return THEME_MAP_SIZE
}

/**
 * Resolve directional shadow map size and texel-proportional biases, upgrading large/tall scenes
 * (`shadowRadius > 60 m`) to up to 4096² on high/ultra quality when GPU limits allow and
 * `daylightShadow` does not cap lower.
 */
export function resolveDirectionalShadowConfig({
  shadowRadius,
  renderQuality,
  maxTexSize,
  daylightShadow,
  sourceShadow,
  cam,
}: {
  shadowRadius: number
  renderQuality: RenderQuality
  maxTexSize: number
  daylightShadow?: { mapSize: number; bias: number; normalBias: number; radius: number }
  sourceShadow?: { mapSize?: number; bias?: number; normalBias?: number; radius?: number }
  cam: THREE.OrthographicCamera
}): { mapSize: number; bias: number; normalBias: number; radius: number } {
  const isLargeScene = shadowRadius > TALL_SHADOW_RADIUS_THRESHOLD
  const isHighQuality = renderQuality === 'high' || renderQuality === 'ultra'
  let mapSize = daylightShadow?.mapSize ?? sourceShadow?.mapSize ?? THEME_MAP_SIZE
  if (isLargeScene && isHighQuality && !sourceShadow?.mapSize) {
    const upgraded = Math.min(TALL_SHADOW_MAX_MAP_SIZE, maxTexSize)
    if (daylightShadow) {
      mapSize = Math.min(daylightShadow.mapSize, maxTexSize)
    } else {
      mapSize = Math.max(mapSize, upgraded)
    }
  }

  const baseBias = daylightShadow?.bias ?? sourceShadow?.bias ?? SHADOW_DEPTH_BIAS
  const radius = daylightShadow?.radius ?? sourceShadow?.radius ?? 2
  const frustumSize = Math.max(Math.abs(cam.right - cam.left), Math.abs(cam.top - cam.bottom))
  const texelSize = frustumSize / Math.max(1, mapSize)

  let bias = baseBias
  if (isLargeScene && !sourceShadow?.bias && Number.isFinite(texelSize) && texelSize > 0) {
    const texelScale = Math.max(1, Math.min(4, texelSize / TALL_SHADOW_REFERENCE_TEXEL_M))
    bias = Math.max(TALL_SHADOW_MIN_BIAS, baseBias * texelScale)
  }

  const normalLimit =
    isLargeScene && !sourceShadow?.normalBias && Number.isFinite(texelSize) && texelSize > 0
      ? Math.min(
          TALL_SHADOW_MAX_NORMAL_BIAS,
          Math.max(daylightShadow?.normalBias ?? 0.08, texelSize * 1.25),
        )
      : daylightShadow?.normalBias

  const normalBias =
    sourceShadow?.normalBias ?? shadowNormalBias(cam, mapSize, mapSize, 1, normalLimit)

  return { mapSize, bias, normalBias, radius }
}

/** Geometry edits need an immediate fit. Paint alone leaves the fitted box intact. */
function casterEdit(
  next: Record<string, unknown>,
  previous: Record<string, unknown>,
  ids: Iterable<string>,
): boolean {
  for (const id of ids)
    if (nodeGeometryChanged(next[id] as never, previous[id] as never, 'shadow')) return true
  return false
}
