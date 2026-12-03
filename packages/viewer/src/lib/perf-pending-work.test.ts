import { expect, test } from 'bun:test'
import path from 'node:path'
import { PendingWorkRegistry } from './perf-pending-work'

test('named work stays pending until every owner completes; completion is idempotent', () => {
  let now = 10
  const registry = new PendingWorkRegistry(() => now)
  const events: unknown[] = []
  const stop = registry.subscribe((event) => events.push(event))
  const a = registry.begin('daylight-rooms')
  const b = registry.begin('daylight-rooms')
  const c = registry.begin('shadow-refit')
  a()
  a()
  expect(registry.sources()).toEqual(['daylight-rooms', 'shadow-refit'])
  now = 400
  b()
  expect(events.at(-1)).toEqual({ source: 'daylight-rooms', pending: false, at: 400 })
  c()
  expect(registry.sources()).toEqual([])
  expect(registry.revision).toBe(6)
  stop()
})

test('a delayed daylight rebuild extends the real receipt beyond geometry and rejects stale presentation', () => {
  const modulePath = (name: string) => JSON.stringify(path.resolve(import.meta.dir, name))
  const script = `
    globalThis.window = { location: { search: '?perf' } };
    let now = 0;
    performance.now = () => now;
    let raf = [];
    globalThis.requestAnimationFrame = (fn) => { raf.push(fn); return raf.length; };
    console.log = () => {};
    const actions = await import(${modulePath('perf-actions.ts')});
    const { pendingPerfWork, observePerfFrameSubmission } = await import(${modulePath('perf-pending-work.ts')});
    const { recordPerfSample } = await import(${modulePath('perf-tracks.ts')});
    const tasks = await import(${modulePath('perf-long-tasks.ts')});
    tasks.setPerfLongTaskObserver({ takeRecords: () => [] });
    actions.beginPerfAction('wall-move');
    const daylight = pendingPerfWork('daylight-rooms');
    daylight.set(true);
    actions.commitPerfAction();
    now = 10;
    actions.notifyPerfActionFrame(1, 0);
    now = 20;
    actions.notifyPerfActionFrame(0, 0);
    recordPerfSample('gpu-render', 3);
    observePerfFrameSubmission(20, Promise.resolve());
    await Promise.resolve();
    now = 30;
    raf.splice(0).forEach((fn) => fn());
    if (actions.readPerfActionReceipts().length) throw Error('settled before daylight rebuild');
    now = 400;
    daylight.set(false);
    tasks.recordPerfLongTask({ startTime: 350, duration: 70 });
    now = 420;
    actions.notifyPerfActionFrame(0, 0);
    observePerfFrameSubmission(15, Promise.resolve());
    await Promise.resolve();
    raf.splice(0).forEach((fn) => fn());
    if (actions.readPerfActionReceipts().length) throw Error('old frame settled new picture');
    observePerfFrameSubmission(420, Promise.resolve());
    await Promise.resolve();
    now = 425;
    daylight.set(true);
    now = 430;
    daylight.set(false);
    raf.splice(0).forEach((fn) => fn());
    if (actions.readPerfActionReceipts().length) throw Error('invalidated frame settled');
    observePerfFrameSubmission(430, Promise.resolve());
    await Promise.resolve();
    now = 440;
    raf.splice(0).forEach((fn) => fn());
    const [receipt] = actions.readPerfActionReceipts();
    process.stdout.write(JSON.stringify(receipt));
  `
  const run = (source: string) =>
    Bun.spawnSync([process.execPath, '-e', source], { stdout: 'pipe', stderr: 'pipe' })
  const result = run(script)
  expect(result.exitCode).toBe(0)
  const receipt = JSON.parse(result.stdout.toString())
  expect(receipt.settleMs).toBe(20)
  expect(receipt.geometryReadyMs).toBe(20)
  expect(receipt.visualSettleMs).toBe(440)
  expect(receipt.visualSettleMs).toBeGreaterThan(receipt.geometryReadyMs)
  expect(receipt.lastPendingSource).toBe('daylight-rooms')
  expect(receipt.pendingSources).toContainEqual({ source: 'daylight-rooms', endMs: 430 })
  expect(receipt.longestPostGeometryTaskMs).toBe(70)
  // Mutation check: without registering the delayed job, the receipt incorrectly ends at 30.
  const mutation = run(script.replace('daylight.set(true);', ''))
  expect(mutation.exitCode).not.toBe(0)
  expect(mutation.stderr.toString()).toContain('settled before daylight rebuild')
})

