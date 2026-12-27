import { expect, test } from 'bun:test'
import { calculateLevelMiters, WallNode } from '@pascal-app/core'
import { generateExtrudedWall } from '@pascal-app/viewer'
import { DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { buildCurtainWallGeometry } from './curtain-wall-geometry'
import { buildCurtainWallShadowGeometry } from './curtain-wall-shadow'

test('shadow geometry blocks frames and spandrels but leaves transparent pane openings', () => {
  const wall = WallNode.parse({
    start: [0, 0],
    end: [6, 0],
    height: 3,
    thickness: 0.15,
    wallType: 'curtain',
    curtainWall: { spandrel: 'bottom' },
  })
  const visible = buildCurtainWallGeometry(
    wall,
    generateExtrudedWall(wall, [], calculateLevelMiters([wall])),
  )
  const shadow = buildCurtainWallShadowGeometry(visible, false)
  const opaque = buildCurtainWallShadowGeometry(visible, true)
  const material = new MeshBasicMaterial({ side: DoubleSide })
  const mesh = new Mesh(shadow, material)
  const hit = (x: number, y: number) =>
    new Raycaster(new Vector3(x, y, 2), new Vector3(0, 0, -1)).intersectObject(mesh).length > 0
  expect(hit(0.75, 2.25)).toBe(false)
  expect(hit(1.5, 2.25)).toBe(true)
  expect(hit(0.75, 0.75)).toBe(true)
  mesh.geometry = opaque
  expect(hit(0.75, 2.25)).toBe(true)
  expect(shadow.index!.count).toBeLessThan(opaque.index!.count)
  visible.dispose()
  shadow.dispose()
  opaque.dispose()
  material.dispose()
})

test('painted opaque glass casts a pane shadow', () => {
  const wall = WallNode.parse({
    start: [0, 0],
    end: [6, 0],
    height: 3,
    thickness: 0.15,
    wallType: 'curtain',
  })
  const visible = buildCurtainWallGeometry(
    wall,
    generateExtrudedWall(wall, [], calculateLevelMiters([wall])),
  )
  const frame = new MeshBasicMaterial()
  const glass = new MeshBasicMaterial({ opacity: 1, transparent: false })
  const solid = new MeshBasicMaterial()
  const mesh = new Mesh(visible, [frame, glass, solid])
  const shadow = new Mesh(buildCurtainWallShadowGeometry(visible, true), new MeshBasicMaterial())
  shadow.name = 'curtain-wall-shadow'
  mesh.add(shadow)
  const hit = new Raycaster(new Vector3(0.75, 2.25, 2), new Vector3(0, 0, -1)).intersectObject(
    shadow,
  ).length
  expect(hit).toBeGreaterThan(0)
  shadow.geometry.dispose()
  ;(shadow.material as MeshBasicMaterial).dispose()
  visible.dispose()
  frame.dispose()
  glass.dispose()
  solid.dispose()
})

test('live opening previews defer curtain shadow rebuilding until the final geometry', async () => {
  const wall = WallNode.parse({
    start: [0, 0],
    end: [6, 0],
    height: 3,
    thickness: 0.15,
    wallType: 'curtain',
  })
  const window = WindowNode.parse({
    parentId: wall.id,
    position: [1.5, 1.5, 0],
    openingShape: 'rounded',
  })
  const previous = useScene.getState()
  wall.children = [window.id]
  useScene.setState({ nodes: { [wall.id]: wall, [window.id]: window } })
  const view = await mountWalls([wall.id])
  try {
    await view.settle()
    const shadow = () => view.parts(wall.id).find((p) => p.metadata?.shadowOnly)
    const committed = shadow()
    expect(committed).toBeDefined()
    useLiveNodeOverrides
      .getState()
      .set(window.id, { cornerRadius: 0.3, metadata: { deferParentRebuild: true } })
    await view.settle()
    expect(shadow()).toBe(committed)
    useLiveNodeOverrides.getState().clear(window.id)
    await view.settle()
    expect(shadow()).toBeDefined()
    expect(shadow()).not.toBe(committed)
  } finally {
    useLiveNodeOverrides.getState().clearAll()
    await view.dispose()
    useScene.setState(previous, true)
  }
})

import { useLiveNodeOverrides, useScene, WindowNode } from '@pascal-app/core'
import { mountWalls } from '../__tests__/compiled-scene'
