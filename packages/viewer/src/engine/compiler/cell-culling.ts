import {
  type ArrayCamera,
  Box3,
  type Camera,
  Frustum,
  FrustumArray,
  type Group,
  type Light,
  type LightShadow,
  Matrix4,
} from 'three'
import type { Cell } from './page-mesh'

/** Hides the cells a camera cannot see for the length of one pass. */
export class CellCulling {
  private readonly cullFrustums = new FrustumArray()
  private readonly cullFrustum = new Frustum()
  private readonly cullProjScreen = new Matrix4()
  private readonly cullWorldBounds = new Box3()

  constructor(private readonly cells: ReadonlyMap<string, Cell>) {}

  private frustumFor(camera: Camera): Frustum | FrustumArray {
    if ((camera as ArrayCamera).isArrayCamera)
      return this.cullFrustums.setFromArrayCamera(camera as ArrayCamera)
    camera.updateWorldMatrix(true, false)
    this.cullProjScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    return this.cullFrustum.setFromProjectionMatrix(
      this.cullProjScreen,
      camera.coordinateSystem,
      camera.reversedDepth,
    )
  }

  /**
   * Hides the cells outside `camera`, with every draw they hold, for a single pass. Those in one of
   * `shadows` stay. Give the result to {@link restoreCells}.
   */
  cullCellsForCamera(camera: Camera, shadows: readonly Frustum[] = []): Group[] {
    const frustum = this.frustumFor(camera)
    const hidden: Group[] = []
    const box = this.cullWorldBounds
    for (const { group, bounds } of this.cells.values()) {
      const storey = group.parent
      if (!storey?.visible || !group.visible) continue
      box.copy(bounds).applyMatrix4(storey.matrixWorld)
      if (frustum.intersectsBox(box)) continue
      if (shadows.some((shadow) => shadow.intersectsBox(box))) continue
      group.visible = false
      hidden.push(group)
    }
    return hidden
  }

  restoreCells(hidden: readonly Group[]): void {
    for (const group of hidden) group.visible = true
  }

  /** Visibility is temporary: picking, bounds and cached-shadow tracking see authored state. */
  renderCulled<T>(
    camera: Camera,
    lights: readonly (Light & { shadow?: LightShadow })[],
    render: () => T,
  ): T {
    const shadows: Frustum[] = []
    for (const light of lights) {
      if (!light.castShadow || light.intensity <= 0 || !light.shadow) continue
      // Point lights use six views. Until all six are available, keep their cells conservatively.
      if ('isPointLight' in light) return render()
      light.shadow.updateMatrices(light)
      shadows.push(light.shadow.getFrustum().clone())
    }
    const hidden = this.cullCellsForCamera(camera, shadows)
    try {
      return render()
    } finally {
      this.restoreCells(hidden)
    }
  }
}
