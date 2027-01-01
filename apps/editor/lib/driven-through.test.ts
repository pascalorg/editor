import { expect, test } from 'bun:test'
import { environmentPlugin } from '@pascal-app/plugin-environment'
import { landscapePlugin } from '@pascal-app/plugin-landscape'
import { poolPlugin } from '@pascal-app/plugin-pool'
import { treesPlugin } from '@pascal-app/plugin-trees'
import type { ViewerContribution } from '@pascal-app/viewer'
import { withDrivenThrough } from './driven-through'

test('a car goes through the plants and waters of the plugins, and through nothing else of them', () => {
  const soft = [environmentPlugin, landscapePlugin, poolPlugin, treesPlugin].flatMap((plugin) => {
    const { nodes = [] } = withDrivenThrough(plugin)
    expect(nodes.map(({ kind }) => kind)).toEqual(plugin.nodes!.map(({ kind }) => kind))
    return nodes
      .filter(
        ({ extensions }) =>
          (extensions?.['pascal:viewer'] as ViewerContribution | undefined)?.drivenThrough,
      )
      .map(({ kind }) => kind)
  })
  expect(soft.sort()).toEqual([
    'environment:pond',
    'landscape:irrigation-zone',
    'landscape:plant',
    'landscape:pond',
    'landscape:tree',
    'pool:waterfall',
    'trees:flower',
    'trees:grass',
    'trees:tree',
  ])
})

test('what a kind already tells the viewer is kept', () => {
  const waterBodies = () => []
  const plugin = {
    nodes: [{ kind: 'landscape:pond', extensions: { 'pascal:viewer': { waterBodies } } }],
  } as never
  expect(withDrivenThrough(plugin).nodes![0]!.extensions).toEqual({
    'pascal:viewer': { waterBodies, drivenThrough: true },
  })
})
