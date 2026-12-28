import type { ConstructionDrawingType, MessageDescriptor } from '@pascal-app/core'

export const DRAWING_LABELS: Record<ConstructionDrawingType, MessageDescriptor> = {
  'floor-plan': /* i18n */ {
    id: 'node.constructionDimension.drawing.floorPlan',
    message: 'Floor plan',
  },
  'foundation-plan': /* i18n */ {
    id: 'node.constructionDimension.drawing.foundationPlan',
    message: 'Foundation plan',
  },
  'reflected-ceiling-plan': /* i18n */ {
    id: 'node.constructionDimension.drawing.reflectedCeilingPlan',
    message: 'Reflected ceiling plan',
  },
  'roof-plan': /* i18n */ {
    id: 'node.constructionDimension.drawing.roofPlan',
    message: 'Roof plan',
  },
  'site-plan': /* i18n */ {
    id: 'node.constructionDimension.drawing.sitePlan',
    message: 'Site plan',
  },
}
