import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MATERIAL_CATALOG } from '../../../packages/core/src/material-library'
import {
  ASSETS_CDN_URL,
  configureViewer,
  getViewerConfig,
} from '../../../packages/viewer/src/lib/viewer-config'
import { isPathInside } from '../../../scripts/path-containment'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const originalEnv = { ...process.env }

function resetViewerTestState(): void {
  configureViewer({})
  for (const key of ['NEXT_PUBLIC_ASSETS_CDN_URL', 'NEXT_PUBLIC_SUPABASE_URL'] as const) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
}

beforeEach(resetViewerTestState)
afterEach(resetViewerTestState)

function stripCodeFences(markdown: string): string {
  const out: string[] = []
  let insideFence = false
  for (const line of markdown.split('\n')) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      insideFence = !insideFence
      continue
    }
    if (!insideFence) out.push(line)
  }
  return out.join('\n')
}

export function extractMarkdownLinks(markdown: string): string[] {
  const withoutFences = stripCodeFences(markdown)
  const links: string[] = []
  // Single-pass alternation: standalone inline code spans (`...`) are consumed first so
  // examples like `[label](not-a-link)` inside backticks are ignored, while real links whose
  // labels contain backticks (`[`LICENSE`](LICENSE)`) or nested badge images (`[![alt](img)](dst)`)
  // match the second branch cleanly.
  const tokenPattern = /`[^`\n]+`|\[(?:!\[[^\]]*\]\([^)]*\)|[^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu
  for (const match of withoutFences.matchAll(tokenPattern)) {
    if (match[1]) links.push(match[1].trim())
  }
  return links
}

export function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>()
  const occurrences = new Map<string, number>()
  for (const line of stripCodeFences(markdown).split('\n')) {
    const heading = line.match(/^#{1,6}\s+(.+?)\s*$/u)
    if (!heading) continue
    const base = heading[1]!
      .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
      .replace(/[`*~]/gu, '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]+/gu, '')
      .replace(/ /gu, '-')
    if (!base) continue
    const seen = occurrences.get(base) ?? 0
    occurrences.set(base, seen + 1)
    slugs.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return slugs
}

function listFilesRecursive(dir: string, prefix = ''): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(join(dir, entry.name), rel))
    } else if (entry.isFile()) {
      results.push(rel)
    }
  }
  return results.sort()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

