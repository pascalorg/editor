import { z } from 'zod'
import {
  ELEMENT_BASE_KINDS,
  type ElementBaseKinds,
  elementBaseKind,
  nativeKindFor,
} from './element-base-kinds'
import {
  ELEMENT_CLASS_NAMES,
  type ElementClassName,
  FREE_ELEMENT_CLASS_SET,
  FREE_ELEMENT_CLASSES,
  type FreeElementClass,
  HELD_OR_PROXY_CLASSES,
  isElementIn,
} from './element-class-names'
import type { ElementTypeNode } from './nodes/element'

export {
  FREE_ELEMENT_CLASSES,
  type FreeElementClass,
  HELD_ELEMENT_CLASSES,
  isElementIn,
  isElementNode,
  isGeneralElement,
} from './element-class-names'

/** Closed IFC4 element vocabulary, including commonly used IFC4.3 additions. */
export const ELEMENT_CLASSES = {
  beam: { ifcClass: 'IfcBeam', label: 'Beam' },
  'building-element-proxy': {
    ifcClass: 'IfcBuildingElementProxy',
    label: 'Building element proxy',
  },
  chimney: { ifcClass: 'IfcChimney', label: 'Chimney' },
  column: { ifcClass: 'IfcColumn', label: 'Column' },
  covering: { ifcClass: 'IfcCovering', label: 'Covering' },
  'curtain-wall': { ifcClass: 'IfcCurtainWall', label: 'Curtain wall' },
  door: { ifcClass: 'IfcDoor', label: 'Door' },
  footing: { ifcClass: 'IfcFooting', label: 'Footing' },
  member: { ifcClass: 'IfcMember', label: 'Member' },
  pile: { ifcClass: 'IfcPile', label: 'Pile' },
  plate: { ifcClass: 'IfcPlate', label: 'Plate' },
  railing: { ifcClass: 'IfcRailing', label: 'Railing' },
  ramp: { ifcClass: 'IfcRamp', label: 'Ramp' },
  'ramp-flight': { ifcClass: 'IfcRampFlight', label: 'Ramp flight' },
  roof: { ifcClass: 'IfcRoof', label: 'Roof' },
  'shading-device': { ifcClass: 'IfcShadingDevice', label: 'Shading device' },
  slab: { ifcClass: 'IfcSlab', label: 'Slab' },
  stair: { ifcClass: 'IfcStair', label: 'Stair' },
  'stair-flight': { ifcClass: 'IfcStairFlight', label: 'Stair flight' },
  wall: { ifcClass: 'IfcWall', label: 'Wall' },
  window: { ifcClass: 'IfcWindow', label: 'Window' },
  bearing: { ifcClass: 'IfcBearing', label: 'Bearing' },
  'deep-foundation': { ifcClass: 'IfcDeepFoundation', label: 'Deep foundation' },
  'building-element-part': { ifcClass: 'IfcBuildingElementPart', label: 'Building element part' },
  'discrete-accessory': { ifcClass: 'IfcDiscreteAccessory', label: 'Discrete accessory' },
  assembly: { ifcClass: 'IfcElementAssembly', label: 'Assembly' },
  fastener: { ifcClass: 'IfcFastener', label: 'Fastener' },
  'mechanical-fastener': { ifcClass: 'IfcMechanicalFastener', label: 'Mechanical fastener' },
  'opening-element': { ifcClass: 'IfcOpeningElement', label: 'Opening element' },
  'reinforcing-bar': { ifcClass: 'IfcReinforcingBar', label: 'Reinforcing bar' },
  'reinforcing-mesh': { ifcClass: 'IfcReinforcingMesh', label: 'Reinforcing mesh' },
  tendon: { ifcClass: 'IfcTendon', label: 'Tendon' },
  'tendon-anchor': { ifcClass: 'IfcTendonAnchor', label: 'Tendon anchor' },
  'vibration-isolator': { ifcClass: 'IfcVibrationIsolator', label: 'Vibration isolator' },
  'furnishing-element': { ifcClass: 'IfcFurnishingElement', label: 'Furnishing element' },
  furniture: { ifcClass: 'IfcFurniture', label: 'Furniture' },
  'system-furniture-element': {
    ifcClass: 'IfcSystemFurnitureElement',
    label: 'System furniture element',
  },
  'transport-element': { ifcClass: 'IfcTransportElement', label: 'Transport element' },
  'geographic-element': { ifcClass: 'IfcGeographicElement', label: 'Geographic element' },
  'civil-element': { ifcClass: 'IfcCivilElement', label: 'Civil element' },
  'air-terminal': { ifcClass: 'IfcAirTerminal', label: 'Air terminal' },
  'air-terminal-box': { ifcClass: 'IfcAirTerminalBox', label: 'Air terminal box' },
  'air-to-air-heat-recovery': {
    ifcClass: 'IfcAirToAirHeatRecovery',
    label: 'Air to air heat recovery',
  },
  boiler: { ifcClass: 'IfcBoiler', label: 'Boiler' },
  burner: { ifcClass: 'IfcBurner', label: 'Burner' },
  chiller: { ifcClass: 'IfcChiller', label: 'Chiller' },
  coil: { ifcClass: 'IfcCoil', label: 'Coil' },
  compressor: { ifcClass: 'IfcCompressor', label: 'Compressor' },
  condenser: { ifcClass: 'IfcCondenser', label: 'Condenser' },
  'cooled-beam': { ifcClass: 'IfcCooledBeam', label: 'Cooled beam' },
  'cooling-tower': { ifcClass: 'IfcCoolingTower', label: 'Cooling tower' },
  damper: { ifcClass: 'IfcDamper', label: 'Damper' },
  'duct-fitting': { ifcClass: 'IfcDuctFitting', label: 'Duct fitting' },
  'duct-segment': { ifcClass: 'IfcDuctSegment', label: 'Duct segment' },
  'duct-silencer': { ifcClass: 'IfcDuctSilencer', label: 'Duct silencer' },
  engine: { ifcClass: 'IfcEngine', label: 'Engine' },
  'evaporative-cooler': { ifcClass: 'IfcEvaporativeCooler', label: 'Evaporative cooler' },
  evaporator: { ifcClass: 'IfcEvaporator', label: 'Evaporator' },
  fan: { ifcClass: 'IfcFan', label: 'Fan' },
  filter: { ifcClass: 'IfcFilter', label: 'Filter' },
  'flow-meter': { ifcClass: 'IfcFlowMeter', label: 'Flow meter' },
  'heat-exchanger': { ifcClass: 'IfcHeatExchanger', label: 'Heat exchanger' },
  humidifier: { ifcClass: 'IfcHumidifier', label: 'Humidifier' },
  'pipe-fitting': { ifcClass: 'IfcPipeFitting', label: 'Pipe fitting' },
  'pipe-segment': { ifcClass: 'IfcPipeSegment', label: 'Pipe segment' },
  pump: { ifcClass: 'IfcPump', label: 'Pump' },
  'space-heater': { ifcClass: 'IfcSpaceHeater', label: 'Space heater' },
  tank: { ifcClass: 'IfcTank', label: 'Tank' },
  'tube-bundle': { ifcClass: 'IfcTubeBundle', label: 'Tube bundle' },
  'unitary-equipment': { ifcClass: 'IfcUnitaryEquipment', label: 'Unitary equipment' },
  valve: { ifcClass: 'IfcValve', label: 'Valve' },
  'fire-suppression-terminal': {
    ifcClass: 'IfcFireSuppressionTerminal',
    label: 'Fire suppression terminal',
  },
  interceptor: { ifcClass: 'IfcInterceptor', label: 'Interceptor' },
  'sanitary-terminal': { ifcClass: 'IfcSanitaryTerminal', label: 'Sanitary terminal' },
  'stack-terminal': { ifcClass: 'IfcStackTerminal', label: 'Stack terminal' },
  'waste-terminal': { ifcClass: 'IfcWasteTerminal', label: 'Waste terminal' },
  'medical-device': { ifcClass: 'IfcMedicalDevice', label: 'Medical device' },
  'audio-visual-appliance': {
    ifcClass: 'IfcAudioVisualAppliance',
    label: 'Audio visual appliance',
  },
  'cable-carrier-fitting': { ifcClass: 'IfcCableCarrierFitting', label: 'Cable carrier fitting' },
  'cable-carrier-segment': { ifcClass: 'IfcCableCarrierSegment', label: 'Cable carrier segment' },
  'cable-fitting': { ifcClass: 'IfcCableFitting', label: 'Cable fitting' },
  'cable-segment': { ifcClass: 'IfcCableSegment', label: 'Cable segment' },
  'communications-appliance': {
    ifcClass: 'IfcCommunicationsAppliance',
    label: 'Communications appliance',
  },
  'electric-appliance': { ifcClass: 'IfcElectricAppliance', label: 'Electric appliance' },
  'electric-distribution-board': {
    ifcClass: 'IfcElectricDistributionBoard',
    label: 'Electric distribution board',
  },
  'electric-flow-storage-device': {
    ifcClass: 'IfcElectricFlowStorageDevice',
    label: 'Electric flow storage device',
  },
  'electric-generator': { ifcClass: 'IfcElectricGenerator', label: 'Electric generator' },
  'electric-motor': { ifcClass: 'IfcElectricMotor', label: 'Electric motor' },
  'electric-time-control': { ifcClass: 'IfcElectricTimeControl', label: 'Electric time control' },
  'junction-box': { ifcClass: 'IfcJunctionBox', label: 'Junction box' },
  lamp: { ifcClass: 'IfcLamp', label: 'Lamp' },
  'light-fixture': { ifcClass: 'IfcLightFixture', label: 'Light fixture' },
  'motor-connection': { ifcClass: 'IfcMotorConnection', label: 'Motor connection' },
  outlet: { ifcClass: 'IfcOutlet', label: 'Outlet' },
  'protective-device': { ifcClass: 'IfcProtectiveDevice', label: 'Protective device' },
  'solar-device': { ifcClass: 'IfcSolarDevice', label: 'Solar device' },
  'switching-device': { ifcClass: 'IfcSwitchingDevice', label: 'Switching device' },
  transformer: { ifcClass: 'IfcTransformer', label: 'Transformer' },
  'flow-storage-device': { ifcClass: 'IfcFlowStorageDevice', label: 'Flow storage device' },
  actuator: { ifcClass: 'IfcActuator', label: 'Actuator' },
  alarm: { ifcClass: 'IfcAlarm', label: 'Alarm' },
  controller: { ifcClass: 'IfcController', label: 'Controller' },
  'flow-instrument': { ifcClass: 'IfcFlowInstrument', label: 'Flow instrument' },
  sensor: { ifcClass: 'IfcSensor', label: 'Sensor' },
  'unitary-control-element': {
    ifcClass: 'IfcUnitaryControlElement',
    label: 'Unitary control element',
  },
  'protective-device-tripping-unit': {
    ifcClass: 'IfcProtectiveDeviceTrippingUnit',
    label: 'Protective device tripping unit',
  },
  'distribution-chamber-element': {
    ifcClass: 'IfcDistributionChamberElement',
    label: 'Distribution chamber element',
  },
  'distribution-control-element': {
    ifcClass: 'IfcDistributionControlElement',
    label: 'Distribution control element',
  },
  'distribution-flow-element': {
    ifcClass: 'IfcDistributionFlowElement',
    label: 'Distribution flow element',
  },
  'energy-conversion-device': {
    ifcClass: 'IfcEnergyConversionDevice',
    label: 'Energy conversion device',
  },
  'flow-controller': { ifcClass: 'IfcFlowController', label: 'Flow controller' },
  'flow-fitting': { ifcClass: 'IfcFlowFitting', label: 'Flow fitting' },
  'flow-moving-device': { ifcClass: 'IfcFlowMovingDevice', label: 'Flow moving device' },
  'flow-segment': { ifcClass: 'IfcFlowSegment', label: 'Flow segment' },
  'flow-terminal': { ifcClass: 'IfcFlowTerminal', label: 'Flow terminal' },
  'flow-treatment-device': { ifcClass: 'IfcFlowTreatmentDevice', label: 'Flow treatment device' },
  course: { ifcClass: 'IfcCourse', label: 'Course' },
  'earthworks-cut': { ifcClass: 'IfcEarthworksCut', label: 'Earthworks cut' },
  'earthworks-fill': { ifcClass: 'IfcEarthworksFill', label: 'Earthworks fill' },
  kerb: { ifcClass: 'IfcKerb', label: 'Kerb' },
  pavement: { ifcClass: 'IfcPavement', label: 'Pavement' },
  sign: { ifcClass: 'IfcSign', label: 'Sign' },
  signal: { ifcClass: 'IfcSignal', label: 'Signal' },
  vehicle: { ifcClass: 'IfcVehicle', label: 'Vehicle' },
  'mobile-telecommunications-appliance': {
    ifcClass: 'IfcMobileTelecommunicationsAppliance',
    label: 'Mobile telecommunications appliance',
  },
  'liquid-terminal': { ifcClass: 'IfcLiquidTerminal', label: 'Liquid terminal' },
} as const satisfies Record<ElementClassName, { ifcClass: string; label: string }>

