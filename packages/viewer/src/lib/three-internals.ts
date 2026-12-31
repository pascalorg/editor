import { REVISION } from 'three'
import { IrradianceNode, type Node, type NodeBuilder } from 'three/webgpu'

/**
 * Three.js revisions whose private WebGPU/WebGL internals have been audited
 * against our rendering fast paths (`three-internals-contract.test.ts`).
 */
export const SUPPORTED_THREE_REVISIONS: ReadonlySet<string> = new Set(['187', '188'])

const warned = new Set<string>()

/**
 * Gates internal Three.js fast paths to audited revisions without failing silently:
 * logs a one-time warning per feature if an unverified Three.js revision is loaded.
 */
export function isSupportedThreeRevision(feature: string, revision: string = REVISION): boolean {
  if (SUPPORTED_THREE_REVISIONS.has(revision)) return true
  if (!warned.has(feature)) {
    warned.add(feature)
    console.warn(
      `[pascal] Three.js r${revision} is outside SUPPORTED_THREE_REVISIONS (${[...SUPPORTED_THREE_REVISIONS].join(', ')}): "${feature}" fast path disabled until re-verified.`,
    )
  }
  return false
}

export function resetThreeRevisionWarningsForTests(): void {
  warned.clear()
}

/**
 * Suppresses automatic UV-matrix uniform generation on lookup/custom-UV `TextureNode`s.
 * Three r187 exposes `updateMatrix` as a writable boolean field, while r188 makes it a
 * readonly getter (`this.uvNode === null`). Defining an own `false` property only when
 * `updateMatrix` is truthy works without throwing on both revisions.
 */
export function disableTextureMatrix(node: { updateMatrix?: boolean }): void {
  if (!node.updateMatrix) return
  Object.defineProperty(node, 'updateMatrix', {
    value: false,
    configurable: true,
    writable: true,
  })
}

type ContextCompatProto = {
  setupAmbientOcclusion?(this: unknown, builder: NodeBuilder): void
  setupMaterialLightings?(this: unknown, builder: NodeBuilder): unknown[]
}

/**
 * Bridges Three r187 `builder.context.getAO` / `getGI` callbacks when running on Three r188+,
 * where `NodeMaterial` switched to `builder.context.ao` / `indirectDiffuse` and stopped
 * invoking `getAO` and `getGI`. Leaves r187 prototypes untouched (no double application).
 */
export function installDaylightContextCompat(proto: ContextCompatProto): void {
  const baseSetupAO = proto.setupAmbientOcclusion
  if (baseSetupAO && !baseSetupAO.toString().includes('getAO')) {
    proto.setupAmbientOcclusion = function (builder) {
      const ctx = builder.context as {
        ao?: unknown
        getAO?: (input: unknown, builder: NodeBuilder) => unknown
      }
      if (!ctx.ao && typeof ctx.getAO === 'function') {
        const prevAo = ctx.ao
        ctx.ao = ctx.getAO(null, builder)
        try {
          return baseSetupAO.call(this, builder)
        } finally {
          ctx.ao = prevAo
        }
      }
      return baseSetupAO.call(this, builder)
    }
    Object.defineProperty(proto, 'setupAmbientOcclusion', { enumerable: false })
  }

  const baseMaterialLightings = proto.setupMaterialLightings
  if (baseMaterialLightings && !baseMaterialLightings.toString().includes('getGI')) {
    proto.setupMaterialLightings = function (builder) {
      const list = baseMaterialLightings.call(this, builder)
      const ctx = builder.context as {
        getGI?: (input: Node<'vec3'> | null, builder: NodeBuilder) => Node<'vec3'> | null
      }
      const giNode = ctx.getGI?.(null, builder)
      if (giNode) list.push(new IrradianceNode(giNode))
      return list
    }
    Object.defineProperty(proto, 'setupMaterialLightings', { enumerable: false })
  }
}
