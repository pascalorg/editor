'use client'

import {
  getMaterialSwatch,
  type MaterialCatalogItem,
  type MaterialTarget,
  toLibraryMaterialRef,
  usePascalI18n,
} from '@pascal-app/core'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@pascal-app/viewer/ui'
import { ChevronDown, Plus } from 'lucide-react'
import { useState } from 'react'
import { useMaterialCatalogModel } from '../../../lib/material-catalog-model'
import { MaterialSwatchFill } from './material-swatch-fill'
import { triggerSFX } from '../../../lib/sfx-bus'
import { MaterialPreviewDialog } from './material-preview-dialog'

export type { MaterialSourceFilter } from '../../../lib/material-catalog-model'

export type MaterialPickerProps = {
  selectedMaterialPreset?: string
  onSelectMaterialPreset?: (materialPreset: string) => void
  disabled?: boolean
  nodeType?: MaterialTarget
  hideSideControl?: boolean
  onCreateMaterialRequest?: () => void
  /** Whether switching category tabs selects the tab's first material (paint mode does). */
  selectOnCategoryChange?: boolean
}

function getCategoryLabel(category: string) {
  return category.charAt(0).toUpperCase() + category.slice(1)
}

/**
 * Catalog material picker: a fixed row of category tabs and a source filter row
 * over a scrollable grid of swatches. Scene-material creation lives in the
 * scene-material section (the host's `+` action); `onCreateMaterialRequest` is
 * the host's entry point for authoring a new *library* material.
 */
