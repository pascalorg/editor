import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  FenceGateNode,
  FenceNode,
  type GeometryContext,
  nodeMechanism,
  nodeRegistry,
  registerNode,
  sceneRegistry,
  toggleNodeMechanism,
  useInteractive,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  buildFirstPersonColliderWorldFromRegistry,
  disposeObject3DResources,
  mechanismHudInteract,
} from '@pascal-app/viewer'
import { type Object3D, Raycaster, Vector3 } from 'three'
import { fenceGateDefinition } from './definition'
import { buildFenceFeatureGeometry } from './geometry'
import { toggleFenceGate } from './interaction'
import {
  displayedFenceGateAngle,
  isFenceGateOn,
  isFenceGateSwinging,
  MAX_GATE_SETTLE_FRAMES,
  resetFenceGatePoses,
  stepFenceGatePoses,
  watchFenceGatePoses,
  withFenceGatePose,
} from './walk-pose'

// A 6 m fence along x with a 1.2 m gate in its middle (x 2.4 to 3.6).
const fence = FenceNode.parse({ id: 'fence_walk', start: [0, 0], end: [6, 0] })
const closedGate = FenceGateNode.parse({
  id: 'fence-gate_walk',
  parentId: fence.id,
  center: 3,
  width: 1.2,
  openAngle: 0,
})

let now = 0
let stopWatching: () => void = () => {}
const settled: string[] = []
const onSettled = (event: { nodeId: string }) => settled.push(event.nodeId)

const gate = () => useScene.getState().nodes[closedGate.id as AnyNodeId] as FenceGateNode

/** What the geometry system does for the gate: rebuild it at the angle it is drawn at. */
function rebuildGate() {
  const previous = sceneRegistry.nodes.get(closedGate.id)
  if (previous) disposeObject3DResources(previous as Object3D)
  const ctx: GeometryContext = {
    resolve: (id) => useScene.getState().nodes[id as AnyNodeId] as never,
    parent: fence,
    children: [],
    siblings: [],
  }
  const object = buildFenceFeatureGeometry(gate(), ctx)
  object.updateMatrixWorld(true)
  sceneRegistry.nodes.set(closedGate.id, object)
  sceneRegistry.byType['fence-gate']!.add(closedGate.id)
  useScene.getState().clearDirty(closedGate.id as AnyNodeId)
}

/** Frames at 60 fps; the geometry system rebuilds the gate whenever it is dirty, unless held. */
function runFrames(count: number, { rebuild = true } = {}) {
  for (let i = 0; i < count; i++) {
    now += 1000 / 60
    stepFenceGatePoses(now)
    if (rebuild && useScene.getState().dirtyNodes.has(closedGate.id as AnyNodeId)) rebuildGate()
  }
}

/** Whether a walker at waist height, crossing the fence line through the gateway, is stopped. */
function gatewayBlocked(): boolean {
  const world = buildFirstPersonColliderWorldFromRegistry()
  if (!world) return false
  try {
    const ray = new Raycaster(new Vector3(3, 0.5, -2), new Vector3(0, 0, 1), 0, 4)
    return ray.intersectObject(world.mesh, false).length > 0
  } finally {
    world.dispose()
  }
}

const hud = () => mechanismHudInteract(gate())

beforeEach(() => {
  registerNode(fenceGateDefinition)
  useScene.setState({
    nodes: { [fence.id]: { ...fence, children: [closedGate.id] }, [closedGate.id]: closedGate },
    rootNodeIds: [fence.id],
    readOnly: false,
  } as never)
  useScene.getState().dirtyNodes.clear()
  stopWatching = watchFenceGatePoses()
  emitter.on('mechanism:settled', onSettled)
  rebuildGate()
})

afterEach(() => {
  emitter.off('mechanism:settled', onSettled)
  stopWatching()
  resetFenceGatePoses()
  for (const id of Object.keys(useInteractive.getState().mechanisms))
    useInteractive.getState().removeMechanism(id as AnyNodeId)
  settled.length = 0
  const object = sceneRegistry.nodes.get(closedGate.id)
  if (object) disposeObject3DResources(object as Object3D)
  sceneRegistry.clear()
  nodeRegistry._reset()
  useScene.setState({ nodes: {}, rootNodeIds: [], readOnly: false } as never)
  useScene.getState().dirtyNodes.clear()
})

