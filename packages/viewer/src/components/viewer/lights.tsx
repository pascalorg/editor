import {
  nodeGeometryChanged,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTerrain,
  useLiveTransforms,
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
import type { RenderCompiler } from '../../engine/compiler/render-compiler'
import { traverseCompiled } from '../../engine/compiler/stand-in'
import { advanceGeometryWait, GEOMETRY_WAIT_TIMEOUT } from '../../lib/daylight/geometry-wait'
import { isDaylightAtmosphere } from '../../lib/daylight/look'
import { supportsRoomShadowSpots } from '../../lib/daylight/room-context'
import { registerRoomShadowSpots } from '../../lib/daylight/room-shadow-lighting'
import { daylightRooms, type RoomLamp } from '../../lib/daylight/rooms'
import { contactShadowFilter, shadowNormalBias } from '../../lib/daylight/shadow-pcss'
import { PERF_OVERLAY_ENABLED } from '../../lib/gpu-perf'
import { getKeyLightDirectionOverride } from '../../lib/key-light-override'
import { getLayoutRevision, isLayoutObserved } from '../../lib/layer-pass'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import { pendingPerfWork } from '../../lib/perf-pending-work'
import { clearShadowPendingWork, requestShadowUpdate } from '../../lib/shadow-cache'
import { registerSkyLights } from '../../lib/underground-ambiance'
import { viewerShadowSignature } from '../../lib/xray'
import useViewer, { groundVeiled, lightingQuality } from '../../store/use-viewer'
import { hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { getPendingWallRebuildCount } from '../../systems/wall/wall-system'
import { useSceneAtmosphere } from './scene-atmosphere'
import { UndergroundAmbiance } from './underground-ambiance'

// Diagnostic toggle: `?disable=shadows` skips the shadow-map render pass
// (which doubles draw calls for every shadow-casting mesh) so you can
// isolate how much of the baseline GPU cost is shadows vs. raw geometry.
const SHADOWS_DISABLED =
  typeof window !== 'undefined' &&
  new Set(
    (new URLSearchParams(window.location.search).get('disable') ?? '')
      .split(',')
      .map((s) => s.trim()),
  ).has('shadows')

// Diagnostic toggle: `?debug=shadowcamera` draws a CameraHelper for each
// shadow camera so the building-fit frustum (and thus shadow texel density)
// can be inspected while tuning margins/bias.
const SHADOW_CAMERA_DEBUG =
  typeof window !== 'undefined' &&
  new Set(
    (new URLSearchParams(window.location.search).get('debug') ?? '')
      .split(',')
      .map((s) => s.trim()),
  ).has('shadowcamera')

// Shadow darkness for the bright key lights (themes drive most lights past
// intensity 1). Runs high so shadowed areas actually lose the sun's
// contribution — the ambient/hemisphere/IBL stack provides the fill. The old
// 0.55 clamp leaked 45% of the key light into shadow and flattened interiors;
// 0.9 read too heavy in review.
const MAX_SHADOW_INTENSITY = 0.75

const SHADOW_DEPTH_BIAS = -0.0005
const THEME_MAP_SIZE = 2048

// Shadow frustum framing. The frustum is fit to the BUILDING geometry (not the
// camera): we union the bounds of all registered scene nodes, fit a sphere, and
// size the directional light's ortho shadow camera to that sphere plus a margin.
// This keeps shadows anchored to the building and a bit of surrounding ground no
// matter how the user zooms or pans — fixing the previous camera-following
// behaviour that fell apart when zoomed out (frustum too small) or zoomed into
// an empty corner (frustum centred on nothing).
//
// `site` nodes (the ground/site plane, which can be arbitrarily large) are
// excluded so they don't blow the frustum up to cover the whole lot.
const SHADOW_EXCLUDED_TYPES = ['site'] as const
// How often (seconds) to recompute building bounds. Bounds only change while
// editing, so we throttle the (subtree-walking) union instead of doing it every
// frame.
const BOUNDS_REFRESH_INTERVAL = 0.4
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

const ROOM_SHADOW_SLOTS = [0, 1, 2] as const
const ROOM_SPOT_EXIT_HYSTERESIS_SEC = 2

function ActiveRoomShadowLamps({
  enabled,
  casters,
  fixedCasters,
  movingCasters,
  staticParents,
}: {
  enabled: boolean
  casters: RefObject<number>
  fixedCasters: RefObject<THREE.Mesh[]>
  movingCasters: RefObject<THREE.Mesh[]>
  staticParents: RefObject<THREE.Object3D[]>
}) {
  const spots = useRef<Array<THREE.SpotLight | null>>([])
  const assigned = useRef<Array<RoomLamp | undefined>>([])
  const signatures = useRef<string[]>([])
  const casterInputs = useRef<string[]>([])
  const spotsVisible = useRef(false)
  const outsideElapsed = useRef(0)
  const scene = useThree((s) => s.scene)
  useLayoutEffect(() => {
    const mounted = spots.current.filter((spot): spot is THREE.SpotLight => Boolean(spot))
    return registerRoomShadowSpots(scene, mounted)
  }, [scene])
  const targets = useMemo(
    () =>
      ROOM_SHADOW_SLOTS.map(() => {
        const target = new THREE.Object3D()
        target.position.set(0, -1, 0)
        return target
      }),
    [],
  )
  const eye = useMemo(() => new THREE.Vector3(), [])
  useFrame(({ camera, gl }, delta) => {
    const spotsAllowed = enabled && supportsRoomShadowSpots(gl)
    camera.getWorldPosition(eye)
    const { room, inside } = daylightRooms.isEnclosedAt(eye)
    const active = spotsAllowed && inside ? daylightRooms.rooms[room] : undefined
    if (active) {
      spotsVisible.current = true
      outsideElapsed.current = 0
    } else if (!spotsAllowed) {
      spotsVisible.current = false
      outsideElapsed.current = 0
    } else if (spotsVisible.current) {
      outsideElapsed.current += Math.max(0, delta)
      if (outsideElapsed.current >= ROOM_SPOT_EXIT_HYSTERESIS_SEC) {
        spotsVisible.current = false
      }
    }
    const floor = daylightRooms.levels[active?.levelIndex ?? -1]?.y ?? 0
    const accentIntensity = (lamp: RoomLamp) => Math.min(lamp.intensity, lamp.candela ?? Infinity)
    const score = (lamp: RoomLamp) =>
      accentIntensity(lamp) / Math.max(3, lamp.position.distanceTo(eye))
    const selected =
      active?.lamps
        .filter((l) => l.on && accentIntensity(l) > 0 && l.position.y > floor + 0.18)
        .sort((a, b) => score(b) - score(a))
        .slice(0, ROOM_SHADOW_SLOTS.length) ?? []
    const incoming = selected.filter((lamp) => !assigned.current.includes(lamp))
    const state = useViewer.getState()
    const section = viewerShadowSignature(state)
    const hasScopedLists =
      fixedCasters.current.length > 0 ||
      movingCasters.current.length > 0 ||
      staticParents.current.length > 0
    for (const slot of ROOM_SHADOW_SLOTS) {
      const spot = spots.current[slot]
      if (!spot) continue
      // Keep all 3 slots uniformly visible while inside a room (regardless of how many lamps are
      // lit) so toggling lamps ON/OFF never flips LightsNode.customCacheKey(), while hiding all 3
      // outdoors after a short hysteresis avoids idle SpotLightNode work in exterior orbit frames.
      spot.visible = spotsVisible.current
      let lamp = assigned.current[slot]
      if (!lamp || !selected.includes(lamp)) lamp = incoming.shift()
      assigned.current[slot] = lamp
      if (!lamp) {
        if (spot.shadow.needsUpdate) {
          signatures.current[slot] = ''
          casterInputs.current[slot] = ''
        }
        spot.shadow.intensity = 0
        spot.shadow.needsUpdate = false
        spot.intensity = 0
        continue
      }
      const { x, y, z } = lamp.position
      const range = Math.min(lamp.range, 16)
      spot.color.copy(lamp.color)
      spot.shadow.intensity = 1
      spot.intensity = Math.min(7, accentIntensity(lamp))
      const inputs = `${room}:${x},${y},${z}:${floor}:${range}:${state.geometryRevision}:${section}`
      const globalKey = `${inputs}:${casters.current}:${getLayoutRevision()}`
      if (casterInputs.current[slot] === globalKey) continue
      casterInputs.current[slot] = globalKey
      const casterKey = hasScopedLists
        ? roomLampCasterSignature(
            x,
            y,
            z,
            floor,
            range,
            fixedCasters.current,
            movingCasters.current,
            staticParents.current,
          )
        : casters.current
      const signature = `${inputs}:${casterKey}`
      if (signatures.current[slot] === signature) continue
      signatures.current[slot] = signature
      spot.position.set(x, y - 0.18, z)
      spot.target.position.set(x, floor, z)
      spot.target.updateMatrixWorld()
      spot.updateMatrixWorld()
      spot.distance = range
      spot.shadow.camera.near = 0.25
      spot.shadow.camera.layers.enable(SHADOW_ONLY_LAYER)
      spot.shadow.updateMatrices(spot)
      spot.shadow.normalBias = shadowNormalBias(
        spot.shadow.camera,
        spot.shadow.mapSize.x,
        spot.shadow.mapSize.y,
        spot.position.y - floor,
      )
      spot.shadow.needsUpdate = true
    }
  }, 7)
  return ROOM_SHADOW_SLOTS.map((slot) => (
    <spotLight
      key={slot}
      angle={Math.PI * 0.44}
      castShadow={enabled}
      decay={2}
      intensity={0}
      penumbra={0.85}
      ref={(light) => {
        spots.current[slot] = light
      }}
      shadow-autoUpdate={false}
      shadow-bias={-0.00008}
      shadow-filterNode={contactShadowFilter}
      shadow-intensity={0}
      shadow-mapSize={[1024, 1024]}
      shadow-needsUpdate={false}
      shadow-radius={2}
      target={targets[slot]}
      visible={false}
    />
  ))
}

export function Lights() {
  const theme = useViewer((state) => state.sceneAppearance)
  const shadows = useViewer((state) => state.shadows)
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
  const lightSlots = useMemo(
    () =>
      Array.from(
        { length: daylight ? 1 : atmosphere ? 2 : theme.lights.length },
        (_, index) => index,
      ),
    [atmosphere, daylight, theme.lights.length],
  )

  const lightRefs = useRef<Array<DirectionalLight | null>>([])
  const shadowCamera = useRef<OrthographicCamera>(null)
  // Initial ortho half-size; overridden each refresh to fit the building.
  const shadowCameraSize = 50

  // Building bounds the shadow frustum is fit to, recomputed on an interval.
  const shadowFocus = useRef(new THREE.Vector3()) // sphere centre
  const shadowRadius = useRef(SHADOW_FALLBACK_RADIUS) // sphere radius
  const shadowDir = useRef(new THREE.Vector3()) // scratch: key-light direction
  const boundsBox = useRef(new THREE.Box3()) // scratch: union AABB
  const boundsSphere = useRef(new THREE.Sphere()) // scratch: fitted sphere
  const pendingRefitRef = useRef<ReturnType<typeof pendingPerfWork> | null>(null)
  pendingRefitRef.current ??= pendingPerfWork('shadow-refit')
  const pendingRefit = pendingRefitRef.current
  const refitAfterEdit = useRef(false)
  const geometryWait = useRef(0)
  const geometryTimedOut = useRef(false)
  const boundsReady = useRef(false)
  const lastBoundsTime = useRef(-1) // last refresh timestamp (-1 = never)
  // The key and active room lamps share the same caster-change scan.
  const shadowCasters = useRef<THREE.Mesh[]>([])
  const fixedCasters = useRef<THREE.Mesh[]>([])
  const staticParents = useRef<THREE.Object3D[]>([])
  const staticSignature = useRef(0)
  const casterState = useRef(0)
  const lastCasterRevision = useRef('')
  const lastBoundsCasterState = useRef(Number.NaN)
  const shadowCasterTime = useRef(-1)
  const lastShadowSignature = useRef(Number.NaN)
  const lastSectionSignature = useRef('')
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
      boundsReady.current = false
      geometryWait.current = 0
      requestShadowUpdate()
      pendingRefit.set(
        shadows &&
          !SHADOWS_DISABLED &&
          !theme.lights[0]?.shadow?.camera &&
          (Boolean(atmosphere) || Boolean(theme.lights[0]?.castShadow)),
      )
    }
    const stops = [
      useScene.subscribe((next, previous) => {
        if (next.nodes !== previous.nodes && casterEdit(next.nodes, previous.nodes)) {
          refitAfterEdit.current = true
          invalidate()
        }
      }),
      useLiveTransforms.subscribe(invalidate),
      useLiveNodeOverrides.subscribe(invalidate),
      useLiveTerrain.subscribe(invalidate),
    ]
    return () => {
      for (const stop of stops) stop()
      pendingRefit.set(false)
      clearShadowPendingWork()
    }
  }, [pendingRefit, shadows, atmosphere, theme])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a toggle rebuilds the maps
  useEffect(requestShadowUpdate, [shadows])

  useFrame(
    () => {
      if (!PERF_OVERLAY_ENABLED) return
      boundsReady.current =
        useScene.getState().dirtyNodes.size === 0 &&
        getPendingWallRebuildCount() === 0 &&
        !hasPendingRoofMerges()
    },
    PERF_OVERLAY_ENABLED ? 6 : -1,
  )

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
    // Fit the single key-light shadow frustum to the BUILDING geometry rather
    // than the camera. The source controls its direction; only its distance and
    // frustum extents are derived here.
    const canRefit =
      shadows &&
      !SHADOWS_DISABLED &&
      !sourceCamera &&
      (Boolean(atmosphere) || Boolean(theme.lights[0]?.castShadow))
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
      const revision = `${useViewer.getState().geometryRevision}:${getLayoutRevision()}`
      const refresh =
        revision !== lastCasterRevision.current ||
        (!observed && now - shadowCasterTime.current >= BOUNDS_REFRESH_INTERVAL)
      if (refresh) {
        shadowCasterTime.current = now
        lastCasterRevision.current = revision
        staticSignature.current = collectShadowCasters(
          state.scene,
          shadowCasters.current,
          staticParents.current,
          fixedCasters.current,
        )
      }
      let signature = staticSignature.current
      for (let i = 0; i < fixedCasters.current.length; i++) {
        const mesh = fixedCasters.current[i]!
        if (mesh.visible) {
          signature +=
            (i + 1) *
            (1 +
              batchSignature(mesh) +
              (mesh.layers.mask & ((1 << SCENE_LAYER) | (1 << SHADOW_ONLY_LAYER))) * 0.01)
        }
      }
      if (shadowCasters.current.length) signature += casterSignature(shadowCasters.current)
      _visCache.clear()
      for (let i = 0; i < staticParents.current.length; i++) {
        const parent = staticParents.current[i]!
        if (isObjectVisible(parent, _visCache))
          signature += (i + 1) * (1 + transformSignature(parent))
      }
      casterState.current = signature
      if (
        !sourceCamera &&
        (!dirty || timeout) &&
        (!PERF_OVERLAY_ENABLED || boundsReady.current || timeout) &&
        (settledEdit ||
          refresh ||
          (now - lastBoundsTime.current >= BOUNDS_REFRESH_INTERVAL &&
            (!observed || lastBoundsCasterState.current !== casterState.current)))
      ) {
        lastBoundsCasterState.current = casterState.current
        lastBoundsTime.current = now
        if (settledEdit) {
          refitAfterEdit.current = false
          requestShadowUpdate()
        }
        geometryTimedOut.current = dirty
        pendingRefit.set(false)
        const box = boundsBox.current.makeEmpty()
        const counted = new Set<THREE.Object3D>()
        for (const [id, obj] of sceneRegistry.nodes) {
          if (SHADOW_EXCLUDED_TYPES.some((type) => sceneRegistry.byType[type]!.has(id))) continue
          counted.add(obj)
        }
        // A counted node's subtree already holds the nodes below it: walk each mesh once, not
        // once per counted ancestor (building, level, wall, item…).
        const compilers = new Set<RenderCompiler>()
        for (const obj of counted) {
          let nested = false
          for (let p = obj.parent; p && !nested; p = p.parent) nested = counted.has(p)
          if (!nested) {
            // A stand-in's bounds come from its compiled parts, not its world matrix.
            if (settledEdit && !obj.userData.compilerStandIn) obj.updateWorldMatrix(true, true)
            expandByWorldBounds(box, obj, compilers)
          }
        }
        // Every compiled node has a registered stand-in, so the pages' world bounds are the
        // union of their parts: one box per page instead of one per part.
        for (const compiler of compilers) compiler.expandWorldBounds(box)
        // Baked artifacts stay out of the registry: frame their shadow casters instead.
        if (box.isEmpty()) expandByShadowCasters(state.scene, box)
        box.getBoundingSphere(boundsSphere.current)
        const center = boundsSphere.current.center
        const radius = boundsSphere.current.radius
        const finiteBounds =
          !box.isEmpty() &&
          Number.isFinite(center.x) &&
          Number.isFinite(center.y) &&
          Number.isFinite(center.z) &&
          Number.isFinite(radius)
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
          shadowDir.current.fromArray(themeKey.position)
          if (themeKey.target) {
            const [x, y, z] = themeKey.target
            shadowDir.current.x -= x
            shadowDir.current.y -= y
            shadowDir.current.z -= z
          }
        } else {
          shadowDir.current.set(0, 1, 0)
        }
        if (shadowDir.current.lengthSq() === 0) shadowDir.current.set(0, 1, 0)
        shadowDir.current.normalize().multiplyScalar(distance)
        if (!sourceCamera) {
          light.position.copy(focus).add(shadowDir.current)
          light.target.position.copy(focus)
          light.target.updateMatrixWorld()
        } else if (directionOverride && themeKey) {
          const [x, y, z] = themeKey.position
          const [tx, ty, tz] = themeKey.target ?? [0, 0, 0]
          shadowDir.current.normalize().multiplyScalar(Math.hypot(x - tx, y - ty, z - tz) || 1)
          light.position.set(tx, ty, tz).add(shadowDir.current)
        }

        const cam = light.shadow?.camera as THREE.OrthographicCamera | undefined
        if (cam) {
          light.shadow.mapSize.setScalar(
            daylightShadow?.mapSize ?? sourceShadow?.mapSize ?? THEME_MAP_SIZE,
          )
          light.shadow.bias = daylightShadow?.bias ?? sourceShadow?.bias ?? SHADOW_DEPTH_BIAS
          light.shadow.radius = daylightShadow?.radius ?? sourceShadow?.radius ?? 2
          cam.layers.enable(SHADOW_ONLY_LAYER)
          if (!sourceCamera && !boundsBox.current.isEmpty()) {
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
          light.shadow.normalBias =
            sourceShadow?.normalBias ??
            shadowNormalBias(
              cam,
              light.shadow.mapSize.x,
              light.shadow.mapSize.y,
              1,
              daylightShadow?.normalBias,
            )
          light.updateMatrixWorld()
          const signature = shadowSignature(light, cam) + casterState.current
          const stateNow = useViewer.getState()
          const sectionSignature = `${stateNow.geometryRevision}:${viewerShadowSignature(stateNow)}`
          if (
            signature !== lastShadowSignature.current ||
            sectionSignature !== lastSectionSignature.current
          ) {
            lastSectionSignature.current = sectionSignature
            lastShadowSignature.current = signature
            light.shadow.needsUpdate = true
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
        const shadowIntensity = daylightShadow
          ? 1
          : (sourceShadow?.intensity ?? (intensity <= 1 ? intensity : MAX_SHADOW_INTENSITY))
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

  const keyCastsShadow =
    !SHADOWS_DISABLED && (atmosphere ? true : Boolean(theme.lights[0]?.castShadow))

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
            key={index}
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
          fixedCasters={fixedCasters}
          movingCasters={shadowCasters}
          staticParents={staticParents}
        />
      ) : null}
      <UndergroundAmbiance />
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
 * Place the light on its direction around the building and fit the ortho shadow
 * camera to the building box (+2 m of ground) projected into light space — the tightest frustum,
 * so the map's texels all land on the building. Its depth reaches on to where the casters' shadows
 * meet the ground: a receiver beyond the far plane reads as fully lit, which cut long shadows off
 * square. A shadow keeps its caster's light-space x/y, so only the depth grows, not the texels.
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
  // lookAt only writes rotation. Reset the scratch matrix before taking its inverse rotation.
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

/** Merged glTF batches have fixed geometry and local transforms under a moving level or pivot. */
function collectShadowCasters(
  root: THREE.Object3D,
  moving: THREE.Mesh[],
  parents: THREE.Object3D[],
  fixed: THREE.Mesh[],
) {
  moving.length = 0
  fixed.length = 0
  const anchors = new Set<THREE.Object3D>()
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (
      !mesh.isMesh ||
      !mesh.castShadow ||
      !(mesh.layers.isEnabled(SCENE_LAYER) || mesh.layers.isEnabled(SHADOW_ONLY_LAYER))
    )
      return
    if (
      (mesh.static || mesh.userData.glbBatch || mesh.userData.nodeBatch) &&
      mesh.parent &&
      !mesh.morphTargetInfluences &&
      !(mesh as THREE.SkinnedMesh).isSkinnedMesh &&
      !(mesh as THREE.InstancedMesh).isInstancedMesh
    ) {
      fixed.push(mesh)
      anchors.add(mesh.parent)
    } else {
      moving.push(mesh)
    }
  })
  parents.length = 0
  for (const anchor of anchors) parents.push(anchor)
  return casterSignature(fixed)
}

