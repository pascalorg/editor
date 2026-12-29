import { expect, test } from 'bun:test'
import { sceneRegistry, useScene } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import {
  BoxGeometry,
  type DirectionalLight,
  Group,
  Matrix4,
  MeshStandardMaterial,
  type Scene,
} from 'three'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { LayerPassIndex } from '../../lib/layer-pass'
import { SHADOW_ONLY_LAYER } from '../../lib/layers'
import { renderWithSceneMatrices } from '../../lib/scene-matrices'
import useViewer from '../../store/use-viewer'
import { Lights } from './lights'
import { noteStoreysMoved } from './shadow-bounds-fit'

test('the sun covers a storey that took its height after the first fit', async () => {
  useScene.setState({ dirtyNodes: new Set() })
  const previous = useViewer.getState()
  previous.setProjectPresentation({
    shadows: true,
    lighting: {
      lights: [{ position: [10, 20, 10], color: '#ffffff', intensity: 2, castShadow: true }],
    },
  })
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  const revision = { epoch: 'storey-fit', sequence: 0 }
  compiler.expectRevision(revision)
  compiler.apply({
    revision,
    upsert: ['level_ground', 'level_top'].map((storeyId) => ({
      key: `element_${storeyId}`,
      address: `element_${storeyId}`,
      nodeId: `element_${storeyId}`,
      storeyId,
      geometryHash: 'box',
      material,
      matrix: new Matrix4(),
      part: {
        partId: 'body',
        materialSlot: 'body',
        positions: geometry.attributes.position!.array as Float32Array,
        normals: geometry.attributes.normal!.array as Float32Array,
        indices: geometry.index!.array as Uint16Array,
        bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
      },
    })),
  })
  const renderer = await create(<Lights />)
  const scene = renderer.scene.instance as Scene
  // As under the engine: the scene's own walk reports its changes, so no timer measures again.
  const index = new LayerPassIndex(scene, [SHADOW_ONLY_LAYER])
  const draw = async (frames: number) => {
    for (let frame = 0; frame < frames; frame++) {
      await renderer.advanceFrames(1, 0.1)
      renderWithSceneMatrices(scene, () => {})
    }
  }
  try {
    await draw(3)
    const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
    expect(light.target.position.y).toBeCloseTo(0)
    const { top } = light.shadow.camera
    compiler.storeys.get('level_top')!.position.y = 10
    noteStoreysMoved()
    await draw(3)
    expect(light.target.position.y).toBeCloseTo(5)
    expect(light.shadow.camera.top).toBeGreaterThan(top)
  } finally {
    index.dispose()
    await renderer.unmount()
    compiler.clear()
    geometry.dispose()
    material.dispose()
    useViewer.setState(previous, true)
  }
})
