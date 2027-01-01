import {
  emitter,
  type MessageDescriptor,
  nodeRegistry,
  type RoofType,
  TERRAIN_V2_KINDS,
  type TerrainVersion,
} from '@pascal-app/core'
import {
  CATALOG_ITEMS,
  declaredBuildKinds,
  type FloorplanMode,
  getFloorplanNodeExtension,
  isFloorplanToolAvailableInMode,
  nodeLabelDescriptor,
  useEditor,
  useFloorplanMode,
} from '@pascal-app/editor'
import { armFramingPostTool } from '@pascal-app/nodes'
import { useViewer } from '@pascal-app/viewer'
import { getRoofFootprintSource, type RoofFootprintSource } from '@/lib/build-tab-state'

export type BuildType = {
  id: string
  label: MessageDescriptor
  iconSrc: string
  kind?: string
  paletteOrder?: number
  mode?: 'terrain-sculpt'
  /**
   * The Build panel group listing the tile; registry-discovered kinds land in
   * Advanced. The wall has none: the Rooms group's variant tiles arm it.
   */
  section?: 'add' | 'outdoor' | 'advanced'
}

export type MepItem = {
  id: string
  label: MessageDescriptor
  iconSrc: string
  kind: string
}

export type RoofFeature = {
  id: string
  label: MessageDescriptor
  iconSrc: string
  kind?: string
}

export const BASE_BUILD_TYPES: BuildType[] = [
  {
    id: 'wall',
    label: /* i18n */ { id: 'app.lib.buildPalette.wall', message: 'Wall' },
    iconSrc: '/icons/wall.webp',
    kind: 'wall',
  },
  {
    id: 'fence',
    label: /* i18n */ { id: 'app.lib.buildPalette.fence', message: 'Fence' },
    iconSrc: '/icons/fence.webp',
    kind: 'fence',
    section: 'outdoor',
  },
  {
    id: 'rock',
    label: /* i18n */ { id: 'app.lib.buildPalette.rock', message: 'Rock' },
    iconSrc: '/icons/garden-rock.webp',
    kind: 'rock',
    section: 'outdoor',
  },
  {
    id: 'hedge',
    label: /* i18n */ { id: 'app.lib.buildPalette.hedge', message: 'Hedge' },
    iconSrc: '/icons/garden-hedge.webp',
    kind: 'hedge',
    section: 'outdoor',
  },
  {
    id: 'planting',
    label: /* i18n */ { id: 'app.lib.buildPalette.planting', message: 'Planting bed' },
    iconSrc: '/icons/garden-planting.webp',
    kind: 'planting',
    section: 'outdoor',
  },
  {
    id: 'tree',
    label: /* i18n */ { id: 'app.lib.buildPalette.tree', message: 'Tree' },
    iconSrc: '/icons/garden-tree.webp',
    kind: 'tree',
    section: 'outdoor',
  },
  {
    id: 'lawn',
    // The kind's own name: the palette has no message of its own for the lawn.
    label: nodeLabelDescriptor('lawn', 'Lawn'),
    iconSrc: '/icons/garden-lawn.webp',
    kind: 'lawn',
    section: 'outdoor',
  },
  {
    id: 'slab',
    label: /* i18n */ { id: 'app.lib.buildPalette.slab', message: 'Slab' },
    iconSrc: '/icons/floor.webp',
    kind: 'slab',
    section: 'advanced',
  },
  {
    id: 'ceiling',
    label: /* i18n */ { id: 'app.lib.buildPalette.ceiling', message: 'Ceiling' },
    iconSrc: '/icons/ceiling.webp',
    kind: 'ceiling',
    section: 'advanced',
  },
  {
    id: 'roof',
    label: /* i18n */ { id: 'app.lib.buildPalette.roof', message: 'Roof' },
    iconSrc: '/icons/roof.webp',
    kind: 'roof',
    section: 'add',
  },
  {
    id: 'stair',
    label: /* i18n */ { id: 'app.lib.buildPalette.stairs', message: 'Stairs' },
    iconSrc: '/icons/stairs.webp',
    kind: 'stair',
    section: 'add',
  },
  {
    id: 'elevator',
    label: /* i18n */ { id: 'app.lib.buildPalette.elevator', message: 'Elevator' },
    iconSrc: '/icons/elevator.webp',
    kind: 'elevator',
    section: 'advanced',
  },
  {
    id: 'door',
    label: /* i18n */ { id: 'app.lib.buildPalette.door', message: 'Door' },
    iconSrc: '/icons/door.webp',
    kind: 'door',
    section: 'add',
  },
  {
    id: 'window',
    label: /* i18n */ { id: 'app.lib.buildPalette.window', message: 'Window' },
    iconSrc: '/icons/window.webp',
    kind: 'window',
    section: 'add',
  },
  {
    id: 'column',
    label: /* i18n */ { id: 'app.lib.buildPalette.column', message: 'Column' },
    iconSrc: '/icons/column.webp',
    kind: 'column',
    section: 'advanced',
  },
  // The column tool armed with a framing post (`activatePostTool`): one family with Column.
  {
    id: 'post',
    label: /* i18n */ { id: 'app.lib.buildPalette.post', message: 'Post' },
    iconSrc: '/icons/post.svg',
    kind: 'column',
    section: 'advanced',
  },
  {
    id: 'shelf',
    label: /* i18n */ { id: 'app.lib.buildPalette.shelf', message: 'Shelf' },
    iconSrc: '/icons/shelf.webp',
    kind: 'shelf',
    section: 'add',
  },
  {
    id: 'spawn',
    label: /* i18n */ { id: 'app.lib.buildPalette.spawnPoint', message: 'Spawn point' },
    iconSrc: '/icons/spawn-point.webp',
    kind: 'spawn',
    section: 'advanced',
  },
  {
    id: 'kitchen',
    label: /* i18n */ { id: 'app.lib.buildPalette.kitchen', message: 'Kitchen' },
    iconSrc: '/icons/kitchen.webp',
    section: 'add',
  },
  {
    id: 'mep',
    label: /* i18n */ { id: 'app.lib.buildPalette.mep', message: 'MEP' },
    iconSrc: '/icons/HVAC.webp',
    section: 'advanced',
  },
  {
    id: 'terrain',
    label: /* i18n */ { id: 'app.lib.buildPalette.terrain', message: 'Terrain' },
    iconSrc: '/icons/mesh.webp',
    mode: 'terrain-sculpt',
    section: 'outdoor',
  },
  {
    id: 'terrain-break',
    label: /* i18n */ { id: 'app.lib.buildPalette.terrainBreak', message: 'Terrain break' },
    iconSrc: '/icons/terrain-lower.webp',
    kind: 'terrain-break',
    section: 'outdoor',
  },
  {
    id: 'ramp',
    label: /* i18n */ { id: 'app.lib.buildPalette.ramp', message: 'Ramp' },
    iconSrc: '/icons/terrain-smooth.webp',
    kind: 'ramp',
    section: 'outdoor',
  },
  // An outdoor room (no walls, no ceiling), drawn like a room; see `startTerraceDraft`.
  {
    id: 'terrace',
    label: /* i18n */ { id: 'app.lib.buildPalette.terrace', message: 'Terrace' },
    iconSrc: '/icons/floor.webp',
    section: 'outdoor',
  },
]

