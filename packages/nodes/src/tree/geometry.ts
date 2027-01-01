import {
  type GeometryContext,
  resolveTreeGround,
  resolveTreeParameters,
  type TreeBark,
  type TreeForm,
  type TreeMesh,
  type TreeNode,
  type TreeParameters,
  type TreeWeather,
} from '@pascal-app/core'
import { markPureRaycast } from '@pascal-app/viewer/geometry'
import {
  BufferAttribute,
  BufferGeometry,
  type DataTexture,
  DoubleSide,
  Group,
  type Intersection,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  type Raycaster,
  type Vector2,
} from 'three'
import { siteContextNodes } from '../shared/site-context'
import { buildTree } from './build'
import { TREE_BARK_TONE } from './mesh-writer'
import {
  disposeTreeAtlas,
  type SprigStyle,
  type TreeSheet,
  treeAtlas,
  treeAtlasUV,
} from './sprig-atlas'
import { type TreeMaterial, weatheredTreeMaterial } from './weather'

type TreeLevel = 'near' | 'far'
type CachedTree = { near: BufferGeometry; far: BufferGeometry; users: number }
const geometries = new Map<string, CachedTree>()
const ownedMaterials = new WeakMap<Mesh, TreeMaterial>()

/** Both detail levels of a live near tree, so the tree system can draw the far one when the
 * tree is small on screen. The near geometry stays the mesh's own for exports and captures. */
export type TreeDetailLevels = {
  near: BufferGeometry
  far: BufferGeometry
  heightM: number
  bark: TreeBark
  weather: TreeWeather
  sheet: TreeSheet
}
const detailLevels = new WeakMap<Mesh, TreeDetailLevels>()

export function treeDetailLevels(mesh: Mesh): TreeDetailLevels | undefined {
  return detailLevels.get(mesh)
}

/** Nodes saved before the bark choice existed draw the painted pear bark. */
export function treeBarkOf(node: Pick<TreeNode, 'bark'>): TreeBark {
  return node.bark ?? 'pear'
}

/** Nodes saved before weather existed stand dry. */
export function treeWeatherOf(node: Pick<TreeNode, 'weather'>): TreeWeather {
  return node.weather ?? 'none'
}

function treeGeometryKey(parameters: TreeParameters, bark: TreeBark): string {
  const {
    form,
    heightM,
    spreadM,
    foliage,
    density,
    branchDensity,
    leafScale,
    trunkThickness,
    season,
    seed,
    gen,
  } = parameters
  const key = [
    form,
    heightM,
    spreadM,
    foliage,
    density,
    branchDensity,
    leafScale,
    trunkThickness,
    seed,
    gen,
    ...(season === 'summer' ? [] : [season]),
  ]
  // The pear key is unchanged, so pear trees keep sharing geometry as before.
  return JSON.stringify(bark === 'pear' ? key : [...key, bark])
}

/** A bark photo carries its own colour: keep the wood's shading and divide out its tone. */
function barkPhotoColours(mesh: TreeMesh): Float32Array {
  const color = mesh.color.slice()
  const wood = (mesh.barkUV.length / 2) * 3
  for (let i = 0; i < wood; i++) color[i] = (color[i] ?? 0) / (TREE_BARK_TONE[i % 3] ?? 1)
  return color
}

const SPRIG_STYLES: Readonly<Record<TreeForm, SprigStyle>> = {
  round: 'broad',
  spreading: 'broad',
  upright: 'small',
  multistem: 'small',
  olive: 'small',
  weeping: 'willow',
  conifer: 'pine',
  cypress: 'pine',
  umbrella: 'pine',
  palm: 'palm',
}

function treeBufferGeometry(
  mesh: TreeMesh,
  form: TreeParameters['form'],
  bark: TreeBark,
): BufferGeometry {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(mesh.position, 3))
  geometry.setAttribute('normal', new BufferAttribute(mesh.normal, 3))
  geometry.setAttribute(
    'color',
    new BufferAttribute(bark === 'pear' ? mesh.color : barkPhotoColours(mesh), 3),
  )
  geometry.setAttribute(
    'uv',
    new BufferAttribute(
      treeAtlasUV(mesh.barkUV, mesh.sprigs, mesh.sprigCorners, SPRIG_STYLES[form]),
      2,
    ),
  )
  geometry.setIndex(new BufferAttribute(mesh.index, 1))
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  geometry.userData.shared = true
  return geometry
}

function acquireTree(parameters: TreeParameters, bark: TreeBark) {
  const key = treeGeometryKey(parameters, bark)
  let cached = geometries.get(key)
  if (!cached) {
    const built = buildTree(parameters)
    cached = {
      near: treeBufferGeometry(built.near, parameters.form, bark),
      far: treeBufferGeometry(built.far, parameters.form, bark),
      users: 0,
    }
    geometries.set(key, cached)
  }
  cached.users++
  const entry = cached
  let released = false
  return {
    entry,
    release() {
      if (released) return
      released = true
      if (--entry.users) return
      geometries.delete(key)
      entry.near.dispose()
      entry.far.dispose()
      if (geometries.size === 0) disposeTreeAtlas()
    },
  }
}

