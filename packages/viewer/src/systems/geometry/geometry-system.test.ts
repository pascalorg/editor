// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, spyOn, test } from 'bun:test'
import { nodeRegistry, sceneRegistry, useScene, WallNode } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { resolveMaterialRef } from '../../lib/materials'
import {
  disposeGeometryChildren,
  type GeometryBuildCacheEntry,
  GeometrySystem,
  markGeometryBuildOutput,
  shouldReuseGeometryBuild,
} from './geometry-system'

describe('markGeometryBuildOutput', () => {
  test('glass slots in a geometry build stop casting without changing receiving', () => {
    const root = new Group()
    const panel = new Mesh(
      new BoxGeometry(),
      resolveMaterialRef('library:preset-glass', undefined)!,
    )
    const opaque = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    panel.castShadow = opaque.castShadow = true
    panel.receiveShadow = true
    opaque.receiveShadow = false
    root.add(panel, opaque)
    markGeometryBuildOutput(root)
    expect(panel.castShadow).toBe(false)
    expect(panel.receiveShadow).toBe(true)
    expect(opaque.castShadow).toBe(true)
    expect(opaque.receiveShadow).toBe(false)
  })

  test('marks nested builder meshes for slot paint preview', () => {
    const root = new Group()
    const nested = new Group()
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial())
    mesh.userData.slotId = 'appliance'
    nested.add(mesh)
    root.add(nested)

    markGeometryBuildOutput(root)

    expect(root.userData.__fromGeometry).toBe(true)
    expect(nested.userData.__fromGeometry).toBe(true)
    expect(mesh.userData.__fromGeometry).toBe(true)
    expect(mesh.userData.slotId).toBe('appliance')
  })
})

describe('shouldReuseGeometryBuild', () => {
  test('rebuilds when the same node id remounts into a new group with the same key', () => {
    const cache = new Map<string, GeometryBuildCacheEntry>()
    const firstGroup = new Group()
    const remountedGroup = new Group()

    expect(shouldReuseGeometryBuild(cache, 'duct_1', firstGroup, 'same-key')).toBe(false)
    expect(shouldReuseGeometryBuild(cache, 'duct_1', firstGroup, 'same-key')).toBe(true)
    disposeGeometryChildren(firstGroup)
    expect(shouldReuseGeometryBuild(cache, 'duct_1', firstGroup, 'same-key')).toBe(false)
    expect(shouldReuseGeometryBuild(cache, 'duct_1', remountedGroup, 'same-key')).toBe(false)
  })
})

test('geometry level work starts on mount and leaves compiler backlog dirty', async () => {
  const original = useScene.getState()
  const restore = nodeRegistry._snapshot()
  let groups = 0
  nodeRegistry._register({
    kind: 'wall',
    elementBase: true,
    schemaVersion: 13,
    computeLevelData: () => groups++,
    geometry: () => new Group(),
  } as never)
  const walls = Array.from({ length: 128 }, (_, i) =>
    WallNode.parse({ id: `wall_backlog_${i}`, start: [0, i], end: [5, i] }),
  )
  const first = walls[0]!.id
  const standIn = new Group()
  standIn.userData.compilerStandIn = true
  sceneRegistry.nodes.set(first, standIn)
  useScene.setState({
    nodes: Object.fromEntries(walls.map((wall) => [wall.id, wall])),
    rootNodeIds: walls.map((wall) => wall.id),
    dirtyNodes: new Set(walls.map((wall) => wall.id)),
  })
  const cancel = globalThis.cancelAnimationFrame
  globalThis.cancelAnimationFrame ??= () => {}
  // A frame builds for a few milliseconds and leaves the rest to the next: here none pass.
  const clock = spyOn(performance, 'now').mockReturnValue(0)
  const view = await create(createElement(GeometrySystem))
  try {
    await view.advanceFrames(5, 0.016)
    expect(groups).toBe(0)
    expect(useScene.getState().dirtyNodes.has(first)).toBe(true)
    sceneRegistry.nodes.set(first, new Group())
    await view.advanceFrames(1, 0.016)
    expect(groups).toBe(1)
    expect(useScene.getState().dirtyNodes.has(first)).toBe(false)
    expect(useScene.getState().dirtyNodes.has(walls[1]!.id)).toBe(true)
  } finally {
    clock.mockRestore()
    await view.unmount()
    if (!cancel) Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
    sceneRegistry.nodes.delete(first)
    restore()
    useScene.setState(original, true)
  }
})
