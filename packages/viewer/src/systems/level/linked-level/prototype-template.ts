import * as THREE from 'three'
import {
  admitStaticMesh,
  compilerTemplates,
  mergeTemplateGeometry,
} from '../../../engine/compiler/template-batch'
import { templateBucketKey, templateRenderKey } from '../../../engine/compiler/template-pool'
import type { TemplatePart, TemplateRange } from '../../../engine/compiler/types'
import { opaqueShadowState } from '../../../lib/material-shadow'
import { onSwingLeaf } from '../linked-snapshot-watch'
import { nativeBatchSlots } from './native-batch-slots'
import { compactPart, geometryStamp, type Shape, sameShape, shapeFor } from './template-shapes'
import type { CollectedDrawable, LinkedTemplate, PrototypeSnapshot, TemplateBinding } from './types'

export function templateFor(snapshot: PrototypeSnapshot): LinkedTemplate {
  if (snapshot.template) return snapshot.template
  const parts: TemplatePart[] = []
  const bindings = new Map<string, TemplateBinding>()
  const residual: CollectedDrawable[] = []
  const admitted: CollectedDrawable[] = []
  const shapes = new Map<THREE.BufferGeometry, Pick<TemplatePart, 'bounds' | 'shapeKey'>>()
  const byHash = new Map<string, Shape[]>()
  for (const drawable of snapshot.drawables) {
    const { source, baseMask, nodeId } = drawable
    const compiled = compilerTemplates.get(source)?.()
    const batched = source instanceof THREE.BatchedMesh
    const instanced = source instanceof THREE.InstancedMesh
    const palette = Array.isArray(source.material) ? source.material : [source.material]
    const grouped = Array.isArray(source.material)
    const splitSorted =
      grouped &&
      source.constructor === THREE.Mesh &&
      !compiled &&
      !source.userData.nodeBatch &&
      !source.userData.isGlass &&
      !source.userData.isOpeningGlass
    const admission = admitStaticMesh(source, palette, grouped, splitSorted)
    if (
      admission.owner === 'live' ||
      drawable.dynamic ||
      (batched && !compiled && !nativeBatchSlots(source)) ||
      (source.userData.compilerPage && !compiled) ||
      source.geometry.userData.placeholder ||
      (!source.userData.nodeBatch && source.geometry.getAttribute('position').count > 262144) ||
      source.userData.slotId === 'glass' ||
      source.userData.transversal ||
      (instanced && !source.count)
    ) {
      residual.push(drawable)
      continue
    }
    if (admission.residual) {
      const subset = (ranges: typeof admission.ranges) => ({
        ...drawable,
        subset: { indices: new Set(ranges.map((range) => range.materialIndex)), users: 0 },
      })
      residual.push(subset(admission.residual))
      admitted.push(subset(admission.ranges))
    } else admitted.push(drawable)
    const local = new THREE.Matrix4().fromArray(drawable.matrixElements)
    const add = (
      geometry: THREE.BufferGeometry,
      material: THREE.Material,
      matrix: THREE.Matrix4,
      ranges: readonly TemplateRange[],
      slot?: number,
      groupIndex = 0,
    ) => {
      const key =
        slot === undefined
          ? `${source.uuid}/material/${groupIndex}`
          : (compiled?.instances[slot]?.key ??
            `${source.uuid}/instance/${slot}${groupIndex ? `/material/${groupIndex}` : ''}`)
      let shape = shapes.get(geometry)
      if (!shape) {
        // Packed pages can have matching contents today and independent
        // switches tomorrow. Their persistent allocation is the identity.
        const packed = source.userData.nodeBatch && !instanced
        const cached = shapeFor(geometry, packed)
        const hash = packed ? geometry.uuid : cached.hash!
        // The shared content hash is a lookup hint. A same-version buffer
        // replacement or a collision must never substitute another shape.
        const peers = byHash.get(hash) ?? []
        let index = peers.findIndex((other) => sameShape(cached, other))
        if (index < 0) index = peers.push(cached) - 1
        byHash.set(hash, peers)
        shape = { shapeKey: `${hash}/${index}`, bounds: cached.bounds }
        shapes.set(geometry, shape)
      }
      parts.push({
        key,
        ...shape,
        materialKey: material.uuid,
        ranges,
        localMatrix: matrix.toArray(),
        passMask: admission.passMask,
        layerMask: baseMask,
        receiveShadow: source.receiveShadow,
        renderOrder: source.renderOrder,
        tier: compiled?.tier ?? 0,
        furniture: !!drawable.furnitureKey,
        room: source.userData.roomId,
      })
      bindings.set(key, {
        detail: drawable.detail,
        furnitureKey: drawable.furnitureKey,
        swings: onSwingLeaf(source),
        borrow: (compiled !== undefined && batched) || geometry === source.geometry,
        shared: !!(
          source.userData.nodeBatch ||
          compiled ||
          source.userData.pascalItemMaterialCapture
        ),
        geometry,
        material,
        source: batched ? source : undefined,
        sourceSlot: slot,
      })
    }
    const simpleRange = (start: number, count: number, address: string, partId: string) => ({
      start,
      count,
      nodeId,
      address,
      partId,
    })
    const owners = source.userData.instanceOwners as
      | Pick<TemplateRange, 'nodeId' | 'address' | 'partId'>[]
      | undefined
    const matrix = new THREE.Matrix4()
    if (batched) {
      const count = compiled?.instances.length ?? source.instanceCount
      for (let i = 0; i < count; i++) {
        const instance = compiled?.instances[i]
        source.getMatrixAt(i, matrix)
        const geometry =
          instance?.geometry ??
          compactPart(source.geometry, [source.getGeometryRangeAt(source.getGeometryIdAt(i))])
        const ranges = instance?.ranges ?? [
          {
            ...simpleRange(
              0,
              geometry.index!.count,
              source.userData.instanceKeys?.[i] ?? nodeId,
              String(i),
            ),
            ...owners?.[i],
          },
        ]
        add(geometry, palette[0]!, matrix.premultiply(local), ranges, i)
      }
      continue
    }
    // Each admitted material gets one compact part with the original semantic face mapping.
    const groups = new Map<number, (typeof admission.ranges)[number][]>()
    for (const range of admission.ranges) {
      const group = groups.get(range.materialIndex) ?? []
      group.push(range)
      groups.set(range.materialIndex, group)
    }
    const semantic: readonly TemplateRange[] | undefined = instanced
      ? undefined
      : (compiled?.ranges ??
        source.userData.templateRanges ??
        source.userData.pickRanges?.map(
          (range: { start: number; count: number; subId: string }) => ({
            ...simpleRange(range.start, range.count, source.userData.subId ?? nodeId, range.subId),
            sourceStart: range.start,
          }),
        ))
    for (const [index, group] of groups) {
      const full =
        group.length === 1 &&
        group[0]!.start === 0 &&
        group[0]!.count ===
          (source.geometry.index?.count ?? source.geometry.getAttribute('position').count)
      // NodeBatch reserves an index tail for future arrivals. A single
      // prefix is safe to borrow, but disjoint groups still need compaction.
      const prefix =
        source.userData.nodeBatch &&
        !Array.isArray(source.material) &&
        !!source.geometry.index &&
        group.length === 1 &&
        group[0]!.start === 0
      const geometry = full || prefix ? source.geometry : compactPart(source.geometry, group)
      if (instanced) {
        for (let i = 0; i < source.count; i++) {
          source.getMatrixAt(i, matrix)
          let cursor = 0
          const ranges = group.map((run) => {
            const range = {
              ...simpleRange(
                cursor,
                run.count,
                source.userData.instanceKeys?.[i] ?? nodeId,
                String(i),
              ),
              ...owners?.[i],
              sourceStart: run.start,
            }
            cursor += run.count
            return range
          })
          add(geometry, palette[index]!, matrix.premultiply(local), ranges, i, index)
        }
        continue
      }
      const ranges: TemplateRange[] = []
      let cursor = 0
      for (const run of group) {
        if (semantic) {
          for (const range of semantic) {
            const start = Math.max(run.start, range.start)
            const end = Math.min(run.start + run.count, range.start + range.count)
            if (start < end)
              ranges.push({
                ...range,
                start: cursor + start - run.start,
                count: end - start,
                sourceStart: (range.sourceStart ?? 0) + start - range.start,
              })
          }
        } else {
          ranges.push({
            ...simpleRange(
              cursor,
              run.count,
              source.userData.subId ?? nodeId,
              source.userData.partId ?? source.userData.slotId ?? String(index),
            ),
            sourceStart: run.start,
          })
        }
        cursor += run.count
      }
      add(geometry, palette[index]!, local, ranges, undefined, index)
    }
  }
  snapshot.template = { admitted, parts, bindings, residual }
  return snapshot.template
}

