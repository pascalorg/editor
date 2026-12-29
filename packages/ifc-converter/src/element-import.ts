import {
  assemblyThickness,
  bimClassOf,
  CommonProperties,
  ELEMENT_CLASSES,
  type ElementBaseKinds,
  ElementNode,
  elementBaseKind,
  HELD_ELEMENT_CLASSES,
  type ImportedMeshNode,
  isGeneralElement,
  isNativeConstruction,
  type SerializedPlainGeometry,
  takesLayers,
} from '@pascal-app/core'
import { activationVersions, upgradeFamilies } from '@pascal-app/core/scene-migrations'
import * as IFC from 'web-ifc'
import { type ProjectUnits, referencedIds } from './element-properties'
import { type IfcConversionReport, vertexNormals } from './geometry-validity'
import type { PascalSceneGraph } from './index'
import { readMaterialSets, typeConstruction } from './material-sets'
import { isStructuralKind } from './structural-products'

/** Read identities and relationships before any product is constructed. References
 * remain express ids until geometry conversion has chosen the surviving occurrences. */
export function indexIfcElements(api: IFC.IfcAPI, model: number, units: ProjectUnits) {
  const lines = new Map<number, ReturnType<IFC.IfcAPI['GetLine']>>()
  const read = (id: number) => {
    if (!lines.has(id)) lines.set(id, api.GetLine(model, id))
    return lines.get(id)
  }
  const ids = new Map<number, number[]>()
  const types = new Map<number, number>()
  const classifications = new Map<number, Set<number>>()
  const products = new Map<number, { guid?: string; placement?: number; tag?: string }>()
  for (const code of [
    IFC.IFCELEMENT,
    IFC.IFCRELAGGREGATES,
    IFC.IFCRELCONTAINEDINSPATIALSTRUCTURE,
    IFC.IFCRELDEFINESBYTYPE,
    IFC.IFCRELASSOCIATESMATERIAL,
    IFC.IFCRELVOIDSELEMENT,
    IFC.IFCRELFILLSELEMENT,
    IFC.IFCRELASSOCIATESCLASSIFICATION,
    IFC.IFCRELCONNECTSPATHELEMENTS,
    IFC.IFCDISTRIBUTIONPORT,
    IFC.IFCRELCONNECTSPORTS,
    IFC.IFCRELCONNECTSPORTTOELEMENT,
    IFC.IFCRELNESTS,
  ]) {
    const vector = api.GetLineIDsWithType(model, code, code === IFC.IFCELEMENT)
    const group = Array.from({ length: vector.size() }, (_, i) => vector.get(i))
    ids.set(code, group)
    for (const id of group) {
      const line = read(id)
      if (code === IFC.IFCELEMENT)
        products.set(id, {
          guid: line.GlobalId?.value,
          placement: line.ObjectPlacement?.value,
          tag: line.Tag?.value,
        })
      if (code === IFC.IFCRELDEFINESBYTYPE && line.RelatingType?.value) {
        read(line.RelatingType.value)
        for (const owner of referencedIds(line.RelatedObjects))
          types.set(owner, line.RelatingType.value)
      }
      if (code === IFC.IFCRELASSOCIATESCLASSIFICATION && line.RelatingClassification?.value)
        for (const owner of referencedIds(line.RelatedObjects)) {
          const refs = classifications.get(owner) ?? new Set()
          refs.add(line.RelatingClassification.value)
          classifications.set(owner, refs)
        }
    }
  }
  const materials = readMaterialSets(
    read,
    ids.get(IFC.IFCRELASSOCIATESMATERIAL) ?? [],
    units.length,
  )
  for (const id of new Set(types.values())) {
    const construction = typeConstruction(read, id)
    if (construction) materials.set(id, { ...materials.get(id), ...construction })
  }
  return { units, ids, read, products, types, classifications, materials }
}
type Index = ReturnType<typeof indexIfcElements>
function classificationOf(index: Index, id: number) {
  const refs = index.classifications.get(id)
  if (refs?.size !== 1) return
  const ref = index.read([...refs][0]!)
  if (!ref.ReferencedSource?.value) return
  const source = index.read(ref.ReferencedSource.value)
  const result = CommonProperties.shape.classification.safeParse({
    system: source.Name?.value,
    code: ref.Identification?.value ?? ref.ItemReference?.value,
    edition: source.Edition?.value,
    reference: ref.Location?.value,
  })
  if (result.success) return result.data
}

