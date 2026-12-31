import type { GeometryUvReport } from '@pascal-app/core/schema'
import { helperMeshIndices } from './auto-uv'

export type UvDiagnostic = {
  severity: 'warning'
  code: 'missing_texcoord_0' | 'missing_ao_texcoord'
  attribute: string
  mesh: number
  primitive: number
  slot?: string
  tier?: 1 | 2
}

type UvDocument = {
  nodes?: { name?: string; mesh?: number; children?: number[] }[]
  meshes?: {
    primitives: { mode?: number; material?: number; attributes: Record<string, number> }[]
  }[]
  materials?: { name?: string; occlusionTexture?: { texCoord?: number } }[]
}

/** Audit the emitted attributes after clipping, merging and export. No UVs are synthesized. */
export function inspectGeometryUvs(glb: ArrayBuffer) {
  const view = new DataView(glb)
  if (
    glb.byteLength < 20 ||
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== glb.byteLength ||
    view.getUint32(16, true) !== 0x4e4f534a
  )
    throw new Error('Expected binary glTF 2.0')
  const json = new Uint8Array(glb, 20, view.getUint32(12, true))
  const doc: UvDocument = JSON.parse(new TextDecoder().decode(json))
  const helpers = helperMeshIndices(doc.nodes ?? [])
  const diagnostics: UvDiagnostic[] = []
  const missingUv2Slots = new Set<string>()
  let primitiveCount = 0
  let missingTexcoord0 = 0
  let missingAoTexcoord = 0
  for (const [mesh, entry] of (doc.meshes ?? []).entries()) {
    if (helpers.has(mesh)) continue
    for (const [primitive, part] of entry.primitives.entries()) {
      if ((part.mode ?? 4) < 4) continue
      primitiveCount++
      const material = part.material === undefined ? undefined : doc.materials?.[part.material]
      const slot = material?.name?.replace(/^slot_/, '')
      if (part.attributes.TEXCOORD_0 === undefined) {
        missingTexcoord0++
        diagnostics.push({
          severity: 'warning',
          code: 'missing_texcoord_0',
          attribute: 'TEXCOORD_0',
          mesh,
          primitive,
          slot,
        })
      }
      if (slot && part.attributes.TEXCOORD_2 === undefined) missingUv2Slots.add(slot)
      // The exporter uses texture.channel directly. Default AO shares UV0 and its warning.
      const channel = material?.occlusionTexture?.texCoord ?? 0
      const attribute = `TEXCOORD_${channel}`
      if (channel > 0 && part.attributes[attribute] === undefined) {
        missingAoTexcoord++
        diagnostics.push({
          severity: 'warning',
          code: 'missing_ao_texcoord',
          attribute,
          mesh,
          primitive,
          slot,
        })
      }
    }
  }
  const uv: GeometryUvReport = {
    primitiveCount,
    missingTexcoord0,
    missingAoTexcoord,
    missingUv2Slots: [...missingUv2Slots],
  }
  return { uv, diagnostics }
}
