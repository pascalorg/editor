import { type AnyNodeId, sceneRegistry, useScene } from '@pascal-app/core'
import type { Material, Mesh, Object3D } from 'three'
import { materialEmissive, smoothstep, uniform, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import type { CompilerStandIn } from '../../engine/compiler/stand-in'
import { isHighlight } from '../editor-highlight'
import { PROCEDURAL_EMISSIVE_FLAG } from '../procedural-emission'
import { heldReasons } from '../scene-visibility'
import {
  type EmitterHandle,
  managedEmitter,
  manageEmitter,
  releaseEmitter,
  updateEmitter,
} from './emitter-table'
import { lampFeeds } from './room-scene'
import { daylightUniforms } from './runtime'

type EmitterMaterial = Material & {
  emissive?: { getHex(): number }
  emissiveIntensity?: number
}

function isEmitter(material: EmitterMaterial): boolean {
  return (
    !material.transparent &&
    // An editor highlight's tint isn't a glow: a selected lamp's frame must not light up.
    !isHighlight(material) &&
    !!material.emissive &&
    material.emissive.getHex() !== 0 &&
    (Boolean(material.userData?.[PROCEDURAL_EMISSIVE_FLAG]) ||
      (material.emissiveIntensity ?? 1) > 0)
  )
}

function emissiveMeshes(root: Object3D): Mesh[] {
  const out: Mesh[] = []
  root.traverse((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh || !mesh.material) return
    const materials = (
      Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    ) as EmitterMaterial[]
    if (managedEmitter(mesh) || materials.some(isEmitter)) out.push(mesh)
  })
  return out
}

/**
 * A lamp's private emitter material: the exported hue at a fixed display brightness (× display
 * white, ÷ exposure) while its lamp is on — always reads as lit and blooms; dark when off, even
 * by day. Dark emissive parts (cords, trims) stay dark.
 */
function lampEmitterMaterial(source: EmitterMaterial, on: { value: number }): Material {
  const material = new MeshStandardNodeMaterial()
  for (const key of Object.keys(source)) {
    if (
      key === 'type' ||
      key === 'uuid' ||
      key === 'id' ||
      key === 'defines' ||
      key === 'version' ||
      key === '_version' ||
      key === '_listeners' ||
      key === 'needsUpdate'
    )
      continue
    ;(material as unknown as Record<string, unknown>)[key] = (
      source as unknown as Record<string, unknown>
    )[key]
  }
  material.name = source.name
  material.userData = { ...source.userData, daylightLampMaterial: true }
  const emissive: any = materialEmissive
  const lum = emissive.dot(vec3(0.2126, 0.7152, 0.0722)).max(1e-4)
  material.emissiveNode = emissive
    .div(lum)
    .mul(smoothstep(0.02, 0.08, lum))
    .mul(on)
    .mul(daylightUniforms.emitterDisplay)
    .mul(daylightUniforms.emitterExpInv)
  return material
}

export function materialsMatch(a: Material | Material[], b: Material | Material[]): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
  }
  return false
}

type LampEmitter = {
  original: Material | Material[]
  installed: Material | Material[]
  clones: Material[]
  switchKey: string
  on: ReturnType<typeof uniform>
}
const lampEmitters = new Map<Mesh, LampEmitter>()
const managedSwitches = new Map<EmitterHandle, string[]>()
const harvestedEmitters = new Map<Mesh, EmitterHandle>()
let emitterGeneration = 0

function canManageHarvested(mesh: Mesh) {
  // A batched source needs an explicit placement from the compiler. A per-draw uniform
  // would otherwise switch all placements together.
  if (
    'isInstancedMesh' in mesh ||
    'isBatchedMesh' in mesh ||
    heldReasons(mesh)?.has('batched') ||
    mesh.userData.compilerProxy ||
    mesh.userData.compilerPage ||
    mesh.userData.compilerStandIn
  )
    return false
  const previous = lampEmitters.get(mesh)
  const source =
    previous && materialsMatch(previous.installed, mesh.material)
      ? previous.original
      : mesh.material
  return (Array.isArray(source) ? source : [source]).every(
    (material) =>
      !isEmitter(material) ||
      (('isMeshStandardMaterial' in material || 'isMeshStandardNodeMaterial' in material) &&
        !('emissiveNode' in material && material.emissiveNode)),
  )
}

