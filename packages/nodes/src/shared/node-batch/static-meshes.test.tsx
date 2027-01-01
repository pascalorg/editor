import { expect, spyOn, test } from 'bun:test'
import {
  CabinetModuleNode,
  FenceNode,
  ItemNode,
  isItemAnimationActive,
  itemClipRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import {
  disposeObject3DResources,
  isAcceleratedRaycast,
  resolveCdnUrl,
  useViewer,
} from '@pascal-app/viewer'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import { useLoader } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import {
  AnimationClip,
  AnimationMixer,
  Box3,
  BoxGeometry,
  Float32BufferAttribute,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  NumberKeyframeTrack,
  type Object3D,
  Raycaster,
  Texture,
  Uint8BufferAttribute,
  Vector3,
} from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { float, positionLocal } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { acceleratedRaycast } from 'three-mesh-bvh'
import { installMountedScene, mount, settle } from '../../__tests__/harness'
import { bakeCabinetAnimationClip } from '../../cabinet/animation'
import { buildCabinetGeometry, buildCabinetRenderGeometry } from '../../cabinet/geometry'
import { buildFenceGeometry } from '../../fence/geometry'
import { itemDefinition } from '../../item/definition'
import { ItemGLTFLoader } from '../../item/model-loader'
import { ItemRenderer } from '../../item/renderer'
import { clipsForClone, clipTargets, mergeStaticMeshes } from './static-meshes'
import { batchDrawCounts, NodeBatchStore } from './store'

installMountedScene({ nodes: [itemDefinition] })

function meshes(root: Object3D) {
  const result: Mesh[] = []
  root.traverse((object) => {
    if (object instanceof Mesh) result.push(object)
  })
  return result
}

test('mounted rectangular ceiling light consolidates opaque GLTF parts and releases owned buffers', async () => {
  const src = '/items/rectangular-ceiling-light/model.glb'
  const asset = await new GLTFLoader().parseAsync(
    await Bun.file(
      new URL(`../../../../../apps/editor/public${src}`, import.meta.url),
    ).arrayBuffer(),
    '',
  )
  const sources = meshes(asset.scene)
  expect(sources).toHaveLength(34)
  const loader = spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) =>
    onLoad(asset),
  )
  const node = ItemNode.parse({
    asset: {
      id: 'fixture',
      name: 'Rectangular light',
      category: 'object',
      src,
      thumbnail: '',
      dimensions: [1, 1, 1],
    },
  })
  useScene.setState({ nodes: { [node.id]: node } })
  useViewer.setState({ textures: true, shading: 'rendered' })
  const url = resolveCdnUrl(src)!
  try {
    useLoader.preload(ItemGLTFLoader, url)
    await Promise.resolve()
    const renderer = await mount(<ItemRenderer node={node} />)
    const draws = meshes(renderer.scene.instance)
    expect(draws).toHaveLength(9)
    const combined = draws.find(
      (mesh) => !sources.some((source) => source.geometry === mesh.geometry),
    )!
    const dispose = spyOn(combined.geometry, 'dispose')
    await renderer.unmount()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(meshes(asset.scene)).toHaveLength(34)
  } finally {
    useLoader.clear(ItemGLTFLoader, url)
    loader.mockRestore()
    disposeObject3DResources(asset.scene)
  }
})

