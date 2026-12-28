'use client'

import { CursorSphere, clearPlacementSurface, publishPlacementSurface } from '@pascal-app/editor'
import { useEffect } from 'react'
import { Vector3 } from 'three'

type Point = [number, number]
type Ground = { heightAt: (x: number, z: number) => number }

/**
 * The target under the pointer while a garden tool is in hand: the editor's own cursor (ground
 * dot, ring, drop line, the tool's icon), standing on the Site ground. Site metres; mount it
 * under the scene root, not under the active building.
 */
export function GardenToolTarget({ at, ground }: { at: Point | null; ground: Ground }) {
  const x = at?.[0]
  const z = at?.[1]
  const y = at ? ground.heightAt(at[0], at[1]) : undefined
  useEffect(() => {
    if (x !== undefined && y !== undefined && z !== undefined)
      publishPlacementSurface(new Vector3(x, y, z), new Vector3(0, 1, 0), 'surface')
    else clearPlacementSurface()
    return clearPlacementSurface
  }, [x, y, z])
  return (
    <CursorSphere
      position={at ? [at[0], ground.heightAt(at[0], at[1]), at[1]] : [0, 0, 0]}
      visible={!!at}
    />
  )
}
