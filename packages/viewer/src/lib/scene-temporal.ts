import type { OrthographicCamera, PerspectiveCamera, RenderTarget } from 'three'
import TRAANode from 'three/addons/tsl/display/TRAANode.js'
import type { NodeFrame, TextureNode } from 'three/webgpu'

// r187's declarations omit the resolve accessor, jitter hook and history target.
// Its depth copy normally requires the history to match the *canvas*. During
// upscaling it instead matches the smaller beauty pass, as does the jitter.
const TemporalResolve = TRAANode as unknown as new (
  ...args: ConstructorParameters<typeof TRAANode>
) => TRAANode & {
  getTextureNode(): TextureNode
  setSize(width: number, height: number): void
  setViewOffset(width: number, height: number): void
  clearViewOffset(): void
  _historyRenderTarget: RenderTarget
}

export class SceneTemporal extends TemporalResolve {
  scale = 1

  private savedView: PerspectiveCamera['view'] = null
  private readonly jitterView = {
    enabled: false,
    fullWidth: 1,
    fullHeight: 1,
    width: 1,
    height: 1,
    offsetX: 0,
    offsetY: 0,
  }

  override setViewOffset(width: number, height: number) {
    const camera = this.camera as PerspectiveCamera | OrthographicCamera
    const aspect = 'aspect' in camera ? camera.aspect : undefined
    const view = camera.view
    this.savedView = view
    // Keep an authored crop intact while r187 writes its own view offset.
    const jitter = this.jitterView
    jitter.enabled = false
    if (view) Object.assign(jitter, view)
    camera.view = jitter
    super.setViewOffset(
      Math.max(1, Math.floor(width * this.scale)),
      Math.max(1, Math.floor(height * this.scale)),
    )
    // setViewOffset also changes aspect. Rounded DRS dimensions must never
    // change the lens or create a projection revision on the next frame.
    if (aspect !== undefined && 'aspect' in camera) camera.aspect = aspect
    if (view?.enabled) {
      const dx = (jitter.offsetX * view.width) / jitter.width
      const dy = (jitter.offsetY * view.height) / jitter.height
      Object.assign(jitter, view)
      jitter.offsetX += dx
      jitter.offsetY += dy
    }
    camera.updateProjectionMatrix()
  }

  // undefined means the pipeline has not installed a jitter yet. A null
  // authored view still needs restoration while drawing the HUD.
  get overlayView() {
    const camera = this.camera as PerspectiveCamera | OrthographicCamera
    return camera.view === this.jitterView ? this.savedView : undefined
  }

  override clearViewOffset() {
    const camera = this.camera as PerspectiveCamera | OrthographicCamera
    if (camera.view !== this.jitterView) return
    super.clearViewOffset()
    camera.view = this.savedView
    if (camera.view?.enabled) camera.updateProjectionMatrix()
  }

  override updateBefore(frame: NodeFrame) {
    const result = super.updateBefore(frame)
    if (this.scale < 1) {
      const history = this._historyRenderTarget
      const depth = this.depthNode.value
      if (history.depthTexture && history.width === depth.width && history.height === depth.height)
        frame.renderer!.copyTextureToTexture(depth, history.depthTexture)
    }
    return result
  }
}
