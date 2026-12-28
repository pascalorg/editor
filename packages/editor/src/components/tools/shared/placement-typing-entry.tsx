'use client'

import { LocalizedHtml } from '@pascal-app/viewer/ui'
import { useCallback, useRef } from 'react'
import { type Camera, type Object3D, Vector3 } from 'three'
import { keepBeforeCamera, typedEntryOffset } from '../../../lib/typed-entry-place'
import { usePlacementTyping } from '../../../store/use-placement-typing'
import { PlacementCoordinateInput } from './placement-coordinate-input'

const point = new Vector3()

/** What is being typed, in the 3D view beside the point it places and never out of the view. */
export function PlacementTypingEntry({ position }: { position: [number, number, number] }) {
  const active = usePlacementTyping((state) => state.isActive)
  const box = useRef<HTMLDivElement>(null)
  const place = useCallback(
    (anchor: Object3D, camera: Camera, pane: { width: number; height: number }) => {
      keepBeforeCamera(anchor, camera)
      const { x, y } = point.setFromMatrixPosition(anchor.matrixWorld).project(camera)
      const at = [((x + 1) * pane.width) / 2, ((1 - y) * pane.height) / 2] as const
      const [dx, dy] = typedEntryOffset(at, pane, {
        width: box.current?.offsetWidth ?? 0,
        height: box.current?.offsetHeight ?? 0,
      })
      return [at[0] + dx, at[1] + dy]
    },
    [],
  )
  if (!active) return null
  return (
    <LocalizedHtml
      calculatePosition={place}
      center
      position={position}
      style={{ pointerEvents: 'none' }}
      zIndexRange={[200, 0]}
    >
      <div ref={box}>
        <PlacementCoordinateInput />
      </div>
    </LocalizedHtml>
  )
}
