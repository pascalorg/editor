import { DoubleSide } from 'three'
import {
  abs,
  attribute,
  clamp,
  color,
  Fn,
  float,
  fract,
  If,
  max,
  min,
  mix,
  mx_fractal_noise_float,
  mx_noise_float,
  normalWorld,
  positionView,
  positionWorld,
  smoothstep,
  transformNormalToView,
  uv,
  vec2,
  vec3,
} from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'

export function createRoadAsphaltMaterial(hasExtensions: boolean): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({
    roughness: 0.78,
    metalness: 0.04,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })
  mat.name = 'terrain-procedural-roads-asphalt'

  const uvCoord = uv()
  const aRoadMeta = attribute('aRoadMeta', 'vec4') // [roadLenM, halfW, isIntersection, isUrban]
  const aCrossZone = attribute('aCrossZone', 'vec4') // [zebraAtStart, zebraAtEnd, paintClearStartM, paintClearEndM]

  const crossU = uvCoord.x
  const arcS = uvCoord.y
  const roadLen = aRoadMeta.x
  const halfW = aRoadMeta.y
  const isInter = aRoadMeta.z
  const isUrban = aRoadMeta.w
  const zebraStart = aCrossZone.x
  const zebraEnd = aCrossZone.y
  const clearStart = aCrossZone.z
  const clearEnd = aCrossZone.w

  const fade = attribute('aExtensionFade', 'float')
  const fineGrain = mx_noise_float(positionWorld.xz.mul(16.0)).mul(0.5).add(0.5)
  const macroPatch = mx_fractal_noise_float(positionWorld.xz.mul(0.38), 2, 2.0, 0.5)
    .mul(0.5)
    .add(0.5)

  const trackFade = smoothstep(3.2, 5.2, halfW.mul(2.0)).mul(0.45)
  const tireTrackL = smoothstep(0.14, 0.02, abs(crossU.sub(0.3)))
  const tireTrackR = smoothstep(0.14, 0.02, abs(crossU.sub(0.7)))
  const asphaltShade = float(0.78)
    .add(fineGrain.mul(0.16))
    .add(macroPatch.mul(0.14))
    .sub(tireTrackL.add(tireTrackR).mul(0.1).mul(trackFade).mul(float(1.0).sub(isInter)))
  const urbanCol = mix(color('#363b42'), color('#484d55'), fineGrain.mul(0.65).add(0.18)).mul(
    asphaltShade,
  )
  const ruralCol = mix(
    color('#9b8a6b'),
    color('#c1af8c'),
    fineGrain.mul(0.55).add(macroPatch.mul(0.45)),
  )

  let surfaceCol = mix(ruralCol, urbanCol, isUrban)

  const notInter = float(1.0).sub(isInter)
  const distFromStart = arcS
  const distFromEnd = roadLen.sub(arcS)

  const inCrossStart = zebraStart
    .mul(smoothstep(0.55, 0.85, distFromStart))
    .mul(smoothstep(3.45, 3.15, distFromStart))
  const inCrossEnd = zebraEnd
    .mul(smoothstep(0.55, 0.85, distFromEnd))
    .mul(smoothstep(3.45, 3.15, distFromEnd))
  const inCrosswalkZone = max(inCrossStart, inCrossEnd)

  const clearZone = smoothstep(clearStart, clearStart.add(0.6), distFromStart)
    .mul(smoothstep(clearEnd, clearEnd.add(0.6), distFromEnd))
    .mul(float(1.0).sub(inCrosswalkZone))

  const zebraAcross = smoothstep(
    0.22,
    0.28,
    fract(crossU.sub(0.5).mul(halfW.mul(2.15)).add(0.5)),
  ).mul(smoothstep(0.78, 0.72, fract(crossU.sub(0.5).mul(halfW.mul(2.15)).add(0.5))))
  const zebraSpan = smoothstep(0.08, 0.12, crossU).mul(smoothstep(0.92, 0.88, crossU))
  const zebraMask = inCrosswalkZone.mul(zebraAcross).mul(zebraSpan)

  const edgeLineW = float(0.2).div(halfW.mul(2.0).max(2.0))
  const leftEdge = smoothstep(edgeLineW, edgeLineW.mul(0.22), abs(crossU.sub(0.055)))
  const rightEdge = smoothstep(edgeLineW, edgeLineW.mul(0.22), abs(crossU.sub(0.945)))
  const edgeMask = max(leftEdge, rightEdge).mul(clearZone)

  const centerLineW = float(0.18).div(halfW.mul(2.0).max(2.0))
  const centerAcross = smoothstep(
    centerLineW.mul(1.25),
    centerLineW.mul(0.32),
    abs(crossU.sub(0.5)),
  )
  const dashPhase = fract(arcS.div(6.0))
  const dashAlong = smoothstep(0.03, 0.07, dashPhase).mul(smoothstep(0.46, 0.42, dashPhase))
  const centerMask = centerAcross.mul(dashAlong).mul(clearZone)

  const paintMask = clamp(max(zebraMask, max(edgeMask.mul(0.9), centerMask)), 0.0, 1.0)
    .mul(isUrban)
    .mul(notInter)
    .mul(float(1).sub(smoothstep(0.04, 0.47, fade)))
  const paintCol = color('#f1ede3').mul(mix(float(0.92), float(1.04), fineGrain))

  surfaceCol = mix(surfaceCol, paintCol, paintMask.mul(0.92))
  mat.colorNode = mix(surfaceCol, color('#b6ac98'), smoothstep(0.01, 0.86, fade))
  if (hasExtensions) {
    mat.transparent = true
    mat.opacityNode = float(1).sub(smoothstep(0.52, 1, fade))
  }

  const trackPolish = tireTrackL.add(tireTrackR).mul(notInter).mul(isUrban).mul(trackFade)
  const asphaltRough = float(0.86).sub(trackPolish.mul(0.11)).add(fineGrain.sub(0.5).mul(0.1))
  mat.roughnessNode = clamp(
    mix(mix(float(0.92), asphaltRough, isUrban), float(0.58), paintMask),
    0.3,
    1.0,
  )

  // The six grain samples are invisible past the existing 80 m bump fade.
  const slope = Fn(() => {
    const value = vec2(0).toVar()
    const depth = positionView.z.negate()
    If(depth.lessThan(80), () => {
      const p = positionWorld.xz
      const eps = 0.035
      const grain = (q: typeof p) =>
        mx_noise_float(q.mul(6))
          .mul(0.62)
          .add(mx_noise_float(q.mul(14)).mul(0.38))
      const h = grain(p)
      value.assign(
        vec2(grain(p.add(vec2(eps, 0))).sub(h), grain(p.add(vec2(0, eps))).sub(h))
          .mul(0.011 / eps)
          .mul(smoothstep(12, 80, depth).oneMinus())
          .mul(float(1).sub(paintMask.mul(0.6))),
      )
    })
    return value
  })()
  mat.normalNode = transformNormalToView(
    normalWorld.add(vec3(slope.x.negate(), 0.0, slope.y.negate())).normalize(),
  )
  return mat
}

