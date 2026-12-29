import { describe, expect, test } from 'bun:test'
import { BufferAttribute, BufferGeometry, Mesh, MeshStandardMaterial, Scene } from 'three'
import { getShadowSceneRevision, renderWithSceneMatrices } from '../../lib/scene-matrices'
import { bufferVersion, PrototypeWatch } from './linked-snapshot-watch'

const STAGED_BASE_VERSION = Symbol.for('pascal.stagedAttributeBaseVersion')
const STAGED_LAST_VERSION = Symbol.for('pascal.stagedAttributeLastVersion')

type StagedAttribute = BufferAttribute & Record<symbol, unknown>

function markStagedChunk(attr: BufferAttribute) {
  const rec = attr as StagedAttribute
  if (rec[STAGED_LAST_VERSION] !== rec.version) rec[STAGED_BASE_VERSION] = rec.version
  rec.needsUpdate = true
  rec[STAGED_LAST_VERSION] = rec.version
}

function publishStaged(attrs: BufferAttribute[]) {
  for (const attr of attrs) {
    const rec = attr as StagedAttribute
    delete rec[STAGED_BASE_VERSION]
    delete rec[STAGED_LAST_VERSION]
  }
}

describe('P1-1: staged paced in-place uploads stay invisible to shadow & linked watchers until publish', () => {
  test('multi-frame staged chunks trigger 0 shadow-revision bumps and 0 linked-snapshot invalidations before publish', () => {
    const scene = new Scene()
    const geometry = new BufferGeometry()
    const position = new BufferAttribute(new Float32Array(3000), 3)
    const index = new BufferAttribute(new Uint32Array(1000), 1)
    geometry.setAttribute('position', position)
    geometry.setIndex(index)

    const mesh = new Mesh(geometry, new MeshStandardMaterial())
    mesh.castShadow = true
    mesh.userData.nodeBatch = true
    mesh.userData.batchVersion = 1
    scene.add(mesh)

    // Initial baseline walk + PrototypeWatch snapshot
    renderWithSceneMatrices(scene, () => {})
    const initialShadowRev = getShadowSceneRevision(scene)
    const watch = new PrototypeWatch()
    watch.buffer(position)
    watch.buffer(index)
    watch.seal([scene])
    const initialPosVer = bufferVersion(position)
    const initialIdxVer = bufferVersion(index)

    // 4 multi-frame staged upload chunks before commit
    for (let chunk = 0; chunk < 4; chunk++) {
      markStagedChunk(position)
      markStagedChunk(index)
      renderWithSceneMatrices(scene, () => {})
      expect(getShadowSceneRevision(scene)).toBe(initialShadowRev)
      expect(watch.idle()).toBe(true)
      expect(bufferVersion(position)).toBe(initialPosVer)
      expect(bufferVersion(index)).toBe(initialIdxVer)
    }
    expect(position.version).toBe(initialPosVer + 4)

    // Commit publishes all staged ranges together with batchVersion bump
    publishStaged([position, index])
    mesh.userData.batchVersion++

    expect(watch.changed()).toBe(true)
    expect(bufferVersion(position)).toBe(position.version)
    renderWithSceneMatrices(scene, () => {})
    expect(getShadowSceneRevision(scene)).toBeGreaterThan(initialShadowRev!)
  })
})