/**
 * A number that changes whenever the sun's shadow map would: the light's world placement and
 * projection, its map settings, and each caster's world transform, shown state (through its
 * ancestors) and geometry. Cheap enough per frame: a few reads per caster, no allocation.
 */
function shadowSignature(light: THREE.DirectionalLight, cam: THREE.OrthographicCamera): number {
  // A weighted sum, not a multiply-and-wrap hash: it stays exact to ~1e-7 at these magnitudes,
  // so a door turning by a fraction of a degree still changes it.
  let h = light.shadow.mapSize.x + light.shadow.bias * 1e4 + light.shadow.normalBias * 1e3
  h += light.shadow.radius * 7
  const lm = light.matrixWorld.elements
  const pm = cam.projectionMatrix.elements
  for (let i = 0; i < 16; i++) h += (i + 1) * (lm[i]! * 1.013 + pm[i]! * 0.917)
  const target = light.target.position
  return h + target.x * 11 + target.y * 13 + target.z * 17
}

function batchSignature(mesh: THREE.Mesh) {
  const batch = mesh as THREE.Mesh & {
    isBatchedMesh?: boolean
    _matricesTexture?: THREE.Texture
    _indirectTexture?: THREE.Texture
    _visibilityChanged?: boolean
  }
  let version = mesh.userData.batchVersion ?? 0
  if (batch.isBatchedMesh) {
    version +=
      (batch._matricesTexture?.version ?? 0) * 3 +
      (batch._indirectTexture?.version ?? 0) * 5 +
      Number(!!batch._visibilityChanged)
  }
  return version
}

