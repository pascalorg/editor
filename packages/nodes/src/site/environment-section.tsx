'use client'

import {
  ENVIRONMENT_BIOMES,
  type EnvironmentBiome,
  SHORE_DIRECTIONS,
  SHORE_STYLES,
  type ShoreDirection,
  type ShoreStyle,
  type SiteEnvironment,
  type SiteNode,
  type SiteWater,
  SURROUND_PROFILES,
  type SurroundProfile,
  terrainFieldOf,
  usePascalI18n,
  type WaterExtent,
} from '@pascal-app/core'
import { PanelSection, SliderControl } from '@pascal-app/editor'
import { type ReactNode, useMemo } from 'react'
import { resolveWaterShore } from './terrain-surround'

const METRES_PER_FOOT = 0.3048
const DEFAULT_WATER_LEVEL_M = -2
/** Past this the sea is out of the picture, and the water starts by the lot instead. */
const DEEPEST_SEA_BELOW_LOT_M = 120

const SEA_EXTENTS: ReadonlySet<WaterExtent> = new Set(['coast', 'peninsula', 'bay', 'island'])
/** What names a side the water lies on; the others surround the lot or lie inside it. */
const SIDED_EXTENTS: ReadonlySet<WaterExtent> = new Set([
  'coast',
  'peninsula',
  'bay',
  'lake',
  'river',
])

type I18n = ReturnType<typeof usePascalI18n>

/**
 * Where a new water stands: the sea at its real level under a lot whose elevation was read, and
 * just below the ground everywhere else.
 */
export function initialWaterLevel(site: Pick<SiteNode, 'metadata'>, extent: WaterExtent): number {
  const sample = (site.metadata as { terrainSample?: { datumFt?: unknown } } | undefined)
    ?.terrainSample
  const datumFt = sample?.datumFt
  if (!SEA_EXTENTS.has(extent) || typeof datumFt !== 'number') return DEFAULT_WATER_LEVEL_M
  const datumM = Math.round(datumFt * METRES_PER_FOOT * 10) / 10
  return datumM > 0 && datumM <= DEEPEST_SEA_BELOW_LOT_M ? -datumM : DEFAULT_WATER_LEVEL_M
}

function shownExtent(water: SiteWater): WaterExtent {
  if (water.extent === 'horizon') return 'island'
  return water.extent ?? (water.polygon ? 'polygon' : 'coast')
}

const extentLabels = (i18n: I18n): Record<Exclude<WaterExtent, 'horizon'>, string> => ({
  coast: i18n._({ id: 'node.site.environment.coast', message: 'Ocean coast' }),
  peninsula: i18n._({ id: 'node.site.environment.peninsula', message: 'Peninsula / cape' }),
  bay: i18n._({ id: 'node.site.environment.bay', message: 'Bay / cove / fjord' }),
  lake: i18n._({ id: 'node.site.environment.lake', message: 'Lakefront' }),
  river: i18n._({ id: 'node.site.environment.river', message: 'River / canal' }),
  island: i18n._({ id: 'node.site.environment.island', message: 'Island (sea all round)' }),
  lot: i18n._({ id: 'node.site.environment.lot', message: 'Inside lot' }),
  polygon: i18n._({ id: 'node.site.environment.polygon', message: 'Custom outline' }),
})

const directionLabels = (i18n: I18n): Record<ShoreDirection, string> => ({
  north: i18n._({ id: 'node.site.environment.north', message: 'North' }),
  northeast: i18n._({ id: 'node.site.environment.northeast', message: 'Northeast' }),
  east: i18n._({ id: 'node.site.environment.east', message: 'East' }),
  southeast: i18n._({ id: 'node.site.environment.southeast', message: 'Southeast' }),
  south: i18n._({ id: 'node.site.environment.south', message: 'South' }),
  southwest: i18n._({ id: 'node.site.environment.southwest', message: 'Southwest' }),
  west: i18n._({ id: 'node.site.environment.west', message: 'West' }),
  northwest: i18n._({ id: 'node.site.environment.northwest', message: 'Northwest' }),
})

const shoreLabels = (i18n: I18n): Record<ShoreStyle, string> => ({
  auto: i18n._({ id: 'node.site.environment.auto', message: 'Auto' }),
  cliff: i18n._({ id: 'node.site.environment.cliff', message: 'Cliff' }),
  beach: i18n._({ id: 'node.site.environment.beach', message: 'Beach' }),
  bank: i18n._({ id: 'node.site.environment.bank', message: 'Bank' }),
})