// Merge in prototype space only within one visibility branch. Different
// ranges on a WebGPU BatchedMesh still cost separate drawIndexed calls.
export function consolidatedTemplate(snapshot: PrototypeSnapshot): LinkedTemplate {
  if (snapshot.consolidated) return snapshot.consolidated
  const original = templateFor(snapshot)
  const bindings = new Map(original.bindings)
  const parts: TemplatePart[] = []
  const counts = new Map<string, number>()
  for (const part of original.parts) {
    const key = templateBucketKey({ part, mirrored: false })
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const pages = new Map<string, { parts: TemplatePart[]; vertices: number }>()
  const mergedPages = new Map<string, ReturnType<typeof mergeTemplateGeometry>>()
  const geometryFor = (key: string) => original.bindings.get(key)!.geometry
  const flush = (page: TemplatePart[]) => {
    if (page.every((part) => part.shapeKey === page[0]!.shapeKey)) {
      parts.push(...page)
      return
    }
    // A sliding door or an unrelated async mount must not force a new UUID
    // and upload for every static page. Retain only the last generation.
    const stamp = JSON.stringify(page.map((part) => [part, geometryStamp(geometryFor(part.key))]))
    const merged = snapshot.mergedPages?.get(stamp) ?? mergeTemplateGeometry(page, geometryFor)
    mergedPages.set(stamp, merged)
    const { geometry, part } = merged
    parts.push(part)
    const first = bindings.get(part.key)!
    const detail = page.every((p) => bindings.get(p.key)!.detail)
      ? {
          material: first.material,
          bounds: geometry.boundingBox!.clone().expandByScalar(0.01),
          plates: page.every((p) => bindings.get(p.key)!.detail?.plates === first.detail?.plates)
            ? first.detail?.plates
            : undefined,
        }
      : undefined
    bindings.set(part.key, { ...first, detail, geometry, borrow: false })
  }
  for (const part of original.parts) {
    const binding = bindings.get(part.key)!
    const { geometry, material } = binding
    const vertices = geometry.getAttribute('position').count
    const attributes = Object.keys(geometry.attributes).sort()
    const repeats = counts.get(templateBucketKey({ part, mirrored: false }))!
    if (
      // Preserve separately mutable compiler slots, dense repeats and lamp
      // switch buffers. Allow a few low-poly repeats to join unlike shapes.
      // A door leaf keeps its own pool: baked into the frame's page, each swing would rebuild it.
      binding.swings ||
      binding.source ||
      (binding.shared && binding.sourceSlot !== undefined) ||
      (repeats > 1 && (repeats > 4 || vertices > 1024)) ||
      vertices > 65536 ||
      geometry.drawRange.start !== 0 ||
      opaqueShadowState(material) === null ||
      attributes.some(
        (name) =>
          !/^(position|normal|uv[0-3]?|color)$/.test(name) ||
          !(geometry.attributes[name]!.array instanceof Float32Array),
      )
    ) {
      parts.push(part)
      continue
    }
    const key = JSON.stringify([
      templateRenderKey(part),
      binding.furnitureKey,
      !!binding.detail?.plates,
      attributes.map((name) => [name, geometry.attributes[name]!.itemSize]),
    ])
    let page = pages.get(key)
    if (!page || page.vertices + vertices > 65536) {
      if (page) flush(page.parts)
      page = { parts: [], vertices: 0 }
      pages.set(key, page)
    }
    page.parts.push(part)
    page.vertices += vertices
  }
  for (const page of pages.values()) flush(page.parts)
  snapshot.mergedPages = mergedPages
  snapshot.consolidated = { ...original, parts, bindings }
  return snapshot.consolidated
}