/** Preserve unsupported geometry under its activated class in the storey's frame. */
export function meshClassFor(ifcType: string, kinds: ElementBaseKinds) {
  const entity = ifcType.replace(/STANDARDCASE$/, '')
  return HELD_ELEMENT_CLASSES.find(
    (kind) => kind in kinds && ELEMENT_CLASSES[kind].ifcClass.toUpperCase() === entity,
  )
}
export function meshOccurrence(
  mesh: ImportedMeshNode,
  id: string,
  bimClass: (typeof HELD_ELEMENT_CLASSES)[number],
) {
  const bounds: SerializedPlainGeometry['bounds'] = [
    Infinity,
    Infinity,
    Infinity,
    -Infinity,
    -Infinity,
    -Infinity,
  ]
  const { primitives, ...base } = mesh
  const parts = primitives.map(({ positions, normals, indices }, i) => {
    for (let j = 0; j < positions.length; j++) {
      const axis = j % 3
      bounds[axis] = Math.min(bounds[axis]!, positions[j]!)
      bounds[axis + 3] = Math.max(bounds[axis + 3]!, positions[j]!)
    }
    const partId = String(i)
    return {
      partId,
      materialSlot: partId,
      positions,
      normals: normals ?? vertexNormals(positions, indices),
      indices,
    }
  })
  const materialSlots = primitives.map(({ color, opacity }, i) => ({
    slotId: String(i),
    default: { color, opacity, transparent: opacity < 1, metalness: 0, roughness: 1 },
  }))
  const plainGeometry = { geometryHash: `ifc:${id}`, bounds, parts, materialSlots }
  return ElementNode.parse({
    ...base,
    type: 'element',
    id,
    bimClass,
    containedIn: mesh.parentId,
    ...(bimClass === 'beam' ? { supportedBy: { nodeId: 'ground' } } : {}),
    shapeSource: { kind: 'mesh', plainGeometry },
  })
}

/** Complete the graph in one strict upgrade. Type roots are shared by occurrences
 * of the same IFC type and recipe, never copied from the first instance's dimensions. */
