import { afterAll, afterEach, beforeAll, expect, jest, spyOn, test } from 'bun:test'
import {
  AnyNode,
  type AnyNodeId,
  LevelNode,
  loadPlugin,
  nodeRegistry,
  type RobotNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { type ComponentType, useLayoutEffect } from 'react'
import type { Mesh, Object3D } from 'three'
import { FloorElevationSystem } from '../__tests__/harness'
import { builtinPlugin } from '../index'
import { configureRobotDescriptions, type RobotDescriptionLocation } from './descriptions'
import { ROBOT_LOAD_DEADLINE_MS } from './limits'

/**
 * A robot is settled only once its description and every mesh read have ended (loaded, failed,
 * refused or timed out). It is unsettled, with a dirty mark, whenever it starts loading: on every
 * mount and every new description or host resolver, so scene-ready and bakes wait for it as for
 * an item's model. Settling marks it again so the batch collects it as drawn. A robot with nothing
 * to draw keeps its stand-in box. Taking it down aborts its reads.
 */

const ARM = (name = 'arm') =>
  `<robot name="${name}"><link name="base"><visual><geometry><box size="0.4 0.4 0.2"/></geometry></visual></link></robot>`
const oneMesh = (path = 'package://p/part.obj') =>
  `<robot name="one"><link name="base"><visual><geometry><mesh filename="${path}"/></geometry></visual></link></robot>`
const PART = 'https://cdn.example.com/p/part.obj'

let restoreRegistry: () => void
const savedScene = useScene.getState()
let RobotRenderer: ComponentType<{ node: RobotNode }>
// The test renderer's teardown stops three's animation loop, which needs a frame scheduler.
const frameScheduler = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] as const
const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
const wasActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT
beforeAll(async () => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.requestAnimationFrame ??= () => 0
  globalThis.cancelAnimationFrame ??= () => {}
  restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._reset()
  await loadPlugin(builtinPlugin)
  const source = nodeRegistry.get('robot')!.renderer as {
    module: () => Promise<{ default: ComponentType<{ node: RobotNode }> }>
  }
  RobotRenderer = (await source.module()).default
})
afterEach(() => {
  configureRobotDescriptions(null)
  useScene.setState(savedScene)
})
afterAll(() => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = wasActEnvironment
  restoreRegistry()
  ;[globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = frameScheduler
})

function sceneWith(description: Record<string, unknown>) {
  const level = LevelNode.parse({})
  const robot = AnyNode.parse({
    type: 'robot',
    parentId: level.id,
    description,
  }) as unknown as RobotNode
  useScene.setState({
    nodes: { [level.id]: { ...level, children: [robot.id] }, [robot.id]: robot } as never,
    rootNodeIds: [level.id] as never,
  })
  useScene.getState().markDirty(robot.id as AnyNodeId)
  return robot
}

async function mount(robot: RobotNode) {
  const renderer = await create(
    <>
      <FloorElevationSystem />
      <RobotRenderer node={robot} />
    </>,
  )
  const root = () => sceneRegistry.nodes.get(robot.id) as Object3D
  const frames = () => act(async () => renderer.advanceFrames(3, 1 / 60))
  return { renderer, root, frames }
}

const dirty = (robot: RobotNode) => useScene.getState().dirtyNodes.has(robot.id as AnyNodeId)

/**
 * Settles when the robot next publishes that it has settled: its renderer marks it dirty as it
 * does, which is watched here (and passed through).
 */
function settled(robot: RobotNode) {
  const done = () => sceneRegistry.nodes.get(robot.id)?.userData.robotSettled === true
  return act(
    () =>
      new Promise<void>((resolve) => {
        if (done()) return resolve()
        const state = useScene.getState()
        const markDirty = state.markDirty
        const watch = spyOn(state, 'markDirty').mockImplementation((id) => {
          markDirty(id)
          if (id !== robot.id || !done()) return
          watch.mockRestore()
          resolve()
        })
      }),
  )
}

