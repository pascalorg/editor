import { expect, spyOn, test } from 'bun:test'
import { ElementNode, emitter, sceneRegistry, useScene } from '@pascal-app/core'
import * as viewer from '@pascal-app/viewer'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import { Box3, BoxGeometry, Group, Matrix4, Mesh, MeshStandardMaterial, Scene } from 'three'
import {
  preparePortableSceneFromViewer,
  prepareSceneForExport,
  prepareSceneForExportAsync,
  waitForExportGeometry,
} from './glb-export'

test.each(['sync', 'async'] as const)(
  '%s export/bake contains compiled placements exactly once with semantic identity',
  async (mode) => {
    const previous = useScene.getState()
    const node = ElementNode.parse({
      id: 'element_exported',
      containedIn: null,
      position: [3, 2, 0],
      bimClass: 'building-element-proxy',
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    })
    useScene.setState({ nodes: { [node.id]: node }, rootNodeIds: [node.id] })
    const source = new Group()
    source.name = 'scene-renderer'
    const compiler = new RenderCompiler(new Group())
    const scene = new Scene()
    scene.add(source, compiler.root)
    const geometry = new BoxGeometry()
    const material = new MeshStandardMaterial()
    const revision = { epoch: 'export', sequence: 1 }
    compiler.connectRegistry(sceneRegistry)
    compiler.expectRevision(revision)
    try {
      compiler.apply({
        revision,
        upsert: [0, 4].map((x, i) => ({
          key: `${node.id}#${i}`,
          address: `${node.id}#${i}`,
          nodeId: node.id,
          storeyId: '',
          geometryHash: 'box',
          material,
          frame: new Matrix4().makeTranslation(3, 2, 0),
          matrix: new Matrix4().makeTranslation(3 + x, 2, 0),
          part: {
            partId: 'body',
            materialSlot: 'body',
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
            positions: geometry.attributes.position!.array as Float32Array,
            normals: geometry.attributes.normal!.array as Float32Array,
            indices: geometry.index!.array as Uint16Array,
          },
        })),
      })
      const expected = new Box3()
      expected.min.set(2.5, 1.5, -0.5)
      expected.max.set(7.5, 2.5, 0.5)
      expect(compiler.standIns.get(node.id)!.children).toHaveLength(0)
      const exported =
        mode === 'sync'
          ? prepareSceneForExport(source, useScene.getState().nodes)
          : await prepareSceneForExportAsync(source, useScene.getState().nodes, {
              purpose: 'viewer',
            })
      try {
        const meshes: Mesh[] = []
        exported.scene.traverse((object) => {
          if (object instanceof Mesh && object.geometry.getAttribute('position'))
            meshes.push(object)
        })
        expect(meshes).toHaveLength(2)
        const actual = new Box3().setFromObject(exported.scene)
        expect(actual.min.toArray()).toEqual(expected.min.toArray())
        expect(actual.max.toArray()).toEqual(expected.max.toArray())
        expect(exported.scene.getObjectByName(node.id)?.userData.pascalId).toBe(node.id)
      } finally {
        exported.dispose()
      }
      expect(compiler.outline(node.id)[0]!.geometry.getAttribute('position').count).toBeGreaterThan(
        0,
      )
    } finally {
      compiler.clear()
      geometry.dispose()
      material.dispose()
      useScene.setState(previous, true)
    }
  },
)

test.each(['async', 'portable', 'geometry-wait'] as const)(
  '%s export waits for all compiler publications',
  async (mode) => {
    let pending = 3
    const source = new Group()
    const stop = mockCompilation({
      pending: () => pending,
      sync: () => {
        expect(pending).toBe(0)
      },
      settle: async () => {
        while (pending) {
          await Promise.resolve()
          source.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial()))
          pending--
        }
      },
    })
    try {
      if (mode === 'geometry-wait') await waitForExportGeometry({}, {}, 1)
      else {
        const exported = await (mode === 'async'
          ? prepareSceneForExportAsync
          : preparePortableSceneFromViewer)(source, {})
        expect(exported.scene.children).toHaveLength(3)
        exported.dispose()
      }
      expect(pending).toBe(0)
    } finally {
      stop()
    }
  },
)