export const MEP_ITEMS: MepItem[] = [
  {
    id: 'duct-segment',
    label: /* i18n */ { id: 'app.lib.buildPalette.duct', message: 'Duct' },
    iconSrc: '/icons/duct.webp',
    kind: 'duct-segment',
  },
  {
    id: 'duct-terminal',
    label: /* i18n */ { id: 'app.lib.buildPalette.register', message: 'Register' },
    iconSrc: '/icons/registers.webp',
    kind: 'duct-terminal',
  },
  {
    id: 'hvac-equipment',
    label: /* i18n */ { id: 'app.lib.buildPalette.hvacUnit', message: 'HVAC Unit' },
    iconSrc: '/icons/HVAC.webp',
    kind: 'hvac-equipment',
  },
  {
    id: 'lineset',
    label: /* i18n */ { id: 'app.lib.buildPalette.lineset', message: 'Lineset' },
    iconSrc: '/icons/lineset.webp',
    kind: 'lineset',
  },
  {
    id: 'liquid-line',
    label: /* i18n */ { id: 'app.lib.buildPalette.liquidLine', message: 'Liquid Line' },
    iconSrc: '/icons/lineset.webp',
    kind: 'liquid-line',
  },
  {
    id: 'pipe-segment',
    label: /* i18n */ { id: 'app.lib.buildPalette.dwvPipe', message: 'DWV Pipe' },
    iconSrc: '/icons/dwv-pipes.webp',
    kind: 'pipe-segment',
  },
]

export const MEP_TOOL_KINDS = new Set<string>([
  ...MEP_ITEMS.map((item) => item.kind),
  'duct-fitting',
  'pipe-fitting',
  'pipe-trap',
])

const MODULAR_CABINET_CATALOG_ITEM = CATALOG_ITEMS.find((item) => item.id === 'cabinet')
export const MODULAR_CABINET_ICON = MODULAR_CABINET_CATALOG_ITEM?.thumbnail ?? '/icons/item.webp'

/** The tiles a scene on `terrainVersion` can place: ground only the second model holds is left out. */
export function placeableBuildTypes(types: BuildType[], terrainVersion: TerrainVersion) {
  if (terrainVersion === 2) return types
  return types.filter((type) => !(type.kind && TERRAIN_V2_KINDS.has(type.kind)))
}