/** A stand-in network that answers each URL with `answer`, recording what it is asked. */
function network(answer: (url: string, init?: RequestInit) => Promise<Response>) {
  const requests: string[] = []
  const spy = spyOn(globalThis, 'fetch').mockImplementation(((
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input)
    requests.push(url)
    return answer(url, init)
  }) as typeof fetch)
  return { requests, restore: () => spy.mockRestore() }
}

const meshesIn = (root: Object3D) => {
  const found: Mesh[] = []
  root.traverse((object) => {
    if ((object as Mesh).isMesh) found.push(object as Mesh)
  })
  return found
}

test('a loading robot holds its dirty mark until it settles, then is marked again and released', async () => {
  let answer!: (location: RobotDescriptionLocation) => void
  configureRobotDescriptions(() => new Promise((resolve) => (answer = resolve)))
  const robot = sceneWith({ source: 'acme', id: 'arm' })
  const { renderer, root, frames } = await mount(robot)
  try {
    await frames()
    expect(root().userData.robotSettled).toBe(false)
    expect(dirty(robot)).toBe(true)
    answer({ format: 'urdf', text: ARM() })
    await settled(robot)
    expect(dirty(robot)).toBe(true)
    await frames()
    expect(dirty(robot)).toBe(false)
  } finally {
    await renderer.unmount()
  }
})

/**
 * What the robot publishes, in order: its `robotSettled` each time its renderer marks it dirty
 * (each publish comes with a mark).
 */
function publishes(robot: RobotNode) {
  const seen: boolean[] = []
  const state = useScene.getState()
  const markDirty = state.markDirty
  const watch = spyOn(state, 'markDirty').mockImplementation((id) => {
    if (id === robot.id)
      seen.push(sceneRegistry.nodes.get(robot.id)?.userData.robotSettled === true)
    markDirty(id)
  })
  return { seen, stop: () => watch.mockRestore() }
}

test('a clean remount and a new description each publish unsettled, with a dirty mark, then settle', async () => {
  const robot = sceneWith({ source: 'pascal', id: 'sample-arm' })
  const first = await mount(robot)
  await settled(robot)
  await first.frames()
  expect(dirty(robot)).toBe(false)
  await first.renderer.unmount()

  const remount = publishes(robot)
  const second = await mount(robot)
  try {
    await settled(robot)
    remount.stop()
    expect(remount.seen).toEqual([false, true])

    await act(async () =>
      configureRobotDescriptions(() => ({ format: 'urdf', text: ARM('replaced') })),
    )
    await settled(robot)
    const replaced = { ...robot, description: { source: 'acme', id: 'arm', format: 'urdf' } }
    const replacing = publishes(robot)
    await act(async () =>
      second.renderer.update(
        <>
          <FloorElevationSystem />
          <RobotRenderer node={replaced as RobotNode} />
        </>,
      ),
    )
    await settled(robot)
    replacing.stop()
    expect(replacing.seen).toEqual([false, true])
    expect(second.root().getObjectByName('replaced')).toBeDefined()
  } finally {
    await second.renderer.unmount()
  }
})

test('a new host resolver makes a mounted robot resolve and settle again', async () => {
  configureRobotDescriptions(() => ({ format: 'urdf', text: ARM('first') }))
  const robot = sceneWith({ source: 'acme', id: 'arm' })
  const { renderer, root } = await mount(robot)
  try {
    await settled(robot)
    expect(root().getObjectByName('first')).toBeDefined()
    const again = publishes(robot)
    await act(async () =>
      configureRobotDescriptions(() => ({ format: 'urdf', text: ARM('second') })),
    )
    await settled(robot)
    again.stop()
    expect(again.seen).toEqual([false, true])
    expect(root().getObjectByName('second')).toBeDefined()
    expect(root().getObjectByName('first')).toBeUndefined()
  } finally {
    await renderer.unmount()
  }
})

