import { expect, test } from 'bun:test'
import { type AnyNode, nodeRegistry, ShelfNode, sceneRegistry, useScene } from '@pascal-app/core'
import { act } from '@react-three/test-renderer'
import { createElement } from 'react'
import { BoxGeometry, Mesh, PerspectiveCamera } from 'three'
import { LiveWalkthroughController, useViewer, walkerStatus } from '../../../index'
import {
  installWalkthroughHarness,
  render,
  renderer,
  settle,
} from '../__tests__/walkthrough-controller.fixture'

installWalkthroughHarness()

const DECK = ShelfNode.parse({ id: 'shelf_deck' })
const QUAY = ShelfNode.parse({ id: 'shelf_quay' })

/** Floors of 8 by 8 m, by the x of their middle and how high they lie. */
const FLOORS = new Map<AnyNode, [number, number]>([
  [DECK, [0, 3]],
  [QUAY, [60, 0]],
])

/** Frames with a render now and then: what a frame publishes is committed by the next ones. */
async function pass(count: number) {
  for (let done = 0; done < count; done += 4) await settle(4)
}

async function lay(...floors: AnyNode[]) {
  const edit = async () => {
    useScene.setState({ nodes: Object.fromEntries(floors.map((node) => [node.id, node])) })
    for (const [node, [x, y]] of FLOORS) {
      if (floors.includes(node) === sceneRegistry.nodes.has(node.id)) continue
      if (floors.includes(node)) {
        const floor = new Mesh(new BoxGeometry(8, 0.2, 8).translate(x, y - 0.1, 0))
        sceneRegistry.nodes.set(node.id, floor)
        sceneRegistry.byType.shelf!.add(node.id)
      } else {
        sceneRegistry.nodes.delete(node.id)
        sceneRegistry.byType.shelf!.delete(node.id)
      }
    }
  }
  if (!renderer) return edit()
  await act(edit)
  await pass(40)
}

async function walk() {
  nodeRegistry._register({
    kind: 'shelf',
    schemaVersion: 1,
    schema: ShelfNode as never,
    category: 'furnish',
    capabilities: {},
  })
  await lay(DECK, QUAY)
  useViewer.getState().setWalkthroughInputMode('touch')
  useViewer.getState().setWalkthroughMode(true)
  const camera = new PerspectiveCamera(47)
  camera.position.set(0, 4.65, 0)
  await render(createElement(LiveWalkthroughController), camera)
  await pass(60)
  expect(walkerStatus).toMatchObject({ active: true, grounded: true })
  expect(camera.position.y).toBeCloseTo(4.6, 0)
  return camera
}

test('whoever stands on a deck that is deleted starts anew on a floor that is there', async () => {
  const camera = await walk()
  await lay(QUAY)
  await pass(60)
  expect(walkerStatus).toMatchObject({ active: true, paused: false, grounded: true })
  expect(camera.position.y).toBeCloseTo(1.6, 0)
  expect(Math.abs(camera.position.x - 60)).toBeLessThan(4)
})

test('with no floor left at all nobody falls, and the walk goes on once there is one', async () => {
  const camera = await walk()
  await lay()
  expect(walkerStatus).toMatchObject({ active: false, grounded: false })
  const held = camera.position.y
  await pass(60)
  expect(camera.position.y).toBe(held)
  await lay(DECK)
  await pass(60)
  expect(walkerStatus).toMatchObject({ active: true, grounded: true })
  expect(camera.position.y).toBeCloseTo(4.6, 0)
})
