import { expect, test } from 'bun:test'
import { elementBaseKind, GuideScaleReference } from '@pascal-app/core'
import { z } from 'zod'
import { createGuideScaleReference, formatReferenceScaleLabel } from '../../lib/reference-scale'
import {
  formatFloorplanNumber,
  getReferenceScaleInputError,
  parseReferenceScaleLength,
} from './floorplan-panel'

const Core106GuideScaleReference = z.object({
  start: z.tuple([z.number(), z.number()]),
  end: z.tuple([z.number(), z.number()]),
  realLengthMeters: z.number().positive(),
  measuredLengthUnits: z.number().positive(),
  metersPerUnit: z.number().positive(),
  label: z.string(),
})

function runtimeScaleReference(overrides: Record<string, unknown> = {}): GuideScaleReference {
  return {
    start: [0, 0],
    end: [1, 0],
    realLengthMeters: 2.75,
    measuredLengthUnits: 1,
    metersPerUnit: 2.75,
    label: '2.75 m',
    ...overrides,
  } as unknown as GuideScaleReference
}

test('floor-plan reference scales parse with the scoped locale', () => {
  expect(parseReferenceScaleLength('1,000', 'meters', 'fr')).toBe(1)
  expect(parseReferenceScaleLength('1,000', 'meters', 'en')).toBe(1000)
})

test('floor-plan reference scales display with the scoped locale', () => {
  expect(formatFloorplanNumber(2.75, 'fr')).toBe('2,75')
  expect(formatFloorplanNumber(2.75, 'en')).toBe('2.75')
})

test('reference-scale scenes remain compatible and format numeric and legacy labels', () => {
  const reference = createGuideScaleReference(
    {
      start: [0, 0],
      end: [1, 0],
      realLengthMeters: 2.75,
      measuredLengthUnits: 1,
      metersPerUnit: 2.75,
    },
    2.75,
    'meters',
  )

  expect(reference).toEqual({
    start: [0, 0],
    end: [1, 0],
    realLengthMeters: 2.75,
    measuredLengthUnits: 1,
    metersPerUnit: 2.75,
    displayLength: 2.75,
    displayUnit: 'meters',
    label: '2.75 m',
  })
  expect(Core106GuideScaleReference.safeParse(reference).success).toBe(true)
  expect(formatReferenceScaleLabel(reference, 'fr')).toBe('2,75 m')
  expect(formatReferenceScaleLabel(reference, 'en')).toBe('2.75 m')
  const legacyFrenchReference = GuideScaleReference.parse({
    start: [0, 0],
    end: [1, 0],
    realLengthMeters: 2.75,
    measuredLengthUnits: 1,
    metersPerUnit: 2.75,
    label: '2,75 m',
  })
  expect(formatReferenceScaleLabel(legacyFrenchReference, 'en')).toBe('2.75 m')
  expect(
    formatReferenceScaleLabel(
      GuideScaleReference.parse({
        ...legacyFrenchReference,
        label: '2.75 m',
      }),
      'fr',
    ),
  ).toBe('2,75 m')
  expect(
    formatReferenceScaleLabel(
      GuideScaleReference.parse({
        ...legacyFrenchReference,
        label: 'Known span',
      }),
      'fr',
    ),
  ).toBe('Known span')
})

test('oversized legacy reference labels bypass parsing within the input budget', () => {
  const label = `${'1, '.repeat(34_000)}?`
  const reference = runtimeScaleReference({ label })
  const startedAt = performance.now()
  const formatted = formatReferenceScaleLabel(reference, 'en')
  const elapsed = performance.now() - startedAt

  expect(formatted).toBe(label)
  expect(elapsed).toBeLessThan(50)
})

test('reference-scale labels tolerate malformed persisted values', () => {
  expect(formatReferenceScaleLabel(runtimeScaleReference({ label: 42 }), 'en')).toBe('42')
  expect(formatReferenceScaleLabel(runtimeScaleReference({ label: null }), 'en')).toBe('')
  expect(
    formatReferenceScaleLabel(runtimeScaleReference({ label: { toString: null } }), 'en'),
  ).toBe('')
  expect(
    formatReferenceScaleLabel(runtimeScaleReference({ label: Object.create(null) }), 'en'),
  ).toBe('')
  expect(formatReferenceScaleLabel(runtimeScaleReference({ label: Symbol('x') }), 'en')).toBe('')
  expect(formatReferenceScaleLabel(runtimeScaleReference({ label: ['1 m'] }), 'en')).toBe('')
  expect(
    formatReferenceScaleLabel(
      runtimeScaleReference({
        displayLength: 2.75,
        displayUnit: '__proto__',
        label: 'fallback',
      }),
      'en',
    ),
  ).toBe('fallback')
  expect(
    formatReferenceScaleLabel(
      runtimeScaleReference({
        displayLength: 2.75,
        displayUnit: 'constructor',
        label: 'fallback',
      }),
      'en',
    ),
  ).toBe('fallback')
  expect(
    formatReferenceScaleLabel(
      runtimeScaleReference({
        displayLength: Number.POSITIVE_INFINITY,
        displayUnit: 'meters',
        label: 'fallback',
      }),
      'en',
    ),
  ).toBe('fallback')
  expect(
    formatReferenceScaleLabel(
      runtimeScaleReference({
        displayLength: Number.NaN,
        displayUnit: 'meters',
        label: 'fallback',
      }),
      'en',
    ),
  ).toBe('fallback')
})

