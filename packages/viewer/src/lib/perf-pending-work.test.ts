import { expect, test } from 'bun:test'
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

test('a delayed daylight rebuild extends the receipt past geometry and rejects stale frames', () =>
  runPerf(`
  const { recordPerfSample } = await import('./perf-tracks.ts');
  const tasks = await import('./perf-long-tasks.ts');
  tasks.setPerfLongTaskObserver({ takeRecords: () => [] });
  const submit = async (at) => { work.observePerfFrameSubmission(at, Promise.resolve()); await Promise.resolve(); };
  const flushRaf = () => raf.splice(0).forEach(fn => fn());
  actions.beginPerfAction('wall-move');
  const daylight = work.pendingPerfWork('daylight-rooms');
  daylight.set(true);
  actions.commitPerfAction();
  now = 10; actions.notifyPerfActionFrame(1, 0);
  now = 20; actions.notifyPerfActionFrame(0, 0);
  recordPerfSample('gpu-render', 3);
  await submit(20); now = 30; flushRaf();
  assert(!actions.readPerfActionReceipts().length, 'settled before daylight rebuild');
  now = 400; daylight.set(false);
  tasks.recordPerfLongTask({ startTime: 350, duration: 70 });
  now = 420; actions.notifyPerfActionFrame(0, 0);
  await submit(15); flushRaf();
  assert(!actions.readPerfActionReceipts().length, 'old frame settled new picture');
  await submit(420);
  now = 425; daylight.set(true); now = 430; daylight.set(false); flushRaf();
  assert(!actions.readPerfActionReceipts().length, 'invalidated frame settled');
  await submit(430); now = 440; flushRaf();
  const [r] = actions.readPerfActionReceipts();
  assert(r.geometryReadyMs === 20 && r.visualSettleMs === 440, 'wrong settle times');
  assert(r.lastPendingSource === 'daylight-rooms' && r.longestPostGeometryTaskMs === 70, 'wrong attribution');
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

test('pending perf work holds on-demand frames only until its owners finish', () =>
  runPerf(`
  const { areViewerFramesHeld } = await import('./frame-demand.ts');
  const pending = work.pendingPerfWork('texture');
  pending.set(true); await Promise.resolve();
  assert(areViewerFramesHeld(), 'on-demand work can go to sleep');
  pending.set(false); await Promise.resolve();
  assert(!areViewerFramesHeld(), 'completed work kept frames alive');
`))

test('production scene work also holds performance receipts until it finishes', () =>
  runPerf(`
  const pending = work.pendingSceneWork('wall-treatment-levels');
  pending.set(true);
  pending.set(true);
  assert(work.scenePendingWork.size === 1, 'scene work must be idempotent');
  assert(work.perfPendingWork.sources().includes('wall-treatment-levels'), 'treatment missing from performance work');
  pending.set(false);
  assert(work.scenePendingWork.size === 0, 'scene work did not release');
  assert(!work.perfPendingWork.sources().includes('wall-treatment-levels'), 'performance work did not release');
`))
