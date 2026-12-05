import { describe, expect, it } from 'vitest'
import type { NetworkBridge } from '@/bridge/networkBridge'
import type { JsonResponse, RequestBody, VideoResource } from '@/types/guangya'
import {
  VideoGuangyaApi,
  isChromeCompatibleResource,
  isHlsResource,
  normalizeResource,
  selectBestPlaybackResource,
  selectOriginalResource,
  selectPlaybackResource,
} from './videoGuangyaApi'

const rawResources = [
  {
    gcid: 'resource-240-hevc',
    mediaName: '240P',
    info: { height: 240, codec_name: 'h265', audio_codec: 'aac', format_name: 'mpegts', duration: '100' },
  },
  {
    gcid: 'resource-360-hevc',
    mediaName: '360P',
    info: { height: 360, video_codec: 'hev1', audio_codec: 'mp4a.40.2', format: 'mpegts', duration: 100 },
  },
  {
    gcid: 'resource-480-hevc',
    mediaName: '480P',
    info: { height: 480, videoCodec: 'HEVC', audioCodec: 'AAC', container: 'video/mp2t', duration: 100 },
  },
  {
    gcid: 'resource-720-avc',
    mediaName: '720P',
    info: { height: 720, width: 1280, codec_name: 'avc1.64001f', audio_codec_name: 'mp4a.40.2', format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '100' },
  },
] as const

function normalizedResources(): VideoResource[] {
  return rawResources
    .map(normalizeResource)
    .filter((resource): resource is VideoResource => resource !== undefined)
}

function fakeBridge(
  requests: Array<{ path: string, body: RequestBody }>,
  videoResource: readonly unknown[] = rawResources,
  options: { omitVideoResource?: boolean, fileInfoGcid?: string | null } = {},
): NetworkBridge {
  return {
    async requestJson<T>(path: string, body: RequestBody): Promise<JsonResponse<T>> {
      requests.push({ path, body })
      if (path.endsWith('get_file_detail')) {
        return {
          code: 0,
          data: {
            fileInfo: { fileId: 'file-fixture', fileName: 'fixture.mp4', utime: '200', gcid: options.fileInfoGcid === undefined ? 'file-content' : options.fileInfoGcid },
            ...(!options.omitVideoResource ? { videoResource } : {}),
          },
        } as JsonResponse<T>
      }
      return { code: 0, data: { signedURL: 'https://media.invalid/fixture.mp4' } } as JsonResponse<T>
    },
    subscribe: () => () => undefined,
    waitUntilReady: async () => undefined,
    dispose: () => undefined,
  }
}