const daylightTasks = `
  const tasks = [];
  globalThis.scheduler = { postTask: (callback, { signal, delay }) => {
    tasks.push({ callback, signal, due: performance.now() + delay });
    return Promise.resolve();
  } };
  function runDaylightTasks() {
    for (let count = 0; count < 1000; count++) {
      const index = tasks.findIndex(task => task.due <= performance.now() + 1);
      if (index < 0) return;
      const task = tasks.splice(index, 1)[0];
      if (!task.signal.aborted) task.callback();
    }
    throw Error('daylight tasks never became idle');
  }
`

test('the daylight hook registers an edit immediately and clears after task completion and a frame', () => {
  const here = (file: string) => JSON.stringify(path.resolve(import.meta.dir, file))
  const script = `
    ${daylightTasks}
    globalThis.window = globalThis;
    globalThis.location = { search: '?perf' };
    globalThis.requestAnimationFrame = () => 0;
    globalThis.cancelAnimationFrame = () => {};
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const { create } = await import('@react-three/test-renderer');
    const { createElement } = await import('react');
    const { sceneRegistry, useScene } = await import('@pascal-app/core');
    const { useDaylightRooms } = await import(${here('../components/viewer/use-daylight-rooms.ts')});
    const { perfPendingWork } = await import(${here('perf-pending-work.ts')});
    function Probe() { useDaylightRooms(); return null; }
    const renderer = await create(createElement(Probe));
    await renderer.advanceFrames(2, 0.1);
    runDaylightTasks();
    await renderer.advanceFrames(10, 0.1);
    if (perfPendingWork.sources().length) throw new Error('initial build never completed');
    sceneRegistry.byType.zone.add('zone_perf');
    useScene.setState({ nodes: { wall_perf: { id: 'wall_perf', type: 'wall' } }, dirtyNodes: new Set() });
    if (!perfPendingWork.sources().includes('daylight-rooms')) throw new Error('edit not registered before poll');
    await renderer.advanceFrames(1, 0.1);
    if (!perfPendingWork.sources().includes('daylight-rooms')) throw new Error('edit cleared before rebuild');
    runDaylightTasks();
    await renderer.advanceFrames(20, 0.1);
    if (perfPendingWork.sources().length) throw new Error('room rebuild never completed');
    await renderer.unmount();
  `
  const result = Bun.spawnSync([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
})

function runPerf(source: string) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `
    globalThis.window = globalThis;
    globalThis.location = { search: '?perf' };
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    let now = 0;
    performance.now = () => now;
    const raf = [];
    globalThis.requestAnimationFrame = fn => (raf.push(fn), raf.length);
    globalThis.cancelAnimationFrame = () => {};
    console.log = () => {};
    const assert = (ok, message) => { if (!ok) throw Error(message); };
    const actions = await import('./perf-actions.ts');
    const work = await import('./perf-pending-work.ts');
    const present = async () => {
      work.observePerfFrameSubmission(now, Promise.resolve());
      await Promise.resolve();
      raf.splice(0).forEach(fn => fn());
    };
    ${source}
  `,
    ],
    { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe' },
  )
  if (result.exitCode !== 0) throw Error(result.stderr.toString())
}

