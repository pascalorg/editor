import type * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import { supportsRingFade } from '../../../lib/daylight/material-hooks'
import { isStandInObject, protectedDraw } from './item-draws'

const _sigStack: THREE.Object3D[] = []
const _f32 = new Float32Array(1)
const _u32 = new Uint32Array(_f32.buffer)
export let _hashA = 0
export let _hashB = 0

function mixHashA(h: number, v: number): number {
  return Math.imul(h ^ (v | 0), 16777619)
}

function mixHashB(h: number, v: number): number {
  return Math.imul(h ^ (v | 0), 2654435761)
}

function hashFloatPair(v: number): void {
  _f32[0] = v
  const bits = _u32[0]!
  _hashA = mixHashA(_hashA, bits)
  _hashB = mixHashB(_hashB, bits)
}

function hashIntPair(v: number): void {
  _hashA = mixHashA(_hashA, v)
  _hashB = mixHashB(_hashB, v)
}

function hashObjectTransforms(cur: THREE.Object3D): void {
  hashFloatPair(cur.position.x)
  hashFloatPair(cur.position.y)
  hashFloatPair(cur.position.z)
  hashFloatPair(cur.quaternion.x)
  hashFloatPair(cur.quaternion.y)
  hashFloatPair(cur.quaternion.z)
  hashFloatPair(cur.quaternion.w)
  hashFloatPair(cur.scale.x)
  hashFloatPair(cur.scale.y)
  hashFloatPair(cur.scale.z)
}

export function computeAncestorTransformHash(object: THREE.Object3D): void {
  _hashA = 2166136261 | 0
  _hashB = 0x9e3779b9 | 0
  let cur: THREE.Object3D | null = object
  let depth = 0
  while (cur && depth++ < 64) {
    hashObjectTransforms(cur)
    cur = cur.parent
  }
}

export function computeObjectStructureHash(object: THREE.Object3D, id: string): void {
  _hashA = 2166136261 | 0
  _hashB = 0x9e3779b9 | 0

  if (isStandInObject(object)) {
    const count =
      object instanceof CompilerStandIn
        ? (object.compiler.identity.nodes.get(object.nodeId)?.size ?? 0)
        : 0
    hashIntPair(1)
    hashIntPair(count)
    let cur: THREE.Object3D | null = object
    let depth = 0
    while (cur && depth++ < 64) {
      hashObjectTransforms(cur)
      cur = cur.parent
    }
    return
  }

  _sigStack.length = 0
  _sigStack.push(object)
  while (_sigStack.length > 0) {
    const cur = _sigStack.pop()!
    hashIntPair(cur.children.length)
    hashIntPair(Number(protectedDraw(cur, id)))
    hashObjectTransforms(cur)
    const mesh = cur as THREE.Mesh
    if (mesh.isMesh && mesh.geometry) {
      hashIntPair(mesh.id)
      if (Array.isArray(mesh.material)) {
        for (const material of mesh.material) hashRingMaterial(material)
      } else hashRingMaterial(mesh.material)
      hashIntPair(Number(mesh.castShadow))
      hashIntPair(mesh.geometry.id)
      const position = mesh.geometry.attributes?.position
      hashIntPair(position?.count ?? 0)
      hashIntPair(position && 'data' in position ? position.data.version : (position?.version ?? 0))
      hashIntPair(mesh.geometry.index?.version ?? 0)
    }
    for (let i = 0; i < cur.children.length; i++) {
      const child = cur.children[i]!
      if (isStandInObject(child) || child.userData?.compilerProxy) continue
      _sigStack.push(child)
    }
  }

  let anc = object.parent
  let depth = 0
  while (anc && depth++ < 64) {
    hashObjectTransforms(anc)
    anc = anc.parent
  }
}

function hashRingMaterial(material: THREE.Material) {
  hashIntPair(material.id)
  hashIntPair(material.version)
  hashIntPair(material.visible ? Number(supportsRingFade(material)) : -1)
}
