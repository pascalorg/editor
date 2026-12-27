import { afterEach, expect, test } from 'bun:test'
import {
  CurtainWallConfig,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'

const initial = useScene.getState()
afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  sceneRegistry.clear()
  useScene.setState(initial)
})

test('selected curtain glass previews and cancels without changing the document or other walls', async () => {
  const wall = WallNode.parse({ start: [0, 0], end: [6, 0], wallType: 'curtain', curtainWall: {} })
  const other = WallNode.parse({ start: [0, 4], end: [6, 4], wallType: 'curtain' })
  useScene.setState({ nodes: { [wall.id]: wall, [other.id]: other }, materials: {} })
  const previous = useViewer.getState()
  useViewer.setState({
    wallMode: 'up',
    textures: true,
    shading: 'solid',
    selection: { ...previous.selection, selectedIds: [wall.id] },
  })
  const view = await mountWalls([wall.id, other.id])
  const glass = (id: string) => {
    const compiler = view.engine.compiler
    const slot = Array.from(
      compiler.identity.nodes.get(id)!,
      (key) => compiler.identity.slots.get(key)!,
    ).find((s) => s.primitive.part.metadata?.paletteIndex === 1)!
    return (
      compiler.previewMeshes.get(slot.primitive.key)?.mesh.material ??
      compiler.pages.get(slot.pageId)!.mesh.material
    )
  }
  try {
    await view.settle()
    const otherMaterial = glass(other.id)
    expect(glass(wall.id).opacity).toBe(0.3)
    useLiveNodeOverrides
      .getState()
      .set(wall.id, { curtainWall: CurtainWallConfig.parse({ glassOpacity: 0.8 }) })
    await view.settle()
    expect(glass(wall.id).opacity).toBe(0.8)
    expect(useScene.getState().nodes[wall.id]).toEqual(wall)
    expect(glass(other.id)).toBe(otherMaterial)
    useLiveNodeOverrides.getState().clear(wall.id)
    await view.settle()
    expect(glass(wall.id).opacity).toBe(0.3)
    expect(glass(other.id)).toBe(otherMaterial)
  } finally {
    await view.dispose()
    useViewer.setState(previous, true)
  }
})

import { useViewer } from '@pascal-app/viewer'
import { mountWalls } from '../__tests__/compiled-scene'
