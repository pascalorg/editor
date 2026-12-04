import { expect, test } from 'bun:test'
import { ElementNode, sceneRegistry, useScene } from '@pascal-app/core'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import { Box3, BoxGeometry, Group, Matrix4, Mesh, MeshStandardMaterial, Scene } from 'three'
import { prepareSceneForExport, prepareSceneForExportAsync } from './glb-export'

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
      const expected = new Box3().setFromObject(sceneRegistry.nodes.get(node.id)!)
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