const surroundLabels = (i18n: I18n): Record<SurroundProfile, string> => ({
  auto: i18n._({ id: 'node.site.environment.auto', message: 'Auto' }),
  flat: i18n._({ id: 'node.site.environment.flat', message: 'Flat' }),
  hills: i18n._({ id: 'node.site.environment.hills', message: 'Hills' }),
  mountain: i18n._({ id: 'node.site.environment.mountain', message: 'Mountain' }),
  canyon: i18n._({ id: 'node.site.environment.canyon', message: 'Canyon' }),
  'real-dem': i18n._({
    id: 'node.site.environment.realGround',
    message: 'Real ground (address)',
  }),
})

const biomeLabels = (i18n: I18n): Record<EnvironmentBiome, string> => ({
  default: i18n._({ id: 'node.site.environment.default', message: 'Default' }),
  temperate: i18n._({ id: 'node.site.environment.temperate', message: 'Temperate' }),
  mediterranean: i18n._({ id: 'node.site.environment.mediterranean', message: 'Mediterranean' }),
  alpine: i18n._({ id: 'node.site.environment.alpine', message: 'Alpine' }),
  desert: i18n._({ id: 'node.site.environment.desert', message: 'Desert' }),
  tropical: i18n._({ id: 'node.site.environment.tropical', message: 'Tropical' }),
})

