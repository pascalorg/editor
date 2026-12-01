import { afterEach, expect, test } from 'bun:test'
import { LevelNode, sceneRegistry, useScene, WallNode } from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { useState } from 'react'
import { Object3D } from 'three'
import useViewer from '../../store/use-viewer'
import { OutlinerSync } from './selection-manager'

afterEach(() => {
  sceneRegistry.clear()
  useScene.getState().unloadScene()
})

test('the outline lists refill only when the outlined ids or their nodes change', async () => {
  const level = LevelNode.parse({})
  const selected = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] })
  const other = WallNode.parse({ parentId: level.id, start: [4, 0], end: [4, 4] })
  level.children = [selected.id, other.id]
  useScene
    .getState()
    .setScene(Object.fromEntries([level, selected, other].map((node) => [node.id, node])), [
      level.id,
    ])
  for (const node of [selected, other]) sceneRegistry.nodes.set(node.id, new Object3D())

  // Every refill starts by emptying the list; count those.
  let rebuilds = 0
  const selectedObjects = new Proxy([] as Object3D[], {
    set(target, key, value) {
      if (key === 'length' && value === 0) rebuilds++
      return Reflect.set(target, key, value)
    },
  })
  const previousOutliner = useViewer.getState().outliner
  useViewer.setState({
    outliner: { selectedObjects, hoveredObjects: [] },
    selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [selected.id] },
    hoveredId: null,
  })

  let rerender: () => void = () => {}
  function Host() {
    const [tick, setTick] = useState(0)
    rerender = () => setTick(tick + 1)
    return <OutlinerSync />
  }
  const renderer = await create(<Host />)
  try {
    expect(rebuilds).toBe(1)
    expect(selectedObjects).toEqual([sceneRegistry.nodes.get(selected.id)!])

    for (let i = 0; i < 5; i++) await act(async () => rerender())
    await act(async () => useScene.getState().updateNode(other.id, { height: 4 }))
    expect(rebuilds).toBe(1)

    await act(async () => useScene.getState().updateNode(selected.id, { height: 4 }))
    expect(rebuilds).toBe(2)

    await act(async () =>
      useViewer.setState({
        selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [other.id] },
      }),
    )
    expect(rebuilds).toBe(3)
    expect(selectedObjects).toEqual([sceneRegistry.nodes.get(other.id)!])
  } finally {
    await renderer.unmount()
    useViewer.setState({
      outliner: previousOutliner,
      selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [] },
    })
  }
})
