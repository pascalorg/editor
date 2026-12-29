import type { Object3D } from 'three'
import { POOLED_LIGHT_LAYER } from './layers'

export type SceneCensus = { meshes: number; lines: number; sprites: number; lights: number }

type CensusCursor = {
  /** The last complete count; a pass in progress never shows through. */
  counted: SceneCensus | null
  partial: SceneCensus
  /** Objects still to visit; empty between passes. */
  stack: Object3D[]
  startedAt: number
}

/** A new count starts at most this often: the numbers barely move between two readings. */
const CENSUS_INTERVAL_MS = 2000
const CENSUS_SLICE_MS = 0.5
/** Objects visited between two clock reads. */
const CLOCK_STRIDE = 64

const cursors = new WeakMap<Object3D, CensusCursor>()

function emptyCensus(): SceneCensus {
  return { meshes: 0, lines: 0, sprites: 0, lights: 0 }
}

function cursorFor(scene: Object3D): CensusCursor {
  let cursor = cursors.get(scene)
  if (!cursor) {
    cursor = { counted: null, partial: emptyCensus(), stack: [], startedAt: -Infinity }
    cursors.set(scene, cursor)
  }
  return cursor
}

/** What the static render submitted, counted by its own pass; absent while it is not ready. */
function submittedCensus(scene: Object3D): SceneCensus | null {
  const { __staticRenderReady: ready, __staticRenderCensus: census } = scene.userData
  return ready === true && census ? (census as SceneCensus) : null
}

/** Counts one object and queues its children; a hidden object hides its whole subtree. */
function visit(object: Object3D, cursor: CensusCursor): void {
  if (object.visible === false) return
  const out = cursor.partial
  const kind = object as Object3D & {
    isMesh?: boolean
    isLine?: boolean
    isSprite?: boolean
    isLight?: boolean
  }
  if (kind.isMesh) out.meshes++
  else if (kind.isLine) out.lines++
  else if (kind.isSprite) out.sprites++
  else if (kind.isLight && !object.layers.isEnabled(POOLED_LIGHT_LAYER)) out.lights++
  for (const child of object.children) cursor.stack.push(child)
}

function start(scene: Object3D, cursor: CensusCursor, now: number): void {
  cursor.partial = emptyCensus()
  cursor.stack.length = 0
  cursor.stack.push(scene)
  cursor.startedAt = now
}

function run(cursor: CensusCursor, deadline: number): void {
  const { stack } = cursor
  let untilClock = CLOCK_STRIDE
  while (stack.length > 0) {
    visit(stack.pop()!, cursor)
    if (--untilClock > 0) continue
    if (performance.now() >= deadline) break
    untilClock = CLOCK_STRIDE
  }
  if (stack.length === 0) cursor.counted = cursor.partial
}

/** One bounded slice of the count. The engine drives it once per frame for every reader. */
export function advanceSceneCensus(scene: Object3D, budgetMs = CENSUS_SLICE_MS): void {
  if (submittedCensus(scene)) return
  const cursor = cursorFor(scene)
  const now = performance.now()
  if (cursor.stack.length === 0) {
    if (now - cursor.startedAt < CENSUS_INTERVAL_MS) return
    start(scene, cursor, now)
  }
  run(cursor, now + budgetMs)
}

/** The latest complete census, or null before the first one ends. Never walks the scene. */
export function readSceneCensus(scene: Object3D): SceneCensus | null {
  return submittedCensus(scene) ?? cursors.get(scene)?.counted ?? null
}

/** The latest complete census, counting now when none exists yet. */
export function requireSceneCensus(scene: Object3D): SceneCensus {
  const known = readSceneCensus(scene)
  if (known) return known
  const cursor = cursorFor(scene)
  start(scene, cursor, performance.now())
  run(cursor, Infinity)
  return cursor.counted!
}
