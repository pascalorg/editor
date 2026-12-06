import {
  type ColorPreset,
  createDefaultMaterial,
  createSurfaceRoleMaterial,
  materialCastsShadow,
  OVERLAY_LAYER,
  type RenderShading,
} from '@pascal-app/viewer'
import {
  BackSide,
  type BufferAttribute,
  type BufferGeometry,
  FrontSide,
  type InterleavedBufferAttribute,
  type Material,
  type Mesh,
  type MeshStandardMaterial,
  type Object3D,
  SRGBColorSpace,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { createRobotDisposer } from './dispose'
import { forEachObject } from './walk'

export type RobotAppearance = {
  shading: RenderShading
  textures: boolean
  colorPreset: ColorPreset
  sceneTheme?: string
}

type Authored = Material | Material[]

const noRaycast = () => {}

const materialList = (material: Authored) => (Array.isArray(material) ? material : [material])

/** Swaps each triangle's last two vertices; normals also turn round. */
function wind(attribute: BufferAttribute | InterleavedBufferAttribute, negate: boolean) {
  for (let vertex = 0; vertex + 2 < attribute.count; vertex += 3)
    for (let k = 0; k < attribute.itemSize; k++) {
      const b = attribute.getComponent(vertex + 1, k)
      attribute.setComponent(vertex + 1, k, attribute.getComponent(vertex + 2, k))
      attribute.setComponent(vertex + 2, k, b)
    }
  if (negate)
    for (let vertex = 0; vertex < attribute.count; vertex++)
      for (let k = 0; k < attribute.itemSize; k++)
        attribute.setComponent(vertex, k, -attribute.getComponent(vertex, k))
}

/** The triangles of `source` as seen from behind, one vertex each, in the order `toNonIndexed` gives. */
function backOf(source: BufferGeometry): BufferGeometry {
  const back = source.index ? source.toNonIndexed() : source.clone()
  for (const [name, attribute] of Object.entries(back.attributes))
    wind(attribute, name === 'normal')
  for (const [name, targets] of Object.entries(back.morphAttributes))
    for (const target of targets) wind(target, name === 'normal')
  return back
}

/**
 * The viewer draws every surface front side only (authored-objects.md), so a loaded mesh whose
 * material is double- or back-sided gets its back faces baked into its geometry: its triangles
 * again, wound the other way with their normals negated (a back-sided material keeps only that
 * copy, per geometry group). Its materials turn front-sided once every mesh of the file is baked,
 * so meshes sharing one double-sided material all keep their backs.
 */
function bakeBackFaces(root: Object3D) {
  const sided: Mesh[] = []
  forEachObject(root, (object) => {
    const mesh = object as Mesh
    if (mesh.isMesh && materialList(mesh.material).some((material) => material.side !== FrontSide))
      sided.push(mesh)
  })
  if (sided.length === 0) return
  const replaced = new Set<BufferGeometry>()
  for (const mesh of sided) {
    const source = mesh.geometry
    const back = backOf(source)
    replaced.add(source)
    if (!Array.isArray(mesh.material)) {
      if (mesh.material.side === BackSide) mesh.geometry = back
      else {
        const front = source.index ? source.toNonIndexed() : source.clone()
        mesh.geometry = mergeGeometries([front, back]) ?? source
        front.dispose()
        back.dispose()
      }
      continue
    }
    // Several materials draw by geometry group: each group keeps the sides its material has.
    const front = source.index ? source.toNonIndexed() : source.clone()
    const both = mergeGeometries([front, back]) ?? source
    const count = front.getAttribute('position').count
    front.dispose()
    back.dispose()
    if (both !== source) {
      both.clearGroups()
      for (const group of source.groups) {
        const side = mesh.material[group.materialIndex ?? 0]?.side ?? FrontSide
        const length = Math.min(group.count, count - group.start)
        if (side !== BackSide) both.addGroup(group.start, length, group.materialIndex)
        if (side !== FrontSide) both.addGroup(count + group.start, length, group.materialIndex)
      }
    }
    mesh.geometry = both
  }
  for (const mesh of sided)
    for (const material of materialList(mesh.material)) material.side = FrontSide
  forEachObject(root, (object) => replaced.delete((object as Mesh).geometry))
  for (const geometry of replaced) geometry.dispose()
}

/**
 * Shows a built robot the way the viewer shows its own surfaces. With textures off every surface
 * takes the themed furnishing colour. With textures on, a colour the builder made from the URDF
 * becomes the viewer's material for the shading, and a loaded file's own materials (Collada,
 * glTF) are kept as authored, maps and all, drawn front-sided with any back faces baked into the
 * geometry (`bakeBackFaces`). A placement ghost is translucent,
 * on the overlay layer and never hit. Meshes are adopted as they arrive.
 */
export function createRobotAppearance({ ghost }: { ghost: boolean }) {
  // Each adopted mesh and the material it came with, and the subtrees adopted.
  const meshes = new Map<Mesh, Authored>()
  const roots = new Set<Object3D>()
  const disposer = createRobotDisposer()
  let appearance: RobotAppearance | null = null
  let resolved = new Map<Material, Material>()
  let owned = new Set<Material>()

  const derive = (authored: Material, current: RobotAppearance): Material => {
    const known = resolved.get(authored)
    if (known) return known
    let material: Material
    if (!current.textures) {
      material = createSurfaceRoleMaterial(
        'furnishing',
        current.colorPreset,
        FrontSide,
        current.sceneTheme,
      )
    } else if (authored.userData.robotUrdfMaterial) {
      const colour = authored as MeshStandardMaterial
      material = createDefaultMaterial(
        `#${colour.color.getHexString(SRGBColorSpace)}`,
        colour.roughness,
        current.shading,
      )
      material.transparent = colour.transparent
      material.opacity = colour.opacity
      owned.add(material)
    } else {
      material = authored
    }
    if (ghost) {
      material = material.clone()
      material.transparent = true
      material.opacity = 0.5
      material.depthWrite = false
      owned.add(material)
    }
    resolved.set(authored, material)
    return material
  }

  const assign = (mesh: Mesh, authored: Authored, current: RobotAppearance) => {
    mesh.material = Array.isArray(authored)
      ? authored.map((material) => derive(material, current))
      : derive(authored, current)
    mesh.castShadow = !ghost && materialCastsShadow(mesh.material)
    mesh.receiveShadow = !ghost
  }

  return {
    /** Takes in a subtree's meshes (the built tree, then each mesh as it loads). */
    adopt(object: Object3D) {
      roots.add(object)
      bakeBackFaces(object)
      forEachObject(object, (child) => {
        if (ghost) {
          child.layers.set(OVERLAY_LAYER)
          child.raycast = noRaycast
        }
        const mesh = child as Mesh
        if (!mesh.isMesh || meshes.has(mesh)) return
        meshes.set(mesh, mesh.material)
        if (appearance) assign(mesh, mesh.material, appearance)
      })
    },
    apply(next: RobotAppearance) {
      const previous = owned
      appearance = next
      resolved = new Map()
      owned = new Set()
      for (const [mesh, authored] of meshes) assign(mesh, authored, next)
      for (const material of previous) material.dispose()
    },
    /**
     * Frees everything the robot owns: geometry, the materials it was built or loaded with and
     * their textures, and the materials made here; never the viewer's shared ones.
     */
    dispose() {
      for (const root of roots)
        disposer.object(root, (object) =>
          meshes.has(object as Mesh) ? meshes.get(object as Mesh) : object.material,
        )
      for (const material of owned) disposer.material(material)
      roots.clear()
      meshes.clear()
      resolved.clear()
      owned.clear()
    },
  }
}

export type RobotAppearanceController = ReturnType<typeof createRobotAppearance>