export function updateManagedSwitches(lit: ReadonlySet<string>) {
  for (const [handle, keys] of managedSwitches) {
    if (managedEmitter(handle.source) !== handle) managedSwitches.delete(handle)
    else
      updateEmitter(
        handle,
        keys.some((key) => lit.has(key)),
        handle.generation,
      )
  }
}
const lampCloneRefCounts = new Map<Material, number>()

function retainLampClones(clones: readonly Material[]) {
  for (const clone of clones) {
    lampCloneRefCounts.set(clone, (lampCloneRefCounts.get(clone) ?? 0) + 1)
  }
}

function releaseLampClones(clones: readonly Material[]) {
  for (const clone of clones) {
    const remaining = (lampCloneRefCounts.get(clone) ?? 1) - 1
    if (remaining <= 0) {
      lampCloneRefCounts.delete(clone)
      clone.dispose()
    } else {
      lampCloneRefCounts.set(clone, remaining)
    }
  }
}

/** What a lamp can be a part of. A storey or a wall only carries it, beside other lamps. */
const LAMP_HOSTS = ['item', 'door', 'window'] as const
function isLampHost(object: Object3D): boolean {
  const id = object.userData.compilerStandIn
    ? (object as CompilerStandIn).nodeId
    : sceneRegistry.mountedId(object)
  return !!id && LAMP_HOSTS.some((kind) => sceneRegistry.byType[kind]?.has(id))
}

const compiledLamps = new Map<
  CompilerStandIn,
  { parts?: object; on: ReturnType<typeof uniform>; release: () => void }
>()

/** A compiled lamp has no meshes of its own: its glowing parts are drawn apart while it is fed. */
function syncCompiledLamps(frames: ReadonlyMap<CompilerStandIn, boolean>) {
  for (const [frame, lit] of frames) {
    const parts = frame.compiler.identity.nodes.get(frame.nodeId)
    let lamp = compiledLamps.get(frame)
    if (!lamp || lamp.parts !== parts) {
      lamp?.release()
      const on = uniform(0)
      const release = frame.compiler.previewDraws(frame.nodeId, (_, entry) => {
        if (!isEmitter(entry.material as EmitterMaterial)) return
        const material = lampEmitterMaterial(entry.material as EmitterMaterial, on)
        return { material, dispose: () => material.dispose() }
      })
      lamp = { parts, release, on }
      compiledLamps.set(frame, lamp)
    }
    lamp.on.value = lit ? 1 : 0
  }
  for (const [frame, lamp] of compiledLamps)
    if (!frames.has(frame)) {
      lamp.release()
      compiledLamps.delete(frame)
    }
}

/**
 * Managed sources retain their authored material. Other lamps share private materials
 * for each independent set of switches, including legacy batches. A light
 * can sit on a child item while the glowing mesh belongs to its parent item: search the item, then
 * its nearest item ancestor. Re-installed only if the item actually swaps its materials; repeated
 * updates mutate the existing uniform in place without cloning or flagging `needsUpdate`.
 */
