import { expect, test } from 'bun:test'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { compileGeometryScript } from './index'

test('named details share one draw per moving panel and retain their measured bounds', async () => {
  const { glb, manifest } = await compileGeometryScript({
    code: `
      export default function build({ THREE }) {
        const root = new THREE.Group()
        const paint = new THREE.MeshStandardMaterial({name:'slot_paint'})
        for (let i=0; i<2; ++i) {
          const panel = new THREE.Group()
          panel.name = 'part:panel-' + i
          panel.position.y = i
          root.add(panel)
          for (let j=0; j<3; ++j) {
            const detail = new THREE.Mesh(new THREE.BoxGeometry(1,1,1), paint)
            if (j === 0) detail.name = 'part:detail-' + i
            detail.position.x = j
            panel.add(detail)
          }
        }
        root.animations = [new THREE.AnimationClip('open', 1, [
          new THREE.VectorKeyframeTrack('part:panel-1.position',[0,1],[0,1,0,0,2,0])
        ])]
        return root
      }`,
  })
  expect(manifest.parts.find((p) => p.id === 'detail-0')?.bounds?.max[0]).toBeCloseTo(-0.5)
  const { scene, animations } = await new GLTFLoader().parseAsync(glb, '')
  expect(animations).toHaveLength(1)
  expect(scene.getObjectsByProperty('isMesh', true)).toHaveLength(2)
  expect(manifest.stats?.animatedMeshes).toBe(1)
})
