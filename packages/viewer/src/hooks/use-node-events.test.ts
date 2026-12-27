import { expect, test } from 'bun:test'
import { emitter, nodeRegistry, registerNode, sceneRegistry } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial, Raycaster, Vector3 } from 'three'
import { RenderCompiler } from '../engine/compiler/render-compiler'
import useViewer from '../store/use-viewer'
import { createNodeEventHandlers } from './use-node-events'

const box = new BoxGeometry(1, 1, 1)
const part: PlainMeshPart = {
  partId: 'box',
  materialSlot: 'body',
  positions: box.attributes.position!.array as Float32Array,
  normals: box.attributes.normal!.array as Float32Array,
  indices: box.index!.array as Uint16Array,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
}

test('a pointer over a compiled element reports its local point without materializing it', () => {
  const revision = { epoch: 'test', sequence: 1 }
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  compiler.root.position.set(5, 0, 0)
  const material = new MeshStandardMaterial()
  const received: { localPosition: number[] }[] = []
  const listen = (payload: { localPosition: number[] }) => received.push(payload)
  emitter.on('element:enter' as never, listen as never)
  try {
    compiler.apply({
      revision,
      upsert: [0, 1].map((row) => ({
        key: `element_hover#${row}/body`,
        address: `element_hover#${row}/body`,
        nodeId: 'element_hover',
        storeyId: 'level_hover',
        part,
        geometryHash: 'box',
        material,
        matrix: new Matrix4().makeTranslation(row * 2, 0, 0),
      })),
    })
    const standIn = compiler.standIns.get('element_hover')!
    standIn.position.set(1, 2, 3)
    standIn.updateMatrix()
    const handlers = createNodeEventHandlers(
      { id: 'element_hover', type: 'element' } as never,
      'element' as never,
    )
    const point = new Vector3(4, 4, 4)
    handlers.onPointerEnter({ object: standIn, point, stopPropagation() {} } as never)
    expect(standIn.children).toHaveLength(0)
    standIn.updateMatrixWorld(true)
    const expected = point.clone().applyMatrix4(standIn.matrixWorld.clone().invert())
    expect(received[0]!.localPosition).toEqual(expected.toArray())
  } finally {
    emitter.off('element:enter' as never, listen as never)
    compiler.clear()
    material.dispose()
  }
})

test('enter, move and leave on a picked placement refresh its frame without creating sibling proxies', () => {
  const revision = { epoch: 'test', sequence: 1 }
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  const material = new MeshStandardMaterial()
  const received: { localPosition: number[]; subId?: string; object?: unknown }[] = []
  const listen = (payload: (typeof received)[number]) => received.push(payload)
  for (const suffix of ['enter', 'move', 'leave'])
    emitter.on(`element:${suffix}` as never, listen as never)
  try {
    compiler.apply({
      revision,
      upsert: [0, 1, 2, 3, 4].map((row) => ({
        key: `element_hover#${row}/body`,
        address: `element_hover#${row}/body`,
        nodeId: 'element_hover',
        storeyId: 'level_hover',
        part,
        geometryHash: 'box',
        material,
        matrix: new Matrix4().makeTranslation(row * 2, 0, 0),
      })),
    })
    const storey = compiler.storeys.get('level_hover')!
    storey.matrixAutoUpdate = false
    storey.matrix.makeTranslation(0, 3, 0)
    const standIn = compiler.standIns.get('element_hover')!
    const hit = compiler.pick(new Raycaster(new Vector3(4, 3, 5), new Vector3(0, 0, -1)))[0]!
    expect(hit.object.parent).toBeNull()
    expect(standIn.children).toHaveLength(0)
    const handlers = createNodeEventHandlers(
      { id: 'element_hover', type: 'element' } as never,
      'element' as never,
    )
    for (const [index, handler] of [
      handlers.onPointerEnter,
      handlers.onPointerMove,
      handlers.onPointerLeave,
    ].entries()) {
      compiler.root.position.x = 5 + index
      storey.matrix.makeTranslation(0, 10 + index, 0)
      compiler.syncStandIn('element_hover', false)
      const point = new Vector3(9 + index, 10 + index, 0.5)
      handler({ ...hit, point, stopPropagation() {} } as never)
      expect(received.at(-1)).toMatchObject({
        localPosition: [0, 0, 0.5],
        subId: 'element_hover#2/body',
        object: hit.object,
      })
      expect(standIn.children).toHaveLength(0)
      expect([...compiler.identity.slots.values()].filter((slot) => slot.proxy)).toHaveLength(1)
    }
    expect(received).toHaveLength(3)
  } finally {
    for (const suffix of ['enter', 'move', 'leave'])
      emitter.off(`element:${suffix}` as never, listen as never)
    compiler.clear()
    material.dispose()
  }
})

