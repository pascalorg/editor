import { expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  ElevatorNode,
  elevatorSlots,
  LevelNode,
  SceneMaterial,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import * as viewer from '@pascal-app/viewer'
import { useViewer } from '@pascal-app/viewer'
import { Box3, type Material, Mesh, Raycaster, Vector3 } from 'three'
import type { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { installMountedScene, LevelSystem, mount, settle, systemViewer } from '../__tests__/harness'
import { useElevatorCutaway } from './inspection'
import { elevatorPaint } from './paint'
import { ElevatorRenderer } from './renderer'

installMountedScene()

test('the unpainted shaft and cab use satin stone with distinct portal and door trim', async () => {
  const building = BuildingNode.parse({})
  const level = LevelNode.parse({ parentId: building.id, level: 0 })
  const node = ElevatorNode.parse({ parentId: building.id, shaftStyle: 'solid' })
  building.children = [level.id, node.id]
  useScene.setState({ nodes: { [building.id]: building, [level.id]: level, [node.id]: node } })
  useViewer.setState({ textures: true, shading: 'rendered' })
  const renderer = await mount(<ElevatorRenderer node={node} />)
  const finishes = (slot: string) => {
    const found = new Set<MeshStandardNodeMaterial>()
    renderer.scene.instance.traverse((child) => {
      if (!(child instanceof Mesh) || child.userData.slotId !== slot) return
      for (const material of [child.material].flat()) found.add(material)
    })
    return [...found]
  }
  try {
    const shaft = finishes('shaft')
    expect(shaft.map((m) => m.color.getHexString()).sort()).toEqual(['c9c2b4', 'd6d1c8', 'dad6ce'])
    const trim = shaft.find((m) => m.color.getHexString() === 'c9c2b4')!
    expect(trim.metalness).toBe(0.35)
    expect(trim.roughness).toBe(0.38)
    expect(finishes('doors')).toEqual([trim])
    const [cab] = finishes('cab')
    expect(cab!.color.getHexString()).toBe('d6d1c8')
    expect(cab!.metalness).toBe(0)
    expect(cab!.roughness).toBe(0.48)

    const paint = SceneMaterial.parse({
      id: 'mat_lobby',
      name: 'Lobby',
      material: { properties: { color: '#825b36', metalness: 0.6 } },
    })
    const slots = {
      shaft: 'scene:mat_lobby',
      doors: '#123456',
      cab: 'library:preset-softwhite',
      glass: '#aabbcc',
    }
    useScene.setState({ materials: { mat_lobby: paint } })
    await renderer.update(<ElevatorRenderer node={{ ...node, slots }} />)
    expect(finishes('shaft').map((m) => m.color.getHexString())).toEqual(['825b36'])
    expect(finishes('shaft')[0]!.metalness).toBe(0.6)
    expect(finishes('doors').map((m) => m.color.getHexString())).toEqual(['123456'])
    expect(finishes('cab')[0]).toBe(viewer.resolveMaterialRef(slots.cab, {}, 'rendered')!)
    expect(finishes('glass')[0]!.color.getHexString()).toBe('aabbcc')
  } finally {
    await renderer.unmount()
  }
})

test('warm soffit stays below the moving cab ceiling without a light, shadow or sampler', async () => {
  useViewer.setState({ textures: true, shading: 'rendered' })
  const node = ElevatorNode.parse({ depth: 2, shaftDepth: 2.4, slots: { cab: '#342411' } })
  const interactive = useInteractive.getState()
  interactive.initElevator(node.id, 'level_ground', 0)
  const renderer = await mount(<ElevatorRenderer node={node} />)
  try {
    const cab = renderer.scene.instance.getObjectByName('elevator-cab')!
    expect(cab.getObjectByProperty('isLight', true)).toBeUndefined()
    for (const carY of [0, 3.5]) {
      interactive.setElevatorState(node.id, { carY })
      await settle(renderer, 1)
      cab.updateWorldMatrix(true, true)
      // Look straight up at the rear diffuser in a shaft deeper than the car.
      const ray = new Raycaster(new Vector3(0, carY + 1, 0.56), new Vector3(0, 1, 0))
      const [hit] = ray.intersectObject(cab, true)
      expect(hit!.point.y).toBeCloseTo(carY + node.cabHeight - 0.11, 5)
      const mesh = hit!.object as Mesh
      const strip = [mesh.material].flat()[hit!.face!.materialIndex] as MeshStandardNodeMaterial
      expect(mesh.castShadow).toBe(false)
      expect(strip.emissive.getHexString()).toBe('ffd79e')
      expect(strip.emissiveIntensity).toBeGreaterThan(0)
      expect(strip.emissiveIntensity).toBeLessThanOrEqual(0.65)
      expect(Object.values(strip).some((value) => value?.isTexture)).toBe(false)
    }
  } finally {
    await renderer.unmount()
    interactive.removeElevator(node.id)
  }
})

test('a glass elevator shaft receives shadows without casting them, like window glass', async () => {
  useViewer.setState({ textures: true, shading: 'rendered' })
  const renderer = await mount(
    <ElevatorRenderer node={ElevatorNode.parse({ shaftStyle: 'glass' })} />,
  )
  const meshes: Mesh[] = []
  renderer.scene.instance.traverse((child) => {
    if (child instanceof Mesh) meshes.push(child)
  })
  const glass = meshes.filter((mesh) => mesh.userData.slotId === 'glass')
  const opaqueCasters = meshes.filter(
    (mesh) => mesh.userData.slotId && mesh.userData.slotId !== 'glass' && mesh.castShadow,
  )
  expect(glass.length).toBeGreaterThan(0)
  expect(glass.every((mesh) => !mesh.castShadow)).toBe(true)
  expect(glass.some((mesh) => mesh.receiveShadow)).toBe(true)
  expect(opaqueCasters.length).toBeGreaterThan(0)
  await renderer.unmount()
})

test('privacy changes only the riding cab’s glass uniforms and depth write without replacing a shader or sampler', async () => {
  useViewer.setState({ textures: true, shading: 'rendered' })
  const node = ElevatorNode.parse({
    id: 'elevator_riding',
    shaftStyle: 'glass',
    doorPanelStyle: 'glass-frame',
  })
  const other = ElevatorNode.parse({ ...node, id: 'elevator_parked' })
  const interactive = useInteractive.getState()
  interactive.initElevator(node.id, 'level_ground', 0)
  const renderer = await mount(
    <>
      <ElevatorRenderer node={node} />
      <ElevatorRenderer node={other} />
    </>,
  )
  const panes = () => {
    const glass = new Set<MeshPhysicalNodeMaterial>()
    renderer.scene.instance.traverse((object) => {
      if (object instanceof Mesh && object.userData.slotId === 'glass')
        glass.add(object.material as MeshPhysicalNodeMaterial)
    })
    return [...glass]
  }
  try {
    const [active, parked] = panes()
    expect(panes()).toHaveLength(2)
    const clear = active!.color.clone()
    expect(clear.getHexString()).toBe('b0c5c3')
    const version = active!.version
    const key = active!.customProgramCacheKey()
    const textures = () => Object.values(active!).filter((value) => value?.isTexture)
    const original = textures()
    for (const t of [0, 0.5, 1, 0]) {
      interactive.setElevatorState(node.id, { transitPrivacy: t })
      await settle(renderer, 1)
      expect(panes()[0]).toBe(active!)
      expect(active!.opacity).toBeCloseTo(0.2 + t * 0.785)
      expect(active!.roughness).toBeCloseTo(0.08 + t * 0.64)
      // Shut frost owns its pixels' depth, or distance haze draws the city over it.
      expect(active!.depthWrite).toBe(t === 1)
      expect(active!.color.equals(clear)).toBe(t === 0)
      if (t === 1) {
        expect(active!.color.getHexString()).toBe('f4dfb7')
        expect(active!.color.r).toBeGreaterThan(active!.color.b)
        const left = renderer.scene.instance.getObjectByName('cab-door-left')!
        const right = renderer.scene.instance.getObjectByName('cab-door-right')!
        expect(new Box3().setFromObject(left).max.x).toBeCloseTo(
          new Box3().setFromObject(right).min.x,
          6,
        )
      }
      expect(active!.version).toBe(version)
      expect(active!.customProgramCacheKey()).toBe(key)
      expect(active!.opacityNode).toBeNull()
      expect(textures()).toEqual(original)
      expect(parked!.opacity).toBeCloseTo(0.2)
      expect(parked!.depthWrite).toBe(false)
      expect(parked!.color.equals(clear)).toBe(true)
    }
  } finally {
    await renderer.unmount()
    interactive.removeElevator(node.id)
  }
})

test('elevator material replacement publishes once for the complete subtree', async () => {
  const node = ElevatorNode.parse({ shaftStyle: 'glass' })
  const materialsChanged = spyOn(viewer, 'notifyRoomMaterialsChanged')
  const renderer = await mount(<ElevatorRenderer node={node} />)
  try {
    materialsChanged.mockClear()
    await renderer.update(<ElevatorRenderer node={{ ...node, slots: { glass: '#abcdef' } }} />)
    expect(materialsChanged).toHaveBeenCalledTimes(1)
    const glass: Mesh[] = []
    materialsChanged.mock.calls[0]![0].traverse((object) => {
      if (object instanceof Mesh && object.userData.slotId === 'glass') glass.push(object)
    })
    expect(glass.length).toBeGreaterThan(1)
  } finally {
    await renderer.unmount()
    materialsChanged.mockRestore()
  }
})

for (const doorPanelStyle of ['glass-frame', 'solid-panel', 'segmented-panel'] as const) {
  test(`${doorPanelStyle} paintable surfaces keep metre-scale UVs and reversible slot previews`, async () => {
    const node = ElevatorNode.parse({
      shaftStyle: 'glass',
      doorPanelStyle,
      width: 2,
      depth: 1.4,
      cabHeight: 3,
      shaftWallThickness: 0.2,
    })
    useViewer.setState({ textures: true, shading: 'rendered' })
    const renderer = await mount(<ElevatorRenderer node={node} />)
    const meshes: Mesh[] = []
    renderer.scene.instance.traverse((child) => {
      if (child instanceof Mesh && child.userData.slotId) meshes.push(child)
    })
    expect(meshes.length).toBeGreaterThan(0)
    const slots = elevatorSlots(node).map((slot) => slot.slotId)
    for (const mesh of meshes) {
      expect(slots).toContain(mesh.userData.slotId)
      const position = mesh.geometry.getAttribute('position')
      const uv = mesh.geometry.getAttribute('uv')
      expect(uv.count).toBe(position.count)
      for (let face = 0; face < position.count; face += 4) {
        const a = face,
          b = face + 3
        const distance = Math.hypot(
          (position.getX(a) - position.getX(b)) * mesh.scale.x,
          (position.getY(a) - position.getY(b)) * mesh.scale.y,
          (position.getZ(a) - position.getZ(b)) * mesh.scale.z,
        )
        expect(Math.hypot(uv.getX(a) - uv.getX(b), uv.getY(a) - uv.getY(b))).toBeCloseTo(
          distance,
          5,
        )
      }
    }
    const original = meshes.map((mesh) => mesh.material)
    for (const role of new Set(meshes.map((mesh) => mesh.userData.slotId))) {
      const restore = elevatorPaint.applyPreview({
        node,
        role,
        root: renderer.scene.instance,
        material: {
          preset: 'custom',
          properties: {
            color: '#da3210',
            roughness: 0.5,
            metalness: 0,
            opacity: 1,
            transparent: false,
            side: 'front',
          },
        },
        materialPreset: undefined,
      })
      expect(restore).not.toBeNull()
      meshes.forEach((mesh, index) => {
        if (mesh.userData.slotId === role) expect(mesh.material).not.toBe(original[index])
        else expect(mesh.material).toBe(original[index])
      })
      restore?.()
      meshes.forEach((mesh, index) => {
        expect(mesh.material).toBe(original[index])
      })
    }
    await renderer.unmount()
  })
}

test('resizing releases old surface geometry, reuses glass finishes, and disposes owned glass on unmount', async () => {
  const node = ElevatorNode.parse({ shaftStyle: 'glass' })
  useViewer.setState({ textures: true, shading: 'rendered' })
  useScene.setState({ materials: {} })
  const renderer = await mount(<ElevatorRenderer node={node} />)
  const findGlass = () => {
    let found: Mesh | undefined
    renderer.scene.instance.traverse((child) => {
      if (!found && child instanceof Mesh && child.userData.slotId === 'glass') found = child
    })
    return found!
  }
  const glass = findGlass()
  let geometryDisposals = 0,
    materialDisposals = 0
  glass.geometry.addEventListener('dispose', () => geometryDisposals++)
  const material = glass.material as Material
  material.addEventListener('dispose', () => materialDisposals++)
  await renderer.update(<ElevatorRenderer node={{ ...node, width: 3 }} />)
  expect(geometryDisposals).toBe(1)
  expect(findGlass().material).toBe(material)
  expect(materialDisposals).toBe(0)
  await renderer.unmount()
  expect(materialDisposals).toBe(1)
})

test('shaft cutaway hides its shell while retaining the cab, door surfaces and stored geometry', async () => {
  const node = ElevatorNode.parse({ shaftStyle: 'glass' })
  const renderer = await mount(<ElevatorRenderer node={node} />)
  const meshes: Mesh[] = []
  renderer.scene.instance.traverse((child) => {
    if (child instanceof Mesh && child.userData.slotId) meshes.push(child)
  })
  const geometry = meshes.map((mesh) => mesh.geometry)
  const { act } = await import('@react-three/test-renderer')
  await act(async () => {
    useElevatorCutaway.setState({ nodeId: node.id })
  })
  expect(
    meshes.filter((mesh) => mesh.userData.slotId === 'shaft').every((mesh) => !mesh.visible),
  ).toBe(true)
  expect(
    meshes.filter((mesh) => mesh.userData.slotId === 'cab').every((mesh) => mesh.visible),
  ).toBe(true)
  meshes.forEach((mesh, index) => {
    expect(mesh.geometry).toBe(geometry[index])
  })
  await act(async () => {
    useElevatorCutaway.setState({ nodeId: null })
  })
  expect(meshes.every((mesh) => mesh.visible)).toBe(true)
  await renderer.unmount()
})

for (const doorStyle of ['center-opening', 'single-left', 'single-right'] as const) {
  test(`${doorStyle}: doors travel in separate pockets behind the stationary call panel`, async () => {
    const building = BuildingNode.parse({})
    const level = LevelNode.parse({ parentId: building.id, level: 0 })
    building.children = [level.id]
    const node = ElevatorNode.parse({ parentId: building.id, doorStyle, shaftWallThickness: 0.04 })
    useScene.setState({ nodes: { [building.id]: building, [level.id]: level, [node.id]: node } })
    useViewer.setState({ textures: true, shading: 'rendered' })
    const renderer = await mount(<ElevatorRenderer node={node} />)
    const root = renderer.scene.instance
    const panel = root.getObjectByName('landing-call-panel')!
    expect(panel).toBeDefined()
    const walls: Mesh[] = []
    root.traverse((object) => {
      if (object instanceof Mesh && object.userData.slotId === 'shaft') walls.push(object)
    })
    for (const amount of [0, 0.5, 1]) {
      useInteractive.getState().setElevatorState(node.id, {
        currentLevelId: level.id,
        doorOpen: amount,
        carY: 0,
      })
      await renderer.advanceFrames(1, 1 / 60)
      root.updateMatrixWorld(true)
      const panelBounds = new Box3().setFromObject(panel)
      const landing = new Box3(),
        cab = new Box3()
      root.traverse((object) => {
        if (object.name.startsWith('landing-door-')) landing.union(new Box3().setFromObject(object))
        if (object.name.startsWith('cab-door-') && object.name !== 'cab-door-surround')
          cab.union(new Box3().setFromObject(object))
      })
      expect(landing.isEmpty()).toBe(false)
      expect(cab.isEmpty()).toBe(false)
      expect(landing.min.z).toBeGreaterThan(panelBounds.max.z)
      expect(cab.min.z).toBeGreaterThan(landing.max.z + 0.01)
      const ray = new Raycaster(
        new Vector3(panel.position.x, 0.6, panelBounds.min.z - 1),
        new Vector3(0, 0, 1),
      )
      const hits = ray.intersectObjects(walls, false)
      expect(hits.length).toBeGreaterThan(0)
      expect(hits[0]!.point.z).toBeLessThan(landing.min.z)
    }
    await renderer.unmount()
  })
}

test('native shaft, frame, landings and buttons split with the storeys and restore for walkthrough', async () => {
  const building = BuildingNode.parse({})
  const levels = [0, 1, 2].map((level) =>
    LevelNode.parse({ parentId: building.id, height: 4, level }),
  )
  const lift = ElevatorNode.parse({
    parentId: building.id,
    shaftStyle: 'glass',
    fromLevelId: levels[0]!.id,
    toLevelId: levels[2]!.id,
  })
  building.children = [...levels.map((l) => l.id), lift.id]
  useScene.setState({
    nodes: Object.fromEntries([building, ...levels, lift].map((n) => [n.id, n])),
  })
  useViewer.setState({ textures: true, shading: 'rendered' })
  const previous = systemViewer.getState()
  systemViewer.setState({
    levelMode: 'exploded',
    walkthroughMode: false,
    hideLevelsAboveSelection: false,
  })
  // Without a worker the storeys are cut in the frame that asks for them.
  const { Worker } = globalThis
  Reflect.deleteProperty(globalThis, 'Worker')
  const renderer = await mount(
    <>
      <LevelSystem />
      <ElevatorRenderer node={lift} />
    </>,
  )
  try {
    await settle(renderer, 1)
    const root = sceneRegistry.nodes.get(lift.id)!
    const shaft = root.userData.transversalClipGroup.children.filter(
      (child: Mesh) => child.isMesh && child.userData.slotId,
    ) as Mesh[]
    expect(shaft.map((m) => m.userData.slotId).sort()).toEqual(['glass', 'shaft'])
    for (const source of shaft) {
      expect(source.layers.mask).toBe(0)
      const ids = new Set<string>()
      for (const part of source.children) {
        const owner = levels.find((l) => l.id === part.userData.storeyId)!
        ids.add(owner.id)
        expect(part.position.y).toBe(owner.level * 5)
        const slice = part as Mesh
        expect(slice.material).toBe(source.material)
        const box = slice.geometry.boundingBox!
        if (source.userData.slotId === 'shaft') {
          // The horizontal roof face has its own slice above the last landing.
          const groups = slice.geometry.groups.map((group) => group.materialIndex)
          expect(groups).toEqual(box.min.y === box.max.y ? [0] : [0, 1])
        }
        expect(box.max.y - box.min.y).toBeLessThanOrEqual(4.00001)
      }
      expect(ids.size).toBe(3)
    }
    systemViewer.setState({
      levelMode: 'solo',
      selection: { ...previous.selection, levelId: levels[1]!.id },
    })
    await settle(renderer, 1)
    renderer.scene.instance.updateMatrixWorld(true)
    const drawn = new Set<string>()
    root.traverseVisible((child) => {
      if (child instanceof Mesh && child.layers.isEnabled(0)) drawn.add(child.userData.storeyId)
    })
    expect([...drawn]).toEqual([levels[1]!.id])
    const anchor = root
      .getObjectByName('landing-call-panel')!
      .children.find((child) => child.userData.elevatorButton?.levelId === levels[1]!.id)!
    const ray = new Raycaster(
      anchor.getWorldPosition(new Vector3()).add(new Vector3(0, 0, -0.5)),
      new Vector3(0, 0, 1),
    )
    expect(ray.intersectObject(root, true)[0]?.object.userData.elevatorButton.levelId).toBe(
      levels[1]!.id,
    )
    systemViewer.setState({ walkthroughMode: true, levelMode: 'stacked' })
    await settle(renderer, 1)
    for (const source of shaft) {
      expect(source.layers.mask).toBe(1)
      expect(source.children).toHaveLength(0)
    }
    expect(root.getObjectByName('elevator-cab')).toBeDefined()
  } finally {
    globalThis.Worker = Worker
    await renderer.unmount()
    systemViewer.setState(previous, true)
  }
})
