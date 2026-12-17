import { expect, test } from 'bun:test'
import {
  Box3,
  type BufferAttribute,
  BufferGeometry,
  DataUtils,
  Float16BufferAttribute,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  Raycaster,
  Vector3,
} from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { runAutoLodPass } from './asset-compiler-pipeline'
import { compileGeometryScript } from './compile'
import { compactDrawRange, makeVisualCandidates } from './visual-lods'

const modules = {
  chair: [
    [0, 1, 0, 1, 0.1, 1],
    [0, 1.5, -0.45, 1, 1, 0.1],
    [-0.45, 0.5, -0.45, 0.1, 1, 0.1],
    [0.45, 0.5, -0.45, 0.1, 1, 0.1],
    [-0.45, 0.5, 0.45, 0.1, 1, 0.1],
    [0.45, 0.5, 0.45, 0.1, 1, 0.1],
  ],
  shelf: [
    [-0.5, 1, 0, 0.1, 2, 0.8],
    [0.5, 1, 0, 0.1, 2, 0.8],
    [0, 0.1, 0, 1, 0.1, 0.8],
    [0, 1, 0, 1, 0.1, 0.8],
    [0, 2, 0, 1, 0.1, 0.8],
  ],
  table: [
    [0, 1, 0, 2, 0.1, 1],
    [-0.8, 0.5, 0, 0.1, 1, 0.8],
    [0.8, 0.5, 0, 0.1, 1, 0.8],
  ],
  sofa: [
    [0, 0.5, 0, 2, 1, 1],
    [0, 1, -0.4, 2, 1, 0.4],
  ],
}
for (const [name, parts] of Object.entries(modules)) {
  test(name + ' retains installed frame and cost after sidecar round trip', async () => {
    const code = `export function build({THREE:T}){const g=new T.Group();g.position.set(13,2,-5);for(const [i,[x,y,z,w,h,d]] of ${JSON.stringify(parts)}.entries()){const m=new T.MeshStandardMaterial({color:i%2?0xff8800:0xaaaaaa});m.name=i%2?'slot_trim':'slot_main';const mesh=new T.Mesh(${name === 'sofa' ? 'new T.SphereGeometry(.5,48,32)' : 'new T.BoxGeometry(1,1,1,16,16,16)'},m);mesh.scale.set(w,h,d);mesh.position.set(x,y,z);g.add(mesh)}return g}`
    const result = await compileGeometryScript({ code })
    const lods = result.manifest.lods!
    expect(lods.lod1.kind).toBe('mesh')
    expect(lods.lod2.kind).toBe('mesh')
    for (const tier of [lods.lod1, lods.lod2]) {
      if (tier.kind !== 'mesh') throw new Error('Missing fixture tier')
      const glb = result.sidecars![tier.artifact]!
      const loaded = await new GLTFLoader().parseAsync(glb, '')
      const box = new Box3().setFromObject(loaded.scene)
      expect(box.min.distanceTo(new Vector3(...result.manifest.bounds.min))).toBeLessThan(0.001)
      expect(box.max.distanceTo(new Vector3(...result.manifest.bounds.max))).toBeLessThan(0.001)
      if (name !== 'sofa') {
        const open = new Raycaster(new Vector3(0, 0.5, 3), new Vector3(0, 0, -1))
        expect(open.intersectObject(loaded.scene, true)).toHaveLength(0)
      }
      if (tier === lods.lod1) {
        expect([...tier.slotIds].sort()).toEqual(['main', 'trim'])
        expect(tier.cost.drawnTriangles).toBeLessThanOrEqual(0.35 * lods.lod0.drawnTriangles)
        expect(glb.byteLength).toBeLessThanOrEqual(Math.min(524288, 0.5 * lods.lod0.storedBytes))
      } else {
        expect(tier.cost.drawGroups).toBe(1)
        expect(tier.cost.drawnTriangles).toBeLessThanOrEqual(48)
        expect(glb.byteLength).toBeLessThanOrEqual(16384)
      }
      expect(glb.byteLength).toBe(tier.cost.storedBytes)
    }
  })
}
test('simple and tiny assets reuse or cull', async () => {
  const small = await compileGeometryScript({
    code: 'export function build({THREE:T}){return new T.Mesh(new T.BoxGeometry(.1,.1,.1),new T.MeshStandardMaterial())}',
  })
  expect(small.manifest.lods?.lod1).toEqual({ kind: 'reuse', level: 0 })
  expect(small.manifest.lods?.lod2).toEqual({ kind: 'cull' })
})
test('hook uses original mount frame, invalid slot falls back', async () => {
  for (const slot of ['main', 'invalid']) {
    const result = await compileGeometryScript({
      code: `function part(T,g,name){const m=new T.MeshStandardMaterial();m.name='slot_'+name;const mesh=new T.Mesh(g,m);mesh.position.set(4,5,6);return mesh}
 export function build({THREE:T}){return part(T,new T.BoxGeometry(1,1,1,12,12,12),'main')}
 export async function buildLod({THREE:T}){const m=part(T,new T.BoxGeometry(),'${slot}');m.name='hook';return m}`,
    })
    const tier = result.manifest.lods!.lod1
    if (tier.kind !== 'mesh') throw new Error('Missing mid tier')
    const { scene } = await new GLTFLoader().parseAsync(result.sidecars![tier.artifact]!, '')
    expect(Boolean(scene.getObjectByName('hook'))).toBe(slot === 'main')
  }
})

test('storage compression can rename both sidecars, and reused bytes upload once', async () => {
  const { publishVisualLods, storedVisualCosts } = await import('@pascal-app/core/schema')
  const result = await compileGeometryScript({
    code: 'export function build({THREE:T}){return new T.Mesh(new T.SphereGeometry(1,64,32),new T.MeshStandardMaterial())}',
  })
  const mid = result.manifest.lods!.lod1
  if (mid.kind !== 'mesh') throw new Error('Missing fixture tier')
  const manifest = { ...result.manifest, lods: { ...result.manifest.lods!, lod2: mid } }
  let uploads = 0
  const stored = await publishVisualLods(manifest, result.sidecars, async () => {
    uploads++
    return 'f'.repeat(64)
  })
  expect(uploads).toBe(1)
  const revised = storedVisualCosts(stored, 'base', (hash) => (hash === 'base' ? 2000 : 1100))
  expect(revised.lods!.lod0.storedBytes).toBe(2000)
  expect(revised.lods!.lod1).toEqual({ kind: 'reuse', level: 0 })
  expect(revised.lods!.lod2).toMatchObject({ kind: 'mesh', cost: { storedBytes: 1100 } })
  for (const tier of [stored.lods!.lod1, stored.lods!.lod2])
    expect(tier).toMatchObject({ artifact: 'f'.repeat(64) })
  expect(publishVisualLods(manifest, {}, async () => '')).rejects.toThrow(
    'Missing visual tier payload',
  )
})

test('morph targets and skeletons retain canonical geometry', async () => {
  for (const setup of [
    'g.morphAttributes.position=[g.attributes.position.clone()]; return new T.Mesh(g,m)',
    "const n=g.attributes.position.count;g.setAttribute('skinIndex',new T.Uint16BufferAttribute(new Uint16Array(n*4),4));const weights=new Float32Array(n*4);for(let i=0;i<n;i++)weights[i*4]=1;g.setAttribute('skinWeight',new T.Float32BufferAttribute(weights,4));const mesh=new T.SkinnedMesh(g,m),bone=new T.Bone();mesh.add(bone);mesh.bind(new T.Skeleton([bone]));return mesh",
  ]) {
    const output = await compileGeometryScript({
      code:
        'export function build({THREE:T}){const g=new T.BoxGeometry(),m=new T.MeshStandardMaterial();' +
        setup +
        '}',
    })
    expect(output.manifest.lods).toBeUndefined()
    expect(output.sidecars).toBeUndefined()
  }
})

