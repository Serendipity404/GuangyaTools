import type { ExtractFrameOptions } from './videoFrameExtractor'
import { VideoCoverScheduler } from './videoCoverScheduler'
import { extractLegacyFrames } from './softwareVideoDecoder'

// Indexed demuxing and software fallback share a memory-intensive WASM reactor.
// One job owns its index, cached blocks and decoder for all requested slots.
let queue: VideoCoverScheduler | undefined
export function extractIndexedFrames(options: ExtractFrameOptions) {
  queue ??= new VideoCoverScheduler(1)
  return queue.run(options.signal, () => extractLegacyFrames(options))
}