test('timestamp-free and empty frames settle, with two rAFs when no queue fence exists', () =>
  runPerf(`
  const { recordPerfSample } = await import('./perf-tracks.ts');
  actions.beginPerfAction('prior'); actions.commitPerfAction();
  actions.notifyPerfActionFrame(0, 0); recordPerfSample('gpu-render', 1); await present();
  actions.beginPerfAction('empty'); actions.commitPerfAction();
  actions.notifyPerfActionFrame(0, 0);
  work.observePerfFrameSubmission(now, undefined);
  raf.splice(0).forEach(fn => fn());
  assert(actions.hasActivePerfAction(), 'fallback requires two rAFs');
  now = 32; raf.splice(0).forEach(fn => fn());
  const receipt = actions.readPerfActionReceipts()[0];
  assert(receipt.name === 'empty' && receipt.visualSettleMs === 32, 'timestamps must not gate settle');
  assert(receipt.presentation === 'two-raf-fallback', 'fallback must be explicit');
`))

test('shadow-cache drains with shadows off or no receivers, and clears on disposal', () =>
  runPerf(`
  const { Scene, DirectionalLight } = await import('three');
  const shadows = await import('./shadow-cache.ts');
  const { renderWithSceneMatrices } = await import('./scene-matrices.ts');
  const scene = new Scene(); const light = new DirectionalLight();
  light.castShadow = true; light.shadow.autoUpdate = false; scene.add(light);
  const frame = enabled => renderWithSceneMatrices(scene, () => {}, enabled);
  frame(true);
  shadows.requestShadowUpdate();
  assert(work.perfPendingWork.sources().includes('shadow-cache'), 'shadow work not registered');
  actions.beginPerfAction('shadows-off'); actions.commitPerfAction();
  frame(false); actions.notifyPerfActionFrame(0, 0); await present();
  assert(actions.readPerfActionReceipts()[0]?.outcome === 'settled', 'shadows off timed out');
  actions.beginPerfAction('empty-view'); actions.commitPerfAction();
  shadows.requestShadowUpdate();
  for (let i = 0; i < 4; i++) { now += 20; frame(true); actions.notifyPerfActionFrame(0, 0); await present(); }
  assert(actions.readPerfActionReceipts()[0]?.name === 'empty-view', 'no receiver timed out');
  light.shadow.needsUpdate = false; frame(true); shadows.requestShadowUpdate();
  assert(work.perfPendingWork.size > 0, 'active shadow window missing');
  shadows.clearShadowPendingWork();
  assert(work.perfPendingWork.size === 0, 'shadow disposal leaked');
`))

test('late dirty work invalidates a submitted frame through registry revision', () =>
  runPerf(`
  let dirty = false;
  const stop = work.registerPerfPendingReader('dirty-nodes', () => dirty);
  actions.beginPerfAction('undo'); actions.commitPerfAction(); actions.notifyPerfActionFrame(0, 0);
  work.observePerfFrameSubmission(now, Promise.resolve()); await Promise.resolve();
  const before = work.perfPendingWork.revision;
  dirty = true; raf.splice(0).forEach(fn => fn());
  assert(actions.hasActivePerfAction(), 'dirty frame settled');
  assert(work.perfPendingWork.revision > before, 'dirty work did not bump revision');
  dirty = false; now = 20; work.refreshPerfPendingWork(); actions.notifyPerfActionFrame(0, 0); await present();
  assert(actions.readPerfActionReceipts()[0]?.visualSettleMs === 20, 'fresh frame did not settle');
  stop();
`))

test('wall-clock timeout and interruption have null visual settle; pre-commit jobs are excluded', () =>
  runPerf(`
  let timeout;
  globalThis.setTimeout = (fn, ms) => { assert(ms === 5000, 'wrong timeout'); timeout = fn; return 1; };
  globalThis.clearTimeout = () => {};
  actions.beginPerfAction('timeout');
  const old = work.pendingPerfWork('during-drag'); old.set(true); old.set(false);
  actions.commitPerfAction();
  assert(typeof timeout === 'function', 'wall clock timeout missing');
  now = 5000; timeout();
  let receipt = actions.readPerfActionReceipts()[0];
  assert(receipt.outcome === 'timeout' && receipt.visualSettleMs === null, 'timeout reported success');
  assert(receipt.pendingSources.length === 0 && receipt.lastPendingSource === null, 'pre-commit work leaked');
  actions.beginPerfAction('cancel'); actions.commitPerfAction(); actions.cancelPerfAction();
  assert(actions.readPerfActionReceipts()[0].visualSettleMs === null, 'interruption reported success');
`))

