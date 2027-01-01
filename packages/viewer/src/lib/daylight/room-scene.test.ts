import { expect, test } from 'bun:test'
import {
  type AnyNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import {
  BoxGeometry,
  Group,
  InstancedBufferAttribute,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PointLight,
  Vector4,
} from 'three'
import type { MeshStandardNodeMaterial, UniformNode } from 'three/webgpu'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { useItemLightPool } from '../../store/use-item-light-pool'
import { attachSceneLightHarvester } from '../../systems/item-light/scene-light-harvester'
import { bakedLevelBaseY } from '../../systems/level/level-utils'
import { cloneWithProceduralEmission, setProceduralEmission } from '../procedural-emission'
import { hideFromScene } from '../scene-visibility'
import { managedEmitter, manageEmitter, releaseEmitter, updateEmitter } from './emitter-table'
import { restoreLampEmitters, syncLampEmitters, updateManagedSwitches } from './lamp-emitters'
import { restoreOpeningGlassMaterials, syncOpeningGlassMaterials } from './opening-glass'
import { bakedLevelObjects, lampFeeds, restRoomLevels } from './room-scene'
import { daylightUniforms } from './runtime'

test('room slices reuse the level lookup and restore a lifted floor and its children', () => {
  const root = new Group()
  const level = new Group()
  level.userData.kind = 'level'
  level.position.y = 3
  const child = new Group()
  child.position.y = 2
  root.add(level)
  level.add(child)
  const levels = bakedLevelObjects(root)
  expect(bakedLevelBaseY(level)).toBe(3)
  root.traverse = () => {
    throw new Error('unexpected second traversal')
  }
  const noop = restRoomLevels(false, root, levels)
  noop()
  level.position.y = 11
  level.updateWorldMatrix(true, true)
  const reset = restRoomLevels(false, root, levels)
  expect(child.matrixWorld.elements[13]).toBe(5)
  reset()
  expect(child.matrixWorld.elements[13]).toBe(13)
})

test('a lamp with nothing that glows leaves the glow of the other lamps on its storey alone', () => {
  const lamp = (id: string, glows: boolean) => {
    const group = new Group()
    const shade = new Mesh(
      new BoxGeometry(),
      new MeshStandardMaterial({ emissive: glows ? 0xffffff : 0 }),
    )
    group.add(shade)
    return { id, group, shade }
  }
  const [plain, first, second] = [lamp('a', false), lamp('b', true), lamp('c', true)]
  const storey = new Group()
  const lit = new Set(['b'])
  const feed = {
    lights: () =>
      [first, second, plain].map(({ id }) => ({
        key: id,
        nodeId: `item_${id}`,
        color: '#fff',
        distance: 5,
        getWorldPosition: () => true,
      })),
    intensity: ({ key }: { key: string }) => (lit.has(key) ? 1 : 0),
  }
  const level = LevelNode.parse({ id: 'level_a', children: ['item_a', 'item_b', 'item_c'] })
  const nodes: Record<string, AnyNode> = { [level.id]: level }
  for (const { id } of [plain, first, second])
    nodes[`item_${id}`] = ItemNode.parse({
      id: `item_${id}`,
      parentId: level.id,
      asset: {
        id,
        category: 'lighting',
        name: id,
        thumbnail: '/lamp.webp',
        src: '/lamp.glb',
        dimensions: [1, 1, 1],
      },
    })
  useScene.getState().setScene(nodes as never, [level.id])
  sceneRegistry.nodes.set('level_a', storey)
  for (const { id, group } of [plain, first, second]) {
    storey.add(group)
    sceneRegistry.nodes.set(`item_${id}`, group)
  }
  lampFeeds.add(feed)
  const shared = new Set<unknown>(Object.values(daylightUniforms))
  /** How bright each shade is told to be; nothing for one no lamp drives. */
  const lights = () => {
    syncLampEmitters()
    return [plain, first, second].map(({ shade }) => {
      let on: unknown
      ;(shade.material as MeshStandardNodeMaterial).emissiveNode?.traverse((part) => {
        if ((part as UniformNode<'float', number>).isUniformNode && !shared.has(part))
          on = (part as UniformNode<'float', number>).value
      })
      return on
    })
  }
  try {
    expect(lights()).toEqual([undefined, 1, 0])
    lit.delete('b')
    lit.add('a')
    expect(lights()).toEqual([undefined, 0, 0])
  } finally {
    restoreLampEmitters()
    lampFeeds.delete(feed)
    sceneRegistry.nodes.clear()
    useScene.getState().unloadScene()
  }
})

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

test('managed sources keep their shared material while switches and slot generations stay independent', () => {
  const material = new MeshStandardMaterial({ emissive: 0xffddaa })
  const a = new Mesh(undefined, material)
  const b = new Mesh(undefined, material)
  const page = new InstancedBufferAttribute(new Float32Array(8), 4)
  const first = manageEmitter(a, 1, { attribute: page, slot: 0 })
  const second = manageEmitter(b, 1, { attribute: page, slot: 1 })
  const feed = {
    lights: () =>
      [a, b, b].map((object, key) => ({
        object,
        key: String(key),
        color: '#ffffff',
        distance: 5,
        getWorldPosition: () => true,
      })),
    intensity: ({ key }: { key: string }) => (key === '0' ? 1 : 0),
  }
  lampFeeds.add(feed)
  try {
    updateEmitter(second, new Vector4(2, 3, 4, 0), 1)
    syncLampEmitters()
    expect(a.material).toBe(material)
    expect(b.material).toBe(material)
    expect(Array.from(page.array)).toEqual([1, 1, 1, 1, 2, 3, 4, 0])
    updateManagedSwitches(new Set(['2']))
    expect(Array.from(page.array)).toEqual([1, 1, 1, 0, 2, 3, 4, 1])
    const version = page.version
    updateManagedSwitches(new Set(['1']))
    expect(page.version).toBe(version)
    expect(updateEmitter(first, true, 2)).toBe(false)
    const replacement = manageEmitter(b, 2, { attribute: page, slot: 0 })
    expect(managedEmitter(a)).toBeUndefined()
    expect(updateEmitter(first, true, 1)).toBe(false)
    expect(updateEmitter(second, false, 1)).toBe(false)
    expect(Array.from(page.array)).toEqual([2, 3, 4, 1, 2, 3, 4, 0])
    releaseEmitter(replacement)
    expect(page.getW(0)).toBe(0)
  } finally {
    lampFeeds.delete(feed)
    restoreLampEmitters()
    releaseEmitter(first)
    releaseEmitter(second)
    material.dispose()
  }
})

test('admission restores the authored source of an already switched lamp', () => {
  const material = new MeshStandardMaterial({ emissive: 0xffffff })
  const mesh = new Mesh(undefined, material)
  const feed = {
    lights: () => [
      { object: mesh, key: 'a', color: '#ffffff', distance: 1, getWorldPosition: () => true },
    ],
    intensity: () => 1,
  }
  lampFeeds.add(feed)
  try {
    syncLampEmitters()
    expect(mesh.material).not.toBe(material)
    const handle = manageEmitter(mesh, 1)
    syncLampEmitters()
    expect(mesh.material).toBe(material)
    expect(handle.radiance.w).toBe(1)
    restoreLampEmitters()
    expect(handle.radiance.w).toBe(0)
    releaseEmitter(handle)
  } finally {
    lampFeeds.delete(feed)
    restoreLampEmitters()
    material.dispose()
  }
})

test('the live light harvester admits a registered direct bulb and releases it on removal', async () => {
  const root = new Group()
  const owner = new Group()
  const source = new MeshStandardMaterial({ emissive: 0xffddaa })
  const bulb = new Mesh(undefined, source)
  const light = new PointLight()
  owner.add(bulb, light)
  root.add(owner)
  const id = 'item_harvestedlamp'
  sceneRegistry.nodes.set(id, owner)
  const detach = attachSceneLightHarvester(root)
  const feed = {
    lights: () => useItemLightPool.getState().registrations.values(),
    intensity: () => 1,
  }
  lampFeeds.add(feed)
  try {
    await Promise.resolve()
    syncLampEmitters()
    expect(managedEmitter(bulb)?.radiance.w).toBe(1)
    expect(bulb.material).toBe(source)
    owner.remove(light)
    await Promise.resolve()
    syncLampEmitters()
    expect(managedEmitter(bulb)).toBeUndefined()
    expect(bulb.material).toBe(source)
  } finally {
    lampFeeds.delete(feed)
    detach()
    sceneRegistry.nodes.delete(id)
    restoreLampEmitters()
    source.dispose()
  }
})

test('opening material sync never instantiates document-only geometry', () => {
  let reads = 0
  syncOpeningGlassMaterials([
    {
      kind: 'window',
      id: 'synthetic',
      get object() {
        reads++
        return new Group()
      },
    },
  ])
  expect(reads).toBe(0)
})

test('envelope panes share a reversible clone, excluding mixed trim, lift tubes and vitrines', () => {
  const previous = useScene.getState()
  const blue = new MeshStandardMaterial({
    color: '#2b5d7a',
    transparent: true,
    opacity: 0.28,
    roughness: 0.06,
    metalness: 0.18,
  })
  const trim = new MeshStandardMaterial({ transparent: true, opacity: 0.7, roughness: 0.6 })
  const frame = new MeshStandardMaterial()
  const materials = [blue, trim, frame]
  const wing = new Mesh(undefined, materials)
  wing.userData.slotId = ['blue_side_wings', 'trim', 'frame']
  const ribbon = new Mesh(undefined, blue)
  ribbon.userData.slotId = 'ribbon_glazing'
  const authored = blue.clone()
  authored.userData.isOpeningGlass = true
  const tagged = new Mesh(undefined, authored)
  const lift = new Mesh(undefined, blue)
  const casePane = new Mesh(undefined, blue)
  const root = new Group().add(wing, new Group().add(ribbon), tagged, casePane)
  const entries = [
    ['item_envelope', root, 'envelope'],
    ['item_lift', lift, 'structure'],
    ['item_case', casePane, undefined],
  ] as const
  const nodes = Object.fromEntries(
    entries.map(([id, object, transversal]) => {
      object.userData.nodeId = id
      sceneRegistry.nodes.set(id, object)
      return [id, { id, type: 'item', transversal }]
    }),
  )
  useScene.setState({ nodes } as never)
  try {
    syncOpeningGlassMaterials([])
    const pane = wing.material[0]!
    expect(pane).not.toBe(blue)
    expect(pane.userData.isOpeningGlass).toBe(true)
    expect(pane.color.getHexString()).toBe('2b5d7a')
    expect(pane.opacity).toBe(0.28)
    expect(ribbon.material).toBe(pane)
    expect(tagged.material).toBe(authored)
    expect(wing.material[1]).toBe(trim)
    expect(wing.material[2]).toBe(frame)
    expect(lift.material).toBe(blue)
    expect(casePane.material).toBe(blue)
    expect(blue.userData.isOpeningGlass).toBeUndefined()
    let disposed = 0
    pane.addEventListener('dispose', () => disposed++)
    syncOpeningGlassMaterials([])
    expect(wing.material[0]).toBe(pane)
    restoreOpeningGlassMaterials()
    expect(wing.material).toBe(materials)
    expect(ribbon.material).toBe(blue)
    expect(disposed).toBe(1)
  } finally {
    restoreOpeningGlassMaterials()
    for (const [id] of entries) sceneRegistry.nodes.delete(id)
    useScene.setState(previous, true)
  }
})

test('plugin envelopes and glazed facades participate in opening-glass treatment via registry', () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const previous = useScene.getState()
  const tint = new MeshStandardMaterial({
    name: 'curtain_tint',
    color: 0x2b5d7a,
    transparent: true,
    opacity: 0.28,
    roughness: 0.08,
  })
  const facadeGlass = new MeshStandardMaterial({
    name: 'facade_glass',
    transparent: true,
    opacity: 0.3,
    roughness: 0.1,
  })
  const pluginEnvelopeMesh = new Mesh(new BoxGeometry(), tint)
  const transversalEnvelopeMesh = new Mesh(new BoxGeometry(), tint)
  const pluginFacadeMesh = new Mesh(new BoxGeometry(), facadeGlass)
  const entries = [
    ['plugin_env_1', 'custom:curtain-envelope', pluginEnvelopeMesh],
    ['plugin_trans_env_1', 'custom:transversal-envelope', transversalEnvelopeMesh],
    ['plugin_facade_1', 'custom:glazed-facade', pluginFacadeMesh],
  ] as const

  try {
    nodeRegistry._register({
      kind: 'custom:curtain-envelope',
      schemaVersion: 1,
      capabilities: { exteriorGlazing: 'envelope' },
    } as never)
    nodeRegistry._register({
      kind: 'custom:transversal-envelope',
      schemaVersion: 1,
      capabilities: {
        transversal: () => ({
          bottomY: 0,
          topY: 12,
          exploded: 'hidden',
          sliceable: true,
          unclippedRole: 'envelope',
        }),
      },
    } as never)
    nodeRegistry._register({
      kind: 'custom:glazed-facade',
      schemaVersion: 1,
      capabilities: { exteriorGlazing: 'facade' },
    } as never)

    const nodes = Object.fromEntries(
      entries.map(([id, type, object]) => {
        object.userData.nodeId = id
        sceneRegistry.nodes.set(id, object)
        return [id, { id, type, visible: true }]
      }),
    )
    useScene.setState({ nodes } as never)

    syncOpeningGlassMaterials([])
    expect(pluginEnvelopeMesh.material).not.toBe(tint)
    expect((pluginEnvelopeMesh.material as MeshStandardMaterial).userData.isOpeningGlass).toBe(true)
    expect(transversalEnvelopeMesh.material).toBe(pluginEnvelopeMesh.material)
    expect(pluginFacadeMesh.material).not.toBe(facadeGlass)
    expect((pluginFacadeMesh.material as MeshStandardMaterial).userData.isOpeningGlass).toBe(true)

    // Removing the capability restores the original material on the next sync.
    nodeRegistry._register({
      kind: 'custom:curtain-envelope',
      schemaVersion: 1,
      capabilities: {},
    } as never)
    syncOpeningGlassMaterials([])
    expect(pluginEnvelopeMesh.material).toBe(tint)
    expect((transversalEnvelopeMesh.material as MeshStandardMaterial).userData.isOpeningGlass).toBe(
      true,
    )

    // Explicit metadata.exteriorGlazing: false opts an envelope item out of opening glass.
    const optedOutMesh = new Mesh(new BoxGeometry(), tint)
    optedOutMesh.userData.nodeId = 'item_env_optout'
    sceneRegistry.nodes.set('item_env_optout', optedOutMesh)
    try {
      useScene.setState({
        nodes: {
          ...useScene.getState().nodes,
          item_env_optout: {
            id: 'item_env_optout',
            type: 'item',
            transversal: 'envelope',
            metadata: { exteriorGlazing: false },
          },
        },
      } as never)
      syncOpeningGlassMaterials([])
      expect(optedOutMesh.material).toBe(tint)
    } finally {
      sceneRegistry.nodes.delete('item_env_optout')
      optedOutMesh.geometry.dispose()
    }

    // Switching a plugin's declared glazing role (facade <-> envelope) re-evaluates all slots
    // against the original materials without retaining stale overrides.
    const multiMaterials = [facadeGlass, tint]
    const roleMesh = new Mesh(new BoxGeometry(), multiMaterials)
    roleMesh.userData.nodeId = 'plugin_role_switch'
    const tintOnlyMesh = new Mesh(new BoxGeometry(), tint)
    tintOnlyMesh.userData.nodeId = 'plugin_role_tint_only'
    sceneRegistry.nodes.set('plugin_role_switch', roleMesh)
    sceneRegistry.nodes.set('plugin_role_tint_only', tintOnlyMesh)
    try {
      nodeRegistry._register({
        kind: 'custom:role-switch',
        schemaVersion: 1,
        capabilities: { exteriorGlazing: 'facade' },
      } as never)
      useScene.setState({
        nodes: {
          ...useScene.getState().nodes,
          plugin_role_switch: {
            id: 'plugin_role_switch',
            type: 'custom:role-switch',
            visible: true,
          },
          plugin_role_tint_only: {
            id: 'plugin_role_tint_only',
            type: 'custom:role-switch',
            visible: true,
          },
        },
      } as never)

      const flags = () =>
        (roleMesh.material as MeshStandardMaterial[]).map((m) => m.userData.isOpeningGlass === true)

      syncOpeningGlassMaterials([])
      expect(flags()).toEqual([true, false])
      expect(tintOnlyMesh.material).toBe(tint)

      // facade -> envelope
      nodeRegistry._register({
        kind: 'custom:role-switch',
        schemaVersion: 1,
        capabilities: { exteriorGlazing: 'envelope' },
      } as never)
      syncOpeningGlassMaterials([])
      expect(flags()).toEqual([true, true])
      expect((tintOnlyMesh.material as MeshStandardMaterial).userData.isOpeningGlass).toBe(true)

      // envelope -> facade
      nodeRegistry._register({
        kind: 'custom:role-switch',
        schemaVersion: 1,
        capabilities: { exteriorGlazing: 'facade' },
      } as never)
      syncOpeningGlassMaterials([])
      expect(flags()).toEqual([true, false])
      expect((roleMesh.material as MeshStandardMaterial[])[1]).toBe(tint)
      expect(tintOnlyMesh.material).toBe(tint)
    } finally {
      sceneRegistry.nodes.delete('plugin_role_switch')
      sceneRegistry.nodes.delete('plugin_role_tint_only')
      roleMesh.geometry.dispose()
      tintOnlyMesh.geometry.dispose()
    }
  } finally {
    restoreOpeningGlassMaterials()
    restoreRegistry()
    for (const [id] of entries) sceneRegistry.nodes.delete(id)
    useScene.setState(previous, true)
    tint.dispose()
    facadeGlass.dispose()
    pluginEnvelopeMesh.geometry.dispose()
    transversalEnvelopeMesh.geometry.dispose()
    pluginFacadeMesh.geometry.dispose()
  }
})

