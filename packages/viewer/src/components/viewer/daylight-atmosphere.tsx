'use client'

import { computeSceneBounds3D, useInteractive, useScene } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BackSide, Color, MathUtils, Mesh, Scene, SphereGeometry, Vector3 } from 'three'
import { Fn, float, pmremTexture, positionWorldDirection, vec3 } from 'three/tsl'
import {
  MeshBasicNodeMaterial,
  type NodeBuilder,
  PMREMGenerator,
  type RenderTarget,
  type WebGPURenderer,
} from 'three/webgpu'
import { bumpRenderImmutabilityEpoch } from '../../engine/static-render-immutability'
import {
  adaptAndSnapDaylightValue,
  adaptDaylightValue,
  DAYLIGHT_EV_SETTLE_EPS,
  DAYLIGHT_LAMP_VIEW_SETTLE_EPS,
  DAYLIGHT_WB_SETTLE_EPS_SQ,
  daylightAdaptationAlpha,
} from '../../lib/daylight/adaptation'
import { driveHorizon, horizonHeading } from '../../lib/daylight/atmospheric-horizon'
import { dayNightClock } from '../../lib/daylight/day-night-clock'
import { applyDaylightBalance, daylightBalance } from '../../lib/daylight/daylight-balance'
import { lampMood, openDimRoom } from '../../lib/daylight/dim-room'
import { invalidateHistory } from '../../lib/daylight/frame-history'
import { restoreLampEmitters } from '../../lib/daylight/lamp-emitters'
import type { DaylightAtmosphereSource } from '../../lib/daylight/look'
import { installDaylightMaterialHooks } from '../../lib/daylight/material-hooks'
import { restoreOpeningGlassMaterials } from '../../lib/daylight/opening-glass'
import { skyEnvironmentNode } from '../../lib/daylight/pane-sky'
import { ENV_INTENSITY, indoorEV, meterEV, skyIrradiance } from '../../lib/daylight/photometry'
import { daylightRooms } from '../../lib/daylight/rooms'
import {
  daylightUniforms,
  setActiveDaylightAtmosphere,
  setDaylightRenderer,
} from '../../lib/daylight/runtime'
import { createDaylightSky, WEATHER_COVER, WEATHER_LIGHT } from '../../lib/daylight/sky'
import {
  presetInstant,
  type SolarLight,
  solarClockInstant,
  solarLight,
} from '../../lib/daylight/solar'
import { isStaticPresentationUltra } from '../../lib/daylight/ultra-csm'
import { useDaylightSite } from '../../lib/daylight/use-daylight-site'
import { driftClouds } from '../../lib/daylight/volumetric-clouds'
import { pendingPerfWork } from '../../lib/perf-pending-work'
import useViewer, { type LightingQuality, lightingQuality } from '../../store/use-viewer'
import { SceneAtmosphere } from './scene-atmosphere'
import { StormLightning } from './storm-lightning'
import { useDaylightRooms } from './use-daylight-rooms'

const MOON_COLOR = new Color('#9fb4ff')
/** Ground fog range (m), capped by the camera's far plane (the grounds add a horizon haze). */
const FOG_START = 250
const FOG_END = 2600
/** Eye-like chromatic adaptation strength (0 = off, 1 = full neutralisation). */
const WHITE_BALANCE = 0.75
/**
 * How much of its extra exposure lamp light seen from outside gives back, relative to the rooms'
 * indoor exposure (0 none … 1 all; a little is kept, so lit windows still read as glowing).
 */