test('a click on a selected node picks its part when the compiled mesh carries the node’s own address', () => {
  const restore = nodeRegistry._snapshot()
  registerNode({
    kind: 'pane-wall',
    schema: {},
    schemaVersion: 1,
    capabilities: {},
    subTarget: {
      at: (_node: unknown, [x]: number[]) => `pane_1#cell-${x! < 0 ? 0 : 1}`,
      valid: (_node: unknown, subId: string) => subId.includes('#cell-'),
    },
  } as never)
  const revision = { epoch: 'test', sequence: 1 }
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  const material = new MeshStandardMaterial()
  const parts: (string | undefined)[] = []
  const listen = (event: { part?: string }) => {
    parts.push(event.part)
    useViewer.getState().setSelection({ selectedIds: ['pane_1'] })
  }
  emitter.on('pane-wall:click' as never, listen as never)
  try {
    compiler.apply({
      revision,
      upsert: [
        {
          key: 'pane_1/body',
          address: 'pane_1',
          nodeId: 'pane_1',
          storeyId: 'level_pane',
          part,
          geometryHash: 'box',
          material,
          matrix: new Matrix4(),
        },
      ],
    })
    const handlers = createNodeEventHandlers(
      { id: 'pane_1', type: 'pane-wall' } as never,
      'pane-wall' as never,
    )
    useViewer.getState().setSelection({ selectedIds: [] })
    const click = (x: number) => {
      const hit = compiler.pick(new Raycaster(new Vector3(x, 0, 5), new Vector3(0, 0, -1)))[0]!
      handlers.onPointerUp({ ...hit, button: 0, stopPropagation() {} } as never)
    }
    click(0.2)
    // The pane itself: a part would open its fields and its handles instead.
    expect(useViewer.getState().selectedSubId).toBeNull()
    click(0.2)
    click(-0.2)
    expect(parts).toEqual([undefined, 'pane_1#cell-1', 'pane_1#cell-0'])
    expect(useViewer.getState().selectedSubId).toBe('pane_1#cell-0')
  } finally {
    emitter.off('pane-wall:click' as never, listen as never)
    useViewer.getState().setSelection({ selectedIds: [] })
    compiler.clear()
    material.dispose()
    restore()
  }
})

test('hidden items pass hover and clicks through to a visible opening', () => {
  const received: string[] = []
  const record = ({ node }: { node: { id: string } }) => {
    received.push(node.id)
  }
  emitter.on('node:enter', record)
  emitter.on('node:click', record)
  const hit = {
    button: 0,
    object: new Group(),
    point: new Vector3(),
    stopPropagation() {},
  } as never
  try {
    for (const type of ['item', 'window'] as const) {
      const handlers = createNodeEventHandlers(
        { id: type, type, visible: type === 'window' } as never,
        type,
      )
      handlers.onPointerEnter(hit)
      handlers.onPointerUp(hit)
    }
    expect(received).toEqual(['window', 'window'])
  } finally {
    emitter.off('node:enter', record)
    emitter.off('node:click', record)
  }
})
