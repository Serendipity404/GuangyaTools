import { legacyExtraction } from './videoFormats'
import { GuangyaApi as BaseGuangyaApi, GuangyaApiError as BaseGuangyaApiError, type GuangyaApiDependencies } from './guangyaApi'
import type { NetworkBridge } from '@/bridge/networkBridge'
import type {
  JsonResponse,
  PlaybackCandidate,
  PlaybackSource,
  PlaybackSourceKind,
  VideoDetail,
  VideoFileRecord,
  VideoResource,
} from '@/types/guangya'

interface DetailResponseData {
  fileInfo?: unknown
  videoResource?: unknown[]
}

interface SignedUrlResponseData {
  signedURL?: string
}

export type GuangyaErrorCode = 'AUTH' | 'NOT_FOUND' | 'NO_RESOURCE' | 'URL' | 'NETWORK' | 'UNKNOWN'

export class VideoGuangyaApiError extends Error {
  constructor(public readonly code: GuangyaErrorCode, message: string) {
    super(message)
    this.name = 'VideoGuangyaApiError'
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function number(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function codecAlias(value: string | undefined, kind: 'video' | 'audio'): string | undefined {
  const normalized = value?.trim().toLowerCase().replace(/[._\s-]/g, '')
  if (!normalized)
    return
  if (kind === 'video') {
    if (/^(h?264|avc|avc1)/.test(normalized))
      return 'h264'
    if (/^(h?265|hevc|hev1|hvc1)/.test(normalized))
      return 'hevc'
    if (/^(vp8|vp08)/.test(normalized))
      return 'vp8'
    if (/^(vp9|vp09)/.test(normalized))
      return 'vp9'
    if (/^(av1|av01)/.test(normalized))
      return 'av1'
    if (/^(wmv3|wmv9)/.test(normalized))
      return 'wmv3'
    if (/^(wvc1|vc1)/.test(normalized))
      return 'vc1'
    if (/^wmv/.test(normalized))
      return 'wmv'
  }
  if (kind === 'audio') {
    if (/^(aac|mp4a)/.test(normalized))
      return 'aac'
    if (/^mp3/.test(normalized))
      return 'mp3'
    if (/^opus/.test(normalized))
      return 'opus'
    if (/^wma/.test(normalized))
      return 'wma'
  }
  return normalized
}

function containerAlias(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase()
  if (!normalized)
    return
  if (normalized.includes('mpegurl') || normalized.includes('m3u8') || normalized === 'hls')
    return 'hls'
  if (normalized.includes('mp4') || normalized.includes('mpeg-4') || normalized.includes('mov') || normalized.includes('quicktime'))
    return 'mp4'
  if (normalized.includes('mpegts') || normalized.includes('mpeg-ts') || normalized.includes('mp2t'))
    return 'mpegts'
  if (normalized.includes('matroska') || normalized.includes('mkv'))
    return 'mkv'
  if (normalized.includes('webm'))
    return 'webm'
  if (normalized.includes('x-ms-asf') || normalized.includes('ms-asf')
    || normalized.includes('asf') || normalized.includes('wmv'))
    return 'asf'
  return normalized
}

export function normalizeResource(value: unknown): VideoResource | undefined {
  const raw = asRecord(value)
  if (!raw)
    return
  const gcid = text(raw.gcid) ?? text(raw.media_id) ?? text(raw.mediaId)
  if (!gcid)
    return
  const infoRaw = asRecord(raw.info)
  const resource: VideoResource = { gcid }
  const resolution = asRecord(infoRaw?.resolution)
  const mediaName = text(raw.mediaName) ?? text(raw.media_name)
    ?? text(infoRaw?.resolutionName) ?? text(infoRaw?.resolution_name)
  const height = number(raw.height) ?? number(infoRaw?.height) ?? number(resolution?.height)
  const width = number(raw.width) ?? number(infoRaw?.width) ?? number(resolution?.width)
  const bitRate = number(raw.bitRate) ?? number(raw.bit_rate)
    ?? number(infoRaw?.bitRate) ?? number(infoRaw?.bit_rate)
  if (mediaName)
    resource.mediaName = mediaName
  if (height !== undefined)
    resource.height = height
  if (width !== undefined)
    resource.width = width
  if (bitRate !== undefined)
    resource.bitRate = bitRate
  const source = number(raw.source) ?? number(infoRaw?.source)
  const explicitOrigin = raw.isOrigin === true || raw.is_origin === true
    || raw.isOrigin === 1 || raw.is_origin === 1
  if (explicitOrigin || source === 0)
    resource.isOrigin = true
  else if (raw.isOrigin === false || raw.is_origin === false)
    resource.isOrigin = false
  if (infoRaw) {
    const info: NonNullable<VideoResource['info']> = {}
    const videoCodec = codecAlias(
      text(infoRaw.videoCodec) ?? text(infoRaw.video_codec) ?? text(infoRaw.codec_name) ?? text(infoRaw.codec),
      'video',
    )
    const audioCodec = codecAlias(
      text(infoRaw.audioCodec) ?? text(infoRaw.audio_codec) ?? text(infoRaw.audio_codec_name),
      'audio',
    )
    const container = containerAlias(
      text(infoRaw.container) ?? text(infoRaw.format_name) ?? text(infoRaw.format)
      ?? text(infoRaw.videoType) ?? text(infoRaw.video_type),
    )
    const mimeType = text(infoRaw.mimeType) ?? text(infoRaw.mime_type)
    const duration = number(infoRaw.duration) ?? number(infoRaw.video_duration)
    if (videoCodec)
      info.videoCodec = videoCodec
    if (audioCodec)
      info.audioCodec = audioCodec
    if (container)
      info.container = container
    if (mimeType)
      info.mimeType = mimeType
    if (duration !== undefined)
      info.duration = duration
    resource.info = info
  }
  return resource
}

function lower(value: string | undefined): string {
  return value?.toLowerCase() ?? ''
}

function isWindowsMediaFile(file: VideoFileRecord): boolean {
  const extension = lower(file.ext).trim().replace(/^\./, '')
  const fileName = lower(file.fileName).trim()
  return extension === 'wmv' || extension === 'asf' || /\.(?:wmv|asf)$/.test(fileName)
}

export function isHlsResource(resource: VideoResource): boolean {
  const descriptor = `${lower(resource.info?.container)} ${lower(resource.info?.mimeType)} ${lower(resource.mediaName)}`
  return descriptor.includes('m3u8') || descriptor.includes('mpegurl') || descriptor.includes('hls')
    // Guangya labels transcoded HLS renditions as MPEG-TS, while their signed
    // VOD endpoint actually returns an application/vnd.apple.mpegurl playlist.
    || descriptor.includes('mpegts') || descriptor.includes('mp2t')
}

function compatibilityRank(resource: VideoResource): number | undefined {
  const codec = codecAlias(resource.info?.videoCodec, 'video')
  const container = containerAlias(`${resource.info?.container ?? ''} ${resource.info?.mimeType ?? ''}`)
  if (codec === 'h264' && isHlsResource(resource))
    return 0
  if (codec === 'hevc' && isHlsResource(resource))
    return 1
  if (codec === 'h264' && container === 'mp4')
    return 2
  if (codec === 'h264' && container === 'mkv')
    return 3
  // Audio is intentionally not a precondition: thumbnail extraction is
  // muted and real E-AC-3 samples proved that an unsupported audio track does
  // not prevent Chromium from seeking and drawing the video track.
  if ((codec === 'vp8' || codec === 'vp9' || codec === 'av1')
    && (container === 'webm' || container === 'mkv' || container === 'mp4'))
    return 4
  // Chromium on Windows can decode Guangya's original HEVC MP4/MKV even
  // when canPlayType() is conservative. HLS-backed transcodes rank above.
  if (codec === 'hevc' && container === 'mp4')
    return 5
  if (codec === 'hevc' && container === 'mkv')
    return 6
}

// An empty rendition list can leave only the original returned by getDetail.
// Missing metadata is inconclusive. Let the media element inspect this MP4.
function unclassifiedMp4Original(detail: VideoDetail): VideoResource | undefined {
  if (!/\.mp4$/i.test(detail.file.fileName.trim())) return
  return detail.resources.find(resource => {
    if (!resource.isOrigin || isHlsResource(resource)) return false
    const { videoCodec, container, mimeType } = resource.info ?? {}
    if (videoCodec && !['h264', 'hevc', 'av1', 'vp8', 'vp9'].includes(videoCodec)) return false
    if (container && container !== 'mp4') return false
    if (mimeType && !/^video\/mp4(?:;|$)/i.test(mimeType)) return false
    return !videoCodec || (!container && !mimeType)
  })
}

export function isChromeCompatibleResource(resource: VideoResource): boolean {
  return compatibilityRank(resource) !== undefined
}

function resourceHeight(resource: VideoResource): number | undefined {
  if (resource.height !== undefined)
    return resource.height
  const match = resource.mediaName?.match(/(?:^|\D)(\d{3,4})p(?:\D|$)/i)
  return match?.[1] ? Number(match[1]) : undefined
}

export function selectPlaybackResources(resources: VideoResource[]): VideoResource[] {
  return resources
    .filter(isChromeCompatibleResource)
    .sort((left, right) => {
      const rankDifference = (compatibilityRank(left) ?? Number.MAX_SAFE_INTEGER)
        - (compatibilityRank(right) ?? Number.MAX_SAFE_INTEGER)
      if (rankDifference)
        return rankDifference
      // Signed HLS URLs are often standalone media playlists, not masters.
      // Prefer the lowest known resolution for both HLS and direct sources;
      // master-playlist selection cannot compensate for a high-quality URL.
      const leftHls = isHlsResource(left)
      const rightHls = isHlsResource(right)
      if (leftHls !== rightHls)
        return leftHls ? -1 : 1
      const leftKnown = resourceHeight(left) !== undefined || left.width !== undefined
      const rightKnown = resourceHeight(right) !== undefined || right.width !== undefined
      if (leftKnown !== rightKnown)
        return leftKnown ? -1 : 1
      const heightDifference = (resourceHeight(left) ?? Number.MAX_SAFE_INTEGER)
        - (resourceHeight(right) ?? Number.MAX_SAFE_INTEGER)
      if (heightDifference)
        return heightDifference
      return (left.width ?? Number.MAX_SAFE_INTEGER) - (right.width ?? Number.MAX_SAFE_INTEGER)
    })
}

export function selectPlaybackResource(resources: VideoResource[]): VideoResource | undefined {
  return selectPlaybackResources(resources)[0]
}

export function selectOriginalResource(
  resources: readonly VideoResource[],
  fileGcid?: string,
): VideoResource | undefined {
  return resources.find(resource => resource.isOrigin === true)
    ?? (fileGcid ? resources.find(resource => resource.gcid === fileGcid) : undefined)
    ?? (resources.length === 1 ? resources[0] : undefined)
}

export function orderPotPlayerResources(resources: readonly VideoResource[], fileGcid?: string): VideoResource[] {
  const original = resources.find(resource => resource.isOrigin === true)
    ?? (fileGcid ? resources.find(resource => resource.gcid === fileGcid) : undefined)
  const ordered = [...resources].sort((left, right) =>
    Number(right === original) - Number(left === original)
    || (resourceHeight(right) ?? -1) - (resourceHeight(left) ?? -1)
    || (right.width ?? -1) - (left.width ?? -1)
    || (right.bitRate ?? -1) - (left.bitRate ?? -1))
  const seen = new Set<string>()
  return ordered.filter(({ gcid }) => {
    if (seen.has(gcid)) return false
    seen.add(gcid)
    return true
  })
}

export function selectBestPlaybackResource(
  resources: readonly VideoResource[],
  fileGcid?: string,
): VideoResource | undefined {
  return orderPotPlayerResources(resources, fileGcid)[0]
}

function mergeDetailFile(file: VideoFileRecord, fileInfo: unknown, resources: VideoResource[]): VideoFileRecord {
  const raw = asRecord(fileInfo)
  const merged: VideoFileRecord = { ...file }
  const duration = number(raw?.duration) ?? number(raw?.videoDuration) ?? number(raw?.video_duration)
    ?? resources.map(resource => resource.info?.duration).find(value => value !== undefined)
  const modifiedAt = text(raw?.utime) ?? text(raw?.modifiedAt) ?? text(raw?.mtime)
  const gcid = text(raw?.gcid) ?? text(raw?.contentId) ?? text(raw?.content_id)
  if (duration !== undefined)
    merged.duration = duration
  if (modifiedAt !== undefined)
    merged.modifiedAt = modifiedAt
  if (gcid !== undefined)
    merged.gcid = gcid
  return merged
}

export function sourceIdentityFromRecord(file: VideoFileRecord, duration?: number): string {
  // Stable across alternate transcodes so frames produced by one candidate can
  // be reused when the loader falls back to another candidate.
  return [file.gcid ?? file.fileId, file.modifiedAt ?? '', duration ?? ''].join(':')
}

function sourceIdentity(file: VideoFileRecord, duration: number | undefined): string {
  return sourceIdentityFromRecord(file, duration)
}

function sourceKind(resource: VideoResource): PlaybackSourceKind {
  return isHlsResource(resource) ? 'hls' : 'mp4'
}

function capabilityKey(resource: VideoResource): string {
  const codec = codecAlias(resource.info?.videoCodec, 'video') ?? 'unknown'
  const transport = sourceKind(resource) === 'hls'
    ? 'hls'
    : containerAlias(`${resource.info?.container ?? ''} ${resource.info?.mimeType ?? ''}`) ?? 'unknown'
  return `${codec}:${transport}`
}

function mapBusinessError<T>(response: JsonResponse<T>, fallback: GuangyaErrorCode): void {
  if (!response.code)
    return
  if (response.code === 401 || response.code === 403)
    throw new VideoGuangyaApiError('AUTH', '登录状态已失效')
  if (response.code === 404 || response.code === 145)
    throw new VideoGuangyaApiError('NOT_FOUND', '视频文件不存在')
  throw new VideoGuangyaApiError(fallback, '光鸭网盘接口暂时不可用')
}

function mapTransportError(error: unknown): never {
  if (error instanceof VideoGuangyaApiError)
    throw error
  if (error instanceof BaseGuangyaApiError) {
    if (error.status === 401 || error.status === 403)
      throw new VideoGuangyaApiError('AUTH', '登录状态已失效')
    if (error.status === 404 || error.code === 145)
      throw new VideoGuangyaApiError('NOT_FOUND', '视频文件不存在')
    throw new VideoGuangyaApiError('NETWORK', error.message || '网络请求失败')
  }
  if (error instanceof DOMException && error.name === 'AbortError')
    throw error
  const message = error instanceof Error ? error.message : ''
  if (message === 'HTTP_401' || message === 'HTTP_403')
    throw new VideoGuangyaApiError('AUTH', '登录状态已失效')
  if (message === 'HTTP_404')
    throw new VideoGuangyaApiError('NOT_FOUND', '视频文件不存在')
  throw new VideoGuangyaApiError('NETWORK', '网络请求失败')
}

const DETAIL_CACHE_TTL_MS = 2 * 60_000
const DETAIL_CACHE_MAX = 500

export class VideoGuangyaApi extends BaseGuangyaApi {
  private readonly signedSources = new Map<string, { expiresAt: number, source: PlaybackSource }>()
  private readonly detailCache = new Map<string, { expiresAt: number, detail: VideoDetail }>()

  constructor(dependencies: GuangyaApiDependencies | NetworkBridge = {}) {
    if ('requestJson' in dependencies) {
      const bridge = dependencies
      super({
        authProvider: async () => ({ authorization: 'Bearer bridge', did: 'bridge', dt: '4', capturedAt: Date.now() }),
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input), 'https://api.guangyapan.com')
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
          const payload = await bridge.requestJson(url.pathname, body, init?.signal ?? undefined)
          return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
        }) as typeof fetch,
      })
    }
    else super(dependencies)
  }

  async subtitleUrl(fileId: string, signal: AbortSignal) {
    const response = await this.request<SignedUrlResponseData>('/userres/v1/get_res_download_url',
      { fileId }, { signal, lane: 'read', idempotent: true })
    mapBusinessError(response, 'URL')
    const url = text(response.data?.signedURL)
    if (!url?.startsWith('https://')) throw new VideoGuangyaApiError('URL', '字幕地址不可用')
    return url
  }

  async getDetail(file: VideoFileRecord, signal?: AbortSignal): Promise<VideoDetail> {
    const cacheKey = `${file.fileId}:${file.modifiedAt ?? ''}`
    const cached = this.detailCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now())
      return cached.detail
    try {
      const response = await this.request<DetailResponseData>(
        '/userres/v1/file/get_file_detail',
        { fileId: file.fileId },
        { signal, lane: 'read', idempotent: true },
      )
      mapBusinessError(response, 'UNKNOWN')
      const data = response.data
      const resources = (Array.isArray(data?.videoResource) ? data.videoResource : [])
        .map(normalizeResource)
        .filter((resource): resource is VideoResource => resource !== undefined)
      if (!resources.length && (!Array.isArray(data?.videoResource) || data.videoResource.length === 0)) {
        // Guangya's native player signs fileInfo.gcid when it omits videoResource.
        // Do not guess a gcid from the list record or an invalid resource entry.
        const fileGcid = text(asRecord(data?.fileInfo)?.gcid)
        if (fileGcid)
          resources.push({ gcid: fileGcid, isOrigin: true })
      }
      if (!resources.length) {
        const message = isWindowsMediaFile(file)
          ? '暂不支持该视频编码或封装格式'
          : '视频暂无可用播放资源'
        throw new VideoGuangyaApiError('NO_RESOURCE', message)
      }
      const detail: VideoDetail = { file: mergeDetailFile(file, data?.fileInfo, resources), resources }
      const originalBytes = number(asRecord(data?.fileInfo)?.fileSize)
      if (originalBytes && Number.isSafeInteger(originalBytes)) detail.fileSize = originalBytes
      if (this.detailCache.size >= DETAIL_CACHE_MAX) {
        const oldest = this.detailCache.keys().next().value
        if (oldest !== undefined)
          this.detailCache.delete(oldest)
      }
      this.detailCache.set(cacheKey, { expiresAt: Date.now() + DETAIL_CACHE_TTL_MS, detail })
      return detail
    }
    catch (error) {
      return mapTransportError(error)
    }
  }

  async getPlaybackCandidates(file: VideoFileRecord, signal?: AbortSignal, expandDirect = false): Promise<PlaybackCandidate[]> {
    const detail = await this.getDetail(file, signal)
    const resources = selectPlaybackResources(detail.resources)
    const original = (r: VideoResource) => r.isOrigin === true || r.gcid === detail.file.gcid
    const extractionFor = (resource: VideoResource) => {
      const kind = legacyExtraction(file.fileName, resource)
      if (kind !== 'mpegps' || original(resource)) return kind
      return detail.resources.length === 1 && resource.isOrigin !== false && !isHlsResource(resource) ? kind : undefined
    }
    if (expandDirect) {
      for (const r of detail.resources) {
        if (isHlsResource(r) || resources.some(item => item.gcid === r.gcid)) continue
        const container = containerAlias(r.info?.container ?? r.info?.mimeType)
        const name = original(r) || detail.resources.length === 1 ? file.fileName : ''
        if (legacyExtraction(name, r) || (container ? ['mp4', 'mkv', 'webm'].includes(container)
          : /\.(mp4|m4v|mov|mkv|webm)$/i.test(name))) resources.push(r)
      }
    }
    if (!resources.length) {
      const original = unclassifiedMp4Original(detail) ?? detail.resources.find(extractionFor)
      if (!original) throw new VideoGuangyaApiError('NO_RESOURCE', '暂不支持该视频编码或封装格式')
      resources.push(original)
    }
    const duration = detail.file.duration
      ?? resources.map(resource => resource.info?.duration).find(value => value !== undefined)
    const contentIdentity = sourceIdentity(detail.file, duration)
    return resources.map((resource) => {
      const candidate: PlaybackCandidate = {
        resource,
        kind: sourceKind(resource),
        contentIdentity,
        capabilityKey: capabilityKey(resource),
      }
      const extraction = candidate.kind === 'hls' ? undefined : expandDirect ? 'ffmpeg' : extractionFor(resource)
      if (extraction) {
        candidate.extraction = extraction
        if (original(resource) || !expandDirect && resources.length === 1 && detail.resources.length === 1) candidate.fileSize = detail.fileSize
      }
      if (duration !== undefined)
        candidate.duration = duration
      return candidate
    })
  }

  async getPlaybackSourceForCandidate(
    file: VideoFileRecord,
    candidate: PlaybackCandidate,
    signal?: AbortSignal,
    forceRefresh = false,
  ): Promise<PlaybackSource> {
    const cacheKey = `${file.fileId}:${candidate.resource.gcid}:${candidate.contentIdentity}:${candidate.extraction ?? ''}`
    const cached = this.signedSources.get(cacheKey)
    if (!forceRefresh && cached && cached.expiresAt > Date.now())
      return cached.source

    try {
      const response = await this.request<SignedUrlResponseData>(
        '/userres/v1/file/get_vod_download_url',
        { fileId: file.fileId, gcid: candidate.resource.gcid },
        { signal, lane: 'read', idempotent: true },
      )
      mapBusinessError(response, 'URL')
      const url = text(response.data?.signedURL)
      if (!url || !/^https?:\/\//i.test(url))
        throw new VideoGuangyaApiError('URL', '无法获取视频播放地址')
      const source: PlaybackSource = {
        url,
        resource: candidate.resource,
        kind: candidate.kind === 'hls' || /\.m3u8(?:$|\?)/i.test(url) ? 'hls' : 'mp4',
        contentIdentity: candidate.contentIdentity,
      }
      if (candidate.extraction && source.kind !== 'hls') {
        source.extraction = candidate.extraction
        source.fileSize = candidate.fileSize
      }
      if (candidate.duration !== undefined)
        source.duration = candidate.duration
      this.signedSources.set(cacheKey, { source, expiresAt: Date.now() + 2 * 60_000 })
      return source
    }
    catch (error) {
      return mapTransportError(error)
    }
  }

  async getPlaybackSource(file: VideoFileRecord, signal?: AbortSignal, forceRefresh = false): Promise<PlaybackSource> {
    const candidates = await this.getPlaybackCandidates(file, signal)
    return this.getPlaybackSourceForCandidate(file, candidates[0]!, signal, forceRefresh)
  }

  async getMasterCandidates(file: VideoFileRecord, signal?: AbortSignal): Promise<PlaybackCandidate[]> {
    const detail = await this.getDetail(file, signal)
    const original = selectOriginalResource(detail.resources, detail.file.gcid)
    return orderPotPlayerResources(detail.resources, detail.file.gcid).map(resource => {
      const duration = detail.file.duration ?? resource.info?.duration
      return {
        resource: resource === original && resource.gcid === detail.file.gcid
          ? { ...resource, isOrigin: true } : resource,
        kind: sourceKind(resource), capabilityKey: capabilityKey(resource),
        fileSize: resource === original ? detail.fileSize : undefined,
        contentIdentity: sourceIdentity(detail.file, duration), duration,
      }
    })
  }

  async getBestPlaybackSource(file: VideoFileRecord, signal?: AbortSignal): Promise<PlaybackSource & { candidates: PlaybackCandidate[] }> {
    const candidates = await this.getMasterCandidates(file, signal)
    // Sign only the chosen rendition. Limit automatic recovery to one additional request.
    for (let attempt = 0; attempt < 2 && candidates.length; attempt++) {
      signal?.throwIfAborted()
      const candidate = candidates[attempt] ?? candidates[0]!
      try {
        const source = await this.getPlaybackSourceForCandidate(file, candidate, signal, attempt > 0)
        return { ...source, candidates }
      } catch (error) {
        if (attempt || !(error instanceof VideoGuangyaApiError) || !['URL', 'NETWORK'].includes(error.code)) throw error
      }
    }
    throw new VideoGuangyaApiError('NO_RESOURCE', '视频暂无可用播放资源')
  }

  async getOriginalPlaybackSource(
    file: VideoFileRecord,
    signal?: AbortSignal,
    forceRefresh = false,
  ): Promise<PlaybackSource> {
    const detail = await this.getDetail(file, signal)
    const resource = selectOriginalResource(detail.resources, detail.file.gcid)
    if (!resource)
      throw new VideoGuangyaApiError('NO_RESOURCE', '视频暂无可用原画资源')
    const duration = detail.file.duration ?? resource.info?.duration
    const candidate: PlaybackCandidate = {
      resource,
      kind: sourceKind(resource),
      contentIdentity: sourceIdentity(detail.file, duration),
      capabilityKey: capabilityKey(resource),
    }
    if (duration !== undefined)
      candidate.duration = duration
    return this.getPlaybackSourceForCandidate(file, candidate, signal, forceRefresh)
  }

  clearEphemeralUrls(): void {
    this.signedSources.clear()
    this.detailCache.clear()
  }
}
