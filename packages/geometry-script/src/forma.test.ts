import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { compileFormaBuild, formaRun, parseFormaHeader } from './forma'
import { runFormaLocally } from './forma-local'

// The runner's output for cabinet.forma at width 1.5, exported by Forma 0.4.5.
const fixture = (name: string) => new URL(`./__fixtures__/forma/${name}`, import.meta.url)
const code = readFileSync(fixture('cabinet.forma'), 'utf8')
const report = JSON.parse(readFileSync(fixture('cabinet.json'), 'utf8'))
const glb = new Uint8Array(readFileSync(fixture('cabinet.glb')))

describe('a Forma build', () => {
  test('reads into the same manifest as a three.js or Blender build', async () => {
    const compiled = await compileFormaBuild({
      code,
      params: { width: 1.5 },
      run: formaRun(report, glb),
    })
    expect(compiled.language).toBe('forma')
    expect(compiled.mount).toBe('floor')
    expect(compiled.params).toEqual({ width: 1.5 })
    const { manifest } = compiled
    expect(manifest.parts.map((part) => part.id).sort()).toEqual([
      'body',
      'door_left',
      'door_right',
    ])
    expect(manifest.parts.find((part) => part.id === 'body')?.type).toBe('cabinet')
    expect(manifest.slots.map((slot) => [slot.id, slot.color])).toEqual(
      expect.arrayContaining([
        ['wood', expect.stringMatching(/^#/)],
        ['metal', expect.stringMatching(/^#/)],
      ]),
    )
    expect(manifest.anchors.map((anchor) => anchor.id)).toEqual(['top'])
    const topAnchor = manifest.anchors.find((anchor) => anchor.id === 'top')!
    expect(topAnchor.position[1]).toBeCloseTo(0.9, 3)

    // Forma is Z up, front -Y; the GLB is Y up, front +Z, re-origined on bottom centre.
    const [width, height, depth] = manifest.bounds.max.map(
      (max, i) => max - manifest.bounds.min[i]!,
    )
    expect(width).toBeCloseTo(1.5, 2)
    expect(height).toBeCloseTo(0.9, 2)
    expect(depth).toBeCloseTo(0.52, 2)
    expect(manifest.bounds.min[1]).toBeCloseTo(0, 3)

    // Doors placed at -Y in Forma must face +Z in Pascal's frame (matching Blender).
    const doorLeft = manifest.parts.find((part) => part.id === 'door_left')!
    const body = manifest.parts.find((part) => part.id === 'body')!
    expect(doorLeft.bounds!.max[2]).toBeGreaterThan(body.bounds!.max[2])
  })

  test('computes usage shape when requested', async () => {
    const asked = await compileFormaBuild({
      code,
      params: { width: 1.5 },
      run: formaRun(report, glb),
      usageShape: true,
    })
    expect(asked.manifest.shape?.bands.length).toBeGreaterThan(0)
    const plain = await compileFormaBuild({
      code,
      params: { width: 1.5 },
      run: formaRun(report, glb),
    })
    expect(plain.manifest.shape).toBeUndefined()
  })

  test('params Forma resolved differently are refused', async () => {
    await expect(
      compileFormaBuild({
        code,
        params: { width: 2 },
        run: formaRun(report, glb),
      }),
    ).rejects.toThrow('different param values')
  })

  test('parses directives and reports malformed JSON with line number', () => {
    const header = parseFormaHeader(code)
    expect(header.mount).toBe('floor')
    expect(header.partTypes).toEqual({ body: 'cabinet' })
    expect(header.anchors).toEqual({ top: [0, 0, 0.9] })

    expect(() => parseFormaHeader('# @mount floor\n# @params {broken}\na = box(1,1,1)\n')).toThrow(
      'line 2',
    )
    expect(() => parseFormaHeader('# @anchors {"a": [1, 2]}\na = box(1,1,1)\n')).toThrow('line 1')
  })

  test("a script's error reaches the agent with its line", () => {
    expect(() =>
      formaRun({ ok: false, error: "bad_fn(): unknown function 'bad_fn'", line: 12 }, null),
    ).toThrow("bad_fn(): unknown function 'bad_fn' (line 12)")
  })
})

const FORMA = process.env.PASCAL_FORMA ?? ''

describe.skipIf(!FORMA || !existsSync(FORMA))('a local Forma', () => {
  test('runs the module and clamps params as Pascal does', async () => {
    const run = await runFormaLocally({ forma: FORMA, code, params: { width: 9 } })
    expect(run.resolved).toEqual({ width: 2.4 })
    const compiled = await compileFormaBuild({ code, params: { width: 9 }, run })
    expect(compiled.params).toEqual({ width: 2.4 })
    const width = compiled.manifest.bounds.max[0] - compiled.manifest.bounds.min[0]
    expect(width).toBeCloseTo(2.4, 2)
  })

  test('reports errors with adjusted user script line numbers', async () => {
    const badCode = [
      '# @mount floor',
      '# @params {"width": 1.2}',
      'part_a = box(width, 1, 1)',
      'part_b = nonexistent_op(1)',
    ].join('\n')
    await expect(runFormaLocally({ forma: FORMA, code: badCode })).rejects.toThrow('(line 4)')
  })

  test('blocks filesystem imports via --no-fs', async () => {
    const fsCode = '# @mount floor\npart_a = load("/etc/passwd")\n'
    await expect(runFormaLocally({ forma: FORMA, code: fsCode })).rejects.toThrow(
      /filesystem import disabled/i,
    )
  })

  test('extracts cut_wall, cut_slab, colliders, and boolean geometry', async () => {
    const windowCode = [
      '# @mount wall',
      '# @params {"width": {"default": 1.2, "min": 0.6, "max": 2.4}}',
      'part_frame = box(width, 0.14, 1.4) | cut(box(width - 0.14, 0.3, 1.26)) | mat("slot_frame", color=(0.2, 0.2, 0.22))',
      'cut_wall = box(width, 0.4, 1.4)',
      'collider = box(width, 0.14, 1.4)',
    ].join('\n')
    const run = await runFormaLocally({ forma: FORMA, code: windowCode, params: { width: 1.5 } })
    const compiled = await compileFormaBuild({
      code: windowCode,
      params: { width: 1.5 },
      run,
    })
    expect(compiled.mount).toBe('wall')
    expect(compiled.manifest.parts.map((p) => p.id)).toEqual(['frame'])
    expect(compiled.manifest.slots.map((s) => s.id)).toEqual(['frame'])
    expect(compiled.manifest.cutout).toBe(true)
    expect(compiled.manifest.collider).toBe(true)

    const slabCutCode = [
      '# @mount floor',
      'part_surround = box(1.2, 1.2, 0.2) | cut(box(0.8, 0.8, 0.4)) | mat("slot_stone", color=(0.5, 0.5, 0.5))',
      'cut_slab = box(0.8, 0.8, 0.4)',
    ].join('\n')
    const slabRun = await runFormaLocally({ forma: FORMA, code: slabCutCode })
    const slabCompiled = await compileFormaBuild({ code: slabCutCode, run: slabRun })
    expect(slabCompiled.manifest.cutters).toHaveLength(1)
    expect(slabCompiled.manifest.cutters[0]?.host).toBe('slab')
  })
})