test('long-task measurement drains records and filters both ends of the gesture window', () =>
  runPerf(`
  const tasks = await import('./perf-long-tasks.ts');
  tasks.recordPerfLongTask({ startTime: 0, duration: 100 });
  tasks.recordPerfLongTask({ startTime: 1000, duration: 200 });
  let records = [{ startTime: 320, duration: 65 }];
  tasks.setPerfLongTaskObserver({ takeRecords: () => { const out = records; records = []; return out; } });
  assert(tasks.longestPerfLongTask(300, 400) === 65, 'wrong long-task window or undrained observer');
`))

test('async render and compute pipelines hold settle and release on rejection', () =>
  runPerf(`
  const timing = await import('./gpu-pass-timing.ts');
  let resolve, reject;
  const device = {
    createRenderPipelineAsync: () => new Promise(r => resolve = r),
    createComputePipelineAsync: () => new Promise((_, r) => reject = r),
  };
  timing.installGpuWorkCounters(device);
  actions.beginPerfAction('paint'); actions.commitPerfAction();
  const render = device.createRenderPipelineAsync(); const compute = device.createComputePipelineAsync();
  assert(work.perfPendingWork.sources().includes('render-pipeline'), 'render pipeline missing');
  assert(work.perfPendingWork.sources().includes('compute-pipeline'), 'compute pipeline missing');
  actions.notifyPerfActionFrame(0, 0); await present();
  assert(actions.hasActivePerfAction(), 'pipeline settled early');
  resolve({}); await render; reject(Error('compile')); await compute.catch(() => {});
  now = 100; actions.notifyPerfActionFrame(0, 0); await present();
  assert(actions.readPerfActionReceipts()[0]?.visualSettleMs === 100, 'pipeline completion leaked');
`))

test('material texture loading delays visual settle and cache disposal releases pending requests', () =>
  runPerf(`
  const { TextureLoader, Texture } = await import('three');
  let loaded;
  TextureLoader.prototype.load = (url, done) => { loaded = done; return new Texture(); };
  const materials = await import('./materials.ts');
  actions.beginPerfAction('paint'); actions.commitPerfAction();
  materials.createMaterial({ texture: { url: '/pending.png', repeat: [1, 1] } });
  actions.notifyPerfActionFrame(0, 0); await present();
  assert(actions.hasActivePerfAction(), 'texture settled early');
  assert(work.perfPendingWork.sources().includes('material-textures'), 'texture unregistered');
  now = 240; loaded(new Texture()); actions.notifyPerfActionFrame(0, 0); await present();
  assert(actions.readPerfActionReceipts()[0]?.visualSettleMs === 240, 'texture did not release');
  materials.createMaterial({ texture: { url: '/never.png', repeat: [1, 1] } });
  materials.clearMaterialCache(); assert(work.perfPendingWork.size === 0, 'cache disposal leaked');
`))