test('buildLod returning an offset canonical child leaves LOD0 bounds and hash unchanged', async () => {
  const buildCode = `export function build({THREE:T}){const g=new T.Group();const a=new T.Mesh(new T.BoxGeometry(1,1,1,8,8,8),new T.MeshStandardMaterial());a.name='a';const b=new T.Mesh(new T.BoxGeometry(1,1,1,8,8,8),new T.MeshStandardMaterial());b.name='b';b.position.x=16;g.add(a,b);return g}`
  const hookCode = `let offsetChild;export function build({THREE:T}){const g=new T.Group();const a=new T.Mesh(new T.BoxGeometry(1,1,1,8,8,8),new T.MeshStandardMaterial());a.name='a';const b=new T.Mesh(new T.BoxGeometry(1,1,1,8,8,8),new T.MeshStandardMaterial());b.name='b';b.position.x=16;offsetChild=b;g.add(a,b);return g}
export function buildLod(){return offsetChild}`
  const baseline = await compileGeometryScript({ code: buildCode })
  const withHook = await compileGeometryScript({ code: hookCode })
  expect(withHook.manifest.bounds).toEqual(baseline.manifest.bounds)
  expect(withHook.sha256).toBe(baseline.sha256)
})

test('buildLod returning non-finite UV attributes is rejected and falls back cleanly', async () => {
  const code = `export function build({THREE:T}){const m=new T.MeshStandardMaterial();m.name='slot_main';return new T.Mesh(new T.BoxGeometry(1,1,1,12,12,12),m)}
export function buildLod({THREE:T}){const g=new T.BoxGeometry();g.getAttribute('uv').setX(0,Number.NaN);const m=new T.MeshStandardMaterial();m.name='slot_main';const mesh=new T.Mesh(g,m);mesh.name='bad_hook';return mesh}`
  const result = await compileGeometryScript({ code })
  const lods = result.manifest.lods!
  for (const tier of [lods.lod1, lods.lod2]) {
    if (tier.kind !== 'mesh') continue
    const { scene } = await new GLTFLoader().parseAsync(result.sidecars![tier.artifact]!, '')
    expect(scene.getObjectByName('bad_hook')).toBeUndefined()
    scene.traverse((obj) => {
      const mesh = obj as {
        isMesh?: boolean
        geometry?: { attributes: Record<string, { array: ArrayLike<number> }> }
      }
      if (!mesh.isMesh || !mesh.geometry) return
      for (const attr of Object.values(mesh.geometry.attributes)) {
        for (let i = 0; i < attr.array.length; i++) {
          expect(Number.isFinite(attr.array[i])).toBe(true)
        }
      }
    })
  }
})

test('edited primitive index buffers preserve authored openings through LOD1', async () => {
  const perforatedCode = (segments: number, sideExpr: string) => `export function build({THREE:T}){
    const g=new T.BoxGeometry(1,1,1,${segments},${segments},1);
    const idx=Array.from(g.index.array);
    const pos=g.getAttribute('position');
    const kept=[];
    for(let i=0;i<idx.length;i+=3){
      const a=idx[i],b=idx[i+1],c=idx[i+2];
      const cx=(pos.getX(a)+pos.getX(b)+pos.getX(c))/3;
      const cy=(pos.getY(a)+pos.getY(b)+pos.getY(c))/3;
      const cz=(pos.getZ(a)+pos.getZ(b)+pos.getZ(c))/3;
      if(Math.abs(cz)>0.49 && Math.abs(cx)<0.2 && Math.abs(cy)<0.2) continue;
      kept.push(a,b,c);
    }
    g.setIndex(kept);
    const mat=new T.MeshStandardMaterial({side:${sideExpr}});
    mat.name='slot_main';
    return new T.Mesh(g,mat);
  }`

  const frontResult = await compileGeometryScript({ code: perforatedCode(12, 'T.FrontSide') })
  const frontLod0 = (await new GLTFLoader().parseAsync(frontResult.glb, '')).scene
  const ray = new Raycaster(new Vector3(0, 0.5, 3), new Vector3(0, 0, -1))
  expect(ray.intersectObject(frontLod0, true)).toHaveLength(0)
  const frontMid = frontResult.manifest.lods!.lod1
  expect(frontMid.kind).toBe('mesh')
  if (frontMid.kind === 'mesh') {
    const frontLod1 = (
      await new GLTFLoader().parseAsync(frontResult.sidecars![frontMid.artifact]!, '')
    ).scene
    expect(ray.intersectObject(frontLod1, true)).toHaveLength(0)
  }

  const doubleResult = await compileGeometryScript({ code: perforatedCode(3, 'T.DoubleSide') })
  const doubleLod0 = (await new GLTFLoader().parseAsync(doubleResult.glb, '')).scene
  expect(ray.intersectObject(doubleLod0, true)).toHaveLength(0)
  const doubleMid = doubleResult.manifest.lods!.lod1
  if (doubleMid.kind === 'mesh') {
    const doubleLod1 = (
      await new GLTFLoader().parseAsync(doubleResult.sidecars![doubleMid.artifact]!, '')
    ).scene
    expect(ray.intersectObject(doubleLod1, true)).toHaveLength(0)
  }
})

test('buildLod reparenting a grandchild preserves LOD0 bounds and sha256', async () => {
  const baselineCode = `export function build({THREE:T}){
    const root=new T.Group();
    const wing=new T.Group();
    const left=new T.Mesh(new T.BoxGeometry(1,1,1,8,8,8),new T.MeshStandardMaterial());
    left.position.x=-2.5;
    const right=new T.Mesh(new T.BoxGeometry(1,1,1,8,8,8),new T.MeshStandardMaterial());
    right.position.x=2.5;
    wing.add(left,right);
    root.add(wing);
    return root;
  }`
  const hookCode = `let grandchild;
  export function build({THREE:T}){
    const root=new T.Group();
    const wing=new T.Group();
    const left=new T.Mesh(new T.BoxGeometry(1,1,1,8,8,8),new T.MeshStandardMaterial());
    left.position.x=-2.5;
    const right=new T.Mesh(new T.BoxGeometry(1,1,1,8,8,8),new T.MeshStandardMaterial());
    right.position.x=2.5;
    grandchild=right;
    wing.add(left,right);
    root.add(wing);
    return root;
  }
  export function buildLod({THREE:T}){
    const proxy=new T.Group();
    proxy.add(grandchild);
    return proxy;
  }`
  const baseline = await compileGeometryScript({ code: baselineCode })
  const withHook = await compileGeometryScript({ code: hookCode })
  expect(withHook.manifest.bounds).toEqual(baseline.manifest.bounds)
  expect(withHook.sha256).toBe(baseline.sha256)
})

test('buildLod with non-finite morphAttributes is rejected in both lod1 and lod2', async () => {
  const code = `export function build({THREE:T}){
    const m=new T.MeshStandardMaterial();
    m.name='slot_main';
    return new T.Mesh(new T.BoxGeometry(1,1,1,12,12,12),m);
  }
  export function buildLod({THREE:T}){
    const g=new T.BoxGeometry();
    const morphNormal=g.getAttribute('normal').clone();
    morphNormal.setX(0,Number.NaN);
    g.morphAttributes.normal=[morphNormal];
    const m=new T.MeshStandardMaterial();
    m.name='slot_main';
    const mesh=new T.Mesh(g,m);
    mesh.name='bad_morph_hook';
    return mesh;
  }`
  const result = await compileGeometryScript({ code })
  const lods = result.manifest.lods!
  for (const tier of [lods.lod1, lods.lod2]) {
    if (tier.kind !== 'mesh') continue
    const { scene } = await new GLTFLoader().parseAsync(result.sidecars![tier.artifact]!, '')
    expect(scene.getObjectByName('bad_morph_hook')).toBeUndefined()
  }
})

