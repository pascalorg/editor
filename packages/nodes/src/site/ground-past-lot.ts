import { useViewer } from '@pascal-app/viewer'
import { useEffect, useMemo } from 'react'

/**
 * Tells the viewer where the ground is drawn past the property line, for as long as the caller is
 * mounted: a sculpted ground stops at `lot`, and out there an eye is measured against the horizon
 * at world height `y`. No `lot`: the site has one ground, and the viewer is told nothing.
 */
export function useGroundPastLot(
  y: number,
  lot: ReadonlyArray<readonly [number, number]> | null | undefined,
): void {
  const ground = useMemo(() => (lot && lot.length >= 3 ? { y, lot } : null), [y, lot])
  useEffect(() => {
    if (!ground) return
    useViewer.setState({ groundPastLot: ground })
    return () => {
      useViewer.setState({ groundPastLot: null })
    }
  }, [ground])
}
