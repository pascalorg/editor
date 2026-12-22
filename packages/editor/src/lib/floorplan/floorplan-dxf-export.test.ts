import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  BuildingNode,
  type GeometryContext,
  LevelNode,
  loadPlugin,
  nodeRegistry,
  readFloorplanContext,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { z } from 'zod'
import { buildFloorplanDxfFiles } from './floorplan-dxf-export'

const PLUGIN_ID = 'fixture:dxf'
const WALL = 'fixture:wall'
const SOFA = 'fixture:sofa'

const definition = (kind: string, category: string, floorplan: AnyNodeDefinition['floorplan']) =>
  ({
    kind,
    schemaVersion: 1,
    schema: z.looseObject({ id: z.string(), type: z.literal(kind) }),
    category,
    defaults: () => ({}),
    capabilities: {},
    floorplan,
  }) as unknown as AnyNodeDefinition

const fixture = (id: string, type: string, parentId: string) =>
  ({ object: 'node', id, type, parentId, visible: true, metadata: {} }) as unknown as AnyNode

const building = BuildingNode.parse({
  id: 'building_dxf',
  children: ['level_upper', 'level_ground'],
})
const ground = LevelNode.parse({
  id: 'level_ground',
  parentId: building.id,
  level: 0,
  name: 'Shop/Café',
  children: ['fxwall_1', 'fxsofa_1'],
})
const upper = LevelNode.parse({
  id: 'level_upper',
  parentId: building.id,
  level: 1,
  name: 'Flat',
  children: ['fxwall_2'],
})
const nodes = Object.fromEntries(
  [
    building,
    ground,
    upper,
    fixture('fxwall_1', WALL, ground.id),
    fixture('fxsofa_1', SOFA, ground.id),
    fixture('fxwall_2', WALL, upper.id),
  ].map((node) => [node.id, node]),
) as Record<string, AnyNode>

let restoreRegistry: () => void
const initialSelection = useViewer.getState().selection

beforeEach(async () => {
  restoreRegistry = nodeRegistry._snapshot()
  useViewer.getState().setSelection({ levelId: ground.id as AnyNodeId as `level_${string}` })
  await loadPlugin({
    id: PLUGIN_ID,
    apiVersion: 1,
    nodes: [
      definition(WALL, 'structure', (_node: unknown, ctx: GeometryContext) => ({
        kind: 'rect',
        x: 0,
        y: 0,
        width: 4,
        // Like the wall kind: exaggerated on screen, true to size in a document.
        height: readFloorplanContext(ctx).purpose === 'document' ? 0.1 : 0.13,
        stroke: '#000',
      })),
      definition(SOFA, 'furnish', () => ({ kind: 'circle', cx: 1, cy: 1, r: 0.5, stroke: '#000' })),
    ],
  })
})

afterEach(() => {
  restoreRegistry()
  useViewer.setState({ selection: initialSelection })
})

const build = (
  scope: 'full' | 'structure' = 'full',
  installedPlugins: readonly string[] | undefined = undefined,
) => buildFloorplanDxfFiles({ nodes, scope, drawingType: 'floor-plan', installedPlugins })

test('writes one drawing per level, bottom to top, with file-safe names', () => {
  expect(build().map(({ name }) => name)).toEqual(['1 Shop-Café.dxf', '2 Flat.dxf'])
})

test('draws at true size, not with the thickness the screen exaggerates', () => {
  const { dxf } = build()[0]!
  expect(dxf).toContain('-0.1\r\n')
  expect(dxf).not.toContain('-0.13')
})

test('keeps furniture out of a structure drawing', () => {
  expect(build('full')[0]!.dxf).toContain('CIRCLE')
  expect(build('structure')[0]!.dxf).not.toContain('CIRCLE')
})

test('draws nothing for a plugin the project has not installed', () => {
  expect(build('full', [])).toEqual([])
  expect(build('full', [PLUGIN_ID])).toHaveLength(2)
})