test('a robot whose only mesh loads empty settles as loaded and keeps its stand-in box', async () => {
  const net = network(async () => new Response('# no faces\n'))
  const warnings = spyOn(console, 'warn').mockImplementation(() => {})
  configureRobotDescriptions(() => ({
    format: 'urdf',
    text: oneMesh(),
    packages: { p: 'https://cdn.example.com/p' },
  }))
  const robot = sceneWith({ source: 'acme', id: 'empty' })
  const { renderer, root } = await mount(robot)
  try {
    await settled(robot)
    expect(net.requests).toEqual([PART])
    const said = warnings.mock.calls.map(([message]) => String(message))
    expect(said.some((message) => message.includes('has nothing to draw'))).toBe(true)
    expect(said.some((message) => message.includes('missing meshes'))).toBe(false)
    expect(meshesIn(root()).map((mesh) => mesh.geometry.type)).toEqual(['BoxGeometry'])
  } finally {
    await renderer.unmount()
    net.restore()
    warnings.mockRestore()
  }
})

test('a mesh read that fails settles the robot, and says why without its query string', async () => {
  const net = network(async () => new Response('', { status: 404 }))
  const warnings = spyOn(console, 'warn').mockImplementation(() => {})
  configureRobotDescriptions(() => ({
    format: 'urdf',
    text: oneMesh('package://p/part.obj?token=secret'),
    packages: { p: 'https://cdn.example.com/p' },
  }))
  const robot = sceneWith({ source: 'acme', id: 'missing' })
  const { renderer } = await mount(robot)
  try {
    await settled(robot)
    const said = warnings.mock.calls.map(([message]) => String(message)).join('\n')
    expect(said).toContain('missing meshes')
    expect(said).toContain('answered 404')
    expect(said).not.toContain('secret')
  } finally {
    await renderer.unmount()
    net.restore()
    warnings.mockRestore()
  }
})

test('taking a robot down aborts the mesh read under way', async () => {
  let asked!: () => void
  const requested = new Promise<void>((resolve) => (asked = resolve))
  let stop!: () => void
  const stopped = new Promise<void>((resolve) => (stop = resolve))
  const net = network(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          stop()
          reject(init.signal?.reason)
        })
        asked()
      }),
  )
  configureRobotDescriptions(() => ({
    format: 'urdf',
    text: oneMesh(),
    packages: { p: 'https://cdn.example.com/p' },
  }))
  const robot = sceneWith({ source: 'acme', id: 'slow' })
  const { renderer } = await mount(robot)
  try {
    await act(() => requested)
    await renderer.unmount()
    await stopped
    expect(net.requests).toEqual([PART])
  } finally {
    net.restore()
  }
})

test('a stored placement that is not numbers draws the robot at the origin instead of failing', async () => {
  const robot = {
    ...sceneWith({ source: 'pascal', id: 'sample-arm' }),
    position: null,
    rotation: 'north',
  } as unknown as RobotNode
  const { renderer, root } = await mount(robot)
  try {
    await settled(robot)
    expect(root().position.toArray()).toEqual([0, 0, 0])
    expect(root().rotation.y).toBe(0)
  } finally {
    await renderer.unmount()
  }
})

/** Reads the robot's published state in each commit, after its renderer's own commit work. */
function CommitProbe({ robot, seen }: { robot: RobotNode; seen: unknown[] }) {
  useLayoutEffect(() => {
    seen.push(sceneRegistry.nodes.get(robot.id)?.userData.robotSettled)
  })
  return null
}

