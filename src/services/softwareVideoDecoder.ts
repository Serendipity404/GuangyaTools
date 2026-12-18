import { GM_getResourceURL } from '$'
import { preferWebCodecs } from './videoExtractionStrategy'
import decoderAsset from '../assets/video-decoder.wasm.gz?url&inline'
import workerSource from './legacyVideo.worker.js?raw'
import { RangeReadError, VideoRangeReader } from './videoRangeReader'
import { MAX_FRAME_EDGE, WEBP_QUALITY } from './videoCoverProfile'
import type { ExtractFrameOptions } from './videoFrameExtractor'
import type { CoverFrame } from '@/types/guangya'

let compiled: Promise<WebAssembly.Module> | undefined
async function readAsset(asset: string) {
  if (!asset) throw new Error('Missing decoder resource')
  if (!asset.startsWith('data:')) {
    const response = await fetch(asset)
    if (!response.ok) throw new Error('Decoder resource unavailable')
    return new Uint8Array(await response.arrayBuffer())
  }
  return Uint8Array.from(atob(asset.slice(asset.indexOf(',') + 1)), c => c.charCodeAt(0))
}
async function compileDecoder() {
  const bytes = await readAsset(import.meta.env.MODE === 'greasyfork' ? GM_getResourceURL('gyDecoder') : decoderAsset)
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  const wasm = await new Response(stream).arrayBuffer()
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', wasm))
  if (Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') !== '2e361a12b53e4b6b4b1b0dbb48debaaecc1b511925c1172f91f0ced065147335') throw new Error('decoder checksum')
  return WebAssembly.compile(wasm)
}

export class LegacyVideoError extends Error {
  constructor(readonly reason: string) { super(reason) }
}

export async function extractLegacyFrames(options: ExtractFrameOptions): Promise<CoverFrame[]> {
  const { source, signal, requestedTimes, trace } = options
  signal?.throwIfAborted()
  const local = new AbortController()
  const reader = options.previewReader ?? new VideoRangeReader(source.url, local.signal, options.rangeBudget)
  let worker: Worker | undefined
  let failure = 'component'
  const abort = () => local.abort(signal?.reason)
  const timer = setTimeout(() => local.abort(new LegacyVideoError('timeout')), 45000)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const module = await (compiled ??= compileDecoder().catch(error => { compiled = undefined; throw error }))
    local.signal.throwIfAborted()
    failure = 'network'
    const size = reader.size || await reader.open(source.fileSize)
    local.signal.throwIfAborted()
    failure = 'component'
    const script = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }))
    try { worker = new Worker(script) } finally { URL.revokeObjectURL(script) }
    const job = worker
    failure = 'network'
    const frames: CoverFrame[] = []
    return await new Promise<CoverFrame[]>((resolve, reject) => {
      local.signal.addEventListener('abort', () => reject(local.signal.reason), { once: true })
      job.onerror = () => reject(new LegacyVideoError('component'))
      job.onmessage = async ({ data }) => {
        try {
          if (data.failure) throw new LegacyVideoError(data.failure)
          if (data.done) {
            if (!frames.length) throw new LegacyVideoError('decoder')
            resolve(frames)
          } else if (data.frame) {
            trace?.('legacy-frame', { mode: data.method, frames: frames.length + 1 })
            frames.push(data.frame)
            await options.onFrame?.(data.frame, frames.length - 1)
          } else {
            const block = await reader.read(data.offset, data.length)
            job.postMessage({ block }, [block.buffer])
          }
        } catch (error) { reject(error) }
      }
      job.postMessage({ module, size, times: requestedTimes, usedPositions: options.usedPositions, maxEdge: MAX_FRAME_EDGE, quality: WEBP_QUALITY,
        fast: preferWebCodecs(source) })
    })
  } catch (error) {
    local.signal.throwIfAborted()
    if (error instanceof LegacyVideoError) throw error
    throw new LegacyVideoError(error instanceof RangeReadError ? error.reason : failure)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    worker?.terminate()
    local.abort()
  }
}
