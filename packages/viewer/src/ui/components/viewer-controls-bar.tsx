'use client'

import { emitter, type PascalI18n, usePascalI18n } from '@pascal-app/core'
import {
  Camera,
  CarFront,
  Check,
  Contrast,
  Diamond,
  Drone,
  Eye,
  EyeOff,
  Footprints,
  Layers,
  Layers2,
  Palette,
  SlidersHorizontal,
  Square,
  SwatchBook,
} from 'lucide-react'
import { useHasDriveableCar } from '../../components/viewer/first-person/driveable-car'
import { CLAY_PALETTE } from '../../lib/materials'
import { getSceneTheme, SCENE_THEMES } from '../../lib/scene-themes'
import { getViewerConfig } from '../../lib/viewer-config'
import useViewer from '../../store/use-viewer'
import { useIsMobile } from '../hooks/use-mobile'
import { cn } from '../lib/cn'
import { FLOATING_ACTIVE, FLOATING_SURFACE } from '../lib/floating'
import { sceneThemeName } from '../lib/scene-theme-name'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../primitives/dropdown-menu'
import { TooltipProvider } from '../primitives/tooltip'
import { ActionButton } from './action-button'
import { FollowPascalToggle } from './follow-pascal-toggle'
import { DaylightMenu, EdgesToggleItem, QualityMenu } from './render-settings-menu'
import { SKY_DOCK_HEIGHT, SkyControl } from './sky-control'

// Resolved per render from `configureViewer({ iconsBaseUrl })`: app icons, not item assets.
/** A dock button: 28 px round, raised while on. The dock is dark-scoped. */
const DOCK_BUTTON =
  'size-7 rounded-full p-0 text-muted-foreground hover:bg-white/8 hover:text-foreground'
const DOCK_ICON = 'size-[19px] object-contain transition-[opacity,filter] duration-200'
const DOCK_ICON_IDLE = 'opacity-70 grayscale group-hover:opacity-100 group-hover:grayscale-0'

const iconUrl = (name: string) => `${getViewerConfig().iconsBaseUrl}/${name}.webp`

const wallModeConfig = {
  up: { icon: 'room' },
  cutaway: { icon: 'wallcut' },
  down: { icon: 'walllow' },
} as const

function levelModeLabel(
  mode: 'stacked' | 'exploded' | 'solo' | 'manual',
  i18n: PascalI18n,
): string {
  if (mode === 'stacked') return i18n._({ id: 'viewer.levels.stacked', message: 'Stacked' })
  if (mode === 'exploded') return i18n._({ id: 'viewer.levels.exploded', message: 'Exploded' })
  if (mode === 'solo') return i18n._({ id: 'viewer.levels.solo', message: 'Solo' })
  return i18n._({ id: 'viewer.levels.manual', message: 'Manual' })
}

function wallModeLabel(mode: keyof typeof wallModeConfig, i18n: PascalI18n): string {
  if (mode === 'up') return i18n._({ id: 'viewer.walls.fullHeight', message: 'Full height' })
  if (mode === 'down') return i18n._({ id: 'viewer.walls.low', message: 'Low' })
  return i18n._({ id: 'viewer.walls.cutaway', message: 'Cutaway' })
}

// Keep the dropdown open when flipping an in-place toggle row.
const keepOpen = (event: Event, fn: () => void) => {
  event.preventDefault()
  fn()
}