export function MaterialPicker({
  selectedMaterialPreset,
  onSelectMaterialPreset,
  disabled = false,
  onCreateMaterialRequest,
  selectOnCategoryChange = true,
}: MaterialPickerProps) {
  const i18n = usePascalI18n()
  const {
    selectedCategory,
    setSelectedCategory,
    sourceFilter,
    setSourceFilter,
    visibleSourceFilters,
    availableCategories,
    catalogItems,
    select: handleCatalogSelect,
  } = useMaterialCatalogModel(
    selectedMaterialPreset,
    onSelectMaterialPreset,
    disabled,
    selectOnCategoryChange,
  )
  const [previewItem, setPreviewItem] = useState<MaterialCatalogItem | null>(null)

  return (
    <div
      className={`flex h-full min-h-0 flex-col gap-2 ${disabled ? 'pointer-events-none opacity-50' : ''}`}
    >
      {/* Fixed, outside the scroll region: one category menu, then the source
          filter tabs — underline style, matching the catalog browse surfaces
          (Items / Rooms / Build / Search). */}
      <div className="flex shrink-0 items-center gap-3 border-border border-b">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              aria-label={i18n._({
                id: 'editor.materialPicker.categoryMenu',
                message: 'Material category',
              })}
              className="mb-1 flex items-center gap-1 rounded-full border border-border px-3 py-1 font-medium text-xs transition-colors hover:border-foreground/25"
              type="button"
            >
              {selectedCategory ? getCategoryLabel(selectedCategory) : i18n._({ id: 'editor.materialPicker.category', message: 'Category' })}
              <ChevronDown className="size-3.5 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-40">
            <DropdownMenuRadioGroup
              onValueChange={(category) => {
                triggerSFX('sfx:menu-click')
                setSelectedCategory(category as typeof selectedCategory)
              }}
              value={selectedCategory}
            >
              {availableCategories.map((category) => (
                <DropdownMenuRadioItem key={category} value={category}>
                  {getCategoryLabel(category)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="ml-auto flex items-center gap-3">
        {visibleSourceFilters.map((filter) => (
          <button
            className={`-mb-px border-b-2 px-0.5 py-1.5 font-medium text-xs transition-colors ${
              sourceFilter === filter.id
                ? 'border-foreground text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
            key={filter.id}
            onClick={() => {
              triggerSFX('sfx:menu-click')
              setSourceFilter(filter.id)
            }}
            onMouseEnter={() => triggerSFX('sfx:menu-hover')}
            type="button"
          >
            {filter.label}
          </button>
        ))}
        </div>
      </div>
      {/* The only scrolling region. */}
      <div
        className="subtle-scrollbar grid min-h-0 flex-1 auto-rows-min gap-2 overflow-y-auto pb-1"
        style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(72px, 1fr))' }}
      >
        {onCreateMaterialRequest ? (
          <button
            className="group relative flex flex-col gap-1.5 rounded-xl p-1.5 transition-colors hover:cursor-pointer hover:bg-sidebar-accent"
            onClick={() => {
              triggerSFX('sfx:menu-click')
              onCreateMaterialRequest()
            }}
            onMouseEnter={() => triggerSFX('sfx:menu-hover')}
            type="button"
          >
            <div className="flex aspect-square w-full items-center justify-center rounded-lg border border-border/45 border-dashed">
              <Plus className="size-5 text-muted-foreground group-hover:text-foreground" />
            </div>
            <span className="truncate px-0.5 text-left font-medium text-[11px] text-muted-foreground group-hover:text-foreground">
              New material
            </span>
          </button>
        ) : null}
        {catalogItems.map((item) => {
          const isSelected = selectedMaterialPreset === toLibraryMaterialRef(item.id)
          const use = () => {
            triggerSFX('sfx:menu-click')
            handleCatalogSelect(item.id)
          }
          return (
            <div className="group/tile relative" key={item.id}>
              <button
                className={`group relative flex w-full flex-col gap-1.5 rounded-xl p-1.5 transition-colors hover:cursor-pointer hover:bg-sidebar-accent ${
                  isSelected ? 'bg-sidebar-accent ring-1 ring-primary ring-inset' : ''
                }`}
                onClick={use}
                onMouseEnter={() => triggerSFX('sfx:menu-hover')}
                type="button"
              >
                <MaterialSwatchFill
                  aria-label={item.label}
                  className="relative aspect-square w-full overflow-hidden rounded-lg transition-transform duration-200 ease-out group-hover/tile:scale-[0.96]"
                  role="img"
                  swatch={getMaterialSwatch(item)}
                />
                <span className="truncate px-0.5 text-left font-medium text-[11px] text-muted-foreground group-hover:text-foreground">
                  {item.label}
                </span>
              </button>
              {/* Hover / focus actions over the swatch: use it, or open it in the preview. They take
                  clicks only while shown (a hovering pointer or keyboard focus), so a tap on a touch
                  screen, or a click before they appear, reaches the tile and uses the material. */}
              <div className="pointer-events-none absolute inset-x-1.5 top-1.5 flex aspect-square flex-col items-center justify-center gap-1 opacity-0 transition-opacity duration-200 ease-out group-focus-within/tile:opacity-100 group-hover/tile:opacity-100">
                <button
                  className="pointer-events-none w-[min(100%,4.5rem)] translate-y-1 rounded-full group-focus-within/tile:pointer-events-auto group-hover/tile:pointer-events-auto bg-white/95 px-2 py-0.5 font-medium text-[10.5px] text-neutral-900 shadow-sm transition-[transform,background-color] duration-200 ease-out hover:bg-white group-hover/tile:translate-y-0 group-focus-within/tile:translate-y-0"
                  onClick={use}
                  type="button"
                >
                  {i18n._({ id: 'editor.materialPicker.use', message: 'Use' })}
                </button>
                <button
                  className="pointer-events-none w-[min(100%,4.5rem)] translate-y-1 rounded-full group-focus-within/tile:pointer-events-auto group-hover/tile:pointer-events-auto bg-black/55 px-2 py-0.5 font-medium text-[10.5px] text-white shadow-sm backdrop-blur transition-[transform,background-color] delay-[25ms] duration-200 ease-out hover:bg-black/75 group-hover/tile:translate-y-0 group-focus-within/tile:translate-y-0"
                  onClick={() => {
                    triggerSFX('sfx:menu-click')
                    setPreviewItem(item)
                  }}
                  type="button"
                >
                  {i18n._({ id: 'editor.materialPicker.preview', message: 'Preview' })}
                </button>
              </div>
            </div>
          )
        })}
      </div>
      <MaterialPreviewDialog
        item={previewItem}
        items={catalogItems}
        onClose={() => setPreviewItem(null)}
        onItemChange={setPreviewItem}
        onUse={(item) => {
          triggerSFX('sfx:menu-click')
          handleCatalogSelect(item.id)
          setPreviewItem(null)
        }}
      />
    </div>
  )
}