export const BimClass = z.enum(ELEMENT_CLASS_NAMES)
export type BimClass = z.infer<typeof BimClass>

export const HeldOrProxyClass = z.enum(HELD_OR_PROXY_CLASSES)
export type HeldOrProxyClass = z.infer<typeof HeldOrProxyClass>

export function elementTypeFor(bimClass: BimClass): import('./nodes/element').ElementLike['type']
export function elementTypeFor(
  bimClass: BimClass,
  recipeId: string | undefined,
  kinds: ElementBaseKinds,
): string
export function elementTypeFor(
  bimClass: BimClass,
  recipeId?: string,
  kinds = ELEMENT_BASE_KINDS,
): string {
  if (recipeId !== undefined) return nativeKindFor(bimClass, recipeId, kinds)
  if (elementBaseKind(bimClass, kinds)) return bimClass
  return FREE_ELEMENT_CLASS_SET.has(bimClass) ? (bimClass as FreeElementClass) : 'element'
}

export function bimClassOf(
  node: { type: string; bimClass?: BimClass },
  kinds: ElementBaseKinds = ELEMENT_BASE_KINDS,
): BimClass {
  const entry = elementBaseKind(node.type, kinds)
  if (entry) {
    const variant = entry.classVariant
    return variant && (node as Record<string, unknown>)[variant.field] === variant.value
      ? variant.bimClass
      : entry.bimClass
  }
  return FREE_ELEMENT_CLASS_SET.has(node.type) ? (node.type as FreeElementClass) : node.bimClass!
}

const ELEMENT_TYPE_KIND = 'element-type'

/** Stored type definitions and occurrences share the versioned element boundary. */
export function elementRole(node: { type?: unknown }, kinds = ELEMENT_BASE_KINDS) {
  if (node.type === ELEMENT_TYPE_KIND) return 'definition'
  if (isElementIn(node, kinds)) return 'occurrence'
  return undefined
}

export function isElementType(
  node: { type?: unknown } | null | undefined,
): node is ElementTypeNode {
  return node?.type === ELEMENT_TYPE_KIND
}

/** Element roots are independent of plugin registration. */
export const ELEMENT_ROOT_KINDS: ReadonlySet<string> = new Set([
  'element',
  ELEMENT_TYPE_KIND,
  ...FREE_ELEMENT_CLASSES,
])
export const ELEMENT_RELATION_KINDS = new Set([
  ...ELEMENT_ROOT_KINDS,
  ...Object.keys(ELEMENT_BASE_KINDS),
])
