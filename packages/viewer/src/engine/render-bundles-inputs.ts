import {
  type BufferGeometry,
  type Color,
  type EventDispatcher,
  InstancedMesh,
  type Light,
  type Mesh,
  StaticDrawUsage,
  type Texture,
  type Vector2,
} from 'three'
import type {
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  Node,
  UniformGroupNode,
  WebGPURenderer,
} from 'three/webgpu'
import { instanceVersion } from '../lib/linked-visual'
import { isPomNode, resolvePomHeight } from '../lib/pbr-pom'
import type { List } from './render-bundles-types'

// A dispose can destroy GPU buffers even if the owner reuses the same JS object.
// Listen without capturing a renderer or a scene in a long-lived material.
const disposed = new WeakMap<object, number>()
function invalidate({ target }: { target: object }) {
  disposed.set(target, (disposed.get(target) ?? 0) + 1)
}
export function generation(resource: EventDispatcher<{ dispose: {} }>) {
  let n = disposed.get(resource)
  if (n === undefined) {
    resource.addEventListener('dispose', invalidate)
    n = 0
    disposed.set(resource, n)
  }
  return n
}

// Compare exact inputs, including writes that don't increment Material.version. Only once per
// shared resource per projection. Never hash a large position/index buffer on the render thread.
export class Inputs {
  private values: unknown[] = []
  private cursor = 0
  private changed = false
  version = 0
  order = -1
  checked = 0
  stable = false
  allowed = false

  add(value: unknown) {
    if (this.values[this.cursor] !== value) {
      this.values[this.cursor] = value
      this.changed = true
    }
    this.cursor++
  }

  instances(mesh: Mesh) {
    if (mesh instanceof InstancedMesh) {
      this.add(generation(mesh))
      this.add(mesh.count)
      this.add(mesh.instanceMatrix)
      this.add(instanceVersion(mesh))
      this.add(mesh.instanceMatrix.usage)
      this.add(mesh.instanceColor)
      this.add(mesh.instanceColor?.version)
    }
  }

  vector(value?: Vector2 | null) {
    this.add(value?.x)
    this.add(value?.y)
  }

  color(value?: Color) {
    this.add(value?.r)
    this.add(value?.g)
    this.add(value?.b)
  }

  light(light: Light) {
    this.add(light)
    this.add(light.castShadow)
    this.add((light as Light & { shadow?: { map: unknown } }).shadow?.map)
  }

  texture(map: Texture | undefined | null) {
    this.add(map)
    if (!map) return
    this.add(generation(map))
    this.add(map.version)
    this.add(map.pmremVersion)
    this.add(map.source)
    this.add(map.source.version)
    this.add(map.format)
    this.add(map.type)
    this.add(map.flipY)
    this.add(map.mapping)
    this.add(map.wrapS)
    this.add(map.wrapT)
    this.add(map.magFilter)
    this.add(map.minFilter)
    this.add(map.anisotropy)
    this.add(map.colorSpace)
    this.add(map.channel)
    this.add(map.generateMipmaps)
    this.add(map.matrixAutoUpdate)
    this.vector(map.offset)
    this.vector(map.repeat)
    this.add(map.rotation)
    this.vector(map.center)
    if (!map.matrixAutoUpdate) for (const n of map.matrix.elements) this.add(n)
  }

  finish() {
    this.stable = !this.changed && this.cursor === this.values.length
    if (!this.stable) this.version++
    this.values.length = this.cursor
    this.cursor = 0
    this.changed = false
    return this.stable
  }
}

export function geometryReady(g: BufferGeometry, state: Inputs) {
  state.add(g.index)
  state.add(g.index?.version)
  state.add(g.drawRange.start)
  state.add(g.drawRange.count)
  let fixed = g.index == null || g.index.usage === StaticDrawUsage
  for (const name in g.attributes) {
    const attribute = g.attributes[name]!
    const buffer = 'data' in attribute ? attribute.data : attribute
    fixed &&= buffer.usage === StaticDrawUsage
    state.add(attribute)
    state.add(buffer)
    state.add(buffer.version)
  }
  state.finish()
  return fixed
}

const maps = [
  'map',
  'aoMap',
  'lightMap',
  'bumpMap',
  'normalMap',
  'displacementMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'envMap',
  'specularMap',
  'clearcoatMap',
  'clearcoatRoughnessMap',
  'clearcoatNormalMap',
  'diffuseRoughnessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'anisotropyMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'specularColorMap',
  'specularIntensityMap',
  'thicknessMap',
  'transmissionMap',
] as const

