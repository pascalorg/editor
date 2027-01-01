import { expect, test } from 'bun:test'
import { ManifestLodsV1 } from '@pascal-app/core'
import { acquireLod0Lock, type VisualLevel } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { useMemo, useRef } from 'react'
import { Box3, type Group, OrthographicCamera, PerspectiveCamera, Vector3 } from 'three'
import { useScheduledTierModel } from './tier-model-scheduler'

const makeCost = (drawnTriangles: number) => ({
  variant: 'canonical' as const,
  storedTriangles: drawnTriangles,
  drawnTriangles,
  drawGroups: 1,
  meshes: 1,
  hasMaterial: true,
  hasTextures: false,
  storedBytes: 1024,
  geometryBytes: 512,
})

const TEST_LODS = ManifestLodsV1.parse({
  version: 1,
  generatorVersion: 1,
  lod0: makeCost(1000),
  lod1: { kind: 'mesh', artifact: '1'.repeat(64), slotIds: [], ratio: 0.4, cost: makeCost(400) },
  lod2: { kind: 'mesh', artifact: '2'.repeat(64), slotIds: [], ratio: 0.1, cost: makeCost(100) },
})

function ScheduledProbe({
  id,
  position,
  stateRef,
}: {
  id: string
  position: [number, number, number]
  stateRef: { tiers: Map<string, VisualLevel>; srcs: Map<string, string | null> }
}) {
  const group = useRef<Group>(null!)
  const bounds = useMemo(() => new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1)), [])
  const urls = useMemo(() => ['lod0.glb', 'lod1.glb', 'lod2.glb'] as const, [])
  const failed = useMemo(() => new Set<string>(), [])
  const projection = useMemo(() => ({ foreground: false, distanceSq: 0, pixels: 0 }), [])

  const registration = useMemo(
    () => ({
      group,
      bounds,
      urls,
      lods: TEST_LODS,
      failedSidecars: failed,
      base: 'lod0.glb',
      projection,
      isActive: () => true,
      getDisplayed: () => stateRef.srcs.get(id) ?? null,
      getRequestedSrc: () => stateRef.srcs.get(id) ?? null,
      getTier: () => stateRef.tiers.get(id) ?? 2,
      setTier: (level: VisualLevel) => {
        stateRef.tiers.set(id, level)
      },
      getEngine: () => null,
      triggerChange: (src: string | null) => {
        stateRef.srcs.set(id, src)
        return Promise.resolve()
      },
    }),
    [bounds, failed, id, projection, stateRef, urls],
  )

  useScheduledTierModel(registration, id, bounds, urls, false, stateRef.srcs.get(id) ?? null)
  return <group position={position} ref={group} />
}

test('tier-model-scheduler updates on ortho projection zoom and capture-view hold without camera pose move', async () => {
  const stateRef = {
    tiers: new Map<string, VisualLevel>([['a', 2]]),
    srcs: new Map<string, string | null>([['a', 'lod2.glb']]),
  }

  const ortho = new OrthographicCamera(-500, 500, 500, -500, 0.1, 2000)
  ortho.position.set(0, 0, 500)
  ortho.lookAt(0, 0, 0)
  ortho.updateMatrixWorld(true)

  const renderer = await create(
    <ScheduledProbe id="a" position={[0, 0, 0]} stateRef={stateRef} />,
    { camera: ortho, width: 1000, height: 1000 },
  )

  try {
    // Frame 1 at zoom=1 -> 2m tall box covers 2px out of 1000px -> stays LOD2
    await act(async () => {
      await renderer.advanceFrames(2, 1 / 60)
    })
    expect(stateRef.tiers.get('a')).toBe(2)
    expect(stateRef.srcs.get('a')).toBe('lod2.glb')

    // Astra #1A: ortho zoom 1 -> 200 without moving camera matrixWorld -> immediately upgrades to LOD0
    ortho.zoom = 200
    ortho.updateProjectionMatrix()
    await act(async () => {
      await renderer.advanceFrames(1, 1 / 60)
    })
    expect(stateRef.tiers.get('a')).toBe(0)
    expect(stateRef.srcs.get('a')).toBe('lod0.glb')

    // Restore zoom=1 -> settles back to LOD2
    ortho.zoom = 1
    ortho.updateProjectionMatrix()
    await act(async () => {
      await renderer.advanceFrames(2, 1 / 60)
    })
    expect(stateRef.tiers.get('a')).toBe(2)
    expect(stateRef.srcs.get('a')).toBe('lod2.glb')

    // Astra #1B: hold captureView close to item without changing ortho viewport camera
    const captureCam = new PerspectiveCamera(60, 1, 0.1, 500)
    captureCam.position.set(0, 0, 4)
    captureCam.lookAt(0, 0, 0)
    captureCam.updateMatrixWorld(true)
    const release = await acquireLod0Lock(undefined, { camera: captureCam, height: 900 })
    expect(stateRef.tiers.get('a')).toBe(0)
    expect(stateRef.srcs.get('a')).toBe('lod0.glb')

    release()
    await act(async () => {
      await renderer.advanceFrames(2, 1 / 60)
    })
    expect(stateRef.tiers.get('a')).toBe(2)
    expect(stateRef.srcs.get('a')).toBe('lod2.glb')
  } finally {
    await renderer.unmount()
  }
})

test('tier-model-scheduler drains beyond index 64 under continuous 6 cm/frame camera motion', async () => {
  const count = 65
  const stateRef = {
    tiers: new Map<string, VisualLevel>(),
    srcs: new Map<string, string | null>(),
  }
  const positions: [string, [number, number, number]][] = []
  for (let i = 0; i < count; i++) {
    const id = `item-${i}`
    stateRef.tiers.set(id, 2)
    stateRef.srcs.set(id, 'lod2.glb')
    // Item 64 starts at z = -14.8m -> within 17m hold/foreground radius once camera approaches,
    // initially far from camera at z = 60m.
    positions.push([id, [0, 0, i === count - 1 ? 0 : -400]])
  }

  const persp = new PerspectiveCamera(60, 1, 0.1, 1000)
  persp.position.set(0, 0, 500)
  persp.lookAt(0, 0, 0)
  persp.updateMatrixWorld(true)

  const renderer = await create(
    <>
      {positions.map(([id, pos]) => (
        <ScheduledProbe id={id} key={id} position={pos} stateRef={stateRef} />
      ))}
    </>,
    { camera: persp, width: 1000, height: 1000 },
  )

  try {
    // Settle all 65 items at LOD2 while camera is far (z=500m)
    await act(async () => {
      await renderer.advanceFrames(3, 1 / 60)
    })
    expect(stateRef.tiers.get('item-64')).toBe(2)

    // Jump camera close to item-64 (z=6m), then move 6cm/frame continuously for 40 frames:
    // without cursor preservation, each 6cm move restarts the iterator before reaching index 64!
    persp.position.set(0, 0, 6)
    persp.updateMatrixWorld(true)
    await act(async () => {
      for (let f = 0; f < 40; f++) {
        persp.position.z += 0.06
        persp.updateMatrixWorld(true)
        await renderer.advanceFrames(1, 1 / 60)
      }
    })

    expect(stateRef.tiers.get('item-64')).toBe(0)
    expect(stateRef.srcs.get('item-64')).toBe('lod0.glb')
  } finally {
    await renderer.unmount()
  }
})
