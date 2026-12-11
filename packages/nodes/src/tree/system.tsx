'use client'

import { emitter, SITE_GROUND_DEPENDENCY_TYPES } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import { registerSiteGroundInvalidation } from '../shared/site-ground-invalidation'
import { TREE_BATCH_QUIET_MS, TreeBatches } from './batch'
import { onTreeAtlasPainted } from './sprig-atlas'

export default function TreeGroundSystem() {
  useEffect(() => registerSiteGroundInvalidation('tree', SITE_GROUND_DEPENDENCY_TYPES), [])

  const scene = useThree((state) => state.scene)
  const invalidate = useThree((state) => state.invalidate)
  const batches = useMemo(() => new TreeBatches(scene), [scene])
  const waking = useRef(false)

  // Exports and thumbnails clone the scene inside this window: every tree draws itself for them.
  useEffect(() => {
    let wake: ReturnType<typeof setTimeout> | null = null
    const release = () => {
      batches.releaseAll(performance.now(), TREE_BATCH_QUIET_MS)
      if (wake) clearTimeout(wake)
      wake = setTimeout(invalidate, TREE_BATCH_QUIET_MS + 20)
    }
    emitter.on('thumbnail:before-capture', release)
    return () => {
      emitter.off('thumbnail:before-capture', release)
      if (wake) clearTimeout(wake)
      batches.dispose()
    }
  }, [batches, invalidate])

  // A bark photo decodes after its trees are drawn: show it without waiting for a camera move.
  useEffect(() => onTreeAtlasPainted(invalidate), [invalidate])

  useFrame(({ camera }) => {
    // A rebuilt tile hides its trees and picks their detail only on the next frame: draw it.
    if (batches.update(camera, performance.now())) invalidate()
    // A scene at rest draws no frames: wake one after the quiet window so changed trees rejoin.
    if (batches.pending && !waking.current) {
      waking.current = true
      setTimeout(() => {
        waking.current = false
        invalidate()
      }, TREE_BATCH_QUIET_MS + 20)
    }
  })
  return null
}