test('lazy document windows tune the rendered compiler page without creating pick proxies', () => {
  const compiler = new RenderCompiler(new Group())
  const disconnect = compiler.connectRegistry(sceneRegistry)
  const revision = { epoch: 'glass', sequence: 1 }
  const id = 'window_compiled'
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial({ transparent: true, opacity: 0.28 })
  try {
    compiler.expectRevision(revision)
    compiler.apply({
      revision,
      upsert: [
        {
          key: id,
          address: id,
          nodeId: id,
          storeyId: 'level_suite',
          geometryHash: 'glass',
          material,
          matrix: new Matrix4(),
          part: {
            partId: 'panel',
            materialSlot: 'glass',
            positions: geometry.attributes.position!.array as Float32Array,
            normals: geometry.attributes.normal!.array as Float32Array,
            indices: geometry.index!.array as Uint16Array,
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
          },
        },
      ],
    })
    const page = [...compiler.pages.values()][0]!.mesh
    const standIn = sceneRegistry.nodes.get(id)!
    syncOpeningGlassMaterials([
      {
        id,
        kind: 'window',
        get object(): Group {
          throw new Error('forced CPU bounds')
        },
      },
    ])
    expect(page.visible).toBe(true)
    expect(page.material).not.toBe(material)
    expect((page.material as MeshStandardMaterial).userData.isOpeningGlass).toBe(true)
    expect(standIn.children).toHaveLength(0)
    expect(page.parent!.children).toHaveLength(1)
    restoreOpeningGlassMaterials()
    expect(page.material).toBe(material)
  } finally {
    restoreOpeningGlassMaterials()
    compiler.clear()
    disconnect()
    geometry.dispose()
    material.dispose()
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