const surfaceNodes = [
  'opacityNode',
  'envNode',
  'contextNode',
  'lightsNode',
  'receivedShadowNode',
  'colorNode',
  'normalNode',
  'aoNode',
  'emissiveNode',
  'metalnessNode',
  'roughnessNode',
  'clearcoatNode',
  'clearcoatRoughnessNode',
  'clearcoatNormalNode',
  'diffuseRoughnessNode',
  'iridescenceNode',
  'iridescenceIORNode',
  'iridescenceThicknessNode',
  'anisotropyNode',
  'sheenNode',
  'sheenRoughnessNode',
  'specularColorNode',
  'specularIntensityNode',
  'iorNode',
  'retroreflectivityNode',
  'thicknessNode',
  'attenuationColorNode',
  'attenuationDistanceNode',
  'dispersionNode',
] as const

function staticTexture(texture: Texture | undefined | null) {
  return (
    !texture ||
    (!('isVideoTexture' in texture) &&
      !('isFramebufferTexture' in texture) &&
      !('isStorageTexture' in texture) &&
      !texture.isRenderTargetTexture &&
      !texture.userData.pendingLoad)
  )
}

// Cache edges, not the root's transitive closure. A child can advance its
// version or replace a TextureNode.value independently of its parent.
const edges = new WeakMap<Node, { version: number; children: Node[] }>()
function graphReady(nodes: Set<Node>, state: Inputs) {
  let fixed = true
  for (const node of nodes) {
    state.add(node)
    // UniformGroupNode.update increments version per object/render/frame.
    // Its data is refreshed on replay. Only a group change affects the layout.
    if ('isUniformGroup' in node) {
      const group = node as UniformGroupNode
      state.add(group.name)
      state.add(group.shared)
      state.add(group.updateType)
      continue
    }
    if (
      'isPassNode' in node ||
      'isComputeNode' in node ||
      'isStorageBufferNode' in node ||
      'isStorageTextureNode' in node
    )
      return false
    state.add(node.version)
    // The r187 Fn proxy forwards reads but cannot own EventDispatcher listeners.
    if (typeof node !== 'function') state.add(generation(node))
    // Context entries and LightsNode._lights can change without needsUpdate.
    if ('isContextNode' in node) {
      const context = node as NonNullable<MeshStandardNodeMaterial['contextNode']>
      if (context.node) nodes.add(context.node)
      const values = context.value as Record<string, unknown>
      for (const key in values) {
        const entry = values[key]
        state.add(key)
        state.add(entry)
        if ((entry as Node | null)?.isNode) nodes.add(entry as Node)
        if ((entry as Texture | null)?.isTexture) {
          fixed &&= staticTexture(entry as Texture)
          state.texture(entry as Texture)
        }
      }
      continue
    }
    const value = (node as Node & { value?: Texture }).value
    if (value?.isTexture) {
      fixed &&= staticTexture(value)
      state.texture(value)
    } else if ('isTextureNode' in node) return false
    if ('getLights' in node && typeof node.getLights === 'function') {
      for (const light of node.getLights()) {
        if (light.isNode) nodes.add(light)
        else {
          state.light(light)
          fixed &&= staticTexture(light.map)
          state.texture(light.map)
          if (light.colorNode) nodes.add(light.colorNode)
        }
      }
    }
    // Fn is a callable proxy whose own properties omit its shader node.
    const shader = (node as Node & { shaderNode?: Node }).shaderNode
    if (shader) nodes.add(shader)
    let cached = edges.get(node)
    if (cached?.version !== node.version) {
      cached = { version: node.version, children: node.getChildren() }
      edges.set(node, cached)
    }
    for (const child of cached.children) nodes.add(child)
  }
  return fixed
}