test.each(['open-close', 'ambient'] as const)(
  'scripted %s releases before its first tick and holds its final pose',
  async (mode) => {
    const door = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
    door.name = 'leaf'
    const scene = new Group().add(door)
    const open = new AnimationClip('open', 0.1, [
      new NumberKeyframeTrack('leaf.position[x]', [0, 0.1], [0, 1]),
    ])
    const node = ItemNode.parse({
      source: {
        kind: 'script',
        script: 'a'.repeat(64),
        artifact: 'b'.repeat(64),
        manifest: { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, triangles: 12 },
      },
      asset: {
        id: 'cabinet',
        name: 'Cabinet',
        category: 'object',
        src: '/fixture-' + mode + '.glb',
        thumbnail: '',
        dimensions: [1, 1, 1],
        interactive: {
          controls: [{ kind: 'toggle', default: false }],
          effects: [{ kind: 'animation', mode, control: 0, clips: { on: 'open' } }],
        },
      },
    })
    useScene.setState({ nodes: { [node.id]: node } })
    const url = resolveCdnUrl(node.asset.src)!
    const loader = spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) =>
      onLoad({ scene, animations: [open], userData: {} } as never),
    )
    try {
      useLoader.preload(ItemGLTFLoader, url)
      await Promise.resolve()
      const renderer = await mount(<ItemRenderer node={node} />)
      const mesh = meshes(renderer.scene.instance).find((m) => m.name === 'leaf')!
      expect(itemClipRegistry.get(node.id)?.[0]?.clip.name).toBe('open')
      expect(isItemAnimationActive(node.id)).toBe(false)
      await act(async () => {
        useInteractive.getState().setControlValue(node.id, 0, true)
      })
      expect(isItemAnimationActive(node.id)).toBe(true)
      expect(mesh.position.x).toBe(0)
      await settle(renderer, 8)
      if (mode === 'open-close') {
        expect(mesh.position.x).toBeCloseTo(1)
      } else {
        expect(isItemAnimationActive(node.id)).toBe(true)
        await act(async () => {
          useInteractive.getState().setControlValue(node.id, 0, false)
        })
        await settle(renderer, 1)
      }
      expect(isItemAnimationActive(node.id)).toBe(false)
      expect(itemClipRegistry.has(node.id)).toBe(true)
      await renderer.unmount()
    } finally {
      useLoader.clear(ItemGLTFLoader, url)
      loader.mockRestore()
      disposeObject3DResources(scene)
    }
  },
)

test.each([false, true])(
  'interactive lamp retains emitters and clip targets (animated: %s)',
  async (animated) => {
    const shape = new BoxGeometry()
    const scene = new Group()
    const body = new MeshStandardMaterial()
    body.name = 'slot_body'
    const housing = new Group()
    housing.name = 'part_housing'
    housing.userData.pascal = { part: 'housing' }
    scene.add(housing)
    const cap = body.clone()
    cap.name = 'slot_cap'
    const bulb = new MeshStandardMaterial({ emissive: 0xffaa44 })
    const accentBulb = new MeshStandardMaterial({ emissive: 0x44aaff, emissiveIntensity: 2 })
    for (const [i, material] of [body, body, bulb, bulb, accentBulb, cap, cap].entries()) {
      const mesh = new Mesh(shape, material)
      mesh.position.x = 2 * i
      mesh.name = `part${i}`
      housing.add(mesh)
    }
    const separateHousing = new Group()
    separateHousing.name = 'part_finial'
    separateHousing.userData.pascal = { part: 'finial' }
    separateHousing.add(new Mesh(shape, bulb))
    scene.add(separateHousing)
    const animations = animated
      ? [
          new AnimationClip('open', 1, [
            new NumberKeyframeTrack('part_housing/part1.position[x]', [0, 1], [2, 4]),
          ]),
        ]
      : []
    const node = ItemNode.parse({
      asset: {
        id: 'lamp',
        name: 'Lamp',
        category: 'object',
        src: `/lamp-${animated}.glb`,
        thumbnail: '',
        dimensions: [1, 1, 1],
        interactive: {
          controls: [{ kind: 'toggle' }],
          effects: [{ kind: 'light', intensityRange: [0, 1] }],
        },
      },
    })
    useViewer.setState({ textures: true, shading: 'rendered' })
    useScene.setState({ nodes: { [node.id]: node } })
    const loader = spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) =>
      onLoad({ scene, animations, userData: {} } as never),
    )
    const url = resolveCdnUrl(node.asset.src)!
    try {
      useLoader.preload(ItemGLTFLoader, url)
      await Promise.resolve()
      const renderer = await mount(<ItemRenderer node={node} />)
      try {
        const parts = meshes(renderer.scene.instance)
        expect(parts.filter((mesh) => mesh.userData.slotId === 'body')).toHaveLength(
          animated ? 2 : 1,
        )
        const warmBulbs = parts.filter(
          (mesh) =>
            (mesh.material as MeshStandardMaterial).emissive?.getHex?.() === 0xffaa44 &&
            mesh.parent?.name === 'part_housing',
        )
        // Identical opaque emitters inside the same part consolidate into 1 draw with combined geometry.
        expect(warmBulbs).toHaveLength(1)
        expect(warmBulbs[0]!.geometry.index?.count).toBe(shape.index!.count * 2)
        const housingBox = new Box3().setFromObject(warmBulbs[0]!)
        expect(housingBox.max.x).toBeGreaterThan(5.5)
        // Distinct emissive colors/intensities and emitters in separate parts stay distinct draws.
        expect(
          parts.filter(
            (mesh) => (mesh.material as MeshStandardMaterial).emissive?.getHex?.() === 0x44aaff,
          ),
        ).toHaveLength(1)
        expect(parts.filter((mesh) => mesh.parent?.name === 'part_finial')).toHaveLength(1)
        expect(parts.filter((mesh) => mesh.userData.slotId === 'cap')).toHaveLength(1)
        if (animated) {
          const moving = parts.find((mesh) => mesh.name === 'part1')!
          const start = moving.position.x
          await settle(renderer, 8)
          const intermediate = moving.position.x
          expect(intermediate).toBeGreaterThan(start)
          await settle(renderer, 8)
          expect(moving.position.x).toBeGreaterThan(intermediate)
          expect(moving.position.x).toBeLessThan(4)
        }
        expect(
          parts.every(
            (mesh) => mesh.parent?.name === 'part_housing' || mesh.parent?.name === 'part_finial',
          ),
        ).toBe(true)
        expect(parts.some((mesh) => mesh.name === 'part1')).toBe(animated)
      } finally {
        await renderer.unmount()
      }
    } finally {
      useLoader.clear(ItemGLTFLoader, url)
      loader.mockRestore()
      disposeObject3DResources(scene)
    }
  },
)

