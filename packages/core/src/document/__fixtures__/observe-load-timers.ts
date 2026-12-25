// Worker-only preload. Report timer turns without changing how the task is scheduled.
globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
  apply(timer, receiver, args) {
    self.postMessage({ kind: 'timer' })
    return Reflect.apply(timer, receiver, args)
  },
})
