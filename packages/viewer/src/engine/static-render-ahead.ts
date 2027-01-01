import { Group, type Mesh, type Object3D, type Scene } from 'three'
import { buildPipelinesAhead } from '../lib/background-pipelines'
import type { PartitionedSnapshot } from './static-render-slices'

function bakedDraws({ root, levels, sharedPools, crossStorey }: PartitionedSnapshot): Object3D[] {
  const slices = [root, ...levels.values()]
  return [
    ...slices.flatMap((slice) => [
      ...slice.bakedStatic,
      ...slice.gatedBaked,
      ...slice.interiorGated,
      ...slice.transversalGated,
      ...slice.bakedInstanced,
    ]),
    ...sharedPools,
    ...crossStorey,
  ].map(({ mesh }) => mesh)
}

/** Has the renderer take up `draw` wherever it stands. Returns what puts it back. */
function submitAnywhere(draw: Object3D): () => void {
  const { visible, frustumCulled } = draw
  const { geometry, material } = draw as Mesh
  const { groups } = geometry
  draw.visible = true
  draw.frustumCulled = false
  // A draw in ranges has none until the first baked frame publishes them.
  if (Array.isArray(material)) geometry.groups = [{ start: 0, count: 3, materialIndex: 0 }]
  return () => {
    draw.visible = visible
    draw.frustumCulled = frustumCulled
    geometry.groups = groups
  }
}

/**
 * A bake made at rest is first drawn once the view moves. Some of its merged draws have pipelines
 * of their own, and built by the first moving frame they would hold the queue for a second or
 * more. This has them built in the background, by submitting the bake once beside the scene it
 * stands for, with nothing of it drawn.
 */
export class BakeAhead {
  /** The bake no frame has submitted yet. */
  bake: PartitionedSnapshot | null = null
  private readonly group = new Group()

  constructor() {
    this.group.matrixAutoUpdate = false
    this.group.matrixWorldAutoUpdate = false
  }

  /** Runs `render`, one synchronous frame of `scene` that does not draw the bake. */
  render<T>(renderer: unknown, scene: Scene, render: () => T): T {
    if (!this.bake) return render()
    const draws = bakedDraws(this.bake)
    this.bake = null
    return buildPipelinesAhead(renderer, new Set(draws), render, () => {
      const putBack = draws.map(submitAnywhere)
      // Not `add()`: a baked draw keeps the parent it has.
      this.group.children = draws
      scene.children.push(this.group)
      return () => {
        const at = scene.children.lastIndexOf(this.group)
        if (at >= 0) scene.children.splice(at, 1)
        this.group.children = []
        for (const restore of putBack) restore()
      }
    })
  }
}