function atlasAlpha(atlas: DataTexture, uv: Vector2): number {
  const { data, width, height } = atlas.image
  if (!data) return 0
  const x = uv.x * width - 0.5
  const y = uv.y * height - 0.5
  const column = Math.floor(x)
  const row = Math.floor(y)
  const alpha = (col: number, line: number) => {
    const texel =
      Math.min(height - 1, Math.max(0, line)) * width + Math.min(width - 1, Math.max(0, col))
    return (data[texel * 4 + 3] ?? 0) / 255
  }
  const lower = alpha(column, row) * (1 - x + column) + alpha(column + 1, row) * (x - column)
  const upper =
    alpha(column, row + 1) * (1 - x + column) + alpha(column + 1, row + 1) * (x - column)
  return lower * (1 - y + row) + upper * (y - row)
}

function treeSilhouetteRaycast(atlas: DataTexture, cutoff: number) {
  return markPureRaycast(function raycast(
    this: Mesh,
    raycaster: Raycaster,
    intersections: Intersection[],
  ) {
    const hits: Intersection[] = []
    Mesh.prototype.raycast.call(this, raycaster, hits)
    for (const hit of hits)
      if (hit.uv && atlasAlpha(atlas, hit.uv) >= cutoff) intersections.push(hit)
  })
}

/** The one look every tree draws with, alone or in a batch; rain and snow add to it. */
export function createTreeMaterial(
  bark: TreeBark = 'pear',
  weather: TreeWeather = 'none',
  sheet: TreeSheet = 'leaves',
): TreeMaterial {
  if (weather !== 'none') return weatheredTreeMaterial(treeAtlas(bark, sheet), weather)
  const material = new MeshStandardMaterial({
    vertexColors: true,
    map: treeAtlas(bark, sheet),
    // Keep surviving fragments opaque when the browser composites the canvas over the page.
    alphaTest: 0.29,
    roughness: 0.88,
    metalness: 0,
    side: DoubleSide,
  })
  material.name = 'tree-foliage-and-wood'
  return material
}

function buildTreeLevel(
  node: TreeNode,
  ctx: Partial<GeometryContext> | undefined,
  level: TreeLevel,
): Group {
  const group = new Group()
  group.name = 'tree-geometry'
  const parameters = resolveTreeParameters(node)
  const bark = treeBarkOf(node)
  const weather = treeWeatherOf(node)
  const sheet = parameters.form === 'palm' ? 'palm' : 'leaves'
  const lease = acquireTree(parameters, bark)
  // Each subtree owns its ordinary material; its disposal releases one shared geometry lease.
  const material = createTreeMaterial(bark, weather, sheet)
  material.addEventListener('dispose', lease.release)
  const mesh = new Mesh(lease.entry[level], material)
  // Selection highlights may replace the material, but not the tree's leaf silhouette.
  mesh.raycast = treeSilhouetteRaycast(treeAtlas(bark, sheet), material.alphaTest)
  ownedMaterials.set(mesh, material)
  if (level === 'near')
    detailLevels.set(mesh, {
      near: lease.entry.near,
      far: lease.entry.far,
      heightM: parameters.heightM,
      bark,
      weather,
      sheet,
    })
  mesh.name = `tree-${level}`
  mesh.position.y = resolveTreeGround(node, siteContextNodes(node, ctx)).heightAt(
    node.position[0],
    node.position[2],
  )
  mesh.castShadow = true
  mesh.receiveShadow = true
  // A selected mesh can temporarily carry a highlight material. Release its original too
  // when actually detached, but not during GeometrySystem's synchronous reparenting.
  mesh.addEventListener('removed', () =>
    queueMicrotask(() => {
      if (!mesh.parent) material.dispose()
    }),
  )
  group.add(mesh)
  return group
}

/** Imperative GeometrySystem children are not React children; their renderer owns unmount. */
export function disposeTreeResources(root: Object3D): void {
  root.traverse((object) => {
    if (object instanceof Mesh) ownedMaterials.get(object)?.dispose()
  })
}

/** The generic renderer supplies XZ; only the ground-derived Y belongs to this local mesh. */
export function buildTreeGeometry(node: TreeNode, ctx?: Partial<GeometryContext>): Group {
  return buildTreeLevel(node, ctx, 'near')
}

/** Explicit ordinary geometry contract, like near; no automatic distance switching. */
export function buildTreeFarGeometry(node: TreeNode, ctx?: Partial<GeometryContext>): Group {
  return buildTreeLevel(node, ctx, 'far')
}