describe('resource selection', () => {
  it('normalizes schema aliases and selects the lowest resolution HEVC HLS-backed transport', () => {
    const resources = normalizedResources()
    expect(resources).toHaveLength(4)
    expect(resources.every(isChromeCompatibleResource)).toBe(true)
    expect(resources[0]).toMatchObject({
      gcid: 'resource-240-hevc',
      height: 240,
      info: { videoCodec: 'hevc', audioCodec: 'aac', container: 'mpegts', duration: 100 },
    })
    expect(resources[3]).toMatchObject({
      gcid: 'resource-720-avc',
      info: { videoCodec: 'h264', container: 'mp4' },
    })
    expect(selectPlaybackResource(resources)?.gcid).toBe('resource-240-hevc')
  })

  it('ranks H.264 HLS above H.264 MP4 for segment-level thumbnail extraction', () => {
    const hls = normalizeResource({
      gcid: 'resource-hls-240',
      mediaName: '240P HLS',
      info: { video_codec: 'h264', audio_codec: 'aac', mime_type: 'application/vnd.apple.mpegurl' },
    })!
    const mp4 = normalizedResources()[3]!

    expect(isChromeCompatibleResource(hls)).toBe(true)
    expect(selectPlaybackResource([mp4, hls])).toBe(hls)
  })

  it('normalizes ASF, WMV3, VC-1, and WMA aliases without treating originals as Chrome-compatible', () => {
    const wmv3 = normalizeResource({
      gcid: 'resource-wmv3-origin',
      info: {
        videoCodec: 'WMV3',
        audioCodec: 'WMA Pro',
        videoType: 'asf',
        mimeType: 'video/x-ms-asf',
      },
    })!
    const vc1 = normalizeResource({
      gcid: 'resource-vc1-origin',
      info: {
        video_codec: 'VC-1',
        audio_codec: 'wmav2',
        video_type: 'wmv',
        mime_type: 'video/x-ms-wmv',
      },
    })!

    expect(wmv3.info).toMatchObject({ videoCodec: 'wmv3', audioCodec: 'wma', container: 'asf' })
    expect(vc1.info).toMatchObject({ videoCodec: 'vc1', audioCodec: 'wma', container: 'asf' })
    expect(isChromeCompatibleResource(wmv3)).toBe(false)
    expect(isChromeCompatibleResource(vc1)).toBe(false)
  })

  it('keeps thumbnail selection browser-compatible while formal playback can select an original WMV', () => {
    const original = normalizeResource({
      gcid: 'resource-wmv3-origin',
      is_origin: 1,
      info: { video_codec: 'wmv3', audio_codec: 'wmapro', video_type: 'asf' },
    })!
    const transcode = normalizeResource({
      gcid: 'resource-h264-transcode',
      info: { video_codec: 'h264', audio_codec: 'aac', mime_type: 'video/mp4' },
    })!

    expect(original.isOrigin).toBe(true)
    expect(selectPlaybackResource([original, transcode])).toBe(transcode)
    expect(selectOriginalResource([transcode, original])).toBe(original)
  })

  it('recognizes production source=0 metadata and uses only safe original fallbacks', () => {
    const original = normalizeResource({
      gcid: 'resource-origin',
      info: { source: 0, video_codec: 'hevc', video_type: 'matroska' },
    })!
    const transcode = normalizeResource({
      gcid: 'resource-transcode',
      info: { source: 1, video_codec: 'h264', mime_type: 'video/mp4' },
    })!

    expect(original.isOrigin).toBe(true)
    expect(selectOriginalResource([transcode, original])).toBe(original)
    expect(selectOriginalResource([transcode], 'resource-transcode')).toBe(transcode)
    expect(selectOriginalResource([transcode])).toBe(transcode)
    expect(selectOriginalResource([transcode, normalizeResource({ gcid: 'other' })!])).toBeUndefined()
  })

  it('reads production resolution and bitrate metadata while keeping thumbnail selection low resolution', () => {
    const low = normalizeResource({
      gcid: 'low',
      info: { resolution: { width: 640, height: 360 }, bitRate: 800_000, videoCodec: 'h264', mimeType: 'video/mp4' },
    })!
    const high = normalizeResource({
      gcid: 'high',
      info: { resolution: { width: 1920, height: 1080 }, bitRate: 8_000_000, videoCodec: 'h264', mimeType: 'video/mp4' },
    })!
    expect(high).toMatchObject({ width: 1920, height: 1080, bitRate: 8_000_000 })
    expect(selectBestPlaybackResource([low, high])).toBe(high)
    expect(selectPlaybackResource([high, low])).toBe(low)
  })

  it('prefers an identified original, then the highest transcode resolution and bitrate with stable unknown ties', () => {
    const resources = [
      normalizeResource({ gcid: 'low', info: { resolutionName: '480P', bitRate: 1_000_000 } })!,
      normalizeResource({ gcid: 'high-slow', info: { resolutionName: '1080P', bitRate: 2_000_000 } })!,
      normalizeResource({ gcid: 'high-fast', info: { resolutionName: '1080P', bitRate: 4_000_000 } })!,
    ]
    expect(selectBestPlaybackResource(resources)).toBe(resources[2])
    expect(selectBestPlaybackResource(resources, 'low')).toBe(resources[0])
    expect(selectBestPlaybackResource([...resources, normalizeResource({ gcid: 'original', isOrigin: true })!])?.gcid).toBe('original')
    const unknown = [normalizeResource({ gcid: 'first' })!, normalizeResource({ gcid: 'second' })!]
    expect(selectBestPlaybackResource(unknown)).toBe(unknown[0])
    expect(selectBestPlaybackResource([])).toBeUndefined()
  })

  it('uses rendition labels when dimensions are absent and prefers the lowest HLS candidate', () => {
    const resources = ['240P', '720P', '480P', '360P'].map(mediaName => normalizeResource({
      gcid: `resource-${mediaName}`,
      mediaName,
      info: { video_codec: 'hevc', audio_codec: 'aac', video_type: 'mpegts' },
    })!)

    expect(selectPlaybackResource(resources)?.mediaName).toBe('240P')
  })

  it('places unknown HLS dimensions after known dimensions without changing original selection', () => {
    const unknown = normalizeResource({ gcid: 'original', is_origin: 1, info: { video_codec: 'hevc', video_type: 'mpegts' } })!
    const low = normalizedResources()[0]!
    const widthOnly = normalizeResource({ gcid: 'width-only', width: 640, info: { video_codec: 'hevc', video_type: 'mpegts' } })!
    expect(selectPlaybackResource([unknown, low])).toBe(low)
    expect(selectPlaybackResource([unknown, widthOnly])).toBe(widthOnly)
    expect(selectOriginalResource([low, unknown])).toBe(unknown)
  })

  it('prefers the lowest resolution for direct MP4/MKV candidates to limit fallback bandwidth', () => {
    const hd = normalizeResource({
      gcid: 'resource-h264-mp4-720',
      info: { video_codec: 'h264', audio_codec: 'aac', height: 720, width: 1280, mime_type: 'video/mp4' },
    })!
    const sd = normalizeResource({
      gcid: 'resource-h264-mp4-360',
      info: { video_codec: 'h264', audio_codec: 'aac', height: 360, width: 640, mime_type: 'video/mp4' },
    })!

    expect(selectPlaybackResource([hd, sd])?.gcid).toBe('resource-h264-mp4-360')
    expect(selectPlaybackResource([sd, hd])?.gcid).toBe('resource-h264-mp4-360')
  })

  it('ranks H.264 resources, HEVC MP4, and HEVC Matroska ahead of incompatible HEVC transports', () => {
    const h264Mkv = normalizeResource({
      gcid: 'resource-h264-mkv',
      info: { video_codec: 'h264', audio_codec: 'aac', mime_type: 'video/x-matroska' },
    })!
    const hevcMp4 = normalizeResource({
      gcid: 'resource-hevc-mp4',
      info: {
        videoCodec: 'hevc',
        audioCodec: 'aac',
        videoType: 'mov,mp4,m4a,3gp,3g2,mj2',
        mimeType: 'video/mp4',
      },
    })!
    const hevcMkv = normalizeResource({
      gcid: 'resource-hevc-mkv',
      info: { video_codec: 'hevc', audio_codec: 'aac', mime_type: 'video/x-matroska' },
    })!
    const hevcTransport = normalizeResource({
      gcid: 'resource-hevc-ts',
      info: { video_codec: 'hevc', audio_codec: 'aac', mime_type: 'video/MP2T' },
    })!
    const h264Mp4 = normalizedResources()[3]!

    expect(hevcMp4.info?.container).toBe('mp4')
    expect(isChromeCompatibleResource(h264Mkv)).toBe(true)
    expect(isChromeCompatibleResource(hevcMp4)).toBe(true)
    expect(isChromeCompatibleResource(hevcMkv)).toBe(true)
    expect(isChromeCompatibleResource(hevcTransport)).toBe(true)
    expect(selectPlaybackResource([hevcTransport, hevcMkv])).toBe(hevcTransport)
    expect(selectPlaybackResource([hevcMkv, hevcMp4])).toBe(hevcMp4)
    expect(selectPlaybackResource([hevcMp4, h264Mkv])).toBe(h264Mkv)
    expect(selectPlaybackResource([h264Mkv, h264Mp4])).toBe(h264Mp4)
  })

  it('prefers a low HEVC HLS-backed transport and does not block thumbnail candidates by audio codec', () => {
    const hevcEac3Mkv = normalizeResource({
      gcid: 'resource-hevc-eac3-mkv',
      info: {
        videoCodec: 'hevc',
        audioCodec: 'E-AC-3',
        videoType: 'matroska,webm',
        mimeType: 'video/x-matroska',
      },
    })!
    const hevcAacTransport = normalizeResource({
      gcid: 'resource-hevc-aac-ts',
      info: {
        videoCodec: 'hevc',
        audioCodec: 'aac',
        videoType: 'mpegts',
        mimeType: 'video/MP2T',
      },
    })!
    const hevcWmaMkv = normalizeResource({
      gcid: 'resource-hevc-wma-mkv',
      info: {
        videoCodec: 'hevc',
        audioCodec: 'WMA Pro',
        videoType: 'matroska,webm',
        mimeType: 'video/x-matroska',
      },
    })!

    expect(hevcEac3Mkv.info).toMatchObject({
      videoCodec: 'hevc',
      audioCodec: 'eac3',
      container: 'mkv',
    })
    expect(isChromeCompatibleResource(hevcEac3Mkv)).toBe(true)
    expect(isChromeCompatibleResource(hevcAacTransport)).toBe(true)
    expect(isChromeCompatibleResource(hevcWmaMkv)).toBe(true)
    expect(selectPlaybackResource([hevcAacTransport, hevcEac3Mkv])).toBe(hevcAacTransport)
  })

  it('still rejects unsupported WMV/ASF resources', () => {
    const unsupported = normalizeResource({
      gcid: 'resource-wmv-origin',
      info: { videoCodec: 'wmv3', audioCodec: 'wmapro', videoType: 'asf' },
    })!
    expect(selectPlaybackResource([unsupported])).toBeUndefined()
  })

  it('accepts VP8, VP9, and AV1 native WebM/Matroska/MP4 candidates', () => {
    const resources = [
      normalizeResource({
        gcid: 'resource-vp8-webm',
        info: { video_codec: 'vp08', audio_codec: 'vorbis', mime_type: 'video/webm' },
      })!,
      normalizeResource({
        gcid: 'resource-vp9-mkv',
        info: { video_codec: 'vp09.00.10.08', audio_codec: 'opus', video_type: 'matroska,webm' },
      })!,
      normalizeResource({
        gcid: 'resource-av1-mp4',
        info: { video_codec: 'av01.0.08M.08', audio_codec: 'aac', mime_type: 'video/mp4' },
      })!,
    ]

    expect(resources.map(resource => resource.info?.videoCodec)).toEqual(['vp8', 'vp9', 'av1'])
    expect(resources.every(isChromeCompatibleResource)).toBe(true)
  })

  it('returns sorted candidates without signing URLs until one is requested', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests))
    const file = { fileId: 'file-fixture', fileName: 'fixture.mp4' }

    const candidates = await api.getPlaybackCandidates(file)

    expect(candidates.map(candidate => candidate.resource.gcid)).toEqual([
      'resource-240-hevc',
      'resource-360-hevc',
      'resource-480-hevc',
      'resource-720-avc',
    ])
    expect(candidates.slice(0, 3).every(candidate => candidate.kind === 'hls')).toBe(true)
    expect(candidates.slice(0, 3).every(candidate => isHlsResource(candidate.resource))).toBe(true)
    expect(requests).toEqual([
      { path: '/userres/v1/file/get_file_detail', body: { fileId: 'file-fixture' } },
    ])

    await api.getPlaybackSourceForCandidate(file, candidates[0]!)
    expect(requests[1]).toEqual({
      path: '/userres/v1/file/get_vod_download_url',
      body: { fileId: 'file-fixture', gcid: 'resource-240-hevc' },
    })
  })

  it('reports an explicit unsupported-type error when no resource is compatible', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests, [{
      gcid: 'resource-incompatible',
      info: { video_codec: 'wmv3', audio_codec: 'wmapro', video_type: 'asf' },
    }]))

    await expect(api.getPlaybackSource({ fileId: 'file-fixture', fileName: 'fixture.ts' }))
      .rejects.toThrow('暂不支持该视频编码或封装格式')
  })

  it('signs the highest rendition when the detail offers only transcodes', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests, [
      { gcid: 'low', info: { source: 1, resolution: { height: 360 }, bitRate: 1_000_000 } },
      { gcid: 'high', info: { source: 1, resolution: { height: 1080 }, bitRate: 3_000_000 } },
    ]))
    const source = await api.getBestPlaybackSource({ fileId: 'file-fixture', fileName: 'fixture.mp4' })
    expect(source.resource.gcid).toBe('high')
    expect(requests.at(-1)?.body).toEqual({ fileId: 'file-fixture', gcid: 'high' })
  })

  it('uses the real fileInfo.gcid when the detail omits videoResource, as Guangya native playback does', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests, [], { omitVideoResource: true }))
    const file = { fileId: 'file-fixture', fileName: 'fixture.mp4', gcid: 'stale-list-gcid' }

    const source = await api.getBestPlaybackSource(file)
    expect(source.resource).toMatchObject({ gcid: 'file-content', isOrigin: true })
    expect(requests).toEqual([
      { path: '/userres/v1/file/get_file_detail', body: { fileId: 'file-fixture' } },
      { path: '/userres/v1/file/get_vod_download_url', body: { fileId: 'file-fixture', gcid: 'file-content' } },
    ])
    await expect(api.getPlaybackCandidates(file)).rejects.toThrow('暂不支持该视频编码或封装格式')
    expect(requests).toHaveLength(2)
  })

  it('does not sign a guessed gcid when both the resource list and detail file gcid are missing', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests, [], { omitVideoResource: true, fileInfoGcid: null }))

    await expect(api.getOriginalPlaybackSource({ fileId: 'file-fixture', fileName: 'fixture.mp4', gcid: 'list-only-gcid' }))
      .rejects.toThrow('视频暂无可用播放资源')
    expect(requests).toHaveLength(1)
  })

  it('reports unsupported format for WMV files with no resources or only an original ASF resource', async () => {
    const noResourceRequests: Array<{ path: string, body: RequestBody }> = []
    const noResourceApi = new VideoGuangyaApi(fakeBridge(noResourceRequests, []))
    await expect(noResourceApi.getPlaybackSource({ fileId: 'file-wmv-empty', fileName: 'legacy.WMV', ext: 'video' }))
      .rejects.toThrow('暂不支持该视频编码或封装格式')

    const originalRequests: Array<{ path: string, body: RequestBody }> = []
    const originalApi = new VideoGuangyaApi(fakeBridge(originalRequests, [{
      gcid: 'resource-wmv3-origin',
      info: { videoCodec: 'wmv3', audioCodec: 'wmapro', videoType: 'asf', mimeType: 'video/x-ms-asf' },
    }]))
    await expect(originalApi.getPlaybackSource({ fileId: 'file-wmv-origin', fileName: 'legacy.wmv' }))
      .rejects.toThrow('暂不支持该视频编码或封装格式')

    expect(noResourceRequests).toHaveLength(1)
    expect(originalRequests).toHaveLength(1)
  })

  it('signs the original resource even when Chromium thumbnail playback rejects its format', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests, [
      { gcid: 'resource-h264-transcode', info: { source: 1, video_codec: 'h264', mime_type: 'video/mp4' } },
      { gcid: 'resource-wmv-origin', info: { source: 0, video_codec: 'wmv3', video_type: 'asf' } },
    ]))

    const source = await api.getOriginalPlaybackSource({ fileId: 'file-fixture', fileName: 'legacy.wmv' })

    expect(source.resource).toMatchObject({ gcid: 'resource-wmv-origin', isOrigin: true })
    expect(requests.at(-1)).toEqual({
      path: '/userres/v1/file/get_vod_download_url',
      body: { fileId: 'file-fixture', gcid: 'resource-wmv-origin' },
    })
  })

  it('refuses to silently fall back to a transcode when several resources have no original marker', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests, [
      { gcid: 'resource-360', info: { source: 1, video_codec: 'h264', mime_type: 'video/mp4' } },
      { gcid: 'resource-720', info: { source: 1, video_codec: 'h264', mime_type: 'video/mp4' } },
    ]))

    await expect(api.getOriginalPlaybackSource({ fileId: 'file-fixture', fileName: 'fixture.mp4' }))
      .rejects.toThrow('视频暂无可用原画资源')
    expect(requests).toHaveLength(1)
  })

  it('uses exact detail and VOD request bodies and carries stable cache metadata', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests))
    const source = await api.getPlaybackSource({ fileId: 'file-fixture', fileName: 'fixture.mp4' })

    expect(requests).toEqual([
      { path: '/userres/v1/file/get_file_detail', body: { fileId: 'file-fixture' } },
      { path: '/userres/v1/file/get_vod_download_url', body: { fileId: 'file-fixture', gcid: 'resource-240-hevc' } },
    ])
    expect(source).toMatchObject({
      kind: 'hls',
      duration: 100,
      resource: { gcid: 'resource-240-hevc' },
    })
    expect(source.contentIdentity).toContain('file-content')
    expect(source.contentIdentity).toContain('200')
  })
})

describe('getDetail in-memory cache', () => {
  it('serves repeated getDetail calls from the cache within the TTL and clears on clearEphemeralUrls', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests))
    const file = { fileId: 'file-fixture', fileName: 'fixture.mp4', modifiedAt: '200' }

    const first = await api.getDetail(file)
    const second = await api.getDetail(file)

    expect(first).toEqual(second)
    expect(first.file.modifiedAt).toBe('200')
    expect(requests.filter(request => request.path.endsWith('get_file_detail'))).toHaveLength(1)

    api.clearEphemeralUrls()
    await api.getDetail(file)
    expect(requests.filter(request => request.path.endsWith('get_file_detail'))).toHaveLength(2)
  })

  it('refetches getDetail when modifiedAt changes', async () => {
    const requests: Array<{ path: string, body: RequestBody }> = []
    const api = new VideoGuangyaApi(fakeBridge(requests))

    await api.getDetail({ fileId: 'file-fixture', fileName: 'fixture.mp4', modifiedAt: '200' })
    await api.getDetail({ fileId: 'file-fixture', fileName: 'fixture.mp4', modifiedAt: '201' })

    expect(requests.filter(request => request.path.endsWith('get_file_detail'))).toHaveLength(2)
  })
})
