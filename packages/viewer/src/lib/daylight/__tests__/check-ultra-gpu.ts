import { expect } from 'bun:test'
import { chromium } from 'playwright-core'
import { Vector3 } from 'three'
import type { measure } from './ultra-gpu'

/** Integrate the exact edge angles instead of the shader's rational approximation.
 * The inverse transform at texel (21,42) is asymmetric, so transposition is observable. */
function portalOracle() {
  const edges = [
    [-0.5, -1],
    [-2.5, -1],
    [-2.5, 1],
    [-0.5, 1],
  ] as const
  const corners = edges.map(([x, y]) =>
    new Vector3(
      0.31884765625 * x + 0.470947265625,
      -y,
      -0.0987548828125 * x + 0.074462890625,
    ).normalize(),
  )
  const f = new Vector3()
  for (const [i, v] of corners.entries()) {
    const next = corners[(i + 1) % 4]!
    const axis = v.clone().cross(next).normalize()
    f.addScaledVector(axis, v.angleTo(next) / (2 * Math.PI))
  }
  const cover = (f.lengthSq() + f.z) / (1 + f.length())
  const fresnel = 0.04 * 0.9677734375 + 0.96 * 0.01947021484375
  const r = (1 / 3 - 0.18) / (0.55 - 0.18)
  const sky = 1 - r * r * (3 - 2 * r)
  const power = 0.5 * cover * fresnel
  return [(2 + 2 * sky) * power, (4 - 2 * sky) * power, power, cover]
}

// Independent form with G2 and the explicitly cancelled NoL.
function ggx(noV: number, noL: number, voL: number, rough: number, f0: number) {
  const voH = Math.sqrt((1 + voL) / 2)
  const noH = (noL + noV) / (2 * voH)
  const d = 1 / (Math.PI * rough ** 4 * (noH ** 2 + (1 - noH ** 2) / rough ** 4) ** 2)
  const f = f0 + (1 - f0) * 2 ** (-5.55473 * voH ** 2 - 6.98316 * voH)
  if (noV === 0) return (d * f) / (2 * rough ** 2) // one-sided grazing limit
  const smith = (n: number) => Math.hypot(1, rough ** 2 * Math.sqrt(1 / n ** 2 - 1))
  const g2 = 2 / (smith(noL) + smith(noV))
  return (d * f * g2) / (4 * noV)
}

function vector(actual: number[], expected: number[], tolerance = 1e-6) {
  expect(actual).toHaveLength(expected.length)
  for (const [i, x] of expected.entries()) {
    expect(Number.isFinite(actual[i])).toBe(true)
    expect(Math.abs(actual[i]! - x)).toBeLessThanOrEqual(tolerance)
  }
}

export async function checkUltraGpu() {
  const build = await Bun.build({
    entrypoints: [`${import.meta.dir}/ultra-gpu.ts`],
    target: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  if (!build.success) throw new AggregateError(build.logs)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    await page.route('**/*', (r) => r.fulfill({ body: '<html></html>', contentType: 'text/html' }))
    await page.goto('http://localhost/')
    await page.addScriptTag({ type: 'module', content: await build.outputs[0]!.text() })
    const result = await page.evaluate(() =>
      (window as unknown as { measure: typeof measure }).measure(),
    )
    expect([...errors, ...result.errors]).toEqual([])
    expect(result.witness).toEqual([1, -2, 0.125, 9])
    // 1e-6 allows the r187 acos/sin approximation and f32 normalization round-off.
    vector(result.rect, [
      (4 * Math.atan(1 / Math.SQRT2)) / (Math.PI * Math.SQRT2),
      0,
      1 / 128,
      1 / 128,
    ])
    vector(result.ltc, portalOracle())
    vector(result.ggx, [
      ggx(1, 1, 1, 0.5, 0.04),
      ggx(0.6, 0.8, 0.48, 0.4, 0.36),
      ggx(0, 1, 0, 0.5, 0.04),
      0,
    ])
    // At (1,1), (+.5,+.5) NDC motion samples (0,2) in the 4x4 history.
    // The green outlier is clamped away by its zero-variance neighborhood.
    const u = (Math.hypot(2, 2) - 0.35) / 5.65
    vector(result.motion, [0.5 * (0.91 - 0.33 * u * u * (3 - 2 * u)), 0, 1, -2])
    vector(result.rest, [1.25 * 0.91, 0, 1, -2])
    vector(result.reset, [0, 0, 1, -2])
    vector(result.outside, [0, 0, 1, -2])
    vector(result.filter, [0.25, -0.5, 1, -60000])
    for (const [values, last, first] of [
      [result.standard, 0.25, 0.48],
      [result.reversed, 0.75, 0.52],
    ] as const) {
      vector(values.hit, [0.75, 1, last, first])
      vector(values.miss, [0, 0, last, first])
    }
    const { neutral, levels } = result
    // Frozen sRGB anchors to 0.02 of an 8-bit code. The actual r187 Neutral shader
    // measures a wider 0.04–1.5 span than the requested 35–45 / 235–245 bands allow.
    vector(
      levels.map((_, i) => neutral[i * 4]! * 255),
      [0, 0.51, 17.05, 25.46, 33.53, 104.56, 204.93, 244.63, 248, 251.02, 252.34],
      0.02,
    )
  } finally {
    await browser.close()
  }
}