test('normalizes indexed and nonindexed vertex colours, keeps slot hits and releases after the last peer', () => {
  const root = new Group()
  const material = new MeshStandardMaterial({ vertexColors: true })
  const source = new BoxGeometry()
  source.setAttribute(
    'color',
    new Uint8BufferAttribute(
      new Uint8Array(source.getAttribute('position').count * 3).fill(128),
      3,
      true,
    ),
  )
  const a = new Mesh(source, material)
  const b = new Mesh(source.toNonIndexed(), material.clone())
  b.position.x = 2
  for (const mesh of [a, b]) mesh.userData.slotId = 'wood'
  root.add(a, b)
  const peer = root.clone()
  const restore = mergeStaticMeshes(root, meshes(root), true)
  const restorePeer = mergeStaticMeshes(peer, meshes(peer), true)
  const merged = meshes(root)[0]!
  expect(meshes(root)).toHaveLength(1)
  expect(merged.geometry).toBe(meshes(peer)[0]!.geometry)
  expect(merged.geometry.getAttribute('color').getX(0)).toBeCloseTo(128 / 255, 6)
  expect(merged.geometry.index?.count).toBe(72)
  const ray = new Raycaster(new Vector3(2, 0, 3), new Vector3(0, 0, -1))
  const hit = ray.intersectObject(root)[0]!
  expect(hit.object.userData.slotId).toBe('wood')
  expect(hit.distance).toBeCloseTo(2.5)
  const dispose = spyOn(merged.geometry, 'dispose')
  expect(merged.geometry.userData.shared).toBe(true)
  disposeObject3DResources(root.clone())
  restore()
  expect(dispose).not.toHaveBeenCalled()
  restorePeer()
  expect(dispose).toHaveBeenCalledTimes(1)
  disposeObject3DResources(root)
})

test('cabinet module consolidates fixed geometry while preserving its hinge tracks', () => {
  const node = CabinetModuleNode.parse({})
  const old = buildCabinetGeometry(node)
  const rendered = buildCabinetRenderGeometry(node)
  expect(meshes(old)).toHaveLength(12)
  expect(meshes(rendered)).toHaveLength(7)
  const tracks = (root: Object3D) =>
    bakeCabinetAnimationClip(node, root)?.tracks.map((track) => [...track.values])
  expect(tracks(rendered)).toEqual(tracks(old))
  disposeObject3DResources(old)
  disposeObject3DResources(rendered)
})

