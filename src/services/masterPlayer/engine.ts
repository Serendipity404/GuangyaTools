import Hls from 'hls.js'
import { reactive } from 'vue'
import type { PlaybackCandidate, VideoFileRecord } from '../../types/guangya'
import type { VideoGuangyaApi } from '../videoGuangyaApi'
import type { PlaybackSource } from '../../types/guangya'
import { prepareAv, type Av, type Stream } from './av'
import { PGS_CODEC_ID } from './pgsDecoder'
import { PgsRenderer } from './pgsRenderer'
import { isSupportedTextSubtitle, isUnsupportedGraphicSubtitle } from './subtitleCodecs'
import { isMkvTextCodec, type MkvSubtitleTap, type MkvSubtitleTrack } from './mkvSubtitleTap'
import { probeSubtitles, subtitleContainer, type ProbedSubtitleTrack } from './subtitleProbe'
import { DEFAULT_MASTER_AUDIO_SETTINGS, type MasterAudioSettings } from './audio'

type MediaVideo = HTMLVideoElement & {
  audioTracks?: ArrayLike<{ label: string; language: string; enabled: boolean }>
}
export type Kernel = '自动' | '浏览器' | 'AVPlayer'
export interface EngineAudioOptions {
  kernel?: Kernel
  audio?: Pick<MasterAudioSettings, 'volume' | 'muted'>
  onAudioChange?: (audio: MasterAudioSettings) => void
  overlay?: () => HTMLElement | undefined
}
export function createEngine(
  host: HTMLElement,
  api: VideoGuangyaApi,
  ended: () => void,
  options: EngineAudioOptions = {},
) {
  const initialVolume = Number.isFinite(options.audio?.volume)
    ? Math.min(1, Math.max(options.audio!.volume, 0))
    : DEFAULT_MASTER_AUDIO_SETTINGS.volume
  const state = reactive({
    choices: [] as PlaybackCandidate[],
    index: 0,
    kernel: options.kernel ?? ('自动' as Kernel),
    active: '',
    busy: '',
    buffering: false,
    generation: 0,
    error: '',
    paused: false,
    mutedStart: false,
    muted: options.audio?.muted === true,
    time: 0,
    duration: 0,
    volume: initialVolume,
    rate: 1,
    audio: [] as { id: number; label: string }[],
    subtitles: [] as {
      id: number
      label: string
      codecId: number
      pgs: boolean
      supported: boolean
      needsAvPlayer?: boolean
      order?: number
      format?: string
    }[],
    audioId: -1,
    subtitleId: -1,
    embedded: '',
    subtitleNotice: '',
    scanNotice: '',
    delay: 0,
  })
  let file: VideoFileRecord
  let task = new AbortController()
  let video: MediaVideo | undefined
  let av: Av | undefined
  let signed = ''
  let subtitleTap: MkvSubtitleTap | undefined
  let avStreams: Stream[] = []
  let scannedTracks: ProbedSubtitleTrack[] = []
  // undefined follows the file default, null means explicitly off or external.
  let pendingSubtitle: ProbedSubtitleTrack | null | undefined
  const subtitleFallback = new Set<number>()
  let subtitleTicket = 0
  let pgs: PgsRenderer | undefined
  let activeMkvText: MkvSubtitleTrack | undefined
  const clearPgs = () => {
    pgs?.detach()
    pgs = undefined
  }
  const overlayHost = () => options.overlay?.() ?? host
  let desiredPause = false
  const tried = new Set<string>()
  let refreshed = false
  const stop = () => {
    task.abort()
    subtitleTicket++
    state.generation++
    seeking = undefined
    state.buffering = false
    clearPgs()
    activeMkvText = undefined
    const tap = subtitleTap
    subtitleTap = undefined
    if (tap) {
      tap.onReset = undefined
      tap.onPacket = undefined
      tap.close()
    }
    avStreams = []
    scannedTracks = []
    signed = ''
    video = undefined
    av = undefined
    host.replaceChildren()
    state.audio = []
    state.subtitles = []
    state.embedded = ''
    state.subtitleNotice = ''
    state.scanNotice = ''
    state.audioId = state.subtitleId = -1
  }
  let seeking: object | undefined
  function seek(t: number) {
    if (!Number.isFinite(t)) return
    state.time = Math.max(0, Math.min(t, state.duration || t))
    if (video?.readyState) video.currentTime = state.time
    if (av) {
      const current = seeking = {}
      void av.seek(BigInt(Math.round(state.time * 1000))).then(() => updateAv()).catch(() => {})
        .finally(() => { if (current === seeking) seeking = undefined })
    }
    pgs?.refresh()
  }
  function rate(n: number) {
    state.rate = n
    if (video) video.playbackRate = n
    av?.setPlaybackRate(n)
  }
  function effectiveVolume() {
    return state.muted || state.mutedStart ? 0 : state.volume
  }
  function applyAudio() {
    if (video) {
      video.volume = state.volume
      video.muted = state.muted || state.mutedStart
    }
    av?.setVolume(effectiveVolume(), true)
  }
  function updateAudio() {
    applyAudio()
    options.onAudioChange?.({
      version: 1,
      volume: state.volume,
      muted: state.muted,
    })
  }
  function volume(n: number) {
    if (!Number.isFinite(n)) return
    state.volume = Math.min(1, Math.max(n, 0))
    state.muted = false
    state.mutedStart = false
    updateAudio()
  }
  function setMuted(muted: boolean) {
    state.muted = muted
    state.mutedStart = false
    updateAudio()
  }
  function unmute() {
    setMuted(false)
  }
  async function pause(paused: boolean) {
    desiredPause = state.paused = paused
    const signal = task.signal
    try {
      if (av) {
        if (paused) await av.pause()
        else {
          if (av.isSuspended()) await av.resume()
          await av.play()
        }
      } else if (video) {
        if (paused) video.pause()
        else await video.play()
      }
    } catch (err) {
      if (signal.aborted) return
      if (video && !paused && (err as Error).name === 'NotAllowedError') {
        video.muted = state.mutedStart = true
        try {
          await video.play()
          return
        } catch {
          if (signal.aborted) return
        }
      }
      desiredPause = state.paused = true
    }
  }
  function setTracks(streams: Stream[], player: Av) {
    const tracks = (type: number) =>
      streams
        .filter((s) => s.codecparProxy.codecType === type)
        .map((s, i) => ({ id: s.id, label: [s.metadata?.title, s.metadata?.language].filter((v, j, a) => v && a.indexOf(v) === j).join(' · ') || `${i + 1}` }))
    state.audio = tracks(1)
    avStreams = streams
    state.subtitles = streams
      .filter((s) => s.codecparProxy.codecType === 3)
      .map((s, i) => {
        const codecId = s.codecparProxy.codecId
        const pgsTrack = codecId === PGS_CODEC_ID
        const mkvTrack = pgsTrack ? pgsTrackFor(streams, s.id) : undefined
        return {
          id: s.id,
          label: s.metadata?.title || s.metadata?.language || `${i + 1}`,
          codecId,
          pgs: pgsTrack,
          supported: pgsTrack ? mkvTrack?.compression !== 'unsupported' : !isUnsupportedGraphicSubtitle(codecId),
        }
      })
    state.audioId = player.getSelectedAudioStreamId()
  }
  function subtitleDelay(seconds: number) {
    state.delay = seconds
    av?.setSubtitleDelay(Math.round(seconds * 1000))
    updateNative()
    updateAv()
    pgs?.refresh()
  }
  function updateNative() {
    const track = video?.textTracks[state.subtitleId]
    if (!track) return
    const cues = track.cues
    if (!cues?.length || !('text' in cues[0])) {
      track.mode = 'showing'
      state.embedded = ''
      return
    }
    if (track.mode !== 'hidden') track.mode = 'hidden'
    const t = state.time - state.delay
    let lo = 0,
      hi = cues.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (cues[mid].startTime <= t) lo = mid + 1
      else hi = mid
    }
    const lines = []
    for (let i = Math.max(0, lo - 4); i < lo; i++) {
      const cue = cues[i] as VTTCue
      if (cue.endTime > t && cue.text) lines.push(cue.text.replace(/<[^>]{1,256}>/g, ''))
    }
    state.embedded = lines.join('\n')
  }
  // Mirror only libmedia's readable dialogue; PGS is painted on its own overlay.
  // Readable dialogue nodes are always hidden so libmedia's default stream cannot
  // flash before we attach our own controlled caption layer.
  function decodeMkvSubtitleText(track: MkvSubtitleTrack, data: Uint8Array) {
    let text = new TextDecoder().decode(data).replace(/\0+$/, '')
    if (track.codecId === 'S_TEXT/ASS' || track.codecId === 'S_TEXT/SSA') {
      text = text.replace(/^Dialogue:\s*/i, '')
      for (let i = 0; i < 8; i++) {
        const comma = text.indexOf(',')
        if (comma < 0) return ''
        text = text.slice(comma + 1)
      }
    }
    return text
      .replace(/\[Nn]/g, '\n')
      .replace(/\\h/g, ' ')
      .replace(/\{[^}]*\}/g, '')
      .replace(/<[^>]{1,256}>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .trim()
  }
  function mkvTextAt(track: MkvSubtitleTrack, at: number) {
    if (!subtitleTap) return ''
    const packets = subtitleTap.packets(track.number)
    const lines: string[] = []
    const seen = new Set<string>()
    for (let i = 0; i < packets.length; i++) {
      const packet = packets[i]
      if (packet.time > at + 0.02) continue
      let end = packet.duration && packet.duration > 0 ? packet.time + packet.duration : undefined
      if (end === undefined) {
        let next = Infinity
        for (let j = i + 1; j < packets.length; j++) {
          if (packets[j].time > packet.time + 0.01 && packets[j].time < next) next = packets[j].time
        }
        end = Number.isFinite(next) ? next : packet.time + 4
      }
      if (at >= end) continue
      const text = decodeMkvSubtitleText(track, packet.data)
      if (text && !seen.has(text)) {
        seen.add(text)
        lines.push(text)
      }
    }
    return lines.join('\n')
  }
  function updateAv() {
    const lines: string[] = []
    const seen = new Set<string>()
    const pgsSelected = state.subtitles.some((s) => s.id === state.subtitleId && s.pgs)
    const activeText = state.subtitleId >= 0 && !pgsSelected
    if (activeMkvText) {
      const text = mkvTextAt(activeMkvText, Math.max(0, state.time - state.delay))
      state.embedded = text
    }
    for (const node of host.querySelectorAll<HTMLElement>('.ASS-dialogue')) {
      const text = node.innerText.trim()
      const readable = !!text && !node.querySelector('svg,img,canvas')
      node.classList.toggle('gya-text-mirror', readable)
      if (readable && activeText && !activeMkvText && !seen.has(text)) {
        seen.add(text)
        lines.push(text)
      }
    }
    if (!activeMkvText) state.embedded = lines.join('\n')
  }
  function scannedCodecId(track: ProbedSubtitleTrack) {
    if (track.pgs) return PGS_CODEC_ID
    if (track.format === 'vobsub') return 94208
    if (track.format === 'dvbsub') return 94209
    if (track.format === 'closed_caption') return 94211
    if (track.format === 'text' && !track.supported) return 94215
    return 94212
  }
  function scannedNativeTracks() {
    return scannedTracks.map((track, i) => ({
      id: -(i + 2),
      label: track.label,
      codecId: scannedCodecId(track),
      pgs: track.pgs,
      supported: track.supported,
      needsAvPlayer: true,
      order: track.order,
      format: track.format,
    }))
  }
  function matchPendingTrack(pending: ProbedSubtitleTrack) {
    const indexed = state.subtitles[pending.order]
    const matches = (s: (typeof state.subtitles)[number]) =>
      s.pgs === pending.pgs && s.supported && s.label === pending.label
    if (indexed && matches(indexed)) return indexed
    return state.subtitles.find(matches) ?? (indexed?.supported && indexed.pgs === pending.pgs ? indexed : undefined)
  }
  function pgsTrackFor(playerStreams: Stream[], id: number) {
    const pgsStreams = playerStreams.filter(
      (s) => s.codecparProxy.codecType === 3 && s.codecparProxy.codecId === PGS_CODEC_ID,
    )
    const index = pgsStreams.findIndex((s) => s.id === id)
    return index >= 0 ? subtitleTap?.pgsTracks[index] : undefined
  }
  function mkvTextTrackFor(playerStreams: Stream[], id: number) {
    if (!subtitleTap) return undefined
    const subtitleStreams = playerStreams.filter((s) => s.codecparProxy.codecType === 3)
    const index = subtitleStreams.findIndex((s) => s.id === id)
    if (index < 0) return undefined
    const tracks = subtitleTap.subtitleTracks
    if (!tracks) return undefined
    const track = tracks[index]
    return track && isMkvTextCodec(track.codecId) ? track : undefined
  }
  async function syncAvMkvText(player: Av, id: number, signal: AbortSignal) {
    const mkvTrack = mkvTextTrackFor(avStreams, id)
    if (!mkvTrack || !subtitleTap) return false
    player.setSubtitleEnable(false)
    activeMkvText = mkvTrack
    const at = Number(player.currentTime) / 1000 || state.time
    const buffered = subtitleTap.packets(mkvTrack.number)
    const useful = buffered.some((packet) => {
      if (packet.time >= at - 0.05) return true
      const end = packet.time + (packet.duration && packet.duration > 0 ? packet.duration : 4)
      return end > at
    })
    if (!useful) {
      await player.seek(BigInt(Math.max(0, Math.round(at * 1000))))
      signal.throwIfAborted()
    }
    state.embedded = mkvTextAt(mkvTrack, Math.max(0, at - state.delay))
    if (desiredPause) await player.pause()
    return true
  }
  async function syncAvPgs(player: Av, id: number, signal: AbortSignal) {
    const mkvTrack = pgsTrackFor(avStreams, id)
    if (!mkvTrack || !subtitleTap) {
      state.subtitleNotice = '未能定位此 PGS 字幕轨道'
      return false
    }
    player.setSubtitleEnable(false)
    activeMkvText = undefined
    if (!pgs) {
      pgs = new PgsRenderer({
        host: overlayHost,
        time: () => state.time,
        delay: () => state.delay,
      })
    }
    if (!subtitleTap.onReset) subtitleTap.onReset = () => pgs?.reset()
    const at = Number(player.currentTime) / 1000 || state.time
    const buffered = subtitleTap.packets(mkvTrack.number)
    pgs.attach(subtitleTap, mkvTrack.number)
    player.setSubtitleDelay(Math.round(state.delay * 1000))
    // Playback normally already buffers a PGS display set at or before now.
    // Seeking then would clear that buffer and could miss a sparse pre-keyframe
    // composition; only resync through the demuxer when no past packet exists.
    if (!buffered.some((packet) => packet.time <= at + 0.05)) {
      await player.seek(BigInt(Math.max(0, Math.round(at * 1000))))
      signal.throwIfAborted()
    }
    if (desiredPause) await player.pause()
    return true
  }
  async function syncAvText(player: Av, id: number, signal: AbortSignal) {
    if (id < 0) {
      player.setSubtitleEnable(false)
      return
    }
    const current = player.getSelectedSubtitleStreamId()
    if (id !== current) await player.selectSubtitle(id)
    signal.throwIfAborted()
    // Enabling an already selected stream used to stop/reset the renderer right
    // after selectSubtitle started it. Enable once, then seek to resynchronise
    // the subtitle demuxer and decoder at the current playback position.
    player.setSubtitleEnable(true)
    player.setSubtitleDelay(Math.round(state.delay * 1000))
    const at = Number(player.currentTime) / 1000 || state.time
    await player.seek(BigInt(Math.max(0, Math.round(at * 1000))))
    signal.throwIfAborted()
    if (desiredPause) await player.pause()
  }
  async function finalizeAvSubtitles(player: Av, signal: AbortSignal) {
    if (signal.aborted || av !== player) return
    const pending = pendingSubtitle
    if (pending === null || (!pending && !state.subtitles.some(t => t.supported))) {
      player.setSubtitleEnable(false)
      activeMkvText = undefined
      state.subtitleId = -1
      state.embedded = ''
      updateAv()
      return
    }
    const target = pending ? matchPendingTrack(pending) : state.subtitles.find(t => t.supported)
    if (!target) {
      state.subtitleNotice = '未能定位所选字幕轨道'
      player.setSubtitleEnable(false)
      state.subtitleId = -1
      state.embedded = ''
      updateAv()
      return
    }
    const ticket = ++subtitleTicket
    try {
      if (target.pgs) {
        state.embedded = ''
        if (!(await syncAvPgs(player, target.id, signal))) return
      } else if (subtitleTap && mkvTextTrackFor(avStreams, target.id)) {
        clearPgs()
        await syncAvMkvText(player, target.id, signal)
      } else {
        clearPgs()
        activeMkvText = undefined
        await syncAvText(player, target.id, signal)
      }
      if (signal.aborted || av !== player || ticket !== subtitleTicket) return
      state.subtitleId = target.id
      state.embedded = ''
      updateAv()
    } catch {
      if (signal.aborted || av !== player || ticket !== subtitleTicket) return
      state.subtitleId = -1
      state.embedded = ''
      state.subtitleNotice = '切换字幕失败，请重试或重新打开视频'
      updateAv()
    }
  }
  async function track(audio: boolean, id: number) {
    const signal = task.signal
    if (audio) {
      if (av) await av.selectAudio(id)
      else if (video?.audioTracks) {
        Array.from(video.audioTracks).forEach((t, i) => (t.enabled = i === id))
      }
      if (!signal.aborted) state.audioId = id
      return
    }
    state.subtitleNotice = ''
    const selected = state.subtitles.find((t) => t.id === id)
    if (selected && !selected.supported) {
      state.subtitleNotice = '此字幕为暂不支持的图形格式，请切换文本字幕或导入 SRT / VTT / ASS 字幕'
      return
    }
    if (id === -1) pendingSubtitle = null
    else if (selected) pendingSubtitle = {
      order: selected.order ?? state.subtitles.indexOf(selected),
      codecId: selected.format ?? '', format: selected.format ?? '',
      label: selected.label, pgs: selected.pgs, supported: selected.supported,
    }
    if (!av) {
      if (selected?.needsAvPlayer) {
        choose(state.index, 'AVPlayer', true)
        return
      }
      if (!video) {
        if (id >= 0) state.subtitleNotice = '当前播放内核无法显示此字幕'
        return
      }
      Array.from(video.textTracks).forEach((t, i) => (t.mode = i === id ? 'showing' : 'disabled'))
      state.subtitleId = id
      state.embedded = ''
      state.subtitleNotice = ''
      updateNative()
      return
    }
    if (id >= 0 && !selected) {
      state.subtitleNotice = '未找到所选字幕轨道'
      return
    }
    const player = av
    if (id < 0) {
      activeMkvText = undefined
      clearPgs()
    }
    const ticket = ++subtitleTicket
    const previous = state.subtitleId
    try {
      if (selected?.pgs) {
        state.embedded = ''
        if (!(await syncAvPgs(player, id, signal))) return
      } else if (subtitleTap && mkvTextTrackFor(avStreams, id)) {
        clearPgs()
        await syncAvMkvText(player, id, signal)
      } else {
        clearPgs()
        activeMkvText = undefined
        await syncAvText(player, id, signal)
      }
      if (signal.aborted || av !== player || ticket !== subtitleTicket) return
      state.subtitleId = id
      state.embedded = ''
      updateAv()
    } catch {
      if (signal.aborted || av !== player || ticket !== subtitleTicket) return
      state.subtitleId = previous
      state.embedded = ''
      state.subtitleNotice = '切换字幕失败，请重试或重新打开视频'
      updateAv()
    }
  }
  async function start(
    index: number,
    software: boolean,
    refresh = false,
    preset?: {
      source: PlaybackSource
      scanned?: ProbedSubtitleTrack[]
      scanNotice?: string
      mainThread?: boolean
    },
  ) {
    stop()
    if (preset?.scanned) {
      scannedTracks = preset.scanned
      state.scanNotice = preset.scanNotice ?? ''
    }
    const { signal } = (task = new AbortController())
    const candidate = state.choices[index]
    state.index = index
    const key = `${index}-${software}`
    tried.add(key)
    state.error = ''
    state.mutedStart = false
    state.active = ''
    state.busy = refresh ? '正在更新播放地址…' : software ? '正在加载兼容内核…' : '正在打开视频…'
    const stage = document.createElement('div')
    host.append(stage)
    let timer = setTimeout(() => fail('timeout'), software ? 45000 : 16000)
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    const fail = (reason: string) => {
      if (signal.aborted) return
      if (!refreshed && ['signature', 'network', 'URL', 'NETWORK'].includes(reason)) {
        refreshed = true
        void start(index, software, true)
        return
      }
      if (
        candidate &&
        signed &&
        !software &&
        candidate.kind !== 'hls' &&
        state.kernel !== '浏览器' &&
        !tried.has(`${index}-true`)
      ) {
        void start(index, true)
        return
      }
      if (software && preset?.scanned?.length && !subtitleFallback.has(index)) {
        subtitleFallback.add(index)
        void start(index, false, false, { ...preset, scanNotice: '字幕内核加载失败，已回到浏览器播放' })
        return
      }
      const next = state.choices.findIndex((_, i) => !tried.has(`${i}-false`) && !tried.has(`${i}-true`))
      if (next >= 0) {
        void start(next, false)
        return
      }
      stop()
      state.busy = ''
      state.error = reason === 'AUTH' ? '登录已失效，请刷新网盘页面' : '当前资源无法播放，请重试或切换播放器'
    }
    const finish = () => {
      if (!signal.aborted) ended()
    }
    const ready = (kernel: string) => {
      clearTimeout(timer)
      state.active = kernel
      state.busy = ''
      refreshed = false
      rate(state.rate)
      applyAudio()
    }
    try {
      if (!candidate) throw Error('missing candidate')
      const source = preset?.source ?? (await api.getPlaybackSourceForCandidate(file, candidate, signal, refresh))
      if (signal.aborted) return
      signed = source.url
      state.duration = candidate.duration ?? 0
      if (state.duration && state.time >= state.duration) state.time = 0
      const ext = file.fileName.split('.').at(-1)!.toLowerCase()
      if (!software && source.kind !== 'hls' && subtitleContainer(ext)) {
        let tracks: ProbedSubtitleTrack[]
        let notice: string | undefined
        if (preset?.scanned) {
          tracks = preset.scanned
          notice = preset.scanNotice
        } else {
          state.busy = '正在扫描内嵌字幕…'
          const result = await probeSubtitles(signed, ext, candidate.fileSize ?? source.fileSize, signal)
          if (signal.aborted) return
          tracks = result.tracks
          notice = result.notice
        }
        scannedTracks = tracks
        state.scanNotice = notice ?? ''
        if (tracks.some((t) => t.supported) && pendingSubtitle !== null && !subtitleFallback.has(index)) {
          await start(index, true, false, { source, scanned: tracks, scanNotice: notice })
          return
        }
        state.busy = '正在打开视频…'
      }
      if (software && source.kind !== 'hls') {
        let prepared: Awaited<ReturnType<typeof prepareAv>>
        try {
          prepared = await prepareAv(
            stage,
            signed,
            ext,
            candidate.fileSize,
            signal,
            fail,
            finish,
            {
              forceMainThread: preset?.mainThread === true,
              preferInline: ext === 'mkv' && state.duration > 0 && (candidate.fileSize ?? source.fileSize ?? 0) / state.duration >= 2_000_000,
            },
          )
        } catch (error) {
          if (
            !preset?.mainThread &&
            !signal.aborted &&
            (error as { workerStartup?: boolean })?.workerStartup === true
          ) {
            await start(index, true, false, {
              source,
              scanned: scannedTracks,
              scanNotice: state.scanNotice,
              mainThread: true,
            })
            return
          }
          throw error
        }
        if (signal.aborted) return
        const { player, streams, subtitleTap: tap } = prepared
        av = player
        subtitleTap = tap
        if (tap) tap.onReset = () => pgs?.reset()
        player.setVolume(effectiveVolume(), true)
        await player.play()
        if (signal.aborted) return
        state.duration = Number(player.getDuration()) / 1000 || state.duration
        setTracks(streams, player)
        const captions = new MutationObserver(updateAv)
        captions.observe(stage, { subtree: true, childList: true, characterData: true })
        signal.addEventListener('abort', () => captions.disconnect(), { once: true })
        if (state.time > 0 && state.time < state.duration)
          await player.seek(BigInt(Math.floor(state.time * 1000)))
        if (signal.aborted) return
        const resize = new ResizeObserver(() => {
          if (!signal.aborted && stage.clientWidth) player.resize(stage.clientWidth, stage.clientHeight)
        })
        resize.observe(stage)
        const hasAudio = streams.some((s) => s.codecparProxy.codecType === 1)
        let lastProgress = performance.now()
        let since = lastProgress, origin = state.time, speed = state.rate
        const reset = () => {
          since = lastProgress = performance.now()
          origin = state.time
          speed = state.rate
          state.buffering = false
        }
        document.addEventListener('visibilitychange', reset, { signal })
        let subtitlesFinalized = false
        const interval = setInterval(() => {
          if (signal.aborted) return
          if (state.busy) {
            const stats = player.getStats()
            if (!Number(stats.videoFrameRenderCount) || (hasAudio && !Number(stats.audioFrameRenderCount)))
              return
            ready('AVPlayer')
            if (desiredPause || player.isSuspended()) void pause(true)
            if (!subtitlesFinalized) {
              subtitlesFinalized = true
              void finalizeAvSubtitles(player, signal)
            }
          }
          const time = Number(player.currentTime) / 1000
          const now = performance.now()
          if (time !== state.time) lastProgress = now
          state.time = time
          if (state.paused || seeking || document.hidden || speed !== state.rate || time < origin) reset()
          else if (now - lastProgress > 750) state.buffering = true
          else if (now - since >= 1000) {
            // Jitter in AVPlayer's clock is normal. Require a full healthy window before resuming previews.
            state.buffering = (time - origin) * 1000 < (now - since) * speed * (state.buffering ? 0.85 : 0.7)
            since = now
            origin = time
          }
          if (av === player && state.subtitleId >= 0) updateAv()
        }, 250)
        signal.addEventListener(
          'abort',
          () => {
            clearInterval(interval)
            resize.disconnect()
          },
          { once: true },
        )
        return
      }
      const v = (video = document.createElement('video') as MediaVideo)
      v.playsInline = true
      v.crossOrigin = 'anonymous'
      v.volume = state.volume
      v.muted = state.muted || state.mutedStart
      stage.append(v)
      let hls: Hls | undefined
      signal.addEventListener(
        'abort',
        () => {
          hls?.destroy()
          v.pause()
          v.removeAttribute('src')
          v.load()
        },
        { once: true },
      )
      const listTracks = () => {
        if (scannedTracks.length) {
          state.subtitles = scannedNativeTracks()
          return
        }
        state.subtitles = Array.from(v.textTracks, (t, id) => ({
          id,
          label: t.label || t.language || `${id + 1}`,
          codecId: 0,
          pgs: false,
          supported: true,
        })).filter(({ id }) => ['subtitles', 'captions'].includes(v.textTracks[id].kind))
        const target = pendingSubtitle
          ? matchPendingTrack(pendingSubtitle)
          : pendingSubtitle === null ? undefined : state.subtitles[0]
        if (!target) state.embedded = ''
        state.subtitleId = target?.id ?? -1
        for (const { id } of state.subtitles) v.textTracks[id].mode = target?.id === id ? 'showing' : 'disabled'
        updateNative()
      }
      if (scannedTracks.length) listTracks()
      v.textTracks.addEventListener('addtrack', listTracks, { signal })
      v.textTracks.addEventListener('removetrack', listTracks, { signal })
      v.textTracks.addEventListener('change', updateNative, { signal })
      v.addEventListener('error', () => fail(v.error?.code === 2 ? 'network' : 'codec'), { signal })
      v.addEventListener(
        'loadedmetadata',
        () => {
          if (Number.isFinite(v.duration)) state.duration = v.duration
          if (state.time && state.time < state.duration) seek(state.time)
          const activeAudio = v.audioTracks
          if (activeAudio?.length) {
            state.audio = Array.from(activeAudio, (a, id) => ({
              id,
              label: [a.label, a.language].filter((v, j, list) => v && list.indexOf(v) === j).join(' · ') || `${id + 1}`,
            }))
            state.audioId = Array.from(activeAudio).findIndex((a) => a.enabled)
          }
          listTracks()
        },
        { signal },
      )
      const audioExpected = candidate?.resource.info?.audioCodec
      v.addEventListener(
        'timeupdate',
        () => {
          if (state.busy) return
          state.time = v.currentTime
          updateNative()
          const audioBytes = (v as HTMLVideoElement & { webkitAudioDecodedByteCount?: number })
            .webkitAudioDecodedByteCount
          if (audioExpected && state.time > 3 && audioBytes === 0 && !hls && !v.paused) fail('codec')
        },
        { signal },
      )
      v.addEventListener('waiting', () => (state.buffering = true), { signal })
      for (const event of ['playing', 'canplay', 'seeked', 'pause'])
        v.addEventListener(event, () => (state.buffering = false), { signal })
      v.addEventListener('ended', finish, { signal })
      v.addEventListener('play', () => (state.paused = false), { signal })
      v.addEventListener('pause', () => (state.paused = true), { signal })
      v.addEventListener(
        'loadeddata',
        () => {
          if (!v.videoWidth) return fail('codec')
          ready(hls ? 'HLS' : '浏览器')
          if (!desiredPause) void pause(false)
        },
        { signal, once: true },
      )
      if (source.kind === 'hls' && Hls.isSupported()) {
        hls = new Hls({
          maxBufferLength: 20,
          maxMaxBufferLength: 40,
          backBufferLength: 15,
          maxBufferSize: 32 * 1024 ** 2,
        })
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) fail(data.type === 'networkError' ? 'network' : 'codec')
        })
        hls.loadSource(signed)
        hls.attachMedia(v)
      } else v.src = signed
    } catch (error) {
      const e = error as { reason?: string; code?: string }
      fail(e.reason || e.code || 'codec')
    }
  }
  function choose(index: number, kernel = state.kernel, keepPending = false) {
    if (!state.choices[index]) return
    if (!keepPending) state.kernel = kernel
    tried.clear()
    refreshed = false
    void start(index, kernel === 'AVPlayer' && state.choices[index]?.kind !== 'hls')
  }
  async function open(next: VideoFileRecord, time = 0) {
    stop()
    const { signal } = (task = new AbortController())
    file = next
    subtitleFallback.clear()
    pendingSubtitle = undefined
    state.time = time
    desiredPause = state.paused = false
    state.choices = []
    state.duration = 0
    state.error = ''
    state.busy = '正在读取可用画质…'
    try {
      const choices = await api.getMasterCandidates(file, signal)
      if (signal.aborted) return
      if (!choices.length) throw Error('empty')
      state.choices = choices
      choose(0)
    } catch {
      if (signal.aborted) return
      state.error = '没有可用资源，请检查登录状态或稍后重试'
      state.busy = ''
    }
  }
  return {
    state,
    open,
    choose,
    seek,
    rate,
    volume,
    setMuted,
    pause,
    unmute,
    track,
    subtitleDelay,
    stop,
    address: () => signed,
  }
}
export type MasterEngine = ReturnType<typeof createEngine>
