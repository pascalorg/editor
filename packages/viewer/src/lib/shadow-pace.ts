import { type Light, type Object3D, Vector3 } from 'three'

/** What a map drawn a moment ago may be behind its lamp before the step shows. */
const MAX_TRAVEL_M = 0.75
const MIN_TURN_DOT = Math.cos((2 * Math.PI) / 180)
const MAX_AGE_MS = 250

/** Where the lamp stood when its map was last asked for. */
export type ShadowPace = { at: number; position: Vector3; direction: Vector3 }
export const createShadowPace = (): ShadowPace => ({
  at: Number.NEGATIVE_INFINITY,
  position: new Vector3(),
  direction: new Vector3(),
})

type AimedLight = Light & { target?: Object3D }
const paces = new WeakMap<Light, ShadowPace>()
const position = new Vector3()
const direction = new Vector3()

/**
 * Lets the shadow map of a lamp that moves on every frame follow it in steps. Between two of them
 * the shader reads the map with the matrix it was drawn with, so its shadows stay where they were.
 */
export function paceShadow(light: Light, pace: ShadowPace | null): void {
  if (pace) paces.set(light, pace)
  else paces.delete(light)
}

/** Whether the map of `light` is still good. If not, the caller draws it now. */
export function waitsForNextStep(light: AimedLight, now = performance.now()): boolean {
  const pace = paces.get(light)
  if (!(pace && light.target)) return false
  position.setFromMatrixPosition(light.matrixWorld)
  direction.setFromMatrixPosition(light.target.matrixWorld).sub(position).normalize()
  if (
    now - pace.at < MAX_AGE_MS &&
    position.distanceTo(pace.position) < MAX_TRAVEL_M &&
    direction.dot(pace.direction) > MIN_TURN_DOT
  )
    return true
  pace.at = now
  pace.position.copy(position)
  pace.direction.copy(direction)
  return false
}