test('DoubleSide off-center slit and restricted drawRange stay open through LOD1', async () => {
  const slitCode = `export function build({THREE:T}){
    const geom=new T.BoxGeometry(1,1,1,8,8,1).toNonIndexed();
    const pos=geom.getAttribute('position');
    const kept=[];
    for(let i=0;i<pos.count;i+=3){
      const cx=(pos.getX(i)+pos.getX(i+1)+pos.getX(i+2))/3;
      const cy=(pos.getY(i)+pos.getY(i+1)+pos.getY(i+2))/3;
      const cz=(pos.getZ(i)+pos.getZ(i+1)+pos.getZ(i+2))/3;
      if(Math.abs(cz)>0.49 && cx>0.12 && cx<0.38 && Math.abs(cy)<0.25) continue;
      kept.push(i,i+1,i+2);
    }
    geom.setIndex(kept);
    const mat=new T.MeshStandardMaterial({side:T.DoubleSide});
    mat.name='slot_main';
    return new T.Mesh(geom,mat);
  }`
  const slitRes = await compileGeometryScript({ code: slitCode })
  const slitRay = new Raycaster(new Vector3(0.25, 0.5, 3), new Vector3(0, 0, -1))
  const slitLod0 = (await new GLTFLoader().parseAsync(slitRes.glb, '')).scene
  expect(slitRay.intersectObject(slitLod0, true)).toHaveLength(0)
  const slitMid = slitRes.manifest.lods!.lod1
  if (slitMid.kind === 'mesh') {
    const slitLod1 = (await new GLTFLoader().parseAsync(slitRes.sidecars![slitMid.artifact]!, ''))
      .scene
    expect(slitRay.intersectObject(slitLod1, true)).toHaveLength(0)
  }

  const drawRangeCode = `export function build({THREE:T}){
    const g=new T.BoxGeometry(1,1,1,4,4,4);
    const keepCount=g.groups.slice(0,4).reduce((s,grp)=>s+grp.count,0);
    g.setDrawRange(0,keepCount);
    const mat=new T.MeshStandardMaterial();
    mat.name='slot_main';
    return new T.Mesh(g,mat);
  }`
  const rangeRes = await compileGeometryScript({ code: drawRangeCode })
  const rangeRay = new Raycaster(new Vector3(0, 0.5, 3), new Vector3(0, 0, -1))
  const rangeLod0 = (await new GLTFLoader().parseAsync(rangeRes.glb, '')).scene
  expect(rangeRay.intersectObject(rangeLod0, true)).toHaveLength(0)
  const rangeMid = rangeRes.manifest.lods!.lod1
  if (rangeMid.kind === 'mesh') {
    const rangeLod1 = (
      await new GLTFLoader().parseAsync(rangeRes.sidecars![rangeMid.artifact]!, '')
    ).scene
    expect(rangeRay.intersectObject(rangeLod1, true)).toHaveLength(0)
  }
})

function gltfTriangleCount(scene: import('three').Object3D): number {
  let tris = 0
  scene.traverse((obj) => {
    const m = obj as import('three').Mesh
    if (!m.isMesh) return
    tris += (m.geometry.index?.count ?? m.geometry.getAttribute('position').count) / 3
  })
  return tris
}

test('authored buildLod honors restricted drawRange on both lod1 and lod2 sidecars', async () => {
  const mkCode = (restrictProxy: boolean) => `
    export function build({THREE:T}){
      const g=new T.BoxGeometry(1,1,1,20,20,20);
      const mat=new T.MeshStandardMaterial();
      mat.name='slot_main';
      return new T.Mesh(g,mat);
    }
    export function buildLod({THREE:T}){
      const g=new T.BoxGeometry(1,1,1);
      ${restrictProxy ? 'g.setDrawRange(0,24);' : ''}
      const mat=new T.MeshStandardMaterial();
      mat.name='slot_main';
      return new T.Mesh(g,mat);
    }
  `
  const [res, control] = await Promise.all([
    compileGeometryScript({ code: mkCode(true) }),
    compileGeometryScript({ code: mkCode(false) }),
  ])
  const throughOpening = new Raycaster(new Vector3(0, 0.5, 3), new Vector3(0, 0, -1))
  const throughSide = new Raycaster(new Vector3(3, 0.5, 0), new Vector3(-1, 0, 0))
  for (const key of ['lod1', 'lod2'] as const) {
    const tier = res.manifest.lods![key]
    const ctrlTier = control.manifest.lods![key]
    expect(tier.kind).toBe('mesh')
    if (tier.kind !== 'mesh' || ctrlTier.kind !== 'mesh') continue
    expect(tier.cost.drawnTriangles).toBe(8)
    expect(tier.artifact).not.toBe(ctrlTier.artifact)
    const scene = (await new GLTFLoader().parseAsync(res.sidecars![tier.artifact]!, '')).scene
    expect(gltfTriangleCount(scene)).toBe(8)
    expect(throughOpening.intersectObject(scene, true)).toHaveLength(0)
    expect(throughSide.intersectObject(scene, true)).toHaveLength(2)
  }
})

test('compactDrawRange preserves Float16BufferAttribute, morph names, groups, morphTargetsRelative, and InstancedBufferAttribute', () => {
  const g = new BufferGeometry()
  const pos = new Float32BufferAttribute(new Float32Array(12 * 3), 3)
  for (let i = 0; i < 12; i++) {
    pos.setXYZ(i, i, i + 0.1, i + 0.2)
  }
  const half = new Float16BufferAttribute(
    new Uint16Array(Array.from({ length: 12 }, () => DataUtils.toHalfFloat(0.5))),
    1,
  )
  half.name = 'HalfWeight'
  const morphPos = new Float32BufferAttribute(new Float32Array(12 * 3).fill(1), 3)
  morphPos.name = 'Smile'
  const inst = new InstancedBufferAttribute(new Float32Array([1, 2]), 1)
  inst.name = 'InstAttr'

  g.setAttribute('position', pos)
  g.setAttribute('half', half)
  g.setAttribute('inst', inst)
  g.morphAttributes.position = [morphPos]
  g.morphTargetsRelative = true
  g.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  g.addGroup(0, 6, 0)
  g.addGroup(6, 6, 1)
  g.setDrawRange(3, 9)

  const compacted = compactDrawRange(g)!
  expect(compacted).not.toBeNull()
  expect(compacted.index?.count).toBe(9)
  const outHalf = compacted.getAttribute('half') as BufferAttribute
  expect(outHalf).toBeInstanceOf(Float16BufferAttribute)
  expect(outHalf.name).toBe('HalfWeight')
  expect(outHalf.getX(0)).toBe(0.5)
  expect(compacted.morphAttributes.position![0]!.name).toBe('Smile')
  expect(compacted.morphTargetsRelative).toBe(true)
  expect(compacted.groups).toEqual([
    { start: 0, count: 3, materialIndex: 0 },
    { start: 3, count: 6, materialIndex: 1 },
  ])
  expect(compacted.getAttribute('inst').count).toBe(2)
  expect(g.drawRange).toEqual({ start: 3, count: 9 })
  expect(g.getAttribute('position').count).toBe(12)
})

test('buildLod rejects non-finite Float16BufferAttribute and invalid drawRange count cleanly', async () => {
  const baseCode = `export function build({THREE:T}){
    const g=new T.BoxGeometry(1,1,1,20,20,20);
    const mat=new T.MeshStandardMaterial();
    mat.name='slot_main';
    return new T.Mesh(g,mat);
  }`
  const control = await compileGeometryScript({ code: baseCode })
  expect(control.manifest.lods?.lod1.kind).toBe('mesh')
  expect(control.manifest.lods?.lod2.kind).toBe('mesh')
  const validAlt = await compileGeometryScript({
    code: `${baseCode}
    export function buildLod({THREE:T}){
      const g=new T.BoxGeometry(1,1,1,2,2,2);
      const mat=new T.MeshStandardMaterial();
      mat.name='slot_main';
      return new T.Mesh(g,mat);
    }`,
  })
  expect(validAlt.manifest.lods?.lod1).not.toEqual(control.manifest.lods?.lod1)
  expect(validAlt.manifest.lods?.lod2).not.toEqual(control.manifest.lods?.lod2)
  const infHalfCode = `${baseCode}
  export function buildLod({THREE:T}){
    const g=new T.BoxGeometry(1,1,1,2,2,2);
    const arr=new Uint16Array(g.getAttribute('position').count).fill(T.DataUtils.toHalfFloat(0.5));
    arr[0]=0x7c00;
    g.setAttribute('half',new T.Float16BufferAttribute(arr,1));
    const mat=new T.MeshStandardMaterial();
    mat.name='slot_main';
    return new T.Mesh(g,mat);
  }`
  const nanHalfCode = `${baseCode}
  export function buildLod({THREE:T}){
    const g=new T.BoxGeometry(1,1,1,2,2,2);
    const arr=new Uint16Array(g.getAttribute('position').count).fill(T.DataUtils.toHalfFloat(0.5));
    arr[0]=0x7e00;
    g.setAttribute('half',new T.Float16BufferAttribute(arr,1));
    const mat=new T.MeshStandardMaterial();
    mat.name='slot_main';
    return new T.Mesh(g,mat);
  }`
  const negCountCode = `${baseCode}
  export function buildLod({THREE:T}){
    const g=new T.BoxGeometry(1,1,1,2,2,2);
    g.setDrawRange(0,-6);
    const mat=new T.MeshStandardMaterial();
    mat.name='slot_main';
    return new T.Mesh(g,mat);
  }`
  const nanCountCode = `${baseCode}
  export function buildLod({THREE:T}){
    const g=new T.BoxGeometry(1,1,1,2,2,2);
    g.setDrawRange(0,Number.NaN);
    const mat=new T.MeshStandardMaterial();
    mat.name='slot_main';
    return new T.Mesh(g,mat);
  }`
  for (const code of [infHalfCode, nanHalfCode, negCountCode, nanCountCode]) {
    const res = await compileGeometryScript({ code })
    expect(res.manifest.lods?.lod1).toEqual(control.manifest.lods?.lod1)
    expect(res.manifest.lods?.lod2).toEqual(control.manifest.lods?.lod2)
  }
})