export function createSidewalkMaterial(): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({
    roughness: 0.78,
    metalness: 0.02,
    side: DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })
  mat.name = 'terrain-procedural-roads-sidewalks'

  const uvCoord = uv()
  const fineNoise = mx_noise_float(positionWorld.xz.mul(11.0)).mul(0.5).add(0.5)
  const slabNoise = mx_noise_float(positionWorld.xz.mul(1.3)).mul(0.5).add(0.5)
  const jointPhase = fract(uvCoord.y.mul(0.45))
  const wrapMin = min(clamp(jointPhase, 0.0, 1.0), float(1.0).sub(clamp(jointPhase, 0.0, 1.0)))
  const slabJoint = smoothstep(0.035, 0.008, wrapMin)

  const curbBand = smoothstep(0.32, 0.2, uvCoord.x)
  const pavementCol = mix(
    color('#c6c1b4'),
    color('#d5d0c3'),
    fineNoise.mul(0.55).add(slabNoise.mul(0.3)),
  )
  const curbCol = mix(color('#d8d4c8'), color('#e2ded3'), fineNoise.mul(0.5))

  let col = mix(pavementCol, curbCol, curbBand)
  col = mix(col, col.mul(0.76), slabJoint.mul(float(1.0).sub(curbBand)).mul(0.75))
  mat.colorNode = col
  return mat
}
