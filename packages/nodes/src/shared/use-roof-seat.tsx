import { type BaseNode, RoofSegmentNode, useLiveNode, useNode } from '@pascal-app/core'
import { useMemo } from 'react'

type OnRoof = Pick<BaseNode, 'id' | 'parentId'> & {
  type: string
  position: [number, number, number]
  roofSegmentId?: string
}

/** A roof of no height: what is seated on it lies flat where the roof is. */
const FLAT: RoofSegmentNode = {
  ...RoofSegmentNode.parse({ id: 'rseg_flat', roofType: 'flat' }),
  ...{ wallHeight: 0, pitch: 0, overhang: 0, deckThickness: 0, shingleThickness: 0 },
}

/** What is on a roof and the segment it is seated on, as they are shown. Carried off it, it lies flat. */
export function useRoofSeat<N extends OnRoof>(stored: N): [N, RoofSegmentNode | undefined] {
  const node = useLiveNode(stored)
  const host = useNode(node.roofSegmentId ?? (node.type === 'gutter' ? node.parentId : undefined))
  const segment = useLiveNode(host?.type === 'roof-segment' ? host : undefined)
  const original = useNode(node.roofSegmentId ? undefined : stored.id)
  const off = !node.roofSegmentId && !!(original as Partial<OnRoof> | undefined)?.roofSegmentId
  return useMemo(
    () =>
      !off
        ? [node, segment]
        : [
            { ...node, position: [0, 0, 0] },
            { ...FLAT, position: node.position },
          ],
    [node, segment, off],
  )
}
