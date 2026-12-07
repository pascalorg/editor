import { expect, test } from 'bun:test'
import { postTask, yieldTask } from './yield-task'

test('task continuations leave a microtask boundary between each waiter', async () => {
  const order: string[] = []
  postTask(() => {
    order.push('first')
    queueMicrotask(() => order.push('microtask'))
  })
  postTask(() => order.push('second'))
  await yieldTask()
  expect(order).toEqual(['first', 'microtask', 'second'])
})

test('MessageChannel schedules one waiter per message and a throw cannot drop siblings', () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `
    import { strict as assert } from 'node:assert';
    let messages = 0, channel;
    globalThis.MessageChannel = class {
      port1 = { onmessage: undefined, unref() {} };
      port2 = { postMessage() { messages++ } };
      constructor() { channel = this }
    };
    const { postTask, yieldTask } = await import(${JSON.stringify(new URL('./yield-task.ts', import.meta.url).pathname)});
    postTask(() => { throw new Error('task failed') });
    let resolved = 0;
    const first = yieldTask().then(() => resolved++);
    const second = yieldTask().then(() => resolved++);
    assert.equal(messages, 1);
    assert.throws(() => channel.port1.onmessage(), /task failed/);
    assert.equal(messages, 2);
    channel.port1.onmessage();
    await first;
    assert.equal(resolved, 1);
    assert.equal(messages, 3);
    channel.port1.onmessage();
    await second;
    assert.equal(resolved, 2);
  `,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
})
