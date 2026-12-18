// Block offsets are JS numbers (not 32-bit bitwise offsets). OpenDML files can exceed 4 GiB.
export const BLOCK_BYTES = 512 * 1024
export const READ_LIMIT = 32
export const BYTE_LIMIT = 16 * 1024 * 1024
// Playback trades more memory for fewer round trips and parallel look-ahead. The
// thumbnail path keeps its original 512 KiB blocks and strict 32-request / 16 MiB budget.
export const PLAYBACK_BLOCK_BYTES = 1024 * 1024
export const PLAYBACK_CACHE_BLOCKS = 24
export const PLAYBACK_PREFETCH_BLOCKS = 16
export const PLAYBACK_CONCURRENCY = 4
export type ReadFailure = 'range' | 'budget' | 'network' | 'signature'
export class RangeReadError extends Error {
  constructor(readonly reason: ReadFailure) { super(reason) }
}

interface InflightBlock {
  promise: Promise<Uint8Array>
  controller: AbortController
  kind: 'demand' | 'prefetch'
}

export class VideoRangeReader {
  private cache = new Map<number, Uint8Array>()
  private inflight = new Map<number, InflightBlock>()
  private lifetime?: AbortController
  private abortListener?: () => void
  private lastReadBlock?: number
  private prefetchGeneration = 0
  private closed = false
  size = 0
  constructor(private url: string, private signal?: AbortSignal, private budget = { requests: 0, reserved: 0 },
    private mode: 'thumbnail' | 'playback' = 'thumbnail') {
    if (mode === 'playback') {
      this.lifetime = new AbortController()
      if (signal?.aborted) this.lifetime.abort()
      else if (signal) {
        this.abortListener = () => this.close()
        signal.addEventListener('abort', this.abortListener, { once: true })
      }
    }
  }

  private get blockBytes() {
    return this.mode === 'playback' ? PLAYBACK_BLOCK_BYTES : BLOCK_BYTES
  }

  private async request(start?: number, end?: number, signal = this.signal) {
    signal?.throwIfAborted()
    if (this.mode === 'thumbnail' && ++this.budget.requests > READ_LIMIT) throw new RangeReadError('budget')
    const response = await fetch(this.url, {
      method: start === undefined ? 'HEAD' : 'GET',
      headers: start === undefined ? {} : { Range: `bytes=${start}-${end}` },
      credentials: 'omit', referrerPolicy: 'no-referrer', signal,
    })
    if ([401, 403].includes(response.status)) {
      await response.body?.cancel()
      throw new RangeReadError('signature')
    }
    return response
  }

  async open(knownSize?: number) {
    if (this.closed) throw new DOMException('Video range reader closed', 'AbortError')
    if (knownSize && Number.isSafeInteger(knownSize) && knownSize > 0) {
      this.size = knownSize
      return this.size
    }
    // The Guangya CDN can hide Content-Range from CORS but expose Content-Length on HEAD.
    const head = await this.request().catch(error => {
      if (error instanceof RangeReadError || this.signal?.aborted) throw error
    })
    if (head?.status === 200) this.size = Number(head.headers.get('content-length'))
    if (!(this.size > 0 && Number.isSafeInteger(this.size))) {
      const probe = await this.request(0, 0)
      await probe.body?.cancel()
      const range = /^bytes 0-0\/(\d+)$/i.exec(probe.headers.get('content-range') ?? '')
      this.size = Number(range?.[1])
      if (probe.status !== 206 || !Number.isSafeInteger(this.size) || this.size <= 0) throw new RangeReadError('range')
    }
    return this.size
  }

  private cached(start: number) {
    const hit = this.cache.get(start)
    if (hit && this.mode === 'playback') {
      // Map insertion order is the LRU order for playback blocks.
      this.cache.delete(start)
      this.cache.set(start, hit)
    }
    return hit
  }

  private store(start: number, bytes: Uint8Array) {
    if (this.cache.has(start)) this.cache.delete(start)
    this.cache.set(start, bytes)
    if (this.mode === 'playback') {
      while (this.cache.size > PLAYBACK_CACHE_BLOCKS) {
        // A prefetched block can be older than every recently consumed block.
        // Evict outside the forward window first, preserving LRU order there.
        const cursor = this.lastReadBlock ?? start
        for (const offset of this.cache.keys()) {
          if (offset >= cursor && offset <= cursor + PLAYBACK_PREFETCH_BLOCKS * this.blockBytes) continue
          this.cache.delete(offset)
          break
        }
      }
    }
  }