test('daylight registers deferred and dirty-geometry work, clears unchanged inputs, errors and unmount', () =>
  runPerf(`
  ${daylightTasks}
  const { create, act } = await import('@react-three/test-renderer');
  const { createElement } = await import('react');
  const { sceneRegistry, useScene } = await import('@pascal-app/core');
  const { useDaylightRooms } = await import('../components/viewer/use-daylight-rooms.ts');
  const { daylightRooms } = await import('./daylight/rooms.ts');
  function Probe() { useDaylightRooms(); return null; }
  const renderer = await create(createElement(Probe));
  await renderer.advanceFrames(1, 0.1);
  assert(work.perfPendingWork.sources().includes('daylight-rooms'), 'settle frame did not register build');
  runDaylightTasks();
  await renderer.advanceFrames(10, 0.1);
  assert(work.perfPendingWork.size === 0, 'initial build leaked');
  useScene.setState({ nodes: { wall_perf: { id: 'wall_perf', type: 'wall' } }, dirtyNodes: new Set() });
  await renderer.advanceFrames(2, 0.1);
  runDaylightTasks();
  await renderer.advanceFrames(10, 0.1);
  // The semantic edit completed; release the invalidation token.
  assert(work.perfPendingWork.size === 0, 'semantic build did not clear');
  useScene.setState({ nodes: { wall_perf: { id: 'wall_perf', type: 'wall', height: 3 } } });
  useScene.getState().dirtyNodes.add('wall_perf');
  await renderer.advanceFrames(1, 0.01);
  assert(work.perfPendingWork.sources().includes('daylight-rooms'), 'dirty room geometry not registered');
  await renderer.unmount();
  assert(work.perfPendingWork.size === 0, 'unmount leaked pending room work');
  useScene.setState({ nodes: {}, dirtyNodes: new Set() });
  const failing = await create(createElement(Probe));
  const prepare = daylightRooms.prepare;
  daylightRooms.prepare = () => { throw Error('build failed'); };
  await failing.advanceFrames(2, 0.1);
  runDaylightTasks();
  daylightRooms.prepare = prepare;
  assert(work.perfPendingWork.size === 0, 'failed build leaked pending work');
  await failing.unmount();
`))

test('shadow refit waits for registered batch work and releases on disabled shadows and unmount', () =>
  runPerf(`
  const { create, act } = await import('@react-three/test-renderer');
  const { createElement } = await import('react');
  const { useScene } = await import('@pascal-app/core');
  const { default: useViewer } = await import('../store/use-viewer.ts');
  const { Lights } = await import('../components/viewer/lights.tsx');
  const { getSceneTheme } = await import('./scene-themes.ts');
  useViewer.setState({ shadows: true, sceneAppearance: getSceneTheme('default') });
  const renderer = await create(createElement(Lights));
  const batch = work.pendingPerfWork('node-batches'); batch.set(true);
  useScene.setState({ nodes: { item_perf: { id: 'item_perf', type: 'item' } } });
  assert(work.perfPendingWork.sources().includes('shadow-refit'), 'refit invalidation missing');
  await renderer.advanceFrames(1, 0.5);
  assert(work.perfPendingWork.sources().includes('shadow-refit'), 'refit used stale batch bounds');
  batch.set(false);
  await renderer.advanceFrames(1, 0.5);
  await renderer.advanceFrames(1, 0.5);
  assert(!work.perfPendingWork.sources().includes('shadow-refit'), 'refit did not finish');
  for (const field of ['slots', 'wallFinish', 'wallOverrides', 'floorStepOverrides', 'surfaceScript', 'children', 'metadata']) {
    useScene.setState({ nodes: { item_perf: { id: 'item_perf', type: 'item', [field]: 'paint' } }, dirtyNodes: new Set(['item_perf']) });
    assert(!work.perfPendingWork.sources().includes('shadow-refit'), field + ' marked refit pending');
    await renderer.advanceFrames(1, 0.016);
    assert(!work.perfPendingWork.sources().includes('shadow-refit'), field + ' dirty work marked refit pending');
    useScene.setState({ dirtyNodes: new Set() });
  }

  const { sceneRegistry } = await import('@pascal-app/core');
  const { Mesh, BoxGeometry } = await import('three');
  const building = new Mesh(new BoxGeometry(20, 10, 20));
  building.position.x = 70;
  building.updateWorldMatrix(true, true);
  sceneRegistry.nodes.set('item_perf', building);
  useScene.setState({ nodes: { item_perf: { id: 'item_perf', type: 'item', position: [70, 0, 0] } }, dirtyNodes: new Set(['item_perf']) });
  await renderer.advanceFrames(18, 0.1);
  assert(work.perfPendingWork.sources().includes('shadow-refit'), 'dirty producer grace period missing');
  await renderer.advanceFrames(3, 0.1);
  const light = renderer.scene.findAllByType('DirectionalLight')[0].instance;
  assert(light.target.position.x === 70, 'stuck dirty item froze perf shadow bounds');
  assert(!work.perfPendingWork.sources().includes('shadow-refit'), 'timeout retained refit token');
  sceneRegistry.nodes.delete('item_perf');
  building.geometry.dispose();

  useScene.setState({ nodes: {}, dirtyNodes: new Set() });
  await act(async () => useViewer.setState({ shadows: false }));
  await renderer.advanceFrames(1, 0.1);
  assert(!work.perfPendingWork.sources().includes('shadow-refit'), 'disabled shadows refit pending');
  await renderer.unmount();
  assert(work.perfPendingWork.size === 0, 'light unmount leaked');
`))

