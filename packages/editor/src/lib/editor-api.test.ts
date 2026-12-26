import { afterEach, beforeAll, expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeDefinition, nodeRegistry, registerNode } from '@pascal-app/core'
import { z } from 'zod'
import useInteractionScope from '../store/use-interaction-scope'
import { createEditorApi } from './editor-api'

const define = (kind: string, tools: string[]) =>
  nodeRegistry.has(kind) ||
  registerNode({
    kind,
    schemaVersion: 1,
    schema: z.object({ type: z.literal(kind) }) as never,
    category: 'structure',
    defaults: () => ({}),
    capabilities: {},
    affordanceTools: Object.fromEntries(
      tools.map((name) => [name, async () => ({ default: () => null })]),
    ),
    renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
  } as AnyNodeDefinition)

const node = (type: string) => ({ id: `${type}_1`, type }) as unknown as AnyNode

beforeAll(() => {
  define('own-reshape', ['endpoint', 'control-point', 'tangent'])
  define('no-reshape', [])
})
afterEach(() => useInteractionScope.getState().end())

test("a kind's own reshape tool starts from the older handle calls", () => {
  const api = createEditorApi()
  const scope = () => useInteractionScope.getState().scope
  const base = { kind: 'reshaping', nodeId: 'own-reshape_1', driver: 'tool' }
  api.engageEndpointMove(node('own-reshape'), 'end')
  expect(scope()).toEqual({ ...base, reshape: 'endpoint', endpoint: 'end' } as never)
  api.engageControlPointMove(node('own-reshape'), 2)
  expect(scope()).toEqual({ ...base, reshape: 'control-point', index: 2 } as never)
  api.engageTangentMove(node('own-reshape'), 1, 'in')
  expect(scope()).toEqual({ ...base, reshape: 'tangent', index: 1, side: 'in' } as never)
})

test('a kind without the tool is left alone: nothing would end the reshape', () => {
  createEditorApi().engageEndpointMove(node('no-reshape'), 'start')
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
})
