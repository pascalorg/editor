---
name: review-architecture
description: Use when reviewing a Pascal PR, auditing a branch, or checking architectural compliance. Check package boundaries, node composition, state and interactions, then rank findings by severity.
metadata:
  internal: true
allowed-tools: Bash(git *) Bash(gh *) Read Grep Glob
---

## Prepare the review

List changed files with `gh pr view <pr> --json files --jq '.files[].path'` or
`git diff --name-only main...HEAD`. Substitute the requested branch for HEAD.

Read these pages under `wiki/architecture/` before reviewing the diff:

- Always read `layers.md`, `systems.md`, `renderers.md`, `tools.md`, `viewer-isolation.md`, `node-definitions.md` and `plugin-authoring.md`.
- `wiki/architecture/agent-surfaces.md` — MCP ↔ hosted chat ↔ skill parity. Read whenever the diff touches `packages/mcp/**` or `skills/**`.
- `wiki/architecture/scene-runtime.md` — detached scenes, tracked reads, `reconcileDocument`. Read whenever the diff touches `packages/core/src/agent-operations/**`, `packages/core/src/store/**`, a system that writes saved fields, or `packages/core/src/runtime/**`.

Read other pages when their subject appears in the diff:

- `wiki/architecture/selection-managers.md`
- `wiki/architecture/scene-registry.md`
- `wiki/architecture/spatial-queries.md`
- `wiki/architecture/node-schemas.md`
- `wiki/architecture/inspector-field-limits.md` — no arbitrary `min`/`max` on dimension fields. Read whenever the diff adds or edits `parametrics.ts`, a kind `panel.tsx`, or `<SliderControl>` bounds.
- `wiki/architecture/events.md`
- `wiki/architecture/interaction-scope.md` — the interaction state machine + the unified snapping/modifier convention. Read whenever the diff touches a tool, a `move-tool` / `selection` / endpoint / reshape file, `lib/interaction/**`, `lib/snapping-mode.ts`, or `use-interaction-scope`.

If anything in the diff looks like a new dispatch surface or registry concept, also read `DECISIONS.md` E-002 and `wiki/architecture/node-definitions.md` — they own the composition model and the capability vocabulary.

## Review the diff

Fetch the patch with `gh pr diff <number-or-url>` or `git diff main...HEAD`.

1. Start with [package boundaries](references/boundaries.md). Assign every new file, type, store field and exported helper to core, viewer, editor or nodes before checking imports and separation of concerns. Misplaced responsibilities and kind-specific code outside `packages/nodes/src/<kind>/` are blockers.
2. Apply every relevant checklist:
   - [Node registry and composition](references/nodes.md) for dispatch, schemas, builders, renderers, systems, materials and UVs.
   - [Hooks and selectors](references/state.md) for store access, subscriptions and drag previews.
   - [Interaction](references/interaction.md) for tools, scopes, snapping and modifiers.

## Report findings

Group findings by severity:

- **Blocker** — violates a rule in `wiki/architecture/` or breaks a layer/package boundary. Must be fixed before merge.
- **Suggestion** — likely problem, worth discussing. Not a hard block.
- **Nit** — minor, optional.

For each finding, include:

1. File and line: `path/to/file.ts:42`
2. The offending snippet (short — 1–5 lines)
3. The rule it violates, linked to the wiki page (e.g. `wiki/architecture/viewer-isolation.md`, `wiki/architecture/node-definitions.md`)
4. A concrete proposed fix

Skip formatting, import ordering, and anything CI already covers.

If the PR fully complies, say so explicitly — do not invent nits to appear thorough.

End with:

- Blocker count, suggestion count, nit count
- One-sentence verdict: ready to merge / needs changes / needs discussion
- If blockers exist, list the files the author should open first