test('reference-scale schema caps persisted display lengths', () => {
  expect(
    GuideScaleReference.safeParse(
      runtimeScaleReference({
        displayLength: 1_000_000,
        displayUnit: 'meters',
      }),
    ).success,
  ).toBe(true)
  expect(
    GuideScaleReference.safeParse(
      runtimeScaleReference({
        displayLength: 1_000_001,
        displayUnit: 'meters',
      }),
    ).success,
  ).toBe(false)
})

test('reference-scale calibration rejects lengths the schema would not accept', () => {
  expect(getReferenceScaleInputError('1000000', 'meters', 'en')).toBeNull()
  expect(getReferenceScaleInputError('2.75', 'feet', 'en')).toBeNull()
  expect(getReferenceScaleInputError('1000001', 'meters', 'en')).toBe(
    'Length must be at most 1000000 m.',
  )
  expect(getReferenceScaleInputError('1e9', 'centimeters', 'en')).toBe(
    'Length must be at most 1000000 cm.',
  )
  expect(getReferenceScaleInputError('0', 'meters', 'en')).toBe('Length must be greater than 0.')
  expect(getReferenceScaleInputError('', 'meters', 'en')).toBe('Enter the real length of the line.')
})

test('reference-scale creation drops display fields outside the schema range', () => {
  const base = {
    start: [0, 0] as [number, number],
    end: [1, 0] as [number, number],
    realLengthMeters: 2_000_000,
    measuredLengthUnits: 1,
    metersPerUnit: 2_000_000,
  }
  const oversized = createGuideScaleReference(base, 2_000_000, 'meters')
  expect(oversized.displayLength).toBeUndefined()
  expect(oversized.displayUnit).toBeUndefined()
  expect(oversized.label).toBe('2000000 m')
  expect(GuideScaleReference.safeParse(oversized).success).toBe(true)

  const atCap = createGuideScaleReference(base, 1_000_000, 'meters')
  expect(atCap.displayLength).toBe(1_000_000)
  expect(GuideScaleReference.safeParse(atCap).success).toBe(true)
})

test('legacy reference-scale labels accept whitespace runs between digit groups', () => {
  const label = (value: string) =>
    formatReferenceScaleLabel(runtimeScaleReference({ label: value }), 'en')
  expect(label('1  234,5 m')).toBe('1234.5 m')
  expect(label('1 \u00a0234 cm')).toBe('1234 cm')
  expect(label('12\u202f345\t\t678 ft')).toBe('12345678 ft')
  expect(label('1 234 m')).toBe('1234 m')
  expect(label('1  234  ')).toBe('1  234  ')
})

