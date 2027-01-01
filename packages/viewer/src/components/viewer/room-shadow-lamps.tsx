import { useFrame, useThree } from '@react-three/fiber'
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import * as THREE from 'three/webgpu'
import { willDrawMoving } from '../../engine/view-motion'
import { isCameraCut } from '../../lib/daylight/frame-history'
import {
  SPOT_DROP,
  type SpotFrame,
  type SpotHold,
  spotIntensity,
  updateSpotHolds,
  viewOf,
} from '../../lib/daylight/lamp-continuity'
import { accentIntensity } from '../../lib/daylight/room-accent'
import { supportsRoomShadowSpots } from '../../lib/daylight/room-context'
import { registerRoomShadowSpots } from '../../lib/daylight/room-shadow-lighting'
import { gateRoomSpot, roomSpotMode } from '../../lib/daylight/room-spot-gate'
import { daylightRooms, type RoomLamp } from '../../lib/daylight/rooms'
import { daylightUniforms } from '../../lib/daylight/runtime'
import { maxRoomShadowSpotsForRenderer } from '../../lib/daylight/sampler-budget'
import { contactShadowFilter, shadowNormalBias } from '../../lib/daylight/shadow-pcss'
import { requestViewerFrame } from '../../lib/frame-demand'
import { SHADOW_ONLY_LAYER } from '../../lib/layers'
import { pendingSceneWork } from '../../lib/perf-pending-work'
import { getShadowSceneRevision } from '../../lib/scene-matrices'
import { setShadowOwner, stageShadowInputs } from '../../lib/shadow-cache'
import { viewerShadowSignature } from '../../lib/xray'
import useViewer from '../../store/use-viewer'
import { casterSignature } from './shadow-bounds-fit'

const readGeometryRevision = () => useViewer.getState().geometryRevision
const _lampBox = new THREE.Box3()

/**
 * The lamp a slot still shines for. A rebuilt room list brings new objects for the same fixtures;
 * a lamp that moved, went out or left the scene is an edit, and gives its slot up at once.
 */
function litLamp(lamp: RoomLamp) {
  let same: RoomLamp | undefined
  for (const room of daylightRooms.rooms) {
    if (room?.lamps.includes(lamp)) {
      same = lamp
      break
    }
    same ??= room?.lamps.find(
      (other) =>
        lamp.itemId && other.itemId === lamp.itemId && other.position.equals(lamp.position),
    )
  }
  return same?.on && accentIntensity(same) > 0 ? same : undefined
}

const keepLitSpots: SpotFrame['keep'] = {
  current: litLamp,
  waiting: () => requestViewerFrame('shadow-hold'),
}

const ROOM_SHADOW_SLOTS = [0, 1, 2] as const
const ROOM_SPOT_EXIT_HYSTERESIS_SEC = 2
const SPOT_MODE = roomSpotMode()
/** The longest reach a fed lamp can have (`LAMP_REACH` in room-scene.ts). */
const SPOT_MAX_REACH = 32
/** Up to 16 m a spot keeps this near plane; past it, near grows with far to hold the depth ratio. */
const SPOT_NEAR = 0.25
const spotNear = (range: number) => Math.max(SPOT_NEAR, range / 64)