const instanceBounds = new WeakMap<
  THREE.InstancedMesh,
  { version: number; count: number; geometry: THREE.BufferGeometry }
>()
const _lampBox = new THREE.Box3()
const _casterBox = new THREE.Box3()
const _visCache = new Map<THREE.Object3D, boolean>()

function isObjectVisible(object: THREE.Object3D, cache?: Map<THREE.Object3D, boolean>): boolean {
  if (!cache) {
    for (let x: THREE.Object3D | null = object; x; x = x.parent) {
      if (!x.visible) return false
    }
    return true
  }
  const cached = cache.get(object)
  if (cached !== undefined) return cached
  const visible = object.visible && (!object.parent || isObjectVisible(object.parent, cache))
  cache.set(object, visible)
  return visible
}

function objectIntersectsLamp(object: THREE.Object3D, lampBox: THREE.Box3): boolean {
  const skin = object as THREE.SkinnedMesh
  if (skin.isSkinnedMesh) return true
  const owned = object as THREE.Object3D & {
    boundingBox?: THREE.Box3 | null
    computeBoundingBox?: () => void
    geometry?: THREE.BufferGeometry
  }
  const instances = object as THREE.InstancedMesh
  if (instances.isInstancedMesh) {
    // Three does not invalidate the aggregate box when instance transforms change.
    const cached = instanceBounds.get(instances)
    const { instanceMatrix, count, geometry } = instances
    if (
      !instances.boundingBox ||
      cached?.version !== instanceMatrix.version ||
      cached.count !== count ||
      cached.geometry !== geometry
    ) {
      instances.computeBoundingBox()
      instanceBounds.set(instances, { version: instanceMatrix.version, count, geometry })
    }
  }
  if (owned.boundingBox !== undefined) {
    if (!owned.boundingBox) owned.computeBoundingBox?.()
    if (!owned.boundingBox || owned.boundingBox.isEmpty()) return true
    _casterBox.copy(owned.boundingBox)
  } else {
    const geometry = owned.geometry
    if (!geometry) return true
    if (!geometry.attributes?.position) return true
    if (geometry.boundingBox === null) geometry.computeBoundingBox()
    if (!geometry.boundingBox || geometry.boundingBox.isEmpty()) return true
    _casterBox.copy(geometry.boundingBox)
  }
  _casterBox.applyMatrix4(object.matrixWorld)
  return lampBox.intersectsBox(_casterBox)
}

