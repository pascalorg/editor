import { expect, test } from 'bun:test'
import { sceneRegistry, useScene } from '@pascal-app/core'
import { Group, Mesh, MeshStandardMaterial } from 'three'
import { cloneWithProceduralEmission, setProceduralEmission } from '../procedural-emission'
import { hideFromScene } from '../scene-visibility'
import {
  lampFeeds,
  restoreLampEmitters,
  restoreOpeningGlassMaterials,
  syncLampEmitters,
  syncOpeningGlassMaterials,
} from './room-scene'

test('independent lamp controls preserve their own materials and source disposal listeners', () => {
  const original = new MeshStandardMaterial({ emissive: 0xffffff })
  let disposed = 0
  original.addEventListener('dispose', () => disposed++)
  const group = new Group()
  const a = new Mesh(undefined, original)
  const b = new Mesh(undefined, original)
  group.add(a, b)
  let secondary = 0
  const feed = {
    lights: () =>
      [group, b].map((object, i) => ({
        object,
        key: String(i),
        distance: 5,
        color: '#ffffff',
        getWorldPosition: () => true,
      })),
    intensity: ({ key }: { key: string }) => (key === '1' ? secondary : 0),
  }
  lampFeeds.add(feed)
  try {
    syncLampEmitters()
    const first = a.material
    const second = b.material
    expect(first).not.toBe(second)
    secondary = 1
    syncLampEmitters()
    expect(a.material).toBe(first)
    expect(b.material).toBe(second)
  } finally {
    lampFeeds.delete(feed)
    restoreLampEmitters()
  }
  expect(disposed).toBe(0)
  expect(a.material).toBe(original)
  expect(b.material).toBe(original)
  original.dispose()
  expect(disposed).toBe(1)
})

test('swapping or restoring a batched emitter marks its registered host for recollection', () => {
  const original = new MeshStandardMaterial({ emissive: 0xffffff })
  const host = new Group()
  const bulb = new Mesh(undefined, original)
  host.add(bulb)
  hideFromScene(bulb, 'batched')
  const id = 'item_emitterbatch'
  const previous = useScene.getState()
  useScene.setState({ nodes: { [id]: { id, type: 'item' } }, dirtyNodes: new Set() } as never)
  sceneRegistry.nodes.set(id, host)
  const feed = {
    lights: () => [
      { object: host, key: id, color: '#fff', distance: 2, getWorldPosition: () => true },
    ],
    intensity: () => 1,
  }
  lampFeeds.add(feed)
  try {
    syncLampEmitters()
    expect(useScene.getState().dirtyNodes.has(id)).toBe(true)
    useScene.getState().dirtyNodes.clear()
    syncLampEmitters()
    expect(useScene.getState().dirtyNodes.size).toBe(0)
    restoreLampEmitters()
    expect(useScene.getState().dirtyNodes.has(id)).toBe(true)
  } finally {
    lampFeeds.delete(feed)
    restoreLampEmitters()
    sceneRegistry.nodes.delete(id)
    useScene.setState(previous, true)
  }
})

test('opening glass restores the authored array after a host copies the installed slots', () => {
  const original = [new MeshStandardMaterial({ name: 'glass', transparent: true })]
  const pane = new Mesh(undefined, original)
  for (const restore of [() => syncOpeningGlassMaterials([]), restoreOpeningGlassMaterials]) {
    syncOpeningGlassMaterials([{ kind: 'window', id: 'test-window', object: pane }])
    expect(pane.material[0]).not.toBe(original[0])
    pane.material = [...pane.material]
    restore()
    expect(pane.material).toBe(original)
  }
})

test('syncLampEmitters binds and updates an item-merged emitter independently per item node', () => {
  const matA = new MeshStandardMaterial({ emissive: 0xffaa44 })
  const matB = new MeshStandardMaterial({ emissive: 0xffaa44 })
  const mergedA = new Mesh(undefined, matA)
  const mergedB = new Mesh(undefined, matB)
  const itemA = new Group().add(mergedA)
  const itemB = new Group().add(mergedB)
  const prevScene = useScene.getState()
  useScene.setState({
    nodes: {
      item_a: { id: 'item_a', type: 'item' },
      item_b: { id: 'item_b', type: 'item' },
    },
    dirtyNodes: new Set(),
  } as never)
  sceneRegistry.nodes.set('item_a', itemA)
  sceneRegistry.nodes.set('item_b', itemB)
  let onA = 1
  let onB = 0
  const feed = {
    lights: () => [
      {
        key: 'item_a:0',
        nodeId: 'item_a',
        color: '#fff',
        distance: 4,
        getWorldPosition: () => true,
      },
      {
        key: 'item_b:0',
        nodeId: 'item_b',
        color: '#fff',
        distance: 4,
        getWorldPosition: () => true,
      },
    ],
    intensity: ({ key }: { key: string }) => (key === 'item_a:0' ? onA : onB),
  }
  lampFeeds.add(feed)
  try {
    syncLampEmitters()
    const installedA = mergedA.material as MeshStandardMaterial & { emissiveNode?: unknown }
    const installedB = mergedB.material as MeshStandardMaterial & { emissiveNode?: unknown }
    expect(installedA).not.toBe(matA)
    expect(installedB).not.toBe(matB)
    expect(installedA).not.toBe(installedB)
    onA = 0
    onB = 1
    syncLampEmitters()
    expect(mergedA.material).toBe(installedA)
    expect(mergedB.material).toBe(installedB)
  } finally {
    lampFeeds.delete(feed)
    restoreLampEmitters()
    sceneRegistry.nodes.delete('item_a')
    sceneRegistry.nodes.delete('item_b')
    useScene.setState(prevScene, true)
    matA.dispose()
    matB.dispose()
  }
})

test('syncLampEmitters preserves the installed material across ON -> OFF -> ON -> OFF on procedural emissive slots', () => {
  const source = new MeshStandardMaterial({ emissive: 0x000000 })
  const glow = cloneWithProceduralEmission(source, '#ffd9a0', true)
  const unlitNonProcedural = new MeshStandardMaterial({ emissive: 0xffffff, emissiveIntensity: 0 })
  const root = new Group()
  const glowMesh = new Mesh(undefined, glow)
  const idleMesh = new Mesh(undefined, unlitNonProcedural)
  root.add(glowMesh, idleMesh)

  let intensity = 1
  const feed = {
    lights: () => [
      {
        object: root,
        key: 'proc_lamp:0',
        color: '#ffd9a0',
        distance: 5,
        getWorldPosition: () => true,
      },
    ],
    intensity: () => intensity,
  }
  lampFeeds.add(feed)
  try {
    syncLampEmitters()
    const installed = glowMesh.material
    expect(installed).not.toBe(glow)
    expect(idleMesh.material).toBe(unlitNonProcedural)

    // Turn procedural slot emission off before re-syncing (intensity 0): same material ID must stay.
    intensity = 0
    setProceduralEmission(installed, false)
    syncLampEmitters()
    expect(glowMesh.material).toBe(installed)

    intensity = 1
    setProceduralEmission(installed, true)
    syncLampEmitters()
    expect(glowMesh.material).toBe(installed)

    intensity = 0
    setProceduralEmission(installed, false)
    syncLampEmitters()
    expect(glowMesh.material).toBe(installed)
  } finally {
    lampFeeds.delete(feed)
    restoreLampEmitters()
    source.dispose()
    glow.dispose()
    unlitNonProcedural.dispose()
  }
})
