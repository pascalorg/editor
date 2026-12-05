# Forma geometry scripts

An authored object, window, door or column can be built from a [Forma](https://github.com/wrong-nebula/forma) (`Forma-Pipe`) module as well as a three.js or Blender `bpy` one. Reach for Forma when the shape needs crisp watertight solids, bevels, shells, booleans, extrusions or profiles without headless Blender's startup cost.

## A cabinet in Forma

```forma
# @mount floor
# @params {"width": {"default": 1.2, "min": 0.6, "max": 2.4, "step": 0.05, "unit": "m", "label": "Width"}}
# @part_types {"body": "cabinet"}
# @anchors {"top": [0, 0, 0.9]}

part_body = box(width, 0.5, 0.9)
  | bevel("all", 0.01, 2)
  | move(0, 0, 0.45)
  | mat("slot_wood", color=(0.55, 0.35, 0.2), roughness=0.6)

part_door_left = box(width / 2 - 0.01, 0.02, 0.86)
  | move(-width / 4, -0.26, 0.45)
  | mat("slot_metal", color=(0.7, 0.7, 0.72), metallic=0.85, roughness=0.25)

part_door_right = box(width / 2 - 0.01, 0.02, 0.86)
  | move(width / 4, -0.26, 0.45)
  | mat("slot_metal", color=(0.7, 0.7, 0.72), metallic=0.85, roughness=0.25)
```

Send it to `add_object` with `language: "forma"`:

```json
{
  "name": "add_object",
  "arguments": {
    "language": "forma",
    "code": "<the module above>",
    "params": { "width": 1.5 },
    "position": [2, 0, 1],
    "name": "Oak cabinet",
    "category": "cabinet",
    "reason": "Bevelled two-door cabinet for the hallway"
  }
}
```

The result lists its parts (`body`, `door_left`, `door_right`), paint slots (`wood`, `metal`), and the `top` socket. The fixture is `packages/geometry-script/src/__fixtures__/forma/cabinet.forma`.

## The module

- Leading `# @params {...}` JSON declares numeric or boolean parameters, as three.js's `params` and Blender's `PARAMS` do. Resolved values are injected as top-level scalar bindings before evaluation.
- `# @mount` is `floor` (the default), `wall-side`, `wall` or `ceiling`.
- Optional `# @part_types {"body": "cabinet"}` sets `userData.type` on named parts.
- Optional `# @anchors {"top": [0, 0, 0.9]}` declares sockets in Forma Z-up coordinates.
- Because all directives are `#` comments, modules also run standalone with `forma eval`.

## Conventions in Forma terms

| In the module | Becomes |
| --- | --- |
| Metres, Z up, front facing −Y | Pascal's metres, Y up, front +Z |
| part `part_<id>`, optional `# @part_types` | an addressable, typed part (`part:<id>`) |
| material `slot_<id>` | a paint slot |
| `# @anchors {"<id>": [x, y, z]}` | a socket (`anchor:<id>`) |
| part `cutout`, `cut_wall`, `cut_ceiling`, `cut_slab` | a cutter for the mounted host |
| part `collider` | the walkthrough proxy |

## Where it runs

Like Blender (`bpy`), Forma runs out of process (with `--strict --no-fs`, disabling filesystem mesh imports):

- **Editor**: the host configures a builder with `configureFormaScriptBuilder` from `@pascal-app/editor`; without one, `forma` is refused.
- **Local MCP**: set `PASCAL_FORMA` to a native `forma` binary or `forma-3d` CLI:

```bash
PASCAL_FORMA=/usr/local/bin/forma bunx @pascal-app/mcp
```

- **Your own host**: `runFormaLocally` (`@pascal-app/geometry-script/forma-local`) runs a local binary; `compileFormaBuild` (`@pascal-app/geometry-script/forma`) turns the exported GLB into the same manifest a three.js or Blender build gets. It runs no model code, so any host may call it.
