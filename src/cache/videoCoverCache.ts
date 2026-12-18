import type { CoverFrame } from '@/types/guangya'

const DATABASE_NAME = 'guangya-video-covers'
const DATABASE_VERSION = 1
const STORE_NAME = 'video-cover-v1'

interface StoredCoverFrame extends CoverFrame {
  key: string
  createdAt: number
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

async function digest(value: string): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const bytes = new TextEncoder().encode(value)
    const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 32)
  }
  return fnv1a(value)
}

export async function buildCacheKeys(contentIdentity: string, seekTimes: number[]): Promise<string[]> {
  const identityHash = await digest(`v1:${contentIdentity}`)
  return seekTimes.map(seekTime => `${identityHash}:${Math.round(seekTime * 1000)}`)
}

export async function buildCacheKey(contentIdentity: string, seekTime: number): Promise<string> {
  return (await buildCacheKeys(contentIdentity, [seekTime]))[0]!
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'))
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'))
  })
}

const PREVIEW_TTL = 7 * 86400_000

export class VideoCoverCache {
  constructor(private readonly previewLimit = 0) {}
  private databasePromise: Promise<IDBDatabase> | undefined

  private open(): Promise<IDBDatabase> {
    if (this.databasePromise)
      return this.databasePromise
    this.databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(this.previewLimit ? 'guangya-timeline-v1' : DATABASE_NAME, DATABASE_VERSION)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME))
          request.result.createObjectStore(STORE_NAME, { keyPath: 'key' }).createIndex('createdAt', 'createdAt')
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'))
    })
    return this.databasePromise
  }

  async getMany(contentIdentity: string, seekTimes: number[], signal?: AbortSignal): Promise<Array<CoverFrame | undefined>> {
    if (signal?.aborted) throw signal.reason ?? new DOMException('操作已取消', 'AbortError')
    const keys = await buildCacheKeys(contentIdentity, seekTimes)
    const database = await this.open()
    if (signal?.aborted) throw signal.reason ?? new DOMException('操作已取消', 'AbortError')
    const transaction = database.transaction(STORE_NAME, 'readonly')
    const store = transaction.objectStore(STORE_NAME)
    const onAbort = () => transaction.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const results = await Promise.all(keys.map(async (key) => {
        const stored = await requestResult(store.get(key)) as StoredCoverFrame | undefined
        if (!stored || (this.previewLimit && Date.now() - stored.createdAt >= PREVIEW_TTL)) return undefined
        const { key: _key, createdAt: _createdAt, ...frame } = stored
        return frame
      }))
      if (signal?.aborted) throw signal.reason ?? new DOMException('操作已取消', 'AbortError')
      return results
    }
    finally { signal?.removeEventListener('abort', onAbort) }
  }

  async setMany(contentIdentity: string, frames: CoverFrame[], signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason ?? new DOMException('操作已取消', 'AbortError')
    const database = await this.open()
    const seekTimes = frames.map(frame => frame.seekTime)
    const keys = await buildCacheKeys(contentIdentity, seekTimes)
    const entries = frames.map((frame, index) => ({
      ...frame,
      key: keys[index]!,
      createdAt: Date.now(),
    } satisfies StoredCoverFrame))
    if (signal?.aborted) throw signal.reason ?? new DOMException('操作已取消', 'AbortError')
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    const onAbort = () => transaction.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const store = transaction.objectStore(STORE_NAME)
    entries.forEach(entry => store.put(entry))
    if (this.previewLimit) {
      const index = store.index('createdAt')
      const cutoff = Date.now() - PREVIEW_TTL
      const expired = index.openKeyCursor(IDBKeyRange.upperBound(cutoff))
      expired.onsuccess = () => {
        const cursor = expired.result
        if (cursor) {
          store.delete(cursor.primaryKey)
          cursor.continue()
        }
      }
      // Count only fresh entries. A key cursor avoids reading image blobs during eviction.
      const fresh = IDBKeyRange.lowerBound(cutoff, true)
      const count = index.count(fresh)
      count.onsuccess = () => {
        let excess = count.result - this.previewLimit
        if (excess <= 0) return
        const oldest = index.openKeyCursor(fresh)
        oldest.onsuccess = () => {
          const cursor = oldest.result
          if (!cursor) return
          store.delete(cursor.primaryKey)
          if (--excess > 0) cursor.continue()
        }
      }
    }
    try { await transactionDone(transaction) }
    finally { signal?.removeEventListener('abort', onAbort) }
  }

  close(): void {
    void this.databasePromise?.then(database => database.close())
    this.databasePromise = undefined
  }
}

export const timelineCache = new VideoCoverCache(512)
export const videoCoverCache = new VideoCoverCache()

// Scope the persistent key before hashing. Never expose unscoped rows to a player.
export function accountCovers(account?: string | null): Pick<VideoCoverCache, 'getMany' | 'setMany'> {
  const key = (id: string) => JSON.stringify([account, id])
  return {
    getMany: (id, times, signal) => account ? videoCoverCache.getMany(key(id), times, signal) : Promise.resolve(times.map(() => undefined)),
    setMany: (id, frames, signal) => account ? videoCoverCache.setMany(key(id), frames, signal) : Promise.resolve(),
  }
}
