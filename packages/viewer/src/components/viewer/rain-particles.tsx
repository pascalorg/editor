'use client'

import { emitter } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useState } from 'react'
import {
  DepthTexture,
  DoubleSide,
  InstancedBufferGeometry,
  Mesh,
  type Object3D,
  PlaneGeometry,
  type Scene,
  Vector3,
} from 'three'
import {
  cameraPosition,
  cameraProjectionMatrix,
  cameraViewMatrix,
  cross,
  exp,
  Fn,
  float,
  If,
  instanceIndex,
  int,
  ivec2,
  max,
  mix,
  normalize,
  positionGeometry,
  renderGroup,
  screenSize,
  screenUV,
  smoothstep,
  texture,
  uniform,
  uv,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import { MeshBasicNodeMaterial, type Node, type NodeBuilder } from 'three/webgpu'
import type { RainScenePass } from '../../lib/daylight/rain-pipeline-prewarm'
import { rainAloftNode } from '../../lib/daylight/rain-shelter'
import { RainSurfaces } from '../../lib/daylight/rain-surfaces'
import { daylightRooms } from '../../lib/daylight/rooms'
import { daylightUniforms } from '../../lib/daylight/runtime'
import { isStaticPresentationUltra } from '../../lib/daylight/ultra-csm'
import {
  canReadCover,
  cellHash,
  clearRain,
  coverField,
  coverReady,
  outsideRooms,
  RAIN_LEAVE_DROP,
  RAIN_LEAVE_SURFACE,
  type RainProgram,
  rainCoverNode,
  rainLevel,
  rainUniforms,
  stepRain,
  targetRainProgram,
  useRain,
  withRainProgram,
} from '../../lib/daylight/weather-rain'
import { OVERLAY_LAYER } from '../../lib/layers'
import { subscribeOverlaySceneDepth } from '../../lib/overlay-scene-depth'
import useViewer from '../../store/use-viewer'
import { getViewerSceneSnapshot } from './post-processing'
import {
  aimRainBeams,
  placeRainGlows,
  placeSplash,
  RAIN_GLOWS,
  RAIN_SPLASHES,
  rainGlows,
  rainLight,
  rainSunNode,
  splashShape,
  wrap,
} from './rain-splashes'
import { RainRoofs } from './rain-structural-roofs'
import { type SceneAtmosphereSource, useSceneAtmosphere } from './scene-atmosphere'

type N = any

const FAR_STREAKS = 2600
/** Metres of falling rain around the camera. */
const BOX = [24, 15, 24] as const
/** Most of it falls where a drop is more than a pixel. */
const NEAR_STREAKS = 3800
const NEAR_BOX = [11, 8, 11] as const
/** And some around each light. */
const GLOW_STREAKS = 700
/** What falls around the camera. The splashes come next, and last the drops of each light. */
const AIR_STREAKS = NEAR_STREAKS + FAR_STREAKS
const FIRST_GLOW = AIR_STREAKS + RAIN_SPLASHES
export const RAIN_STREAKS = AIR_STREAKS + RAIN_GLOWS * GLOW_STREAKS
/** Quads to draw with `glows` lights in view. */
export const rainQuads = (glows: number) => FIRST_GLOW + glows * GLOW_STREAKS
/** Half of the longest streak in metres, and the slack that wind and width need. */
const STREAK_REACH = 0.3
const WIND = [1.7, 0.8] as const
/** Width of a drop in metres, from the many small ones to the few large ones, and how fast it falls. */
const DROP_WIDTH = [0.0018, 0.0045] as const
const DROP_SPEED = [5, 9.2] as const
/** How rain comes down on the whole. */
const FALL = [WIND[0], -7, WIND[1]] as const
/** How long an eye sees a drop for: its streak is as long as it falls meanwhile. */
const PERSISTENCE = 1 / 32
/** The least width of a drop, in pixels. It fades to its edges, and looks half as wide. */
const MIN_PIXELS = 2

/** The atmosphere that lights the rain. Without a sun of its own, only the lamps and the sky do. */
export type RainAtmosphere = Pick<SceneAtmosphereSource, 'fogRadiance'> &
  Partial<Pick<SceneAtmosphereSource, 'sunDirection' | 'sunColor' | 'sunIntensity'>>

const luminance = (light: N): N => light.dot(vec3(0.2126, 0.7152, 0.0722))
/** Lightning raises the light of the sky and nothing else. 0 without it. */
const flash: N = daylightUniforms.ultraSkyScale.sub(1).clamp(0, 40)
/** What a drop covers of what is behind it: hardly a thing unlit, and most of it in a beam. */
const [VEIL, GLARE] = [0.45, 0.95]
/** Brightest that a lit drop gets, × display white: any brighter, and every lamp turns it white. */
const BRIGHTEST = 1.5
/** The picture of a lamp in a drop is a point, brighter than what it sends out on the whole. */
const GLINT = 4.5

/** The light on a drop as shown, lightning and all, and how near that is to the brightest. */
function rainGlare(sky: N, lit: N): { light: N; shown: N; glare: N } {
  const light = sky.mul(flash).add(lit.mul(GLINT)).div(daylightUniforms.emitterExpInv)
  const shown = luminance(light)
  return { light, shown, glare: shown.div(BRIGHTEST).negate().exp().oneMinus() }
}
/**
 * What a drop covers. The picture is laid over the display by its alpha, so this carries how bright
 * a drop is lit, and `rainColor` the hue of it: a faint lamp counts once, not in both.
 */
export const rainCoverage = (sky: N, lit: N, veil: N = VEIL): Node<'float'> =>
  mix(veil, GLARE, rainGlare(sky, lit).glare) as unknown as Node<'float'>
/**
 * The colour of a drop, in display brightness: the sky that shows through it, and over that the
 * light it scatters, both given as scene radiance. Where there is no light it is black.
 */
export const rainColor = (sky: N, lit: N, veil: N = VEIL): Node<'vec3'> => {
  const { light, shown, glare } = rainGlare(sky, lit)
  const through = sky.mul(0.9).div(daylightUniforms.emitterExpInv)
  const hue = light.div(shown.max(1e-6)).mul(BRIGHTEST)
  const [clear, bright] = [float(veil).mul(glare.oneMinus()), glare.mul(GLARE)]
  return through.mul(clear).add(hue.mul(bright)).div(clear.add(bright).max(1e-6))
}

/** What is left of the moon behind the clouds that rain. The sun comes dimmed by them already. */
const MOON_THROUGH = 0.15

/** Drops thinner than their pixels thin out, but only by the root of it, or none would be left. */
export const rainThinning = (width: N, drawn: N): Node<'float'> => width.div(drawn).clamp().sqrt()

/**
 * All the rain in one draw: the first instances fall, the others splash where drops land. Each is
 * placed, hidden under cover and lit in the vertex stage, so a pixel only shapes it.
 */
export function createRainMaterial(atmosphere: RainAtmosphere, renderer: unknown) {
  const { rainIntensity, rainTime } = rainUniforms
  const covers = canReadCover(renderer)
  const tint = varyingProperty('vec4', 'v_rain')
  const splashing = varyingProperty('float', 'v_rainSplash')
  const depth = varyingProperty('vec2', 'v_rainDepth')
  /** Of a splash: its age, randoms and tilt. Of a drop: its randoms. Then size, and a pixel's. */
  const life = varyingProperty('vec4', 'v_rainLife')
  const extent = varyingProperty('vec3', 'v_rainExtent')
  const scene = texture(new DepthTexture(1, 1))
  const above = covers ? coverField(1) : null
  const sun = uniform(new Vector3(0, 1, 0))
    .setGroup(renderGroup)
    .onRenderUpdate((_, self) => {
      if (atmosphere.sunDirection) self.value.copy(atmosphere.sunDirection)
    })
  const sunlight = uniform(new Vector3())
    .setGroup(renderGroup)
    .onRenderUpdate((_, self) => {
      const { sunColor, sunIntensity = 0 } = atmosphere
      if (!sunColor) return
      const night = daylightUniforms.lampLevel.value
      const through = sunIntensity * (1 + (MOON_THROUGH - 1) * night)
      self.value.set(sunColor.r, sunColor.g, sunColor.b).multiplyScalar(through)
    })

  /** 0 inside rooms and under slabs. */
  const openSky = (at: N, start: N, leave: N) => {
    // Over a pitched roof there is rain to see, and from inside there is none under it.
    const indoors = daylightUniforms.cameraOutside.lessThan(0.5)
    const open: N = outsideRooms(at.add(vec3(0, 0.18, 0)), indoors).toVar()
    open.mulAssign(rainAloftNode(at, FALL))
    if (above)
      If(coverReady.greaterThan(0.5).and(open.greaterThan(0)), () => {
        open.mulAssign(rainCoverNode({ p: at, start, ...above, leave }))
      })
    return open
  }

  /** 0 in the shadow of the house. */
  const inSun = (at: N) => () => {
    const open = float(1).toVar()
    if (above)
      If(coverReady.greaterThan(0.5), () => {
        open.assign(rainSunNode({ p: at, sun, ...above }))
      })
    return open
  }

  const clip = Fn(() => {
    const index = float(instanceIndex).toVar()
    const seed: N = cellHash(vec2(index, 11)).toVar()
    const corner = positionGeometry.xy
    const at = vec3(0).toVar()
    const along = vec3(0, 1, 0).toVar()
    const size = vec2(0).toVar()
    const alpha = float(0).toVar()
    /** Which light a drop belongs to, below 0 for one that falls around the camera. */
    const glow = index.sub(FIRST_GLOW).div(GLOW_STREAKS).floor().toVar()
    const glows = glow.greaterThanEqual(0)
    const falls = index.lessThan(AIR_STREAKS).or(glows)
    splashing.assign(falls.select(0, 1))

    If(falls, () => {
      const own = cellHash(vec2(index, 29)).toVar()
      const large = own.x.mul(own.x).toVar()
      const speed = mix(...DROP_SPEED, large.sqrt())
      // No two fall quite alike.
      const gust = own.yz.sub(0.5).mul(0.7)
      const velocity = vec3(gust.x.add(WIND[0]), speed.negate(), gust.y.add(WIND[1])).toVar()
      const box: N = index
        .lessThan(NEAR_STREAKS)
        .select(vec3(...NEAR_BOX), vec3(...BOX))
        .toVar()
      const middle = vec3(cameraPosition).toVar()
      If(glows, () => {
        const volume = rainGlows.boxes.element(int(glow)) as N
        middle.assign(volume.xyz)
        box.assign(vec3(volume.w))
      })
      const some = box.x.greaterThan(0)
      box.assign(box.max(1))
      at.assign(wrap(seed.mul(box).add(velocity.mul(rainTime)), middle, box))
      along.assign(normalize(velocity))
      size.assign(vec2(mix(...DROP_WIDTH, large), speed.mul(PERSISTENCE)))
      life.assign(vec4(own, 0))
      const from = at.sub(middle).mul(2).div(box).toVar()
      const far = middle.distance(cameraPosition).div(rainGlows.reach)
      alpha.assign(
        smoothstep(0.35, 1.2, at.distance(cameraPosition))
          .mul(smoothstep(0.66, 1, from.xz.length()).oneMinus())
          .mul(smoothstep(0.66, 1, from.y.abs()).oneMinus())
          .mul(smoothstep(0.75, 1, far).oneMinus())
          .mul(some.select(1, 0)),
      )
    }).Else(() => {
      const splash = index.sub(AIR_STREAKS)
      placeSplash({ splash, seed, depth: scene, renderer }, { at, along, size, alpha, life })
    })
    // More drops in more rain, each fading in.
    alpha.mulAssign(smoothstep(seed.z, seed.z.add(0.1), rainIntensity.mul(1.1)))

    const out = vec4(0, 0, 0, 1).toVar()
    const centre = cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(at, 1))).toVar()
    // Most of what falls around the camera is beside or behind it. The rest of this is the bulk of
    // the work: what covers a drop, and what every lamp close by puts in it.
    const lens = (cameraProjectionMatrix as N).element(1).y
    const slack = (cameraProjectionMatrix as N).element(0).x.max(lens).mul(STREAK_REACH)
    const inView = centre.w.greaterThan(-STREAK_REACH).and(
      centre.xy
        .abs()
        .lessThan(vec2(centre.w.add(slack)))
        .all(),
    )
    If(alpha.greaterThan(0).and(inView), () => {
      // Judged on the surface, not at the middle of what leaps off it.
      const start = falls.select(0, 0.45)
      const leave = falls.select(RAIN_LEAVE_DROP, RAIN_LEAVE_SURFACE)
      alpha.mulAssign(openSky(at.sub(along.mul(size.y.mul(0.5).mul(splashing))), start, leave))
      const view = at.sub(cameraPosition).toVar()
      // A far drop would flicker if it were thinner than its pixels.
      const pixel = centre.w.mul(2).div(lens.mul(screenSize.y))
      const width = max(size.x, pixel.mul(MIN_PIXELS)).toVar()
      extent.assign(vec3(width, size.y, pixel))
      // Each drop of a light stands for many, and makes up for them where they are thin.
      const thinning = rainThinning(size.x, width)
      alpha.mulAssign(glows.select(thinning.sqrt(), thinning))
      // `cross(view, along)` faces the camera: `(across × along)` points along `-view`.
      const across = normalize(cross(view, along))
      const point = at.add(across.mul(corner.x.mul(width))).add(along.mul(corner.y.mul(size.y)))
      If(alpha.greaterThan(0.004), () => {
        const toward = normalize(view).toVar()
        const lit = rainLight(at, toward, along, { toward: sun, light: sunlight, open: inSun(at) })
        const sky = vec3(atmosphere.fogRadiance(view)).toVar()
        // The drops of a light are there to show it, and are not seen without.
        const veil = glows.select(float(0), float(VEIL))
        const cover = rainCoverage(sky, lit, veil)
        tint.assign(vec4(rainColor(sky, lit, veil), cover.mul(alpha)))
      })
      out.assign(cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(point, 1))))
      // Nothing to draw: every corner goes to one point behind the far plane.
      If(alpha.lessThan(0.004), () => {
        out.assign(vec4(0, 0, 2, 1))
      })
    }).Else(() => {
      out.assign(vec4(0, 0, 2, 1))
    })
    depth.assign(out.zw)
    // The foot of a splash is on the surface, whose depth is only as sharp as its pixels.
    If(splashing.greaterThan(0), () => {
      const nudge = normalize(cameraPosition.sub(at)).mul(extent.z.mul(2).add(0.06))
      const front: N = cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(nudge, 0)))
      depth.addAssign(front.zw)
    })
    return out
  })

  const x = uv().x.mul(2).sub(1)
  const y = uv().y
  // The drop is at the foot of its streak, bright as a lens. It wobbles as it falls, so what it
  // leaves behind it comes and goes on the way to nothing.
  const wobble = y.mul(life.y.mul(14).add(12)).add(life.z.mul(6.3)).sin().mul(0.18).add(0.62)
  const bead = exp(y.sub(0.9).div(0.05).pow2().negate()).mul(0.45)
  const streak = x
    .mul(x)
    .oneMinus()
    .pow2()
    .mul(wobble.mul(smoothstep(0, 0.6, y)).add(bead))
    .mul(smoothstep(0.92, 1, y).oneMinus())
  const shape = Fn(() => {
    const drawn = float(streak).toVar()
    If(splashing.greaterThan(0.5), () => {
      drawn.assign(splashShape(uv(), extent.xy, life, extent.z))
    })
    return drawn
  })()

  const behind = Fn((builder: NodeBuilder) => {
    const dims = scene.size(int(0)) as N
    const size = vec2(dims)
    const pixel = ivec2(screenUV.mul(size).clamp(vec2(0), size.sub(1)))
    const front = scene.load(pixel) as unknown as Node<'float'>
    const own = depth.x.div(depth.y)
    const occluded = builder.renderer.reversedDepthBuffer
      ? own.lessThan(front)
      : own.greaterThan(front)
    return dims.x.greaterThan(1).and(occluded)
  })
  const opacity: N = behind().select(0, shape.mul(tint.a)).toVar()

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    fog: false,
    side: DoubleSide,
    // Three draws a blended material with two sides twice, by two pipelines.
    forceSinglePass: true,
  })
  material.name = 'rain'
  material.vertexNode = clip()
  // The overlay's picture comes in by its alpha, which blending has multiplied into it already.
  material.colorNode = tint.rgb.div(opacity.max(0.01))
  material.opacityNode = opacity
  material.addEventListener(
    'dispose',
    subscribeOverlaySceneDepth((map) => {
      if (map) scene.value = map
    }),
  )
  return material
}

