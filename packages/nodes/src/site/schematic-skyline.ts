import { type BufferGeometry, Float32BufferAttribute } from 'three'
import { attribute, color, mix, smoothstep } from 'three/tsl'
import { MeshLambertNodeMaterial } from 'three/webgpu'

/** Triangles of the whole city, crowns included. */
const MAX_TRIANGLES = 12000
const CELL_M = 3.4
/** Roofs lower than this carry nothing. */
const TOWER_M = 45

/** Vertex data of the schematic city: eight corners a block, the four of its foot first. */
export type SchematicBlocks = {
  positions: number[]
  colors: number[]
  facade: number[]
  /** `aPlan`: metres from the middle of the block along its streets, metres up, height of the roof. */
  plan: number[]
  /** `aRise`: how far the Ultra look moves the corner, then what tells the building from others. */
  rise: number[]
  indices: number[]
}

export function blockIndices(base: number): number[] {
  const faces = [0, 1, 2, 3].flatMap((i) => {
    const a = base + i
    const b = base + ((i + 1) % 4)
    return [a, b, b + 4, a, b + 4, a + 4]
  })
  return [...faces, base + 4, base + 5, base + 6, base + 4, base + 6, base + 7]
}

/** Half-extents `w` and `l`, from `foot` up to `heightM` above the ground. */
export function writePlan(
  { plan, rise }: Pick<SchematicBlocks, 'plan' | 'rise'>,
  base: number,
  block: { w: number; l: number; foot: number; heightM: number; seed: number },
) {
  const { w, l, foot, heightM, seed } = block
  for (let i = 0; i < 8; i++) {
    const at = (base + i) * 4
    plan[at] = i % 4 < 2 ? -w : w
    plan[at + 1] = i % 4 === 1 || i % 4 === 2 ? l : -l
    plan[at + 2] = i < 4 ? foot : heightM
    plan[at + 3] = heightM
    rise[at] = rise[at + 1] = rise[at + 2] = 0
    rise[at + 3] = seed
  }
}

/**
 * A lantern on each tower, and a mast on the tallest, so the skyline does not end in a row of flat
 * boxes. They lie folded into one point of the roof, where they draw nothing: only the Ultra look
 * moves them out (`aRise`). The tallest come first if the budget runs out.
 */
export function addCrowns(blocks: SchematicBlocks): void {
  const { positions, colors, facade, plan, rise, indices } = blocks
  const count = positions.length / 24
  const towers = Array.from({ length: count }, (_, slot) => slot * 8)
    .filter((base) => plan[(base + 4) * 4 + 3]! > TOWER_M)
    .sort((a, b) => plan[(b + 4) * 4 + 3]! - plan[(a + 4) * 4 + 3]!)
  for (const base of towers) {
    const corner = (i: number) => positions.slice((base + 4 + i) * 3, (base + 5 + i) * 3)
    const [c0, c1, c2, c3] = [corner(0), corner(1), corner(2), corner(3)] as [
      number[],
      number[],
      number[],
      number[],
    ]
    const [w, l] = [plan[(base + 6) * 4]!, plan[(base + 6) * 4 + 1]!]
    const heightM = plan[(base + 4) * 4 + 3]!
    const seed = rise[base * 4 + 3]!
    const middle = [(c0[0]! + c2[0]!) / 2, c0[1]!, (c0[2]! + c2[2]!) / 2]
    const across = [(c3[0]! - c0[0]!) / (2 * w), (c3[2]! - c0[2]!) / (2 * w)]
    const along = [(c1[0]! - c0[0]!) / (2 * l), (c1[2]! - c0[2]!) / (2 * l)]
    const pick = (n: number) => (seed * n) % 1

    /** A box from `from` to `to` above the roof, `top` times as wide at its head. */
    const add = (halfW: number, halfL: number, from: number, to: number, top = 1, shift = 0) => {
      if (indices.length / 3 + 10 > MAX_TRIANGLES) return
      const first = positions.length / 3
      writePlan(blocks, first, { w: halfW, l: halfL, foot: heightM + from, heightM, seed })
      for (let i = 0; i < 8; i++) {
        const at = (first + i) * 4
        const taper = i < 4 ? 1 : top
        const u = plan[at]! * taper + shift
        const v = plan[at + 1]! * taper
        const y = i < 4 ? from : to
        plan[at + 2] = heightM + y
        rise[at] = u * across[0]! + v * along[0]!
        rise[at + 1] = y
        rise[at + 2] = u * across[1]! + v * along[1]!
        positions.push(...middle)
        colors.push(...colors.slice((base + i) * 3, (base + i) * 3 + 3))
        facade.push(
          (i % 4 >= 2 ? (2 * halfW) / CELL_M : 0) +
            (i % 4 === 1 || i % 4 === 2 ? (2 * halfL) / CELL_M : 0),
          (to - y) / CELL_M,
          0,
        )
      }
      indices.push(...blockIndices(first))
    }

    // Half of the lanterns stand to one side, as a stair or a lift core does.
    const inset = 0.5 + 0.28 * pick(17.3)
    const lantern = 5 + heightM * (0.04 + 0.06 * pick(41.9))
    const shift = pick(7.7) < 0.5 ? 0 : (1 - inset) * w * 0.8
    add(w * inset, l * (0.55 + 0.25 * pick(29.1)), 0, lantern, 1, shift)
    if (heightM > 84)
      add(1.3, 1.3, lantern, lantern + heightM * (0.16 + 0.14 * pick(53.3)), 0.2, shift)
  }
}

export function setSchematicAttributes(geometry: BufferGeometry, blocks: SchematicBlocks): void {
  geometry.setAttribute('position', new Float32BufferAttribute(blocks.positions, 3))
  geometry.setAttribute('color', new Float32BufferAttribute(blocks.colors, 3))
  geometry.setAttribute('aFacade', new Float32BufferAttribute(blocks.facade, 3))
  geometry.setAttribute('aPlan', new Float32BufferAttribute(blocks.plan, 4))
  geometry.setAttribute('aRise', new Float32BufferAttribute(blocks.rise, 4))
  geometry.setIndex(blocks.indices)
}

export function createSchematicMaterial() {
  // Flat shading derives a face normal from the triangle. Eight shared
  // corners per block suffice. Scene fog lights the horizon consistently.
  const material = new MeshLambertNodeMaterial({ vertexColors: true, flatShading: true })
  // Fade the last rows of windows by both physical distance and pixel
  // coverage. Roof vertices share storey zero, outside the glazing band.
  const bay = attribute('aFacade', 'vec3')
  const cell = bay.xy.fract().sub(0.5).abs()
  const footprint = bay.xy.fwidth()
  const visible = smoothstep(0.16, 0.55, footprint.x.max(footprint.y)).oneMinus().mul(bay.z)
  const pane = smoothstep(0.14, 0.24, cell.x)
    .oneMinus()
    .mul(smoothstep(0.18, 0.3, cell.y).oneMinus())
  material.colorNode = mix(color('#ffffff'), color('#586675'), visible.mul(pane))
  material.userData.noRooms = true
  return material
}