test('KTX2 transcodes hold pending work through completion and release on loader disposal', () =>
  runPerf(`
  const { KTX2Loader } = await import('three/examples/jsm/loaders/KTX2Loader.js');
  let resolve;
  KTX2Loader.prototype._createTexture = () => new Promise(r => resolve = r);
  const { ktx2Loader } = await import('./ktx2-loader.ts');
  const job = ktx2Loader._createTexture(new ArrayBuffer(0));
  assert(work.perfPendingWork.sources().includes('ktx2-textures'), 'transcode not registered');
  resolve({}); await job;
  assert(work.perfPendingWork.size === 0, 'transcode completion leaked');
  const cancelled = ktx2Loader._createTexture(new ArrayBuffer(0));
  ktx2Loader.dispose(); assert(work.perfPendingWork.size === 0, 'loader disposal leaked');
  resolve({}); await cancelled;
`))

test('pending perf work holds on-demand frames only until its owners finish', () =>
  runPerf(`
  const { areViewerFramesHeld } = await import('./frame-demand.ts');
  const pending = work.pendingPerfWork('texture');
  pending.set(true); await Promise.resolve();
  assert(areViewerFramesHeld(), 'on-demand work can go to sleep');
  pending.set(false); await Promise.resolve();
  assert(!areViewerFramesHeld(), 'completed work kept frames alive');
`))

test('perf-off producer tokens are shared no-ops and shadow frames do not scan lights', () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `
    globalThis.window = { location: { search: '' } };
    const { pendingPerfWork, perfPendingWork, registerPerfPendingReader } = await import('./perf-pending-work.ts');
    const { advanceShadowFrame, requestShadowUpdate } = await import('./shadow-cache.ts');
    const a = pendingPerfWork('a'); const b = pendingPerfWork('b');
    if (a !== b) throw Error('perf-off allocated a producer');
    a.set(true);
    registerPerfPendingReader('dirty', () => { throw Error('perf-off reader scanned'); });
    requestShadowUpdate();
    advanceShadowFrame(new Proxy([], { get() { throw Error('perf-off shadow scan'); } }));
    if (perfPendingWork.size) throw Error('perf-off registered work');
  `,
    ],
    { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe' },
  )
  if (result.exitCode !== 0) throw Error(result.stderr.toString())
})

test('daylight perf tracking does not hold frames while waiting or building', () =>
  runPerf(`
  const { areViewerFramesHeld } = await import('./frame-demand.ts');
  const { pendingFrameWork } = await import('../components/viewer/index.tsx');
  const baseline = pendingFrameWork();
  const daylight = work.pendingPerfWork('daylight-rooms', { frames: false });
  daylight.set(true); await Promise.resolve();
  assert(work.perfPendingWork.sources().includes('daylight-rooms'), 'daylight lost pending tracking');
  assert(!areViewerFramesHeld(), 'daylight diagnostics acquired a frame hold');
  assert(pendingFrameWork() === baseline, 'daylight diagnostics pumped pending frames');
  const producer = work.pendingPerfWork('geometry');
  producer.set(true); await Promise.resolve();
  assert(areViewerFramesHeld(), 'geometry producer lost its own demand');
  assert(pendingFrameWork() > baseline, 'geometry producer lost pending frames');
  producer.set(false); await Promise.resolve();
  assert(!areViewerFramesHeld(), 'daylight retained geometry frame hold');
  daylight.set(false); await Promise.resolve();
  assert(work.perfPendingWork.size === 0, 'daylight token leaked');
`))
