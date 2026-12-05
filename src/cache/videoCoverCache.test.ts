import { describe, expect, it, vi } from 'vitest'
import { VideoCoverCache, buildCacheKey, buildCacheKeys } from './videoCoverCache'

describe('video cover cache keys', () => {
  it('is deterministic and does not expose the content identity', async () => {
    const identity = 'fixture-content-identity'
    const first = await buildCacheKey(identity, 12.5)
    const second = await buildCacheKey(identity, 12.5)
    expect(first).toBe(second)
    expect(first).not.toContain(identity)
    expect(await buildCacheKey(identity, 13)).not.toBe(first)
  })

  it('hashes the identity once per batch and keeps deterministic per-time keys', async () => {
    const identity = 'fixture-content-identity'
    const digestSpy = globalThis.crypto?.subtle
      ? vi.spyOn(globalThis.crypto.subtle, 'digest')
      : undefined
    const keys = await buildCacheKeys(identity, [20, 32, 44, 56, 68])
    if (digestSpy) {
      expect(digestSpy).toHaveBeenCalledTimes(1)
      digestSpy.mockRestore()
    }
    // All keys share the same identity hash prefix and match the per-key form.
    expect(new Set(keys.map(key => key.split(':')[0])).size).toBe(1)
    expect(keys[0]).toBe(await buildCacheKey(identity, 20))
    expect(keys[4]).toBe(await buildCacheKey(identity, 68))
  })

  it('round-trips WebP blobs through IndexedDB', async () => {
    const cache = new VideoCoverCache()
    const frame = {
      blob: new Blob(['fixture-image'], { type: 'image/webp' }),
      width: 320,
      height: 180,
      seekTime: 20,
    }
    await cache.setMany('fixture-round-trip', [frame])
    const [cached] = await cache.getMany('fixture-round-trip', [20])
    expect(cached).toMatchObject({ width: 320, height: 180, seekTime: 20 })
    expect(cached?.blob.type).toBe('image/webp')
    cache.close()
  })
})