test('a large sparse lattice truss reuses LOD1 for its far tier instead of a solid box proxy', async () => {
  const code = `export function build({THREE:T}){
    const g=new T.Group();const m=new T.MeshStandardMaterial({color:0xdddddd});m.name='slot_main';
    const up=new T.Vector3(0,1,0);
    const bar=(a,b)=>{const d=new T.Vector3().subVectors(b,a);const mesh=new T.Mesh(new T.CylinderGeometry(.06,.06,d.length(),12),m);
      mesh.position.copy(a).add(b).multiplyScalar(.5);mesh.quaternion.setFromUnitVectors(up,d.normalize());g.add(mesh)};
    const c=[[0,0],[6,0],[6,6],[0,6]];
    for(const [x,z] of c) bar(new T.Vector3(x,0,z),new T.Vector3(x,40,z));
    for(let y=0;y<40;y+=5) for(let i=0;i<4;i++){const [x0,z0]=c[i],[x1,z1]=c[(i+1)%4];
      bar(new T.Vector3(x0,y,z0),new T.Vector3(x1,y+5,z1))}
    return g}`
  const result = await compileGeometryScript({ code })
  const lods = result.manifest.lods!
  expect(lods.lod0.drawnTriangles).toBeGreaterThan(600)
  expect(lods.lod2).toEqual({ kind: 'reuse', level: 1 })
  // No far sidecar carries a 12-triangle opaque AABB of the truss envelope.
  for (const tier of [lods.lod1, lods.lod2]) {
    if (tier.kind !== 'mesh') continue
    const { scene } = await new GLTFLoader().parseAsync(result.sidecars![tier.artifact]!, '')
    // The mount frame centres the 6 m square footprint on x/z; x = 0 threads between braces.
    const through = new Raycaster(new Vector3(0, 20, 30), new Vector3(0, 0, -1))
    expect(through.intersectObject(scene, true)).toHaveLength(0)
  }
})

test('a large dense block still gets a solid far proxy mesh', async () => {
  const result = await compileGeometryScript({
    code: "export function build({THREE:T}){const m=new T.MeshStandardMaterial();m.name='slot_main';return new T.Mesh(new T.BoxGeometry(6,5,6,16,16,16),m)}",
  })
  expect(result.manifest.lods?.lod2.kind).toBe('mesh')
})

const balustrade = `export function build({ THREE: T }) {
  const group = new T.Group()
  const material = new T.MeshStandardMaterial()
  function bar(x, y, w, h, d) {
    const mesh = new T.Mesh(new T.BoxGeometry(w, h, d), material)
    mesh.position.set(x, y, 0)
    group.add(mesh)
  }
  for (const y of [.05, .95]) bar(0, y, 2.4, .1, .06)
  for (let i = 0; i < 16; i++) bar((i - 7.5) * .15, .5, .036, .8, .045)
  return group
}`

for (const lodPolicy of ['auto', 'preserve_thin'] as const) {
  test(`a 2.4 m balustrade stays open at LOD2 under ${lodPolicy}`, async () => {
    const result = await compileGeometryScript({ code: balustrade, lodPolicy })
    const { lod0, lod1, lod2 } = result.manifest.lods!
    expect(lod0.drawnTriangles).toBe(216)
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
    if (lodPolicy === 'preserve_thin') {
      expect(lod1).toEqual({ kind: 'reuse', level: 0 })
      expect(result.sidecars).toEqual({})
    }
    const bytes = lod1.kind === 'mesh' ? result.sidecars![lod1.artifact]! : result.glb
    const { scene } = await new GLTFLoader().parseAsync(bytes, '')
    const hits = (x: number) =>
      new Raycaster(new Vector3(x, 0.5, 1), new Vector3(0, 0, -1)).intersectObject(scene, true)
    expect(hits(0)).toHaveLength(0)
    expect(hits(0.075)).not.toBeEmpty()
    if (lodPolicy === 'auto') {
      // Replaying the merged pickets must also reject the proxy on geometric grounds.
      const meshes = scene.getObjectsByProperty('isMesh', true) as import('three').Mesh[]
      const [, far] = await makeVisualCandidates(meshes, new Box3().setFromObject(scene))
      expect(far).toMatchObject({ reuse: true, reason: 'sparse' })
    }
  })
}

test('a 2.4 m widened 60 mm picket balustrade (raw and subdivided) stays open at LOD2 under auto', async () => {
  for (const subdiv of [1, 4]) {
    const code = `export function build({ THREE: T }) {
      const group = new T.Group()
      const material = new T.MeshStandardMaterial()
      function bar(x, y, w, h, d) {
        const mesh = new T.Mesh(new T.BoxGeometry(w, h, d, ${subdiv}, ${subdiv}, ${subdiv}), material)
        mesh.position.set(x, y, 0)
        group.add(mesh)
      }
      for (const y of [.05, .95]) bar(0, y, 2.4, .1, .06)
      for (let i = 0; i < 16; i++) bar((i - 7.5) * .15, .5, .06, .8, .045)
      return group
    }`
    const result = await compileGeometryScript({ code, lodPolicy: 'auto' })
    const { lod1, lod2 } = result.manifest.lods!
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
    const bytes = lod1.kind === 'mesh' ? result.sidecars![lod1.artifact]! : result.glb
    const { scene } = await new GLTFLoader().parseAsync(bytes, '')
    for (let i = 0; i < 15; i++) {
      const gapX = (i - 7) * 0.15
      const hits = new Raycaster(new Vector3(gapX, 0.5, 1), new Vector3(0, 0, -1)).intersectObject(
        scene,
        true,
      )
      expect(hits).toHaveLength(0)
    }
  }
})

test('rotated 60 mm picket balustrades and periodic horizontal louvers stay open at LOD2 under auto', async () => {
  const yAxis = new Vector3(0, 1, 0)
  for (const deg of [5, 6]) {
    for (const subdiv of [1, 4]) {
      const rad = (deg * Math.PI) / 180
      const code = `export function build({ THREE: T }) {
        const group = new T.Group()
        group.rotation.y = ${rad}
        const material = new T.MeshStandardMaterial()
        function bar(x, y, w, h, d) {
          const mesh = new T.Mesh(new T.BoxGeometry(w, h, d, ${subdiv}, ${subdiv}, ${subdiv}), material)
          mesh.position.set(x, y, 0)
          group.add(mesh)
        }
        for (const y of [.05, .95]) bar(0, y, 2.4, .1, .06)
        for (let i = 0; i < 16; i++) bar((i - 7.5) * .15, .5, .06, .8, .045)
        return group
      }`
      const result = await compileGeometryScript({ code, lodPolicy: 'auto' })
      const { lod1, lod2 } = result.manifest.lods!
      expect(lod2).toEqual({ kind: 'reuse', level: 1 })
      const bytes = lod1.kind === 'mesh' ? result.sidecars![lod1.artifact]! : result.glb
      const { scene } = await new GLTFLoader().parseAsync(bytes, '')
      const dir = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
      for (let i = 0; i < 15; i++) {
        const origin = new Vector3((i - 7) * 0.15, 0.5, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(origin, dir).intersectObject(scene, true)).toHaveLength(0)
      }
    }
  }

  for (const subdiv of [1, 4]) {
    const code = `export function build({ THREE: T }) {
      const group = new T.Group()
      const material = new T.MeshStandardMaterial()
      function bar(x, y, w, h, d) {
        const mesh = new T.Mesh(new T.BoxGeometry(w, h, d, ${subdiv}, ${subdiv}, ${subdiv}), material)
        mesh.position.set(x, y, 0)
        group.add(mesh)
      }
      for (const x of [-1.17, 1.17]) bar(x, .5, .06, 1, .06)
      for (let i = 0; i < 10; i++) bar(0, .05 + i * .1, 2.4, .06, .045)
      return group
    }`
    const result = await compileGeometryScript({ code, lodPolicy: 'auto' })
    const { lod1, lod2 } = result.manifest.lods!
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
    const bytes = lod1.kind === 'mesh' ? result.sidecars![lod1.artifact]! : result.glb
    const { scene } = await new GLTFLoader().parseAsync(bytes, '')
    for (let i = 0; i < 9; i++) {
      const hits = new Raycaster(
        new Vector3(0, 0.1 + i * 0.1, 1),
        new Vector3(0, 0, -1),
      ).intersectObject(scene, true)
      expect(hits).toHaveLength(0)
    }
  }
})

