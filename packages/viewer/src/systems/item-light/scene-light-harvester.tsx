import { type AnyNodeId, type LightSpot, sceneRegistry } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useLayoutEffect } from 'react'
import { MathUtils, type Object3D, type PointLight, type SpotLight, Vector3 } from 'three'
import { useSectionGroup } from '../../components/viewer/section-group'
import { managedEmitter } from '../../lib/daylight/emitter-table'
import { withSuppressedLayoutRevision } from '../../lib/layer-pass'
import { BATCHED_LAYER, POOLED_LIGHT_LAYER, SCENE_LAYER } from '../../lib/layers'
import { type LightSource, useItemLightPool } from '../../store/use-item-light-pool'

type HarvestableLight = (PointLight | SpotLight) & {
  isPointLight?: boolean
  isSpotLight?: boolean
}

const POOLED_LIGHT_MASK = 1 << POOLED_LIGHT_LAYER
const activeHarvestedLights = new Set<HarvestableLight>()

const _from = new Vector3()
const _to = new Vector3()
const _spotDir = new Vector3()

let cachedRegistryRevision = -1
let objectToNodeId = new WeakMap<Object3D, AnyNodeId>()

function getObjectToNodeIdMap(): WeakMap<Object3D, AnyNodeId> {
  const rev = sceneRegistry.revision
  if (rev !== cachedRegistryRevision) {
    cachedRegistryRevision = rev
    objectToNodeId = new WeakMap<Object3D, AnyNodeId>()
    for (const [id, registered] of sceneRegistry.nodes) {
      objectToNodeId.set(registered, id as AnyNodeId)
    }
  }
  return objectToNodeId
}

function resolveOwningNodeId(light: Object3D, root: Object3D): AnyNodeId {
  const map = getObjectToNodeIdMap()
  for (let current: Object3D | null = light; current; current = current.parent) {
    const id = map.get(current)
    if (id !== undefined) return id
    if (current === root) break
  }
  return '' as AnyNodeId
}

function isDescendantOf(object: Object3D, ancestor: Object3D): boolean {
  for (let current: Object3D | null = object; current; current = current.parent) {
    if (current === ancestor) return true
  }
  return false
}

function isCompilerOwned(object: Object3D): boolean {
  const ud = object.userData
  return Boolean(ud?.compilerPage || ud?.compilerProxy || ud?.compilerStandIn)
}

function isHarvestableLight(object: Object3D): object is HarvestableLight {
  const candidate = object as Partial<HarvestableLight>
  return (
    (candidate.isPointLight === true || candidate.isSpotLight === true) &&
    object.userData?.__pascalNativeLight !== true
  )
}

function readSpotDirection(spotLight: SpotLight, out: Vector3): boolean {
  spotLight.updateWorldMatrix(true, false)
  spotLight.getWorldPosition(_from)
  if (spotLight.target?.parent) {
    spotLight.target.updateWorldMatrix(true, false)
    spotLight.target.getWorldPosition(_to)
  } else if (spotLight.target) {
    _to.copy(spotLight.target.position)
  } else {
    out.set(0, -1, 0)
    return false
  }
  out.subVectors(_to, _from)
  if (out.lengthSq() < 1e-12) {
    out.set(0, -1, 0)
    return false
  }
  out.normalize()
  return true
}

function createHarvestedLightSource(
  light: HarvestableLight,
  root: Object3D,
): LightSource & { readonly object?: Object3D; readonly managedEmitter: true } {
  const key = `scene-light:${light.uuid}`
  const isSpot = light.isSpotLight === true
  let ownerRevision = -1
  let cachedOwnerId = '' as AnyNodeId

  const getOwnerNodeId = (): AnyNodeId => {
    const rev = sceneRegistry.revision
    if (rev !== ownerRevision) {
      ownerRevision = rev
      cachedOwnerId = resolveOwningNodeId(light, root)
    }
    return cachedOwnerId
  }

  return {
    key,
    managedEmitter: true,
    // An unregistered plugin lamp can own a managed source. Never walk the whole scene
    // looking for bulbs or manufacture an owner for unrelated light fixtures.
    get object() {
      if (getOwnerNodeId()) return undefined
      for (let parent = light.parent; parent && parent !== root; parent = parent.parent) {
        if (managedEmitter(parent)) return parent
      }
      return undefined
    },
    get nodeId(): AnyNodeId {
      return getOwnerNodeId()
    },
    get color(): string {
      return `#${light.color.getHexString()}`
    },
    get distance(): number {
      return light.distance
    },
    get peak(): number {
      return light.intensity
    },
    get shadows(): boolean {
      return Boolean(light.castShadow)
    },
    get spot(): LightSpot | undefined {
      if (!isSpot) return undefined
      const spotLight = light as SpotLight
      readSpotDirection(spotLight, _spotDir)
      return {
        direction: [_spotDir.x, _spotDir.y, _spotDir.z],
        angle: MathUtils.clamp(MathUtils.radToDeg(spotLight.angle * 2), 1, 179),
        softness: MathUtils.clamp(spotLight.penumbra, 0, 1),
      }
    },
    getWorldPosition: (out: Vector3) => {
      if (!isDescendantOf(light, root)) return false
      light.updateWorldMatrix(true, false)
      light.getWorldPosition(out)
      return true
    },
    getWorldDirection: isSpot
      ? (out: Vector3) => {
          readSpotDirection(light as SpotLight, out)
        }
      : undefined,
    getIntensity: () => Math.max(0, light.intensity),
    isEligible: () => light.intensity > 0,
    isObjectRendered: () => {
      let reachedRoot = false
      for (let current: Object3D | null = light; current; current = current.parent) {
        if (current.visible === false) return false
        if (current === root) {
          reachedRoot = true
          break
        }
      }
      if (!reachedRoot) return false
      const nodeId = getOwnerNodeId()
      if (nodeId) {
        const owner = sceneRegistry.nodes.get(nodeId)
        if (
          owner &&
          (!owner.visible ||
            (!owner.layers.isEnabled(SCENE_LAYER) && !owner.layers.isEnabled(BATCHED_LAYER)))
        ) {
          return false
        }
      }
      return true
    },
  }
}