/**
 * Compiles the pipeline of `mesh` beside its first frames, not in them: Three leaves out a draw
 * whose pipeline is on its way, but only asks for one that way from `compileAsync`, which would also
 * write the uniforms that the kept draws of the scene share.
 */
export function compileBesideFrames(mesh: Mesh) {
  type Pipelines = { getForRender: (draw: object, promises?: Promise<unknown>[] | null) => unknown }
  const pipelinesOf = (renderer: unknown) => {
    const { _pipelines, backend } = renderer as {
      _pipelines?: Pipelines
      backend?: { isWebGPUBackend?: boolean }
    }
    return backend?.isWebGPUBackend ? _pipelines : undefined
  }
  // Three calls both around the draw of the mesh, with nothing else in between.
  mesh.onBeforeRender = (renderer) => {
    const pipelines = pipelinesOf(renderer)
    if (!pipelines) return
    const { getForRender } = pipelines
    pipelines.getForRender = (draw) => getForRender.call(pipelines, draw, [])
  }
  mesh.onAfterRender = (renderer) => {
    const pipelines = pipelinesOf(renderer)
    if (pipelines) Reflect.deleteProperty(pipelines, 'getForRender')
  }
}

export function createRainMesh(atmosphere: RainAtmosphere, renderer: unknown) {
  const geometry = new InstancedBufferGeometry()
  const quad = new PlaneGeometry(1, 1)
  geometry.setIndex(quad.index)
  for (const name of ['position', 'uv']) geometry.setAttribute(name, quad.getAttribute(name))
  geometry.instanceCount = rainQuads(RAIN_GLOWS)
  const mesh = new Mesh(geometry, createRainMaterial(atmosphere, renderer))
  mesh.name = 'rain'
  compileBesideFrames(mesh)
  // A drop is on a pixel for a frame or two, and the scene pass's temporal AA keeps a twentieth of
  // each frame. The overlay is drawn after it, so the rain tests the depth of the scene by itself.
  mesh.layers.set(OVERLAY_LAYER)
  mesh.renderOrder = -1
  mesh.frustumCulled = false
  mesh.raycast = () => {}
  mesh.visible = false
  return mesh
}