// Physical is the superset. Missing properties on basic, Lambert and standard are
// stable undefined slots. Check once per shared material, not per leaf.
export function materialReady(
  mat: MeshPhysicalNodeMaterial & { specularMap?: Texture; refractionRatio?: number },
  state: Inputs,
) {
  state.add(mat.version)
  state.add(mat.side)
  state.add(mat.opacity)
  state.add(mat.forceSinglePass)
  state.add(mat.transparent)
  state.add(mat.depthWrite)
  state.add(mat.userData.isGlass)
  state.add(mat.userData.isOpeningGlass)
  state.color(mat.color)
  state.color(mat.emissive)
  state.add(mat.emissiveIntensity)
  state.add(mat.metalness)
  state.add(mat.roughness)
  state.vector(mat.normalScale)
  state.add(mat.bumpScale)
  state.add(mat.displacementScale)
  state.add(mat.displacementBias)
  state.add(mat.aoMapIntensity)
  state.add(mat.lightMapIntensity)
  state.add(mat.envMapIntensity)
  state.add(mat.normalMapType)
  state.add(mat.flatShading)
  state.add(mat.vertexColors)
  state.add(mat.fog)
  state.add(mat.lights)
  state.add(mat.dithering)
  state.add(mat.premultipliedAlpha)
  state.add(mat.blending)
  state.add(mat.toneMapped)
  state.add(mat.envMapRotation?.x)
  state.add(mat.envMapRotation?.y)
  state.add(mat.envMapRotation?.z)
  state.add(mat.envMapRotation?.order)
  state.add(mat.reflectivity)
  state.add(mat.refractionRatio)
  state.add(mat.userData.__packedRoughnessId)
  state.add(mat.userData.noRooms)
  state.add(mat.userData.pascalImportedUnlit)
  state.add(mat.userData.__pomHeightId)
  state.add(mat.userData.__pomHeightChannel)
  state.add(mat.userData.__pomScale)
  if (mat.isMeshPhysicalNodeMaterial) {
    state.add(mat.clearcoat)
    state.add(mat.clearcoatRoughness)
    state.vector(mat.clearcoatNormalScale)
    state.add(mat.diffuseRoughness)
    state.add(mat.ior)
    state.add(mat.iridescence)
    state.add(mat.iridescenceIOR)
    state.add(mat.iridescenceThicknessMinimum)
    state.add(mat.iridescenceThicknessMaximum)
    state.add(mat.anisotropy)
    state.add(mat.anisotropyRotation)
    state.add(mat.sheen)
    state.color(mat.sheenColor)
    state.add(mat.sheenRoughness)
    state.color(mat.specularColor)
    state.add(mat.specularIntensity)
    state.add(mat.retroreflectivity)
    state.add(mat.dispersion)
    state.add(mat.thickness)
    state.add(mat.attenuationDistance)
    state.color(mat.attenuationColor)
  }
  const height = resolvePomHeight(mat)
  let fixed = staticTexture(height) && (mat.userData.__pomHeightId == null || !!height)
  state.texture(height)
  if (mat.isNodeMaterial) {
    let graph: Set<Node> | undefined
    for (const key of surfaceNodes) {
      const node = mat[key]
      state.add(node)
      if (!node) continue
      // receivedShadowNode may also be a plain setup callback.
      const root = node as Node
      if (!root.isNode) continue
      if (isPomNode(root)) {
        state.add(root.version)
        fixed &&= !!height
        continue
      }
      graph ??= new Set()
      graph.add(root)
    }
    if (graph) fixed &&= graphReady(graph, state)
  }
  for (const key of maps) {
    const texture = mat[key]
    fixed &&= staticTexture(texture)
    state.texture(texture)
  }
  state.finish()
  return fixed
}

/** What every draw of a projected list is recorded with. */
export function passInputs(renderer: WebGPURenderer, list: List, pass: Inputs) {
  const { scene, camera } = list
  const target = renderer.getRenderTarget()
  pass.add(scene)
  pass.add(camera)
  pass.add(camera.layers.mask)
  const mrt = renderer.getMRT()
  pass.add(mrt)
  pass.add(mrt?.version)
  pass.add(renderer.getRenderObjectFunction())
  pass.add(renderer.contextNode)
  pass.add(renderer.contextNode.version)
  pass.add(renderer.sortObjects)
  pass.add(renderer.shadowMap.enabled)
  pass.add(renderer.shadowMap.type)
  pass.add(target)
  pass.add(target?.width ?? renderer.domElement.width)
  pass.add(target?.height ?? renderer.domElement.height)
  // Replay refreshes uniforms and validates bind-group replacements before submission.
  pass.texture(scene.environment)
  pass.add(scene.environmentNode)
  pass.add(scene.environmentNode?.version)
  pass.add(scene.fogNode)
  pass.add(scene.fogNode?.version)
  pass.add(scene.fog)
  pass.add(list.lightsNode)
  pass.add(renderer.lighting)
}
