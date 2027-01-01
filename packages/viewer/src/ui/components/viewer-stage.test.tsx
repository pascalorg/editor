import { describe, expect, spyOn, test } from 'bun:test'
import { type FloorplanGeometry, nodeRegistry } from '@pascal-app/core'
import { LevelNode, WallNode } from '@pascal-app/core/schema'
import { renderToStaticMarkup } from 'react-dom/server'
import type { FloorplanPreviewScene } from '../floorplan/floorplan-preview'
import { ViewerStage } from './viewer-stage'

const level = LevelNode.parse({ id: 'level_ground', type: 'level' })
const scene: FloorplanPreviewScene = { nodes: { [level.id]: level } }

describe('ViewerStage', () => {
  test('owns synchronized 2D and 3D composition by default', () => {
    const markup = renderToStaticMarkup(
      <ViewerStage mode="split" scene={scene} showLevelSelector={false}>
        <div data-test-viewer-content="" />
      </ViewerStage>,
    )

    expect(markup).toContain('data-pascal-viewer-stage="split"')
    expect(markup).toContain('data-pascal-navigation-sync="on"')
    expect(markup).toContain('data-pascal-viewer-3d="true"')
    expect(markup).toContain('data-floorplan-preview=""')
    expect(markup).toContain('viewBox="0 0 48 48"')
  })

  test('keeps a 2D-only embed free of a 3D canvas mount', () => {
    const markup = renderToStaticMarkup(
      <ViewerStage mode="2d" modes={['2d']} scene={scene} showLevelSelector={false} />,
    )

    expect(markup).toContain('data-pascal-viewer-stage="2d"')
    expect(markup).not.toContain('data-pascal-viewer-3d')
    expect(markup).toContain('data-floorplan-preview=""')
  })

  test('supports an explicit navigation synchronization opt-out', () => {
    const markup = renderToStaticMarkup(
      <ViewerStage
        mode="split"
        scene={scene}
        showLevelSelector={false}
        synchronizeNavigation={false}
      />,
    )

    expect(markup).toContain('data-pascal-navigation-sync="off"')
  })

  test('keeps the compass mounted in 3d mode while skipping hidden 2D geometry until 2d or split opens', () => {
    const wall = WallNode.parse({
      id: 'wall_stage_test',
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      height: 2.8,
      thickness: 0.2,
    })
    const levelWithWall = LevelNode.parse({
      id: 'level_ground',
      type: 'level',
      children: [wall.id],
    })
    const sceneWithWall: FloorplanPreviewScene = {
      nodes: { [levelWithWall.id]: levelWithWall, [wall.id]: wall },
    }

    let floorplanBuilds = 0
    const origGet = nodeRegistry.get.bind(nodeRegistry)
    const getSpy = spyOn(nodeRegistry, 'get').mockImplementation((kind: string) => {
      if (kind === 'wall') {
        return {
          kind: 'wall',
          floorplan: () => {
            floorplanBuilds++
            return {
              kind: 'line',
              x1: 0,
              y1: 0,
              x2: 4,
              y2: 0,
              stroke: '#334155',
            } satisfies FloorplanGeometry
          },
        } as never
      }
      return origGet(kind)
    })

    try {
      const markup3d = renderToStaticMarkup(
        <ViewerStage
          mode="3d"
          modes={['3d', 'split', '2d']}
          scene={sceneWithWall}
          showLevelSelector={false}
        >
          <div data-test-viewer-content="" />
        </ViewerStage>,
      )
      expect(markup3d).toContain('viewBox="0 0 48 48"')
      expect(markup3d).not.toContain(`data-floorplan-node-id="${wall.id}"`)
      expect(floorplanBuilds).toBe(0)

      const markupSplit = renderToStaticMarkup(
        <ViewerStage
          mode="split"
          modes={['3d', 'split', '2d']}
          scene={sceneWithWall}
          showLevelSelector={false}
        >
          <div data-test-viewer-content="" />
        </ViewerStage>,
      )
      expect(markupSplit).toContain(`data-floorplan-node-id="${wall.id}"`)
      expect(floorplanBuilds).toBe(1)
    } finally {
      getSpy.mockRestore()
    }
  })
})
