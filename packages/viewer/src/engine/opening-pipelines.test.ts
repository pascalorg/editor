import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { nodeRegistry, sceneRegistry, useInteractive } from '@pascal-app/core'
import { BoxGeometry, type Material, Matrix4, type Mesh } from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { viewerRenderResources } from '../components/viewer/viewer-render-resources'
import * as backgroundPipelines from '../lib/background-pipelines'
import { drawSignature } from '../lib/daylight/prewarm-proxy'
import { compiledWorld } from './__tests__/compiled-world'
import { recordedBrowser, recordedEngine } from './__tests__/recorded-engine'
import { closeWorlds } from './__tests__/transversal-world'
import type { CompilerPrimitive } from './compiler/types'
import { OpeningPipelines } from './opening-pipelines'
import { RestAhead } from './rest-ahead'
import { resetViewMotion, updateViewMotion } from './view-motion'

const swung = new Matrix4().makeRotationY(0.4)
const swinging = (id: string) =>
  useInteractive.setState({ doorAnimations: { [id]: { to: 1 } } } as never)

let restoreKinds = () => {}
beforeEach(() => {
  recordedBrowser.install()
  restoreKinds = nodeRegistry._snapshot()
  nodeRegistry._register({
    kind: 'door',
    elementBase: true,
    schemaVersion: 3,
    capabilities: {},
    extensions: { 'pascal:viewer': { opens: true } },
  } as never)
})
afterEach(() => {
  restoreKinds()
  closeWorlds()
  resetViewMotion()
  recordedBrowser.restore()
  sceneRegistry.clear()
  useInteractive.setState({ doorAnimations: {} })
})

test('no frame of a door that swings waits for a pipeline', async () => {
  const { engine, drawn, compiled, waited } = await recordedEngine()
  const { compiler } = engine
  engine.connectRenderResources(viewerRenderResources)
  const revision = { epoch: 'test', sequence: 1 }
  const box = new BoxGeometry()
  const part = (nodeId: string, partId: string, material: Material, parentId?: string) => {
    const { position, normal, uv } = box.attributes
    return {
      key: `${nodeId}/${partId}`,
      address: nodeId,
      nodeId,
      nodeType: 'door',
      storeyId: 'level',
      part: {
        partId,
        parentId,
        materialSlot: partId,
        positions: position!.array,
        normals: normal!.array,
        uvs: uv!.array,
        indices: box.index!.array,
        bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
      },
      geometryHash: 'box',
      material,
      matrix: new Matrix4(),
      frame: new Matrix4(),
    } as unknown as CompilerPrimitive
  }
  const wood = new MeshStandardNodeMaterial()
  const glass = new MeshStandardNodeMaterial({ transparent: true, opacity: 0.5 })
  try {
    sceneRegistry.byType.door!.add('door')
    compiler.expectRevision(revision)
    compiler.apply({
      revision,
      upsert: [
        part('door', 'frame', wood),
        part('door', 'panel', wood, 'leaf'),
        part('door', 'pane', glass, 'leaf'),
      ],
    })
    for (let i = 0; i < 12; i++) {
      drawn()
      await compiled()
    }
    const atRest = drawn()
    expect(atRest).toBeGreaterThan(0)

    waited.length = 0
    swinging('door')
    compiler.previewGroup('door', 'leaf', swung, true)
    engine.requestFrame()
    // The leaf never blinks for it: its two parts are drawn, and the rest of their page.
    expect(drawn()).toBeGreaterThanOrEqual(atRest)
    expect(waited).toEqual([])
  } finally {
    await engine.dispose()
  }
})

const kind = (mesh: Mesh) =>
  drawSignature({
    object: mesh,
    geometry: mesh.geometry,
    material: mesh.material as Material,
    mask: mesh.layers.mask,
  })

const onSubmit = (submitted: (mesh: Mesh) => void) =>
  spyOn(backgroundPipelines, 'buildPipelinesAhead').mockImplementation(((
    _: unknown,
    objects: Set<Mesh>,
    render: () => unknown,
    submit: () => () => void,
  ) => {
    expect(objects.size).toBe(1)
    const withdraw = submit()
    for (const mesh of objects) submitted(mesh)
    withdraw()
    return render()
  }) as never)