/**
 * Re-asserts `POOLED_LIGHT_LAYER` on any harvested light whose layer mask drifted
 * (for instance after a React Three Fiber re-render re-applied `layers={0}`).
 */
export function enforceHarvestedLightLayers(): void {
  if (activeHarvestedLights.size === 0) return
  let hasDrift = false
  for (const light of activeHarvestedLights) {
    if (light.layers.mask !== POOLED_LIGHT_MASK) {
      hasDrift = true
      break
    }
  }
  if (!hasDrift) return
  withSuppressedLayoutRevision(() => {
    for (const light of activeHarvestedLights) {
      if (light.layers.mask !== POOLED_LIGHT_MASK) {
        light.layers.set(POOLED_LIGHT_LAYER)
      }
    }
  })
}

/**
 * Observes `root` for mounted `PointLight` and `SpotLight` children (except viewer-native
 * lights marked `userData.__pascalNativeLight`), moves them off `SCENE_LAYER` onto
 * `POOLED_LIGHT_LAYER`, and registers them into `useItemLightPool` in coalesced batches.
 *
 * Uses direct `childadded` / `childremoved` container listeners (never calling `.traverse()`
 * and skipping compiler stand-ins/pages/proxies so proxy materialization never triggers).
 */
export function attachSceneLightHarvester(root: Object3D): () => void {
  const cleanups = new Map<Object3D, () => void>()
  const savedMasks = new Map<HarvestableLight, number>()
  const entries = new Map<HarvestableLight, LightSource>()
  const pendingAdd = new Map<string, LightSource>()
  const pendingRemove = new Set<string>()
  let disposed = false
  let pendingSyncScheduled = false

  const flush = () => {
    pendingSyncScheduled = false
    if (disposed) return
    if (pendingAdd.size === 0 && pendingRemove.size === 0) return
    const toAdd = [...pendingAdd.values()]
    const toRemove = [...pendingRemove]
    pendingAdd.clear()
    pendingRemove.clear()
    useItemLightPool.getState().syncRegistrations(toAdd, toRemove)
  }

  const scheduleFlush = () => {
    if (disposed || pendingSyncScheduled) return
    pendingSyncScheduled = true
    queueMicrotask(flush)
  }

  const registerLight = (light: HarvestableLight) => {
    if (entries.has(light)) return
    if (!savedMasks.has(light)) {
      savedMasks.set(light, light.layers.mask)
    }
    withSuppressedLayoutRevision(() => {
      light.layers.set(POOLED_LIGHT_LAYER)
    })
    activeHarvestedLights.add(light)
    const source = createHarvestedLightSource(light, root)
    entries.set(light, source)
    pendingRemove.delete(source.key)
    pendingAdd.set(source.key, source)
    scheduleFlush()
  }

  const unregisterLight = (light: HarvestableLight) => {
    const source = entries.get(light)
    if (!source) return
    entries.delete(light)
    activeHarvestedLights.delete(light)
    const savedMask = savedMasks.get(light)
    savedMasks.delete(light)
    if (savedMask !== undefined) {
      withSuppressedLayoutRevision(() => {
        light.layers.mask = savedMask
      })
    }
    pendingAdd.delete(source.key)
    pendingRemove.add(source.key)
    scheduleFlush()
  }

  const attach = (object: Object3D) => {
    if (isCompilerOwned(object) || cleanups.has(object)) return
    if (isHarvestableLight(object)) {
      registerLight(object)
    }
    const added = ({ child }: { child: Object3D }) => attach(child)
    const removed = ({ child }: { child: Object3D }) => detach(child)
    object.addEventListener('childadded', added)
    object.addEventListener('childremoved', removed)
    cleanups.set(object, () => {
      object.removeEventListener('childadded', added)
      object.removeEventListener('childremoved', removed)
    })
    for (const child of object.children) attach(child)
  }

  const detach = (object: Object3D) => {
    unregisterLight(object as HarvestableLight)
    const cleanup = cleanups.get(object)
    if (cleanup) {
      cleanup()
      cleanups.delete(object)
    }
    if (isCompilerOwned(object)) return
    for (const child of object.children) detach(child)
  }

  attach(root)

  return () => {
    disposed = true
    const allKeys = [...entries.values()].map((source) => source.key)
    const keysToRemove = [...new Set([...pendingRemove, ...allKeys])]
    pendingAdd.clear()
    pendingRemove.clear()
    for (const light of entries.keys()) {
      activeHarvestedLights.delete(light)
      const savedMask = savedMasks.get(light)
      savedMasks.delete(light)
      if (savedMask !== undefined) {
        withSuppressedLayoutRevision(() => {
          light.layers.mask = savedMask
        })
      }
    }
    entries.clear()
    for (const cleanup of cleanups.values()) cleanup()
    cleanups.clear()
    if (keysToRemove.length > 0) {
      useItemLightPool.getState().syncRegistrations([], keysToRemove)
    }
  }
}

export function SceneLightHarvester() {
  const group = useSectionGroup()
  useLayoutEffect(() => {
    if (!group) return
    return attachSceneLightHarvester(group)
  }, [group])
  useFrame(enforceHarvestedLightLayers, -2)
  return null
}