describe('bundled assets licence notice (ASSETS.md)', () => {
  const assetsDocPath = join(repoRoot, 'ASSETS.md')
  const assetsDoc = readFileSync(assetsDocPath, 'utf8')

  it('resolves every relative link and local/cross-file anchor in ASSETS.md and cross-linked READMEs', () => {
    const slugCache = new Map<string, Set<string>>()
    const getSlugs = (absPath: string) => {
      let cached = slugCache.get(absPath)
      if (!cached) {
        cached = headingSlugs(readFileSync(absPath, 'utf8'))
        slugCache.set(absPath, cached)
      }
      return cached
    }

    const checkedCounts = new Map<string, number>()
    for (const relPath of [
      'ASSETS.md',
      'README.md',
      'apps/editor/README.md',
      'packages/viewer/README.md',
    ]) {
      const fullPath = join(repoRoot, relPath)
      const content = readFileSync(fullPath, 'utf8')

      for (const target of extractMarkdownLinks(content)) {
        if (/^(?:https?:|mailto:)/u.test(target)) continue
        checkedCounts.set(relPath, (checkedCounts.get(relPath) ?? 0) + 1)

        const hashIndex = target.indexOf('#')
        const pathPart = hashIndex === -1 ? target : target.slice(0, hashIndex)
        const fragment = hashIndex === -1 ? '' : target.slice(hashIndex + 1)
        const resolvedTarget = pathPart ? resolve(dirname(fullPath), pathPart) : fullPath

        expect([relPath, target, isPathInside(repoRoot, resolvedTarget)]).toEqual([
          relPath,
          target,
          true,
        ])
        expect([relPath, target, existsSync(resolvedTarget)]).toEqual([relPath, target, true])

        if (fragment) {
          expect(resolvedTarget.endsWith('.md')).toBe(true)
          expect([relPath, target, getSlugs(resolvedTarget).has(fragment)]).toEqual([
            relPath,
            target,
            true,
          ])
        }
      }
    }

    // Ensure code-formatted links like [`LICENSE`](LICENSE) and [`ASSETS.md`](../../ASSETS.md) were not skipped.
    expect(checkedCounts.get('ASSETS.md') ?? 0).toBeGreaterThanOrEqual(15)
    expect(checkedCounts.get('apps/editor/README.md') ?? 0).toBeGreaterThanOrEqual(1)
  })

  it('matches GitHub heading slug rules and ignores links inside inline code spans', () => {
    const slugs = headingSlugs(assetsDoc)
    expect(slugs.has('5-materials--pbr-textures-appseditorpublicmaterial')).toBe(true)
    expect(slugs.has('6-ui-icons-demo-scene-brand-marks--repository-test-fixtures')).toBe(true)

    const sample = [
      'Inline code `[ignored](missing.md)` stays inert.',
      'Code-label link [`LICENSE`](LICENSE) and badge [![MIT](badge.svg)](ASSETS.md#group-details "Notice") resolve.',
    ].join('\n')
    expect(extractMarkdownLinks(sample)).toEqual(['LICENSE', 'ASSETS.md#group-details'])
  })

  it('uses npm-safe canonical links for repo-root asset docs in @pascal-app/viewer README', () => {
    const viewerReadme = readFileSync(join(repoRoot, 'packages/viewer/README.md'), 'utf8')
    const licenseSection = viewerReadme.slice(viewerReadme.lastIndexOf('## License'))
    expect(licenseSection).toContain('[`LICENSE`](LICENSE)')
    expect(licenseSection).toContain('https://github.com/pascalorg/editor/blob/main/ASSETS.md')
    expect(licenseSection).not.toContain('(../../ASSETS.md)')
    expect(licenseSection).not.toContain('(../../apps/editor/public)')
  })

  it('covers every top-level folder and root file under apps/editor/public on exact path boundaries', () => {
    const publicRoot = join(repoRoot, 'apps/editor/public')
    const entries = readdirSync(publicRoot, { withFileTypes: true })

    const documentedRootFiles = new Set<string>()
    for (const match of assetsDoc.matchAll(
      /apps\/editor\/public\/([A-Za-z0-9._-]+\.[A-Za-z0-9]+)/gu,
    )) {
      documentedRootFiles.add(match[1]!)
    }
    for (const match of assetsDoc.matchAll(/apps\/editor\/public\/\{([^}]+)\}(\.[A-Za-z0-9]+)/gu)) {
      const ext = match[2]!
      for (const stem of match[1]!.split(',')) {
        documentedRootFiles.add(`${stem.trim()}${ext}`)
      }
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const boundary = new RegExp(
          `apps/editor/public/${escapeRegExp(entry.name)}(?=[/\`\\s)]|$)`,
          'u',
        )
        expect([entry.name, boundary.test(assetsDoc)]).toEqual([entry.name, true])
      } else if (entry.isFile()) {
        const coveredByPascalWildcard =
          /^pascal[A-Za-z0-9._-]*\.svg$/u.test(entry.name) &&
          assetsDoc.includes('apps/editor/public/pascal*.svg')
        expect([
          entry.name,
          documentedRootFiles.has(entry.name) || coveredByPascalWildcard,
        ]).toEqual([entry.name, true])
      }
    }

    for (const audioEntry of readdirSync(join(publicRoot, 'audios'), { withFileTypes: true })) {
      if (!audioEntry.isDirectory()) continue
      const audioBoundary = new RegExp(
        `apps/editor/public/audios/${escapeRegExp(audioEntry.name)}(?=[/\`\\s)]|$)`,
        'u',
      )
      const covered =
        audioBoundary.test(assetsDoc) || assetsDoc.includes('apps/editor/public/audios/**')
      expect([`audios/${audioEntry.name}`, covered]).toEqual([`audios/${audioEntry.name}`, true])
    }
  })

  it('locks exact file lists for every verified open-licensed asset group so new files require review', () => {
    const verifiedGroups: Record<string, string[]> = {
      'apps/editor/public/hdri': [
        'meadow_2_1k.hdr',
        'photo_studio_loft_hall_1k.hdr',
        'venice_sunset_1k.hdr',
      ],
      'apps/editor/public/fonts': [
        'LICENSE-Geist.txt',
        'LICENSE-PlusJakartaSans.txt',
        'PlusJakartaSans-SemiBold.ttf',
        'geist-regular.ttf',
      ],
      'apps/editor/app/fonts': ['GeistMonoVF.woff', 'GeistVF.woff', 'LICENSE.txt'],
      'packages/editor/src/lib/floorplan/pdf-fonts': [
        'GeistMono-Bold.ttf',
        'GeistMono-Regular.ttf',
        'LICENSE-GeistMono.txt',
        'LICENSE-LiberationSans.txt',
        'LiberationSans-Bold.ttf',
        'LiberationSans-Regular.ttf',
      ],
      'apps/editor/public/items/urinal': [
        'README.md',
        'floor-plan.png',
        'model.glb',
        'thumbnail.png',
      ],
      'docs/media/next-demo': [
        'LICENSE.md',
        'README.md',
        'cutview.gif',
        'environment.gif',
        'exploded.gif',
        'interactions.gif',
        'walkthrough.gif',
        'xray.gif',
      ],
    }

    for (const [relDir, expectedFiles] of Object.entries(verifiedGroups)) {
      const actualFiles = listFilesRecursive(join(repoRoot, relDir))
      expect([relDir, actualFiles]).toEqual([relDir, expectedFiles])
    }

    // Verify adjacent OFL-1.1 notice for bundled Geist WOFF files (which omit embedded nameID 0/13/14).
    const appFontsLicense = readFileSync(
      join(repoRoot, 'apps/editor/app/fonts/LICENSE.txt'),
      'utf8',
    )
    const pdfGeistLicense = readFileSync(
      join(repoRoot, 'packages/editor/src/lib/floorplan/pdf-fonts/LICENSE-GeistMono.txt'),
      'utf8',
    )
    expect(appFontsLicense).toBe(pdfGeistLicense)
    expect(appFontsLicense).toContain(
      'Copyright (c) 2023 Vercel, in collaboration with basement.studio',
    )
    expect(appFontsLicense).toContain('SIL OPEN FONT LICENSE Version 1.1')

    // Verify full OFL-1.1 license files bundled adjacent to apps/editor/public/fonts/*.ttf.
    const publicGeistLicense = readFileSync(
      join(repoRoot, 'apps/editor/public/fonts/LICENSE-Geist.txt'),
      'utf8',
    )
    expect(publicGeistLicense).toBe(pdfGeistLicense)

    const publicJakartaLicense = readFileSync(
      join(repoRoot, 'apps/editor/public/fonts/LICENSE-PlusJakartaSans.txt'),
      'utf8',
    )
    expect(publicJakartaLicense).toContain(
      'Copyright 2020 The Plus Jakarta Sans Project Authors (https://github.com/tokotype/PlusJakartaSans)',
    )
    expect(publicJakartaLicense).toContain('SIL OPEN FONT LICENSE Version 1.1')
  })

  it('keeps the MIT synthesized SFX list and upstream Raphael Salaja MIT notice in sync', () => {
    const turnScript = readFileSync(join(repoRoot, 'scripts/synth-turn-cues.ts'), 'utf8')
    const viewerScript = readFileSync(join(repoRoot, 'scripts/synth-viewer-cues.ts'), 'utf8')
    const scriptedFiles = [
      ...new Set(
        [...`${turnScript}\n${viewerScript}`.matchAll(/file:\s*'([^']+\.mp3)'/gu)].map(
          (match) => match[1]!,
        ),
      ),
    ].sort()

    expect(scriptedFiles).toEqual([
      'door_swing.mp3',
      'switch_off.mp3',
      'switch_on.mp3',
      'turn_done.mp3',
      'turn_failed.mp3',
      'turn_needs_input.mp3',
      'viewer_deselect.mp3',
      'viewer_hover.mp3',
      'viewer_select.mp3',
    ])

    // Two-way equality: ASSETS.md summary row must neither miss a scripted cue nor over-claim an
    // unlicensed cue from apps/editor/public/audios/sfx as MIT.
    const sfxBraceMatch = assetsDoc.match(/apps\/editor\/public\/audios\/sfx\/\{([^}]+)\}\.mp3/u)
    expect(sfxBraceMatch).not.toBeNull()
    const documentedMitSfx = sfxBraceMatch![1]!
      .split(',')
      .map((stem) => `${stem.trim()}.mp3`)
      .sort()
    expect(documentedMitSfx).toEqual(scriptedFiles)

    for (const cue of scriptedFiles) {
      expect(existsSync(join(repoRoot, 'apps/editor/public/audios/sfx', cue))).toBe(true)
      expect(assetsDoc).toContain(`\`${cue}\``)
    }

    // Filenames alone do not establish a licence: verify the upstream MIT notice is recorded in
    // both scripts/synth-viewer-cues.ts and ASSETS.md.
    for (const text of [viewerScript, assetsDoc]) {
      expect(text).toContain('Copyright (c) 2026 Raphael Salaja')
      expect(text).toContain('Permission is hereby granted, free of charge')
    }
  })

  it('keeps material-preview mesh and recorded material_tap_* cues aligned with ASSETS.md', () => {
    expect(listFilesRecursive(join(repoRoot, 'apps/editor/public/material-preview'))).toEqual([
      'cloth-drape.glb',
    ])
    expect(assetsDoc).toContain('`apps/editor/public/material-preview/cloth-drape.glb`')

    const actualTapFiles = readdirSync(join(repoRoot, 'apps/editor/public/audios/sfx'))
      .filter((name) => name.startsWith('material_tap_') && name.endsWith('.mp3'))
      .sort()
    const tapBraceMatch = assetsDoc.match(/material_tap_\{([^}]+)\}\.mp3/u)
    expect(tapBraceMatch).not.toBeNull()
    const documentedTapFiles = tapBraceMatch![1]!
      .split(',')
      .map((stem) => `material_tap_${stem.trim()}.mp3`)
      .sort()
    expect(documentedTapFiles).toEqual(actualTapFiles)
  })

  it('lists only genuinely map-less MATERIAL_CATALOG presets as procedural MIT finishes', () => {
    const byId = new Map(MATERIAL_CATALOG.map((item) => [item.id, item]))

    // Verify the blanket `preset-*` claim in ASSETS.md holds for every preset-* entry in core.
    const presetItems = MATERIAL_CATALOG.filter((item) => item.id.startsWith('preset-'))
    expect(presetItems.length).toBeGreaterThan(0)
    for (const item of presetItems) {
      expect([item.id, Object.keys(item.preset.maps ?? {})]).toEqual([item.id, []])
    }

    // Verify every catalog ID named inside the "MIT alternative in code" bullet has zero maps.
    const mitAlternativeLine = assetsDoc
      .split('\n')
      .find((line) => line.includes('**MIT alternative in code**:'))
    expect(mitAlternativeLine).toBeDefined()
    const mentionedCatalogIds = [...mitAlternativeLine!.matchAll(/`([a-z0-9-]+)`/gu)]
      .map((match) => match[1]!)
      .filter((token) => byId.has(token))

    expect(mentionedCatalogIds.sort()).toEqual([
      'metal-black',
      'metal-brass',
      'metal-bronze',
      'metal-chrome',
      'preset-glass',
      'preset-glass-frosted',
      'preset-glass-tinted',
      'preset-metal',
    ])
    for (const id of mentionedCatalogIds) {
      expect([id, Object.keys(byId.get(id)!.preset.maps ?? {})]).toEqual([id, []])
    }
  })

  it('matches getViewerConfig() behavior where NEXT_PUBLIC_ASSETS_CDN_URL leaves sfxBaseUrl and iconsBaseUrl on editor.pascal.app unless configured', () => {
    // Simulate prior module-level bootstrap state before beforeEach/reset safety.
    configureViewer({ sfxBaseUrl: '/audios/sfx', iconsBaseUrl: '/icons' })
    resetViewerTestState()

    process.env.NEXT_PUBLIC_ASSETS_CDN_URL = 'https://assets.example.com'
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://storage.example.com'

    const envOnly = getViewerConfig()
    expect(envOnly.assetsBaseUrl).toBe('https://assets.example.com')
    expect(envOnly.storageUrl).toBe('https://storage.example.com')
    expect(envOnly.sfxBaseUrl).toBe(`${ASSETS_CDN_URL}/audios/sfx`)
    expect(envOnly.iconsBaseUrl).toBe(`${ASSETS_CDN_URL}/icons`)

    configureViewer({
      assetsBaseUrl: 'https://assets.example.com',
      storageUrl: 'https://storage.example.com',
      sfxBaseUrl: 'https://assets.example.com/audios/sfx',
      iconsBaseUrl: 'https://assets.example.com/icons',
    })
    const explicit = getViewerConfig()
    expect(explicit.sfxBaseUrl).toBe('https://assets.example.com/audios/sfx')
    expect(explicit.iconsBaseUrl).toBe('https://assets.example.com/icons')
  })
})