test.each(['door', 'item'] as const)(
  'mounted plan routes %s pointer input through the placement family',
  async (placingKind) => {
    const { Window } = await import('happy-dom')
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const {
      BuildingNode,
      LevelNode,
      WallNode,
      CeilingNode,
      DoorNode,
      ItemNode,
      nodeRegistry,
      registerNode,
      useScene,
    } = await import('@pascal-app/core')
    const { useViewer } = await import('@pascal-app/viewer')
    const { default: useEditor } = await import('../../store/use-editor')
    const { useKeyboard } = await import('../../hooks/use-keyboard')
    const { default: PlacementFamilyTool } = await import('../tools/families/placement-family-tool')
    const { FloorplanPanel } = await import('./floorplan-panel')
    const { sceneLayout } = await import('../../store/view-layout')
    const dom = new Window({ width: 1000, height: 800 })
    const replacements = {
      window: dom,
      document: dom.document,
      Element: dom.Element,
      Node: dom.Node,
      HTMLElement: dom.HTMLElement,
      SVGElement: dom.SVGElement,
      ResizeObserver: dom.ResizeObserver,
      MutationObserver: dom.MutationObserver,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      IS_REACT_ACT_ENVIRONMENT: true,
    }
    const globals = Object.fromEntries(
      Object.keys(replacements).map((key) => [key, Reflect.get(globalThis, key)]),
    )
    const restoreRegistry = nodeRegistry._snapshot()
    const prior = [useScene.getState(), useViewer.getState(), useEditor.getState()] as const
    Object.assign(globalThis, replacements)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    function Keyboard() {
      useKeyboard()
      return null
    }
    try {
      nodeRegistry._reset()
      const building = BuildingNode.parse({})
      const level = LevelNode.parse({ parentId: building.id })
      const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [10, 0] })
      const ceiling = CeilingNode.parse({
        parentId: level.id,
        polygon: [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
        ],
        elevation: 3,
      })
      useScene
        .getState()
        .setScene(
          Object.fromEntries([building, level, wall, ceiling].map((node) => [node.id, node])),
          [building.id],
        )
      useScene.getState().invalidateHydration()
      useViewer
        .getState()
        .setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
      for (const [kind, schema, placement] of [
        ['door', DoorNode, { goesOn: [{ facing: 'side', takes: 'passage' }] }],
        ['item', ItemNode, { goesOn: [{ facing: 'down', takes: 'fixing' }] }],
      ] as const) {
        registerNode({
          kind,
          schema,
          elementBase: !!elementBaseKind(kind),
          schemaVersion: elementBaseKind(kind)?.version ?? 1,
          category: 'furnish',
          capabilities: {},
          defaults: () =>
            schema.parse(
              kind === 'item'
                ? {
                    asset: {
                      id: 'lamp',
                      name: 'Lamp',
                      category: 'lighting',
                      src: '/lamp.glb',
                      thumbnail: '',
                      dimensions: [0.2, 0.2, 0.2],
                      attachTo: 'ceiling',
                    },
                  }
                : {},
            ),
          placement,
          preview: async () => ({ default: () => null }),
        } as never)
      }
      useEditor.setState({
        mode: 'build',
        phase: 'building',
        tool: placingKind,
        selectedItem: {
          id: 'lamp',
          name: 'Lamp',
          category: 'lighting',
          src: '/lamp.glb',
          thumbnail: '',
          dimensions: [0.2, 0.2, 0.2],
          attachTo: 'ceiling',
        } as never,
        viewLayouts: { edit: sceneLayout('2d') },
        continuationByContext: { ...prior[2].continuationByContext, point: 'repeat' },
      })
      await act(async () =>
        root.render(
          createElement(
            'div',
            null,
            createElement(Keyboard),
            createElement(PlacementFamilyTool),
            createElement(FloorplanPanel),
          ),
        ),
      )
      const svg = container.querySelector('svg:has([data-floorplan-scene])') as SVGSVGElement
      expect(svg).toBeTruthy()
      const scene = svg.querySelector('[data-floorplan-scene]') as SVGGElement
      scene.getScreenCTM = () => ({ inverse: () => ({}) }) as never
      svg.createSVGPoint = () =>
        ({
          x: 0,
          y: 0,
          matrixTransform(this: { x: number; y: number }) {
            return { x: this.x, y: this.y }
          },
        }) as never
      const click = async (x: number, y: number) => {
        await act(async () => {
          svg.dispatchEvent(
            new dom.PointerEvent('pointermove', {
              bubbles: true,
              clientX: x,
              clientY: y,
              altKey: false,
            }) as never,
          )
        })
        await act(async () => {
          svg.dispatchEvent(
            new dom.MouseEvent('click', {
              bubbles: true,
              clientX: x,
              clientY: y,
              altKey: false,
            }) as never,
          )
        })
      }
      if (placingKind === 'door') {
        await click(3, 0.1)
        expect(useScene.document.byKind('door')).toHaveLength(1)
      } else {
        await click(3, 3)
        expect(useScene.document.byKind('item')[0]).toMatchObject({
          parentId: ceiling.id,
          surfaceBinding: { target: ceiling.id, feature: 'underside' },
        })
      }

      // Paint has no surface on the plan, and a press there says so.
      const { PAINT_ON_PLAN_MESSAGE, usePaintRegionMode } = await import(
        '../../lib/paint-region-mode'
      )
      const press = () =>
        act(async () => {
          svg.dispatchEvent(
            new dom.PointerEvent('pointerdown', { bubbles: true, clientX: 3, clientY: 3 }) as never,
          )
        })
      usePaintRegionMode.getState().setMode('surface')
      await act(async () => useEditor.getState().armToolMode({ mode: 'select' }))
      await press()
      expect(usePaintRegionMode.getState().notice).toBeNull()
      await act(async () => useEditor.getState().armMaterialPaint())
      await press()
      expect(usePaintRegionMode.getState().notice).toBe(PAINT_ON_PLAN_MESSAGE)
      // Drawing part of a floor does work here.
      await act(async () => usePaintRegionMode.getState().setMode('rectangle'))
      await press()
      expect(usePaintRegionMode.getState().notice).toBeNull()
    } finally {
      await act(async () => root.unmount())
      restoreRegistry()
      useScene.setState(prior[0])
      useViewer.setState(prior[1])
      useEditor.setState(prior[2])
      Object.assign(globalThis, globals)
      await dom.happyDOM.close()
    }
  },
)
