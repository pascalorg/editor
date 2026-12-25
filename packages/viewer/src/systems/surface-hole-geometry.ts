import {
  type PolygonBooleanPoint2D as Point2D,
  pointInPolygon2D,
  polygonsIntersect,
  unionPolygons,
} from '@pascal-app/core'

export function mergeSurfaceHolePolygons(holes: Point2D[][]): Point2D[][] {
  return unionPolygons(holes)
}

/** A hole a triangulator can take as one: it neither touches nor crosses the outline. */
export function isStrictInteriorHole(contour: Point2D[], hole: Point2D[]) {
  return (
    hole.every((point) => pointInPolygon2D(point, contour, { includeBoundary: false })) &&
    !polygonsIntersect(contour, hole)
  )
}
