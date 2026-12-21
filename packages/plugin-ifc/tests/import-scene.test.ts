import { describe, expect, it } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { subscribeSceneCommits, useScene } from '@pascal-app/core'
import type { PascalSceneGraph } from '@pascal-app/ifc-converter'
import { convertIfcToPascal } from '@pascal-app/ifc-converter'
import { commitIfcImport, createIfcImportOperations } from '../src/import-scene'

describe('createIfcImportOperations', () => {
  it('gives imported nodes fresh ids and keeps the hierarchy and cross references', () => {
    const graph = {
      rootNodeIds: ['site_1'],
      nodes: {
        site_1: { id: 'site_1', type: 'site', children: ['building_1'] },
        building_1: {
          id: 'building_1',
          type: 'building',
          parentId: 'site_1',
          children: ['level_1'],
        },
        level_1: { id: 'level_1', type: 'level', parentId: 'building_1', children: [] },
      },
    } as unknown as PascalSceneGraph

    const operations = createIfcImportOperations(graph, 'abc123')
    const [site, building, level] = operations

    expect(site?.node.id).toBe('site_1_imp_abc123')
    expect(site?.parentId).toBeUndefined()
    expect(building?.node.id).toBe('building_1_imp_abc123')
    expect(building?.parentId).toBe('site_1_imp_abc123')
    expect(site?.node).toMatchObject({ children: ['building_1_imp_abc123'] })
    expect(level?.parentId).toBe('building_1_imp_abc123')
  })

  it('keeps orphaned and unlisted nodes instead of silently dropping them', () => {
    const graph = {
      rootNodeIds: ['site_1'],
      nodes: {
        site_1: { id: 'site_1', type: 'site', children: [] },
        imported_1: { id: 'imported_1', type: 'imported-mesh', metadata: { sourceId: 'site_1' } },
      },
    } as unknown as PascalSceneGraph

    const operations = createIfcImportOperations(graph, 'token')
    expect(operations).toHaveLength(2)
    expect(operations[1]?.parentId).toBeUndefined()
    expect(operations[1]?.node.metadata).toMatchObject({ sourceId: 'site_1_imp_token' })
  })
})

it('can import the same IFC model twice with separate, complete hierarchies', async () => {
  const fixture = new URL('../../ifc-converter/tests/fixtures/beams.ifc', import.meta.url)
  const graph = await convertIfcToPascal(await Bun.file(fixture).bytes(), () => {}, {
    wasmPath: `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`,
  })
  const first = createIfcImportOperations(graph, 'first')
  const second = createIfcImportOperations(graph, 'second')
  expect(first.length).toBeGreaterThan(3)
  expect(first).toHaveLength(Object.keys(graph.nodes).length)
  const imported = new Map(first.map(({ node }) => [node.id, node]))
  for (const { node } of second) expect(imported.has(node.id)).toBe(false)
  for (const { node, parentId } of first) {
    if (!parentId) continue
    const parent = imported.get(parentId)
    expect(parent && 'children' in parent && parent.children).toContain(node.id)
  }
  const original = [...useScene.getState().rootNodeIds]
  const origins: string[] = []
  const stop = subscribeSceneCommits((commit) => origins.push(commit.origin))
  try {
    commitIfcImport(first, [])
    expect(origins).toEqual(['local'])
    for (const id of imported.keys()) expect(useScene.getState().nodes[id]).toBeDefined()
    useScene.temporal.getState().undo()
    expect(useScene.getState().rootNodeIds).toEqual(original)
    for (const id of imported.keys()) expect(useScene.getState().nodes[id]).toBeUndefined()
    useScene.temporal.getState().redo()
    for (const id of imported.keys()) expect(useScene.getState().nodes[id]).toBeDefined()
    useScene.temporal.getState().undo()
  } finally {
    stop()
  }
})
