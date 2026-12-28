/**
 * One press does one thing, however often it is told of: the mesh under it, the floor and the
 * browser each say that it was let go or clicked.
 */
export function onePress() {
  let press: object = {}
  let answered: object | null = null
  return {
    down(event: object) {
      press = event
    },
    isAnswered: () => answered === press,
    answer() {
      answered = press
    },
  }
}
