import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  DoorNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  sceneRegistry,
} from '@pascal-app/core'
import { lod0Locked, registerCompiledFrameSync, registerVisualOwner } from '@pascal-app/viewer'
import { strFromU8, unzipSync } from 'fflate'
import * as THREE from 'three'
import { downloadModel, useModelDownload } from '../store/use-model-download'
import type { ExportTextureUtils } from './export-texture-utils'
import {
  exportDeadline,
  exportSceneToGlb,
  type GlbExport,
  serializePreparedSceneToGlb,
  untilAborted,
} from './glb-export'
import type { ModelExport } from './model-export'
import { exportSceneToUsdz } from './usdz-export'

// GLTFExporter's binary path runs through document.createElement('canvas'),
// canvas.toBlob and three FileReader reads (image bufferView, merged buffer,
// final GLB). Bun has none of those, so a minimal stand-in drives the exporter
// the way a browser does — including the failure the browser reports only via
// `result === null` inside `onloadend`.
type Globals = Record<string, unknown>
const globals = globalThis as unknown as Globals
const DOM_KEYS = ['document', 'FileReader', 'ImageData', 'HTMLCanvasElement'] as const
const previous = new Map<string, unknown>()

class FakeImageData {
  constructor(
    public data: Uint8ClampedArray,
    public width: number,
    public height: number,
  ) {}
}

class FakeCanvas {
  width = 0
  height = 0
  private pixels: Uint8ClampedArray | null = null

  getContext() {
    return {
      translate: () => {},
      scale: () => {},
      drawImage: () => {},
      fillRect: () => {},
      createImageData: (width: number, height: number) =>
        new FakeImageData(new Uint8ClampedArray(width * height * 4), width, height),
      putImageData: (image: FakeImageData) => {
        this.pixels = new Uint8ClampedArray(image.data)
      },
      getImageData: (_x: number, _y: number, width: number, height: number) =>
        new FakeImageData(this.pixels ?? new Uint8ClampedArray(width * height * 4), width, height),
    }
  }

  toBlob(callback: (blob: Blob) => void, mimeType: string) {
    callback(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mimeType }))
  }
}

type FileReaderBehaviour = {
  reads: number
  /** 1-based index of the read whose result is `null`, as after a failed read. */
  failAt: number
}

function installExporterDom(behaviour: FileReaderBehaviour) {
  for (const key of DOM_KEYS) previous.set(key, globals[key])

  class FakeFileReader {
    result: ArrayBuffer | null = null
    onloadend: (() => void) | null = null
    readAsArrayBuffer(blob: Blob) {
      behaviour.reads += 1
      const read = behaviour.reads
      void blob.arrayBuffer().then((buffer) => {
        this.result = read === behaviour.failAt ? null : buffer
        // Browsers report an exception thrown inside the event handler to
        // window.onerror; it never reaches the exporter's promise chain.
        try {
          this.onloadend?.()
        } catch {}
      })
    }
  }

  globals.ImageData = FakeImageData
  globals.HTMLCanvasElement = FakeCanvas
  globals.FileReader = FakeFileReader
  globals.document = {
    createElement: (tagName: string) => {
      if (tagName !== 'canvas') throw new Error(`Unexpected element request: ${tagName}`)
      return new FakeCanvas()
    },
  }
}

afterEach(() => {
  for (const key of DOM_KEYS) globals[key] = previous.get(key)
})

function texturedRoot(texture: THREE.Texture): THREE.Group {
  const root = new THREE.Group()
  root.add(
    new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ map: texture }),
    ),
  )
  return root
}

function texturedScene(texture: THREE.Texture): GlbExport {
  return { scene: texturedRoot(texture), animations: [], warnings: [], dispose: () => {} }
}

function readableTexture(): THREE.DataTexture {
  const texture = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1)
  texture.needsUpdate = true
  return texture
}

function passthroughUtils(): ExportTextureUtils & { calls: THREE.Texture[] } {
  const calls: THREE.Texture[] = []
  return {
    calls,
    decompress: async (texture) => {
      calls.push(texture)
      return readableTexture()
    },
    dispose: async () => {},
  }
}

const GLB_MAGIC = 0x46546c67

