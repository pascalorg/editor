import { expect, test } from 'bun:test'
import { BEAM_MATERIAL_LIBRARY_REFS, type BeamNode, createBeam } from '@pascal-app/core'
import { beamDefinition } from './definition'
import { buildPlainBeamGeometry } from './plain-geometry'

const FINISH = 'library:wood-finewood27'
const beam = createBeam({ start: [0, 0], end: [4, 0], preset: '6x8' })
const build = (node: BeamNode) =>
  buildPlainBeamGeometry({
    node,
    deps: { top: 2.7 },
    detail: 'full',
    depsVersion: 1,
    previewGeneration: 0,
  } as Parameters<typeof buildPlainBeamGeometry>[0])

test('a painted beam draws its finish over the default of what it is made of', () => {
  const bare = build(beam)
  const painted = build({ ...beam, slots: { body: FINISH } })
  const defaultRef = BEAM_MATERIAL_LIBRARY_REFS[beam.material]
  expect(bare.materialSlots[0]).toMatchObject({ slotId: 'body', defaultRef })
  expect(bare.materialSlots[0]?.materialRef).toBeUndefined()
  expect(painted.materialSlots[0]).toMatchObject({ defaultRef, materialRef: FINISH })
  // paint changes no shape
  expect(painted.geometryHash).toBe(bare.geometryHash)
})

test('its body is a slot the paint tool finds, paints and erases', () => {
  const { slots, paint } = beamDefinition.capabilities
  expect(slots?.(beam)).toMatchObject([
    { slotId: 'body', default: BEAM_MATERIAL_LIBRARY_REFS[beam.material] },
  ])
  const role = paint?.resolveRole({
    node: beam,
    hitObject: { userData: { slotId: 'body' } },
  } as never)
  expect(role).toBe('body')
  const patch = paint?.buildPatch({
    node: beam,
    role: 'body',
    material: undefined,
    materialPreset: FINISH,
  } as never)
  expect(patch).toMatchObject({ slots: { body: FINISH } })
})
