import { expect, test } from 'bun:test'
import { OrthographicCamera, PerspectiveCamera, Vector3, Vector4 } from 'three'
import { createDaylightSky, WEATHER_COVER } from './sky'
import { presetInstant, solarLight } from './solar'
import { projectSun } from './sun-shafts'

const sun = { sunDirection: new Vector3(0, 0, -1), elevation: 6, sunIntensity: 1 }

test('a sun at infinity follows the shifted lens and rotation, never camera translation', () => {
  const camera = new PerspectiveCamera(55, 1.6)
  camera.setViewOffset(2880, 1800, 660, 350, 1440, 900)
  camera.rotation.set(0.06, 0.1, 0.04)
  camera.updateMatrixWorld()
  const projected = projectSun(camera, sun, new Vector4())
  const ndc = sun.sunDirection.clone().multiplyScalar(100).project(camera)
  expect(projected.x).toBeCloseTo((1 + ndc.x) / 2, 8)
  expect(projected.y).toBeCloseTo((1 - ndc.y) / 2, 8)
  camera.position.set(45, 180, -250)
  camera.updateMatrixWorld()
  expect(projectSun(camera, sun, new Vector4())).toEqual(projected)
  expect(projectSun(new OrthographicCamera(), sun, new Vector4()).z).toBe(0)
})

test('visibility falls continuously across the frame edge and stays finite behind the lens', () => {
  const camera = new PerspectiveCamera(90, 1)
  const visibility = (x: number, z = -1) =>
    projectSun(camera, { ...sun, sunDirection: new Vector3(x, 0, z).normalize() }, new Vector4()).z
  const samples = [0, 0.94, 1, 1.12, 1.29].map((x) => visibility(x))
  expect(samples[0]).toBe(1)
  for (let i = 1; i < samples.length; i++) expect(samples[i]).toBeLessThan(samples[i - 1]!)
  expect(samples.at(-1)).toBe(0)
  expect(visibility(1, 0)).toBe(0)
  expect(visibility(0, 1)).toBe(0)
})

test('a moon in front of the lens, a dark key and the first two degrees produce no shafts', () => {
  const camera = new PerspectiveCamera()
  const at = (elevation: number, sunIntensity = 1) =>
    projectSun(camera, { ...sun, elevation, sunIntensity }, new Vector4())
  for (const elevation of [-14, -4, 0, 2]) expect(at(elevation).z).toBe(0)
  expect(at(30, 0).z).toBe(0)
  expect(at(4).z).toBeCloseTo(0.5)
  expect(at(6).z).toBe(1)
  expect(at(6).w).toBe(0)
  expect(at(60).w).toBe(1)
})

test('the golden horizon keeps a warm key against a cool zenith and twilight preserves blue fill', () => {
  const sky = createDaylightSky()
  for (const preset of ['golden', 'blue', 'night', 'midday'] as const) {
    const day = new Date(2026, 5, 21, 12)
    const light = solarLight(presetInstant(day, 25.2, 55.27, preset), 25.2, 55.27, 0)
    const original = light.color.clone()
    sky.update(light, WEATHER_COVER.clear)
    expect(light.color).toEqual(original)
    const zenith = sky.radianceCpu(new Vector3(0, 1, 0))
    if (preset === 'golden') {
      const key = sky.radianceCpu(new Vector3(light.direction.x, 0, light.direction.z))
      expect(key.r).toBeGreaterThan(3 * key.b)
      expect(zenith.b).toBeGreaterThan(2 * zenith.g)
    } else if (preset === 'midday') {
      expect(sky.top.value.getHexString()).toBe('4f82b8')
    } else {
      expect(zenith.b).toBeGreaterThan(3 * zenith.g)
    }
  }
})
