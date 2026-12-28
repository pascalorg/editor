import { type AnyNodeDefinition, nodeRegistry } from '@pascal-app/core'
import { getFloorplanNodeExtension } from './floorplan/floorplan-extension'
import { type FloorplanMode, isFloorplanToolAvailableInMode } from './floorplan/floorplan-mode'

/** The kinds whose definitions ask for a Build tile, and have a tool to arm. */
export const declaredBuildKinds = (floorplanMode: FloorplanMode): AnyNodeDefinition[] =>
  [...nodeRegistry.entries()].flatMap(([, definition]) => {
    const { presentation, placement } = definition
    const extension = getFloorplanNodeExtension(definition)
    return presentation?.paletteSection === 'structure' &&
      !presentation.hidden &&
      presentation.paletteGroup !== 'roof-features' &&
      (extension?.tool || placement) &&
      isFloorplanToolAvailableInMode(extension?.availableModes, floorplanMode)
      ? [definition]
      : []
  })