export function syncLampEmitters(): void {
  const frames = new Map<CompilerStandIn, boolean>()
  const active = new Map<Mesh, { on: number; switches: string[]; harvested: boolean }>()
  for (const feed of lampFeeds) {
    for (const light of feed.lights()) {
      const root =
        light.object ?? (light.nodeId ? sceneRegistry.nodes.get(light.nodeId) : undefined)
      if (!root) continue
      if (root.userData.compilerStandIn) {
        const frame = root as CompilerStandIn
        frames.set(frame, frames.get(frame) || feed.intensity(light) > 0)
        continue
      }
      let meshes = emissiveMeshes(root)
      for (let parent = root.parent; !meshes.length && parent; parent = parent.parent) {
        const extras = parent.userData as { pascalId?: string; kind?: string }
        if (extras.pascalId || isLampHost(parent)) {
          if (extras.kind === undefined || extras.kind === 'item') meshes = emissiveMeshes(parent)
          break
        }
      }
      const on = feed.intensity(light) > 0 ? 1 : 0
      for (const mesh of meshes) {
        const prev = active.get(mesh)
        if (prev) {
          prev.switches.push(light.key)
          prev.harvested ||= light.managedEmitter === true
          if (on > prev.on) prev.on = on
        } else {
          active.set(mesh, { on, switches: [light.key], harvested: light.managedEmitter === true })
        }
      }
    }
  }
  syncCompiledLamps(frames)

  for (const handle of managedSwitches.keys()) {
    if (!active.has(handle.source as Mesh)) updateEmitter(handle, false, handle.generation)
  }
  managedSwitches.clear()
  for (const [mesh, handle] of harvestedEmitters) {
    if (managedEmitter(mesh) === handle && active.get(mesh)?.harvested && canManageHarvested(mesh))
      continue
    releaseEmitter(handle)
    harvestedEmitters.delete(mesh)
  }
  // Bulbs controlled by the same switches share materials across on/off transitions.
  const groupState = new Map<
    string,
    { lit: ReturnType<typeof uniform>; clonesBySource: Map<Material, Material> }
  >()
  for (const [mesh, { on, switches, harvested }] of active) {
    let managed = managedEmitter(mesh)
    if (!managed && harvested && canManageHarvested(mesh)) {
      managed = manageEmitter(mesh, ++emitterGeneration)
      harvestedEmitters.set(mesh, managed)
    }
    if (managed) {
      // A late admission can replace an already installed private material. Restore it below.
      managedSwitches.set(managed, switches)
      updateEmitter(managed, on > 0, managed.generation)
      continue
    }
    const group = JSON.stringify(switches.sort())
    let emitter = lampEmitters.get(mesh)
    if (
      emitter &&
      emitter.switchKey === group &&
      materialsMatch(mesh.material, emitter.installed)
    ) {
      if (emitter.on.value !== on) emitter.on.value = on
      continue
    }
    if (emitter) {
      if (materialsMatch(mesh.material, emitter.installed))
        setEmitterMaterial(mesh, emitter.original)
      releaseLampClones(emitter.clones)
      emitter = undefined
    }
    let state = groupState.get(group)
    if (!state) {
      state = { lit: uniform(on), clonesBySource: new Map() }
      groupState.set(group, state)
    }
    const originals = (
      Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    ) as EmitterMaterial[]
    const clones: Material[] = []
    const next = originals.map((material) => {
      if (!isEmitter(material)) return material
      let clone = state.clonesBySource.get(material)
      if (!clone) {
        clone = lampEmitterMaterial(material, state.lit as { value: number })
        state.clonesBySource.set(material, clone)
      }
      clones.push(clone)
      return clone
    })
    retainLampClones(clones)
    const installed = Array.isArray(mesh.material) ? next : next[0]!
    emitter = { original: mesh.material, installed, clones, switchKey: group, on: state.lit }
    lampEmitters.set(mesh, emitter)
    setEmitterMaterial(mesh, installed)
    if (emitter.on.value !== on) emitter.on.value = on
  }

  for (const [mesh, emitter] of lampEmitters) {
    if (active.has(mesh) && !managedEmitter(mesh)) continue
    if (materialsMatch(mesh.material, emitter.installed)) setEmitterMaterial(mesh, emitter.original)
    releaseLampClones(emitter.clones)
    lampEmitters.delete(mesh)
  }
}

// The node-batch system consumes core dirty marks. A material swap on a held
// source must release and recollect its owning node with the new material.
function setEmitterMaterial(mesh: Mesh, material: Material | Material[]) {
  mesh.material = material
  if (!heldReasons(mesh)?.has('batched')) return
  for (let parent: Object3D | null = mesh; parent; parent = parent.parent) {
    const id = sceneRegistry.mountedId(parent)
    if (!id) continue
    const scene = useScene.getState()
    if (scene.nodes[id as AnyNodeId]) scene.markDirty(id as AnyNodeId)
    return
  }
}

/** The lamps' own materials back (the daylight look left). */
export function restoreLampEmitters(): void {
  for (const lamp of compiledLamps.values()) lamp.release()
  compiledLamps.clear()
  for (const handle of managedSwitches.keys()) updateEmitter(handle, false, handle.generation)
  managedSwitches.clear()
  for (const handle of harvestedEmitters.values()) releaseEmitter(handle)
  harvestedEmitters.clear()
  for (const [mesh, emitter] of lampEmitters) {
    if (materialsMatch(mesh.material, emitter.installed)) setEmitterMaterial(mesh, emitter.original)
    releaseLampClones(emitter.clones)
  }
  lampEmitters.clear()
  lampCloneRefCounts.clear()
}
