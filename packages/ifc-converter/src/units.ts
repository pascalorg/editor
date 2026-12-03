import * as WebIFC from 'web-ifc'

export type IfcUnitType = 'LENGTHUNIT' | 'AREAUNIT' | 'VOLUMEUNIT' | 'PLANEANGLEUNIT'

const SI_UNITS: Record<IfcUnitType, { names: string[]; power: number }> = {
  LENGTHUNIT: { names: ['METRE', 'METER'], power: 1 },
  AREAUNIT: { names: ['SQUARE_METRE', 'SQUARE_METER'], power: 2 },
  VOLUMEUNIT: { names: ['CUBIC_METRE', 'CUBIC_METER'], power: 3 },
  PLANEANGLEUNIT: { names: ['RADIAN'], power: 1 },
}

const PREFIX_FACTORS: Record<string, number> = {
  EXA: 1e18,
  PETA: 1e15,
  TERA: 1e12,
  GIGA: 1e9,
  MEGA: 1e6,
  KILO: 1e3,
  HECTO: 1e2,
  DECA: 1e1,
  DECI: 1e-1,
  CENTI: 1e-2,
  MILLI: 1e-3,
  MICRO: 1e-6,
  NANO: 1e-9,
  PICO: 1e-12,
  FEMTO: 1e-15,
  ATTO: 1e-18,
}

/**
 * SI factor of one IfcNamedUnit (an IfcSIUnit or IfcConversionBasedUnit), or null when it is not a
 * unit of a type this converter scales.
 */
export function namedUnitFactor(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  unitId: number,
  depth = 0,
): number | null {
  try {
    const unit = ifcApi.GetLine(modelID, unitId)
    const unitType = unit?.UnitType?.value as IfcUnitType | undefined
    const si = unitType ? SI_UNITS[unitType] : undefined
    if (!si) return null
    const name = unit.Name?.value
    if (si.names.includes(name)) {
      const prefix = unit.Prefix?.value as string | undefined
      return prefix ? (PREFIX_FACTORS[prefix] ?? 1) ** si.power : 1
    }
    if (unitType === 'LENGTHUNIT' && (name === 'FOOT' || name === 'FEET')) return 0.3048
    if (unitType === 'LENGTHUNIT' && name === 'INCH') return 0.0254
    if (unit.ConversionFactor?.value) {
      const factor = ifcApi.GetLine(modelID, unit.ConversionFactor.value)
      const value = factor?.ValueComponent?.value
      if (typeof value === 'number' && value) {
        const component = factor.UnitComponent?.value
        const base =
          typeof component === 'number' && depth < 4
            ? namedUnitFactor(ifcApi, modelID, component, depth + 1)
            : null
        return value * (base ?? 1)
      }
    }
  } catch {
    // not a readable unit
  }
  return null
}

/**
 * Unit types the project assigns in something other than their SI unit: a prefixed
 * IfcSIUnit (kilogram excepted, the SI unit of mass), a conversion-based unit, or a
 * derived unit. A value of such a type is not in the unit a reader assumes when the
 * file it lands in declares none.
 */
export function nonSiUnitTypes(ifcApi: WebIFC.IfcAPI, modelID: number): Set<string> {
  const types = new Set<string>()
  try {
    const projects = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCPROJECT)
    if (projects.size() === 0) return types
    const project = ifcApi.GetLine(modelID, projects.get(0))
    if (!project.UnitsInContext?.value) return types
    const assignment = ifcApi.GetLine(modelID, project.UnitsInContext.value)
    for (const unitRef of assignment.Units ?? []) {
      const unit = ifcApi.GetLine(modelID, unitRef.value)
      const unitType = unit?.UnitType?.value
      if (typeof unitType !== 'string') continue
      const prefix = unit.Prefix?.value
      const siBase =
        ifcApi.GetLineType(modelID, unitRef.value) === WebIFC.IFCSIUNIT &&
        (unit.Name?.value === 'GRAM' ? prefix === 'KILO' : !prefix)
      if (!siBase) types.add(unitType)
    }
  } catch {
    // no readable assignment
  }
  return types
}

/**
 * SI factor of the project's unit of one type, or null when the project does not assign one.
 * Area and volume units are assigned independently of the length unit (millimetres with square
 * metres is the usual Revit export), so a quantity has to be scaled by its own unit.
 */
export function getUnitFactor(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  unitType: IfcUnitType,
): number | null {
  try {
    const projects = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCPROJECT)
    if (projects.size() === 0) return null
    const project = ifcApi.GetLine(modelID, projects.get(0))
    if (!project.UnitsInContext?.value) return null
    const assignment = ifcApi.GetLine(modelID, project.UnitsInContext.value)
    for (const unitRef of assignment.Units ?? []) {
      const unit = ifcApi.GetLine(modelID, unitRef.value)
      if (unit?.UnitType?.value !== unitType) continue
      const factor = namedUnitFactor(ifcApi, modelID, unitRef.value)
      if (factor !== null) return factor
    }
  } catch {
    // fall through
  }
  return null
}