export function collectBuildTypes(
  floorplanMode: FloorplanMode,
  terrainVersion: TerrainVersion,
): BuildType[] {
  const baseKinds = new Set(BASE_BUILD_TYPES.flatMap((type) => (type.kind ? [type.kind] : [])))
  const tools = BASE_BUILD_TYPES.filter((type) => type.kind).map((type, index) => ({
    ...type,
    paletteOrder:
      nodeRegistry.get(type.kind!)?.presentation?.paletteOrder ?? type.paletteOrder ?? index * 10,
  }))
  for (const { kind, presentation } of declaredBuildKinds(floorplanMode)) {
    if (baseKinds.has(kind) || !presentation) continue
    tools.push({
      id: kind,
      kind,
      label: nodeLabelDescriptor(kind, presentation.label),
      iconSrc: presentation.icon.kind === 'url' ? presentation.icon.src : '/icons/spawn-point.webp',
      paletteOrder: presentation.paletteOrder ?? Number.MAX_SAFE_INTEGER,
      section: 'advanced',
    })
  }
  tools.sort((left, right) => (left.paletteOrder ?? 0) - (right.paletteOrder ?? 0))
  return placeableBuildTypes(
    [...tools, ...BASE_BUILD_TYPES.filter((type) => !type.kind)],
    terrainVersion,
  )
}

export function activateBuildTool(kind: string): void {
  const editor = useEditor.getState()
  const definition = nodeRegistry.get(kind)
  const extension = getFloorplanNodeExtension(definition)
  if (
    !isFloorplanToolAvailableInMode(extension?.availableModes, useFloorplanMode.getState().mode)
  ) {
    useFloorplanMode.getState().showExpertModeNotice(definition?.presentation?.label ?? kind)
    return
  }
  if (extension?.preferredView) editor.showView(extension.preferredView)
  useViewer.getState().setSelection({ selectedIds: [], zoneId: null })
  editor.setPhase('building')
  editor.setCatalogCategory(null)
  if (!definition?.distributionRole) editor.setToolDefaults(kind, null)
  editor.setMode('build')
  editor.setTool(kind)
}

/**
 * The Post tile: the column tool placing treated framing posts that stand up to the beam over
 * them, at the size and base last picked (the tool's Place and Base rows).
 */
export function activatePostTool(): void {
  activateBuildTool('column')
  if (useEditor.getState().tool === 'column') armFramingPostTool()
}

export function activateSelectMode(): void {
  emitter.emit('tool:cancel')
  useEditor.getState().setMode('select')
}

export function activateModularCabinetTool(): void {
  const editor = useEditor.getState()
  useViewer.getState().setSelection({ selectedIds: [], zoneId: null })
  if (MODULAR_CABINET_CATALOG_ITEM) editor.setSelectedItem(MODULAR_CABINET_CATALOG_ITEM)
  editor.setPhase('building')
  editor.setCatalogCategory(null)
  editor.setMode('build')
  editor.setTool('cabinet')
}

export function activatePaintMode(): void {
  const editor = useEditor.getState()
  if (editor.mode === 'material-paint') return
  editor.setPhase('building')
  editor.armMaterialPaint()
}

export function activateTerrainSculptMode(): void {
  useEditor.getState().setMode('terrain-sculpt')
}

export function collectRoofFeatures(): RoofFeature[] {
  const features: RoofFeature[] = []
  for (const [kind, definition] of nodeRegistry.entries()) {
    if (
      definition.capabilities.roofAccessory === undefined &&
      definition.presentation?.paletteGroup !== 'roof-features'
    )
      continue
    if (definition.capabilities.wallOpeningPlacement) continue
    const icon = definition.presentation?.icon
    features.push({
      id: kind,
      kind,
      label: nodeLabelDescriptor(kind, definition.presentation?.label ?? kind),
      iconSrc: icon?.kind === 'url' ? icon.src : '/icons/roof.webp',
    })
  }
  return features
}

export function activateRoofFeatureTool(feature: Pick<RoofFeature, 'kind'>): void {
  const editor = useEditor.getState()
  useViewer.getState().setSelection({ selectedIds: [], zoneId: null })
  editor.setPhase('building')
  editor.setCatalogCategory(null)
  editor.setMode('build')
  if (feature.kind) editor.setTool(feature.kind)
}

export function activateRoofType(roofType: RoofType): void {
  const editor = useEditor.getState()
  if (!(editor.mode === 'build' && editor.tool === 'roof')) activateBuildTool('roof')
  const footprintSource = getRoofFootprintSource(
    roofType,
    editor.toolDefaults.roof?.footprintSource,
  )
  editor.setToolDefaults('roof', { ...editor.toolDefaults.roof, roofType, footprintSource })
}

export function activateRoofFootprintSource(footprintSource: RoofFootprintSource): void {
  const editor = useEditor.getState()
  if (!(editor.mode === 'build' && editor.tool === 'roof')) activateBuildTool('roof')
  editor.setToolDefaults('roof', { ...editor.toolDefaults.roof, footprintSource })
}