test('postless louvers, 15-deg tilted louvers, 260 mm-foot pickets, and L-corner balustrades stay open at LOD2', async () => {
  const yAxis = new Vector3(0, 1, 0)
  for (const deg of [0, 5]) {
    for (const subdiv of [1, 4]) {
      const rad = (deg * Math.PI) / 180
      const rotLine = deg ? `group.rotation.y = ${rad}` : ''

      // 1. 60/100 mm horizontal louvers WITHOUT side posts (mounted at y=0..0.96 -> y+0.02 shift)
      const postlessCode = `export function build({ THREE: T }) {
        const group = new T.Group(); ${rotLine}
        const m = new T.MeshStandardMaterial()
        for (let i = 0; i < 10; i++) {
          const b = new T.Mesh(new T.BoxGeometry(2.4, .06, .045, ${subdiv}, ${subdiv}, ${subdiv}), m)
          b.position.y = .05 + .1 * i
          group.add(b)
        }
        return group
      }`
      const postlessRes = await compileGeometryScript({ code: postlessCode, lodPolicy: 'auto' })
      expect(postlessRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
      const pBytes =
        postlessRes.manifest.lods?.lod1.kind === 'mesh'
          ? postlessRes.sidecars![postlessRes.manifest.lods.lod1.artifact]!
          : postlessRes.glb
      const { scene: pScene } = await new GLTFLoader().parseAsync(pBytes, '')
      const dir = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
      for (let i = 0; i < 9; i++) {
        const origin = new Vector3(0, 0.08 + i * 0.1, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(origin, dir).intersectObject(pScene, true)).toHaveLength(0)
      }
      for (let i = 0; i < 10; i++) {
        const hitOrigin = new Vector3(0, 0.03 + i * 0.1, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(hitOrigin, dir).intersectObject(pScene, true)).not.toBeEmpty()
      }

      // 2. 60/100 mm louvers WITH posts, blades tilted 15 deg around X
      const tiltRad = (15 * Math.PI) / 180
      const tiltCode = `export function build({ THREE: T }) {
        const group = new T.Group(); ${rotLine}
        const m = new T.MeshStandardMaterial()
        for (const x of [-1.17, 1.17]) {
          const p = new T.Mesh(new T.BoxGeometry(.06, 1, .06, ${subdiv}, ${subdiv}, ${subdiv}), m)
          p.position.set(x, .5, 0)
          group.add(p)
        }
        for (let i = 0; i < 10; i++) {
          const b = new T.Mesh(new T.BoxGeometry(2.4, .06, .045, ${subdiv}, ${subdiv}, ${subdiv}), m)
          b.position.y = .05 + .1 * i
          b.rotation.x = ${tiltRad}
          group.add(b)
        }
        return group
      }`
      const tiltRes = await compileGeometryScript({ code: tiltCode, lodPolicy: 'auto' })
      expect(tiltRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
      const tBytes =
        tiltRes.manifest.lods?.lod1.kind === 'mesh'
          ? tiltRes.sidecars![tiltRes.manifest.lods.lod1.artifact]!
          : tiltRes.glb
      const { scene: tScene } = await new GLTFLoader().parseAsync(tBytes, '')
      for (let i = 0; i < 9; i++) {
        const origin = new Vector3(0, 0.1 + i * 0.1, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(origin, dir).intersectObject(tScene, true)).toHaveLength(0)
      }
      for (let i = 0; i < 10; i++) {
        const hitOrigin = new Vector3(0, 0.05 + i * 0.1, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(hitOrigin, dir).intersectObject(tScene, true)).not.toBeEmpty()
      }

      // 3. 60 mm pickets WITH two 260 mm-deep feet
      const feetCode = `export function build({ THREE: T }) {
        const group = new T.Group(); ${rotLine}
        const m = new T.MeshStandardMaterial()
        function bar(x, y, z, w, h, d) {
          const mesh = new T.Mesh(new T.BoxGeometry(w, h, d, ${subdiv}, ${subdiv}, ${subdiv}), m)
          mesh.position.set(x, y, z)
          group.add(mesh)
        }
        for (const y of [.05, .95]) bar(0, y, 0, 2.4, .1, .06)
        for (let i = 0; i < 16; i++) bar((i - 7.5) * .15, .5, 0, .06, .8, .045)
        for (const x of [-1.1, 1.1]) bar(x, .015, 0, .12, .03, .26)
        return group
      }`
      const feetRes = await compileGeometryScript({ code: feetCode, lodPolicy: 'auto' })
      expect(feetRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
      const fBytes =
        feetRes.manifest.lods?.lod1.kind === 'mesh'
          ? feetRes.sidecars![feetRes.manifest.lods.lod1.artifact]!
          : feetRes.glb
      const { scene: fScene } = await new GLTFLoader().parseAsync(fBytes, '')
      for (let i = 0; i < 15; i++) {
        const origin = new Vector3((i - 7) * 0.15, 0.5, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(origin, dir).intersectObject(fScene, true)).toHaveLength(0)
      }
      for (let i = 0; i < 16; i++) {
        const hitOrigin = new Vector3((i - 7.5) * 0.15, 0.5, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(hitOrigin, dir).intersectObject(fScene, true)).not.toBeEmpty()
      }
    }
  }

  // 4. L-shaped corner balustrade (60 mm pickets along both wings)
  const cornerCode = `export function build({ THREE: T }) {
    const group = new T.Group()
    const m = new T.MeshStandardMaterial()
    function bar(x, y, z, w, h, d) {
      const mesh = new T.Mesh(new T.BoxGeometry(w, h, d), m)
      mesh.position.set(x, y, z)
      group.add(mesh)
    }
    for (const y of [.05, .95]) {
      bar(0, y, -.72, 1.5, .1, .06)
      bar(-.72, y, 0, .06, .1, 1.5)
    }
    bar(-.72, .5, -.72, .06, 1, .06)
    bar(.72, .5, -.72, .06, 1, .06)
    bar(-.72, .5, .72, .06, 1, .06)
    for (let i = 0; i < 9; i++) {
      bar(-.525 + i * .15, .5, -.72, .06, .8, .045)
      bar(-.72, .5, -.525 + i * .15, .045, .8, .06)
    }
    return group
  }`
  const cornerRes = await compileGeometryScript({ code: cornerCode, lodPolicy: 'auto' })
  expect(cornerRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  const cBytes =
    cornerRes.manifest.lods?.lod1.kind === 'mesh'
      ? cornerRes.sidecars![cornerRes.manifest.lods.lod1.artifact]!
      : cornerRes.glb
  const { scene: cScene } = await new GLTFLoader().parseAsync(cBytes, '')
  for (let i = 0; i < 9; i++) {
    expect(
      new Raycaster(new Vector3(-0.6 + i * 0.15, 0.5, 0), new Vector3(0, 0, -1)).intersectObject(
        cScene,
        true,
      ),
    ).toHaveLength(0)
    expect(
      new Raycaster(new Vector3(0, 0.5, -0.6 + i * 0.15), new Vector3(-1, 0, 0)).intersectObject(
        cScene,
        true,
      ),
    ).toHaveLength(0)
  }

  // 5. Solid panel with 260 mm-deep feet retains solid far mesh proxy
  const solidFeetRes = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), m = new T.MeshStandardMaterial()
      const panel = new T.Mesh(new T.BoxGeometry(2.4, 1, .06, 3, 3, 3), m)
      panel.position.set(0, .5, 0); g.add(panel)
      for (const x of [-1.1, 1.1]) {
        const foot = new T.Mesh(new T.BoxGeometry(.12, .03, .26), m)
        foot.position.set(x, .015, 0); g.add(foot)
      }
      return g
    }`,
    lodPolicy: 'auto',
  })
  expect(solidFeetRes.manifest.lods?.lod2.kind).toBe('mesh')
})

test('a solid furniture panel below 4 m and 600 triangles still gets a box proxy', async () => {
  const result = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      return new T.Mesh(new T.BoxGeometry(2.4, 1, .06, 3, 3, 3), new T.MeshStandardMaterial())
    }`,
    lodPolicy: 'auto',
  })
  expect(result.manifest.lods?.lod0.drawnTriangles).toBe(108)
  expect(result.manifest.lods?.lod2).toMatchObject({ kind: 'mesh', cost: { drawnTriangles: 12 } })
})