const LAMP_VIEW_COMP = 0.8
/** Sun shadow map per quality tier. */
const SHADOW_MAP: Record<LightingQuality, number> = { high: 4096, medium: 2048, low: 1024 }
/** EON rough diffuse per quality tier. */
const EON: Record<LightingQuality, number> = { high: 0.6, medium: 0.6, low: 0 }
/** What a flash of lightning adds to the light of the sky: irradiance on screen, and the most of it. */
const FLASH_LIGHT = 1
const FLASH_MOST = 40
/** Mirrors and water draw the scene again for each new exposure. The running day skips what no eye sees. */
const CYCLE_EV_HOLD = 0.03
const luminance = (c: Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b

/**
 * Reflection radiance for water and mirrors: samples mip 0 of the cached 256²×6 sky PMREM
 * cubemap instead of re-evaluating 10-octave procedural cloud fbm per reflected pixel, falling
 * back to analytic `skyRadiance` only when no GPU PMREM target exists (e.g. headless tests).
 */
export function daylightReflectionRadiance(
  target: RenderTarget | null,
  sky: ReturnType<typeof createDaylightSky>,
  dir: any,
) {
  return (
    target
      ? pmremTexture(target.texture, dir, float(0)).mul(ENV_INTENSITY)
      : sky.skyRadiance(dir, { disc: false }).mul(ENV_INTENSITY)
  ) as any
}

/**
 * The colored appearance's built-in sun and sky: real sun position for the site (or a fallback
 * location), a time-of-day preset and a weather preset. One shadowed key (the sun, or a cool moon
 * at night), the sky as a PMREM environment, metered exposure and eye-like white balance.
 * Installed through the generic `SceneAtmosphere` seam, so a plugin atmosphere mounted later
 * still takes precedence.
 */
export function DaylightAtmosphere() {
  const getThree = useThree((s) => s.get)
  const renderer = useThree((s) => s.gl) as unknown as WebGPURenderer
  const timeOfDay = useViewer((s) => s.timeOfDay)
  const timeOfDayMinutes = useViewer((s) => s.timeOfDayMinutes)
  const skyLive = useViewer((s) => s.skyLive)
  const weather = useViewer((s) => s.weather)
  const transparent = useViewer((s) => s.transparentBackground)
  const isUltra = useViewer((s) => isStaticPresentationUltra(s))
  const quality = useViewer((s) => lightingQuality(s.renderQuality))
  const { location, northRotation } = useDaylightSite()

  const sky = useMemo(() => createDaylightSky(), [])
  // The environment: a PMREM of the visible sky (clouds and aureole, no sun disc — the key light
  // is the sun), re-captured into the same target when the sun or the weather changes, so the
  // environment node installed once stays valid.
  const environment = useMemo(() => {
    const scene = new Scene()
    const material = new MeshBasicNodeMaterial({ side: BackSide, depthWrite: false })
    material.colorNode = sky.skyRadiance(positionWorldDirection, { disc: false })
    // Radiance, not an unlit surface: it keeps the exposure (see the material hooks).
    material.userData.daylightSky = true
    const dome = new Mesh(new SphereGeometry(10, 48, 24), material)
    scene.add(dome)
    // The viewer mounts its scene once the GPU renderer is initialized; anything else (a test
    // double) renders without the sky environment.
    const ready = (renderer as { hasInitialized?: () => boolean }).hasInitialized?.() === true
    // Wait for the selected sun and weather. Capturing here would render the default
    // sky during React render, then run the entire PMREM chain again on commit.
    let target: ReturnType<PMREMGenerator['fromScene']> | null = null
    let pmrem: PMREMGenerator | null = null
    return {
      get target() {
        return target
      },
      capture() {
        if (!ready) return
        pmrem ??= new PMREMGenerator(renderer)
        const previous = target
        target = pmrem.fromScene(scene, 0, 0.1, 100, { size: 256, renderTarget: target })
        // Another sky in the same target reaches the materials by itself.
        if (target !== previous) bumpRenderImmutabilityEpoch('environment')
      },
      dispose() {
        target?.dispose()
        pmrem?.dispose()
        target = null
        pmrem = null
        dome.geometry.dispose()
        material.dispose()
        bumpRenderImmutabilityEpoch('environment')
      },
    }
  }, [renderer, sky])
  const source = useMemo<DaylightAtmosphereSource>(
    () => ({
      skyRadiance: (dir) => sky.skyRadiance(dir),
      reflectionRadiance: (dir) => daylightReflectionRadiance(environment.target, sky, dir),
      // Just above the horizon in the view's heading: what the ground fog and the backdrop meet at.
      fogRadiance: (dir) => sky.horizonRadiance(horizonHeading(dir)),
      environmentNode: Fn((builder: NodeBuilder) =>
        environment.target ? skyEnvironmentNode(environment.target.texture, builder) : vec3(0),
      )(),
      sunDirection: new Vector3(0, 1, 0),
      sunColor: new Color(1, 1, 1),
      sunIntensity: 3,
      moonDirection: new Vector3(0, 1, 0),
      moonColor: MOON_COLOR.clone(),
      moonIntensity: 0,
      skyColor: new Color(1, 1, 1),
      groundColor: new Color(0.5, 0.5, 0.5),
      hemisphereIntensity: 0,
      ambientIntensity: 0,
      exposure: 1,
      fogStart: FOG_START,
      fogEnd: FOG_END,
      whiteBalance: new Vector3(1, 1, 1),
      // normalBias caps the world-space offset for the fitted shadow texel.
      shadow: { mapSize: SHADOW_MAP.high, bias: -0.0002, normalBias: 0.08, radius: 2 },
      elevation: 45,
    }),
    [environment, sky],
  )

  const solar = useRef<SolarLight | null>(null)
  const drawnSun = useRef<SolarLight | undefined>(undefined)
  const meter = useRef({
    ev: 0,
    target: 0,
    place: -1,
    keyE: 0,
    night: 0,
    skyLum: 0,
    outdoor: new Color(1, 1, 1),
  })
  const built = useRef<{ nodes: object | null; height: number }>({ nodes: null, height: 0 })
  const wbTarget = useMemo(() => new Vector3(1, 1, 1), [])
  const easingRef = useRef<ReturnType<typeof pendingPerfWork> | null>(null)
  easingRef.current ??= pendingPerfWork('daylight-easing')
  const easing = easingRef.current
  useEffect(() => () => easing.set(false), [easing])
  const storm = weather === 'storm' && isUltra && !transparent
  const flash = useRef(0)
  const flashed = useRef(0)
  const skyScale = useRef(1)
  const skyRevision = useRef(0)
  useDaylightRooms(skyRevision)

  // Materials attach their daylight hooks for this renderer only (thumbnail canvases elsewhere
  // keep their plain look); the uniforms go back to neutral when the look leaves.
  useLayoutEffect(() => {
    installDaylightMaterialHooks()
    setDaylightRenderer(renderer, true)
    setActiveDaylightAtmosphere(source)
    daylightUniforms.albedoClamp.value = 1
    return () => {
      restoreLampEmitters()
      restoreOpeningGlassMaterials()
      setActiveDaylightAtmosphere(null)
      setDaylightRenderer(renderer, false)
      daylightUniforms.albedoClamp.value = 0
      daylightUniforms.eon.value = 0
      daylightUniforms.lampLevel.value = 0
      daylightUniforms.glowComp.value = 1
      daylightUniforms.emitterExpInv.value = 1
      daylightUniforms.cameraOutside.value = 1
      daylightUniforms.ultraRoomFill.value.set(0, 0, 0, 0)
      applyDaylightBalance(daylightBalance(0, false))
      daylightRooms.lampView.value = 1
    }
  }, [renderer, source])

  useEffect(() => {
    daylightUniforms.eon.value = EON[quality]
    source.shadow.mapSize = SHADOW_MAP[quality]
    // The Low tier drops the soft room map (openings) and the sky patch.
    daylightRooms.softRooms.value = quality === 'low' ? 0 : 1
    daylightRooms.skyPatch.value = quality === 'low' ? 0 : 3
    daylightRooms.refresh()
  }, [quality, source])

  // The live sky moves on with the clock, a minute at a time.
  const [clockTick, setClockTick] = useState(0)
  useEffect(() => {
    if (!skyLive || transparent) return
    const timer = setInterval(() => setClockTick((tick) => tick + 1), 60_000)
    return () => clearInterval(timer)
  }, [skyLive, transparent])

  // Lamp switches follow the sun only when it crosses into or out of the evening, so the
  // person's own switches survive weather changes and the live clock's ticks.
  const lampsLit = useRef<boolean | null>(null)

  // Sun, sky and lights follow the time of day: the live clock, an exact time, or a preset
  // (pinned to a neutral fair midday for transparent captures).
  // biome-ignore lint/correctness/useExhaustiveDependencies: clockTick re-runs the live sky.
  useLayoutEffect(() => {
    const shown = transparent ? 'fair' : weather
    const cover = WEATHER_COVER[shown]
    const through = WEATHER_LIGHT[shown]
    const today = new Date()
    const when = transparent
      ? presetInstant(today, location.lat, location.lng, 'midday')
      : skyLive
        ? today
        : timeOfDayMinutes !== null
          ? solarClockInstant(today, location.lng, timeOfDayMinutes)
          : presetInstant(today, location.lat, location.lng, timeOfDay)
    const sun = solarLight(
      when,
      location.lat,
      location.lng,
      northRotation,
      solar.current ?? undefined,
    )
    solar.current = sun
    // The light is the same whatever the height of the camera when it is captured.
    driveHorizon({ y: 0 }, getThree().camera.far, isUltra)
    sky.update(sun, cover, through.sky)
    source.elevation = sun.elevation

    // One key light: the sun, or below 1° a cool, dim moon high on the other side of the sky.
    // Clouds dim the sun statistically (no cloud shadows) and soften its shadows.
    const balance = daylightBalance(sun.elevation, isUltra)
    applyDaylightBalance(balance)
    skyScale.current = balance.skyScale
    flashed.current = 0

    if (sun.elevation < 1) {
      source.sunDirection
        .set(-sun.direction.x, Math.max(0.5, Math.abs(sun.direction.y)), -sun.direction.z)
        .normalize()
      source.sunColor.copy(MOON_COLOR)
      source.sunIntensity = 0.18 * sun.night
    } else {
      source.sunDirection.copy(sun.direction)
      source.sunColor.copy(sun.color)
      source.sunIntensity =
        3.4 * balance.sunBoost * sun.strength * (1 - 0.5 * cover ** 1.6) * through.sun
    }
    source.moonIntensity = 0
    source.shadow.radius = 1.6 + 2.2 * (1 - MathUtils.smoothstep(sun.elevation, 2, 30)) + cover * 3
    meter.current.keyE = source.sunIntensity * Math.max(0.15, sun.direction.y)
    meter.current.night = sun.night

    // The outdoor illuminant (sky irradiance + the key light), for the white balance.
    const skyIrr = skyIrradiance(sky.radianceCpu).multiplyScalar(balance.skyScale)
    source.skyColor.copy(skyIrr).multiplyScalar(1 / Math.PI)
    meter.current.skyLum = luminance(skyIrr)
    meter.current.outdoor
      .copy(skyIrr)
      .add(source.sunColor.clone().multiplyScalar(meter.current.keyE))

    // Windows let this sky (and sun) into the rooms.
    daylightRooms.updateSky(
      (dir) => sky.radianceCpu(dir).multiplyScalar(ENV_INTENSITY),
      sun.direction,
      sun.color,
      source.sunIntensity,
      daylightRooms.skyAffectedRooms(),
    )

    // Lamps follow the light: a smooth level for the room lamps, on/off for the lamp switches.
    daylightUniforms.lampLevel.value = 1 - MathUtils.smoothstep(sun.elevation, -5, 6)
    // Blue hour and night (the presets aim at −4° and −14°; golden hour at +6° stays unlit).
    const lit = sun.elevation < -2
    if (lit !== lampsLit.current) {
      lampsLit.current = lit
      useInteractive.getState().setLampDefault(lit, true)
    }

    // Re-capture the sky environment.
    environment.capture()
    // The day/night cycle moves the sun a few times a second. Restarted at each, the temporal
    // anti-aliasing would hardly have a history to resolve from.
    if (!useViewer.getState().dayNightCycle) invalidateHistory(getThree().camera, 'lighting')
    skyRevision.current++
  }, [
    clockTick,
    getThree,
    location,
    northRotation,
    environment,
    isUltra,
    skyLive,
    sky,
    source,
    timeOfDay,
    timeOfDayMinutes,
    transparent,
    weather,
  ])

  // Lamps loaded after the preset applied (items mount late, and an authored "on" default would
  // light them by day) join the time of day; the person's own switches are left alone after.
  useEffect(() => {
    const known = new Set(Object.keys(useInteractive.getState().lampItems))
    return useInteractive.subscribe((state) => {
      // A lamp that leaves (its item unmounts) is new again when it comes back.
      for (const id of known) if (!(id in state.lampItems)) known.delete(id)
      for (const [id, indices] of Object.entries(state.lampItems)) {
        if (known.has(id)) continue
        known.add(id)
        for (const index of indices) {
          if (
            state.items[id as keyof typeof state.items]?.controlValues[index] !== state.lampDefault
          )
            state.setControlValue(id as never, index, state.lampDefault)
        }
      }
    })
  }, [])

  useEffect(() => () => environment.dispose(), [environment])

  useFrame(({ camera, invalidate }, delta) => {
    const dt = Math.min(delta, 0.1)
    // The running day publishes its sun in steps. The sky itself costs nothing to draw in between.
    if (dayNightClock.minutes !== null && !transparent) {
      const when = solarClockInstant(new Date(), location.lng, dayNightClock.minutes)
      const { lat, lng } = location
      drawnSun.current = solarLight(when, lat, lng, northRotation, drawnSun.current)
      sky.update(drawnSun.current, WEATHER_COVER[weather], WEATHER_LIGHT[weather].sky)
    }
    // The ground must be fully fogged before the far plane clips it (no hard horizon line).
    Object.assign(source, driveHorizon(camera.position, camera.far, isUltra))
    const { nodes } = useScene.getState()
    if (built.current.nodes !== nodes)
      built.current = { nodes, height: computeSceneBounds3D(nodes)?.max[1] ?? 0 }
    driftClouds(dt, built.current.height)
    ;(sky.cloudTime.value as number) += dt
    // Metered exposure: the irradiance where the camera stands — outside: sun + sky; inside a
    // room: its windows + bounce + lamps — exposed towards mid-grey with partial adaptation (dark
    // scenes stay a bit dark).
    const { room, inside } = daylightRooms.isEnclosedAt(camera.position)
    const outside = inside ? 0 : 1
    const gain = daylightAdaptationAlpha(delta)
    // Keep glass and window gains in step with the meter at a doorway.
    daylightUniforms.cameraOutside.value = adaptDaylightValue(
      Number(daylightUniforms.cameraOutside.value),
      outside,
      gain,
    )
    const skyE = meter.current.skyLum
    // Outside, the lit rooms in view count too: a cutaway of lamplit rooms exposes for them.
    const viewed = inside
      ? { sceneE: daylightRooms.meter(room, skyE), roomsE: 0, illuminant: null }
      : daylightRooms.viewedMeter(
          camera,
          meter.current.keyE + skyE,
          skyE,
          meter.current.outdoor,
          meter.current.skyLum,
        )
    const target = inside
      ? indoorEV(viewed.sceneE) + lampMood(daylightRooms, room)
      : meterEV(viewed.sceneE)
    // The eye follows the running day all along. Easing after each of its steps would have the
    // picture dip and recover a few times a second. Through a doorway it does ease.
    const place = inside ? room : -1
    if (dayNightClock.stepped && place === meter.current.place)
      meter.current.ev += target - meter.current.target
    Object.assign(meter.current, { target, place })
    meter.current.ev = adaptAndSnapDaylightValue(
      meter.current.ev,
      target,
      gain,
      DAYLIGHT_EV_SETTLE_EPS,
    )
    const lift = openDimRoom(daylightRooms, place, viewed.sceneE, gain)
    const roomEv = meter.current.ev + lift.stops
    // On top of the meter, so that the sky's own gain comes down with the exposure and not after it.
    const eye = indoorEye.update(daylightRooms, {
      ultra: isUltra,
      room: place,
      camera: camera as PerspectiveCamera,
      ev: roomEv,
      outdoorE: meter.current.keyE + skyE,
      delta,
    })
    const metered = roomEv + eye.stops
    const last = Math.log2(source.exposure)
    const between = dayNightClock.minutes !== null && !dayNightClock.stepped
    const holds = between && Math.abs(metered - last) < CYCLE_EV_HOLD
    const ev = holds ? last : metered
    source.exposure = 2 ** ev
    // Lightning lights the surfaces through the sky's own light: no lamp, no shader of its own. The
    // meter does not see it, so it stays a flash.
    if (flash.current !== flashed.current) {
      flashed.current = flash.current
      const flare = FLASH_LIGHT / Math.max(1e-4, skyE * source.exposure)
      daylightUniforms.ultraSkyScale.value =
        skyScale.current * (1 + flash.current * Math.min(FLASH_MOST, flare))
    }
    // Glows (window panes, lamp shades) stay out of the night exposure lift.
    daylightUniforms.glowComp.value = 1 / 2 ** Math.max(0, ev - 0.5)
    daylightUniforms.emitterExpInv.value = 1 / source.exposure
    // Lamp light seen from outside gives back most of the exposure it gets above what those rooms
    // meter at from inside (back to 1 indoors), so lit rooms look from out there as they do in them.
    const viewComp = MathUtils.lerp(
      LAMP_VIEW_COMP,
      LAMP_VIEW_COMP * 0.55,
      daylightUniforms.ultraNightGlow.value,
    )
    const lampView =
      inside || viewed.roomsE <= 0
        ? 1
        : 2 ** (-viewComp * Math.max(0, ev - indoorEV(viewed.roomsE)))
    const shown = daylightRooms.lampView.value as number
    daylightRooms.lampView.value = adaptAndSnapDaylightValue(
      shown,
      lampView,
      gain,
      DAYLIGHT_LAMP_VIEW_SETTLE_EPS,
    )
    // Eye-like chromatic adaptation (von Kries): divide out the illuminant where the camera is,
    // partially (golden hour and lamplight keep some warmth), luminance-preserving; a bit less
    // at night (moonlight stays blue-ish).
    // Outside, the eye adapts towards the lit rooms in view too (by their pull on the meter).
    const illum =
      (inside
        ? daylightRooms.roomIlluminant(room, meter.current.outdoor, meter.current.skyLum)
        : viewed.illuminant) ?? meter.current.outdoor
    const L = luminance(illum)
    if (L > 1e-5) {
      const k = WHITE_BALANCE * (1 - 0.5 * meter.current.night)
      wbTarget.set(
        MathUtils.lerp(1, L / Math.max(illum.r, 1e-4), k),
        MathUtils.lerp(1, L / Math.max(illum.g, 1e-4), k),
        MathUtils.lerp(1, L / Math.max(illum.b, 1e-4), k),
      )
      wbTarget.clampScalar(0.5, 2)
      wbTarget.divideScalar(0.2126 * wbTarget.x + 0.7152 * wbTarget.y + 0.0722 * wbTarget.z)
    }
    if (source.whiteBalance.distanceToSquared(wbTarget) <= DAYLIGHT_WB_SETTLE_EPS_SQ) {
      source.whiteBalance.copy(wbTarget)
    } else {
      source.whiteBalance.lerp(wbTarget, gain)
      if (source.whiteBalance.distanceToSquared(wbTarget) <= DAYLIGHT_WB_SETTLE_EPS_SQ) {
        source.whiteBalance.copy(wbTarget)
      }
    }
    const adapting =
      Math.abs(outside - Number(daylightUniforms.cameraOutside.value)) > 0.0001 ||
      Math.abs(target - meter.current.ev) > DAYLIGHT_EV_SETTLE_EPS ||
      !lift.settled ||
      !eye.settled ||
      Math.abs(lampView - Number(daylightRooms.lampView.value)) > DAYLIGHT_LAMP_VIEW_SETTLE_EPS ||
      source.whiteBalance.distanceToSquared(wbTarget) > DAYLIGHT_WB_SETTLE_EPS_SQ
    easing.set(adapting)
    if (adapting) invalidate()
  }, -2)

  return (
    <>
      <SceneAtmosphere source={source} />
      {storm && <StormLightning flash={flash} />}
    </>
  )
}

import type { PerspectiveCamera } from 'three'
import { indoorEye } from '../../lib/daylight/indoor-eye-adaptation'
