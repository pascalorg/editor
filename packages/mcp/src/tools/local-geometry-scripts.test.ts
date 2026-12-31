import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localGeometryScripts } from './local-geometry-scripts'

const CABINET_CODE = readFileSync(
  new URL('../../../geometry-script/src/__fixtures__/forma/cabinet.forma', import.meta.url),
  'utf8',
)

describe('localGeometryScripts forma backend', () => {
  test('refuses forma scripts when PASCAL_FORMA is unset', async () => {
    const prev = process.env.PASCAL_FORMA
    delete process.env.PASCAL_FORMA
    const dir = mkdtempSync(join(tmpdir(), 'pascal-mcp-forma-'))
    try {
      const host = localGeometryScripts(dir)
      await expect(
        host.compile({ code: CABINET_CODE, language: 'forma', params: { width: 1.5 } }),
      ).rejects.toThrow('PASCAL_FORMA')
    } finally {
      if (prev === undefined) delete process.env.PASCAL_FORMA
      else process.env.PASCAL_FORMA = prev
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const formaBin = process.env.PASCAL_FORMA ?? ''
  test.skipIf(!formaBin || !existsSync(formaBin))(
    'compiles a forma module end-to-end when PASCAL_FORMA is set',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pascal-mcp-forma-'))
      try {
        const host = localGeometryScripts(dir)
        const result = await host.compile({
          code: CABINET_CODE,
          language: 'forma',
          params: { width: 1.5 },
        })
        expect(result.language).toBe('forma')
        expect(result.mount).toBe('floor')
        expect(result.params).toEqual({ width: 1.5 })
        expect(result.glb.byteLength).toBeGreaterThan(100)
        expect(result.manifest.parts.map((p) => p.id).sort()).toEqual([
          'body',
          'door_left',
          'door_right',
        ])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})