// Scans + guides folded into one control. A baked GLB carries none of its own,
// but the GLB viewer re-adds them from scene data when the privacy flags allow,
// so the toggle shows for whichever exist.
function VisibilityMenu({
  canShowScans,
  canShowGuides,
}: {
  canShowScans: boolean
  canShowGuides: boolean
}) {
  const i18n = usePascalI18n()
  const showScans = useViewer((s) => s.showScans)
  const showGuides = useViewer((s) => s.showGuides)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ActionButton
          className={DOCK_BUTTON}
          label={i18n._({ id: 'viewer.visibility.title', message: 'Visibility' })}
          size="icon"
          tooltipClassName="dark"
          tooltipSide="top"
          variant="ghost"
        >
          <Eye className="size-4" />
        </ActionButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="dark min-w-44" side="top">
        {canShowScans && (
          <DropdownMenuItem
            onSelect={(e) => keepOpen(e, () => useViewer.getState().setShowScans(!showScans))}
          >
            <img alt="" className="h-4 w-4 object-contain" src={iconUrl('mesh')} />
            <span>{i18n._({ id: 'viewer.visibility.scans', message: 'Scans' })}</span>
            {showScans ? (
              <Eye className="ml-auto h-4 w-4 text-foreground" />
            ) : (
              <EyeOff className="ml-auto h-4 w-4 text-muted-foreground" />
            )}
          </DropdownMenuItem>
        )}
        {canShowGuides && (
          <DropdownMenuItem
            onSelect={(e) => keepOpen(e, () => useViewer.getState().setShowGuides(!showGuides))}
          >
            <img alt="" className="h-4 w-4 object-contain" src={iconUrl('floorplan')} />
            <span>{i18n._({ id: 'viewer.visibility.guides', message: 'Guides' })}</span>
            {showGuides ? (
              <Eye className="ml-auto h-4 w-4 text-foreground" />
            ) : (
              <EyeOff className="ml-auto h-4 w-4 text-muted-foreground" />
            )}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// One "Display" button gathering shadows, camera projection, colors, render
// mode, scene theme and edges.
function DisplayMenu() {
  const i18n = usePascalI18n()
  const cameraMode = useViewer((s) => s.cameraMode)
  const textures = useViewer((s) => s.textures)
  const shadows = useViewer((s) => s.shadows)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const activeTheme = getSceneTheme(sceneTheme)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ActionButton
          className={DOCK_BUTTON}
          label={i18n._({ id: 'viewer.display.title', message: 'Display settings' })}
          size="icon"
          tooltipClassName="dark"
          tooltipSide="top"
          variant="ghost"
        >
          <SlidersHorizontal className="size-4" />
        </ActionButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="dark min-w-56" side="top">
        <DropdownMenuItem
          onSelect={(e) => keepOpen(e, () => useViewer.getState().setShadows(!shadows))}
        >
          <Contrast className="h-4 w-4" />
          <span>{i18n._({ id: 'viewer.display.shadows', message: 'Shadows' })}</span>
          <span className="ml-auto text-muted-foreground text-xs">
            {shadows
              ? i18n._({ id: 'viewer.common.on', message: 'On' })
              : i18n._({ id: 'viewer.common.off', message: 'Off' })}
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={(e) =>
            keepOpen(e, () =>
              useViewer
                .getState()
                .setCameraMode(cameraMode === 'perspective' ? 'orthographic' : 'perspective'),
            )
          }
        >
          <Camera className="h-4 w-4" />
          <span>{i18n._({ id: 'viewer.display.camera', message: 'Camera' })}</span>
          <span className="ml-auto text-muted-foreground text-xs">
            {cameraMode === 'perspective'
              ? i18n._({ id: 'viewer.display.perspective', message: 'Perspective' })
              : i18n._({ id: 'viewer.display.orthographic', message: 'Orthographic' })}
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={(e) => keepOpen(e, () => useViewer.getState().setTextures(!textures))}
        >
          {textures ? <Palette className="h-4 w-4" /> : <Square className="h-4 w-4" />}
          <span>{i18n._({ id: 'viewer.display.colors', message: 'Colors' })}</span>
          <span className="ml-auto text-muted-foreground text-xs">
            {textures
              ? i18n._({ id: 'viewer.display.colored', message: 'Colored' })
              : i18n._({ id: 'viewer.display.monochrome', message: 'Monochrome' })}
          </span>
        </DropdownMenuItem>

        <DropdownMenuSeparator />

        <QualityMenu subContentClassName="dark min-w-56" />

        {textures ? (
          <DaylightMenu subContentClassName="dark min-w-48" />
        ) : (
          <>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <SwatchBook className="h-4 w-4" />
                <span>{i18n._({ id: 'viewer.theme.title', message: 'Scene theme' })}</span>
                <span className="ml-auto truncate text-muted-foreground text-xs">
                  {sceneThemeName(activeTheme.id, activeTheme.name, i18n)}
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="dark min-w-48">
                {SCENE_THEMES.map((theme) => {
                  const swatches = (['wall', 'roof', 'floor', 'glazing'] as const).map(
                    (role) => theme.clayTints?.[role] ?? CLAY_PALETTE[role],
                  )
                  return (
                    <DropdownMenuItem
                      className="gap-2"
                      key={theme.id}
                      onSelect={() => useViewer.getState().setSceneTheme(theme.id)}
                    >
                      <span
                        className="grid h-5 w-5 shrink-0 grid-cols-2 overflow-hidden rounded-sm border border-black/10"
                        style={{ backgroundColor: theme.background }}
                      >
                        {swatches.map((color, index) => (
                          <span key={`${theme.id}-${index}`} style={{ backgroundColor: color }} />
                        ))}
                      </span>
                      <span>{sceneThemeName(theme.id, theme.name, i18n)}</span>
                      {sceneTheme === theme.id ? <Check className="ml-auto h-4 w-4" /> : null}
                    </DropdownMenuItem>
                  )
                })}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <EdgesToggleItem />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export type ViewerControlsBarProps = {
  canShowScans?: boolean
  canShowGuides?: boolean
  /** A baked GLB is the active artifact: hide controls it can't honor (wall
   *  modes aren't baked into the GLB). */
  glbActive?: boolean
  /** In GLB mode, whether scans/guides were re-added from scene data — so the
   *  visibility control surfaces the matching toggle even though the artifact
   *  itself carries none. */
  glbHasScans?: boolean
  glbHasGuides?: boolean
  walkthroughActive?: boolean
  onWalkthroughToggle: () => void
  /** The free-flying drone camera; its button shows only with a handler, and never on touch. */
  droneActive?: boolean
  onDroneToggle?: () => void
  /** At the wheel of the scene's car; its button shows only with a handler and a car, never on touch. */
  driveActive?: boolean
  onDriveToggle?: () => void
  className?: string
}

export const ViewerControlsBar = ({
  canShowScans = true,
  canShowGuides = true,
  glbActive = false,
  glbHasScans = false,
  glbHasGuides = false,
  walkthroughActive = false,
  onWalkthroughToggle,
  droneActive = false,
  onDroneToggle,
  driveActive = false,
  onDriveToggle,
  className,
}: ViewerControlsBarProps) => {
  const i18n = usePascalI18n()
  const levelMode = useViewer((s) => s.levelMode)
  const wallMode = useViewer((s) => s.wallMode)
  const textures = useViewer((s) => s.textures)
  const isMobile = useIsMobile()
  const hasCar = useHasDriveableCar()
  // Sessions may carry a stale mode outside the cycle (e.g. the retired
  // 'translucent'); render and cycle it as cutaway instead of crashing.
  const safeWallMode = (
    wallMode in wallModeConfig ? wallMode : 'cutaway'
  ) as keyof typeof wallModeConfig

  return (
    <>
      {textures && !isMobile ? (
        // The sky (time and weather) beside the compass in the scene's bottom-left corner.
        <SkyControl dark height={SKY_DOCK_HEIGHT.viewer} style={{ left: 48 }} />
      ) : null}
      <div
        className={cn(
          'dark absolute bottom-4 left-1/2 z-20 -translate-x-1/2 text-foreground sm:bottom-6',
          className,
        )}
      >
        <TooltipProvider delayDuration={0}>
          <div
            data-surface="viewer-dock"
            className={cn(
              'pointer-events-auto flex max-w-[calc(100vw-1rem)] flex-row items-center justify-center gap-0.5 overflow-hidden rounded-full p-[3px]',
              FLOATING_SURFACE,
            )}
          >
            {((canShowScans && (!glbActive || glbHasScans)) ||
              (canShowGuides && (!glbActive || glbHasGuides))) && (
              <>
                <VisibilityMenu
                  canShowGuides={canShowGuides && (!glbActive || glbHasGuides)}
                  canShowScans={canShowScans && (!glbActive || glbHasScans)}
                />
                <div className="mx-1 h-4 w-px bg-border" />
              </>
            )}

            {/* Level mode */}
            <ActionButton
              className={cn(DOCK_BUTTON, levelMode !== 'stacked' && FLOATING_ACTIVE)}
              label={i18n._({
                id: 'viewer.levels.label',
                message: 'Levels: {mode}',
                values: { mode: levelModeLabel(levelMode, i18n) },
              })}
              onClick={() => {
                if (levelMode === 'manual') return useViewer.getState().setLevelMode('stacked')
                const modes: ('stacked' | 'exploded' | 'solo')[] = ['stacked', 'exploded', 'solo']
                const nextIndex = (modes.indexOf(levelMode as any) + 1) % modes.length
                useViewer.getState().setLevelMode(modes[nextIndex] ?? 'stacked')
              }}
              size="icon"
              tooltipClassName="dark"
              tooltipSide="top"
              variant="ghost"
            >
              {levelMode === 'solo' && <Diamond className="size-[18px]" />}
              {levelMode === 'exploded' && <Layers2 className="size-[18px]" />}
              {(levelMode === 'stacked' || levelMode === 'manual') && (
                <Layers className="size-[18px]" />
              )}
            </ActionButton>

            {/* Wall mode — parametric only; baked GLB walls are fixed-height. */}
            {!glbActive && (
              <ActionButton
                className={cn('group', DOCK_BUTTON, safeWallMode !== 'cutaway' && FLOATING_ACTIVE)}
                label={i18n._({
                  id: 'viewer.walls.label',
                  message: 'Walls: {mode}',
                  values: { mode: wallModeLabel(safeWallMode, i18n) },
                })}
                onClick={() => {
                  const modes: ('cutaway' | 'up' | 'down')[] = ['cutaway', 'up', 'down']
                  const nextIndex = (modes.indexOf(safeWallMode) + 1) % modes.length
                  useViewer.getState().setWallMode(modes[nextIndex] ?? 'cutaway')
                }}
                size="icon"
                tooltipClassName="dark"
                tooltipSide="top"
                variant="ghost"
              >
                <img
                  alt={wallModeLabel(safeWallMode, i18n)}
                  className={cn(DOCK_ICON, safeWallMode === 'cutaway' && DOCK_ICON_IDLE)}
                  height={28}
                  src={iconUrl(wallModeConfig[safeWallMode].icon)}
                  width={28}
                />
              </ActionButton>
            )}

            <div className="mx-1 h-4 w-px bg-border" />

            <DisplayMenu />

            <div className="mx-1 h-4 w-px bg-border" />

            {/* Walkthrough */}
            <ActionButton
              className={cn(DOCK_BUTTON, walkthroughActive && FLOATING_ACTIVE)}
              label={i18n._({
                id: 'viewer.walkthrough.label',
                message: 'Walkthrough: {state}',
                values: {
                  state: walkthroughActive
                    ? i18n._({ id: 'viewer.common.on', message: 'On' })
                    : i18n._({ id: 'viewer.common.off', message: 'Off' }),
                },
              })}
              onClick={onWalkthroughToggle}
              size="icon"
              tooltipClassName="dark"
              tooltipSide="top"
              variant="ghost"
            >
              <Footprints className="size-[18px]" />
            </ActionButton>

            {/* Drone — flying needs a keyboard. */}
            {onDroneToggle && !isMobile && (
              <ActionButton
                className={cn(DOCK_BUTTON, droneActive && FLOATING_ACTIVE)}
                label={i18n._({
                  id: 'viewer.drone.label',
                  message: 'Drone: {state}',
                  values: {
                    state: droneActive
                      ? i18n._({ id: 'viewer.common.on', message: 'On' })
                      : i18n._({ id: 'viewer.common.off', message: 'Off' }),
                  },
                })}
                onClick={onDroneToggle}
                size="icon"
                tooltipClassName="dark"
                tooltipSide="top"
                variant="ghost"
              >
                <Drone className="size-[18px]" />
              </ActionButton>
            )}

            {/* Drive — a baked scene has its car in one piece with the rest. */}
            {onDriveToggle && hasCar && !glbActive && !isMobile && (
              <ActionButton
                className={cn(DOCK_BUTTON, driveActive && FLOATING_ACTIVE)}
                label={i18n._({
                  id: 'viewer.drive.label',
                  message: 'Drive: {state}',
                  values: {
                    state: driveActive
                      ? i18n._({ id: 'viewer.common.on', message: 'On' })
                      : i18n._({ id: 'viewer.common.off', message: 'Off' }),
                  },
                })}
                onClick={onDriveToggle}
                size="icon"
                tooltipClassName="dark"
                tooltipSide="top"
                variant="ghost"
              >
                <CarFront className="size-[18px]" />
              </ActionButton>
            )}

            <div className="mx-1 h-4 w-px bg-border" />

            {/* Follow Pascal */}
            <FollowPascalToggle
              className={cn(DOCK_BUTTON, 'hidden sm:inline-flex')}
              tooltipClassName="dark"
            />

            {/* Camera actions */}
            <ActionButton
              className={cn('group hidden sm:inline-flex', DOCK_BUTTON)}
              label={i18n._({ id: 'viewer.camera.orbitLeft', message: 'Orbit left' })}
              onClick={() => emitter.emit('camera-controls:orbit-ccw')}
              size="icon"
              tooltipClassName="dark"
              tooltipSide="top"
              variant="ghost"
            >
              <img
                alt={i18n._({ id: 'viewer.camera.orbitLeft', message: 'Orbit left' })}
                className={cn(DOCK_ICON, DOCK_ICON_IDLE, '-scale-x-100')}
                src={iconUrl('rotate')}
              />
            </ActionButton>

            <ActionButton
              className={cn('group hidden sm:inline-flex', DOCK_BUTTON)}
              label={i18n._({ id: 'viewer.camera.orbitRight', message: 'Orbit right' })}
              onClick={() => emitter.emit('camera-controls:orbit-cw')}
              size="icon"
              tooltipClassName="dark"
              tooltipSide="top"
              variant="ghost"
            >
              <img
                alt={i18n._({ id: 'viewer.camera.orbitRight', message: 'Orbit right' })}
                className={cn(DOCK_ICON, DOCK_ICON_IDLE)}
                src={iconUrl('rotate')}
              />
            </ActionButton>

            <ActionButton
              className={cn('group', DOCK_BUTTON)}
              label={i18n._({ id: 'viewer.camera.topView', message: 'Top view' })}
              onClick={() => emitter.emit('camera-controls:top-view')}
              size="icon"
              tooltipClassName="dark"
              tooltipSide="top"
              variant="ghost"
            >
              <img
                alt={i18n._({ id: 'viewer.camera.topView', message: 'Top view' })}
                className={cn(DOCK_ICON, DOCK_ICON_IDLE)}
                src={iconUrl('topview')}
              />
            </ActionButton>
          </div>
        </TooltipProvider>
      </div>
    </>
  )
}
