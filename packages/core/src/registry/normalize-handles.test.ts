import { afterEach, beforeEach, expect, test } from 'bun:test'
import { z } from 'zod'
import type { HandleDescriptor } from './handles'
import type { LegacyHandleDescriptor } from './legacy-handles'
import { normalizeHandleList } from './normalize-handles'
import { loadPlugin, nodeRegistry, registerNode } from './registry'
import { createSceneApi, type SceneStoreLike } from './scene-api'
import type { AnyNodeDefinition } from './types'

let restore: () => void
beforeEach(() => {
  restore = nodeRegistry._snapshot()
})
afterEach(() => restore())

const placement = { position: () => [1, 2, 3] as const }
const apply = (_node: unknown, value: unknown) => ({ value })
const declarations: LegacyHandleDescriptor[] = [
  {
    kind: 'linear-resize',
    axis: 'y',
    currentValue: () => 2,
    apply,
    placement,
    overrideTarget: () => 'other' as never,
  },
  { kind: 'radial-resize', axis: 'x', currentValue: () => 2, apply, placement },
  {
    kind: 'corner-radius',
    corner: [1, -1],
    width: () => 4,
    height: () => 2,
    currentValue: () => 0.2,
    max: 1,
    apply,
  },
  { kind: 'arc-resize', axis: 'angular', apply, placement },
  { kind: 'endpoint-move', endpoint: 'end', apply, placement },
  { kind: 'translate', apply, placement },
  { kind: 'tap-action', onActivate: () => {}, placement },
  { kind: 'latch', group: 'detail', placement },
]
const kinds = ['extent', 'extent', 'extent', 'angle', 'point', 'point', 'action', 'action']
const definition = (handles: AnyNodeDefinition['handles']): AnyNodeDefinition => ({
  kind: 'v1-handle-fixture',
  schemaVersion: 1,
  schema: z.object({ type: z.literal('v1-handle-fixture') }),
  defaults: () => ({}),
  category: 'utility',
  capabilities: {},
  handles,
})

for (const dynamic of [false, true]) {
  test(`v1 ${dynamic ? 'dynamic' : 'static'} declarations enter the registry as four canonical kinds`, () => {
    registerNode(definition(dynamic ? () => declarations : declarations))
    const registered = nodeRegistry.get('v1-handle-fixture')!.handles!
    const handles = typeof registered === 'function' ? registered({}) : registered
    expect(handles.map((handle) => handle.kind)).toEqual(kinds)
    expect(handles[0]).toMatchObject({ axis: 'y', target: expect.any(Function) })
    expect(handles[1]).toMatchObject({ anchor: 'min' })
    expect(handles[2]).toMatchObject({ shape: 'radius', corner: [1, -1] })
    expect(handles[4]).toMatchObject({ endpoint: 'end' })
    expect(handles[7]).toMatchObject({ group: 'detail' })
    // The endpoint handle converts its point to world space (tested below).
    for (const handle of handles.filter((_, index) => index !== 4)) {
      if ('apply' in handle) expect(handle.apply({}, 7 as never, {} as never)).toEqual({ value: 7 })
    }
    if (typeof registered === 'function') expect(registered({})[0]).toBe(handles[0])
    expect(declarations[0]!.kind).toBe('linear-resize')
  })
}

test('plugin loading normalizes handles before notifying registry readers', async () => {
  await loadPlugin({ id: 'test:v1-handles', apiVersion: 1, nodes: [definition(declarations)] })
  const handles = nodeRegistry.get('v1-handle-fixture')!.handles as HandleDescriptor[]
  expect(handles.map((handle) => handle.kind)).toEqual(kinds)
})

test('a v1 endpoint handle still receives the world point a canonical point drag reaches', () => {
  let received: readonly number[] | null = null
  const [point] = normalizeHandleList([
    {
      kind: 'endpoint-move',
      endpoint: 'end',
      placement,
      apply: (_node: unknown, world: readonly [number, number, number]) => {
        received = world
        return {}
      },
    },
  ]) as Extract<HandleDescriptor, { kind: 'point' }>[]
  // The parent sits at (10, 0, 5), turned a quarter about +Y: local +X is world −Z.
  const parent = {
    id: 'building_parent',
    type: 'building',
    parentId: null,
    position: [10, 0, 5],
    rotation: [0, Math.PI / 2, 0],
  }
  const scene = createSceneApi({
    getState: () => ({ nodes: { [parent.id]: parent } }),
  } as unknown as SceneStoreLike)
  point!.apply({ parentId: parent.id }, [1, 0, 0], scene)
  expect(received![0]).toBeCloseTo(10)
  expect(received![2]).toBeCloseTo(4)
})