test.each(['fridge-single', 'pull-out-pantry'])(
  'merged %s parts follow their hinge or slide',
  (type) => {
    const node = CabinetModuleNode.parse({
      cabinetType: 'tall',
      width: 0.6,
      depth: 0.6,
      carcassHeight: 2.1,
      stack: [{ id: 'one', type, height: 2.1 }],
    })
    const original = buildCabinetGeometry(node, undefined, 'rendered', false)
    const rendered = buildCabinetRenderGeometry(node, undefined, 'rendered', false)
    try {
      const posedBounds = (root: Group, open: boolean) => {
        root.traverse((object) => {
          const pose = object.userData.cabinetPose
          if (!pose) return
          if (pose.type === 'translate') object.position.z = open ? pose.distance : 0
          else object.rotation.y = open ? pose.angle : 0
        })
        return new Box3().setFromObject(root, true)
      }
      const closed = posedBounds(rendered, false)
      const open = posedBounds(rendered, true)
      expect(open.max.distanceTo(closed.max)).toBeGreaterThan(0.1)
      expect(open.max.distanceTo(posedBounds(original, true).max)).toBeLessThan(1e-5)
      expect(closed.max.distanceTo(posedBounds(original, false).max)).toBeLessThan(1e-5)
      expect(meshes(rendered).length).toBeLessThan(meshes(original).length / 2)
    } finally {
      disposeObject3DResources(original)
      disposeObject3DResources(rendered)
    }
  },
)

test('glass fence infill receives shadows while opaque posts cast them', () => {
  const root = buildFenceGeometry(
    FenceNode.parse({ start: [0, 0], end: [3, 0], slots: { infill: 'library:preset-glass' } }),
  )
  const bySlot = new Map(meshes(root).map((mesh) => [mesh.userData.slotId, mesh]))
  expect(bySlot.get('infill')?.castShadow).toBe(false)
  expect(bySlot.get('infill')?.receiveShadow).toBe(true)
  expect(bySlot.get('posts')?.castShadow).toBe(true)
  disposeObject3DResources(root)
})

test('fragment constants can share a draw by material identity while displaced meshes retain local space', () => {
  const shape = new BoxGeometry()
  const material = new MeshStandardNodeMaterial()
  material.roughnessNode = float(0.7)
  const displaced = material.clone()
  displaced.positionNode = positionLocal.mul(2)
  const root = new Group().add(
    ...[material, material, material.clone(), displaced, displaced].map((m) => new Mesh(shape, m)),
  )
  const restore = mergeStaticMeshes(root, meshes(root), true)
  expect(meshes(root)).toHaveLength(4)
  expect(meshes(root).filter((m) => m.material === material)[0]!.geometry.index!.count).toBe(72)
  restore()
  expect(meshes(root)).toHaveLength(5)
  disposeObject3DResources(root)
})

test('glass, water, hidden branches and different PBR settings retain separate draws', () => {
  const root = new Group()
  const geometry = new BoxGeometry()
  const matte = new MeshStandardMaterial({ roughness: 0.6 })
  const add = (material: MeshStandardMaterial, slotId: string, parent = root) => {
    const mesh = new Mesh(geometry, material)
    mesh.userData.slotId = slotId
    parent.add(mesh)
    return mesh
  }
  add(matte, 'body')
  add(matte.clone(), 'body')
  const gloss = matte.clone()
  gloss.roughness = 0.61
  const glossyPart = add(gloss, 'body')
  const water = add(matte, 'water')
  const glass = add(matte, 'glass')
  const hidden = new Group()
  hidden.visible = false
  root.add(hidden)
  const hiddenPart = add(matte, 'body', hidden)
  const restore = mergeStaticMeshes(root, meshes(root), true)
  expect(meshes(root)).toHaveLength(5)
  for (const part of [glossyPart, water, glass, hiddenPart]) expect(meshes(root)).toContain(part)
  restore()
  disposeObject3DResources(root)
})