function casterPoseSignature(mesh: THREE.Mesh): number {
  const geometry = mesh.geometry
  const position = geometry.attributes.position
  const version = position && ('data' in position ? position.data.version : position.version)
  let pose =
    batchSignature(mesh) +
    transformSignature(mesh) +
    mesh.layers.mask +
    mesh.geometry.id * 0.019 +
    (version ?? 0) +
    (geometry.index?.version ?? 0)
  const instances = mesh as THREE.InstancedMesh
  if (instances.isInstancedMesh) pose += instances.instanceMatrix.version + instances.count * 0.13
  const skin = mesh as THREE.SkinnedMesh
  if (skin.isSkinnedMesh) {
    for (let b = 0; b < skin.skeleton.bones.length; b++)
      pose += (b + 1) * transformSignature(skin.skeleton.bones[b]!)
  }
  const weights = mesh.morphTargetInfluences
  if (weights) for (let j = 0; j < weights.length; j++) pose += (j + 1) * weights[j]!
  return pose
}

function roomLampCasterSignature(
  x: number,
  y: number,
  z: number,
  floor: number,
  range: number,
  fixedCasters: readonly THREE.Mesh[],
  movingCasters: readonly THREE.Mesh[],
  staticParents: readonly THREE.Object3D[],
): number {
  _lampBox.min.set(x - range, Math.min(floor - 0.5, y - 0.18 - range), z - range)
  _lampBox.max.set(x + range, y + 0.5, z + range)
  _visCache.clear()
  let h = 0
  for (let i = 0; i < fixedCasters.length; i++) {
    const mesh = fixedCasters[i]!
    if (!mesh.castShadow || !mesh.visible || !objectIntersectsLamp(mesh, _lampBox)) continue
    h +=
      (i + 1) *
      (1 +
        batchSignature(mesh) +
        (mesh.layers.mask & ((1 << SCENE_LAYER) | (1 << SHADOW_ONLY_LAYER))) * 0.01)
  }
  for (let i = 0; i < movingCasters.length; i++) {
    const mesh = movingCasters[i]!
    if (
      !mesh.castShadow ||
      !isObjectVisible(mesh, _visCache) ||
      !objectIntersectsLamp(mesh, _lampBox)
    )
      continue
    h += ((i % 89) + 1) * casterPoseSignature(mesh)
  }
  for (let i = 0; i < staticParents.length; i++) {
    const parent = staticParents[i]!
    if (!isObjectVisible(parent, _visCache)) continue
    let intersects = false
    for (const child of parent.children) {
      const candidate = child as THREE.Mesh
      if (candidate.isMesh && candidate.castShadow && objectIntersectsLamp(candidate, _lampBox)) {
        intersects = true
        break
      }
    }
    if (!intersects) continue
    h += (i + 1) * (1 + transformSignature(parent))
  }
  return h
}