test('flat 2.4 x 1 m planes keep solid far proxies across arbitrary subdivisions', async () => {
  for (const segs of [8, 9, 10, 12, 16, 40]) {
    const result = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        return new T.Mesh(new T.PlaneGeometry(2.4, 1, ${segs}, ${segs}), new T.MeshStandardMaterial())
      }`,
      lodPolicy: 'auto',
    })
    expect(result.manifest.lods?.lod2).toMatchObject({ kind: 'mesh' })
  }
})

test('a large transparent glazed shell reuses LOD1 instead of creating an opaque solid box at lod2', async () => {
  const result = await compileGeometryScript({
    code: "export function build({THREE:T}){const m=new T.MeshStandardMaterial({color:0x88ccee,transparent:true,opacity:0.28});m.name='slot_glass';return new T.Mesh(new T.CylinderGeometry(18,18,40,32,12,true,0,Math.PI),m)}",
  })
  expect(result.manifest.lods?.lod0.drawnTriangles).toBeGreaterThan(600)
  expect(result.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
})

test('rotated L-corner, asymmetric 3-picket bays, and circular perforated panels stay open at LOD2', async () => {
  const { BoxGeometry, Group, Mesh, MeshStandardMaterial } = await import('three')
  const yAxis = new Vector3(0, 1, 0)

  // 1. Rotated L-shaped corner balustrade (8, 10, 15 deg, raw & x4 subdivisions)
  for (const deg of [8, 10, 15]) {
    for (const subdiv of [1, 4]) {
      const rad = (deg * Math.PI) / 180
      const buildScene = () => {
        const group = new Group()
        group.rotation.y = rad
        const m = new MeshStandardMaterial()
        const bar = (x: number, y: number, z: number, w: number, h: number, d: number) => {
          const mesh = new Mesh(new BoxGeometry(w, h, d, subdiv, subdiv, subdiv), m)
          mesh.position.set(x, y, z)
          group.add(mesh)
        }
        for (const y of [0.05, 0.95]) {
          bar(0, y, -0.72, 1.5, 0.1, 0.06)
          bar(-0.72, y, 0, 0.06, 0.1, 1.5)
        }
        bar(-0.72, 0.5, -0.72, 0.06, 1, 0.06)
        bar(0.72, 0.5, -0.72, 0.06, 1, 0.06)
        bar(-0.72, 0.5, 0.72, 0.06, 1, 0.06)
        for (let i = 0; i < 9; i++) {
          bar(-0.525 + i * 0.15, 0.5, -0.72, 0.06, 0.8, 0.045)
          bar(-0.72, 0.5, -0.525 + i * 0.15, 0.045, 0.8, 0.06)
        }
        group.updateMatrixWorld(true)
        return group
      }
      const preBox = new Box3().setFromObject(buildScene())
      const preCenter = preBox.getCenter(new Vector3())
      const shift = new Vector3(-preCenter.x, -preBox.min.y, -preCenter.z)
      const cornerCode = `export function build({ THREE: T }) {
        const group = new T.Group()
        group.rotation.y = ${rad}
        const m = new T.MeshStandardMaterial()
        function bar(x, y, z, w, h, d) {
          const mesh = new T.Mesh(new T.BoxGeometry(w, h, d, ${subdiv}, ${subdiv}, ${subdiv}), m)
          mesh.position.set(x, y, z)
          group.add(mesh)
        }
        for (const y of [.05, .95]) {
          bar(0, y, -.72, 1.5, .1, .06)
          bar(-.72, y, 0, .06, .1, 1.5)
        }
        bar(-.72, .5, -.72, .06, 1, .06)
        bar(.72, .5, -.72, .06, 1, .06)
        bar(-.72, .5, .72, .06, 1, .06)
        for (let i = 0; i < 9; i++) {
          bar(-.525 + i * .15, .5, -.72, .06, .8, .045)
          bar(-.72, .5, -.525 + i * .15, .045, .8, .06)
        }
        return group
      }`
      const res = await compileGeometryScript({ code: cornerCode, lodPolicy: 'auto' })
      expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
      const bytes =
        res.manifest.lods?.lod1.kind === 'mesh'
          ? res.sidecars![res.manifest.lods.lod1.artifact]!
          : res.glb
      const { scene } = await new GLTFLoader().parseAsync(bytes, '')
      const dirZ = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
      const dirX = new Vector3(-1, 0, 0).applyAxisAngle(yAxis, rad)
      for (let i = 0; i < 9; i++) {
        const gapZ = new Vector3(-0.6 + i * 0.15, 0.5, 0).applyAxisAngle(yAxis, rad).add(shift)
        const gapX = new Vector3(0, 0.5, -0.6 + i * 0.15).applyAxisAngle(yAxis, rad).add(shift)
        expect(new Raycaster(gapZ, dirZ).intersectObject(scene, true)).toHaveLength(0)
        expect(new Raycaster(gapX, dirX).intersectObject(scene, true)).toHaveLength(0)
        const hitZ = new Vector3(-0.525 + i * 0.15, 0.5, 0).applyAxisAngle(yAxis, rad).add(shift)
        const hitX = new Vector3(0, 0.5, -0.525 + i * 0.15).applyAxisAngle(yAxis, rad).add(shift)
        expect(new Raycaster(hitZ, dirZ).intersectObject(scene, true)).not.toBeEmpty()
        expect(new Raycaster(hitX, dirX).intersectObject(scene, true)).not.toBeEmpty()
      }
    }
  }

  // 2. Asymmetric 2 m solid + three 60 mm pickets bay (0 & 5 deg, raw & x4)
  for (const deg of [0, 5]) {
    for (const subdiv of [1, 4]) {
      const rad = (deg * Math.PI) / 180
      const asymCode = `export function build({ THREE: T }) {
        const g = new T.Group()
        ${deg ? `g.rotation.y = ${rad}` : ''}
        const m = new T.MeshStandardMaterial()
        const bar = (x, y, w, h, d) => {
          const mesh = new T.Mesh(new T.BoxGeometry(w, h, d, ${subdiv}, ${subdiv}, ${subdiv}), m)
          mesh.position.set(x, y, 0)
          g.add(mesh)
        }
        for (const y of [.05, .95]) bar(0, y, 2.4, .1, .06)
        bar(-0.2, 0.5, 2.0, 0.8, 0.06)
        for (const x of [0.95, 1.06, 1.17]) bar(x, 0.5, 0.06, 0.8, 0.045)
        return g
      }`
      const res = await compileGeometryScript({ code: asymCode, lodPolicy: 'auto' })
      expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
      const bytes =
        res.manifest.lods?.lod1.kind === 'mesh'
          ? res.sidecars![res.manifest.lods.lod1.artifact]!
          : res.glb
      const { scene } = await new GLTFLoader().parseAsync(bytes, '')
      const dir = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
      for (const gapX of [0.86, 1.005, 1.115]) {
        const origin = new Vector3(gapX, 0.5, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(origin, dir).intersectObject(scene, true)).toHaveLength(0)
      }
      for (const hitX of [0, 0.95, 1.06, 1.17]) {
        const origin = new Vector3(hitX, 0.5, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(origin, dir).intersectObject(scene, true)).not.toBeEmpty()
      }
    }
  }

  // 3. Circular perforated screens (1x330 mm & 3x180 mm) and solid controls
  for (const [holes, gapXs] of [
    [[[0, 0.5, 0.33]], [-0.2, -0.1, 0, 0.1, 0.2]],
    [
      [
        [-0.6, 0.5, 0.18],
        [0, 0.5, 0.18],
        [0.6, 0.5, 0.18],
      ],
      [-0.6, 0, 0.6],
    ],
  ] as const) {
    const perfCode = `export function build({ THREE: T }) {
      const s = new T.Shape()
      s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
      for (const [hx, hy, hr] of ${JSON.stringify(holes)}) {
        const h = new T.Path(); h.absarc(hx, hy, hr, 0, Math.PI * 2, true); s.holes.push(h)
      }
      return new T.Mesh(new T.ExtrudeGeometry(s, { depth: .06, bevelEnabled: false, curveSegments: 24 }), new T.MeshStandardMaterial())
    }`
    const res = await compileGeometryScript({ code: perfCode, lodPolicy: 'auto' })
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    const bytes =
      res.manifest.lods?.lod1.kind === 'mesh'
        ? res.sidecars![res.manifest.lods.lod1.artifact]!
        : res.glb
    const { scene } = await new GLTFLoader().parseAsync(bytes, '')
    for (const gx of gapXs) {
      expect(
        new Raycaster(new Vector3(gx, 0.5, 1), new Vector3(0, 0, -1)).intersectObject(scene, true),
      ).toHaveLength(0)
    }
    expect(
      new Raycaster(new Vector3(-1.1, 0.5, 1), new Vector3(0, 0, -1)).intersectObject(scene, true),
    ).not.toBeEmpty()
  }

  // Archway (0.45 x 0.70 m) stays open at LOD2
  const archRes = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const s = new T.Shape()
      s.moveTo(-1.2, 0); s.lineTo(-.225, 0); s.lineTo(-.225, .7); s.lineTo(.225, .7); s.lineTo(.225, 0)
      s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
      return new T.Mesh(new T.ExtrudeGeometry(s, { depth: .06, bevelEnabled: false }), new T.MeshStandardMaterial())
    }`,
    lodPolicy: 'auto',
  })
  expect(archRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })

  // Solid rotated panel, solid footed panel (5 deg), pedestal table & fluted column retain mesh proxies at LOD2
  const solidRot = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const m = new T.Mesh(new T.BoxGeometry(2.4, 1, .06, 3, 3, 3), new T.MeshStandardMaterial())
      m.rotation.y = ${(10 * Math.PI) / 180}
      return m
    }`,
    lodPolicy: 'auto',
  })
  expect(solidRot.manifest.lods?.lod2.kind).toBe('mesh')

  const solidFeet5 = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), m = new T.MeshStandardMaterial()
      g.rotation.y = ${(5 * Math.PI) / 180}
      const p = new T.Mesh(new T.BoxGeometry(2.4, 1, .06, 3, 3, 3), m); p.position.set(0, .5, 0); g.add(p)
      for (const x of [-1.1, 1.1]) {
        const f = new T.Mesh(new T.BoxGeometry(.12, .03, .26), m); f.position.set(x, .015, 0); g.add(f)
      }
      return g
    }`,
    lodPolicy: 'auto',
  })
  expect(solidFeet5.manifest.lods?.lod2.kind).toBe('mesh')

  const pedestal = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), m = new T.MeshStandardMaterial()
      const top = new T.Mesh(new T.CylinderGeometry(.6, .6, .05, 24), m); top.position.y = .75; g.add(top)
      const stem = new T.Mesh(new T.CylinderGeometry(.08, .08, .7, 16), m); stem.position.y = .375; g.add(stem)
      const base = new T.Mesh(new T.CylinderGeometry(.3, .3, .05, 24), m); base.position.y = .025; g.add(base)
      return g
    }`,
    lodPolicy: 'auto',
  })
  expect(pedestal.manifest.lods?.lod2.kind).toBe('mesh')

  const flutedCol = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      return new T.Mesh(new T.CylinderGeometry(.25, .25, 3, 32), new T.MeshStandardMaterial())
    }`,
    lodPolicy: 'auto',
  })
  expect(flutedCol.manifest.lods?.lod2.kind).toBe('mesh')
})

