'use client'

import type {
  MaterialSlotDescriptor,
  PlainGeometryResult,
  PlainMeshPart,
} from '@pascal-app/core/geometry'
import {
  acquirePlainGeometryBuffers,
  bumpLegacyGeometryRevision,
  materialForGeometrySlot,
  notifyNodeGeometryRebuilt,
  type PlainGeometryAppearance,
  registerMaterialCacheCleanup,
  useLibraryMaterialsVersion,
} from '@pascal-app/viewer'
import { plainToGroupedGeometry } from '@pascal-app/viewer/geometry'
import { type DependencyList, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BufferGeometry, Material } from 'three'

/**
 * Leases a shared BufferGeometry from the viewer's geometry cache for one
 * PlainMeshPart. StrictMode-safe (acquires and releases inside useLayoutEffect)
 * so cached buffers are never disposed while another repeat still uses them.
 */
export function usePlainPartBuffer(part: PlainMeshPart | undefined): BufferGeometry | null {
  const [geometry, setGeometry] = useState<BufferGeometry | null>(null)
  const partRef = useRef(part)
  partRef.current = part
  const partKey = part ? (part.bufferHash ?? part) : null

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on buffer identity so appearance-only updates never re-lease buffers.
  useLayoutEffect(() => {
    const current = partRef.current
    if (!current) {
      setGeometry(null)
      return
    }
    const lease = acquirePlainGeometryBuffers(current)
    setGeometry(lease.geometry)
    return () => {
      lease.release()
    }
  }, [partKey])

  return geometry
}

/**
 * Converts a multi-material PlainGeometryResult into an owned grouped
 * BufferGeometry (`userData.plainGroups = true`) for renderers whose paint/pick
 * paths rely on `materialIndex` groups. StrictMode-safe disposal.
 */
export function usePlainGroupedBuffer(result: PlainGeometryResult | null): BufferGeometry | null {
  const [geometry, setGeometry] = useState<BufferGeometry | null>(null)
  const resultRef = useRef(result)
  resultRef.current = result
  const shapeKey =
    result && result.parts.length > 0
      ? `${result.geometryHash}|${result.materialSlots.map((slot) => slot.slotId).join(',')}`
      : null

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on shape hash + slot order so appearance-only edits reuse GPU buffers.
  useLayoutEffect(() => {
    const current = resultRef.current
    if (!current || current.parts.length === 0) {
      setGeometry(null)
      return
    }
    const built = plainToGroupedGeometry(current)
    setGeometry(built)
    return () => {
      built.dispose()
    }
  }, [shapeKey])

  return geometry
}

/**
 * Resolves declared MaterialSlotDescriptors through the viewer's cached
 * material library, refreshing automatically after `clearMaterialCache()`.
 */
export function usePlainSlotMaterials(
  slots: readonly MaterialSlotDescriptor[] | undefined,
  appearance: PlainGeometryAppearance,
  side: PlainMeshPart['side'] = 'front',
): Material[] {
  const [cacheVersion, setCacheVersion] = useState(0)
  const libraryVersion = useLibraryMaterialsVersion()
  useEffect(() => registerMaterialCacheCleanup(() => setCacheVersion((v) => v + 1)), [])

  const { materials, shading, textures, colorPreset, sceneTheme } = appearance
  return useMemo(() => {
    void cacheVersion
    void libraryVersion
    if (!slots || slots.length === 0) return []
    const resolvedAppearance = { materials, shading, textures, colorPreset, sceneTheme }
    return slots.map((slot) => materialForGeometrySlot(slot, side, resolvedAppearance))
  }, [
    slots,
    materials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
    side,
    cacheVersion,
    libraryVersion,
  ])
}

/**
 * Notifies `NodeBatchSystem` whenever a React-rendered node's committed
 * geometry, materials, or pose change after its first non-empty mount.
 * Initial mount is intentionally silent to avoid unnecessary batch churn.
 */
export function useNotifyBatchOnChange(
  nodeId: string,
  hasGeometry: boolean,
  deps: DependencyList,
): void {
  const mountedRef = useRef(false)
  useLayoutEffect(() => {
    if (!mountedRef.current) {
      if (hasGeometry) mountedRef.current = true
      return
    }
    bumpLegacyGeometryRevision()
    notifyNodeGeometryRebuilt(nodeId)
  }, [nodeId, hasGeometry, ...deps])
}
