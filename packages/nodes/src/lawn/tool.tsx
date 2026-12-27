'use client'

import { type AnyNode, resolveSiteGround, type SceneApi } from '@pascal-app/core'
import { installBrushInput, ToolPreviewLine, useRegistryToolContext } from '@pascal-app/editor'
import { Html } from '@react-three/drei'
import { createPortal, useThree } from '@react-three/fiber'
import { useEffect, useState } from 'react'
import { GardenToolTarget } from '../shared/garden-draft-preview'
import { siteFrame } from '../shared/site-frame'
import { lawnBrushColor, useLawnAuthoring } from './brush'
import { useLawnBrush } from './brush-feedback'
import { lawnPointerPoint } from './tool-ground'

type Point = [number, number]
type LawnSettings = ReturnType<typeof useLawnAuthoring.getState>

/**
 * The lawn brush on the 3D canvas. The outline is drawn by the draw-area family; while the tool
 * paints, the shared brush gesture owns the pointer and this view only aims it at Site ground.
 */
export default function LawnTool() {
  const context = useRegistryToolContext()
  const frame = siteFrame(context.sceneApi, context.activeLevelId)
  const siteId = frame?.site.id
  const settings = useLawnAuthoring()
  const camera = useThree((state) => state.camera)
  const canvas = useThree((state) => state.gl.domElement)
  const { gesture, message } = useLawnBrush(siteId)
  const [cursor, setCursor] = useState<Point | null>(null)
  const { sceneApi } = context
  useEffect(
    () =>
      installBrushInput({
        element: canvas,
        gesture,
        point: (event) => {
          const nodes: Readonly<Record<string, AnyNode | undefined>> = sceneApi.nodes()
          const site = siteId ? nodes[siteId] : null
          return lawnPointerPoint(event, camera, canvas, site?.type === 'site' ? site : null)
        },
        hover: setCursor,
      }),
    [gesture, canvas, camera, sceneApi, siteId],
  )
  return (
    <LawnBrushFeedback
      cursor={cursor}
      message={message}
      siteId={siteId}
      sceneApi={sceneApi}
      settings={settings}
    />
  )
}

function LawnBrushCursor({
  cursor,
  settings,
  elevate,
}: {
  cursor: Point
  settings: LawnSettings
  elevate: (point: Point) => [number, number, number]
}) {
  return (
    <>
      {[0.25, 0.5, 0.75, 1].map((fraction) => (
        <ToolPreviewLine
          key={fraction}
          points={Array.from({ length: 65 }, (_, i) =>
            elevate([
              cursor[0] + Math.cos((i * Math.PI) / 32) * settings.radiusM * fraction,
              cursor[1] + Math.sin((i * Math.PI) / 32) * settings.radiusM * fraction,
            ]),
          )}
          color={lawnBrushColor[settings.effect]}
          opacity={(1 - fraction * 0.7) * 0.6}
          lineWidth={2}
        />
      ))}
    </>
  )
}

function LawnBrushFeedback({
  cursor,
  message,
  siteId,
  sceneApi,
  settings,
}: {
  cursor: Point | null
  message: string | null
  siteId?: string
  sceneApi: SceneApi
  settings: LawnSettings
}) {
  const scene = useThree((state) => state.scene)
  const ground = resolveSiteGround(siteId, sceneApi.nodes())
  const elevate = ([x, z]: Point): [number, number, number] => [x, ground.heightAt(x, z) + 0.035, z]
  return createPortal(
    <group userData={{ pascalExport: 'strip' }}>
      {/* The ring keeps the colour of its effect, as the terrain brush's ring keeps its verb's. */}
      <GardenToolTarget at={cursor} ground={ground} />
      {cursor && <LawnBrushCursor cursor={cursor} settings={settings} elevate={elevate} />}
      {message && cursor && (
        <Html position={elevate(cursor)} style={{ pointerEvents: 'none', width: 260 }}>
          <p className="rounded-lg bg-background p-2 text-xs text-foreground" role="status">
            {message}
          </p>
        </Html>
      )}
    </group>,
    scene,
  )
}
