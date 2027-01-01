export const OPENAI_REQUIRED_TOOL_HINTS = [
  'readOnlyHint',
  'destructiveHint',
  'openWorldHint',
] as const

type OpenAiToolHint = (typeof OPENAI_REQUIRED_TOOL_HINTS)[number]
type ToolAnnotations = Record<OpenAiToolHint, boolean>

const policy = (
  readOnlyHint: boolean,
  destructiveHint: boolean,
  openWorldHint: boolean,
): ToolAnnotations => ({ readOnlyHint, destructiveHint, openWorldHint })

export const EXPECTED_OPENAI_TOOL_ANNOTATIONS = {
  add_door: policy(false, false, false),
  add_dormer: policy(false, false, false),
  add_fence: policy(false, false, false),
  add_hedge: policy(false, true, false),
  add_level: policy(false, false, false),
  add_planting: policy(false, true, false),
  add_rock: policy(false, true, false),
  add_roof_element: policy(false, false, false),
  add_shelf: policy(false, false, false),
  add_site_surface: policy(false, false, false),
  add_steps: policy(false, false, false),
  add_tree: policy(false, false, false),
  add_wall: policy(false, false, false),
  set_wall_trim: policy(false, true, false),
  set_wall_type: policy(false, true, false),
  add_corner_window: policy(false, false, false),
  add_window: policy(false, false, false),
  add_column: policy(false, true, false),
  analyze_floorplan_image: policy(true, false, true),
  analyze_room_photo: policy(true, false, true),
  apply_patch: policy(false, true, false),
  find_by_type: policy(true, false, false),
  query_bim: policy(true, false, false),
  get_source: policy(true, false, false),
  add_object: policy(false, true, false),
  author_scene: policy(false, true, false),
  edit_collection: policy(false, true, false),
  lighting_facts: policy(true, false, false),
  list_collections: policy(true, false, false),
  check_collisions: policy(true, false, false),
  clear_scene: policy(false, true, false),
  create_from_template: policy(false, true, false),
  create_house_from_brief: policy(false, true, false),
  create_mezzanine: policy(false, false, false),
  create_project: policy(false, false, false),
  create_roof: policy(false, false, false),
  create_room: policy(false, false, false),
  create_rooms: policy(false, false, false),
  create_stair: policy(false, false, false),
  fit_stair: policy(false, true, false),
  measure_stair: policy(true, false, false),
  create_story_shell: policy(false, false, false),
  create_unit: policy(false, false, false),
  cut_floor_opening: policy(false, false, false),
  delete_node: policy(false, true, false),
  delete_scene: policy(false, true, false),
  delete_zone: policy(false, true, false),
  design_brief: policy(false, false, false),
  detach_level_instance: policy(false, true, false),
  divide_zone: policy(false, true, false),
  dress_room: policy(false, true, false),
  set_ground_level: policy(false, true, false),
  duplicate_level: policy(false, false, false),
  duplicate_node: policy(false, false, false),
  duplicate_zone: policy(false, true, false),
  array_nodes: policy(false, false, false),
  export_glb: policy(true, false, false),
  export_json: policy(true, false, false),
  furnish_room: policy(false, false, false),
  generate_variants: policy(false, false, false),
  get_level_summary: policy(true, false, false),
  get_node: policy(true, false, false),
  get_project_status: policy(false, true, false),
  get_site: policy(true, false, false),
  get_scene: policy(true, false, false),
  get_walls: policy(true, false, false),
  get_zones: policy(true, false, false),
  list_levels: policy(true, false, false),
  list_scenes: policy(true, false, false),
  list_templates: policy(true, false, false),
  list_units: policy(true, false, false),
  load_scene: policy(false, true, false),
  lock_outside_faces: policy(false, true, false),
  measure: policy(true, false, false),
  merge_windows: policy(false, true, false),
  merge_zones: policy(false, true, false),
  mirror_nodes: policy(false, false, false),
  move_node: policy(false, true, false),
  move_zone: policy(false, true, false),
  move_roofs_to_roof_level: policy(false, true, false),
  paint: policy(false, true, false),
  set_finish_script: policy(false, true, false),
  photo_to_scene: policy(false, true, true),
  place_building: policy(false, true, false),
  add_terrain_break: policy(false, true, false),
  read_site_terrain: policy(true, false, false),
  sample_terrain_line: policy(true, false, false),
  read_terrain_contours: policy(true, false, false),
  shape_site_terrain: policy(false, true, false),
  carve_terrain_pad: policy(false, true, false),
  grade_around_house: policy(false, true, false),
  describe_terrain_under_house: policy(true, false, false),
  read_terrain_facts: policy(true, false, false),
  seat_house: policy(false, true, false),
  set_terrain_plane: policy(false, true, false),
  grade_along_line: policy(false, true, false),
  add_steps_to_ground: policy(false, false, false),
  add_terraces: policy(false, true, false),
  set_site_lot: policy(false, true, false),
  set_site_water: policy(false, true, false),
  add_ramp: policy(false, true, false),
  place_design: policy(false, false, false),
  place_in_room: policy(false, false, false),
  place_items: policy(false, false, false),
  rebase_floor_reference: policy(false, true, false),
  redo: policy(false, true, false),
  remove_floor_opening: policy(false, true, false),
  remove_level: policy(false, true, false),
  reorder_level: policy(false, true, false),
  rename_scene: policy(false, true, false),
  review_openings: policy(true, false, false),
  rotate_zone: policy(false, true, false),
  run_batch: policy(false, true, false),
  save_scene: policy(false, true, false),
  search_assets: policy(true, false, false),
  search_materials: policy(true, false, false),
  set_checkpoint: policy(false, false, false),
  set_floor_foundation: policy(false, false, false),
  set_room_floor_construction: policy(false, false, false),
  set_unit_members: policy(false, true, false),
  set_zone: policy(false, false, false),
  set_zone_intent: policy(false, false, false),
  undo: policy(false, true, false),
  update_node: policy(false, true, false),
  validate_design: policy(true, false, false),
  verify_scene: policy(true, false, false),
  view_assets: policy(true, false, false),
  view_scene: policy(true, false, false),
  // Registered only when the host supplies hosted service and project file executors.
  list_pascal_services: policy(true, false, false),
  pull_site_data: policy(false, true, true),
  get_site_pull: policy(false, false, true),
  generate_studio_media: policy(false, true, true),
  get_studio_generation: policy(false, false, true),
  get_project_assets: policy(true, false, false),
  get_project_file: policy(true, false, false),
  upload_project_file: policy(false, false, false),
  rename_project_file: policy(false, true, false),
  delete_project_file: policy(false, true, false),
} as const satisfies Record<string, ToolAnnotations>

