import { REVISION } from 'three'
import * as TSL from 'three/tsl'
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
 * `updateMatrix` is truthy works without throwing on both revisions. Note that cloning
 * a base node still resets `updateMatrix` on clones, so final sampled/loaded nodes
 * should also pass through this helper when they lack an explicit `uvNode`.
 */
export function disableTextureMatrix<T extends { updateMatrix?: boolean }>(node: T): T {
  if (!node.updateMatrix) return node
  Object.defineProperty(node, 'updateMatrix', {
    value: false,
    configurable: true,
    writable: true,
  })
  return node
}

// Indirect lookup avoids Next.js/Turbopack static-export errors on Three r187,
// where `three/tsl` does not yet export `textureMatrix` (added in r188).
const tslNamespace: Record<string, unknown> = TSL
const tslTextureMatrix = Reflect.get(tslNamespace, ['texture', 'Matrix'].join('')) as
  | ((node: unknown) => unknown)
  | undefined

/**
 * Resolves Three's per-texture UV-matrix uniform node for static-render update classification.
 * Three r187 stores it on `textureNode._matrixUniform`; r188 moved it into a private WeakMap
 * exposed via `textureMatrix(textureNode)`.
 */
export function resolveTextureMatrixUniform(
  base: { _matrixUniform?: unknown },
  revision: string = REVISION,
): unknown {
  if (base._matrixUniform) return base._matrixUniform
  if (revision !== '187' && typeof tslTextureMatrix === 'function') {
    return tslTextureMatrix(base)
  }
  return undefined
}

type ContextCompatProto = {
  setupAmbientOcclusion?(this: unknown, builder: NodeBuilder): void
  setupMaterialLightings?(this: unknown, builder: NodeBuilder): unknown[]
  setupObserver?(this: unknown, builder: NodeBuilder): unknown
}

const installedCompatProtos = new WeakSet<object>()

/**
 * Bridges Three r187 `builder.context.getAO` / `getGI` callbacks on the common `NodeMaterial`
 * prototype when running on Three r188, where `NodeMaterial` switched to `context.ao` /
 * `context.indirectDiffuse` and stopped invoking `getAO` and `getGI`.
 *
 * Dispatches explicitly on audited revisions:
 * - r187: no-op (native `NodeMaterial` and `NodeMaterialObserver` consume `getAO` / `getGI`).
 * - r188: installs non-enumerable `setupAmbientOcclusion`, `setupMaterialLightings`, and
 *   `setupObserver` bridges (failing loudly if any required method is absent).
 * - r189+: warns loudly via `isSupportedThreeRevision` so upgrades never silently drop GI/AO.
 */
export function installDaylightContextCompat(
  proto: ContextCompatProto,
  revision: string = REVISION,
): void {
  if (revision === '187') return
  if (revision !== '188') {
    isSupportedThreeRevision('daylight-context-compat', revision)
    return
  }
  if (installedCompatProtos.has(proto)) return

  const baseSetupAO = proto.setupAmbientOcclusion
  const baseMaterialLightings = proto.setupMaterialLightings
  const baseSetupObserver = proto.setupObserver
  if (
    typeof baseSetupAO !== 'function' ||
    typeof baseMaterialLightings !== 'function' ||
    typeof baseSetupObserver !== 'function'
  ) {
    throw new Error(
      `[pascal] Three.js r${revision} NodeMaterial is missing required daylight context hooks (setupAmbientOcclusion / setupMaterialLightings / setupObserver).`,
    )
  }
  installedCompatProtos.add(proto)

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

  proto.setupObserver = function (builder) {
    const ctx = builder.context as {
      ao?: unknown
      indirectDiffuse?: unknown
      getAO?: unknown
      getGI?: unknown
    }
    const needsAoFlag = !ctx.ao && typeof ctx.getAO === 'function'
    const needsGiFlag = !ctx.indirectDiffuse && typeof ctx.getGI === 'function'
    if (!needsAoFlag && !needsGiFlag) return baseSetupObserver.call(this, builder)
    const prevAo = ctx.ao
    const prevGi = ctx.indirectDiffuse
    if (needsAoFlag) ctx.ao = true
    if (needsGiFlag) ctx.indirectDiffuse = true
    try {
      return baseSetupObserver.call(this, builder)
    } finally {
      ctx.ao = prevAo
      ctx.indirectDiffuse = prevGi
    }
  }
  Object.defineProperty(proto, 'setupObserver', { enumerable: false })
}
