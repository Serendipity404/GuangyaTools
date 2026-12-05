import { describe, expect, it } from 'vitest'
import { cycleFrameIndex } from './videoCoverGalleryNavigation'

describe('cycleFrameIndex', () => {
  it('wraps next from the last frame to the first', () => {
    expect(cycleFrameIndex(4, 1, 5)).toBe(0)
  })

  it('wraps previous from the first frame to the last', () => {
    expect(cycleFrameIndex(0, -1, 5)).toBe(4)
  })

  it('moves in either direction and handles larger deltas', () => {
    expect(cycleFrameIndex(1, 1, 5)).toBe(2)
    expect(cycleFrameIndex(1, -2, 5)).toBe(4)
    expect(cycleFrameIndex(3, 7, 5)).toBe(0)
  })

  it('returns no active frame for an empty collection', () => {
    expect(cycleFrameIndex(0, 1, 0)).toBe(-1)
  })
})