  async readSlice(start: number, length: number, signal = this.signal) {
    if (this.closed || !Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0 || start + length > this.size || length > BYTE_LIMIT)
      throw new RangeReadError('range')
    if (this.mode === 'thumbnail') {
      this.budget.reserved += length
      if (this.budget.reserved > BYTE_LIMIT) throw new RangeReadError('budget')
    }
    const end = start + length - 1
    const response = await this.request(start, end, signal)
    signal?.throwIfAborted()
    const range = response.headers.get('content-range')
    const advertised = response.headers.get('content-length')
    if (response.status !== 206 || !response.body || (range !== null && range.toLowerCase() !== `bytes ${start}-${end}/${this.size}`)
        || (advertised !== null && Number(advertised) !== length) || (!range && !advertised)) {
      await response.body?.cancel().catch(() => {})
      throw new RangeReadError(response.status >= 500 ? 'network' : 'range')
    }
    const reader = response.body.getReader()
    const bytes = new Uint8Array(length)
    let used = 0
    try {
      while (used < length) {
        signal?.throwIfAborted()
        const { done, value } = await reader.read()
        if (done || value.length > length - used) throw new RangeReadError('range')
        bytes.set(value, used)
        used += value.length
      }
      signal?.throwIfAborted()
      return bytes
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  private fetchBlock(start: number, signal?: AbortSignal) {
    return this.readSlice(start, Math.min(this.size - start, this.blockBytes), signal)
  }

  private controllerFor() {
    const controller = new AbortController()
    const lifetime = this.lifetime!
    const onAbort = () => controller.abort()
    if (lifetime.signal.aborted) controller.abort()
    else lifetime.signal.addEventListener('abort', onAbort, { once: true })
    return { controller, unlink: () => lifetime.signal.removeEventListener('abort', onAbort) }
  }

  private block(start: number, kind: 'demand' | 'prefetch' = 'demand'): Promise<Uint8Array> {
    const hit = this.cached(start)
    if (hit) return Promise.resolve(hit)
    if (this.mode === 'thumbnail') {
      return this.fetchBlock(start, this.signal).then(bytes => {
        this.store(start, bytes)
        return bytes
      })
    }
    const existing = this.inflight.get(start)
    if (existing) return existing.promise
    const { controller, unlink } = this.controllerFor()
    const promise = this.fetchBlock(start, controller.signal).then(bytes => {
      controller.signal.throwIfAborted()
      if (this.closed) throw new DOMException('Video range reader closed', 'AbortError')
      this.store(start, bytes)
      return bytes
    }).finally(() => {
      const current = this.inflight.get(start)
      if (current?.promise === promise) this.inflight.delete(start)
      unlink()
    })
    this.inflight.set(start, { promise, controller, kind })
    return promise
  }

  private cancelInflight() {
    // Invalidate completion callbacks from the old playback direction/position.
    this.prefetchGeneration++
    const entries = [...this.inflight.values()]
    this.inflight.clear()
    for (const entry of entries) entry.controller.abort()
  }

  private schedulePrefetch(blockStart: number) {
    if (this.mode !== 'playback' || this.closed || blockStart !== this.lastReadBlock) return
    const generation = this.prefetchGeneration
    for (let i = 1; i <= PLAYBACK_PREFETCH_BLOCKS; i++) {
      const start = blockStart + i * this.blockBytes
      if (start >= this.size) break
      if (this.cache.has(start) || this.inflight.has(start)) continue
      if (this.inflight.size >= PLAYBACK_CONCURRENCY) break
      void this.block(start, 'prefetch').then(() => {
        // Keep the look-ahead window full even when the demuxer already has
        // enough packets and temporarily stops issuing demand reads.
        if (this.closed || generation !== this.prefetchGeneration) return
        if (this.lastReadBlock !== undefined) this.schedulePrefetch(this.lastReadBlock)
      }, () => {
        // A later demand read retries the block and reports any real failure.
      })
    }
  }

  private detectSeek(firstBlockStart: number) {
    if (this.mode !== 'playback') return
    if (this.lastReadBlock !== undefined) {
      const delta = firstBlockStart - this.lastReadBlock
      // Same block or the immediate next block is sequential playback. Anything
      // else is a seek: cancel obsolete look-ahead / old-position reads.
      if (delta !== 0 && delta !== this.blockBytes) this.cancelInflight()
    }
    this.lastReadBlock = firstBlockStart
  }

  async read(offset: number, length: number) {
    if (this.closed) throw new DOMException('Video range reader closed', 'AbortError')
    this.signal?.throwIfAborted()
    if (!Number.isSafeInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0
      || length > 4 * 1024 * 1024 || offset + length > this.size) throw new RangeReadError('range')
    const blockBytes = this.blockBytes
    const firstBlock = Math.floor(offset / blockBytes) * blockBytes
    this.detectSeek(firstBlock)
    const bytes = new Uint8Array(length)
    let lastBlock = firstBlock
    for (let used = 0; used < length;) {
      const current = offset + used
      const start = Math.floor(current / blockBytes) * blockBytes
      const pending = this.block(start)
      if (this.mode === 'playback') this.schedulePrefetch(start)
      const block = await pending
      lastBlock = start
      const take = Math.min(length - used, block.length - (current - start))
      bytes.set(block.subarray(current - start, current - start + take), used)
      used += take
    }
    if (this.mode === 'playback') {
      this.lastReadBlock = lastBlock
      // Refill the look-ahead window after a demand fetch frees a concurrency slot.
      this.schedulePrefetch(lastBlock)
    }
    return bytes
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.lifetime?.abort()
    if (this.signal && this.abortListener) this.signal.removeEventListener('abort', this.abortListener)
    this.abortListener = undefined
    this.cancelInflight()
    this.cache.clear()
  }
}
