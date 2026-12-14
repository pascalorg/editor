import { Box3, BoxGeometry, Color, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import { RoomLighting, type RoomSceneInput } from './rooms'

/** Two storeys: 48 rooms with detailed walls, real apertures, doors, windows and lamps. */
export function benchmarkHouse(): RoomSceneInput {
  const material = new MeshBasicMaterial()
  const mesh = (x: number, y: number, z: number, w: number, h: number, d: number) => {
    const object = new Mesh(new BoxGeometry(w, h, d, 3, 3, 3), material)
    object.position.set(x, y, z)
    object.updateMatrixWorld(true)
    return object
  }
  const input: RoomSceneInput = {
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(32, 6, 24)),
    levels: [
      { y: 0, building: 0 },
      { y: 3, building: 0 },
    ],
    zones: [],
    walls: [],
    covers: [],
    openings: [],
    lamps: [],
    virtualLampsOn: true,
  }
  for (let i = 0; i < 48; i++) {
    const levelIndex = Math.floor(i / 24)
    const x = (i % 6) * 4,
      z = (Math.floor(i / 6) % 4) * 4,
      y = levelIndex * 3
    input.zones.push({
      id: `room-${i}`,
      levelIndex,
      holes:
        i % 8 === 0
          ? [
              [
                [x + 0.5, z + 0.5],
                [x + 1, z + 0.5],
                [x + 1, z + 1],
                [x + 0.5, z + 1],
              ],
            ]
          : undefined,
      polygon: [
        [x, z],
        [x + 4, z],
        [x + 4, z + 4],
        [x, z + 4],
      ],
    })
    const door = mesh(x + 2, y + 1.05, z, 0.9, 2.1, 0.15)
    input.openings.push({ id: `door-${i}`, kind: 'door', object: door })
    const window = mesh(x, y + 1.5, z + 2, 0.03, 1.2, 1.4)
    window.userData.slotId = 'glass'
    input.openings.push({ id: `window-${i}`, kind: 'window', object: window })
    input.lamps.push({
      itemId: `lamp-${i}`,
      position: new Vector3(x + 2, y + 2.4, z + 2),
      color: new Color(0.8, 0.65, 0.4),
      intensity: 7,
      candela: 120,
      range: 6,
      on: true,
    })
    input.covers.push({ object: mesh(x + 2, y + 2.8, z + 2, 4, 0.2, 4), kind: 'ceiling' })
    for (let part = 0; part < 24; part++) {
      const side = Math.floor(part / 6),
        offset = (((part % 6) + 0.5) * 4) / 6
      if ((part % 6 === 2 || part % 6 === 3) && side === 0) {
        input.walls.push({ levelIndex, object: mesh(x + offset, y + 2.4, z, 4 / 6, 0.6, 0.12) })
        continue
      }
      if ((part % 6 === 2 || part % 6 === 3) && side === 2) {
        input.walls.push({ levelIndex, object: mesh(x, y + 0.45, z + offset, 0.12, 0.9, 4 / 6) })
        input.walls.push({ levelIndex, object: mesh(x, y + 2.4, z + offset, 0.12, 0.6, 4 / 6) })
        continue
      }
      input.walls.push({
        levelIndex,
        object:
          side < 2
            ? mesh(x + offset, y + 1.35, z + side * 4, 4 / 6, 2.7, 0.12)
            : mesh(x + (side - 2) * 4, y + 1.35, z + offset, 0.12, 2.7, 4 / 6),
      })
    }
  }
  for (let i = 0; i < 24; i++)
    input.covers.push({
      object: mesh((i % 6) * 4 + 2, 6, Math.floor(i / 6) * 4 + 2, 4, 0.2, 4),
      kind: 'roof',
    })
  return input
}

if (import.meta.main) {
  const input = benchmarkHouse()
  const lighting = new RoomLighting()
  for (let run = 0; run < 5; run++) {
    const start = performance.now()
    const job = lighting.prepare(input)!
    const prepare = performance.now() - start
    const phases: Record<string, number> = {}
    const map = job.next.map
    const originalSteps = map.buildSteps.bind(map)
    map.buildSteps = function* (...args: Parameters<typeof originalSteps>) {
      const steps = originalSteps(...args)
      while (true) {
        const start = performance.now()
        const result = steps.next()
        phases.map = (phases.map ?? 0) + performance.now() - start
        if (result.done) return
        yield
      }
    }
    for (const name of ['allocateData']) {
      const target = job.next as any
      const original = target[name].bind(target)
      target[name] = (...args: any[]) => {
        const start = performance.now()
        const result = original(...args)
        phases[name] = performance.now() - start
        return result
      }
    }
    let done = false
    const slices: number[] = []
    while (!done) {
      const start = performance.now()
      done = job.advance()
      slices.push(performance.now() - start)
    }
    const commitStart = performance.now()
    job.commit()
    const commit = performance.now() - commitStart
    console.log(
      JSON.stringify({
        run,
        prepare,
        build: slices.reduce((a, b) => a + b, 0),
        ...phases,
        commit,
        maxSlice: Math.max(...slices),
        slices: slices.length,
        builtRows: lighting.map.builtRows,
      }),
    )
    if (run < 4) input.walls[0]!.object.position.x += 0.1
  }
  lighting.dispose()
}
