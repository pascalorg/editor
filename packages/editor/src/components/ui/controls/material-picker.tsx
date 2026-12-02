'use client'

import {
  getMaterialSwatch,
  type MaterialCatalogItem,
  type MaterialTarget,
  toLibraryMaterialRef,
} from '@pascal-app/core'
import { Plus } from 'lucide-react'
import { useState } from 'react'
import { useMaterialCatalogModel } from '../../../lib/material-catalog-model'
import { materialSwatchStyle } from '../../../lib/material-swatch-style'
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
      {/* Fixed category tabs — outside the scroll region. */}
      <div className="flex shrink-0 flex-wrap gap-1">
        {availableCategories.map((category) => (
          <button
            className={`rounded-full px-3 py-1 font-medium text-xs transition-colors ${
              selectedCategory === category
                ? 'bg-foreground text-background'
                : 'text-muted-foreground hover:text-foreground'
            }`}
            key={category}
            onClick={() => {
              setSelectedCategory(category)
            }}
            type="button"
          >
            {getCategoryLabel(category)}
          </button>
        ))}
      </div>
      {/* Fixed source filter tabs — underline style, matching the catalog
          browse surfaces (Items / Rooms / Build / Search) rather than the
          pill-button category row above. */}
      <div className="flex shrink-0 items-center gap-4 px-1">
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
                <div
                  aria-label={item.label}
                  className="relative aspect-square w-full overflow-hidden rounded-lg transition-transform duration-200 ease-out group-hover/tile:scale-[0.96]"
                  role="img"
                  style={materialSwatchStyle(getMaterialSwatch(item))}
                />
                <span className="truncate px-0.5 text-left font-medium text-[11px] text-muted-foreground group-hover:text-foreground">
                  {item.label}
                </span>
              </button>
              {/* Hover / focus actions over the swatch: use it, or open it in the preview. */}
              <div className="pointer-events-none absolute inset-x-1.5 top-1.5 flex aspect-square flex-col items-center justify-center gap-1 opacity-0 transition-opacity duration-200 ease-out group-focus-within/tile:opacity-100 group-hover/tile:opacity-100">
                <button
                  className="pointer-events-auto w-[min(100%,4.5rem)] translate-y-1 rounded-full bg-white/95 px-2 py-0.5 font-medium text-[10.5px] text-neutral-900 shadow-sm transition-[transform,background-color] duration-200 ease-out hover:bg-white group-hover/tile:translate-y-0 group-focus-within/tile:translate-y-0"
                  onClick={use}
                  type="button"
                >
                  Use
                </button>
                <button
                  className="pointer-events-auto w-[min(100%,4.5rem)] translate-y-1 rounded-full bg-black/55 px-2 py-0.5 font-medium text-[10.5px] text-white shadow-sm backdrop-blur transition-[transform,background-color] delay-[25ms] duration-200 ease-out hover:bg-black/75 group-hover/tile:translate-y-0 group-focus-within/tile:translate-y-0"
                  onClick={() => {
                    triggerSFX('sfx:menu-click')
                    setPreviewItem(item)
                  }}
                  type="button"
                >
                  Preview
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