export function constructIfcElements(
  scene: PascalSceneGraph,
  index: Index,
  kinds: ElementBaseKinds,
  structuralTypes: ReadonlyMap<number, Record<string, unknown>> = new Map(),
  report?: IfcConversionReport,
) {
  const nodes: Record<string, unknown> = { ...scene.nodes }
  const roots = [...scene.rootNodeIds]
  const typeIds = new Map<string, string>()
  for (const node of Object.values(scene.nodes)) {
    const general = isGeneralElement(node)
    const entry = elementBaseKind(general ? (node.bimClass ?? node.type) : node.type, kinds)
    const id = node.metadata?.expressID
    if ((!entry && !(general && isStructuralKind(node.type))) || typeof id !== 'number') continue
    const product = index.products.get(id)
    const type = index.types.get(id)
    const classification = classificationOf(index, id)
    const own = index.materials.get(id)
    const inherited = type === undefined ? undefined : index.materials.get(type)
    // Held triangles have no editable extrusion. Keep their material data
    // descriptive, including on a shared definition with no recipe.
    const editable = general
      ? node.shapeSource?.kind === 'recipe' || (type !== undefined && structuralTypes.has(type))
      : entry?.traits.includes('layered')
    const fields: Partial<CommonProperties> & { typeId?: string } = {}
    if (classification) fields.classification = classification
    if (product?.tag && product.tag !== node.id) fields.mark = product.tag
    if (type !== undefined) {
      const source = index.read(type)
      const recipeId = general
        ? undefined
        : isNativeConstruction(node)
          ? node.shapeSource.recipeId
          : entry!.recipes[0]!
      const bimClass = bimClassOf(node, kinds)
      const key = `${type}:${bimClass}:${recipeId}`
      if (!typeIds.has(key)) {
        const tag = source.Tag?.value
        const base =
          typeof tag === 'string' && tag.startsWith('element-type_')
            ? tag
            : `element-type_ifc_${type}`
        let typeId = base
        for (let suffix = 1; Object.hasOwn(nodes, typeId); suffix++) typeId = `${base}_${suffix}`
        typeIds.set(key, typeId)
        nodes[typeId] = {
          id: typeId,
          type: 'element-type',
          name: source.Name?.value,
          bimClass,
          shapeSource: general ? { kind: 'none' } : { kind: 'native', recipeId },
          ...(general
            ? structuralTypes.get(type)
            : { predefinedType: source.PredefinedType?.value }),
          ...(editable && inherited?.layerSet ? { layerSet: inherited.layerSet } : {}),
          ...(inherited?.profileSet ? { profileSet: inherited.profileSet } : {}),
          metadata: { globalId: source.GlobalId?.value },
        }
        roots.push(typeId)
      }
      fields.typeId = typeIds.get(key)
    }
    const override = { ...own }
    // An authored construction carries more than the material usage, including
    // backing, spacing and the distinction between a local stack and a type.
    if (('assembly' in node && node.assembly) || 'layerSet' in node) delete override.layerSet
    if ('profileSet' in node || ('section' in node && node.section)) delete override.profileSet
    // Wall usage is ordered along the wall axis, which may reverse the type's layer order.
    if (own?.layerSet && inherited?.layerSet) {
      const layers = own.layerSet.layers
      const same = (list: typeof layers) =>
        JSON.stringify(list) === JSON.stringify(inherited.layerSet?.layers)
      if (same(layers) || same([...layers].reverse())) delete override.layerSet
    }
    // Usage quantities can be nominal, or refer only to the plate below
    // a separate floor finish. Never resize a measured body to fit them.
    const stack = 'layerSet' in node ? node.layerSet : (override.layerSet ?? inherited?.layerSet)
    const body = 'thickness' in node ? node.thickness : undefined
    const mismatch =
      stack && typeof body === 'number' && Math.abs(assemblyThickness(stack) - body) > 1e-6
    const informationOnly = stack && (mismatch || !editable || (!general && !takesLayers(node)))
    // Foreign geometric readers supply a solid shaft, a rectangular beam
    // or triangles. A nominal hollow/rolled profile cannot prove that body.
    const profile = override.profileSet ?? inherited?.profileSet
    const unverified =
      profile &&
      !('profileSet' in node) &&
      !('section' in node && node.section) &&
      !(general && editable)
    if (unverified) delete override.profileSet
    if (mismatch && report) {
      report.materialMismatches ??= []
      report.materialMismatches.push({
        expressId: id,
        body,
        layers: assemblyThickness(stack),
      })
    }
    // The graph below is upgraded from the pre-activation epoch. Stage a
    // general structural occurrence in the same envelope as a held mesh.
    nodes[node.id] = {
      ...node,
      ...fields,
      ...override,
      ...(informationOnly || unverified
        ? {
            metadata: {
              ...node.metadata,
              ...(informationOnly ? { ifcLayerSet: stack } : {}),
              ...(unverified ? { ifcProfileSet: profile } : {}),
            },
          }
        : {}),
      // A shared definition may still be valid for the other occurrences.
      ...(informationOnly ? { layerSet: editable && inherited?.layerSet ? null : undefined } : {}),
      ...(unverified && inherited?.profileSet ? { profileSet: null } : {}),
      ...(general && entry && (isStructuralKind(node.type) || node.type === 'stair')
        ? { type: 'element', bimClass: node.type }
        : {}),
    }
  }
  // The geometric readers emit pre-activation records and held mesh classes.
  // Site and distribution readers already produce SI, including native markers.
  const current = activationVersions(kinds)
  const source: Record<string, number> = { ...activationVersions({}), site: current.site! }
  for (const [slug, entry] of Object.entries(kinds))
    if (entry.traits.includes('ports') && entry.traits.includes('profile'))
      source[slug] = entry.version
  // Constructor drafts already carry a recipe. Keep explicit baseline versions
  // so ingress still projects their relationships over the completed graph.
  return upgradeFamilies(
    { ...scene, nodes, rootNodeIds: roots, familyVersions: source },
    { elementBase: kinds },
  ) as PascalSceneGraph
}