/** What lies round the lot: its water, the relief on the horizon and the climate. */
export function EnvironmentSection({
  node,
  update,
}: {
  node: SiteNode
  update: (patch: Partial<SiteNode>) => void
}) {
  const i18n = usePascalI18n()
  const { water, environment } = node
  const extent = water ? shownExtent(water) : null
  const extents = extentLabels(i18n)
  const directions = directionLabels(i18n)
  const shores = shoreLabels(i18n)
  const surrounds = surroundLabels(i18n)
  const biomes = biomeLabels(i18n)
  const drawn = useMemo(
    () => resolveWaterShore(terrainFieldOf(node), node.polygon?.points, node.water),
    [node],
  )

  const updateWater = (patch: Partial<SiteWater>) => {
    if (water) update({ water: withoutUndefined({ ...water, ...patch }) })
  }
  const updateEnvironment = (patch: Partial<SiteEnvironment>) => {
    const next = withoutUndefined({ ...environment, ...patch })
    update({ environment: Object.keys(next).length > 0 ? next : undefined })
  }

  return (
    <PanelSection title={i18n._({ id: 'node.site.panel.environment', message: 'Environment' })}>
      <SelectRow
        label={i18n._({ id: 'node.site.panel.waterGeography', message: 'Water' })}
        onChange={(value) => {
          if (value === 'none') {
            update({ water: undefined })
            return
          }
          const next = value as WaterExtent
          update({
            water: {
              ...water,
              levelM: water?.levelM ?? initialWaterLevel(node, next),
              extent: next,
            },
          })
        }}
        value={extent ?? 'none'}
      >
        <option value="none">
          {i18n._({ id: 'node.site.environment.none', message: 'None' })}
        </option>
        {Object.entries(extents).map(([value, label]) =>
          value !== 'polygon' || water?.polygon ? (
            <option key={value} value={value}>
              {label}
            </option>
          ) : null,
        )}
      </SelectRow>

      {water && extent ? (
        <>
          <SliderControl
            label={i18n._({ id: 'node.site.panel.waterLevel', message: 'Water level' })}
            onChange={(levelM) => updateWater({ levelM })}
            precision={2}
            step={0.1}
            unit="m"
            value={water.levelM}
          />
          {SIDED_EXTENTS.has(extent) ? (
            <SelectRow
              label={i18n._({ id: 'node.site.panel.waterDirection', message: 'Water side' })}
              onChange={(value) => {
                if (value === 'bearing') return
                updateWater({
                  azimuthDeg: undefined,
                  shoreDirection: value === 'auto' ? undefined : (value as ShoreDirection),
                })
              }}
              value={water.azimuthDeg !== undefined ? 'bearing' : (water.shoreDirection ?? 'auto')}
            >
              <option value="auto">
                {i18n._({
                  id: 'node.site.environment.autoDirection',
                  message: 'Auto (where the ground falls)',
                })}
              </option>
              {water.azimuthDeg !== undefined ? (
                <option value="bearing">
                  {i18n._({
                    id: 'node.site.environment.bearing',
                    message: 'Bearing {degrees}°',
                    values: { degrees: String(Math.round(water.azimuthDeg)) },
                  })}
                </option>
              ) : null}
              {SHORE_DIRECTIONS.map((direction) => (
                <option key={direction} value={direction}>
                  {directions[direction]}
                </option>
              ))}
            </SelectRow>
          ) : null}
          <SelectRow
            label={i18n._({ id: 'node.site.panel.shoreStyle', message: 'Shoreline' })}
            onChange={(value) => updateWater({ shoreStyle: value === 'auto' ? undefined : value })}
            value={water.shoreStyle ?? 'auto'}
          >
            {SHORE_STYLES.map((style) => (
              <option key={style} value={style}>
                {shores[style]}
              </option>
            ))}
          </SelectRow>
          {extent === 'lake' || extent === 'bay' ? (
            <LengthRow
              automatic={drawn.reachM}
              label={i18n._({ id: 'node.site.panel.waterReach', message: 'Far shore' })}
              min={10}
              onChange={(reachM) => updateWater({ reachM })}
              value={water.reachM}
            />
          ) : null}
          {extent === 'river' || extent === 'peninsula' || extent === 'bay' ? (
            <LengthRow
              automatic={extent === 'river' ? drawn.riverWidthM : 2 * drawn.lakeHalfWidthM}
              label={i18n._({ id: 'node.site.panel.waterWidth', message: 'Width' })}
              min={4}
              onChange={(widthM) => updateWater({ widthM })}
              value={water.widthM}
            />
          ) : null}
        </>
      ) : null}

      <SelectRow
        label={i18n._({ id: 'node.site.panel.horizonTerrain', message: 'Horizon' })}
        onChange={(value) => updateEnvironment({ surround: value === 'auto' ? undefined : value })}
        value={environment?.surround ?? 'auto'}
      >
        {SURROUND_PROFILES.map((profile) => (
          <option
            disabled={profile === 'real-dem' && !environment?.surroundDem}
            key={profile}
            value={profile}
          >
            {surrounds[profile]}
          </option>
        ))}
      </SelectRow>

      <SelectRow
        label={i18n._({ id: 'node.site.panel.biome', message: 'Biome' })}
        onChange={(value) => updateEnvironment({ biome: value === 'default' ? undefined : value })}
        value={environment?.biome ?? 'default'}
      >
        {ENVIRONMENT_BIOMES.map((biome) => (
          <option key={biome} value={biome}>
            {biomes[biome]}
          </option>
        ))}
      </SelectRow>
    </PanelSection>
  )
}

function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

function SelectRow({
  label,
  value,
  onChange,
  children,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  children: ReactNode
}) {
  return (
    <label className="flex items-center justify-between gap-2 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <select
        className="w-36 rounded-md border border-border/70 bg-background px-2 py-1 text-foreground text-xs"
        onChange={(event) => onChange(event.target.value)}
        value={value}
      >
        {children}
      </select>
    </label>
  )
}

/** A length of the water. One the site leaves open reads as such, and can be left open again. */
function LengthRow({
  label,
  value,
  automatic,
  min,
  onChange,
}: {
  label: string
  value: number | undefined
  /** What the water is drawn with while the site leaves it open. */
  automatic: number
  min: number
  onChange: (metres: number | undefined) => void
}) {
  const i18n = usePascalI18n()
  const isAuto = value === undefined
  return (
    <SliderControl
      chip={
        isAuto ? null : (
          <button
            className="text-muted-foreground text-xs hover:text-foreground"
            onClick={() => onChange(undefined)}
            type="button"
          >
            {i18n._({ id: 'node.site.environment.resetToAuto', message: 'Reset to auto' })}
          </button>
        )
      }
      label={label}
      max={4000}
      min={min}
      onChange={onChange}
      precision={1}
      step={1}
      unit="m"
      value={value ?? automatic}
      valueText={
        isAuto ? i18n._({ id: 'node.site.environment.automatic', message: 'auto' }) : undefined
      }
    />
  )
}
