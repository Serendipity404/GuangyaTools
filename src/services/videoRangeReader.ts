// Block offsets are JS numbers (not 32-bit bitwise offsets). OpenDML files can exceed 4 GiB.
export const BLOCK_BYTES = 512 * 1024
export const READ_LIMIT = 32
export const BYTE_LIMIT = 16 * 1024 * 1024
export type ReadFailure = 'range' | 'budget' | 'network' | 'signature'
export class RangeReadError extends Error {
  constructor(readonly reason: ReadFailure) { super(reason) }
}

export class VideoRangeReader {
  private cache = new Map<number, Uint8Array>()
  size = 0
  constructor(private url: string, private signal?: AbortSignal, private budget = { requests: 0, reserved: 0 }) {}

  private async request(start?: number, end?: number) {
    this.signal?.throwIfAborted()
    if (++this.budget.requests > READ_LIMIT) throw new RangeReadError('budget')
    const response = await fetch(this.url, {
      method: start === undefined ? 'HEAD' : 'GET',
      headers: start === undefined ? {} : { Range: `bytes=${start}-${end}` },
      credentials: 'omit', referrerPolicy: 'no-referrer', signal: this.signal,
    })
    if ([401, 403].includes(response.status)) {
      await response.body?.cancel()
      throw new RangeReadError('signature')
    }
    return response
  }

  async open(knownSize?: number) {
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

  private async block(start: number): Promise<Uint8Array> {
    const hit = this.cache.get(start)
    if (hit) return hit
    const length = Math.min(this.size - start, BLOCK_BYTES)
    this.budget.reserved += length
    if (this.budget.reserved > BYTE_LIMIT) throw new RangeReadError('budget')
    const end = start + length - 1
    const response = await this.request(start, end)
    const range = response.headers.get('content-range')
    const advertised = response.headers.get('content-length')
    if (response.status !== 206 || !response.body || (range !== null && range.toLowerCase() !== `bytes ${start}-${end}/${this.size}`)
        || (advertised !== null && Number(advertised) !== length) || (!range && !advertised)) {
      await response.body?.cancel()
      throw new RangeReadError(response.status >= 500 ? 'network' : 'range')
    }
    const reader = response.body.getReader()
    const bytes = new Uint8Array(length)
    let used = 0
    try {
      while (used < length) {
        const { done, value } = await reader.read()
        if (done || value.length > length - used) throw new RangeReadError('range')
        bytes.set(value, used)
        used += value.length
      }
    } finally { await reader.cancel() }
    this.cache.set(start, bytes)
    return bytes
  }

  async read(offset: number, length: number) {
    this.signal?.throwIfAborted()
    if (!Number.isSafeInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0
      || length > 4 * 1024 * 1024 || offset + length > this.size) throw new RangeReadError('range')
    const bytes = new Uint8Array(length)
    for (let used = 0; used < length;) {
      const current = offset + used
      const start = Math.floor(current / BLOCK_BYTES) * BLOCK_BYTES
      const block = await this.block(start)
      const take = Math.min(length - used, block.length - (current - start))
      bytes.set(block.subarray(current - start, current - start + take), used)
      used += take
    }
    return bytes
  }
}
