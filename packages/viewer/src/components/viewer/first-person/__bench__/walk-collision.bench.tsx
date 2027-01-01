// bun --preload ./editor/scripts/bun-preload-three.ts <this file> [--vertical-only]
// Disable the XZ filter to measure Y-bucketing independently.
import { KeyboardControls } from '@react-three/drei'
import { useFrame } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { BoxGeometry, Mesh, MeshBasicMaterial, PerspectiveCamera } from 'three'
import { acceleratedRaycast, computeBoundsTree } from 'three-mesh-bvh'
import BVHEcctrl, { type BVHEcctrlApi } from '../../bvh-ecctrl'
import { WalkCollisionIndex } from '../collision-index'

Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), { cancelAnimationFrame() {} }),
  cancelAnimationFrame() {},
  IS_REACT_ACT_ENVIRONMENT: true,
})
const verticalOnly = Bun.argv.includes('--vertical-only')
const material = new MeshBasicMaterial()
function box(w: number, h: number, d: number) {
  const shape = new BoxGeometry(w, h, d)
  shape.computeBoundsTree = computeBoundsTree
  shape.computeBoundsTree()
  return shape
}
const floor = box(32, 0.2, 32)
const wall = box(1, 3.5, 0.2)
const door = box(0.6, 2.2, 0.1)
const height = 14 * 3.5

function tower(streamed: boolean) {
  const meshes: Mesh[] = []
  function add(shape: BoxGeometry, x: number, y: number, z: number) {
    const mesh = new Mesh(shape, material)
    mesh.position.set(x, y, z)
    mesh.raycast = acceleratedRaycast
    mesh.updateMatrixWorld()
    meshes.push(mesh)
  }
  for (let i = 0; i < 29; i++) {
    const y = i * 3.5
    if (!streamed || Math.abs(i - 14) <= 1) {
      add(floor, 0, y - 0.1, 0)
      add(wall, 0, y + 1.75, -6)
      for (let j = 0; j < 20; j++) add(wall, j < 10 ? -4 : 4, y + 1.75, (j % 10) - 5)
    }
    for (const shaft of [-2, 2]) {
      for (const side of [-1, 1]) {
        add(wall, shaft + side, y + 1.75, -3)
        add(door, shaft + side * 0.3, y + 1.1, -3)
      }
      add(wall, shaft, y + 1.75, -5)
      add(door, shaft, y + 1.1, -3)
    }
  }
  return meshes
}

async function sample(meshes: Mesh[], indexed: boolean) {
  const start = performance.now()
  const index = indexed ? new WalkCollisionIndex(meshes) : null
  const setupMs = performance.now() - start
  let api!: BVHEcctrlApi
  function Probe() {
    useFrame(() => {
      if (index) index.select(api.group!.position, 0.45, verticalOnly ? Infinity : 2)
    }, -1)
    return (
      <KeyboardControls map={[]}>
        <BVHEcctrl
          ref={(value) => {
            if (value) api = value
          }}
          colliderCapsuleArgs={[0.25, 0.8, 4, 8]}
          colliderMeshes={index?.meshes ?? meshes}
          supportMeshes={() => meshes}
          delay={0}
          position={[0, height + 1.15, 0]}
          floatHeight={0.5}
          floatPullBackHeight={0.35}
          floatSensorRadius={0.15}
          floatSpringK={1200}
          floatDampingC={36}
          collisionPushBackThreshold={0.001}
        />
      </KeyboardControls>
    )
  }
  const renderer = await create(<Probe />, { camera: new PerspectiveCamera(47) })
  api.setMovement({ forward: true })
  const frames: number[] = []
  const trajectory: number[] = []
  for (let i = 0; i < 240; i++) {
    const t = performance.now()
    await renderer.advanceFrames(1, 1 / 60)
    const p = api.group!.position
    const ms = performance.now() - t
    if (i >= 60) frames.push(ms)
    trajectory.push(p.x, p.y, p.z)
    if (!(p.y > height && p.y < height + 1.3 && p.z >= -5.651))
      throw Error('Lost floor or crossed wall')
  }
  if (Math.abs(api.group!.position.z + 5.65) > 0.002) throw Error('Missed wall')
  await renderer.unmount()
  return { indexed, candidates: index?.meshes.length ?? meshes.length, setupMs, frames, trajectory }
}
for (const streamed of [true, false]) {
  const meshes = tower(streamed)
  for (let pair = 0; pair < 7; pair++) {
    let oracle: number[] | undefined
    for (const indexed of pair % 2 ? [true, false] : [false, true]) {
      const { trajectory, ...trial } = await sample(meshes, indexed)
      if (oracle && !trajectory.every((n, i) => n === oracle![i]))
        throw Error('Trajectory mismatch')
      oracle = trajectory
      console.log(
        JSON.stringify({ verticalOnly, streamed, pair, ...trial, end: trajectory.slice(-3) }),
      )
    }
  }
}
