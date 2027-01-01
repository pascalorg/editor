import { expect, test } from 'bun:test'
import { Scene, SpotLight } from 'three'
import { renderWithSceneMatrices } from './scene-matrices'
import { SHADOW_SETTLE_FRAMES, setShadowOwner } from './shadow-cache'
import { createShadowPace, paceShadow, waitsForNextStep } from './shadow-pace'

/** A lamp 1.5 m above the ground that looks 24 m along -z. */
function lamp() {
  const spot = new SpotLight(0xffffff, 28, 48, 0.5)
  const place = (z: number, turn = 0) => {
    spot.position.set(0, 1.5, z)
    spot.target.position.set(Math.sin(turn) * 24, 1.5, z - Math.cos(turn) * 24)
    spot.updateMatrixWorld(true)
    spot.target.updateMatrixWorld(true)
  }
  place(0)
  return { spot, place }
}

test('the map of a paced lamp waits until it travelled, turned or aged by a step', () => {
  const { spot, place } = lamp()
  expect(waitsForNextStep(spot, 0)).toBe(false)
  paceShadow(spot, createShadowPace())
  expect(waitsForNextStep(spot, 0)).toBe(false)

  place(-0.7)
  expect(waitsForNextStep(spot, 50)).toBe(true)
  place(-0.8)
  expect(waitsForNextStep(spot, 60)).toBe(false)
  // The next step starts from here.
  place(-1.5)
  expect(waitsForNextStep(spot, 70)).toBe(true)
  place(-1.5, 0.03)
  expect(waitsForNextStep(spot, 80)).toBe(true)
  place(-1.5, 0.04)
  expect(waitsForNextStep(spot, 90)).toBe(false)
  expect(waitsForNextStep(spot, 339)).toBe(true)
  expect(waitsForNextStep(spot, 340)).toBe(false)

  paceShadow(spot, null)
  expect(waitsForNextStep(spot, 341)).toBe(false)
})

test('the shadow cache lets a paced lamp move ahead of its map, and draws what else changes at once', () => {
  const { spot, place } = lamp()
  spot.castShadow = true
  spot.shadow.autoUpdate = false
  const scene = new Scene().add(spot, spot.target)
  const draws = () =>
    renderWithSceneMatrices(scene, () => {
      const drew = spot.shadow.needsUpdate
      spot.shadow.needsUpdate = false
      return drew
    })
  const settle = () => {
    for (let i = 0; i <= SHADOW_SETTLE_FRAMES; i++) draws()
  }
  settle()
  place(-0.1)
  expect(draws()).toBe(true)

  paceShadow(spot, createShadowPace())
  place(-0.2)
  expect(draws()).toBe(true)
  place(-0.3)
  expect(draws()).toBe(false)
  place(-2)
  expect(draws()).toBe(true)

  // A slot that now lights another room has no map of it to wait with.
  place(-2.1)
  setShadowOwner(spot, 'another room')
  expect(draws()).toBe(true)
  paceShadow(spot, null)
})