test('a synchronous export refuses an unfinished compiler scene', () => {
  const stop = mockCompilation({ pending: () => 1, sync() {}, settle: async () => {} })
  try {
    expect(() => prepareSceneForExport(new Group(), {})).toThrow('compilation must finish')
  } finally {
    stop()
  }
})

function mockCompilation(frames: { pending(): number; sync(): void; settle(): Promise<void> }) {
  const pending = spyOn(viewer, 'pendingCompiledFrameCount').mockImplementation(frames.pending)
  const settle = spyOn(viewer, 'settleCompiledFrames').mockImplementation(async () => {
    await frames.settle()
    frames.sync()
  })
  return () => {
    pending.mockRestore()
    settle.mockRestore()
  }
}

test.each(['glb', 'usdz'] as const)(
  '%s snapshots the committed LOD0 after a pending upload',
  async (format) => {
    const parent = new Group(),
      mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
    mesh.name = 'far'
    parent.add(mesh)
    const gate = Promise.withResolvers<void>()
    const remove = viewer.registerVisualOwner(async () => {
      await gate.promise
      mesh.name = 'near'
    })
    try {
      const snapshot = preparePortableSceneFromViewer(parent, {}, {}, format)
      expect(viewer.lod0Locked()).toBe(true)
      gate.resolve()
      const result = await snapshot
      try {
        expect(result.scene.getObjectByName('near')).toBeDefined()
        expect(result.scene.getObjectByName('far')).toBeUndefined()
      } finally {
        result.dispose()
      }
      expect(viewer.lod0Locked()).toBe(false)
    } finally {
      remove()
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  },
)

test.each(['glb', 'usdz'] as const)(
  '%s ends its capture and its lock when a capture listener throws, and exports cleanly after',
  async (format) => {
    const parent = new Group(),
      mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
    parent.add(mesh)
    // A capture counted the way the batch and instance owners count theirs.
    let captures = 0
    const count = () => {
      captures++
    }
    const uncount = () => {
      captures--
    }
    const failure = new Error('capture listener failed')
    const thrower = () => {
      throw failure
    }
    emitter.on('thumbnail:before-capture', count)
    emitter.on('thumbnail:before-capture', thrower)
    emitter.on('thumbnail:after-capture', uncount)
    try {
      let thrown: unknown
      try {
        await preparePortableSceneFromViewer(parent, {}, {}, format)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBe(failure)
      expect(captures).toBe(0)
      expect(viewer.lod0Locked()).toBe(false)

      emitter.off('thumbnail:before-capture', thrower)
      const result = await preparePortableSceneFromViewer(parent, {}, {}, format)
      try {
        expect(result.scene.children).toHaveLength(1)
      } finally {
        result.dispose()
      }
      expect(captures).toBe(0)
      expect(viewer.lod0Locked()).toBe(false)
    } finally {
      emitter.off('thumbnail:before-capture', count)
      emitter.off('thumbnail:before-capture', thrower)
      emitter.off('thumbnail:after-capture', uncount)
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  },
)

test.each(['glb', 'usdz'] as const)(
  '%s ends its capture and its lock when restoring levels throws, and exports cleanly after',
  async (format) => {
    const parent = new Group(),
      mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
    parent.add(mesh)
    let before = 0
    let after = 0
    // Settling syncs before the capture opens: inside it, the snap syncs first and the restore second.
    let syncs = 0
    const failure = new Error('level restore failed')
    const open = () => {
      before++
      syncs = 0
    }
    const close = () => {
      after++
    }
    const stop = viewer.registerCompiledFrameSync({
      pending: () => 0,
      settle: async () => {},
      sync() {
        if (++syncs === 2) throw failure
      },
    })
    emitter.on('thumbnail:before-capture', open)
    emitter.on('thumbnail:after-capture', close)
    try {
      let thrown: unknown
      try {
        await preparePortableSceneFromViewer(parent, {}, {}, format)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBe(failure)
      expect([before, after]).toEqual([1, 1])
      expect(viewer.lod0Locked()).toBe(false)

      stop()
      const result = await preparePortableSceneFromViewer(parent, {}, {}, format)
      try {
        expect(result.scene.children).toHaveLength(1)
      } finally {
        result.dispose()
      }
      expect([before, after]).toEqual([2, 2])
      expect(viewer.lod0Locked()).toBe(false)
    } finally {
      stop()
      emitter.off('thumbnail:before-capture', open)
      emitter.off('thumbnail:after-capture', close)
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  },
)
