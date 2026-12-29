export const living = {
  name: 'Living',
  polygon: [
    [0, 0],
    [6, 0],
    [6, 4],
    [0, 4],
  ],
  doors: [{ wallIndex: 2, t: 0.75 }],
  windows: [{ wallIndex: 2, t: 0.25 }],
}

export const kitchen = {
  name: 'Kitchen',
  polygon: [
    [0, 4],
    [3, 4],
    [3, 7],
    [0, 7],
  ],
  windows: [{ wallIndex: 1, t: 0.5 }],
}

export function splitRoomBatch(onRefusal: 'stop' | 'skip') {
  const rooms = [living, kitchen]
  if (onRefusal === 'skip') rooms.push({ ...kitchen, name: 'Duplicate' })
  return { rooms, onRefusal }
}
