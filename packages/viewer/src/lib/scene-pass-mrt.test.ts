import { expect, test } from 'bun:test'
import { MaterialBlending, NoBlending, PerspectiveCamera, Scene, UnsignedByteType } from 'three'
import { diffuseColor, normalView, output, pass, velocity } from 'three/tsl'
import { configureViewportMrt, sceneLightingMask, scenePassMrt } from './scene-pass-mrt'
import { packNormalToRGB } from './tsl-compat'

test('the scene pass blends its material attachments as it does its colour', () => {
  const target = scenePassMrt({
    output,
    diffuseColor,
    normal: packNormalToRGB(normalView),
    lighting: sceneLightingMask(),
  })
  // A bare mrt() overwrites every attachment but `output` whatever a draw's alpha: a transparent
  // sprite then stamps its whole quad into the normals the ink reads.
  for (const name of ['output', 'diffuseColor', 'normal', 'lighting']) {
    expect(target.getBlendMode(name).blending).toBe(MaterialBlending)
  }
  expect(target.getBlendMode('depth').blending).toBe(NoBlending)
})

test.each([
  { bloomEnabled: false, temporalAA: false },
  { bloomEnabled: false, temporalAA: true },
  { bloomEnabled: true, temporalAA: true },
])('viewport attachments with %o', ({ bloomEnabled, temporalAA }) => {
  const scenePass = pass(new Scene(), new PerspectiveCamera())
  try {
    const normal = configureViewportMrt(scenePass, { bloomEnabled, temporalAA })
    const mrt = scenePass.getMRT()!
    expect(normal.value.type).toBe(UnsignedByteType)
    expect(mrt.getBlendMode('normal').blending).toBe(MaterialBlending)
    expect(mrt.has('velocity')).toBe(temporalAA)
    if (temporalAA) {
      expect(mrt.get('velocity')).toBe(velocity)
      scenePass.getTextureNode('velocity')
    }
    expect(mrt.has('lighting')).toBe(bloomEnabled)
    const mask = scenePass.renderTarget.textures.find((texture) => texture.name === 'lighting')
    if (bloomEnabled) {
      expect(mask?.type).toBe(UnsignedByteType)
      expect(mrt.getBlendMode('lighting').blending).toBe(MaterialBlending)
    } else {
      expect(mask).toBeUndefined()
    }
  } finally {
    scenePass.dispose()
  }
})
