import { ELEMENT_BASE_KINDS, elementBaseKind, isNativeConstruction } from './element-base-kinds'
import type { ElementLike, StructuralNode } from './nodes/element'

/** Schema-free vocabulary shared by validation and runtime consumers. */
export const ELEMENT_CLASS_NAMES = [
  'beam',
  'building-element-proxy',
  'chimney',
  'column',
  'covering',
  'curtain-wall',
  'door',
  'footing',
  'member',
  'pile',
  'plate',
  'railing',
  'ramp',
  'ramp-flight',
  'roof',
  'shading-device',
  'slab',
  'stair',
  'stair-flight',
  'wall',
  'window',
  'bearing',
  'deep-foundation',
  'building-element-part',
  'discrete-accessory',
  'assembly',
  'fastener',
  'mechanical-fastener',
  'opening-element',
  'reinforcing-bar',
  'reinforcing-mesh',
  'tendon',
  'tendon-anchor',
  'vibration-isolator',
  'furnishing-element',
  'furniture',
  'system-furniture-element',
  'transport-element',
  'geographic-element',
  'civil-element',
  'air-terminal',
  'air-terminal-box',
  'air-to-air-heat-recovery',
  'boiler',
  'burner',
  'chiller',
  'coil',
  'compressor',
  'condenser',
  'cooled-beam',
  'cooling-tower',
  'damper',
  'duct-fitting',
  'duct-segment',
  'duct-silencer',
  'engine',
  'evaporative-cooler',
  'evaporator',
  'fan',
  'filter',
  'flow-meter',
  'heat-exchanger',
  'humidifier',
  'pipe-fitting',
  'pipe-segment',
  'pump',
  'space-heater',
  'tank',
  'tube-bundle',
  'unitary-equipment',
  'valve',
  'fire-suppression-terminal',
  'interceptor',
  'sanitary-terminal',
  'stack-terminal',
  'waste-terminal',
  'medical-device',
  'audio-visual-appliance',
  'cable-carrier-fitting',
  'cable-carrier-segment',
  'cable-fitting',
  'cable-segment',
  'communications-appliance',
  'electric-appliance',
  'electric-distribution-board',
  'electric-flow-storage-device',
  'electric-generator',
  'electric-motor',
  'electric-time-control',
  'junction-box',
  'lamp',
  'light-fixture',
  'motor-connection',
  'outlet',
  'protective-device',
  'solar-device',
  'switching-device',
  'transformer',
  'flow-storage-device',
  'actuator',
  'alarm',
  'controller',
  'flow-instrument',
  'sensor',
  'unitary-control-element',
  'protective-device-tripping-unit',
  'distribution-chamber-element',
  'distribution-control-element',
  'distribution-flow-element',
  'energy-conversion-device',
  'flow-controller',
  'flow-fitting',
  'flow-moving-device',
  'flow-segment',
  'flow-terminal',
  'flow-treatment-device',
  'course',
  'earthworks-cut',
  'earthworks-fill',
  'kerb',
  'pavement',
  'sign',
  'signal',
  'vehicle',
  'mobile-telecommunications-appliance',
  'liquid-terminal',
] as const
export type ElementClassName = (typeof ELEMENT_CLASS_NAMES)[number]

export const HELD_ELEMENT_CLASSES = [
  'beam',
  'chimney',
  'column',
  'door',
  'duct-fitting',
  'duct-segment',
  'pipe-fitting',
  'pipe-segment',
  'ramp',
  'roof',
  'slab',
  'stair',
  'wall',
  'window',
] as const satisfies readonly ElementClassName[]

export const HELD_OR_PROXY_CLASSES = [...HELD_ELEMENT_CLASSES, 'building-element-proxy'] as const
type HeldOrProxyClass = (typeof HELD_OR_PROXY_CLASSES)[number]
export type FreeElementClass = Exclude<ElementClassName, HeldOrProxyClass>
const heldClasses: ReadonlySet<string> = new Set(HELD_OR_PROXY_CLASSES)
export const FREE_ELEMENT_CLASSES = ELEMENT_CLASS_NAMES.filter(
  (kind): kind is FreeElementClass => !heldClasses.has(kind),
)
export const FREE_ELEMENT_CLASS_SET: ReadonlySet<string> = new Set(FREE_ELEMENT_CLASSES)

export function isElementNode(
  node: { type?: unknown } | null | undefined,
): node is ElementLike | StructuralNode {
  return isElementIn(node, ELEMENT_BASE_KINDS)
}
export function isGeneralElement(node: { type?: unknown } | null | undefined): node is ElementLike {
  return (
    isElementNode(node) &&
    !isNativeConstruction(node) &&
    (!elementBaseKind(node.type) ||
      'containedIn' in node ||
      'shapeSource' in node ||
      'typeId' in node)
  )
}
export function isElementIn(
  node: { type?: unknown } | null | undefined,
  kinds: typeof ELEMENT_BASE_KINDS,
): node is ElementLike | StructuralNode {
  return (
    node?.type === 'element' ||
    (typeof node?.type === 'string' &&
      (FREE_ELEMENT_CLASS_SET.has(node.type) || !!elementBaseKind(node.type, kinds)))
  )
}