describe('serializePreparedSceneToGlb', () => {
  test('resolves a binary glTF and routes compressed textures through the shared decompressor', async () => {
    installExporterDom({ reads: 0, failAt: Number.POSITIVE_INFINITY })
    const compressed = new THREE.CompressedTexture([], 2, 2)
    compressed.name = 'Color_ktx2'
    const textureUtils = passthroughUtils()

    const glb = await serializePreparedSceneToGlb(texturedScene(compressed), { textureUtils })

    expect(glb).toBeInstanceOf(ArrayBuffer)
    expect(new DataView(glb).getUint32(0, true)).toBe(GLB_MAGIC)
    expect(new DataView(glb).getUint32(8, true)).toBe(glb.byteLength)
    expect(textureUtils.calls.map((texture) => texture.name)).toEqual(['Color_ktx2'])
  })

  test('rejects instead of resolving null when the final GLB read fails', async () => {
    installExporterDom({ reads: 0, failAt: 3 })

    await expect(
      serializePreparedSceneToGlb(texturedScene(readableTexture()), {
        textureUtils: passthroughUtils(),
      }),
    ).rejects.toThrow('GLB export produced no data')
  })
})

describe('exportDeadline', () => {
  test('ends a promise that never settles, and names the format and the wait', async () => {
    const pending = new Promise<never>(() => {})
    await expect(untilAborted(pending, exportDeadline('USDZ', 10).signal)).rejects.toThrow(
      /USDZ export timed out after \d+ s/,
    )
  })

  test('passes a settled value through, with a signal or without', async () => {
    const { signal, clear } = exportDeadline('GLB')
    await expect(untilAborted(Promise.resolve(7), signal)).resolves.toBe(7)
    await expect(untilAborted(Promise.resolve(7))).resolves.toBe(7)
    clear()
  })
})

