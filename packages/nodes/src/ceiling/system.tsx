'use client'

import { CeilingSystem } from '@pascal-app/viewer'
import { CeilingScripts } from './script-models'

/** What draws ceilings beside their compiled geometry, mounted through `RegisteredSystems`. */
const CeilingSystems = () => (
  <>
    <CeilingSystem />
    <CeilingScripts />
  </>
)

export default CeilingSystems
