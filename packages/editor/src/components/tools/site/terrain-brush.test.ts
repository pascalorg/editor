import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  clearSceneHistory,
  heightAt,
  persistedTerrainFieldOf,
  SiteNode,
  useLiveNodeOverrides,
  useLiveTerrain,
  useScene,
} from '@pascal-app/core'
import { createBrushGesture } from '../../../lib/brush-gesture'
import { cancelGestures, hasLiveGestures } from '../../../lib/gesture-lifecycle'
import useEditor from '../../../store/use-editor'
import { terrainBrushConsumer } from './terrain-brush'

const SITE_ID = 'site_terrain_brush' as AnyNodeId
let dragging = false

const site = () => useScene.getState().nodes[SITE_ID] as SiteNode
const history = () => useScene.temporal.getState().pastStates.length
const live = () => useLiveTerrain.getState().strokeOf(SITE_ID)

function brush() {
  return createBrushGesture(
    terrainBrushConsumer(() => site() ?? null),
    { isCameraDragging: () => dragging },
  )
}

function captureTarget() {
  const held = new Set<number>()
  return {
    held,
    hasPointerCapture: (id: number) => held.has(id),
    setPointerCapture: (id: number) => void held.add(id),
    releasePointerCapture: (id: number) => void held.delete(id),
  }
}

/** A raise stroke from `x0` to `x1` along z = 0, held. */
function stroke(x0: number, x1: number) {
  const gesture = brush()
  expect(gesture.down({ pointerId: 1, button: 0 }, [x0, 0], captureTarget())).toBe('begin')
  for (let x = x0 + 0.5; x <= x1; x += 0.5) gesture.move(1, [x, 0])
  return gesture
}

beforeEach(() => {
  dragging = false
  const node = SiteNode.parse({
    id: SITE_ID,
    polygon: {
      type: 'polygon',
      points: [
        [-10, -10],
        [10, -10],
        [10, 10],
        [-10, 10],
      ],
    },
  })
  useScene.getState().setScene({ [SITE_ID]: node }, [SITE_ID])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
  useLiveTerrain.getState().endAll()
  useEditor.setState({
    terrainVerb: 'raise',
    terrainSampling: false,
    terrainFlattenTarget: null,
    terrainBrush: { ...useEditor.getState().terrainBrush, radius: 2, strength: 0.6 },
  })
})
afterEach(() => {
  cancelGestures('unmount')
  useLiveTerrain.getState().endAll()
  useLiveNodeOverrides.getState().clearAll()
})

test('dabs land live against a frozen snapshot and the release writes one quantised undo step', () => {
  let writes = 0
  const stop = useScene.subscribe(() => writes++)
  const gesture = stroke(-2, 2)
  stop()
  expect(writes).toBe(0)
  const stroking = live()!
  expect(heightAt(stroking.field, 0, 0)).toBeGreaterThan(0)
  // The raycast surface stays the pointer-down field, so the cursor never climbs the hill.
  expect(heightAt(stroking.snapshot, 0, 0)).toBe(0)
  expect(gesture.up(1)).toBe(true)
  expect(live()).toBeUndefined()
  expect(history()).toBe(1)
  const persisted = persistedTerrainFieldOf(site())!
  // Stored as the quantised field: within one storage step of the live result.
  expect(Math.abs(heightAt(persisted, 0, 0) - heightAt(stroking.field, 0, 0))).toBeLessThan(0.01)
  useScene.temporal.getState().undo()
  expect(site().terrain).toBeUndefined()
})

test('a second stroke starts from the sculpted ground and keeps it', () => {
  stroke(-2, 2).up(1)
  const first = heightAt(persistedTerrainFieldOf(site())!, 0, 0)
  const gesture = stroke(-2, 2)
  expect(heightAt(live()!.snapshot, 0, 0)).toBeCloseTo(first, 6)
  gesture.up(1)
  expect(heightAt(persistedTerrainFieldOf(site())!, 0, 0)).toBeGreaterThan(first)
  expect(history()).toBe(2)
})

test('the eyedropper samples the ground and never deposits a dab', () => {
  stroke(-2, 2).up(1)
  const height = heightAt(persistedTerrainFieldOf(site())!, 0, 0)
  useEditor.setState({ terrainVerb: 'flatten', terrainSampling: true })
  expect(brush().down({ pointerId: 1, button: 0 }, [0, 0])).toBe('ignore')
  expect(useEditor.getState().terrainFlattenTarget).toBeCloseTo(height, 2)
  expect(useEditor.getState().terrainSampling).toBe(false)
  expect(live()).toBeUndefined()
  expect(history()).toBe(1)
})

test('a camera move mid-stroke skips dabs and drops the anchor, so nothing is smeared', () => {
  const gesture = stroke(-6, -5)
  const state = gesture.state!
  expect(state.stroke.lastX).not.toBeNull()
  dragging = true
  expect(gesture.move(1, [6, 0])).toBe('skip')
  expect(state.stroke.lastX).toBeNull()
  dragging = false
  gesture.up(1)
  // Nothing was bridged across the lot while the camera moved.
  expect(heightAt(persistedTerrainFieldOf(site())!, 0, 0)).toBe(0)
})

test('every cancel path restores the ground exactly, with no write and no undo entry', () => {
  const paths: [string, (gesture: ReturnType<typeof brush>) => void][] = [
    ['escape', (g) => g.cancel()],
    ['lost capture', (g) => g.lostCapture(1)],
    ['pointer cancel', (g) => g.pointerCancel(1)],
    ['pinch', (g) => expect(g.down({ pointerId: 2, button: 0 }, [1, 1])).toBe('abandon')],
    ['stale', () => useScene.getState().deleteNode(SITE_ID)],
  ]
  for (const [name, end] of paths) {
    const target = captureTarget()
    const gesture = brush()
    gesture.down({ pointerId: 1, button: 0 }, [0, 0], target)
    gesture.move(1, [0.5, 0])
    expect(live()).toBeDefined()
    end(gesture)
    expect({ name, live: live() ?? null }).toEqual({ name, live: null })
    expect(target.held.size).toBe(0)
    expect(hasLiveGestures()).toBe(false)
    expect(gesture.up(1)).toBe(false)
    if (name !== 'stale') {
      expect(site().terrain).toBeUndefined()
      expect(history()).toBe(0)
    }
  }
})