function casterSignature(casters: readonly THREE.Mesh[]) {
  _visCache.clear()
  let h = 0
  for (let i = 0; i < casters.length; i++) {
    const mesh = casters[i]!
    if (!mesh.castShadow || !isObjectVisible(mesh, _visCache)) continue
    h += ((i % 89) + 1) * casterPoseSignature(mesh)
  }
  return h
}

function transformSignature(object: THREE.Object3D) {
  const m = object.matrixWorld.elements
  let sum = 0
  for (let i = 0; i < 15; i++) sum += (i + 1) * m[i]!
  return sum
}

const _objectBox = new THREE.Box3()

/**
 * `Box3.expandByObject` without its `updateWorldMatrix` on every object visited, which recomposed
 * ~10k matrices per refresh: the frame's render already brought world matrices up to date
 * (scene-matrices.ts), and bounds a frame old are fine for fitting the shadow frustum.
 */
function expandByWorldBounds(
  box: THREE.Box3,
  root: THREE.Object3D,
  compilers: Set<RenderCompiler>,
) {
  traverseCompiled(
    root,
    (object) => {
      // Batch buffers may retain released slots; the source meshes own the current bounds.
      if (object.userData.shadowBoundsSource === false) return
      const geometry = (object as THREE.Mesh).geometry as THREE.BufferGeometry | undefined
      if (geometry === undefined) return
      const owned = object as THREE.Object3D & {
        boundingBox?: THREE.Box3 | null
        computeBoundingBox?: () => void
      }
      if (owned.boundingBox !== undefined) {
        if (owned.boundingBox === null) owned.computeBoundingBox?.()
        if (!owned.boundingBox) return
        _objectBox.copy(owned.boundingBox)
      } else {
        if (geometry.boundingBox === null) geometry.computeBoundingBox()
        _objectBox.copy(geometry.boundingBox!)
      }
      _objectBox.applyMatrix4(object.matrixWorld)
      box.union(_objectBox)
    },
    // Compiled parts are framed by their pages; materializing every stand-in costs a mesh each.
    (standIn) => compilers.add(standIn.compiler),
  )
}

/** Shadow-casting meshes of a scene (skipping the effectively infinite grounds). */
function expandByShadowCasters(scene: THREE.Object3D, box: THREE.Box3) {
  const mesh = new THREE.Box3()
  scene.traverseVisible((object) => {
    const candidate = object as THREE.Mesh
    if (!candidate.isMesh || !candidate.castShadow) return
    mesh.setFromObject(candidate)
    if (mesh.isEmpty() || mesh.max.x - mesh.min.x > 500 || mesh.max.z - mesh.min.z > 500) return
    box.union(mesh)
  })
}

/** An edit can need an immediate fit; paint keeps the regular bounds interval. */
function casterEdit(next: Record<string, unknown>, previous: Record<string, unknown>): boolean {
  for (const id of new Set([...Object.keys(next), ...Object.keys(previous)]))
    if (nodeGeometryChanged(next[id] as never, previous[id] as never, 'shadow')) return true
  return false
}
