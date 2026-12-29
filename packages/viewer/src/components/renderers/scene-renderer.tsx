'use client'

import { useScene } from '@pascal-app/core'
import { SceneLightHarvester } from '../../systems/item-light/scene-light-harvester'
import { LiveFamilyVisibility } from '../viewer/family-visibility'
import { SectionGroup } from '../viewer/section-group'
import { NodeChildren } from './node-children'

export const SceneRenderer = () => {
  const rootNodes = useScene((state) => state.rootNodeIds)

  return (
    <SectionGroup name="scene-renderer">
      <LiveFamilyVisibility />
      <SceneLightHarvester />
      <NodeChildren ids={rootNodes} />
    </SectionGroup>
  )
}