test('the view at rest submits every kind of draw that a swing and a landing add to a walk', () => {
  const t = compiledWorld()
  const ids = [...t.compiler.identity.nodes.keys()].filter((id) => id.startsWith('door'))
  const submitted = new Set<string>()
  const build = onSubmit((mesh) => {
    submitted.add(kind(mesh))
    // After all that the frame draws: before it, the picture lost its opaque pages for two frames.
    expect(t.scene.children.at(-1)!.renderOrder).toBe(Number.MAX_SAFE_INTEGER)
  })
  let asked = 0
  const openings = new OpeningPipelines(() => asked++)
  const rest = () => {
    asked = 0
    const ahead = openings.atRest(t.compiler, t.camera, { ids, swinging: false })
    ahead?.render({}, t.scene, () => {})
    return asked > 0
  }
  /** The compiler's own draws of a frame. The bake replaces those of a view at rest. */
  const live = () =>
    new Set(
      t.frame().drawn.filter(({ userData }) => userData.compilerPage && !userData.crossStorey),
    )
  try {
    t.settle()
    const before = live()
    const children = [...t.scene.children]
    let frames = 0
    while (rest()) expect(++frames).toBeLessThan(40)
    expect(t.scene.children).toEqual(children)

    const added = () => [...live()].filter((mesh) => !before.has(mesh))
    // The frames of the swing have better to do.
    expect(openings.atRest(t.compiler, t.camera, { ids, swinging: true })).toBeNull()
    t.compiler.previewGroup('door_1_0', 'leaf', swung, true)
    const swing = added()
    expect(swing.length).toBeGreaterThan(0)
    for (const mesh of swing) expect(submitted).toContain(kind(mesh))

    t.compiler.previewGroup('door_1_0', 'leaf', null)
    t.publish(
      t.door(1, 0).map((entry) =>
        entry.part.parentId
          ? {
              ...entry,
              matrix: entry.matrix.clone().multiply(swung),
              geometryHash: `${entry.key}+`,
            }
          : entry,
      ),
    )
    const landing = added()
    expect(landing.length).toBeGreaterThan(0)
    for (const mesh of landing) expect(submitted).toContain(kind(mesh))

    // New pages are new sources, and the same ones have other shaders from another place.
    const goesOverThemOnce = () => {
      for (let left = frames; left > 0; left--) expect(rest()).toBe(true)
      expect(rest()).toBe(false)
    }
    goesOverThemOnce()
    openings.moved()
    goesOverThemOnce()
  } finally {
    openings.dispose()
    build.mockRestore()
  }
})

test('the door one stops at has its turn before the others', () => {
  const t = compiledWorld()
  const ids = [...t.compiler.identity.nodes.keys()].filter((id) => id.startsWith('door'))
  const red = new MeshStandardNodeMaterial()
  const [redDoor] = t.door(0, 1)
  const [otherDoor] = t.door(0, 0)
  t.publish(t.door(0, 1).map((entry) => ({ ...entry, material: red })))
  const turns: boolean[] = []
  const build = onSubmit(({ material }) => turns.push(material === red))
  const openings = new OpeningPipelines(() => {})
  const stopAt = ({ matrix }: CompilerPrimitive) => {
    openings.moved()
    t.camera.matrixWorld.copyPosition(matrix)
    openings.atRest(t.compiler, t.camera, { ids, swinging: false })?.render({}, t.scene, () => {})
    return turns.at(-1)
  }
  try {
    expect(stopAt(redDoor!)).toBe(true)
    expect(stopAt(otherDoor!)).toBe(false)
    expect(stopAt(redDoor!)).toBe(true)
  } finally {
    openings.dispose()
    build.mockRestore()
  }
})

test('a view that stops has a frame to prepare in, though a held camera trembles', () => {
  const t = compiledWorld()
  const ids = [...t.compiler.identity.nodes.keys()].filter((id) => id.startsWith('door'))
  let asked = 0
  const rest = new RestAhead(() => asked++)
  const frame = (step: number) => {
    asked = 0
    t.camera.position.x += step
    updateViewMotion(t.camera)
    return rest.ahead(null, { ids, swinging: false }, t.compiler, t.camera)
  }
  try {
    frame(0)
    expect(frame(1)).toBeNull()
    let still = 0
    do {
      // Nothing else keeps the loop going.
      expect(asked).toBeGreaterThan(0)
      expect(++still).toBeLessThan(4)
    } while (!frame(1e-7))
  } finally {
    rest.dispose()
  }
})