const exactKeys = (value: Record<string, unknown>, expected: readonly string[]): boolean => {
  const actual = Object.keys(value).toSorted()
  const sortedExpected = [...expected].toSorted()
  return (
    actual.length === sortedExpected.length &&
    actual.every((key, index) => key === sortedExpected[index])
  )
}

export function validateOpenAiToolAnnotationPacket(value: unknown): string[] {
  const failures: string[] = []
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return ['OpenAI tool annotation packet must be an object']
  }

  const packet = value as Record<string, unknown>
  if (!exactKeys(packet, ['schema_version', 'required_hints', 'tools'])) {
    failures.push(
      'OpenAI tool annotation packet must contain only schema_version, required_hints, and tools',
    )
  }
  if (packet.schema_version !== 1)
    failures.push('OpenAI tool annotation packet schema_version must be 1')
  if (
    !Array.isArray(packet.required_hints) ||
    packet.required_hints.length !== OPENAI_REQUIRED_TOOL_HINTS.length ||
    packet.required_hints.some((hint, index) => hint !== OPENAI_REQUIRED_TOOL_HINTS[index])
  ) {
    failures.push(
      `OpenAI tool annotation packet required_hints must be exactly ${OPENAI_REQUIRED_TOOL_HINTS.join(', ')}`,
    )
  }
  if (!Array.isArray(packet.tools)) {
    failures.push('OpenAI tool annotation packet tools must be an array')
    return failures
  }

  const expectedNames = Object.keys(EXPECTED_OPENAI_TOOL_ANNOTATIONS).toSorted()
  const names: string[] = []
  for (const [index, rawTool] of packet.tools.entries()) {
    if (!rawTool || typeof rawTool !== 'object' || Array.isArray(rawTool)) {
      failures.push(`OpenAI tool annotation entry ${index} must be an object`)
      continue
    }
    const tool = rawTool as Record<string, unknown>
    if (!exactKeys(tool, ['name', 'annotations', 'justifications'])) {
      failures.push(
        `OpenAI tool annotation entry ${index} must contain only name, annotations, and justifications`,
      )
    }
    if (typeof tool.name !== 'string' || !tool.name) {
      failures.push(`OpenAI tool annotation entry ${index} needs a non-empty name`)
      continue
    }
    names.push(tool.name)
    const expected =
      EXPECTED_OPENAI_TOOL_ANNOTATIONS[tool.name as keyof typeof EXPECTED_OPENAI_TOOL_ANNOTATIONS]
    if (!expected) {
      failures.push(`OpenAI tool annotation packet contains unexpected tool ${tool.name}`)
      continue
    }
    if (
      !tool.annotations ||
      typeof tool.annotations !== 'object' ||
      Array.isArray(tool.annotations)
    ) {
      failures.push(`OpenAI tool annotation packet ${tool.name} annotations must be an object`)
    } else {
      const annotations = tool.annotations as Record<string, unknown>
      if (!exactKeys(annotations, OPENAI_REQUIRED_TOOL_HINTS)) {
        failures.push(
          `OpenAI tool annotation packet ${tool.name} annotations must contain exactly the required hints`,
        )
      }
      for (const hint of OPENAI_REQUIRED_TOOL_HINTS) {
        if (annotations[hint] !== expected[hint]) {
          failures.push(
            `OpenAI tool annotation packet ${tool.name} has ${hint}=${String(annotations[hint])}, expected ${String(expected[hint])}`,
          )
        }
      }
    }
    if (
      !tool.justifications ||
      typeof tool.justifications !== 'object' ||
      Array.isArray(tool.justifications)
    ) {
      failures.push(`OpenAI tool annotation packet ${tool.name} justifications must be an object`)
    } else {
      const justifications = tool.justifications as Record<string, unknown>
      if (!exactKeys(justifications, OPENAI_REQUIRED_TOOL_HINTS)) {
        failures.push(
          `OpenAI tool annotation packet ${tool.name} justifications must contain exactly the required hints`,
        )
      }
      for (const hint of OPENAI_REQUIRED_TOOL_HINTS) {
        const justification = justifications[hint]
        if (typeof justification !== 'string' || !justification.trim()) {
          failures.push(
            `OpenAI tool annotation packet ${tool.name} needs a non-empty ${hint} justification`,
          )
        } else if (justification !== justification.trim()) {
          failures.push(
            `OpenAI tool annotation packet ${tool.name} ${hint} justification must not have surrounding whitespace`,
          )
        }
      }
    }
  }

  const sortedNames = [...names].toSorted()
  if (new Set(names).size !== names.length)
    failures.push('OpenAI tool annotation packet tool names must be unique')
  if (names.some((name, index) => name !== sortedNames[index])) {
    failures.push('OpenAI tool annotation packet tools must be sorted by name')
  }
  if (
    sortedNames.length !== expectedNames.length ||
    sortedNames.some((name, index) => name !== expectedNames[index])
  ) {
    failures.push(
      `OpenAI tool annotation packet must contain the exact ${expectedNames.length}-tool inventory`,
    )
  }

  return failures
}