test('merged/instanced L-corners, static GLB replays, slotted panels, and solid panel-on-feet behave correctly', async () => {
  const { BoxGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial } = await import(
    'three'
  )
  const { mergeGeometries } = await import('three/addons/utils/BufferGeometryUtils.js')
  const yAxis = new Vector3(0, 1, 0)

  const cornerGeoms = (deg: number, subdiv: number) => {
    const rad = (deg * Math.PI) / 180
    const g = new Group()
    g.rotation.y = rad
    const bar = (x: number, y: number, z: number, w: number, h: number, d: number) => {
      const m = new Mesh(new BoxGeometry(w, h, d, subdiv, subdiv, subdiv))
      m.position.set(x, y, z)
      g.add(m)
    }
    for (const y of [0.05, 0.95]) {
      bar(0, y, -0.72, 1.5, 0.1, 0.06)
      bar(-0.72, y, 0, 0.06, 0.1, 1.5)
    }
    bar(-0.72, 0.5, -0.72, 0.06, 1, 0.06)
    bar(0.72, 0.5, -0.72, 0.06, 1, 0.06)
    bar(-0.72, 0.5, 0.72, 0.06, 1, 0.06)
    for (let i = 0; i < 9; i++) {
      bar(-0.525 + i * 0.15, 0.5, -0.72, 0.06, 0.8, 0.045)
      bar(-0.72, 0.5, -0.525 + i * 0.15, 0.045, 0.8, 0.06)
    }
    g.updateMatrixWorld(true)
    const preBox = new Box3().setFromObject(g)
    const preCenter = preBox.getCenter(new Vector3())
    const shift = new Vector3(-preCenter.x, -preBox.min.y, -preCenter.z)
    return { g, rad, shift }
  }

  // 1a. Merged single-mesh L-corner across angles and subdivisions
  for (const deg of [0, 10, 15, 45]) {
    for (const subdiv of [1, 4]) {
      const { rad, shift } = cornerGeoms(deg, subdiv)
      const mergedCode = `export function build({ THREE: T, lib }) {
        const g = new T.Group(); g.rotation.y = ${rad}
        const bar = (x, y, z, w, h, d) => {
          const m = new T.Mesh(new T.BoxGeometry(w, h, d, ${subdiv}, ${subdiv}, ${subdiv}))
          m.position.set(x, y, z); g.add(m)
        }
        for (const y of [.05, .95]) { bar(0, y, -.72, 1.5, .1, .06); bar(-.72, y, 0, .06, .1, 1.5) }
        bar(-.72, .5, -.72, .06, 1, .06); bar(.72, .5, -.72, .06, 1, .06); bar(-.72, .5, .72, .06, 1, .06)
        for (let i = 0; i < 9; i++) {
          bar(-.525 + i * .15, .5, -.72, .06, .8, .045)
          bar(-.72, .5, -.525 + i * .15, .045, .8, .06)
        }
        g.updateMatrixWorld(true)
        const geos = g.getObjectsByProperty('isMesh', true).map(m => m.geometry.clone().applyMatrix4(m.matrixWorld))
        return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(geos), new T.MeshStandardMaterial())
      }`
      const res = await compileGeometryScript({ code: mergedCode, lodPolicy: 'auto' })
      expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
      const bytes =
        res.manifest.lods?.lod1.kind === 'mesh'
          ? res.sidecars![res.manifest.lods.lod1.artifact]!
          : res.glb
      const { scene } = await new GLTFLoader().parseAsync(bytes, '')
      const dirZ = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
      const dirX = new Vector3(-1, 0, 0).applyAxisAngle(yAxis, rad)
      for (let i = 0; i < 9; i++) {
        const gz = new Vector3(-0.6 + i * 0.15, 0.5, 0).applyAxisAngle(yAxis, rad).add(shift)
        const gx = new Vector3(0, 0.5, -0.6 + i * 0.15).applyAxisAngle(yAxis, rad).add(shift)
        expect(new Raycaster(gz, dirZ).intersectObject(scene, true)).toHaveLength(0)
        expect(new Raycaster(gx, dirX).intersectObject(scene, true)).toHaveLength(0)
      }
      if (deg === 10 && subdiv === 1) {
        // Static GLB reload + runAutoLodPass replay must also keep L-corner open
        const reloaded = (await new GLTFLoader().parseAsync(res.glb, '')).scene
        reloaded.updateMatrixWorld(true)
        const replay = await runAutoLodPass(reloaded, res.glb, { lodPolicy: 'auto' })
        expect(replay?.lods.lod2).toEqual({ kind: 'reuse', level: 1 })
      }
    }
  }

  // 1b. InstancedMesh L-corner across angles
  for (const deg of [0, 10, 15]) {
    const { g, rad, shift } = cornerGeoms(deg, 1)
    const parts = g.getObjectsByProperty('isMesh', true) as InstanceType<typeof Mesh>[]
    const im = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial(), parts.length)
    const mat = new Matrix4()
    const scaleMat = new Matrix4()
    parts.forEach((p, idx) => {
      if (!p.geometry.boundingBox) p.geometry.computeBoundingBox()
      const box = p.geometry.boundingBox!
      const sz = box.getSize(new Vector3())
      scaleMat.makeScale(sz.x, sz.y, sz.z)
      mat.multiplyMatrices(p.matrixWorld, scaleMat)
      im.setMatrixAt(idx, mat)
    })
    im.instanceMatrix.needsUpdate = true
    const instGroup = new Group()
    instGroup.add(im)
    const [, far] = await makeVisualCandidates([im], new Box3().setFromObject(g))
    expect(far).toMatchObject({ reuse: true, reason: 'sparse' })
    const instCode = `export function build({ THREE: T }) {
      const g = new T.Group(); g.rotation.y = ${rad}
      const dims = []
      for (const y of [.05, .95]) { dims.push([0, y, -.72, 1.5, .1, .06], [-.72, y, 0, .06, .1, 1.5]) }
      dims.push([-.72, .5, -.72, .06, 1, .06], [.72, .5, -.72, .06, 1, .06], [-.72, .5, .72, .06, 1, .06])
      for (let i = 0; i < 9; i++) {
        dims.push([-.525 + i * .15, .5, -.72, .06, .8, .045], [-.72, .5, -.525 + i * .15, .045, .8, .06])
      }
      const im = new T.InstancedMesh(new T.BoxGeometry(1, 1, 1), new T.MeshStandardMaterial(), dims.length)
      const m = new T.Matrix4()
      dims.forEach(([x, y, z, w, h, d], idx) => {
        m.makeScale(w, h, d); m.setPosition(x, y, z); im.setMatrixAt(idx, m)
      })
      im.instanceMatrix.needsUpdate = true
      g.add(im); return g
    }`
    const instRes = await compileGeometryScript({ code: instCode, lodPolicy: 'auto' })
    expect(instRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    const { scene: iScene } = await new GLTFLoader().parseAsync(instRes.glb, '')
    iScene.updateMatrixWorld(true)
    const dirZ = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
    for (let i = 0; i < 9; i++) {
      const gz = new Vector3(-0.6 + i * 0.15, 0.5, 0).applyAxisAngle(yAxis, rad)
      expect(new Raycaster(gz, dirZ).intersectObject(iScene, true)).toHaveLength(0)
      const hz = new Vector3(-0.525 + i * 0.15, 0.5, 0).applyAxisAngle(yAxis, rad)
      expect(new Raycaster(hz, dirZ).intersectObject(iScene, true)).not.toBeEmpty()
    }
  }

  // 1c. Static GLB replay of louvre bench keeps gaps open
  const benchRes = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), m = new T.MeshStandardMaterial()
      for (const x of [-.75, 0, .75]) {
        for (const z of [-.2, .2]) {
          const leg = new T.Mesh(new T.CylinderGeometry(.025, .02, .44, 16, 4), m)
          leg.position.set(x, .22, z); g.add(leg)
        }
      }
      for (let i = 0; i < 18; i++) {
        const slat = new T.Mesh(new T.CylinderGeometry(.011, .011, 1.8, 12, 2), m)
        slat.rotation.z = Math.PI / 2; slat.position.set(0, .45, -.24 + (i / 17) * .48); g.add(slat)
      }
      return g
    }`,
    lodPolicy: 'auto',
  })
  const benchLoaded = (await new GLTFLoader().parseAsync(benchRes.glb, '')).scene
  benchLoaded.updateMatrixWorld(true)
  const benchReplay = await runAutoLodPass(benchLoaded, benchRes.glb, { lodPolicy: 'auto' })
  expect(benchReplay?.lods.lod2).toEqual({ kind: 'reuse', level: 1 })
  expect(mergeGeometries).toBeDefined()

  // 2. Repeated 25 mm vertical slots (0 & 10 deg), single 30 mm slot, and 40 mm circular hole
  for (const deg of [0, 10]) {
    const rad = (deg * Math.PI) / 180
    const slots = Array.from({ length: 11 }, (_, i) => [(i - 5) * 0.15, 0.025, 0.1, 0.9] as const)
    const slottedCode = `export function build({ THREE: T }) {
      const s = new T.Shape()
      s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
      for (const [cx, w, y0, y1] of ${JSON.stringify(slots)}) {
        const h = new T.Path(); h.moveTo(cx - w / 2, y0); h.lineTo(cx + w / 2, y0)
        h.lineTo(cx + w / 2, y1); h.lineTo(cx - w / 2, y1); h.closePath(); s.holes.push(h)
      }
      const m = new T.Mesh(new T.ExtrudeGeometry(s, { depth: .06, bevelEnabled: false }), new T.MeshStandardMaterial())
      m.rotation.y = ${rad}; return m
    }`
    const res = await compileGeometryScript({ code: slottedCode, lodPolicy: 'auto' })
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    const bytes =
      res.manifest.lods?.lod1.kind === 'mesh'
        ? res.sidecars![res.manifest.lods.lod1.artifact]!
        : res.glb
    const { scene } = await new GLTFLoader().parseAsync(bytes, '')
    const dir = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
    for (const [cx] of slots) {
      for (const y of [0.2, 0.35, 0.5, 0.65, 0.8]) {
        const o = new Vector3(cx, y, 1).applyAxisAngle(yAxis, rad)
        expect(new Raycaster(o, dir).intersectObject(scene, true)).toHaveLength(0)
      }
      const hit = new Vector3(cx + 0.075, 0.5, 1).applyAxisAngle(yAxis, rad)
      expect(new Raycaster(hit, dir).intersectObject(scene, true)).not.toBeEmpty()
    }
  }

  for (const [kind, extra] of [
    [
      'slot30',
      'const h = new T.Path(); h.moveTo(-.015, .1); h.lineTo(.015, .1); h.lineTo(.015, .9); h.lineTo(-.015, .9); h.closePath(); s.holes.push(h)',
    ],
    [
      'hole40',
      'const h = new T.Path(); h.absarc(0, .5, .04, 0, Math.PI * 2, true); s.holes.push(h)',
    ],
  ] as const) {
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        const s = new T.Shape(); s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
        ${extra}
        return new T.Mesh(new T.ExtrudeGeometry(s, { depth: .06, bevelEnabled: false, curveSegments: 24 }), new T.MeshStandardMaterial())
      }`,
      lodPolicy: 'auto',
    })
    expect(res.manifest.lods?.lod2, kind).toEqual({ kind: 'reuse', level: 1 })
  }

  // 3. Solid panel standing ON TOP of 260 mm feet at Y = 5 deg retains 36t solid mesh proxy
  const panelOnFeet = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), m = new T.MeshStandardMaterial()
      g.rotation.y = ${(5 * Math.PI) / 180}
      const p = new T.Mesh(new T.BoxGeometry(2.4, 1, .06, 3, 3, 3), m); p.position.set(0, .53, 0); g.add(p)
      for (const x of [-1.1, 1.1]) {
        const f = new T.Mesh(new T.BoxGeometry(.12, .03, .26), m); f.position.set(x, .015, 0); g.add(f)
      }
      return g
    }`,
    lodPolicy: 'auto',
  })
  expect(panelOnFeet.manifest.lods?.lod2).toMatchObject({ kind: 'mesh' })
})
