'use client'

import { useFrame } from '@react-three/fiber'
import { useEffect } from 'react'
import { stepFenceGatePoses, watchFenceGatePoses } from './walk-pose'

/**
 * Swings gates to their mechanism's switch (the walkthrough's E) at frame priority 2, marking
 * each dirty so the geometry system rebuilds it at the angle it is drawn at.
 */
const FenceGateSystem = () => {
  useEffect(() => watchFenceGatePoses(), [])
  useFrame(() => stepFenceGatePoses(performance.now()), 2)
  return null
}

export default FenceGateSystem
