import { useScene } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useLayoutEffect, useMemo } from 'react'
import * as THREE from 'three'
import {
  getRoomShadowSpots,
  subscribeRoomShadowSpots,
} from '../../../lib/daylight/room-shadow-lighting'
import { gateRoomSpot, roomSpotMode } from '../../../lib/daylight/room-spot-gate'
import { createShadowPace, paceShadow } from '../../../lib/shadow-pace'
import { isDriveable } from './driveable-car'

const INTENSITY = 28

export type Headlights = ReturnType<typeof createHeadlights>
const mounted = new WeakMap<THREE.Object3D, Headlights>()
const driven = new WeakMap<THREE.Object3D, Headlights>()

/** The spots of the rooms that stay in the light set while the eye is outside. */
const spotsOf = (scene: THREE.Object3D) =>
  roomSpotMode() === 'toggled' ? [] : getRoomShadowSpots(scene as THREE.Scene)

/** Sets a light that stands in the world to shine as `like` does. */
function shineAs(light: THREE.SpotLight, like: THREE.SpotLight) {
  light.color.copy(like.color)
  for (const key of ['intensity', 'distance', 'angle', 'penumbra', 'decay'] as const)
    light[key] = like[key]
  like.getWorldPosition(light.position)
  like.target.getWorldPosition(light.target.position)
  light.updateMatrixWorld()
  light.target.updateMatrixWorld()
}

/**
 * The room spots that are dark, lent to the headlights for one draw.
 *
 * Every light of the scene is in the program of every lit surface, and Apple's compiler dies on some
 * of the lengths that a program can have ("Failed to encode", which Chrome reports as
 * XPC_ERROR_CONNECTION_INTERRUPTED before it drops the WebGPU device). The three spots of the rooms
 * are in those programs already, and give no light while the eye is outside: through them the
 * headlights add nothing to any program.
 */
export function createSpotLoans() {
  const loans = [0, 1].map(() => ({
    spot: null as THREE.SpotLight | null,
    own: new THREE.SpotLight(),
    /** Of the last spot it had. Drawing its shadow map on every frame costs a tenth of it. */
    paced: null as THREE.SpotLight | null,
    pace: createShadowPace(),
  }))
  return {
    /** After the rooms have claimed theirs. */
    lend(spots: readonly THREE.SpotLight[], lamps: readonly THREE.SpotLight[]) {
      const dark = spots.filter((spot) => spot.visible && spot.intensity === 0)
      loans.forEach((loan, i) => {
        const lamp = lamps[i]
        // The rooms fill the first ones first, and those are the ones that always have a shadow map.
        const spot = lamp?.intensity ? dark.at(-1 - i) : undefined
        if (!(lamp && spot)) return
        loan.spot = spot
        if (loan.paced !== spot) Object.assign(loan, { paced: spot, pace: createShadowPace() })
        paceShadow(spot, loan.pace)
        shineAs(loan.own, spot)
        shineAs(spot, lamp)
      })
    },
    /** Before the rooms look at them again: they do not aim a spot twice at the same lamp. */
    giveBack() {
      for (const loan of loans) {
        if (!loan.spot) continue
        shineAs(loan.spot, loan.own)
        paceShadow(loan.spot, null)
        loan.spot = null
      }
    },
  }
}

/** Two real beams, in the car's frame and ahead of its windshield, where they miss the mist on it. */
export function createHeadlights() {
  const root = new THREE.Group()
  root.name = 'driving-headlights'
  const lamps = [-1, 1].map((side) => {
    const lamp = new THREE.SpotLight(0xf4f8ff, 0, 48, 0.52, 0.55, 1.6)
    lamp.name = 'driving-headlight'
    lamp.castShadow = false
    // They move every frame: not for the pool, which follows the lamps of the house.
    lamp.userData.__pascalNativeLight = true
    lamp.position.set(side * 0.72, 0.62, -2.15)
    lamp.target.position.set(side * 1.1, -0.6, -24)
    gateRoomSpot(lamp)
    root.add(lamp, lamp.target)
    return lamp
  })
  return {
    root,
    lamps,
    update(on: boolean, dt: number) {
      for (const lamp of lamps) {
        const next = THREE.MathUtils.damp(lamp.intensity, on ? INTENSITY : 0, 16, dt)
        lamp.intensity = !on && next < 0.05 ? 0 : next
      }
    },
    dispose() {
      root.removeFromParent()
      for (const lamp of lamps) lamp.dispose()
    },
  }
}

/** Its lamps are lights of the scene only while that has no room spots to shine through. */
function joinScene(scene: THREE.Object3D, { lamps }: Headlights) {
  const sync = () => {
    const alone = !spotsOf(scene).length
    for (const lamp of lamps) lamp.visible = alone
  }
  sync()
  return subscribeRoomShadowSpots(scene as THREE.Scene, sync)
}

/** The scene's own pair for one drive, or a new one. `release` leaves the scene's own dark. */
export function borrowHeadlights(scene: THREE.Object3D) {
  const resident = mounted.get(scene)
  const headlights = resident ?? createHeadlights()
  const leave = resident ? undefined : joinScene(scene, headlights)
  if (!resident) scene.add(headlights.root)
  driven.set(scene, headlights)
  const release = () => {
    if (driven.get(scene) === headlights) driven.delete(scene)
    leave?.()
    if (!resident) return headlights.dispose()
    for (const lamp of headlights.lamps) lamp.intensity = 0
  }
  return { ...headlights, release }
}

/**
 * Lights the scene with the headlights of the car that is driven in it. Where there are no room spots
 * to do it with, a scene that loads with a car keeps a dark pair: lights that join a drawn scene
 * compile every surface again, which freezes it, and these are compiled along with it. Decided per
 * scene and not per edit, or placing a car in the editor would do just that.
 */
export function CarHeadlights() {
  const scene = useThree((state) => state.scene)
  // The site of the scene: an edit can add a root, and only another scene changes the first.
  const site = useScene((state) => state.rootNodeIds[0])
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again when another scene is loaded
  const hasCar = useMemo(() => Object.values(useScene.getState().nodes).some(isDriveable), [site])
  const headlights = useMemo(() => (hasCar ? createHeadlights() : null), [hasCar])
  useLayoutEffect(() => {
    if (!headlights) return
    mounted.set(scene, headlights)
    const leave = joinScene(scene, headlights)
    return () => {
      leave()
      mounted.delete(scene)
    }
  }, [headlights, scene])
  const loans = useMemo(createSpotLoans, [])
  useLayoutEffect(() => loans.giveBack, [loans])
  // The rooms claim their spots at 7.
  useFrame(loans.giveBack, 6.9)
  useFrame(() => loans.lend(spotsOf(scene), driven.get(scene)?.lamps ?? []), 7.1)
  return headlights && <primitive object={headlights.root} />
}
