'use client'

import { useEffect } from 'react'
import RockBatchSystem from './batch-system'
import { initializeRockCutInvalidation } from './cut-invalidation'

export const RockCutSystem = () => {
  useEffect(() => initializeRockCutInvalidation(), [])
  return null
}

export default function RockSystem() {
  return (
    <>
      <RockCutSystem />
      <RockBatchSystem />
    </>
  )
}
