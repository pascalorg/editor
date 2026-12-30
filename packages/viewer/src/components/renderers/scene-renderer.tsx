'use client'

import { useScene } from '@pascal-app/core'
import { useEffect } from 'react'
import { SceneLightHarvester } from '../../systems/item-light/scene-light-harvester'
import { LiveFamilyVisibility } from '../viewer/family-visibility'
import { SectionGroup } from '../viewer/section-group'
import { NodeChildren } from './node-children'
import { releaseUnregisteredMarks } from './unregistered-marks'

export const SceneRenderer = () => {
  const rootNodes = useScene((state) => state.rootNodeIds)
  useEffect(releaseUnregisteredMarks, [])

  return (
    <SectionGroup name="scene-renderer">
      <LiveFamilyVisibility />
      <SceneLightHarvester />
      <NodeChildren ids={rootNodes} />
    </SectionGroup>
  )
}