test('one indexed draw restores released and hidden slices in place', () => {
  const root = new Group()
  const material = new MeshStandardMaterial()
  const store = new NodeBatchStore(() => root)
  const shapes = [new BoxGeometry(), new BoxGeometry(2, 1, 1)]
  const candidates = [0, 1, 0, 1, 1].map((shape, index) => {
    const geometry = shapes[shape]!
    const nodeId = String(index)
    return {
      nodeId,
      levelId: 'floor',
      entries: [
        {
          mesh: new Mesh(geometry, material),
          geometry,
          material,
          nodeId,
          levelId: 'floor',
          castShadow: true,
          receiveShadow: true,
          matrixInLevel: new Matrix4().makeTranslation(index * 3, 0, 0),
        },
      ],
    }
  })
  try {
    store.join(candidates.slice(0, 4), 1)
    const batch = root.children[0] as Mesh
    expect(root.children).toHaveLength(1)
    expect(batch.constructor).toBe(Mesh)
    expect(batchDrawCounts(batch)).toEqual({ segments: 4, merged: 1, mergedDrawCount: 1 })
    const geometry = batch.geometry
    const index = geometry.index!
    expect(index.array).toBeInstanceOf(Uint32Array)
    const saved = index.array.slice()
    const version = batch.userData.batchVersion
    store.release('0')
    expect(index.array.slice(0, 36)).toEqual(new Uint32Array(36))
    expect(index.array.slice(36)).toEqual(saved.slice(36))
    expect(batch.userData.batchVersion).toBeGreaterThan(version)
    store.join([candidates[0]!], 1)
    expect(batch.geometry).toBe(geometry)
    expect(index.array).toEqual(saved)
    store.setVisibility((id) => id === '0')
    expect(index.array.slice(36).every((i) => i === 0)).toBe(true)
    store.setVisibility(null)
    expect(index.array).toEqual(saved)
    for (const { nodeId } of candidates.slice(0, 4)) store.release(nodeId)
    expect(batch.visible).toBe(false)
    expect(batch.geometry).toBe(geometry)
    expect(batchDrawCounts(batch).merged).toBe(0)
    store.join([candidates[4]!], 1)
    expect(batch.visible).toBe(true)
    expect(batch.geometry.boundingBox!.max.x).toBeCloseTo(13)
  } finally {
    store.disposeAll()
    for (const shape of shapes) shape.dispose()
    material.dispose()
  }
})

test('texture clones with the same sampler and UV mapping merge, UV-offset artwork stays separate', () => {
  const shape = new BoxGeometry()
  const texture = new Texture()
  const shifted = texture.clone()
  shifted.offset.x = 0.125
  const root = new Group()
  const materials = [texture, texture.clone(), shifted].map(
    (map) => new MeshStandardMaterial({ map }),
  )
  for (const material of materials) root.add(new Mesh(shape, material))
  const restore = mergeStaticMeshes(root, meshes(root), true)
  expect(meshes(root)).toHaveLength(2)
  expect(meshes(root).some((mesh) => mesh.material === materials[2])).toBe(true)
  restore()
  for (const material of materials) {
    material.map!.dispose()
    material.dispose()
  }
  shape.dispose()
})

test('mirrored nonuniform level transforms bake outward winding, normalized attributes and tangent handedness', () => {
  const shape = new BoxGeometry()
  const vertices = shape.getAttribute('position').count
  shape.setAttribute(
    'color',
    new Uint8BufferAttribute(new Uint8Array(vertices * 3).fill(128), 3, true),
  )
  const tangents = Array.from({ length: vertices }, () => [0, 1, 0, -1]).flat()
  shape.setAttribute('tangent', new Float32BufferAttribute(tangents, 4))
  const material = new MeshStandardMaterial()
  const mesh = new Mesh(shape, material)
  const root = new Group()
  const store = new NodeBatchStore(() => root)
  const matrix = new Matrix4().makeScale(-2, 3, 0.5).premultiply(new Matrix4().makeRotationZ(0.65))
  store.join(
    [
      {
        nodeId: 'box',
        levelId: 'floor',
        entries: [
          {
            nodeId: 'box',
            levelId: 'floor',
            mesh,
            geometry: shape,
            material,
            matrixInLevel: matrix,
            castShadow: true,
            receiveShadow: true,
          },
        ],
      },
    ],
    1,
  )
  try {
    const geometry = (root.children[0] as Mesh).geometry
    const index = geometry.index!
    const drawnCount = Math.min(index.count, geometry.drawRange.count)
    const position = geometry.getAttribute('position')
    const normal = geometry.getAttribute('normal')
    const tangent = geometry.getAttribute('tangent')
    for (let i = 0; i < drawnCount; i += 3) {
      const id = index.getX(i)
      const a = new Vector3().fromBufferAttribute(position, id)
      const ab = new Vector3().fromBufferAttribute(position, index.getX(i + 1)).sub(a)
      const ac = new Vector3().fromBufferAttribute(position, index.getX(i + 2)).sub(a)
      const outward = ab.cross(ac).normalize()
      expect(outward.dot(a)).toBeGreaterThan(0)
      expect(outward.dot(new Vector3().fromBufferAttribute(normal, id))).toBeCloseTo(1)
      expect(tangent.getW(id)).toBe(1)
      expect(
        new Vector3()
          .fromBufferAttribute(tangent, id)
          .dot(new Vector3(0, 1, 0).transformDirection(matrix)),
      ).toBeCloseTo(1)
      expect(geometry.getAttribute('color').getX(id)).toBeCloseTo(128 / 255)
    }
  } finally {
    store.disposeAll()
    shape.dispose()
    material.dispose()
  }
})