export function ActiveRoomShadowLamps({
  enabled,
  casters,
  fallback,
}: {
  enabled: boolean
  casters: RefObject<number>
  fallback: RefObject<THREE.Mesh[]>
}) {
  const scoped = useRef<Array<{ pose: string; sceneKey: number; key: number }>>([])
  const shadowSlots = useThree((state) => maxRoomShadowSpotsForRenderer(state.gl))
  const spots = useRef<Array<THREE.SpotLight | null>>([])
  const holds = useRef<(SpotHold | undefined)[]>([undefined, undefined, undefined])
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
  const lastPose = useRef<THREE.Matrix4 | null>(null)
  // Ultra's still-image average and captures both wait for pending work, so neither keeps a half fade.
  const fades = useMemo(() => pendingSceneWork('lamp-fades'), [])
  useEffect(() => () => fades.set(false), [fades])
  useFrame(({ camera, gl, scene, invalidate }, delta) => {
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
    const last = lastPose.current
    const cut = !spotsAllowed || !last || isCameraCut(last, camera.matrixWorld)
    const ultra = daylightUniforms.ultraCloseLight.value > 0
    const fading = updateSpotHolds(holds.current, {
      room: active ? room : -1,
      floor,
      eye,
      view: ultra ? viewOf(camera) : undefined,
      oneShadow: shadowSlots === 1,
      motion: cut ? 'cut' : last.equals(camera.matrixWorld) ? 'still' : 'walk',
      delta,
      lampsOf: (index) => daylightRooms.rooms[index]?.lamps,
      strength: accentIntensity,
      // Ultra hands the spots on during a walk: each goes dark before its map is drawn again.
      keep: !ultra && willDrawMoving(camera) ? keepLitSpots : undefined,
    })
    lastPose.current = (last ?? new THREE.Matrix4()).copy(camera.matrixWorld)
    fades.set(fading)
    if (fading) invalidate()
    const state = useViewer.getState()
    const section = viewerShadowSignature(state)
    const standalone = getShadowSceneRevision(scene) === undefined
    for (const slot of ROOM_SHADOW_SLOTS) {
      const spot = spots.current[slot]
      if (!spot) continue
      // Keep all 3 slots uniformly visible while inside a room (regardless of how many lamps are
      // lit) so toggling lamps ON/OFF never flips LightsNode.customCacheKey(), while hiding all 3
      // outdoors after a short hysteresis avoids idle SpotLightNode work in exterior orbit frames.
      // A shared set of lights keeps them: hiding them compiles every surface a second time.
      spot.visible = SPOT_MODE !== 'toggled' || spotsVisible.current
      const hold = holds.current[slot]
      if (!hold?.level) {
        if (spot.shadow.needsUpdate) {
          signatures.current[slot] = ''
          casterInputs.current[slot] = ''
        }
        spot.shadow.intensity = 0
        spot.shadow.needsUpdate = false
        spot.intensity = 0
        continue
      }
      const { lamp, floor } = hold
      const { x, y, z } = lamp.position
      const range = Math.min(lamp.range, SPOT_MAX_REACH)
      const signature = `${x},${y},${z}:${floor}:${range}`
      let casterKey: number | undefined
      if (spot.castShadow && standalone) {
        const previous = scoped.current[slot]
        const sceneKey = casters.current
        if (previous?.pose === signature && previous.sceneKey === sceneKey) {
          casterKey = previous.key
        } else {
          _lampBox.min.set(x - range, Math.min(floor - 0.5, y - SPOT_DROP - range), z - range)
          _lampBox.max.set(x + range, y + 0.5, z + range)
          casterKey = casterSignature(fallback.current, _lampBox)
          scoped.current[slot] = { pose: signature, sceneKey, key: casterKey }
        }
      }
      if (spot.castShadow) setShadowOwner(spot, hold.owner)
      spot.color.copy(lamp.color)
      spot.shadow.intensity = spot.castShadow ? 1 : 0
      spot.intensity = spotIntensity(accentIntensity(lamp), hold.level)
      if (signatures.current[slot] === signature) {
        if (spot.castShadow) {
          stageShadowInputs(spot, casterKey, section, state.geometryRevision, readGeometryRevision)
        }
        continue
      }
      signatures.current[slot] = signature
      spot.position.set(x, y - SPOT_DROP, z)
      spot.target.position.set(x, floor, z)
      spot.target.updateMatrixWorld()
      spot.updateMatrixWorld()
      spot.distance = range
      if (!spot.castShadow) continue
      spot.shadow.camera.near = spotNear(range)
      spot.shadow.camera.layers.enable(SHADOW_ONLY_LAYER)
      spot.shadow.updateMatrices(spot)
      spot.shadow.normalBias = shadowNormalBias(
        spot.shadow.camera,
        spot.shadow.mapSize.x,
        spot.shadow.mapSize.y,
        spot.position.y - floor,
      )
      stageShadowInputs(spot, casterKey, section, state.geometryRevision, readGeometryRevision)
    }
  }, 7)
  return ROOM_SHADOW_SLOTS.map((slot) => (
    <spotLight
      key={slot}
      name="Daylight.RoomShadow"
      angle={Math.PI * 0.44}
      castShadow={enabled && slot < shadowSlots}
      decay={2}
      intensity={0}
      penumbra={0.85}
      ref={(light) => {
        spots.current[slot] = light
        if (light && SPOT_MODE === 'gated') gateRoomSpot(light)
      }}
      shadow-autoUpdate={false}
      shadow-bias={-0.00008}
      shadow-filterNode={contactShadowFilter}
      shadow-intensity={0}
      shadow-mapSize={[1024, 1024]}
      shadow-needsUpdate={false}
      shadow-radius={2}
      target={targets[slot]}
      visible={SPOT_MODE !== 'toggled'}
    />
  ))
}
