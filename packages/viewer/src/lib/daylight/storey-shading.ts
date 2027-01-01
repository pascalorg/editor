import { bool, float, If, int, Loop, normalWorldGeometry, select, vec4 } from 'three/tsl'
import { storeyBlendNode } from './storey-blends'

type N = any

/** The room table as a shader reads it. */
type RoomTable = {
  /** Texels per room header. */
  stride: number
  texel(index: N): N
  /** [threshold, entry offset, explode offset, flags] of a level, by its index in the table. */
  level(index: N): N
}

/** What a surface takes of the light of the storey above or below its room, up an open volume. */
export class StoreyShading {
  private readonly blends = new WeakMap<object, N>()

  constructor(private readonly table: RoomTable) {}

  /**
   * [room, share]: the storey that the surface being shaded is open to, among the links that the
   * room's header tells of. Held for `across`.
   */
  blend(room: N, links: N, level: N, facing: N = normalWorldGeometry, probe: N = room): N {
    const { texel, stride, level: levelAt } = this.table
    const blend = storeyBlendNode({
      read: texel,
      room,
      links,
      facing,
      level,
      levelOf: (other) => levelAt(texel(other.mul(stride).add(2)).z),
    }).toVar()
    this.blends.set(probe, blend).set(room, blend)
    return blend
  }

  /**
   * What `visit` makes of the light of the room a surface is in and, up an open volume, of the
   * storey next to it, by their shares. It is emitted once and runs a second time only there.
   */
  across(room: N, visit: (room: N, share: N, beside: N) => void) {
    const blend = this.blends.get(room)
    if (!blend) return visit(room, float(1), bool(false))
    const share = blend.y.toVar()
    const other = int(blend.x).toVar()
    const end = select(share.greaterThan(0), int(2), int(1))
    Loop({ start: int(0), end, type: 'int', condition: '<' }, ({ i }: N) => {
      // Held at once: a loop inside `visit` counts with the same name.
      const beside = i.equal(1).toVar()
      visit(
        select(beside, other, int(room)).toVar(),
        select(beside, share, share.oneMinus()).toVar(),
        beside,
      )
    })
  }

  /** `across` for what reads the header of the room too. */
  headersAcross(
    { room, header }: { room: N; header: readonly N[] },
    visit: (header: N[], room: N, share: N, beside: N) => void,
  ) {
    const { texel, stride, level } = this.table
    const held = header.map(() => vec4(0).toVar())
    // The texels are only there once the room is, and only for one.
    If(int(room).greaterThanEqual(0), () => {
      header.forEach((value, i) => {
        held[i]!.assign(value)
      })
    })
    this.across(room, (at, share, beside) => {
      If(beside, () => {
        const base = int(at).mul(stride)
        for (let i = 0; i < 4; i++) held[i]!.assign(texel(base.add(i)))
        held[4]!.assign(level(held[2]!.z))
      })
      visit(held, at, share, beside)
    })
  }
}
