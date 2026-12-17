import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Glob } from 'bun'

// drei's fat lines use the WebGL LineMaterial. Once one is in the scene, every frame of the
// WebGPU renderer throws and the canvas goes blank, so draw with ToolPreviewLine instead.
test("no editor, nodes or viewer source draws with drei's WebGL lines", () => {
  const packages = fileURLToPath(new URL('../../..', import.meta.url))
  const offenders: string[] = []
  let scanned = 0
  for (const file of new Glob('{editor,nodes,viewer}/src/**/*.tsx').scanSync({
    cwd: packages,
    absolute: true,
  })) {
    if (file.includes('__tests__')) continue
    scanned++
    const source = readFileSync(file, 'utf8')
    for (const [, bindings] of source.matchAll(
      /import\s+([\w\s{},*]+)\s+from\s+['"]@react-three\/drei['"]/g,
    ))
      if (
        /\b(Line|Segments|QuadraticBezierLine|CubicBezierLine|CatmullRomLine)\b|\*/.test(bindings!)
      )
        offenders.push(file)
  }
  expect(scanned).toBeGreaterThan(100)
  expect(offenders).toEqual([])
})
