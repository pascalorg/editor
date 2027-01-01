// @ts-nocheck — Three.js TSL/WebGPU internal APIs have incomplete type definitions;
// this file is a fork of OutlineNode and is intentionally exempt from strict TS checking.

/**
 * MergedOutlineNode — a fork of Three.js OutlineNode that processes two object
 * groups (primary = selected, secondary = hovered), reusing scene depth when
 * supplied and rendering masks from small private scenes. Callers without scene
 * depth retain one shared non-selected depth pass for both groups.
 *
 * Additional early-outs:
 *   - Both empty       → skip everything (0 passes)
 *   - Only primary     → skip secondary mask/edge/blur
 *   - Only secondary   → skip primary mask/edge/blur
 */

import {
  DepthTexture,
  FloatType,
  type Material,
  Mesh,
  Object3D,
  RenderTarget,
  Scene,
  Sprite,
  Vector2,
} from 'three'
import {
  builtin,
  color,
  exp,
  Fn,
  float,
  floatBitsToUint,
  int,
  Loop,
  min,
  mul,
  nodeObject,
  orthographicDepthToViewZ,
  passTexture,
  perspectiveDepthToViewZ,
  positionView,
  reference,
  screenUV,
  texture,
  textureSize,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import {
  NodeMaterial,
  NodeUpdateType,
  QuadMesh,
  RendererUtils,
  SpriteNodeMaterial,
  TempNode,
} from 'three/webgpu'
import {
  CompilerStandIn,
  compiledSource,
  outlineParent,
  refreshCompiledSource,
} from '../engine/compiler/stand-in'
import { drawEffectWhenCompiled } from './deferred-programs'
import { hasDrawableGeometry } from './drawable-geometry'
import { enterGpuPass, leaveGpuPass } from './gpu-pass-timing'
import { BATCHED_LAYER, SCENE_LAYER } from './layers'
import { isSetAsideForRender } from './scene-matrices'

const _quadMesh = new QuadMesh()
const _size = new Vector2()
const _BLUR_X = new Vector2(1.0, 0.0)
const _BLUR_Y = new Vector2(0.0, 1.0)
let _rendererState: any // eslint-disable-line @typescript-eslint/no-explicit-any

// ---------------------------------------------------------------------------
// Helper: render targets for one outline group
// ---------------------------------------------------------------------------
function makeGroupTargets(downSampleRatio: number) {
  // Preserve the original pixel-center mask coverage. MSAA-resolved masks mix
  // visible/background samples into hidden edges before edge detection.
  const maskBuffer = new RenderTarget()
  const maskDownSample = new RenderTarget(1, 1, { depthBuffer: false })
  const edgeBuffer1 = new RenderTarget(1, 1, { depthBuffer: false })
  const edgeBuffer2 = new RenderTarget(1, 1, { depthBuffer: false })
  const blurBuffer1 = new RenderTarget(1, 1, { depthBuffer: false })
  const blurBuffer2 = new RenderTarget(1, 1, { depthBuffer: false })
  const composite = new RenderTarget(1, 1, { depthBuffer: false })

  function setSize(w: number, h: number) {
    maskBuffer.setSize(w, h)
    composite.setSize(w, h)
    let rx = Math.round(w / downSampleRatio)
    let ry = Math.round(h / downSampleRatio)
    maskDownSample.setSize(rx, ry)
    edgeBuffer1.setSize(rx, ry)
    blurBuffer1.setSize(rx, ry)
    rx = Math.round(rx / 2)
    ry = Math.round(ry / 2)
    edgeBuffer2.setSize(rx, ry)
    blurBuffer2.setSize(rx, ry)
  }

  function dispose() {
    maskBuffer.dispose()
    maskDownSample.dispose()
    edgeBuffer1.dispose()
    edgeBuffer2.dispose()
    blurBuffer1.dispose()
    blurBuffer2.dispose()
    composite.dispose()
  }

  return {
    maskBuffer,
    maskDownSample,
    edgeBuffer1,
    edgeBuffer2,
    blurBuffer1,
    blurBuffer2,
    composite,
    setSize,
    dispose,
  }
}

type GroupTargets = ReturnType<typeof makeGroupTargets>

// ---------------------------------------------------------------------------
// MergedOutlineNode
// ---------------------------------------------------------------------------
export class MergedOutlineNode extends TempNode {
  static get type() {
    return 'MergedOutlineNode'
  }

  scene: any
  camera: any
  primaryObjects: Object3D[]
  secondaryObjects: Object3D[]
  primaryEdgeThicknessNode: any
  secondaryEdgeThicknessNode: any
  primaryEdgeGlowNode: any
  secondaryEdgeGlowNode: any
  downSampleRatio: number
  updateBeforeType: string

  private readonly _sceneDepthNode: any
  private readonly _depthRT: RenderTarget
  private readonly _depthTexUniform: any

  private readonly _groupA: GroupTargets
  private readonly _groupB: GroupTargets
  private readonly _maskTexA: any
  private readonly _maskDownTexA: any
  private readonly _edge1TexA: any
  private readonly _edge2TexA: any
  private readonly _blurColorTexA: any
  private readonly _maskTexB: any
  private readonly _maskDownTexB: any
  private readonly _edge1TexB: any
  private readonly _edge2TexB: any
  private readonly _blurColorTexB: any
  private readonly _blurDirectionA: any
  private readonly _blurDirectionB: any
  private readonly _cameraNear: any
  private readonly _cameraFar: any

  private readonly _depthMaterial: NodeMaterial
  private readonly _depthSpriteMaterial: SpriteNodeMaterial
  private readonly _prepareMaskMatA: NodeMaterial
  private readonly _prepareMaskSpriteMatA: SpriteNodeMaterial
  private readonly _copyMatA: NodeMaterial
  private readonly _edgeDetectMatA: NodeMaterial
  private readonly _blurMat1A: NodeMaterial
  private readonly _blurMat2A: NodeMaterial
  private readonly _compositeMatA: NodeMaterial
  private readonly _prepareMaskMatB: NodeMaterial
  private readonly _prepareMaskSpriteMatB: SpriteNodeMaterial
  private readonly _copyMatB: NodeMaterial
  private readonly _edgeDetectMatB: NodeMaterial
  private readonly _blurMat1B: NodeMaterial
  private readonly _blurMat2B: NodeMaterial
  private readonly _compositeMatB: NodeMaterial

  private readonly _cacheA = new Set<Object3D>()
  private readonly _cacheB = new Set<Object3D>()
  private readonly _proxiesA = new Map<Object3D, Mesh | Sprite>()
  private readonly _proxiesB = new Map<Object3D, Mesh | Sprite>()
  private readonly _proxyMaskMaterials = new WeakMap<Mesh | Sprite, Map<Material, NodeMaterial>>()
  private readonly _cutoutMasksA = new Map<any, NodeMaterial>()
  private readonly _cutoutMasksB = new Map<any, NodeMaterial>()
  private readonly _usedCutoutMasksA = new Set<any>()
  private readonly _usedCutoutMasksB = new Set<any>()
  private readonly _depthSprites = new WeakMap<object, SpriteNodeMaterial>()
  private readonly _maskSceneA = new Scene()
  private readonly _maskSceneB = new Scene()

  // Tracks whether either group rendered last frame. We use this to decide
  // when it's safe to skip renderer state manipulation entirely — touching
  // the renderer (resetRendererAndSceneState + setRenderTarget + clearColor)
  // corrupts the FBO state on the WebGL2 backend (iOS Chrome fallback) and
  // the subsequent scene render comes out blank.
  private _wroteGroupALastFrame = false
  private _wroteGroupBLastFrame = false

  private readonly _textureNodeA: any
  private readonly _textureNodeB: any

  constructor(
    scene: any,
    camera: any,
    params: {
      primaryObjects?: Object3D[]
      secondaryObjects?: Object3D[]
      primaryEdgeThickness?: any
      secondaryEdgeThickness?: any
      primaryEdgeGlow?: any
      secondaryEdgeGlow?: any
      downSampleRatio?: number
      /** Current depth from pass(scene, camera).getTextureNode('depth'). */
      sceneDepthNode?: any
    } = {},
  ) {
    super('vec4')

    const {
      primaryObjects = [],
      secondaryObjects = [],
      primaryEdgeThickness = float(1),
      secondaryEdgeThickness = float(1),
      primaryEdgeGlow,
      secondaryEdgeGlow,
      downSampleRatio = 2,
      sceneDepthNode = null,
    } = params

    this._sceneDepthNode = sceneDepthNode
    this._maskSceneA.matrixWorldAutoUpdate = false
    this._maskSceneB.matrixWorldAutoUpdate = false
    this._maskSceneA.name = 'MergedOutline [ Mask A ]'
    this._maskSceneB.name = 'MergedOutline [ Mask B ]'
    this.scene = scene
    this.camera = camera
    this.primaryObjects = primaryObjects
    this.secondaryObjects = secondaryObjects
    this.primaryEdgeThicknessNode = nodeObject(primaryEdgeThickness)
    this.secondaryEdgeThicknessNode = nodeObject(secondaryEdgeThickness)
    this.primaryEdgeGlowNode =
      primaryEdgeGlow === undefined ? undefined : nodeObject(primaryEdgeGlow)
    this.secondaryEdgeGlowNode =
      secondaryEdgeGlow === undefined ? undefined : nodeObject(secondaryEdgeGlow)
    this.downSampleRatio = downSampleRatio
    this.updateBeforeType = NodeUpdateType.FRAME

    this._depthRT = new RenderTarget()
    this._depthRT.depthTexture = new DepthTexture()
    this._depthRT.depthTexture.type = FloatType

    this._groupA = makeGroupTargets(downSampleRatio)
    this._groupB = makeGroupTargets(downSampleRatio)

    this._cameraNear = reference('near', 'float', camera)
    this._cameraFar = reference('far', 'float', camera)
    this._blurDirectionA = uniform(new Vector2())
    this._blurDirectionB = uniform(new Vector2())
    this._depthTexUniform = texture(this._depthRT.depthTexture)

    this._maskTexA = texture(this._groupA.maskBuffer.texture)
    this._maskDownTexA = texture(this._groupA.maskDownSample.texture)
    this._edge1TexA = texture(this._groupA.edgeBuffer1.texture)
    this._edge2TexA = texture(this._groupA.edgeBuffer2.texture)
    this._blurColorTexA = texture(this._groupA.edgeBuffer1.texture)

    this._maskTexB = texture(this._groupB.maskBuffer.texture)
    this._maskDownTexB = texture(this._groupB.maskDownSample.texture)
    this._edge1TexB = texture(this._groupB.edgeBuffer1.texture)
    this._edge2TexB = texture(this._groupB.edgeBuffer2.texture)
    this._blurColorTexB = texture(this._groupB.edgeBuffer1.texture)

    this._depthMaterial = new NodeMaterial()
    this._depthMaterial.colorNode = color(0, 0, 0)
    this._depthMaterial.name = 'MergedOutline.depth'
    this._depthSpriteMaterial = new SpriteNodeMaterial()
    this._depthSpriteMaterial.colorNode = color(0, 0, 0)
    this._depthSpriteMaterial.name = 'MergedOutline.depthSprite'

    this._prepareMaskMatA = new NodeMaterial()
    this._prepareMaskMatA.name = 'MergedOutline.maskA'
    this._prepareMaskSpriteMatA = new SpriteNodeMaterial()
    this._prepareMaskSpriteMatA.name = 'MergedOutline.maskSpriteA'
    this._copyMatA = new NodeMaterial()
    this._copyMatA.name = 'MergedOutline.copyA'
    this._edgeDetectMatA = new NodeMaterial()
    this._edgeDetectMatA.name = 'MergedOutline.edgeA'
    this._blurMat1A = new NodeMaterial()
    this._blurMat1A.name = 'MergedOutline.blur1A'
    this._blurMat2A = new NodeMaterial()
    this._blurMat2A.name = 'MergedOutline.blur2A'
    this._compositeMatA = new NodeMaterial()
    this._compositeMatA.name = 'MergedOutline.compositeA'

    this._prepareMaskMatB = new NodeMaterial()
    this._prepareMaskMatB.name = 'MergedOutline.maskB'
    this._prepareMaskSpriteMatB = new SpriteNodeMaterial()
    this._prepareMaskSpriteMatB.name = 'MergedOutline.maskSpriteB'
    this._copyMatB = new NodeMaterial()
    this._copyMatB.name = 'MergedOutline.copyB'
    this._edgeDetectMatB = new NodeMaterial()
    this._edgeDetectMatB.name = 'MergedOutline.edgeB'
    this._blurMat1B = new NodeMaterial()
    this._blurMat1B.name = 'MergedOutline.blur1B'
    this._blurMat2B = new NodeMaterial()
    this._blurMat2B.name = 'MergedOutline.blur2B'
    this._compositeMatB = new NodeMaterial()
    this._compositeMatB.name = 'MergedOutline.compositeB'

    // Output: R = visibleEdge, G = hiddenEdge
    this._textureNodeA = passTexture(this, this._groupA.composite.texture)
    this._textureNodeB = passTexture(this, this._groupB.composite.texture)
  }

  get primaryVisibleEdge() {
    return this._textureNodeA.r
  }
  get primaryHiddenEdge() {
    return this._textureNodeA.g
  }
  get secondaryVisibleEdge() {
    return this._textureNodeB.r
  }
  get secondaryHiddenEdge() {
    return this._textureNodeB.g
  }

  setSize(width: number, height: number) {
    this._depthRT.setSize(width, height)
    this._groupA.setSize(width, height)
    this._groupB.setSize(width, height)
  }

  updateBefore(frame: any) {
    const hasPrimary = this.primaryObjects.length > 0
    const hasSecondary = this.secondaryObjects.length > 0
    const hasAny = hasPrimary || hasSecondary

    // Fast-path: nothing to render and nothing was rendered last frame either,
    // so there are no stale composites to clear. Touch nothing — on the WebGL2
    // backend (iOS Chrome fallback) even an empty reset/setRenderTarget cycle
    // corrupts the framebuffer state and the next scene render goes blank.
    const needsCleanupA = !hasPrimary && this._wroteGroupALastFrame
    const needsCleanupB = !hasSecondary && this._wroteGroupBLastFrame
    if (!(hasAny || needsCleanupA || needsCleanupB)) {
      return
    }

    // Update the producer before resetting renderer state, even if this outline
    // is the first consumer in the graph. NodeFrame deduplicates FRAME updates.
    if (hasAny && this._sceneDepthNode?.passNode) {
      frame.updateBeforeNode(this._sceneDepthNode.passNode)
    }

    // The scene pass above may render here as this node's producer; only what follows is outline.
    const { renderer } = frame
    const savedName = this.scene.name
    _rendererState = RendererUtils.resetRendererAndSceneState(renderer, this.scene, _rendererState)
    const previousPass = enterGpuPass('outline')
    try {
      this._renderOutline(frame, hasPrimary, hasSecondary, hasAny, needsCleanupA, needsCleanupB)
    } finally {
      leaveGpuPass(previousPass)
      this.scene.name = savedName
      RendererUtils.restoreRendererAndSceneState(renderer, this.scene, _rendererState)
    }
  }

  private _renderOutline(
    frame: any,
    hasPrimary: boolean,
    hasSecondary: boolean,
    hasAny: boolean,
    needsCleanupA: boolean,
    needsCleanupB: boolean,
  ) {
    const { renderer } = frame
    const { camera, scene } = this

    const size = renderer.getDrawingBufferSize(_size)
    this.setSize(size.width, size.height)

    // Clear composites for groups that just transitioned from "has content"
    // to "empty" — without this, the previous outline lingers on the GPU.
    if (needsCleanupA) {
      renderer.setRenderTarget(this._groupA.composite)
      renderer.clearColor()
      this._wroteGroupALastFrame = false
    }
    if (needsCleanupB) {
      renderer.setRenderTarget(this._groupB.composite)
      renderer.clearColor()
      this._wroteGroupBLastFrame = false
    }

    this._buildCache(this.primaryObjects, this._cacheA)
    this._buildCache(this.secondaryObjects, this._cacheB)
    const useProxiesA = this._syncProxies(this._cacheA, this._proxiesA, this._maskSceneA)
    const useProxiesB = this._syncProxies(this._cacheB, this._proxiesB, this._maskSceneB)
    this._usedCutoutMasksA.clear()
    this._usedCutoutMasksB.clear()
    for (const [cache, used] of [
      [this._cacheA, this._usedCutoutMasksA],
      [this._cacheB, this._usedCutoutMasksB],
    ] as const) {
      for (const object of cache) {
        if (!(object instanceof Mesh)) continue
        const materials = Array.isArray(object.material) ? object.material : [object.material]
        for (const source of materials) if (source?.alphaTest > 0) used.add(source)
      }
    }

    if (!hasAny) {
      this._pruneCutoutMasks()
      return
    }

    this._wroteGroupALastFrame = hasPrimary
    this._wroteGroupBLastFrame = hasSecondary
    if (!this._sceneDepthNode) {
      renderer.setRenderTarget(this._depthRT)
      renderer.setRenderObjectFunction(
        (obj: any, sc: any, cam: any, geo: any, _mat: any, grp: any, lights: any, clip: any) => {
          if (!hasDrawableGeometry(geo)) return
          if (!(this._cacheA.has(obj) || this._cacheB.has(obj))) {
            const m = obj.isSprite ? this._depthSpriteFor(_mat) : this._depthMaterial
            renderer.renderObject(obj, sc, cam, geo, m, grp, lights, clip)
          }
        },
      )
      scene.name = 'MergedOutline [ Depth ]'
      renderer.render(scene, camera)
    }

    // The fallback depth render may have updated source matrices since sync.
    if (hasPrimary) this._renderGroup(renderer, 'A', useProxiesA)
    if (hasSecondary) this._renderGroup(renderer, 'B', useProxiesB)
    this._pruneCutoutMasks()
  }

  private _renderGroup(renderer: any, group: 'A' | 'B', useProxies: boolean) {
    const { composite } = group === 'A' ? this._groupA : this._groupB
    renderer.setClearColor(0xff_ff_ff, 1)
    // The first outline needs five programs: a frame that waits for them stops an orbit.
    drawEffectWhenCompiled(renderer, composite, () => {
      this._renderMask(renderer, group, useProxies)
      renderer.setRenderObjectFunction(_rendererState.renderObjectFunction)
      this._runEdgePipeline(renderer, group)
    })
  }

  private _renderMask(renderer: any, group: 'A' | 'B', useProxies: boolean) {
    const isA = group === 'A'
    const cache = isA ? this._cacheA : this._cacheB
    const proxies = isA ? this._proxiesA : this._proxiesB
    const maskScene = isA ? this._maskSceneA : this._maskSceneB
    const material = isA ? this._prepareMaskMatA : this._prepareMaskMatB
    const spriteMaterial = isA ? this._prepareMaskSpriteMatA : this._prepareMaskSpriteMatB
    const cutoutMasks = isA ? this._cutoutMasksA : this._cutoutMasksB
    const usedCutoutMasks = isA ? this._usedCutoutMasksA : this._usedCutoutMasksB
    if (useProxies) {
      for (const [source, proxy] of proxies) proxy.matrixWorld.copy(source.matrixWorld)
    }
    renderer.setRenderTarget((isA ? this._groupA : this._groupB).maskBuffer)
    // Keep source materials on proxies for material visibility and geometry
    // groups; substitute only at submission, just like the full-scene path.
    renderer.setRenderObjectFunction(
      (
        obj: any,
        sc: any,
        cam: any,
        geo: any,
        sourceMaterial: any,
        grp: any,
        lights: any,
        clip: any,
      ) => {
        if (!hasDrawableGeometry(geo)) return
        if (useProxies || cache.has(obj)) {
          let maskMaterial = obj.isSprite ? spriteMaterial : material
          if (obj.isSprite && hasPlacedSprites(sourceMaterial)) {
            // An instanced sprite (a scan's point cloud) places and sizes each of its sprites in
            // its own nodes: the plain sprite mask drew every one as a 1 m quad at the origin,
            // tens of thousands deep, whenever the scan was hovered or selected.
            let spriteMask = cutoutMasks.get(sourceMaterial)
            if (!spriteMask) {
              spriteMask = spriteMaterial.clone()
              cutoutMasks.set(sourceMaterial, spriteMask)
            }
            if (copySpritePlacement(sourceMaterial, spriteMask, spriteMaterial.colorNode)) {
              spriteMask.needsUpdate = true
            }
            maskMaterial = spriteMask
            usedCutoutMasks.add(sourceMaterial)
          }
          if (!obj.isSprite && sourceMaterial?.alphaTest > 0) {
            let cutoutMask = cutoutMasks.get(sourceMaterial)
            const opacityNode =
              sourceMaterial.opacityNode ??
              (sourceMaterial.map
                ? cutoutMask?.userData.sourceMap === sourceMaterial.map
                  ? cutoutMask.opacityNode
                  : texture(sourceMaterial.map).a
                : null)
            if (opacityNode) {
              if (!cutoutMask) {
                cutoutMask = material.clone()
                cutoutMasks.set(sourceMaterial, cutoutMask)
              }
              const positionNode = sourceMaterial.positionNode ?? null
              const changed =
                cutoutMask.opacityNode !== opacityNode ||
                cutoutMask.positionNode !== positionNode ||
                cutoutMask.side !== sourceMaterial.side
              cutoutMask.opacityNode = opacityNode
              cutoutMask.positionNode = positionNode
              cutoutMask.alphaTest = sourceMaterial.alphaTest
              cutoutMask.side = sourceMaterial.side
              cutoutMask.userData.sourceMap = sourceMaterial.map
              if (changed) cutoutMask.needsUpdate = true
              maskMaterial = cutoutMask
              usedCutoutMasks.add(sourceMaterial)
            }
          }
          if (useProxies) {
            // Different groups of a proxy can need different alpha and vertex nodes.
            let masks = this._proxyMaskMaterials.get(obj)
            if (!masks) {
              masks = new Map()
              this._proxyMaskMaterials.set(obj, masks)
            }
            let ownedMaterial = masks.get(sourceMaterial)
            if (!ownedMaterial) {
              // Disposing this private material releases the proxy's RenderObjects
              // without disposing geometry or materials owned by the source scene.
              ownedMaterial = maskMaterial.clone()
              masks.set(sourceMaterial, ownedMaterial)
            }
            if (
              ownedMaterial.colorNode !== maskMaterial.colorNode ||
              ownedMaterial.opacityNode !== maskMaterial.opacityNode ||
              ownedMaterial.positionNode !== maskMaterial.positionNode ||
              (ownedMaterial as any).scaleNode !== (maskMaterial as any).scaleNode ||
              (ownedMaterial as any).rotationNode !== (maskMaterial as any).rotationNode ||
              ownedMaterial.alphaTest !== maskMaterial.alphaTest ||
              ownedMaterial.side !== maskMaterial.side
            ) {
              ownedMaterial.colorNode = maskMaterial.colorNode
              ownedMaterial.opacityNode = maskMaterial.opacityNode
              ownedMaterial.positionNode = maskMaterial.positionNode
              ;(ownedMaterial as any).scaleNode = (maskMaterial as any).scaleNode
              ;(ownedMaterial as any).rotationNode = (maskMaterial as any).rotationNode
              ownedMaterial.alphaTest = maskMaterial.alphaTest
              ownedMaterial.side = maskMaterial.side
              ownedMaterial.needsUpdate = true
            }
            maskMaterial = ownedMaterial
          }
          renderer.renderObject(obj, sc, cam, geo, maskMaterial, grp, lights, clip)
        }
      },
    )
    if (useProxies) {
      renderer.render(maskScene, this.camera)
      return
    }
    renderer.render(this.scene, this.camera)
    // A mixed selection can need the native fallback and detached parts in the same mask.
    if (!proxies.size) return
    const autoClear = renderer.autoClear
    try {
      renderer.autoClear = false
      useProxies = true
      renderer.render(maskScene, this.camera)
    } finally {
      renderer.autoClear = autoClear
    }
  }

  private _syncProxies(cache: Set<Object3D>, proxies: Map<Object3D, Mesh | Sprite>, scene: Scene) {
    const supported = this._supportsProxies(cache)
    const needsProxy = (source: Object3D) => supported || compiledSource.has(source)
    for (const [source, proxy] of proxies) {
      if (!needsProxy(source) || !cache.has(source) || !hasDrawableGeometry(source.geometry)) {
        this._disposeProxyMaterial(proxy)
        scene.remove(proxy)
        proxies.delete(source)
      }
    }
    for (const source of cache) {
      if (!needsProxy(source)) continue
      refreshCompiledSource(source)
      if (!hasDrawableGeometry(source.geometry)) continue
      let proxy = proxies.get(source)
      if (!proxy) {
        proxy = source.isSprite
          ? new Sprite(source.material)
          : new Mesh(source.geometry, source.material)
        proxy.matrixAutoUpdate = false
        proxy.matrixWorldAutoUpdate = false
        proxy.frustumCulled = false
        proxies.set(source, proxy)
        scene.add(proxy)
      } else if (proxy.geometry !== source.geometry) {
        // Three's RenderObject.setGeometry does not move its dispose listener.
        this._disposeProxyMaterial(proxy)
      }
      const masks = this._proxyMaskMaterials.get(proxy)
      if (masks) {
        for (const [material, mask] of masks) {
          if (
            Array.isArray(source.material)
              ? source.material.includes(material)
              : source.material === material
          )
            continue
          mask.dispose()
          masks.delete(material)
        }
      }
      let visible = true
      let attached = false
      for (let ancestor = source; ancestor; ancestor = outlineParent(ancestor)) {
        // A subtree set aside for this render (nothing in it draws itself) is still shown.
        if (!ancestor.visible && !isSetAsideForRender(ancestor)) visible = false
        if (ancestor === this.scene) attached = true
      }
      proxy.geometry = source.geometry
      proxy.material = source.material
      proxy.matrixWorld.copy(source.matrixWorld)
      proxy.layers.mask = source.layers.mask
      // A batched source is drawn by its batch: outline it as if it drew itself.
      if (proxy.layers.isEnabled(BATCHED_LAYER)) proxy.layers.enable(SCENE_LAYER)
      proxy.visible = visible && attached
      proxy.renderOrder = source.renderOrder
      proxy.morphTargetInfluences = source.morphTargetInfluences
      proxy.morphTargetDictionary = source.morphTargetDictionary
      proxy.count = source.count
      if (source.isSprite) proxy.center.copy(source.center)
    }
    return supported
  }

  private _supportsProxies(cache: Set<Object3D>) {
    for (const source of cache) {
      const prototype = Object.getPrototypeOf(source)
      if (
        (prototype !== Mesh.prototype && prototype !== Sprite.prototype) ||
        source.onBeforeRender !== Object3D.prototype.onBeforeRender ||
        source.onAfterRender !== Object3D.prototype.onAfterRender
      ) {
        return false
      }
      for (let ancestor = source; ancestor; ancestor = ancestor.parent) {
        if (
          ancestor.isLOD ||
          (ancestor.isClippingGroup && ancestor.enabled) ||
          (ancestor.isGroup && ancestor.renderOrder !== 0)
        ) {
          return false
        }
      }
    }
    return true
  }

  /** The depth sprite, placed as `source` places its sprites when it does (see `_renderMask`). */
  private _depthSpriteFor(source: any): SpriteNodeMaterial {
    if (!hasPlacedSprites(source)) return this._depthSpriteMaterial
    let depth = this._depthSprites.get(source)
    if (!depth) {
      depth = this._depthSpriteMaterial.clone()
      this._depthSprites.set(source, depth)
    }
    if (copySpritePlacement(source, depth, this._depthSpriteMaterial.colorNode)) {
      depth.needsUpdate = true
    }
    return depth
  }

  private _disposeProxyMaterial(proxy: Mesh | Sprite) {
    for (const mask of this._proxyMaskMaterials.get(proxy)?.values() ?? []) mask.dispose()
    this._proxyMaskMaterials.delete(proxy)
  }

  private _pruneCutoutMasks() {
    for (const [materials, used] of [
      [this._cutoutMasksA, this._usedCutoutMasksA],
      [this._cutoutMasksB, this._usedCutoutMasksB],
    ] as const) {
      for (const [source, mask] of materials) {
        if (used.has(source)) continue
        mask.dispose()
        materials.delete(source)
      }
    }
  }

  private _runEdgePipeline(renderer: any, group: 'A' | 'B') {
    const isA = group === 'A'
    const g = isA ? this._groupA : this._groupB
    const copyMat = isA ? this._copyMatA : this._copyMatB
    const edgeMat = isA ? this._edgeDetectMatA : this._edgeDetectMatB
    const blur1 = isA ? this._blurMat1A : this._blurMat1B
    const blur2 = isA ? this._blurMat2A : this._blurMat2B
    const blurDir = isA ? this._blurDirectionA : this._blurDirectionB
    const blurColorTex = isA ? this._blurColorTexA : this._blurColorTexB
    const compositeMat = isA ? this._compositeMatA : this._compositeMatB

    _quadMesh.material = copyMat
    renderer.setRenderTarget(g.maskDownSample)
    _quadMesh.render(renderer)

    _quadMesh.material = edgeMat
    renderer.setRenderTarget(g.edgeBuffer1)
    _quadMesh.render(renderer)

    blurColorTex.value = g.edgeBuffer1.texture
    blurDir.value.copy(_BLUR_X)
    _quadMesh.material = blur1
    renderer.setRenderTarget(g.blurBuffer1)
    _quadMesh.render(renderer)

    blurColorTex.value = g.blurBuffer1.texture
    blurDir.value.copy(_BLUR_Y)
    renderer.setRenderTarget(g.edgeBuffer1)
    _quadMesh.render(renderer)

    // The second blur supplies only the optional glow. A supplied uniform
    // may change during a drag, even if its current value is zero.
    if ((isA ? this.primaryEdgeGlowNode : this.secondaryEdgeGlowNode) !== undefined) {
      blurColorTex.value = g.edgeBuffer1.texture
      blurDir.value.copy(_BLUR_X)
      _quadMesh.material = blur2
      renderer.setRenderTarget(g.blurBuffer2)
      _quadMesh.render(renderer)

      blurColorTex.value = g.blurBuffer2.texture
      blurDir.value.copy(_BLUR_Y)
      renderer.setRenderTarget(g.edgeBuffer2)
      _quadMesh.render(renderer)
    }
    _quadMesh.material = compositeMat
    renderer.setRenderTarget(g.composite)
    _quadMesh.render(renderer)
  }

  setup(builder: any) {
    if (this._sceneDepthNode) {
      builder.getNodeProperties(this).sceneDepthNode = this._sceneDepthNode
    }
    const reversed = builder.renderer.reversedDepthBuffer
    const depthTexture = this._sceneDepthNode?.value
    const floatDepth = reversed || depthTexture?.type === FloatType
    const depthSamples =
      this._sceneDepthNode && builder.renderer.backend.isWebGPUBackend
        ? (this._sceneDepthNode.passNode?.options.samples ?? builder.renderer.samples)
        : 0
    // ── prepareMask ───────────────────────────────────────────────────────────
    const buildPrepareMask = () => {
      let depth = (this._sceneDepthNode ?? this._depthTexUniform).sample(screenUV).r
      if (this._sceneDepthNode) {
        // The symmetric MSAA sample positions average to the pixel center where
        // the mask rasterizes. Average differences to avoid rounding a sum of
        // nearly-one depths and consuming the one-ULP allowance below.
        let depthOffset = float(0)
        for (let sampleIndex = 1; sampleIndex < depthSamples; sampleIndex++) {
          const sampleDepth = this._sceneDepthNode.sample(screenUV).level(sampleIndex).r
          depthOffset = depthOffset.add(sampleDepth.sub(depth))
        }
        if (depthSamples > 1) depth = depth.add(depthOffset.div(depthSamples))
        // Extract the float exponent for one ULP; a relative epsilon can hide
        // centimetre-scale occlusion at long distances with conventional depth.
        const bias = floatDepth
          ? float(floatBitsToUint(depth.abs()).shiftRight(23).bitAnd(255).max(1)).sub(150).exp2()
          : float(2 ** -24)
        // Both Three builders expose fragCoord.xy; read rasterized z directly
        // so view-Z reconstruction cannot consume the small depth allowance.
        const fragmentDepth = Fn((_, shaderBuilder) =>
          builtin(shaderBuilder.getFragCoord().replace(/\.xy$/, '.z')),
        )()
        const separation = reversed ? depth.sub(fragmentDepth) : fragmentDepth.sub(depth)
        return vec3(0.0, separation.greaterThan(bias).select(1, 0), 1.0)
      }
      const viewZ = this.camera.isPerspectiveCamera
        ? perspectiveDepthToViewZ(depth, this._cameraNear, this._cameraFar)
        : orthographicDepthToViewZ(depth, this._cameraNear, this._cameraFar)
      return vec3(0.0, positionView.z.lessThanEqual(viewZ).select(1, 0), 1.0)
    }

    const maskColorA = buildPrepareMask()
    this._prepareMaskMatA.colorNode = maskColorA
    this._prepareMaskMatA.needsUpdate = true
    this._prepareMaskSpriteMatA.colorNode = maskColorA
    this._prepareMaskSpriteMatA.needsUpdate = true

    const maskColorB = buildPrepareMask()
    this._prepareMaskMatB.colorNode = maskColorB
    this._prepareMaskMatB.needsUpdate = true
    this._prepareMaskSpriteMatB.colorNode = maskColorB
    this._prepareMaskSpriteMatB.needsUpdate = true

    // ── Copy ──────────────────────────────────────────────────────────────────
    this._copyMatA.fragmentNode = this._maskTexA
    this._copyMatA.needsUpdate = true
    this._copyMatB.fragmentNode = this._maskTexB
    this._copyMatB.needsUpdate = true

    // ── Edge detection ────────────────────────────────────────────────────────
    const buildEdgeDetect = (maskDownTex: any) =>
      Fn(() => {
        const resolution = textureSize(maskDownTex)
        const invSize = vec2(1).div(resolution).toVar()
        const uvOffset = vec4(1.0, 0.0, 0.0, 1.0).mul(vec4(invSize, invSize))
        const uvNode = uv()
        const c1 = maskDownTex.sample(uvNode.add(uvOffset.xy)).toVar()
        const c2 = maskDownTex.sample(uvNode.sub(uvOffset.xy)).toVar()
        const c3 = maskDownTex.sample(uvNode.add(uvOffset.yw)).toVar()
        const c4 = maskDownTex.sample(uvNode.sub(uvOffset.yw)).toVar()
        const diff1 = mul(c1.r.sub(c2.r), 0.5)
        const diff2 = mul(c3.r.sub(c4.r), 0.5)
        const d = vec2(diff1, diff2).length()
        const a1 = min(c1.g, c2.g)
        const a2 = min(c3.g, c4.g)
        const visibilityFactor = min(a1, a2)
        // R = visible edge, G = hidden edge (matches OutlineNode convention)
        const edgeColor = visibilityFactor
          .oneMinus()
          .greaterThan(0.001)
          .select(vec3(1, 0, 0), vec3(0, 1, 0))
        return vec4(edgeColor, 1).mul(d)
      })()

    this._edgeDetectMatA.fragmentNode = buildEdgeDetect(this._maskDownTexA)
    this._edgeDetectMatA.needsUpdate = true
    this._edgeDetectMatB.fragmentNode = buildEdgeDetect(this._maskDownTexB)
    this._edgeDetectMatB.needsUpdate = true

    // ── Separable blur ────────────────────────────────────────────────────────
    const MAX_RADIUS = 4

    const gaussianPdf = Fn(([x, sigma]: any[]) =>
      float(0.398_94).mul(exp(float(-0.5).mul(x).mul(x).div(sigma.mul(sigma))).div(sigma)),
    )

    const buildBlur = (maskDownTex: any, blurColorTex: any, blurDir: any, kernelRadius: any) =>
      Fn(() => {
        const resolution = textureSize(maskDownTex)
        const invSize = vec2(1).div(resolution).toVar()
        const uvNode = uv()
        const sigma = kernelRadius.div(2).toVar()
        const weightSum = gaussianPdf(0, sigma).toVar()
        const diffuseSum = blurColorTex.sample(uvNode).mul(weightSum).toVar()
        const delta = blurDir.mul(invSize).mul(kernelRadius).div(MAX_RADIUS).toVar()
        const uvOffset = delta.toVar()
        Loop(
          { start: int(1), end: int(MAX_RADIUS), type: 'int', condition: '<=' },
          ({ i }: any) => {
            const x = kernelRadius.mul(float(i)).div(MAX_RADIUS)
            const w = gaussianPdf(x, sigma)
            diffuseSum.addAssign(
              blurColorTex
                .sample(uvNode.add(uvOffset))
                .add(blurColorTex.sample(uvNode.sub(uvOffset)))
                .mul(w),
            )
            weightSum.addAssign(w.mul(2))
            uvOffset.addAssign(delta)
          },
        )
        return diffuseSum.div(weightSum)
      })()

    this._blurMat1A.fragmentNode = buildBlur(
      this._maskDownTexA,
      this._blurColorTexA,
      this._blurDirectionA,
      this.primaryEdgeThicknessNode,
    )
    this._blurMat1A.needsUpdate = true
    this._blurMat2A.fragmentNode = buildBlur(
      this._maskDownTexA,
      this._blurColorTexA,
      this._blurDirectionA,
      float(MAX_RADIUS),
    )
    this._blurMat2A.needsUpdate = true
    this._blurMat1B.fragmentNode = buildBlur(
      this._maskDownTexB,
      this._blurColorTexB,
      this._blurDirectionB,
      this.secondaryEdgeThicknessNode,
    )
    this._blurMat1B.needsUpdate = true
    this._blurMat2B.fragmentNode = buildBlur(
      this._maskDownTexB,
      this._blurColorTexB,
      this._blurDirectionB,
      float(MAX_RADIUS),
    )
    this._blurMat2B.needsUpdate = true

    // ── Composite ─────────────────────────────────────────────────────────────
    const buildComposite = (maskTex: any, edge1Tex: any, edge2Tex: any, edgeGlowNode: any) =>
      Fn(() =>
        maskTex.r.mul(
          edgeGlowNode === undefined ? edge1Tex : edge1Tex.add(edge2Tex.mul(edgeGlowNode)),
        ),
      )()

    this._compositeMatA.fragmentNode = buildComposite(
      this._maskTexA,
      this._edge1TexA,
      this._edge2TexA,
      this.primaryEdgeGlowNode,
    )
    this._compositeMatA.needsUpdate = true
    this._compositeMatB.fragmentNode = buildComposite(
      this._maskTexB,
      this._edge1TexB,
      this._edge2TexB,
      this.secondaryEdgeGlowNode,
    )
    this._compositeMatB.needsUpdate = true

    return this._textureNodeA
  }

  dispose() {
    this.primaryObjects.length = 0
    this.secondaryObjects.length = 0
    for (const proxy of this._proxiesA.values()) this._disposeProxyMaterial(proxy)
    for (const proxy of this._proxiesB.values()) this._disposeProxyMaterial(proxy)
    this._maskSceneA.clear()
    this._maskSceneB.clear()
    this._proxiesA.clear()
    this._proxiesB.clear()
    this._cacheA.clear()
    this._cacheB.clear()
    for (const mask of this._cutoutMasksA.values()) mask.dispose()
    for (const mask of this._cutoutMasksB.values()) mask.dispose()
    this._cutoutMasksA.clear()
    this._cutoutMasksB.clear()
    this._depthRT.dispose()
    this._groupA.dispose()
    this._groupB.dispose()
    this._depthMaterial.dispose()
    this._depthSpriteMaterial.dispose()
    this._prepareMaskMatA.dispose()
    this._prepareMaskSpriteMatA.dispose()
    this._copyMatA.dispose()
    this._edgeDetectMatA.dispose()
    this._blurMat1A.dispose()
    this._blurMat2A.dispose()
    this._compositeMatA.dispose()
    this._prepareMaskMatB.dispose()
    this._prepareMaskSpriteMatB.dispose()
    this._copyMatB.dispose()
    this._edgeDetectMatB.dispose()
    this._blurMat1B.dispose()
    this._blurMat2B.dispose()
    this._compositeMatB.dispose()
  }

  private _buildCache(objects: Object3D[], cache: Set<Object3D>) {
    cache.clear()
    for (const obj of objects) {
      if (obj instanceof CompilerStandIn) {
        for (const source of obj.compiler.outline(obj.nodeId)) cache.add(source)
        continue
      }
      obj.traverse((child: any) => {
        if (child.isMesh || child.isSprite) cache.add(child)
      })
    }
  }
}

/** A sprite material that places, sizes or cuts its sprites in nodes (an instanced cloud). */
function hasPlacedSprites(material: any): boolean {
  return Boolean(material?.isSpriteNodeMaterial && (material.positionNode || material.scaleNode))
}

/**
 * Gives `mask` the placement, size, rotation and cut-out of `source`'s sprites, coloured
 * `colorNode`. True when anything changed and the mask needs a rebuild.
 */
function copySpritePlacement(source: any, mask: any, colorNode: any): boolean {
  const next = {
    alphaTest: source.alphaTest,
    colorNode,
    opacityNode: source.opacityNode ?? null,
    positionNode: source.positionNode ?? null,
    rotationNode: source.rotationNode ?? null,
    scaleNode: source.scaleNode ?? null,
    sizeAttenuation: source.sizeAttenuation,
  }
  let changed = false
  for (const [key, value] of Object.entries(next)) {
    if (mask[key] === value) continue
    mask[key] = value
    changed = true
  }
  return changed
}

export const mergedOutline = (
  scene: any,
  camera: any,
  params?: ConstructorParameters<typeof MergedOutlineNode>[2],
) => new MergedOutlineNode(scene, camera, params)

export function sanitizeOutlineObjects(objects: Object3D[]) {
  let nextIndex = 0

  for (const object of objects) {
    if (!(object && typeof object.id === 'number' && outlineParent(object))) {
      continue
    }

    objects[nextIndex] = object
    nextIndex++
  }

  objects.length = nextIndex
}
