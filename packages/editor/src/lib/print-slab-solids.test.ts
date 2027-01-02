import { describe, expect, test } from 'bun:test'
import { SlabNode } from '@pascal-app/core'
import { disposeObject3DResources } from '@pascal-app/viewer'
import * as THREE from 'three'
import { exportSceneToPrintStl } from './print-export'
import { compileManifoldMeshData } from './print-shell-compiler-manifold-core'
import { compileSemanticPrintShellWithManifold } from './print-shell-compiler-manifold-worker'
import { buildPrintableSlabSolids } from './print-slab-solids'

describe('buildPrintableSlabSolids', () => {
  test('builds a closed outward-wound manifold solid for both CCW and CW slab polygons', async () => {
    const ccw = SlabNode.parse({
      id: 'slab_ccw',
      elevation: 0.2,
      thickness: 0.2,
      polygon: [
        [-2, -1.5],
        [2, -1.5],
        [2, 1.5],
        [-2, 1.5],
      ],
    })
    const cw = SlabNode.parse({
      id: 'slab_cw',
      elevation: 0.2,
      thickness: 0.2,
      polygon: [
        [-2, -1.5],
        [-2, 1.5],
        [2, 1.5],
        [2, -1.5],
      ],
    })

    for (const slab of [ccw, cw]) {
      const result = buildPrintableSlabSolids(slab)
      expect(result.status).toBe('ready')
      if (result.status !== 'ready') continue
      try {
        const compiled = await compileSemanticPrintShellWithManifold(
          result.object,
          { [slab.id]: slab },
          { runner: compileManifoldMeshData },
        )
        expect(compiled.status).toBe('compiled')
        const exported = exportSceneToPrintStl(compiled.scene!, {
          scale: 100,
          compiled: true,
          indexedTopology: true,
        })
        expect(exported.report.status).toBe('pass')
        expect(exported.report.boundaryEdgeCount).toBe(0)
        expect(exported.report.nonManifoldEdgeCount).toBe(0)
        expect(exported.report.invertedWinding).toBe(false)
        // 4m x 3m x 0.2m at 1:100 => 40mm x 30mm x 2mm = 2400 mm^3
        expect(exported.report.volumeMm3).toBeCloseTo(2400, 1)
        if (compiled.scene) disposeObject3DResources(compiled.scene)
      } finally {
        disposeObject3DResources(result.object)
      }
    }
  })

  test('builds a single-sided manifold solid when the slab contains an interior hole', async () => {
    const slabWithHole = SlabNode.parse({
      id: 'slab_hole',
      elevation: 0.2,
      thickness: 0.2,
      polygon: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
      holes: [
        [
          [-0.5, -0.5],
          [0.5, -0.5],
          [0.5, 0.5],
          [-0.5, 0.5],
        ],
      ],
    })

    const result = buildPrintableSlabSolids(slabWithHole)
    expect(result.status).toBe('ready')
    if (result.status !== 'ready') return
    try {
      const compiled = await compileSemanticPrintShellWithManifold(
        result.object,
        { [slabWithHole.id]: slabWithHole },
        { runner: compileManifoldMeshData },
      )
      expect(compiled.status).toBe('compiled')
      const exported = exportSceneToPrintStl(compiled.scene!, {
        scale: 100,
        compiled: true,
        indexedTopology: true,
      })
      expect(exported.report.status).toBe('pass')
      expect(exported.report.boundaryEdgeCount).toBe(0)
      expect(exported.report.nonManifoldEdgeCount).toBe(0)
      expect(exported.report.invertedWinding).toBe(false)
      // (4*4 - 1*1) * 0.2 m^3 = 3 m^3 at 1:100 => 3000 mm^3
      expect(exported.report.volumeMm3).toBeCloseTo(3000, 1)
      if (compiled.scene) disposeObject3DResources(compiled.scene)
    } finally {
      disposeObject3DResources(result.object)
    }
  })

  test('replaces split open display meshes on a slab node during Manifold compilation', async () => {
    const slab = SlabNode.parse({
      id: 'slab_split_display',
      elevation: 0.2,
      thickness: 0.2,
      polygon: [
        [-2, -1.5],
        [2, -1.5],
        [2, 1.5],
        [-2, 1.5],
      ],
    })
    const root = new THREE.Group()
    const slabGroup = new THREE.Group()
    slabGroup.userData = { pascalId: slab.id }
    const openTop = new THREE.Mesh(new THREE.PlaneGeometry(4, 3))
    openTop.rotation.x = -Math.PI / 2
    openTop.position.y = 0.2
    const openUnderside = new THREE.Mesh(new THREE.PlaneGeometry(4, 3))
    openUnderside.rotation.x = Math.PI / 2
    slabGroup.add(openTop, openUnderside)
    root.add(slabGroup)

    try {
      const compiled = await compileSemanticPrintShellWithManifold(
        root,
        { [slab.id]: slab },
        { runner: compileManifoldMeshData },
      )
      expect(compiled.status).toBe('compiled')
      expect(compiled.sourceNodeIds).toEqual([slab.id])
      if (compiled.scene) disposeObject3DResources(compiled.scene)
    } finally {
      disposeObject3DResources(root)
    }
  })

  test('blocks recessed and degenerate slabs with clear diagnostics', () => {
    const recessed = SlabNode.parse({
      id: 'slab_pool',
      recessed: true,
      elevation: -1.2,
      thickness: 0.2,
      polygon: [
        [-2, -1.5],
        [2, -1.5],
        [2, 1.5],
        [-2, 1.5],
      ],
    })
    const recessedResult = buildPrintableSlabSolids(recessed)
    expect(recessedResult.status).toBe('blocked')
    if (recessedResult.status === 'blocked') {
      expect(recessedResult.diagnostics[0]?.code).toBe('unsupported_slab_print_recessed')
    }

    const collapsed = SlabNode.parse({
      id: 'slab_collapsed',
      elevation: 0.2,
      thickness: 0.2,
      polygon: [
        [0, 0],
        [1, 0],
        [2, 0],
      ],
    })
    const collapsedResult = buildPrintableSlabSolids(collapsed)
    expect(collapsedResult.status).toBe('blocked')
    if (collapsedResult.status === 'blocked') {
      expect(collapsedResult.diagnostics[0]?.code).toBe('invalid_slab_print_dimensions')
    }
  })
})
