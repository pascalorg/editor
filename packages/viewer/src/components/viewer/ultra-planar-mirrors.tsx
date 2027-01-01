import { sceneRegistry } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useLayoutEffect, useMemo } from 'react'
import { type Camera, type Material, Matrix4, type Mesh, type Object3D, Vector3 } from 'three'
import { sceneCompilers } from '../../engine/compiler/scene-geometry'
import { traverseCompiled } from '../../engine/compiler/stand-in'
import { isStaticPresentationUltra } from '../../lib/daylight/ultra-csm'
import { type MirrorSite, pickMirrors } from '../../lib/daylight/ultra-mirror-picker'
import {
  type AttachedPlanarMirror,
  createPlanarMirrorMaterial,
} from '../../lib/daylight/ultra-planar-mirror'
import { createPresentationTopology } from '../../lib/daylight/ultra-sdf-volume'
import useViewer from '../../store/use-viewer'

const MAX_ACTIVE_PLANAR_MIRRORS = 2

type Surface = {
  name: string
  material: Material | Material[]
  userData?: { isMirror?: unknown }
}

function isMirrorCandidate({ name, material, userData }: Surface): boolean {
  if (Array.isArray(material) && material.length !== 1) return false
  const mat = Array.isArray(material) ? material[0] : material
  if (!mat) return false
  if (mat.userData?.isPlanarMirror) return false
  if (userData?.isMirror === true || mat.userData?.isMirror === true) return true
  const std = mat as Material & { metalness?: number; roughness?: number; transparent?: boolean }
  return (
    !std.transparent &&
    (std.metalness ?? 0) >= 0.85 &&
    (std.roughness ?? 1) <= 0.1 &&
    `${name} ${mat.name}`.toLowerCase().includes('mirror')
  )
}

function mirrorLocalNormal(mesh: Mesh): Vector3 {
  const custom = mesh.userData?.mirrorNormal
  if (Array.isArray(custom) && custom.length === 3) {
    return new Vector3(custom[0], custom[1], custom[2]).normalize()
  }
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
  const bb = mesh.geometry.boundingBox
  if (bb) {
    const sx = bb.max.x - bb.min.x
    const sy = bb.max.y - bb.min.y
    const sz = bb.max.z - bb.min.z
    if (sx <= sy && sx <= sz) return new Vector3(1, 0, 0)
    if (sy <= sx && sy <= sz) return new Vector3(0, 1, 0)
  }
  return new Vector3(0, 0, 1)
}

/** Every mirror in the scene. A compiled one shares its page with other parts: it is its own proxy. */
function mirrorSites(scene: Object3D): MirrorSite[] {
  const sites: MirrorSite[] = []
  const add = (mesh: Mesh) => sites.push({ mesh, normal: mirrorLocalNormal(mesh) })
  traverseCompiled(
    scene,
    (object) => {
      const mesh = object as Mesh
      if (!mesh.isMesh || !mesh.geometry || mesh.userData.compilerPage) return
      if (isMirrorCandidate(mesh)) add(mesh)
    },
    () => {},
  )
  for (const compiler of sceneCompilers(scene, sceneRegistry))
    for (const slot of compiler.identity.slots.values()) {
      const { part, material, pickOnly } = slot.primitive
      if (pickOnly || part.metadata?.shadowOnly) continue
      const surface = { name: part.name ?? '', material, userData: part.metadata }
      if (isMirrorCandidate(surface)) add(compiler.proxy(slot))
    }
  return sites
}

/**
 * Automatically upgrades interior mirror meshes (`userData.isMirror = true` or mirror-named
 * polished specular panes) to a cached half-res planar reflection pass on Ultra WebGPU,
 * restoring original materials and disposing ReflectorNodes on teardown or quality switch.
 */
export function UltraPlanarMirrors() {
  const enabled = useViewer(isStaticPresentationUltra)
  const gl = useThree((s) => s.gl)
  const webgpu = (gl as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend
    ?.isWebGPUBackend
  return enabled && webgpu ? <PresentationMirrors /> : null
}

function PresentationMirrors() {
  const scene = useThree((s) => s.scene)
  const invalidate = useThree((s) => s.invalidate)
  const mirrors = useMemo(() => {
    const topology = createPresentationTopology(scene, invalidate)
    let generation: number | null = null
    let sites: MirrorSite[] = []
    const lastView = new Matrix4()
    const attached = new Map<
      MirrorSite,
      { original: Material | Material[]; mirror: AttachedPlanarMirror }
    >()
    function release(site: MirrorSite) {
      const { original, mirror } = attached.get(site)!
      if (site.mesh.material === mirror.material) site.mesh.material = original
      mirror.dispose()
      attached.delete(site)
    }
    function clear() {
      generation = null
      sites = []
      for (const site of [...attached.keys()]) release(site)
    }
    function update({ camera }: { camera: Camera }) {
      const next = topology()
      if (next !== generation) {
        clear()
        if (next === null) return
        generation = next
        sites = mirrorSites(scene)
      } else if (lastView.equals(camera.matrixWorld)) return
      lastView.copy(camera.matrixWorld)
      if (!sites.length) return
      const picked = pickMirrors(sites, attached, camera, MAX_ACTIVE_PLANAR_MIRRORS)
      for (const site of [...attached.keys()]) if (!picked.includes(site)) release(site)
      for (const site of picked) {
        if (attached.has(site)) continue
        const { mesh, normal } = site
        const original = mesh.material
        const source = Array.isArray(original) ? original[0]! : original
        const mirror = createPlanarMirrorMaterial({ source, mesh, localNormal: normal })
        mesh.material = mirror.material
        attached.set(site, { original, mirror })
      }
    }
    return { update, clear }
  }, [scene, invalidate])
  useLayoutEffect(() => mirrors.clear, [mirrors])
  useFrame(mirrors.update, 6)
  return null
}