test('UUID-bound drawer keeps its subtree and plays on the cloned item', () => {
  const original = new Group()
  const drawer = new Group()
  const handle = new Mesh()
  drawer.add(handle)
  original.add(drawer, new Mesh())
  const clip = new AnimationClip('open', 1, [
    new NumberKeyframeTrack(`${drawer.uuid}.position[z]`, [0, 1], [0, 2]),
  ])
  const clone = original.clone()
  const bound = clipsForClone(original, clone, [clip])
  expect(bound[0]!.tracks[0]!.name).toBe(`${clone.children[0]!.uuid}.position[z]`)
  expect(clip.tracks[0]!.name).toBe(`${drawer.uuid}.position[z]`)
  expect(clipTargets(clone, bound)).toEqual(
    new Set([clone.children[0], clone.children[0]!.children[0]]),
  )
  const mixer = new AnimationMixer(clone)
  mixer.clipAction(bound[0]!).play()
  mixer.update(0.25)
  expect(clone.children[0]!.position.z).toBeCloseTo(0.5)
  expect(drawer.position.z).toBe(0)
  mixer.stopAllAction()
  disposeObject3DResources(original)
})

test('acceleratedRaycast static meshes merge while custom raycast meshes remain unmerged', () => {
  const shape = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const root = new Group()
  const a = new Mesh(shape, material)
  const b = new Mesh(shape, material)
  const custom = new Mesh(shape, material)
  a.raycast = acceleratedRaycast
  b.raycast = acceleratedRaycast
  b.position.x = 2
  custom.position.x = 4
  custom.raycast = () => {}
  expect(isAcceleratedRaycast(a.raycast)).toBe(true)
  expect(isAcceleratedRaycast(custom.raycast)).toBe(false)
  root.add(a, b, custom)
  const restore = mergeStaticMeshes(root, meshes(root), true)
  try {
    expect(meshes(root)).toHaveLength(2)
    expect(meshes(root)).toContain(custom)
  } finally {
    restore()
    disposeObject3DResources(root)
  }
})

test('static catalog lamp clones retain a shared material with independent switch ownership', async () => {
  const scene = new Group()
  const bulb = new MeshStandardMaterial({ emissive: 0xffcc88 })
  bulb.name = 'slot_glow'
  scene.add(new Mesh(new BoxGeometry(), bulb))
  const a = ItemNode.parse({
    asset: {
      id: 'brass-mushroom-table-lamp',
      name: 'Lamp',
      category: 'table-lamps',
      src: '/lamp-switch-test.glb',
      thumbnail: '',
      dimensions: [0.25, 0.33, 0.25],
      interactive: {
        controls: [{ kind: 'toggle' }],
        effects: [{ kind: 'light', intensityRange: [0, 2.2] }],
      },
    },
  })
  const b = ItemNode.parse({ asset: a.asset })
  useViewer.setState({ textures: true, shading: 'rendered' })
  useScene.setState({ nodes: { [a.id]: a, [b.id]: b } })
  const loader = spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) =>
    onLoad({ scene, animations: [], userData: {} } as never),
  )
  const url = resolveCdnUrl(a.asset.src)!
  try {
    useLoader.preload(ItemGLTFLoader, url)
    await Promise.resolve()
    const renderer = await mount(
      <>
        <ItemRenderer node={a} />
        <ItemRenderer node={b} />
      </>,
    )
    const bulbs = meshes(renderer.scene.instance).filter((mesh) =>
      RenderCompiler.managedEmitter(mesh),
    )
    try {
      expect(bulbs).toHaveLength(2)
      expect(bulbs[0]!.material).toBe(bulbs[1]!.material)
      const first = RenderCompiler.managedEmitter(bulbs[0]!)!
      const second = RenderCompiler.managedEmitter(bulbs[1]!)!
      first.radiance.w = 1
      expect(second.radiance.w).toBe(0)
    } finally {
      await renderer.unmount()
    }
    expect(bulbs.every((mesh) => !RenderCompiler.managedEmitter(mesh))).toBe(true)
  } finally {
    useLoader.clear(ItemGLTFLoader, url)
    loader.mockRestore()
    disposeObject3DResources(scene)
  }
})
