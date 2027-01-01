import { expect, test } from 'bun:test'
import { BoxGeometry, type Camera, DataTexture, type Material, Mesh, type Scene } from 'three'
import { MeshPhysicalNodeMaterial, type WebGPURenderer } from 'three/webgpu'
import { onlyCullingHooks } from '../lib/layer-pass'
import { applyPomFinish } from '../lib/pbr-pom'
import { isPomMaterial } from '../lib/pbr-pom-far'
import { createViewerEngine } from './index'

test('a mesh far away is drawn without its relief, and forgotten once the bake replaces it', async () => {
  const relief = new MeshPhysicalNodeMaterial({ map: new DataTexture() })
  applyPomFinish(relief, new DataTexture(), 0.02)
  const plain = new MeshPhysicalNodeMaterial()
  const distances = { wall: 60, near: 5, plain: 60, page: 60, part: 25 }
  const [wall, near, other, page, part] = Object.entries(distances).map(([name, distance]) => {
    const mesh = new Mesh(new BoxGeometry(), name === 'plain' ? plain : relief)
    mesh.position.setZ(-distance)
    mesh.updateMatrixWorld()
    return Object.assign(mesh, { name })
  }) as [Mesh, Mesh, Mesh, Mesh, Mesh]

  let drawn = [wall, near, other]
  /** What reached the render list, and which meshes had another material than their own meanwhile. */
  let pushed: string[] = []
  let swapped: string[] = []
  let onlyFilters = false
  const renderer = {
    drawingPipeline: {
      pushRenderItem(_list: unknown, { name }: Mesh, _geometry: unknown, material: Material) {
        pushed.push(`${name} ${isPomMaterial(material) ? 'relief' : 'flat'}`)
      },
    },
    render(scene: Scene, camera: Camera) {
      pushed = []
      camera.updateMatrixWorld()
      onlyFilters = onlyCullingHooks(scene)
      const pass = [this, scene, camera] as unknown as Parameters<Scene['onBeforeRender']>
      scene.onBeforeRender(...pass)
      const { drawingPipeline } = this as unknown as {
        drawingPipeline: { pushRenderItem(...item: unknown[]): void }
      }
      for (const mesh of drawn)
        drawingPipeline.pushRenderItem({ camera }, mesh, mesh.geometry, mesh.material, 0, 0, null)
      swapped = [wall, near, other, page, part]
        .filter((mesh) => mesh.material !== (mesh === other ? plain : relief))
        .map(({ name }) => name)
      scene.onAfterRender(...(pass as Parameters<Scene['onAfterRender']>))
    },
    init: async () => {},
    setSize() {},
    setPixelRatio() {},
    dispose() {},
    shadowMap: { enabled: false, type: 0 },
    info: { render: {}, memory: {}, reset() {} },
  }
  const canvas = {
    clientWidth: 8,
    clientHeight: 8,
    addEventListener() {},
    removeEventListener() {},
  }
  const engine = await createViewerEngine({
    canvas: canvas as unknown as HTMLCanvasElement,
    probeCanvas: { getContext: () => ({}) },
    createRenderer: () => renderer as unknown as WebGPURenderer,
    gpu: null,
    externalLoop: true,
    bridgeGlobalDemand: false,
  })
  let baked = false
  Object.assign(engine, {
    staticScene: {
      prepare: () => baked,
      render: (_scene: Scene, run: (lights: never[]) => void) => run([]),
      dispose() {},
    },
  })
  engine.camera.position.set(0, 0, 0)
  engine.scene.add(wall, near, other)
  try {
    for (let i = 0; i < 2; i++) {
      engine.step(i * 16)
      expect(pushed).toEqual(['wall flat', 'near relief', 'plain flat'])
      expect(swapped).toEqual(['wall'])
      expect(onlyFilters).toBe(true)
    }
    baked = true
    drawn = [page, near]
    engine.step(32)
    // On the move, one that has not been far yet has to be further away.
    drawn = [page, part]
    for (let i = 3; i < 5; i++) {
      engine.camera.position.x++
      engine.step(i * 16)
      expect(pushed).toEqual(['page flat', 'part relief'])
      expect(swapped).toEqual(['page'])
    }
    engine.step(80)
    expect(pushed).toEqual(['page flat', 'part flat'])
    expect([wall, near, page, part].every((mesh) => mesh.material === relief)).toBe(true)
  } finally {
    await engine.dispose()
  }
})
