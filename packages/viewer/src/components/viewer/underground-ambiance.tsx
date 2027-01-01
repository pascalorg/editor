'use client'

import {
  type AnyNode,
  type AnyNodeId,
  buildingGroundBox,
  type GroundBox,
  groundHeightAt,
  levelStackGroundBox,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import { type Mesh, type PerspectiveCamera, Vector3 } from 'three'
import { createImmersionAudio } from '../../lib/daylight/immersion-audio'
import type { DaylightAtmosphereSource } from '../../lib/daylight/look'
import { daylightRooms } from '../../lib/daylight/rooms'
import { getActiveDaylightAtmosphere } from '../../lib/daylight/runtime'
import {
  driveUnderwater,
  lightUnderwater,
  registerWaterBody,
  SUBMERGE_SECONDS,
  underwaterNow,
  WaterBody,
  waterSurfaceOver,
} from '../../lib/daylight/underwater-volume'
import {
  AMBIANCE_SECONDS,
  ambianceNow,
  ambianceTarget,
  applyAmbianceToSkyLights,
  earthNow,
  earthTarget,
  easeAmbiance,
  eyeUnderTheGround,
  FADE_SECONDS,
  groundUnderEye,
  insideLot,
  restoreSkyLights,
  setAmbianceFactor,
  setAmbianceFocus,
  setDiveGrainWeight,
  setEarthFactor,
  setGroundHoleOpen,
  stepAmbianceProgress,
} from '../../lib/underground-ambiance'
import { viewerContribution, viewerContributionOfKind } from '../../lib/viewer-contribution'
import useViewer, { groundVeiled } from '../../store/use-viewer'
import { revealMotionOff } from '../../systems/construction-reveal/construction-reveal'

/** The sheets of water the scene draws now, by mesh, contributed by registered kinds. */
class SceneWater {
  private readonly bodies = new Map<Mesh, { body: WaterBody; release: () => void; seen: number }>()
  private pass = 0

  /** Follows what is mounted and shown, which no revision counts. */
  sync(nodes: Readonly<Record<AnyNodeId, AnyNode | undefined>>): void {
    this.pass += 1
    for (const [kind] of nodeRegistry.entries()) {
      const readWater = viewerContributionOfKind(kind)?.waterBodies
      if (!readWater) continue
      const ids = sceneRegistry.byType[kind as AnyNode['type']]
      if (!ids) continue
      for (const id of ids) {
        const node = nodes[id as AnyNodeId]
        const object = sceneRegistry.nodes.get(id)
        if (!node || !object) continue
        for (const sheet of readWater(node, object)) {
          this.keep(sheet.mesh, sheet.open, sheet.bedY)
        }
      }
    }
    for (const [mesh, { release, seen }] of this.bodies) {
      if (seen === this.pass) continue
      release()
      this.bodies.delete(mesh)
    }
  }

  private keep(mesh: Mesh, open: boolean, bedY?: (surfaceY: number) => number): void {
    let entry = this.bodies.get(mesh)
    if (!entry) {
      const body = new WaterBody(mesh, open, bedY)
      entry = { body, release: registerWaterBody(body), seen: 0 }
      this.bodies.set(mesh, entry)
    }
    entry.seen = this.pass
    entry.body.follow()
  }

  dispose(): void {
    for (const { release } of this.bodies.values()) release()
    this.bodies.clear()
  }
}

/** `daylightRooms.isEnclosedAt`, with nothing allocated: it is asked every frame spent in the sea. */
function inDryRoom(eye: Vector3): boolean {
  const room = daylightRooms.rooms[daylightRooms.roomAt(eye)]
  if (!room?.enclosed || daylightRooms.levelShown[room.levelIndex] === false) return false
  return eye.y < room.ceilingY
}

/**
 * Keeps the two states the ground is the medium of. The eye above the ground, a level below
 * grade shown with the ground on Auto: a hole opens in the ground (the factor `hole`, eased).
 * The eye under the ground: the dark mode, the factor `ambiance`, eased in over a short
 * crossing and back out when the eye comes up. Neither follows the other: a veiled basement
 * seen from above has no ambiance. An eye in a pool or the sea is in neither: it is under water,
 * which has its own light (`lib/daylight/underwater-volume.ts`). Mount beside `Lights`, which does.
 */
export function UndergroundAmbiance() {
  const progress = useRef<number | null>(null)
  const holeProgress = useRef<number | null>(null)
  const earthProgress = useRef<number | null>(null)
  const eye = useRef(new Vector3())
  const lastEye = useRef(new Vector3(Number.NaN, Number.NaN, Number.NaN))
  const lastNodes = useRef<Record<AnyNodeId, AnyNode> | null>(null)
  const lastPastLot = useRef<unknown>(null)
  const groundY = useRef(0)
  // The ground a sea stands on: the site's own inside its line, and nothing drawn past it.
  const seabedY = useRef(0)
  const water = useRef<SceneWater | null>(null)
  const eyeInDryRoom = useRef(() => inDryRoom(eye.current))
  const audio = useRef<ReturnType<typeof createImmersionAudio> | null>(null)
  useEffect(() => {
    water.current = new SceneWater()
    audio.current = createImmersionAudio()
    return () => {
      water.current?.dispose()
      water.current = null
      audio.current?.dispose()
      audio.current = null
      driveUnderwater(null, 0, 0, 0)
    }
  }, [])
  // The box the fog keeps clear: the host's ground window box when it keeps one, else the level
  // shown (or the building) worked out here, so a host without the window still gets it.
  const focus = useRef<GroundBox | null>(null)
  const focusFrom = useRef<unknown[]>([])

  // Before `Lights` lerps the sky's lights (-1) they are given back as the theme set them, and
  // after it they are moved for the frame the pipeline (1) draws.
  useFrame((state, delta) => {
    restoreSkyLights()
    const viewer = useViewer.getState()
    state.camera.getWorldPosition(eye.current)

    const { nodes } = useScene.getState()
    const pastLot = viewer.groundPastLot
    const siteId = sceneRegistry.byType.site?.values().next().value as AnyNodeId | undefined
    const site = siteId ? nodes[siteId] : undefined
    if (
      !eye.current.equals(lastEye.current) ||
      nodes !== lastNodes.current ||
      pastLot !== lastPastLot.current
    ) {
      lastEye.current.copy(eye.current)
      lastNodes.current = nodes
      lastPastLot.current = pastLot
      const { x, z } = eye.current
      groundY.current = groundUnderEye(x, z, () => groundHeightAt(site ?? null, x, z), pastLot)
      const lot = pastLot?.lot ?? (site ? (viewerContribution(site)?.lot?.(site) ?? null) : null)
      seabedY.current = lot && !insideLot(lot, x, z) ? Number.NEGATIVE_INFINITY : groundY.current
    }
    const under = eyeUnderTheGround(viewer.eyeUnderGround, eye.current.y, groundY.current)
    if (under !== viewer.eyeUnderGround) useViewer.setState({ eyeUnderGround: under })

    // The first frame takes the world as it is: a project opened below grade does not dive.
    const instant = revealMotionOff() || viewer.isExporting
    const fade = viewer.undergroundLook.transition === 'fade'
    const seconds = instant ? 0 : fade ? FADE_SECONDS : AMBIANCE_SECONDS
    setDiveGrainWeight(fade ? 0 : 1)
    const dt = Math.min(delta, 0.1)

    water.current?.sync(nodes)
    const surface = (state.camera as PerspectiveCamera).isPerspectiveCamera
      ? waterSurfaceOver(eye.current, seabedY.current, eyeInDryRoom.current)
      : null
    const first = progress.current === null
    const diving = driveUnderwater(
      surface,
      eye.current.y,
      dt,
      instant || first ? 0 : SUBMERGE_SECONDS,
    )
    const inEarth = under && surface === null

    const target = ambianceTarget({
      eyeUnderGround: inEarth,
      groundMode: viewer.groundMode,
      walkthroughMode: viewer.walkthroughMode,
    })
    const next = stepAmbianceProgress(progress.current ?? target, target, dt, seconds)
    progress.current = next
    const eased = easeAmbiance(next)
    setAmbianceFactor(eased)
    const active = eased > 0
    if (viewer.ambianceActive !== active) useViewer.setState({ ambianceActive: active })

    // What is seen beyond the walls turns to earth with the eye, in the walkthrough too: there it
    // is the only part of the dark mode that does (the rooms keep their light, no fog, no vignette).
    const earthWanted = earthTarget({ eyeUnderGround: inEarth, groundMode: viewer.groundMode })
    const earthNext = stepAmbianceProgress(
      earthProgress.current ?? earthWanted,
      earthWanted,
      dt,
      seconds,
    )
    earthProgress.current = earthNext
    setEarthFactor(easeAmbiance(earthNext))

    const holeTarget = groundVeiled(viewer) ? 1 : 0
    const holeNext = stepAmbianceProgress(
      holeProgress.current ?? holeTarget,
      holeTarget,
      dt,
      instant ? 0 : AMBIANCE_SECONDS,
    )
    holeProgress.current = holeNext
    setGroundHoleOpen(easeAmbiance(holeNext))

    if (next !== target || holeNext !== holeTarget || earthNext !== earthWanted) state.invalidate()
    // Water moves for as long as the eye is in it.
    if (diving || surface !== null) state.invalidate()
    audio.current?.update(underwaterNow(), easeAmbiance(earthNext))

    if (eased > 0 || earthNext > 0) {
      const { selection, hideLevelsAboveSelection, belowGrade, groundWindowBox } = viewer
      const from = [
        nodes,
        selection.levelId,
        selection.buildingId,
        hideLevelsAboveSelection,
        belowGrade,
        groundWindowBox,
      ]
      if (from.some((value, index) => value !== focusFrom.current[index])) {
        focusFrom.current = from
        // Where the world stays clear: the shown level and the ones under it (a deep level is
        // seen with the stack over it opened), else the host's window box, else the building.
        focus.current =
          (selection.levelId && (hideLevelsAboveSelection || belowGrade)
            ? levelStackGroundBox(nodes, selection.levelId)
            : null) ??
          groundWindowBox ??
          buildingGroundBox(nodes, selection.buildingId ?? null)
      }
    }
  }, -2)

  useFrame((state) => {
    if (underwaterNow().factor > 0)
      lightUnderwater(
        state.camera,
        getActiveDaylightAtmosphere() as DaylightAtmosphereSource | null,
      )
    const amount = ambianceNow()
    if (amount > 0 || earthNow() > 0) setAmbianceFocus(focus.current, eye.current)
    applyAmbianceToSkyLights(amount)
  }, 0)

  return null
}
