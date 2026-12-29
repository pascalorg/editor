import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { BoxGeometry, BufferAttribute, Group, Mesh, MeshStandardMaterial, Object3D } from 'three'
import { FrameWorkBudget } from '../../engine/frame-work-budget'
import { readShadowCacheStats } from '../../lib/shadow-cache'
import { createLinkedLevelSyncState, syncLinkedLevels } from './linked-level-system'

function fixture(mode: string) {
  const building = BuildingNode.parse({
    id: 'building_upload',
    children: ['level_source', 'level_left', 'level_right'],
  })
  const levels = building.children.map((id, level) =>
    LevelNode.parse({
      id,
      level,
      height: 4,
      parentId: building.id,
      children: [],
      ...(level ? { instanceOf: { prototypeLevelId: 'level_source', rotationDeg: 0 } } : {}),
    }),
  )
  const oldNodes = useScene.getState().nodes
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const root = new Group()
  const material = new MeshStandardMaterial()
  const mesh = new Mesh(new BoxGeometry(), material)
  mesh.userData.nodeBatch = true
  mesh.castShadow = true
  const budget = new FrameWorkBudget(() => 0)
  const state = createLinkedLevelSyncState(true)
  const tick = () => syncLinkedLevels(state)
  const upload = () => Reflect.apply(mesh.onAfterRender, mesh, [])
  const pool = () =>
    root.children.find((obj) => obj.userData.linkedTemplate && (obj as Mesh).material === material)
  const requests = () => readShadowCacheStats().requests
  sceneRegistry.clear()
  useScene.setState({
    nodes: Object.fromEntries([building, ...levels].map((node) => [node.id, node])) as Record<
      AnyNodeId,
      AnyNode
    >,
  })
  for (const level of levels) {
    const group = new Group()
    group.position.y = level.level * 4
    if (!level.level) group.add(mesh)
    root.add(group)
    sceneRegistry.nodes.set(level.id, group)
    sceneRegistry.byType.level!.add(level.id)
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { search: `?phase5=${mode}` } },
  })
  function dispose() {
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    sceneRegistry.clear()
    tick()
    useScene.setState({ nodes: oldNodes })
    mesh.geometry.dispose()
    material.dispose()
  }
  return { budget, state, mesh, tick, upload, pool, requests, dispose }
}

test.each(['shadows', 'both'])(
  'a budgeted first upload publishes one linked caster generation (%s)',
  (mode) => {
    const { budget, mesh, tick, upload, requests, pool, state, dispose } = fixture(mode)
    try {
      budget.prepareBatchMesh(mesh)
      expect(mesh.frustumCulled).toBe(false)
      expect(tick()).toBe(true)
      const page = pool()
      expect(page).toBeDefined()
      expect(page!.castShadow).toBe(true)
      const before = [state.epoch, requests()]
      expect(mesh.frustumCulled).toBe(false)
      upload()
      expect(mesh.frustumCulled).toBe(true)
      expect(mesh.onAfterRender).toBe(Object3D.prototype.onAfterRender)
      expect(tick()).toBe(false)
      expect(pool()).toBe(page)
      expect([state.epoch, requests()]).toEqual(before)

      const old = mesh.geometry
      mesh.geometry = new BoxGeometry(2, 1, 1)
      budget.prepareBatchMesh(mesh)
      expect(tick()).toBe(true)
      expect(pool()).toBeDefined()
      expect(pool()).not.toBe(page)
      expect(requests()).toBeGreaterThan(before[1]!)
      old.dispose()
      upload()
      expect(tick()).toBe(false)
      mesh.castShadow = false
      expect(tick()).toBe(true)
      expect(pool()!.castShadow).toBe(false)
    } finally {
      dispose()
    }
  },
)

test.each(['', 'commands', 'invalid'])(
  'ordinary upload retains the two native transitions (%s)',
  (mode) => {
    const { budget, mesh, tick, upload, pool, dispose } = fixture(mode)
    try {
      budget.prepareBatchMesh(mesh)
      tick()
      expect(pool()).toBeUndefined()
      upload()
      expect(tick()).toBe(true)
      expect(pool()).toBeDefined()
    } finally {
      dispose()
    }
  },
)

test.each(['before', 'after'])('a user hook installed %s admission cannot be hidden', (when) => {
  const { budget, mesh, tick, upload, pool, dispose } = fixture('both')
  try {
    let calls = 0
    const hook = () => {
      calls++
    }
    if (when === 'before') mesh.onAfterRender = hook
    budget.prepareBatchMesh(mesh)
    if (when === 'after') mesh.onAfterRender = hook
    tick()
    expect(pool()).toBeUndefined()
    upload()
    expect(calls).toBe(1)
    expect(mesh.onAfterRender).toBe(hook)
    tick()
    expect(pool()).toBeUndefined()
  } finally {
    dispose()
  }
})

test.each(['geometry', 'nodeBatch', 'frustum'])(
  'a changed %s revokes permission to fold an upload',
  (what) => {
    const { budget, mesh, tick, upload, pool, dispose } = fixture('shadows')
    try {
      budget.prepareBatchMesh(mesh)
      tick()
      expect(pool()).toBeDefined()
      const old = mesh.geometry
      if (what === 'geometry') mesh.geometry = new BoxGeometry(2, 1, 1)
      else if (what === 'nodeBatch') mesh.userData.nodeBatch = false
      else mesh.frustumCulled = true
      expect(tick()).toBe(true)
      expect(pool()).toBeUndefined()
      upload()
      expect(mesh.onAfterRender).toBe(Object3D.prototype.onAfterRender)
      if (old !== mesh.geometry) old.dispose()
    } finally {
      dispose()
    }
  },
)

test.each(['onBeforeShadow', 'onAfterShadow', 'nodeBatch'] as const)(
  'a change to %s in the first draw remains observable after the upload callback',
  (property) => {
    const { budget, mesh, tick, upload, pool, dispose } = fixture('shadows')
    try {
      if (property === 'nodeBatch') {
        // Keep the 12 triangles but cross the admission limit for ordinary meshes.
        for (const [name, attr] of Object.entries(mesh.geometry.attributes)) {
          const values = new Float32Array(262145 * attr.itemSize)
          values.set(attr.array)
          mesh.geometry.setAttribute(name, new BufferAttribute(values, attr.itemSize))
        }
      }
      budget.prepareBatchMesh(mesh)
      tick()
      expect(pool()).toBeDefined()
      if (property === 'nodeBatch') delete mesh.userData.nodeBatch
      else mesh[property] = () => {}
      upload()
      expect(tick()).toBe(true)
      expect(pool()).toBeUndefined()
    } finally {
      dispose()
    }
  },
)

test('a budgeted mesh transferred to an off viewer does not carry its admission', () => {
  const { budget, mesh, tick, upload, pool, dispose } = fixture('shadows')
  try {
    budget.prepareBatchMesh(mesh)
    window.location.search = ''
    tick()
    expect(pool()).toBeUndefined()
    upload()
    expect(tick()).toBe(true)
    expect(pool()).toBeDefined()
  } finally {
    dispose()
  }
})
