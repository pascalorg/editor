'use client'

import {
  type AnyNodeId,
  measureStairDetail,
  resolveArcStairConstruction,
  resolveStairArcLayout,
  resolveStairWalkingPaths,
  STAIR_RAILING_SLOT_DEFAULT,
  type StairNode,
  type StairSegmentNode,
  useLiveNodeOverrides,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import {
  getStairBodyMaterials,
  getStairRailingMaterial,
  NodeRenderer,
  OVERLAY_LAYER,
  type StairBodyMaterials,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import { createPlaceholderGeometry } from '../shared/placeholder-geometry'
import { stairBufferGeometry } from './buffer-geometry'
import { ContinuousStairRailings } from './continuous-railings'
import { buildLegacyStairRailings } from './legacy-railing-recipe'
import {
  resolveStairBodySlotMaterials,
  resolveStairSegmentMaterials,
  resolveStairSlotMaterial,
} from './materials'
import { buildCurvedStepGeometry } from './shape-recipe'
import { buildStairTransitionGeometry } from './transition-recipe'
import { type StairRenderData, useStairRenderData } from './use-stair-render-data'

export const StairRenderer = ({ node: rawNode }: { node: StairNode }) => {
  const ref = useRef<THREE.Group>(null!)
  // Merge any live drag override into the node so curved/spiral geometry
  // (built declaratively in JSX below) rebuilds on every drag tick. The
  // resize arrows publish to `useLiveNodeOverrides` and only commit to
  // zustand on release — subscribing here turns those override writes
  // into the React re-renders that drive the visible mesh update.
  const liveOverride = useLiveNodeOverrides((s) => s.overrides.get(rawNode.id))
  const node = useMemo<StairNode>(
    () => (liveOverride ? ({ ...rawNode, ...liveOverride } as StairNode) : rawNode),
    [rawNode, liveOverride],
  )
  const isSegmentBasedStair = node.stairType === 'straight'

  useRegistry(node.id, 'stair', ref)

  useLayoutEffect(() => {
    useScene.getState().markDirty(node.id)
  }, [node.id])

  const handlers = useNodeEvents(node, 'stair')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset = useViewer((s) => s.colorPreset)
  const sceneMaterials = useScene((s) => s.materials)

  const baseBodyMaterials = useMemo(
    () => getStairBodyMaterials(node, shading, textures, colorPreset),
    [node, shading, textures, colorPreset],
  )

  const bodyMaterials = useMemo<StairBodyMaterials>(
    () => resolveStairBodySlotMaterials(node, baseBodyMaterials, sceneMaterials, shading, textures),
    [baseBodyMaterials, node, sceneMaterials, shading, textures],
  )
  const renderData = useStairRenderData(node)
  const { segments, totalRise } = renderData
  useLayoutEffect(() => {
    for (const id of node.children) useScene.getState().markDirty(id)
  }, [node.children])
  const detail = useMemo(() => measureStairDetail(node, segments), [node, segments])
  const mergedMaterials = useMemo(
    () =>
      segments.length
        ? segments.flatMap((segment) =>
            resolveStairSegmentMaterials(
              segment,
              node,
              bodyMaterials,
              sceneMaterials,
              shading,
              textures,
              colorPreset,
            ),
          )
        : bodyMaterials,
    [segments, node, bodyMaterials, sceneMaterials, shading, textures, colorPreset],
  )
  const mergedSlotData = useMemo(
    () => ({
      surfaceNodeIds: segments.flatMap((segment) => [segment.id, segment.id]),
      segmentIds: segments.flatMap((segment) => [segment.id, segment.id]),
      slotIds: Array.from({ length: Math.max(1, segments.length) }, () => [
        'treads',
        'body',
      ]).flat(),
    }),
    [segments],
  )

  const baseRailingMaterial = useMemo(
    () => getStairRailingMaterial(node, shading, textures, colorPreset),
    [node, shading, textures, colorPreset],
  )

  const railingMaterial = useMemo(
    () =>
      resolveStairSlotMaterial(
        node,
        'railing',
        STAIR_RAILING_SLOT_DEFAULT,
        baseRailingMaterial,
        sceneMaterials,
        shading,
        textures,
      ),
    [baseRailingMaterial, node, sceneMaterials, shading, textures],
  )

  const onLevel = useScene((state) =>
    node.parentId ? state.nodes[node.parentId as AnyNodeId]?.type === 'level' : true,
  )

  // Each flight contributes tread and body material groups to the merged mesh.
  const straightPlaceholderGeometry = useMemo(() => createPlaceholderGeometry(2), [])

  useEffect(() => {
    return () => {
      straightPlaceholderGeometry.dispose()
    }
  }, [straightPlaceholderGeometry])

  return (
    <group
      position-x={node.position[0]}
      // On a level the stair system lifts the stair onto its slabs (#216); under any other
      // parent (a deck) its stored Y is its height, and binding it here keeps a remount right.
      {...(onLevel ? {} : { 'position-y': node.position[1] })}
      position-z={node.position[2]}
      ref={ref}
      rotation-y={node.rotation}
      visible={node.visible}
      userData={{ pascalExportRefusal: detail.error }}
      {...handlers}
    >
      {isSegmentBasedStair ? (
        <mesh
          castShadow
          geometry={straightPlaceholderGeometry}
          material={mergedMaterials}
          name="merged-stair"
          receiveShadow
          userData={mergedSlotData}
        />
      ) : null}
      {isSegmentBasedStair || detail.error ? null : (
        <CurvedStairBody bodyMaterials={bodyMaterials} stair={node} rise={totalRise} />
      )}
      {detail.error ? null : segments.some((segment) => segment.winder) ||
        node.railingPath === 'continuous' ||
        node.railingStyle === 'glass' ||
        node.railingStyle === 'metal' ? (
        <ContinuousStairRailings material={railingMaterial} stair={node} renderData={renderData} />
      ) : (
        <>
          <StairRailings material={railingMaterial} stair={node} renderData={renderData} />
          {node.handrail ? (
            <ContinuousStairRailings
              material={railingMaterial}
              stair={node}
              renderData={renderData}
              guard={false}
            />
          ) : null}
        </>
      )}
      {isSegmentBasedStair && node.destinationSurfaceId && !detail.error ? (
        <StairSurfaceTransition stair={node} materials={bodyMaterials} />
      ) : null}
      <StairWalkingLine stair={node} segments={segments} totalRise={totalRise} />
      {isSegmentBasedStair && !detail.error ? (
        <group name="segments-wrapper" visible={false}>
          {(node.children ?? []).map((childId) => (
            <NodeRenderer key={childId} nodeId={childId} />
          ))}
        </group>
      ) : null}
    </group>
  )
}

function StairSurfaceTransition({
  stair,
  materials,
}: {
  stair: StairNode
  materials: StairBodyMaterials
}) {
  const rawSurface = useScene((state) => state.nodes[stair.destinationSurfaceId as AnyNodeId])
  const surfaceOverride = useLiveNodeOverrides((state) =>
    state.overrides.get(stair.destinationSurfaceId as AnyNodeId),
  )
  const surface = useMemo(
    () => (rawSurface && surfaceOverride ? { ...rawSurface, ...surfaceOverride } : rawSurface),
    [rawSurface, surfaceOverride],
  )
  const flightId = stair.children[0]
  const flight = useScene((state) => (flightId ? state.nodes[flightId] : undefined))
  const flightOverride = useLiveNodeOverrides((state) =>
    flightId ? state.overrides.get(flightId) : undefined,
  )
  const length =
    (flightOverride?.length as number | undefined) ??
    (flight as StairSegmentNode | undefined)?.length ??
    0
  const segment = flight as StairSegmentNode | undefined
  const geometry = useMemo(
    () =>
      buildStairTransitionGeometry(
        stair,
        segment ? ({ ...segment, ...flightOverride } as StairSegmentNode) : undefined,
        surface as Parameters<typeof buildStairTransitionGeometry>[2],
      ),
    [stair, segment, flightOverride, surface],
  )
  useEffect(() => () => geometry?.dispose(), [geometry])
  return geometry ? (
    <mesh
      castShadow
      geometry={geometry}
      material={materials}
      name="stair-surface-transition"
      receiveShadow
      userData={STAIR_BODY_SLOT_USER_DATA}
    />
  ) : null
}

function StairWalkingLine({
  stair,
  segments,
  totalRise,
}: {
  stair: StairNode
  segments: StairSegmentNode[]
  totalRise: number
}) {
  const selected = useViewer((state) => state.selection.selectedIds.includes(stair.id))
  const lines = useMemo(() => {
    if (!selected) return []
    return resolveStairWalkingPaths(stair, segments, totalRise).map((points) => {
      const geometry = new THREE.BufferGeometry().setFromPoints(
        points.map(([x, y, z]) => new THREE.Vector3(x, y + 0.02, z)),
      )
      const line = new THREE.Line(
        geometry,
        new THREE.LineBasicMaterial({ color: '#2563eb', depthTest: false }),
      )
      line.name = 'stair-walking-line'
      line.layers.set(OVERLAY_LAYER)
      line.userData.pascalExport = 'strip'
      line.raycast = () => {}
      return line
    })
  }, [selected, stair, segments, totalRise])
  useEffect(
    () => () => {
      for (const line of lines) {
        line.geometry.dispose()
        line.material.dispose()
      }
    },
    [lines],
  )
  return (
    <group name="stair-walking-lines">
      {lines.map((line) => (
        <primitive key={line.uuid} object={line} dispose={null} />
      ))}
    </group>
  )
}

function StairRailings({
  stair,
  material,
  renderData,
}: {
  stair: StairNode
  material: THREE.Material
  renderData: StairRenderData
}) {
  const pieces = useMemo(
    () => buildLegacyStairRailings(stair, renderData.stair, renderData.segments, renderData.nodes),
    [stair, renderData],
  )
  useEffect(
    () => () => {
      for (const piece of pieces) piece.geometry.dispose()
    },
    [pieces],
  )
  return (
    <group name="stair-railing" userData={{ ifcRole: 'railing' }}>
      {pieces.map((piece, i) => (
        <mesh
          key={i}
          geometry={piece.geometry}
          material={material}
          matrix={piece.matrix}
          matrixAutoUpdate={false}
          name={piece.name}
          castShadow
          receiveShadow
          userData={{ slotId: 'railing', ifcRole: 'railing' }}
          dispose={null}
        />
      ))}
    </group>
  )
}
const STAIR_TREAD_MATERIAL_INDEX = 0
const STAIR_SIDE_MATERIAL_INDEX = 1
const STAIR_BODY_SLOT_USER_DATA = { slotIds: ['treads', 'body'] }
const STAIR_BODY_SINGLE_SLOT_USER_DATA = { slotId: 'body' }

function CurvedStairBody({
  stair,
  bodyMaterials,
  rise,
}: {
  stair: StairNode
  bodyMaterials: StairBodyMaterials
  rise: number
}) {
  const sideMaterial = bodyMaterials[1]
  const totalRise = Math.max(rise, 0.001)
  const isSpiral = stair.stairType === 'spiral'
  const layout = resolveStairArcLayout(stair, totalRise)
  const { innerRadius, outerRadius, thickness } = layout
  const spiralColumnRadius = Math.min(
    innerRadius * 0.72,
    Math.max(innerRadius - 0.03, innerRadius * 0.5),
  )
  const spiralColumnHeight = totalRise + thickness
  const explicitPieces = resolveArcStairConstruction(stair, totalRise)

  return (
    <group name={isSpiral ? 'spiral-stair' : 'curved-stair'}>
      {isSpiral && (stair.showCenterColumn ?? true) ? (
        <SpiralColumnMesh
          height={spiralColumnHeight}
          material={sideMaterial}
          radius={spiralColumnRadius}
        />
      ) : null}
      {explicitPieces ? (
        <>
          {explicitPieces.map((piece, index) => (
            <CurvedStepMesh
              key={`${stair.id}-construction-${index}`}
              innerRadius={piece.innerRadius}
              outerRadius={piece.outerRadius}
              startAngle={piece.startAngle}
              endAngle={piece.endAngle}
              positionY={piece.bottomStart}
              stepHeight={piece.top - piece.bottomStart}
              bottomDelta={piece.bottomEnd - piece.bottomStart}
              ifcRole={piece.index === layout.stepCount ? 'landing' : undefined}
              surfaceRole={piece.role}
              material={bodyMaterials}
            />
          ))}
          {isSpiral && (stair.showStepSupports ?? true)
            ? layout.steps.map((step, index) => (
                <group
                  key={`${stair.id}-support-${index}`}
                  position-y={
                    step.top -
                    (stair.construction!.finishThickness + stair.construction!.treadThickness)
                  }
                >
                  <SpiralStepSupportMesh
                    innerRadius={innerRadius}
                    spiralColumnRadius={spiralColumnRadius}
                    midAngle={(step.startAngle + step.endAngle) / 2}
                    thickness={stair.construction!.treadThickness}
                    material={sideMaterial}
                  />
                </group>
              ))
            : null}
        </>
      ) : (
        layout.steps.map((step, index) => {
          const { startAngle, endAngle } = step
          const midAngle = (startAngle + endAngle) / 2
          return (
            <group
              key={`${stair.id}-${isSpiral ? 'spiral' : 'curved'}-step-${index}`}
              position-y={step.bottom}
            >
              {isSpiral && (stair.showStepSupports ?? true) ? (
                <SpiralStepSupportMesh
                  innerRadius={innerRadius}
                  material={sideMaterial}
                  midAngle={midAngle}
                  spiralColumnRadius={spiralColumnRadius}
                  thickness={thickness}
                />
              ) : null}
              <CurvedStepMesh
                endAngle={endAngle}
                innerRadius={innerRadius}
                material={bodyMaterials}
                outerRadius={outerRadius}
                positionY={0}
                startAngle={startAngle}
                stepHeight={step.top - step.bottom}
              />
            </group>
          )
        })
      )}
      {layout.landing && !explicitPieces ? (
        <CurvedStepMesh
          ifcRole="landing"
          endAngle={layout.landing.endAngle}
          innerRadius={innerRadius}
          material={bodyMaterials}
          outerRadius={outerRadius}
          positionY={layout.landing.bottom}
          startAngle={layout.landing.startAngle}
          stepHeight={thickness}
        />
      ) : null}
    </group>
  )
}

function CurvedStepMesh({
  innerRadius,
  outerRadius,
  startAngle,
  endAngle,
  stepHeight,
  positionY,
  material,
  bottomDelta = 0,
  surfaceRole = 'mixed',
  ifcRole,
}: {
  innerRadius: number
  outerRadius: number
  startAngle: number
  endAngle: number
  stepHeight: number
  positionY: number
  material: THREE.Material | THREE.Material[]
  bottomDelta?: number
  surfaceRole?: 'body' | 'tread' | 'mixed'
  ifcRole?: 'landing'
}) {
  const geometry = useMemo(
    () =>
      buildCurvedStepGeometry(
        innerRadius,
        outerRadius,
        startAngle,
        endAngle,
        stepHeight,
        bottomDelta,
        surfaceRole,
      ),
    [endAngle, innerRadius, outerRadius, startAngle, stepHeight, bottomDelta, surfaceRole],
  )

  // Dispose the prior BufferGeometry as soon as a new one supersedes it.
  // Resize drags (in 2D or 3D) rebuild this geometry every pointer move;
  // without explicit disposal, WebGPU keeps a stale pipeline reference to
  // the old vertex buffer and flags "Vertex buffer slot 0 required by
  // [RenderPipeline ...MeshLambertNodeMaterial...] was not set" on the
  // submit after the swap. Same mitigation as guide/renderer.tsx.
  useEffect(
    () => () => {
      geometry.dispose()
    },
    [geometry],
  )

  return (
    <mesh
      castShadow
      geometry={geometry}
      material={material}
      position-y={positionY}
      receiveShadow
      userData={{ ...STAIR_BODY_SLOT_USER_DATA, ...(ifcRole ? { ifcRole } : {}) }}
    />
  )
}

/**
 * Spiral center column. The cylinder is rebuilt whenever
 * `spiralColumnRadius` changes — i.e. on every tick of an inner-radius
 * drag. We pass the geometry as a prop (avoiding R3F's empty-placeholder
 * frame from inline JSX) and dispose the prior one on swap, matching the
 * pattern in guide/renderer.tsx. Without this WebGPU flags
 * "Vertex buffer slot 0 ... was not set" on Lambert mid-resize.
 */
function SpiralColumnMesh({
  radius,
  height,
  material,
}: {
  radius: number
  height: number
  material: THREE.Material | THREE.Material[]
}) {
  const geometry = useMemo(
    () => stairBufferGeometry(new THREE.CylinderGeometry(radius, radius, height, 10)),
    [radius, height],
  )
  useEffect(
    () => () => {
      geometry.dispose()
    },
    [geometry],
  )
  return (
    <mesh
      castShadow
      geometry={geometry}
      material={material}
      name="stair-side"
      position={[0, height / 2, 0]}
      receiveShadow
      userData={STAIR_BODY_SINGLE_SLOT_USER_DATA}
    />
  )
}

/**
 * Spiral step support — the small box wedged between the column and the
 * inner rim of each step. Same prop-+-dispose pattern as
 * `SpiralColumnMesh`: the box dimensions change every inner-radius tick
 * (`innerRadius - spiralColumnRadius`), so inline-JSX geometry would
 * trigger the Lambert vertex-buffer error.
 */
function SpiralStepSupportMesh({
  innerRadius,
  spiralColumnRadius,
  midAngle,
  thickness,
  material,
}: {
  innerRadius: number
  spiralColumnRadius: number
  midAngle: number
  thickness: number
  material: THREE.Material | THREE.Material[]
}) {
  const sizeX = Math.max(0.04, innerRadius - spiralColumnRadius + 0.04)
  const sizeY = Math.max(thickness * 0.55, 0.025)
  const sizeZ = Math.max(0.04, Math.min(0.12, sizeY * 1.5))
  const geometry = useMemo(
    () => stairBufferGeometry(new THREE.BoxGeometry(sizeX, sizeY, sizeZ)),
    [sizeX, sizeY, sizeZ],
  )
  useEffect(
    () => () => {
      geometry.dispose()
    },
    [geometry],
  )
  const radial = spiralColumnRadius + sizeX / 2 - 0.02
  return (
    <mesh
      castShadow
      geometry={geometry}
      material={material}
      name="stair-side"
      position={[Math.cos(midAngle) * radial, sizeY / 2, Math.sin(midAngle) * radial]}
      receiveShadow
      rotation-y={-midAngle}
      userData={STAIR_BODY_SINGLE_SLOT_USER_DATA}
    />
  )
}

export default StairRenderer
