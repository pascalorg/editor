export type ExpAbFlags = {
  /** Master visual ablation toggle (`?expVisual=1`). */
  visual: boolean
  /** Enables view-space GTAO bent-normal SH evaluation (`?expVisual=1` or `?expBentNormal=1`). */
  bentNormal: boolean
  /** Enables screen-space short sun contact shadows (`?expVisual=1` or `?expContactShadows=1`). */
  contactShadows: boolean
  /** Master performance/VRAM ablation toggle (`?expPerf=1`). */
  perf: boolean
  /** Bounded LRU layer cap on the room PMREM array (`?pmremCap=N`, or `6` under `?expPerf=1`). */
  pmremCap: number | null
  /** Enables per-caster dirty shadow bounds on distance-bounded shadow lights (`?expPerf=1` or `?expLocalShadows=1`). */
  localShadowCache: boolean
}

const DEFAULT_FLAGS: ExpAbFlags = {
  visual: false,
  bentNormal: false,
  contactShadows: false,
  perf: false,
  pmremCap: null,
  localShadowCache: false,
}

let testOverride: Partial<ExpAbFlags> | null = null

function parseBoolParam(params: URLSearchParams, key: string): boolean {
  const raw = params.get(key)
  return raw === '1' || raw === 'true'
}

/** Reads opt-in A/B experiment flags from `window.location.search`; all default off. */
export function readExpAbFlags(): ExpAbFlags {
  if (testOverride) {
    return {
      ...DEFAULT_FLAGS,
      ...testOverride,
    }
  }
  if (typeof window === 'undefined' || !window.location?.search) {
    return { ...DEFAULT_FLAGS }
  }
  const params = new URLSearchParams(window.location.search)
  const visual = parseBoolParam(params, 'expVisual')
  const perf = parseBoolParam(params, 'expPerf')
  const capRaw = params.get('pmremCap')
  let pmremCap: number | null = perf ? 6 : null
  if (capRaw !== null) {
    const parsed = Number.parseInt(capRaw, 10)
    if (Number.isFinite(parsed) && parsed >= 1) pmremCap = parsed
  }
  return {
    visual,
    bentNormal: visual || parseBoolParam(params, 'expBentNormal'),
    contactShadows: visual || parseBoolParam(params, 'expContactShadows'),
    perf,
    pmremCap,
    localShadowCache: perf || parseBoolParam(params, 'expLocalShadows'),
  }
}

/** Test hook to deterministically enable/disable A/B experiment flags in Bun unit specs. */
export function setExpAbFlagsForTests(override: Partial<ExpAbFlags> | null): void {
  testOverride = override ? { ...override } : null
}

const DEFAULT_PMREM_CAP = 8

/**
 * Resolves the bounded LRU layer cap on the room PMREM array (`?pmremCap=N`, `?pmremCap=0|off|none`
 * for uncapped, `6` under `?expPerf=1`, otherwise default `8`).
 */
export function resolvePmremCap(): number | null {
  if (testOverride && 'pmremCap' in testOverride) {
    return testOverride.pmremCap ?? null
  }
  if (typeof window !== 'undefined' && window.location?.search) {
    const params = new URLSearchParams(window.location.search)
    const capRaw = params.get('pmremCap')
    if (capRaw !== null) {
      const normalized = capRaw.trim().toLowerCase()
      if (normalized === '0' || normalized === 'off' || normalized === 'none') return null
      const parsed = Number.parseInt(capRaw, 10)
      if (Number.isFinite(parsed) && parsed >= 1) return parsed
    }
    if (parseBoolParam(params, 'expPerf')) return 6
  }
  return DEFAULT_PMREM_CAP
}
