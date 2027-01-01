import { afterEach, beforeEach, expect, test } from 'bun:test'
import { DirectionalLight, Group, MeshStandardMaterial, PerspectiveCamera, SpotLight } from 'three'
import { LayerPassIndex } from '../lib/layer-pass'
import { OVERLAY_LAYER, ZONE_LAYER } from '../lib/layers'
import { requestShadowUpdate } from '../lib/shadow-cache'
import { markDerivedGeometryRevision } from '../lib/shadow-urgency'
import {
  bumpLegacyGeometryRevision,
  getLegacyGeometryRevision,
} from '../systems/geometry/geometry-rebuild-notifications'
import { box, closeWorlds, open, world } from './__tests__/transversal-world'
import type { ShadowLight } from './static-render-types'
import { resetViewMotion, updateViewMotion } from './view-motion'

beforeEach(resetViewMotion)
afterEach(() => {
  closeWorlds()
  resetViewMotion()
})

/** Three storeys under a sun and `lights`, seen by an eye that has been moving for a while. */
function moving(...lights: ShadowLight[]) {
  const steel = new MeshStandardMaterial()
  const levels = [0, 1, 2].map((i) => {
    const batch = box(steel, i)
    batch.userData.nodeBatch = true
    return new Group().add(batch)
  })
  const t = world([], levels, true)
  t.guard.geometryRevision = getLegacyGeometryRevision()
  for (const light of lights) t.scene.add(light)
  open.push(new LayerPassIndex(t.scene, [ZONE_LAYER, OVERLAY_LAYER]))
  const sun = t.scene.children[0] as ShadowLight
  const all = [sun, ...lights]
  const camera = new PerspectiveCamera()
  /** The lights whose map one frame draws. r187 draws for visible casters, then clears the flag. */
  const frame = (step = 1) => {
    camera.position.x += step
    updateViewMotion(camera)
    const ready = t.baked.prepare(t.scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving: step !== 0,
      walkActive: true,
      shadowsEnabled: true,
      guard: t.guard,
    })
    expect(ready).toBe(true)
    return t.baked.render(
      t.scene,
      () =>
        all.filter((light) => {
          const drawn = light.visible && light.castShadow && light.shadow!.needsUpdate
          if (drawn) light.shadow!.needsUpdate = false
          return drawn
        }),
      true,
    )
  }
  const frames = (count: number, step = 1) => Array.from({ length: count }, () => frame(step))
  /** What `count` moving frames add to the counters. */
  const count = (n: number) => {
    const before = t.baked.getStats()
    const drawn = frames(n).flat().length
    const after = t.baked.getStats()
    return {
      drawn,
      steady: after.steadyFrames - before.steadyFrames,
      shadows: (after.steadyRefusals.shadows ?? 0) - (before.steadyRefusals.shadows ?? 0),
    }
  }
  frames(6)
  return { ...t, sun, frame, frames, count }
}

function lamp(castShadow: boolean, visible: boolean) {
  const spot = new SpotLight(0xffffff, 3) as SpotLight & ShadowLight
  spot.shadow.autoUpdate = false
  return Object.assign(spot, { castShadow, visible })
}

const fill = () => {
  const light = new DirectionalLight(0xffffff, 1) as DirectionalLight & ShadowLight
  light.shadow.autoUpdate = false
  return light
}

const STEADY = { drawn: 0, steady: 40, shadows: 0 }

test('a moving view over a still scene repeats its lists, whatever else is lit', () => {
  expect(moving().count(40)).toEqual(STEADY)
  // Three draws no map for these, so nothing would ever clear a request made to them.
  expect(moving(fill()).count(40)).toEqual(STEADY)
  expect(moving(lamp(false, true)).count(40)).toEqual(STEADY)
  expect(moving(lamp(true, false)).count(40)).toEqual(STEADY)
  expect(moving(lamp(true, true)).count(40)).toEqual(STEADY)
})

test('a light that starts to cast again draws what changed without it, once', () => {
  for (const hide of ['visible', 'castShadow'] as const) {
    const spot = lamp(true, true)
    const t = moving(spot)
    spot[hide] = false
    expect(t.count(4).drawn).toBe(0)
    requestShadowUpdate('geometry')
    expect(t.frame()).toEqual([t.sun])
    spot[hide] = true
    expect(t.frame()).toEqual([spot])
    t.frame()
    expect(t.count(40)).toEqual(STEADY)
  }
})

test('derived work waits for a still view, then draws once', () => {
  const t = moving()
  requestShadowUpdate('tier')
  expect(t.count(40)).toEqual(STEADY)
  expect(t.frames(6, 0).filter((drawn) => drawn.length)).toEqual([[t.sun]])
})

test('a rebuild draws at once in motion, also when its number is that of a derived publication', () => {
  const t = moving()
  // The viewer counts its publications separately. Its numbers say nothing about this one.
  markDerivedGeometryRevision(getLegacyGeometryRevision() + 1)
  bumpLegacyGeometryRevision()
  t.guard.geometryRevision = getLegacyGeometryRevision()
  expect(t.frame()).toEqual([t.sun])
  t.frames(2)
  expect(t.count(40)).toEqual(STEADY)
})
