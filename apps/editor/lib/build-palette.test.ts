import { expect, test } from 'bun:test'
import { registerNode } from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import {
  beamDefinition,
  columnDefinition,
  rampDefinition,
  robotDefinition,
  terrainBreakDefinition,
} from '@pascal-app/nodes'
import { activateBuildTool, collectBuildTypes } from './build-palette'

// The beam brings its plan tool; the post is the column tool armed with a framing post.
test('the Build palette lists Beam, and Post beside Column, under Advanced', () => {
  registerNode(beamDefinition)
  registerNode(columnDefinition)
  const types = collectBuildTypes('default', 1)
  expect(types.find((type) => type.kind === 'beam')).toMatchObject({
    label: { message: 'Beam' },
    section: 'advanced',
    iconSrc: '/icons/beam.svg',
  })
  const ids = types.map((type) => type.id)
  expect(types.find((type) => type.id === 'post')).toMatchObject({
    kind: 'column',
    section: 'advanced',
  })
  expect(ids.indexOf('post')).toBe(ids.indexOf('column') + 1)
})

// The robot is listed from its definition (a plan tool, the structure palette): no hand-kept tile.
test('the Build palette lists Robot under Advanced, and its tile arms the robot tool', () => {
  registerNode(robotDefinition)
  const robot = collectBuildTypes('default', 1).find((type) => type.kind === 'robot')
  expect(robot).toMatchObject({
    id: 'robot',
    label: { id: 'node.robot.label', message: 'Robot' },
    section: 'advanced',
    iconSrc: '/icons/robot.svg',
  })
  const editor = useEditor.getState()
  const saved = { mode: editor.mode, tool: editor.tool }
  try {
    activateBuildTool(robot!.kind!)
    expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'robot' })
  } finally {
    useEditor.getState().setMode(saved.mode)
    useEditor.getState().setTool(saved.tool)
  }
})

test('only a terrain v2 site is offered the ramp and the terrain break', () => {
  registerNode(rampDefinition)
  registerNode(terrainBreakDefinition)
  const kinds = (version: 1 | 2) =>
    collectBuildTypes('default', version).flatMap((type) => type.kind ?? [])
  const added = kinds(2).filter((kind) => !kinds(1).includes(kind))
  expect(added.sort()).toEqual(['ramp', 'terrain-break'])
  expect(kinds(1).every((kind) => kinds(2).includes(kind))).toBe(true)
})