test('a new description reads as pending from its commit, before its load starts', async () => {
  configureRobotDescriptions(() => ({ format: 'urdf', text: ARM('first') }))
  const robot = sceneWith({ source: 'acme', id: 'arm' })
  const seen: unknown[] = []
  const tree = (node: RobotNode) => (
    <>
      <FloorElevationSystem />
      <RobotRenderer node={node} />
      <CommitProbe robot={robot} seen={seen} />
    </>
  )
  const renderer = await create(tree(robot))
  try {
    await settled(robot)
    await act(async () =>
      configureRobotDescriptions((ref) =>
        ref.id === 'arm' ? { format: 'urdf', text: ARM('first') } : new Promise(() => {}),
      ),
    )
    await settled(robot)
    seen.length = 0
    await act(async () =>
      renderer.update(
        tree({
          ...robot,
          description: { source: 'acme', id: 'other', format: 'urdf' },
        } as RobotNode),
      ),
    )
    expect(seen[0]).toBe(false)
  } finally {
    await renderer.unmount()
  }
})

test('a load that ends after its robot moved on publishes nothing', async () => {
  let answerOld!: (location: RobotDescriptionLocation) => void
  configureRobotDescriptions((ref) =>
    ref.id === 'old'
      ? new Promise((resolve) => (answerOld = resolve))
      : new Promise<RobotDescriptionLocation>(() => {}),
  )
  const robot = sceneWith({ source: 'acme', id: 'old' })
  const { renderer, root } = await mount(robot)
  try {
    const replaced = { ...robot, description: { source: 'acme', id: 'new', format: 'urdf' } }
    await act(async () =>
      renderer.update(
        <>
          <FloorElevationSystem />
          <RobotRenderer node={replaced as RobotNode} />
        </>,
      ),
    )
    const later = publishes(robot)
    await act(async () => answerOld({ format: 'urdf', text: ARM('old') }))
    later.stop()
    expect(later.seen).toEqual([])
    expect(root().userData.robotSettled).toBe(false)
  } finally {
    await renderer.unmount()
  }
})

test('one deadline bounds the whole load: a host that never answers settles the robot as failed', async () => {
  const warnings = spyOn(console, 'warn').mockImplementation(() => {})
  configureRobotDescriptions(() => new Promise<RobotDescriptionLocation>(() => {}))
  jest.useFakeTimers()
  try {
    const robot = sceneWith({ source: 'acme', id: 'silent' })
    const { renderer, root } = await mount(robot)
    try {
      expect(root().userData.robotSettled).toBe(false)
      const ended = settled(robot)
      jest.advanceTimersByTime(ROBOT_LOAD_DEADLINE_MS)
      await ended
      const said = warnings.mock.calls.map(([message]) => String(message)).join('\n')
      expect(said).toContain('acme:silent is drawn as a box: its load did not end within 120 s')
    } finally {
      await renderer.unmount()
    }
  } finally {
    jest.useRealTimers()
    warnings.mockRestore()
  }
})

test('one deadline bounds the whole mesh queue: what is pending is aborted, the rest never asked', async () => {
  const warnings = spyOn(console, 'warn').mockImplementation(() => {})
  const signals: AbortSignal[] = []
  const net = network(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        signals.push(init!.signal!)
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      }),
  )
  const parts = Array.from(
    { length: 8 },
    (_, index) =>
      `<visual><geometry><mesh filename="package://p/part-${index}.stl"/></geometry></visual>`,
  ).join('')
  configureRobotDescriptions(() => ({
    format: 'urdf',
    text: `<robot name="eight"><link name="base">${parts}</link></robot>`,
    packages: { p: 'https://cdn.example.com/p' },
  }))
  jest.useFakeTimers()
  try {
    const robot = sceneWith({ source: 'acme', id: 'eight' })
    const { renderer } = await mount(robot)
    try {
      const ended = settled(robot)
      jest.advanceTimersByTime(ROBOT_LOAD_DEADLINE_MS)
      await ended
      expect(net.requests).toHaveLength(6)
      expect(signals.every((signal) => signal.aborted)).toBe(true)
      const said = warnings.mock.calls.map(([message]) => String(message)).join('\n')
      expect(said).toContain('its load did not end within 120 s')
    } finally {
      await renderer.unmount()
    }
  } finally {
    jest.useRealTimers()
    net.restore()
    warnings.mockRestore()
  }
})
