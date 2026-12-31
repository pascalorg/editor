'use client'

import { RoofSystem } from '@pascal-app/viewer'
import { useCoveringCaptures } from './covering-captures'
import { glazedRoofGeometryAdapter } from './glazed-geometry'

export default function RoofSystems() {
  useCoveringCaptures()
  return <RoofSystem geometryAdapter={glazedRoofGeometryAdapter} />
}