describe('exportSceneToGlb', () => {
  afterEach(() => {
    sceneRegistry.clear()
  })

  function metadataFixture(metadata: Record<string, unknown>) {
    const level = LevelNode.parse({ id: 'level_export', metadata })
    const object = new THREE.Group()
    object.userData.metadata = { runtimeOnly: true }
    object.userData.editorCache = true
    object.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()))
    const root = new THREE.Group()
    root.add(object)
    sceneRegistry.nodes.set(level.id, object)
    return { level, object, root, nodes: { [level.id]: level } }
  }

  function readGlbNodes(glb: ArrayBuffer): { name?: string; extras?: Record<string, unknown> }[] {
    const header = new DataView(glb)
    expect(header.getUint32(0, true)).toBe(GLB_MAGIC)
    expect(header.getUint32(16, true)).toBe(0x4e4f534a)
    const jsonChunk = new Uint8Array(glb, 20, header.getUint32(12, true))
    return JSON.parse(new TextDecoder().decode(jsonChunk)).nodes
  }

  test('omits custom metadata by default and strips runtime userData', async () => {
    installExporterDom({ reads: 0, failAt: Number.POSITIVE_INFINITY })
    const { level, root, nodes } = metadataFixture({ myCustomField: 'some value' })
    const glb = await exportSceneToGlb(root, nodes, { textureUtils: passthroughUtils() })
    const extras = readGlbNodes(glb).find((node) => node.name === level.id)?.extras

    expect(extras).toMatchObject({ pascalId: level.id, kind: 'level' })
    expect(extras).not.toHaveProperty('metadata')
    expect(extras).not.toHaveProperty('editorCache')
  })

  test('a published plant is one in the file, whatever it is called', async () => {
    installExporterDom({ reads: 0, failAt: Number.POSITIVE_INFINITY })
    const restore = nodeRegistry._snapshot()
    const baseItem = nodeRegistry.get('item')
    try {
      nodeRegistry._register({
        ...(baseItem ?? {
          kind: 'item',
          schemaVersion: 1,
          schema: ItemNode,
          category: 'furnish',
          defaults: () => ({}) as never,
          capabilities: {},
        }),
        extensions: {
          ...baseItem?.extensions,
          'pascal:viewer': {
            ...(baseItem?.extensions?.['pascal:viewer'] as Record<string, unknown> | undefined),
            thingLabels: (node: AnyNode) => {
              const { asset } = node as ItemNode
              return { names: [asset?.name, node.name], category: asset?.category }
            },
          },
        },
      } as AnyNodeDefinition)
      const { object, root } = metadataFixture({})
      const asset = { id: 'plant', name: 'Indoor Plant', category: 'furniture', thumbnail: '' }
      const plant = ItemNode.parse({
        id: 'item_plant',
        name: 'Corner 01',
        asset: { ...asset, src: 'https://example.com/plant.glb', dimensions: [1, 1, 1] },
      })
      sceneRegistry.nodes.clear()
      sceneRegistry.nodes.set(plant.id, object)
      const nodes = { [plant.id]: plant }
      const glb = await exportSceneToGlb(root, nodes, { textureUtils: passthroughUtils() })
      const extras = readGlbNodes(glb).find((node) => node.name === plant.id)?.extras

      expect(extras).toMatchObject({ kind: 'item', label: 'Corner 01', foliage: true })
    } finally {
      restore()
    }
  })

  test('exports authored metadata under GLB node extras when explicitly enabled', async () => {
    installExporterDom({ reads: 0, failAt: Number.POSITIVE_INFINITY })
    const metadata = { myCustomField: { label: 'lobby', values: [0, false, null] }, kind: 'custom' }
    const { level, object, root, nodes } = metadataFixture(metadata)
    const glb = await exportSceneToGlb(root, nodes, {
      includeNodeMetadata: true,
      textureUtils: passthroughUtils(),
    })
    const extras = readGlbNodes(glb).find((node) => node.name === level.id)?.extras

    expect(extras).toMatchObject({ pascalId: level.id, kind: 'level' })
    expect(extras?.metadata).toEqual(metadata)
    expect(extras).not.toHaveProperty('editorCache')
    expect(object.userData.metadata).toEqual({ runtimeOnly: true })
    expect(level.metadata).toEqual(metadata)
  })

  test('retains metadata for a successful retry, then omits it from the next download', async () => {
    installExporterDom({ reads: 0, failAt: Number.POSITIVE_INFINITY })
    const metadata = { room: 'lobby' }
    const { level, root, nodes } = metadataFixture(metadata)
    const exportModel: ModelExport = async (_format, options) => ({
      blob: new Blob([
        await exportSceneToGlb(root, nodes, { ...options, textureUtils: passthroughUtils() }),
      ]),
      filename: 'test.glb',
    })
    const readMetadata = async (artifact: Awaited<ReturnType<ModelExport>>) => {
      if (!artifact) throw new Error('Expected an exported GLB')
      const exportedNodes = readGlbNodes(await artifact.blob.arrayBuffer())
      return exportedNodes.find((node) => node.name === level.id)?.extras?.metadata
    }

    try {
      useModelDownload.getState().setIncludeNodeMetadata(true)
      await expect(
        downloadModel(
          async () => {
            throw new Error('Download failed')
          },
          'glb',
          {},
        ),
      ).rejects.toThrow('Download failed')
      const retry = await downloadModel(exportModel, 'glb', { onlyVisible: true })
      expect(await readMetadata(retry)).toEqual(metadata)
      const next = await downloadModel(exportModel, 'glb', { projectName: 'Example' })
      expect(await readMetadata(next)).toBeUndefined()
    } finally {
      useModelDownload.setState({ includeNodeMetadata: false })
    }
  })

  test('reports non-JSON metadata instead of silently dropping identity extras', async () => {
    installExporterDom({ reads: 0, failAt: Number.POSITIVE_INFINITY })
    const { level, root, nodes } = metadataFixture({ unsupportedValue: 1n })

    await expect(
      exportSceneToGlb(root, nodes, {
        includeNodeMetadata: true,
        textureUtils: passthroughUtils(),
      }),
    ).rejects.toThrow(`GLB export cannot encode metadata for node "${level.id}" as JSON.`)
  })

  test('rejects at the deadline when a FileReader inside GLTFExporter fails silently', async () => {
    // The image bufferView read is the first one; a null result throws inside
    // onloadend, so GLTFExporter's pending list never drains.
    installExporterDom({ reads: 0, failAt: 1 })

    await expect(
      exportSceneToGlb(
        texturedRoot(readableTexture()),
        {},
        {
          textureUtils: passthroughUtils(),
          signal: exportDeadline('GLB', 50).signal,
        },
      ),
    ).rejects.toThrow('GLB export timed out')
  })

  test('exports a live scene through a caller-owned decompressor without disposing it', async () => {
    installExporterDom({ reads: 0, failAt: Number.POSITIVE_INFINITY })
    const root = new THREE.Group()
    root.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshStandardMaterial({ map: readableTexture() }),
      ),
    )
    const textureUtils = passthroughUtils()
    let disposals = 0
    textureUtils.dispose = async () => {
      disposals += 1
    }

    const glb = await exportSceneToGlb(root, {}, { textureUtils })

    expect(new DataView(glb).getUint32(0, true)).toBe(GLB_MAGIC)
    expect(disposals).toBe(0)
  })

  test('rejects at the deadline when a plugin bake hook never settles', async () => {
    installExporterDom({ reads: 0, failAt: Number.POSITIVE_INFINITY })
    const restoreRegistry = nodeRegistry._snapshot()
    try {
      const kind = 'test:bake-never-settles'
      registerNode({
        kind,
        schemaVersion: 1,
        schema: DoorNode,
        category: 'furnish',
        defaults: () => ({}) as never,
        capabilities: {},
        bake: 'replace',
        bakeGeometryAsync: () => new Promise<THREE.Object3D>(() => {}),
      } as AnyNodeDefinition)
      const source = new THREE.Group()
      source.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()))
      const root = new THREE.Group()
      root.add(source)
      sceneRegistry.nodes.set('stuck_1', source)
      const nodes = {
        stuck_1: { id: 'stuck_1', type: kind, visible: true },
      } as unknown as Record<string, AnyNode>

      await expect(
        exportSceneToGlb(root, nodes, {
          textureUtils: passthroughUtils(),
          signal: exportDeadline('GLB', 50).signal,
        }),
      ).rejects.toThrow('GLB export timed out')
    } finally {
      restoreRegistry()
    }
  })

  test('preparation and serialisation share one decompressor', async () => {
    installExporterDom({ reads: 0, failAt: Number.POSITIVE_INFINITY })
    const map = new THREE.CompressedTexture([], 2, 2)
    map.name = 'Color_ktx2'
    const normalMap = new THREE.CompressedTexture([], 2, 2)
    normalMap.name = 'NormalGL_ktx2'
    const material = new THREE.MeshStandardMaterial({ map, normalMap })
    // A non-unit normalScale forces the preparation pass to bake (and so
    // decompress) the normal map before the exporter ever sees it.
    material.normalScale.set(0.5, 0.5)
    const root = new THREE.Group()
    root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material))
    const textureUtils = passthroughUtils()

    const glb = await exportSceneToGlb(root, {}, { textureUtils })

    expect(new DataView(glb).getUint32(0, true)).toBe(GLB_MAGIC)
    expect(textureUtils.calls.map((texture) => texture.name).sort()).toEqual([
      'Color_ktx2',
      'NormalGL_ktx2',
    ])
  })
})