/** The headlights of the scene, under `root` or under one of its children. */
export function findHeadlights(root: Object3D): Object3D | null {
  for (const parent of [root, ...root.children])
    for (const child of parent.children) if (child.name === 'driving-headlights') return child
  return null
}

/** Drives the rain of the current weather on Ultra, and draws what is in the air. */
export function RainWeather() {
  const scene = useThree((state) => state.scene) as Scene
  const gl = useThree((state) => state.gl)
  const invalidate = useThree((state) => state.invalidate)
  const atmosphere = useSceneAtmosphere()
  const ultra = useViewer((state) => isStaticPresentationUltra(state))
  const weather = useViewer((state) => state.weather)
  const level = useRain((state) => state.level)
  const target = ultra ? rainLevel(weather, level) : 0
  /** What the drops were built for. They fall while the surfaces still compile. */
  const [drops, setDrops] = useState<RainProgram>('')

  const mesh = useMemo(
    () =>
      drops && atmosphere ? withRainProgram(drops, () => createRainMesh(atmosphere, gl)) : null,
    [drops, atmosphere, gl],
  )
  useEffect(() => {
    if (!mesh) return
    scene.add(mesh)
    // A capture clones the scene in the same tick, whatever its camera's layers.
    const hide = () => {
      mesh.visible = false
    }
    emitter.on('thumbnail:before-capture', hide)
    return () => {
      emitter.off('thumbnail:before-capture', hide)
      scene.remove(mesh)
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  }, [mesh, scene])

  const surfaces = useMemo(
    () => (ultra ? new RainSurfaces(scene, gl, invalidate) : null),
    [ultra, scene, gl, invalidate],
  )
  /** Holds the scene that it was drawn for, and goes with the rain. */
  const roofs = useMemo(() => (ultra ? new RainRoofs() : null), [ultra])
  useEffect(() => {
    if (!surfaces) return
    return () => {
      clearRain()
      surfaces.dispose()
      setDrops('')
    }
  }, [surfaces])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new target must wake the loop.
  useEffect(() => invalidate(), [invalidate, target])

  useFrame(({ camera }, delta) => {
    if (!surfaces) return
    // The materials hold the rain until all of it has dried, and then are what they were.
    const raining = target > 0 || rainUniforms.rainWetness.value > 0
    const program = raining ? targetRainProgram() : ''
    if (drops !== program) setDrops(program)
    const pass = getViewerSceneSnapshot()?.pass as RainScenePass | undefined
    const held = surfaces.step(program, camera, pass ?? null)
    if (!raining) return
    stepRain(target, delta, held)
    aimRainBeams(findHeadlights(scene))
    placeRainGlows(camera.position, daylightRooms.exteriorLamps, camera)
    roofs?.place(camera.position)
    if (mesh) {
      mesh.visible = rainUniforms.rainIntensity.value > 0
      const { geometry } = mesh
      ;(geometry as InstancedBufferGeometry).instanceCount = rainQuads(rainGlows.count)
    }
    invalidate()
  }, -2)

  return null
}