describe('a fence gate in the walkthrough', () => {
  for (const readOnly of [false, true]) {
    test(`E opens, closes and re-closes it without touching the document${readOnly ? ' (read-only scene)' : ''}`, () => {
      useScene.setState({ readOnly } as never)
      const saved = gate()
      expect(nodeMechanism(saved)?.verb).toBe('open')
      expect(hud()).toEqual({ label: saved.name ?? 'item', verb: 'open' })
      expect(gatewayBlocked()).toBe(true)

      // Open: the prompt turns at once; the gateway clears once the leaves land and rebuild.
      expect(toggleNodeMechanism(gate())).toBe(true)
      expect(hud()?.verb).toBe('close')
      runFrames(10)
      expect(settled).toEqual([])
      runFrames(40)
      expect(settled).toEqual([closedGate.id])
      expect(displayedFenceGateAngle(gate())).toBe(90)
      expect(gatewayBlocked()).toBe(false)

      // Close it again.
      toggleNodeMechanism(gate())
      expect(hud()?.verb).toBe('open')
      runFrames(50)
      expect(settled).toEqual([closedGate.id, closedGate.id])
      expect(displayedFenceGateAngle(gate())).toBe(0)
      expect(gatewayBlocked()).toBe(true)

      // And open and close once more: re-closed, it still blocks.
      toggleNodeMechanism(gate())
      runFrames(50)
      expect(gatewayBlocked()).toBe(false)
      toggleNodeMechanism(gate())
      runFrames(50)
      expect(gatewayBlocked()).toBe(true)
      expect(hud()?.verb).toBe('open')

      // The saved gate is the very node it was: no write, so no undo step, no autosave.
      expect(gate()).toBe(saved)
      expect(gate().openAngle).toBe(0)
    })
  }

  test('a gate saved open opens to its saved angle and closes from it', () => {
    useScene
      .getState()
      .updateNode(closedGate.id as AnyNodeId, { openAngle: 40 } as Partial<AnyNode>)
    rebuildGate()
    expect(hud()?.verb).toBe('close')
    toggleNodeMechanism(gate())
    runFrames(50)
    expect(displayedFenceGateAngle(gate())).toBe(0)
    toggleNodeMechanism(gate())
    runFrames(50)
    expect(displayedFenceGateAngle(gate())).toBe(40)
    expect(gate().openAngle).toBe(40)
  })

  test('a saved edit to its angle takes the gate back from the walkthrough', () => {
    toggleNodeMechanism(gate())
    runFrames(50)
    expect(useInteractive.getState().mechanisms[closedGate.id as AnyNodeId]).toBe(true)

    expect(settled).toEqual([closedGate.id])

    useScene
      .getState()
      .updateNode(closedGate.id as AnyNodeId, { openAngle: 30 } as Partial<AnyNode>)
    expect(useInteractive.getState().mechanisms[closedGate.id as AnyNodeId]).toBeUndefined()
    expect(displayedFenceGateAngle(gate())).toBe(30)
    // Taken back to its saved angle: rebuilt there, it reports, so the collider follows.
    runFrames(1, { rebuild: false })
    expect(settled).toEqual([closedGate.id])
    runFrames(1)
    runFrames(5)
    expect(settled).toEqual([closedGate.id, closedGate.id])
  })

  test('an edit that leaves its angle alone keeps its switch and reports nothing', () => {
    // Switched closed while saved closed: one report, for that switch.
    useInteractive.getState().setMechanism(closedGate.id as AnyNodeId, false)
    runFrames(1)
    expect(settled).toEqual([closedGate.id])
    useScene
      .getState()
      .updateNode(closedGate.id as AnyNodeId, { name: 'Front gate' } as Partial<AnyNode>)
    runFrames(5)
    expect(useInteractive.getState().mechanisms[closedGate.id as AnyNodeId]).toBe(false)
    expect(settled).toEqual([closedGate.id])
  })

  test('it leaves the static batch while it swings, and joins it again when it lands', () => {
    const excluded = fenceGateDefinition.capabilities.batchable?.excluded
    expect(excluded?.(gate())).toBe(false)
    toggleNodeMechanism(gate())
    runFrames(5)
    expect(isFenceGateSwinging(closedGate.id)).toBe(true)
    expect(excluded?.(gate())).toBe(true)
    runFrames(45)
    expect(excluded?.(gate())).toBe(false)
  })

  test('a rebuild that never comes reports after a fixed number of frames, whatever else changes', () => {
    toggleNodeMechanism(gate())
    // The leaves swing for 32 frames; then the gate stays dirty and the fence keeps changing.
    for (let i = 0; i < 32 + MAX_GATE_SETTLE_FRAMES + 5; i++) {
      useScene
        .getState()
        .updateNode(fence.id as AnyNodeId, { name: `Fence ${i}` } as Partial<AnyNode>)
      runFrames(1, { rebuild: false })
      if (settled.length > 0) {
        expect(i).toBeLessThanOrEqual(32 + MAX_GATE_SETTLE_FRAMES)
        break
      }
    }
    expect(settled).toEqual([closedGate.id])
  })

  test("the editor's button reads and toggles the gate as the walkthrough left it", () => {
    // Saved partly open, then closed in the walkthrough: the button reads Open and opens it.
    useScene
      .getState()
      .updateNode(closedGate.id as AnyNodeId, { openAngle: 40 } as Partial<AnyNode>)
    rebuildGate()
    toggleNodeMechanism(gate())
    runFrames(50)
    expect(displayedFenceGateAngle(gate())).toBe(0)
    expect(isFenceGateOn(gate(), useInteractive.getState())).toBe(false)

    const frames: FrameRequestCallback[] = []
    const host = globalThis as { window?: unknown }
    const realWindow = host.window
    host.window = {
      performance: { now: () => 0 },
      requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
      cancelAnimationFrame: () => {},
    }
    const reports = settled.length
    try {
      toggleFenceGate(closedGate.id as AnyNodeId)
      // The swing starts where the gate stands, not at its saved angle.
      expect(useInteractive.getState().mechanisms[closedGate.id as AnyNodeId]).toBeUndefined()
      // Mid-swing, nothing reports the leaves at rest.
      for (let i = 0; i < 10; i++) frames.shift()?.(16 * (i + 1))
      runFrames(3)
      expect(settled.length).toBe(reports)
      for (let time = 176; frames.length > 0 && time < 5000; time += 16) frames.shift()?.(time)
    } finally {
      host.window = realWindow
    }
    expect(gate().openAngle).toBe(90)
    // Landed and saved: reported once, at the angle it landed on, once rebuilt there.
    runFrames(5)
    expect(settled.length).toBe(reports + 1)
    expect(isFenceGateOn(gate(), useInteractive.getState())).toBe(true)
  })

  test("the editor's swing back to the saved angle still reports the gate at rest", () => {
    // Saved closed, opened in the walkthrough; the editor's button closes it: nothing saved changes.
    toggleNodeMechanism(gate())
    runFrames(50)
    expect(displayedFenceGateAngle(gate())).toBe(90)
    const saved = gate()

    const frames: FrameRequestCallback[] = []
    const host = globalThis as { window?: unknown }
    const realWindow = host.window
    host.window = {
      performance: { now: () => 0 },
      requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
      cancelAnimationFrame: () => {},
    }
    const reports = settled.length
    try {
      toggleFenceGate(closedGate.id as AnyNodeId)
      for (let time = 16; frames.length > 0 && time < 5000; time += 16) frames.shift()?.(time)
    } finally {
      host.window = realWindow
    }
    expect(gate().openAngle).toBe(0)
    expect(gate()).toBe(saved)
    runFrames(5)
    expect(settled.length).toBe(reports + 1)
    expect(gatewayBlocked()).toBe(true)
  })

  test('a live preview of its angle shows over the pose the walkthrough left', () => {
    toggleNodeMechanism(gate())
    runFrames(50)
    expect(displayedFenceGateAngle(gate())).toBe(90)

    const reports = settled.length
    useLiveNodeOverrides.getState().set(closedGate.id, { openAngle: 30 })
    try {
      // The pose gives way, as to a saved edit: the preview is what the gate is built at.
      expect(withFenceGatePose({ ...gate(), openAngle: 30 }).openAngle).toBe(30)
      expect(isFenceGateOn(gate(), useInteractive.getState())).toBe(false)
    } finally {
      useLiveNodeOverrides.getState().clearFields(closedGate.id, ['openAngle'])
    }
    // Cancelled: the gate stands at its saved angle (closed), and says so only once rebuilt there.
    runFrames(5, { rebuild: false })
    expect(settled.length).toBe(reports)
    // Rebuilt on the next frame, it reports on the one after, as a landed swing does.
    runFrames(2)
    expect(settled.length).toBe(reports + 1)
    expect(gatewayBlocked()).toBe(true)
  })

  test('a switch that moves nothing still reports the gate at rest', () => {
    // Saved closed and switched closed: no swing, but whoever waits for it hears it land.
    useInteractive.getState().setMechanism(closedGate.id as AnyNodeId, false)
    expect(isFenceGateSwinging(closedGate.id)).toBe(false)
    expect(settled).toEqual([])
    runFrames(1)
    expect(settled).toEqual([closedGate.id])
  })

  test('a gate removed while the walkthrough holds it open reports, so its leaves stop blocking', () => {
    toggleNodeMechanism(gate())
    runFrames(50)
    expect(settled).toEqual([closedGate.id])
    useScene.setState({
      nodes: { [fence.id]: { ...fence, children: [] } },
    } as never)
    runFrames(1, { rebuild: false })
    expect(settled).toEqual([closedGate.id, closedGate.id])
  })

  test('a gate removed reports once, whatever was pending for it', () => {
    // A switch that moves nothing queues a report; the removal replaces it, not adds to it.
    useInteractive.getState().setMechanism(closedGate.id as AnyNodeId, false)
    useScene.setState({
      nodes: { [fence.id]: { ...fence, children: [] } },
    } as never)
    runFrames(3, { rebuild: false })
    expect(settled).toEqual([closedGate.id])
  })

  test('the editor action menu leaves its button to the gate', () => {
    expect(nodeMechanism(gate())?.actionMenu).toBe(false)
  })
})