test.each(['glb', 'usdz'] as const)(
  'serialized %s contains the canonical item after a deferred tier switch',
  async (format) => {
    installExporterDom({ reads: 0, failAt: -1 })
    const group = new THREE.Group(),
      mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())
    mesh.name = 'ProxyShape'
    group.add(mesh)
    const gate = Promise.withResolvers<void>()
    const remove = registerVisualOwner(async () => {
      await gate.promise
      mesh.name = 'CanonicalShape'
    })
    try {
      const job = format === 'glb' ? exportSceneToGlb(group, {}) : exportSceneToUsdz(group, {})
      gate.resolve()
      const bytes = await job
      const contents =
        bytes instanceof ArrayBuffer
          ? new TextDecoder().decode(
              new Uint8Array(bytes, 20, new DataView(bytes).getUint32(12, true)),
            )
          : Object.values(unzipSync(bytes))
              .map((chunk) => strFromU8(chunk))
              .join(' ')
      expect(contents).toContain('CanonicalShape')
      expect(contents).not.toContain('ProxyShape')
    } finally {
      remove()
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  },
)

test.each(['glb', 'usdz'] as const)(
  'timed-out %s export releases its LOD0 lock even while a visual owner stays pending',
  async (format) => {
    installExporterDom({ reads: 0, failAt: -1 })
    const group = new THREE.Group()
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())
    group.add(mesh)
    const pending = Promise.withResolvers<void>()
    const remove = registerVisualOwner(() => pending.promise)
    try {
      const { signal } = exportDeadline(format.toUpperCase(), 10)
      const exportPromise =
        format === 'glb'
          ? exportSceneToGlb(group, {}, { signal })
          : exportSceneToUsdz(group, {}, { signal })
      await expect(exportPromise).rejects.toThrow(`${format.toUpperCase()} export timed out`)
      expect(lod0Locked()).toBe(false)
    } finally {
      pending.resolve()
      remove()
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  },
)

test.each(['glb', 'usdz'] as const)(
  'timed-out %s export releases its LOD0 lock while compiled frames stay pending',
  async (format) => {
    installExporterDom({ reads: 0, failAt: -1 })
    const group = new THREE.Group()
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())
    group.add(mesh)
    const pendingFrame = Promise.withResolvers<void>()
    const stopFrames = registerCompiledFrameSync({
      sync() {},
      settle: () => pendingFrame.promise,
      pending: () => 1,
    })
    try {
      const { signal } = exportDeadline(format.toUpperCase(), 10)
      const exportPromise =
        format === 'glb'
          ? exportSceneToGlb(group, {}, { signal })
          : exportSceneToUsdz(group, {}, { signal })
      await expect(exportPromise).rejects.toThrow(`${format.toUpperCase()} export timed out`)
      expect(lod0Locked()).toBe(false)
    } finally {
      pendingFrame.resolve()
      stopFrames()
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  },
)
