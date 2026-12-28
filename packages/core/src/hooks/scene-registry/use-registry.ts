'use client'

import { useLayoutEffect } from 'react'
import { sceneRegistry } from './scene-registry'

type Drawn = NonNullable<ReturnType<typeof sceneRegistry.nodes.get>>

export function useRegistry(id: string, type: string, ref: React.RefObject<Drawn>) {
  useLayoutEffect(() => {
    const obj = ref.current
    if (!obj) return

    // 1. Add to master map
    sceneRegistry.nodes.set(id, obj)

    // 2. Add to type-specific set — Proxy auto-creates on first access.
    sceneRegistry.byType[type]!.add(id)

    // 3. Cleanup when component unmounts
    return () => {
      if (sceneRegistry.nodes.get(id) === obj) {
        sceneRegistry.nodes.delete(id)
        sceneRegistry.byType[type]!.delete(id)
      }
    }
  }, [id, type, ref])
}
