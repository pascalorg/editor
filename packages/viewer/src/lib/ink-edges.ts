import type { Camera, OrthographicCamera, PerspectiveCamera } from 'three'
import {
  abs,
  float,
  max,
  min,
  mix,
  perspectiveDepthToViewZ,
  screenSize,
  screenUV,
  smoothstep,
  uniform,
  vec2,
  viewZToPerspectiveDepth,
} from 'three/tsl'

import type { Node } from 'three/webgpu'
import { unpackRGBToNormal } from './tsl-compat'

export function createEdgeDepthSampler(depthTex: any, camera: Camera, reversedDepth: boolean) {
  if (!('isPerspectiveCamera' in camera)) {
    // The perspective conversion below already reads the renderer's depth convention.
    return (uv: any) => (reversedDepth ? depthTex.sample(uv).r.oneMinus() : depthTex.sample(uv).r)
  }
  const perspective = camera as PerspectiveCamera
  const near = uniform(perspective.near).onRenderUpdate(() => perspective.near)
  const far = uniform(perspective.far).onRenderUpdate(() => perspective.far)
  // Ink and AO thresholds were calibrated at near 0.1 / far 1000. Keep
  // their world distances when orbit, walkthrough or capture clipping changes.
  return (uv: any) =>
    viewZToPerspectiveDepth(
      perspectiveDepthToViewZ(depthTex.sample(uv).r, near, far),
      float(0.1),
      float(1000),
    )
}

// Screen-space ink outline (SketchUp / Moebius look). Reads the scene-pass
// depth + normal MRT and inks two signals:
//
//   1. Crease  — center normal vs each neighbour (`1 - dot`): 0 on a flat
//      surface, ~1 at a 90° corner. Catches wall↔roof, wall↔wall and window-
//      reveal creases. Normals are re-normalized because the 8-bit normal MRT
//      decodes to non-unit vectors, which otherwise crushes the signal.
//   2. Depth   — raw-depth Laplacian (screen-linear across planes → ~0 on flat
//      ground, no banding) normalized by (1 - depth)² so it becomes ≈
//      worldStep / near, i.e. DISTANCE-INDEPENDENT (a window reveal reads the
//      same zoomed in or out). A raw-Laplacian gate rejects flat-plane
//      quantization noise so the far ground/roof never inks.
//
// Topology-agnostic: works on CSG triangle soup, organic GLBs, anything — it
// only sees the rendered buffers. `intensity` scales the final mask; `inkColor`
// should track the background luminance (dark lines on light scenes).
export function inkedEdges({
  camera,
  sampleDepth,
  normalTex,
  inkColor,
  radius,
  opacity,
  sceneRgb,
}: {
  camera: Camera
  sampleDepth: (uv: any) => any
  normalTex: any
  inkColor: any
  // Line thickness in px (the detected band is ~2×radius) and final line
  // darkness — these are what distinguish soft (thin/faint) from strong
  // (thick/solid); the edge masks themselves saturate, so a gain wouldn't.
  // Opacity may be a TSL node (theme-driven scaling) or a plain number.
  radius: number | Node<'float'>
  opacity: any
  sceneRgb: any
}) {
  const px = vec2(1, 1).div(screenSize).mul(radius)
  const uvN = screenUV

  const dC = sampleDepth(uvN)
  const dR = sampleDepth(uvN.add(vec2(px.x, 0)))
  const dL = sampleDepth(uvN.sub(vec2(px.x, 0)))
  const dU = sampleDepth(uvN.add(vec2(0, px.y)))
  const dD = sampleDepth(uvN.sub(vec2(0, px.y)))

  const depthLap = abs(dR.add(dL).add(dU).add(dD).sub(dC.mul(4)))
  const invDepth = float(1).sub(dC)
  const depthMetric = depthLap.div(invDepth.mul(invDepth).add(float(0.00002)))
  const noiseGate = smoothstep(float(0.00002), float(0.00006), depthLap)
  // ≈ metres of step / near (near≈0.1): ~5cm starts a line, ~25cm solid.
  const depthEdge = smoothstep(float(0.5), float(2.5), depthMetric).mul(noiseGate)

  const nC = unpackRGBToNormal(normalTex.sample(uvN)).normalize()
  const nR = unpackRGBToNormal(normalTex.sample(uvN.add(vec2(px.x, 0)))).normalize()
  const nL = unpackRGBToNormal(normalTex.sample(uvN.sub(vec2(px.x, 0)))).normalize()
  const nU = unpackRGBToNormal(normalTex.sample(uvN.add(vec2(0, px.y)))).normalize()
  const nD = unpackRGBToNormal(normalTex.sample(uvN.sub(vec2(0, px.y)))).normalize()
  // Ink is a near/mid-field affordance: fade it out with raw depth so the
  // horizon (the infinite ground disc vanishing against the backdrop) and
  // other far-field depth cliffs never draw a line across the sky junction.
  // ~full ink below ≈150 m, none beyond ≈350 m (perspective near 0.1/far 1000).
  const distanceFade = float(1).sub(smoothstep(float(0.9994), float(0.9998), dC))

  const nDiff = max(
    max(float(1).sub(nC.dot(nR)), float(1).sub(nC.dot(nL))),
    max(float(1).sub(nC.dot(nU)), float(1).sub(nC.dot(nD))),
  )
  const crease = smoothstep(float(0.01), float(0.05), nDiff)
  // On an orthographic plane depth is affine, even on a steep roof. Shading
  // normals alone can put ink on every tile. Require a change of slope on
  // either axis, above float depth rounding. Use opposed pairs separately so
  // ridges cannot cancel out. No extra texture reads or lighting changes.
  // Scale the 3–9 cm ramp with the clip range, including when it changes
  // for a close inspection. Architectural silhouettes keep a full line.
  const ortho = 'isOrthographicCamera' in camera ? (camera as OrthographicCamera) : null
  const normalEdge = ortho
    ? crease.mul(
        smoothstep(
          float(0.03),
          float(0.09),
          max(abs(dR.sub(dC).add(dL.sub(dC))), abs(dU.sub(dC).add(dD.sub(dC)))).mul(
            uniform(ortho.far - ortho.near).onRenderUpdate(() => ortho.far - ortho.near),
          ),
        ),
      )
    : crease

  // TSL's typed overloads are finicky across versions; the runtime is proven in
  // the aesthetic sandbox, so cast at the mask/mix boundary.
  const edgeMask: any = min(max(depthEdge, normalEdge).mul(opacity).mul(distanceFade), float(1))
  return (mix as any)(sceneRgb, inkColor, edgeMask)
}
