<script setup lang="ts">
import { qualityLabel } from '../services/masterPlayer/quality'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { matchingSubtitles, playbackHistory, playlist } from '../services/masterPlayer/library'
import {
  caption,
  fetchSubtitle,
  MAX_SUBTITLE,
  parseSubtitles,
  type Cue,
} from '../services/masterPlayer/subtitles'
import { createEngine, type Kernel, type MasterEngine } from '../services/masterPlayer/engine'
import { loadMasterKernel, saveMasterKernel, loadPreviewMode, savePreviewMode, previewModes, type PreviewMode } from '../services/videoPlaybackSettings'
import { loadMasterAudio, saveMasterAudio } from '../services/masterPlayer/audio'
import { launchPotPlayer, navigateToNativePlayer } from '../services/videoPlayback'
import type { MasterRequest } from '../services/masterPlayer/tab'
import type { VideoGuangyaApi } from '../services/videoGuangyaApi'
import type { VideoFileRecord } from '../types/guangya'
import type { GuangyaItem } from '../types'
import MasterTimeline from './MasterTimeline.vue'
import MasterSubtitleSettings from './MasterSubtitleSettings.vue'
import { clamp, subtitlePreferences } from '../services/masterPlayer/subtitleStyle'
import MasterIcon from './MasterIcon.vue'
import '../styles/masterPlayer.css'

const props = defineProps<{
  thumbnailsEnabled?: boolean
  request: MasterRequest
  api: VideoGuangyaApi
  files: VideoFileRecord[]
  list: (directory: string) => Promise<GuangyaItem[]>
}>()
const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
const file = ref(props.request.file)
const stage = ref<HTMLElement>()
const captionBounds = ref<HTMLElement>()
const engine = shallowRef<MasterEngine>()
const state = computed(() => engine.value?.state)
const selectedSubtitle = computed(() =>
  state.value?.subtitles?.find((t) => t.id === state.value?.subtitleId),
)
const pgsSelected = computed(() => selectedSubtitle.value?.pgs === true)
const message = ref('')
let externalRequest = new AbortController()
function external(native: boolean) {
  if (native) {
    engine.value?.stop()
    if (!props.request.tab) emit('close')
    navigateToNativePlayer(file.value.fileId)
    return
  }
  const url = engine.value?.address()
  if (url) {
    void engine.value?.pause(true)
    launchPotPlayer(url)
    return
  }
  const { signal } = externalRequest
  void props.api
    .getBestPlaybackSource(file.value, signal)
    .then((source) => {
      if (dialog.value?.open && !signal.aborted) launchPotPlayer(source.url)
    })
    .catch(() => {
      if (!signal.aborted) notify('获取地址失败')
    })
}
const marks = playbackHistory(props.request.account)
const queue = ref(playlist(props.files, file.value))
const position = computed(() => queue.value.findIndex((f) => f.fileId === file.value.fileId))
const drawer = ref<'' | '列表' | '字幕' | '播放设置' | '画质'>('')
const ccMenu = ref(false)
const popup = ref<'rate' | 'audio'>()
const kernels: Kernel[] = ['自动', '浏览器', 'AVPlayer']
const rates = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4]
const rateLabel = (n: number) => `${Number.isInteger(n) ? n.toFixed(1) : n}×`
function closePopup(focus = true) {
  const name = popup.value
  popup.value = undefined
  if (name && focus) panel.value?.querySelector<HTMLButtonElement>(`[data-popup=${name}] > button`)?.focus({preventScroll:true})
}
function togglePopup(name: 'audio' | 'rate') {
  if (popup.value === name) return closePopup()
  closeCc(false)
  if (name === 'rate') drawer.value = ''
  popup.value = name
  void nextTick(() => {
    const list = panel.value?.querySelector(`[data-popup=${name}] [role=menu]`)
    const item = list?.querySelector<HTMLButtonElement>('[aria-checked=true]') ?? list?.querySelector('button')
    item?.focus({preventScroll:true})
    item?.scrollIntoView?.({block:'nearest'})
  })
}
const ccWrap = ref<HTMLElement>()
const qualities = computed(() => state.value?.choices.map(({ resource }, i) => qualityLabel(resource, i)) ?? [])
function chooseQuality(i: number) {
  if (state.value?.index !== i) engine.value?.choose(i)
  dismiss()
}
const idle = ref(false)
const full = ref(false)
const previewing = ref(false)
const pinned = computed(
  () =>
    !!(
      previewing.value ||
      moving.value ||
      drawer.value ||
      !!popup.value || ccMenu.value ||
      state.value?.buffering ||
      state.value?.paused ||
      state.value?.busy ||
      state.value?.error ||
      dragging.value !== undefined ||
      message.value
    ),
)
let hideTimer: ReturnType<typeof setTimeout>
let clickTimer: ReturnType<typeof setTimeout> | undefined
function wake() {
  clearTimeout(hideTimer)
  idle.value = false
  hideTimer = setTimeout(() => {
    idle.value = true
  }, 3000)
}
// Capture before video surfaces or page overlays can stop propagation.
function wakeOnMotion(event: MouseEvent | PointerEvent) {
  if (full.value || wide.value || (event.target instanceof Node && panel.value?.contains(event.target))) {
    wake()
  }
}
function syncFull() {
  full.value = document.fullscreenElement === panel.value
  wake()
}
function closeCc(focus = true) {
  if (!ccMenu.value) return
  ccMenu.value = false
  if (focus)
    void nextTick(() => ccWrap.value?.querySelector<HTMLElement>('.gya-cc-toggle')?.focus())
}
function dismiss() {
  if (ccMenu.value) {
    closeCc()
    return
  }
  if (!drawer.value) return emit('close')
  drawer.value = ''
  panel.value?.focus()
}
let audible = 0.75
function mute() {
  const s = state.value
  const player = engine.value
  if (!s || !player) return
  if (s.mutedStart || s.muted) {
    player.unmute()
    return
  }
  if (s.volume) {
    audible = s.volume
    player.setMuted(true)
  } else player.volume(audible)
}
const children = shallowRef<GuangyaItem[]>([])
const matched = computed(() => matchingSubtitles(children.value, file.value))
const nextAuto = ref(true)
const intro = ref(0)
const outro = ref(0)
const cues = shallowRef<Cue[]>([])
const subName = ref('')
const prefs = subtitlePreferences(props.request.account)
const style = ref(prefs.style())
const delay = ref(prefs.delay(file.value.fileId))
const moving = ref(false)
const captionText = computed(
  () =>
    (subName.value ? caption(cues.value, (state.value?.time || 0) - delay.value) : state.value?.embedded) ||
    (drawer.value === '字幕' && !subName.value && state.value?.subtitleId === -1 ? '字幕效果预览' : ''),
)
const bounds = ref({ width: '100%', height: '100%' })
let resize: ResizeObserver | undefined
function measure() {
  const el = stage.value
  if (!el) return
  let width = el.clientWidth,
    height = el.clientHeight
  const surface = el.querySelector('video,canvas')
  if (ratio.value === '适应' && surface) {
    const aspect =
      surface instanceof HTMLVideoElement
        ? surface.videoWidth / surface.videoHeight
        : (surface as HTMLCanvasElement).width / (surface as HTMLCanvasElement).height
    if (Number.isFinite(aspect) && aspect > 0) {
      width = Math.min(width, height * aspect)
      height = Math.min(height, width / aspect)
    }
  }
  bounds.value = { width: `${width}px`, height: `${height}px` }
}
const rgba = (color: string, opacity: number) =>
  color +
  Math.round(opacity * 2.55)
    .toString(16)
    .padStart(2, '0')
const captionStyle = computed(() => {
  const p = style.value
  return {
    left: `${p.x}%`,
    top: `${p.y}%`,
    transform: `translate(-${p.x}%, -${p.y}%)`,
    fontSize: `${p.size}px`,
    fontWeight: p.bold ? 700 : 400,
    color: rgba(p.color, p.opacity),
    backgroundColor: rgba(p.background, p.shade),
    WebkitTextStroke: `${p.stroke}px ${rgba(p.edge, p.opacity)}`,
  }
})
let dragOrigin = { x: 0, y: 0, left: 0, top: 0 }
function startCaption(event: PointerEvent) {
  const el = event.currentTarget as HTMLElement
  el.setPointerCapture(event.pointerId)
  moving.value = true
  dragOrigin = { x: event.clientX, y: event.clientY, left: style.value.x, top: style.value.y }
}
function moveCaption(event: PointerEvent) {
  if (!moving.value) return
  const el = event.currentTarget as HTMLElement,
    parent = el.parentElement!
  style.value.x = clamp(
    dragOrigin.left + ((event.clientX - dragOrigin.x) * 100) / Math.max(1, parent.clientWidth - el.offsetWidth),
  )
  style.value.y = clamp(
    dragOrigin.top +
      ((event.clientY - dragOrigin.y) * 100) / Math.max(1, parent.clientHeight - el.offsetHeight),
  )
}
function saveStyle() {
  prefs.save(style.value, file.value.fileId, delay.value)
}
watch(
  [style, delay, moving],
  () => {
    if (!moving.value) saveStyle()
  },
  { deep: true },
)
watch([engine, delay], () => engine.value?.subtitleDelay(delay.value))
watch(captionText, (text) => {
  if (!text) moving.value = false
})
let subTask = new AbortController()
let manualSubtitle = false
let listRequest: Promise<void> | undefined
let saving: ReturnType<typeof setInterval>
let completed = false
let disposed = false
let transition = 0
function save() {
  const s = state.value
  if (s && !s.busy && !s.error) marks.save(file.value, completed ? 0 : s.time, s.duration)
}
function loadList() {
  return (listRequest ??= props
    .list(props.request.directory)
    .then((items) => {
      if (disposed) return
      children.value = items
      queue.value = playlist(props.files, file.value, items)
    })
    .catch(() => {
      listRequest = undefined
      if (!disposed) notify('无法补全目录，已保留当前列表')
    }))
}
function switchFile(next: VideoFileRecord) {
  transition++
  closePopup(false)
  dragging.value = undefined
  save()
  stopMirror()
  manualSubtitle = false
  subTask.abort()
  cues.value = []
  subName.value = ''
  completed = false
  externalRequest.abort()
  externalRequest = new AbortController()
  saveStyle()
  moving.value = false
  file.value = next
  delay.value = prefs.delay(next.fileId)
  const start = marks.read(next) || Math.min(3600, Math.max(0, Number(intro.value) || 0))
  void engine.value?.open(next, start)
  drawer.value = ''
  ccMenu.value = false
  panel.value?.focus()
}
async function step(delta: number, automatic = false) {
  const ticket = ++transition
  if (!queue.value[position.value + delta]) await loadList()
  if (disposed || ticket !== transition || (automatic && !nextAuto.value)) return
  const next = queue.value[position.value + delta]
  if (next) switchFile(next)
  else notify(delta > 0 ? '已经是最后一集' : '已经是第一集')
}
function end() {
  if (completed) return
  completed = true
  void engine.value?.pause(true)
  save()
  if (nextAuto.value) void step(1, true)
}
watch(
  () => state.value?.time,
  (t) => {
    const s = state.value
    if (!s || !t || s.busy || s.paused || !s.duration || dragging.value !== undefined) return
    if (outro.value > 0 && outro.value < s.duration && t >= s.duration - outro.value) end()
  },
)
watch(
  () => state.value?.busy,
  (value) => {
    if (value) stopMirror()
  },
)
watch([file, () => state.value?.generation, () => state.value?.subtitles.length, () => state.value?.busy], async ([video], _, onCleanup) => {
  if (manualSubtitle) return
  const s = state.value
  if (!s?.active || s.busy || s.error) return
  if (s.subtitles.length) {
    cues.value = []
    subName.value = ''
    return
  }
  if (subName.value) return
  let cancelled = false
  onCleanup(() => {
    cancelled = true
    if (!manualSubtitle) subTask.abort()
  })
  await loadList()
  if (cancelled || disposed || manualSubtitle || video !== file.value || s.subtitles.length) return
  const stem = (name: string) => name.replace(/\.[^.]+$/, '').toLowerCase()
  const exact = matched.value.find(item => stem(item.fileName) === stem(video.fileName))
  const source = exact ?? matched.value[0]
  if (source) await loadSubtitle(source, true)
})
async function loadSubtitle(source: File | GuangyaItem, automatic = false) {
  if (!automatic) manualSubtitle = true
  subTask.abort()
  const { signal } = (subTask = new AbortController())
  try {
    const local = source instanceof File
    if ((local ? source.size : source.fileSize) > MAX_SUBTITLE) return notify('字幕不能超过 2 MiB')
    const name = local ? source.name : source.fileName
    const text = local
      ? await source.text()
      : await fetchSubtitle(await props.api.subtitleUrl(source.fileId, signal), signal)
    if (signal.aborted) return
    const parsed = parseSubtitles(text)
    if (!automatic) await engine.value?.track(false, -1)
    if (signal.aborted || (automatic && (manualSubtitle || state.value?.subtitles.length))) return
    cues.value = parsed
    subName.value = name
    notify(/\.ass$/i.test(name) ? '已加载 ASS 纯文本，不支持特效和样式' : '已加载字幕')
  } catch {
    if (!signal.aborted) notify('无法加载字幕，请检查编码、格式和下载权限')
  }
}
function localFile(e: Event) {
  const input = e.target as HTMLInputElement
  const local = input.files?.[0]
  if (local) void loadSubtitle(local)
  input.value = ''
}
async function selectAudio(id: number) {
  closePopup()
  try {
    await engine.value?.track(true, id)
  } catch {
    notify('当前内核无法切换此轨道')
  }
}
async function chooseSubtitle(id: number) {
  const current = state.value
  if (!current || !engine.value) return
  const target = current.subtitles.find((t) => t.id === id)
  if (target?.supported === false) {
    try {
      await engine.value.track(false, id)
    } catch {
      notify('当前内核无法切换此字幕')
    }
    if (state.value?.subtitleNotice) notify(state.value.subtitleNotice)
    wake()
    return
  }
  closeCc(false)
  manualSubtitle = true
  subTask.abort()
  cues.value = []
  subName.value = ''
  try {
    await engine.value.track(false, id)
  } catch {
    notify('当前内核无法切换此字幕')
  }
  if (state.value?.subtitleNotice) notify(state.value.subtitleNotice)
  wake()
}
function toggleCc() {
  closePopup(false)
  const next = !ccMenu.value
  ccMenu.value = next
  if (next) {
    drawer.value = ''
    wake()
    void nextTick(() =>
      ccWrap.value
        ?.querySelector<HTMLButtonElement>('[role=menuitemradio][aria-checked=true]')
        ?.focus(),
    )
  }
}
function openSubtitleMore() {
  ccMenu.value = false
  drawer.value = '字幕'
  void loadList()
  wake()
}
function ccOutside(event: PointerEvent) {
  if (!ccMenu.value && !popup.value) return
  const target = event.composedPath()[0]
  if (popup.value && target instanceof Element && target.closest(`[data-popup=${popup.value}]`)) return
  if (ccMenu.value && target instanceof Node && ccWrap.value?.contains(target)) return
  closePopup(false)
  closeCc(false)
  menuDismissed = true
  setTimeout(() => (menuDismissed = false), 0)
}
const panel = ref<HTMLElement>()
const wide = ref(Boolean(props.request.tab))
const ratio = ref('适应')
watch([ratio, () => state.value?.active], measure, { flush: 'post' })
const dragging = ref<number>()
function applySeek(point: number) {
  dragging.value = undefined
  completed = false
  engine.value?.seek(point)
  panel.value?.focus()
}
const space = ref(false)
let hold: ReturnType<typeof setTimeout> | undefined
let oldRate: number | undefined
let clearMessage: ReturnType<typeof setTimeout> | undefined
function notify(value: string) {
  message.value = value
  clearTimeout(clearMessage)
  clearMessage = setTimeout(() => (message.value = ''), 3000)
}
function clock(t: number) {
  const n = Math.max(0, Math.floor(t || 0))
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60]
    .map((v) => String(v).padStart(2, '0'))
    .join(':')
}
watch(pinned, wake)
function menu(name: typeof drawer.value) {
  closePopup(false)
  if (ccMenu.value) closeCc(false)
  drawer.value = drawer.value === name ? '' : name
  if (drawer.value === '画质') {
    void nextTick(() => panel.value?.querySelector<HTMLButtonElement>('.gya-quality[aria-current="true"]')?.focus())
  } else if (drawer.value && name !== '播放设置') void loadList()
}
let dismissClick = false
let menuDismissed = false
function pointerDown(event: PointerEvent) {
  if (menuDismissed) {
    dismissClick = true
    menuDismissed = false
    return
  }
  dismissClick = !!drawer.value
  if (dismissClick) {
    dismiss()
    return
  }
  if (clickTimer) {
    clearTimeout(clickTimer)
    clickTimer = undefined
    void fullscreen()
    dismissClick = true
    return
  }
  const target = event.currentTarget as HTMLElement
  target.setPointerCapture(event.pointerId)
  accelerate()
}
function pointerUp() {
  panel.value?.focus()
  if (dismissClick || release()) return
  clickTimer = setTimeout(() => {
    clickTimer = undefined
    toggle()
  }, 280)
}
function adjustVolume(event: Event) {
  engine.value?.volume(Number((event.target as HTMLInputElement).value))
}
const previewMode = ref(loadPreviewMode())
function selectPreview(mode: PreviewMode) {
  previewMode.value = mode
  if (!savePreviewMode(mode)) notify('预览偏好保存失败，刷新后可能恢复原设置')
}
function selectKernel(value: Kernel) {
  const player = engine.value
  if (!player || player.state.kernel === value) return
  player.choose(player.state.index, value)
  if (!saveMasterKernel(value)) notify('内核偏好保存失败，刷新后可能恢复原设置')
}
function toggle() {
  if (state.value && !state.value.busy && !state.value.error) {
    if (completed || (state.value.duration && state.value.time >= state.value.duration - 0.3)) {
      transition++
      completed = false
      engine.value?.seek(0)
    }
    void engine.value?.pause(!state.value.paused)
  }
}
function accelerate() {
  if (hold || !state.value || state.value.busy || state.value.error) return
  hold = setTimeout(() => {
    oldRate = state.value?.rate
    engine.value?.rate(3)
    notify('3× 快进中')
  }, 450)
}
function release() {
  clearTimeout(hold)
  hold = undefined
  if (oldRate !== undefined) {
    engine.value?.rate(oldRate)
    message.value = ''
    oldRate = undefined
    return true
  }
  return false
}
async function fullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await panel.value!.requestFullscreen()
  } catch {
    wide.value = true
    notify('当前环境不支持系统全屏，已使用网页全屏')
  }
}
function key(e: KeyboardEvent) {
  if (!state.value || !engine.value || e.altKey || e.ctrlKey || e.metaKey) return
  e.stopPropagation()
  if (e.target instanceof Element && e.target.closest('select,input,textarea,[contenteditable=true]')) return
  wake()
  if (e.code === 'Escape' && popup.value && e.type === 'keydown') {
    e.preventDefault()
    closePopup()
    return
  }
  if (e.target instanceof HTMLButtonElement && e.code.startsWith('Arrow')) {
    const group = e.target.closest('[role=menu], .gya-segments') ?? (e.target.matches('.gya-quality') ? e.target.parentElement : null)
    if (group) {
      e.preventDefault()
      if (e.type !== 'keydown') return
      const buttons = [...group.querySelectorAll<HTMLButtonElement>(e.target.matches('.gya-quality') ? '.gya-quality' : 'button:enabled')]
      const step = ['ArrowLeft','ArrowUp'].includes(e.code) ? -1 : 1
      buttons[(buttons.indexOf(e.target) + step + buttons.length) % buttons.length]?.focus()
      return
    }
  }
  if (e.code === 'Escape' && ccMenu.value && e.type === 'keydown') {
    e.preventDefault()
    closeCc()
    return
  }
  if (e.code === 'Space' && e.target instanceof HTMLButtonElement) return
  if (e.code === 'Space') {
    e.preventDefault()
    if (e.type === 'keydown' && !e.repeat) {
      space.value = true
      accelerate()
    }
    if (e.type === 'keyup' && space.value) {
      space.value = false
      if (!release()) toggle()
    }
    return
  }
  if (e.type !== 'keydown') return
  switch (e.code) {
    case 'ArrowRight':
      engine.value.seek(state.value.time + 10)
      break
    case 'ArrowLeft':
      engine.value.seek(state.value.time - 10)
      break
    case 'ArrowUp':
      engine.value.volume(state.value.volume + 0.05)
      break
    case 'ArrowDown':
      engine.value.volume(state.value.volume - 0.05)
      break
    case 'KeyF':
      void fullscreen()
      break
    default:
      return
  }
  e.preventDefault()
}
function snapshot() {
  const surface = stage.value?.querySelector('video,canvas') as HTMLVideoElement | HTMLCanvasElement | null
  if (!surface) return notify('当前没有可保存的画面')
  const canvas = document.createElement('canvas')
  canvas.width = surface instanceof HTMLVideoElement ? surface.videoWidth : surface.width
  canvas.height = surface instanceof HTMLVideoElement ? surface.videoHeight : surface.height
  try {
    canvas.getContext('2d')!.drawImage(surface, 0, 0)
    canvas.toBlob((blob) => {
      if (!blob || !dialog.value?.open) return notify('当前内核无法导出画面')
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${file.value.fileName}-${Math.floor(state.value?.time || 0)}.png`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1500)
    })
  } catch {
    notify('浏览器限制读取当前画面，请尝试切换画质或内核')
  }
}
let mirror: HTMLVideoElement | undefined
function stopMirror() {
  if (mirror && typeof MediaStream !== 'undefined' && mirror.srcObject instanceof MediaStream)
    mirror.srcObject.getTracks().forEach((t) => t.stop())
  mirror?.remove()
  mirror = undefined
}
async function pip() {
  try {
    if (document.pictureInPictureElement) return await document.exitPictureInPicture()
    if (!document.pictureInPictureEnabled) return notify('浏览器未启用画中画')
    let v = stage.value?.querySelector('video')
    if (!v) {
      const canvas = stage.value?.querySelector('canvas')
      if (!canvas?.captureStream) return notify('当前内核不支持画中画')
      v = mirror = document.createElement('video')
      v.muted = true
      v.srcObject = canvas.captureStream(24)
      v.addEventListener('leavepictureinpicture', stopMirror, { once: true })
      await v.play()
    }
    await v.requestPictureInPicture()
  } catch {
    stopMirror()
    notify('浏览器无法开启画中画，请尝试浏览器内核')
  }
}
function blur() {
  clearTimeout(clickTimer)
  clickTimer = undefined
  space.value = false
  release()
}
const previousFocus = document.activeElement
const scroll = [window.scrollX, window.scrollY] as const
const overflow = document.documentElement.style.overflow
onMounted(() => {
  document.documentElement.style.overflow = 'hidden'
  dialog.value?.showModal?.()
  panel.value?.focus()
  wake()
  document.addEventListener('fullscreenchange', syncFull)
  document.addEventListener('pointerdown', ccOutside, true)
  window.addEventListener('pointermove', wakeOnMotion, true)
  window.addEventListener('mousemove', wakeOnMotion, true)
  window.addEventListener('blur', blur)
  if (typeof ResizeObserver !== 'undefined') {
    resize = new ResizeObserver(measure)
    resize.observe(stage.value!)
  }
  stage.value!.addEventListener('resize', measure, true)
  const audio = loadMasterAudio()
  if (audio.volume > 0) audible = audio.volume
  engine.value = createEngine(stage.value!, props.api, end, {
    kernel: loadMasterKernel(),
    audio,
    overlay: () => captionBounds.value,
    onAudioChange: (settings) => {
      saveMasterAudio(settings)
    },
  })
  void engine.value.open(file.value, marks.read(file.value))
  saving = setInterval(save, 5000)
})
onBeforeUnmount(() => {
  disposed = true
  resize?.disconnect()
  stage.value?.removeEventListener('resize', measure, true)
  saveStyle()
  externalRequest.abort()
  clearInterval(saving)
  save()
  subTask.abort()
  document.removeEventListener('fullscreenchange', syncFull)
  document.removeEventListener('pointerdown', ccOutside, true)
  window.removeEventListener('pointermove', wakeOnMotion, true)
  window.removeEventListener('mousemove', wakeOnMotion, true)
  clearTimeout(hideTimer)
  window.removeEventListener('blur', blur)
  clearTimeout(clearMessage)
  blur()
  stopMirror()
  engine.value?.stop()
  dialog.value?.close?.()
  document.documentElement.style.overflow = overflow
  if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true })
  if (scroll[0] !== window.scrollX || scroll[1] !== window.scrollY) window.scrollTo(...scroll)
})
</script>
<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="gya-master"
      :class="{ wide }"
      aria-label="Master 播放器"
      @cancel.prevent="dismiss"
      @keydown="key"
      @keyup="key"
    >
      <div
        ref="panel"
        tabindex="-1"
        class="gya-player-panel"
        :class="{ 'gya-idle': idle && !pinned }"
        @pointerdown.capture="wake"
        @focusin="wake"
      >
        <header>
          <strong>Master</strong><span>{{ file.fileName }}</span>
          <MasterIcon icon="close" label="关闭播放器 (Esc)" @click="emit('close')" />
        </header>
        <section class="gya-screen">
          <div
            ref="stage"
            class="gya-stage"
            :data-ratio="ratio"
            @pointerdown.left="pointerDown"
            @pointerup.left="pointerUp"
            @pointercancel="blur"
          ></div>
          <div ref="captionBounds" class="gya-caption-bounds" :style="bounds">
            <div
              v-if="captionText"
              class="gya-captions"
              :style="captionStyle"
              @pointerdown.left.prevent="startCaption"
              @pointermove="moveCaption"
              @lostpointercapture="moving = false"
            >
              {{ captionText }}
            </div>
          </div>
          <aside v-if="drawer" class="gya-playlist">
            <div>
              <strong>{{ drawer }}</strong
              ><MasterIcon icon="close" label="收起" @click="dismiss" />
            </div>
            <template v-if="drawer === '画质' && state">
              <button v-for="(item, i) in qualities" :key="i" class="gya-quality"
                :aria-current="state.index === i" @click="chooseQuality(i)">
                <span>{{ state.index === i ? '✓ ' : '' }}{{ item.label }}</span>
                <small>{{ item.dimensions }}</small>
              </button>
            </template>
            <template v-else-if="drawer === '播放设置' && state">
              <p>内核偏好 <small>当前使用 {{ state.active || '加载中' }}</small></p>
              <div class="gya-segments" role="group" aria-label="内核">
                <button v-for="k in kernels" :key="k" :aria-pressed="state.kernel === k"
                  :disabled="k === 'AVPlayer' && state.choices[state.index]?.kind === 'hls'" @click="selectKernel(k)">{{ k }}</button>
              </div>
              <p>进度条预览</p>
              <div class="gya-segments" role="group" aria-label="进度条预览">
                <button v-for="(label, mode) in previewModes" :key="mode" :aria-pressed="previewMode === mode"
                  @click="selectPreview(mode)">{{ label }}</button>
              </div>
              <p>画面比例</p>
              <div class="gya-segments" role="group" aria-label="画面比例">
                <button v-for="r in ['适应','铺满','16:9','4:3']" :key="r" :aria-pressed="ratio === r" @click="ratio = r">{{ r }}</button>
              </div>
              <section v-if="state.audio.length" data-popup="audio">
                <button :disabled="!!state.busy" aria-haspopup="menu" :aria-expanded="popup === 'audio'" @click="togglePopup('audio')">
                  音轨 <span>{{ state.audio.find(t => t.id === state?.audioId)?.label || '选择音轨' }}</span> {{ popup === 'audio' ? '⌃' : '⌄' }}
                </button>
                <section v-if="popup === 'audio'" class="gya-cc-list" role="menu" aria-label="音轨">
                  <button v-for="t in state.audio" :key="t.id" role="menuitemradio" :aria-checked="state.audioId === t.id" @click="selectAudio(t.id)">{{ t.label }}<small v-if="state.audioId === t.id">✓</small></button>
                </section>
              </section>
              <p v-else>如需切换内嵌轨道，请选择原画与 AVPlayer 内核。</p>
              <div class="gya-compact">
                <button @click="snapshot">截图</button
                ><button @click="wide = !wide">{{ wide ? '还原窗口' : '网页全屏' }}</button
                ><button @click="pip">画中画</button>
              </div>
              <div>
                <button @click="external(true)">光鸭原生</button
                ><button @click="external(false)">PotPlayer</button>
              </div>
              <label><input v-model="nextAuto" type="checkbox" /> 自动连播</label>
              <label>跳过片头（秒）<input v-model.number="intro" type="number" min="0" max="3600" /></label>
              <label>跳过片尾（秒）<input v-model.number="outro" type="number" min="0" max="3600" /></label>
              <button v-if="intro > 0" @click="engine?.seek(intro)">跳至片头结束</button>

            </template>
            <template v-else-if="drawer === '字幕'">
              <p v-if="!subName && state?.subtitles.some((t) => t.needsAvPlayer)" class="gya-subtitle-notice">
                当前为浏览器内核，内嵌字幕请打开 CC 菜单选择，选中后会自动切换至 AVPlayer。
              </p>
              <p v-if="pgsSelected" class="gya-subtitle-notice">
                PGS 图像字幕按原片排版显示，仅应用开关与延迟设置。
              </p>
              <p v-if="state?.scanNotice" class="gya-subtitle-notice">{{ state.scanNotice }}</p>
              <p v-if="state?.subtitleNotice" class="gya-subtitle-notice">{{ state.subtitleNotice }}</p>
              <label class="gya-import"
                >导入 SRT / VTT / ASS 字幕<input type="file" accept=".srt,.vtt,.ass" @change="localFile"
              /></label>
              <MasterSubtitleSettings v-model="style" v-model:delay="delay" />
              <button v-for="s in matched" :key="s.fileId" @click="loadSubtitle(s)">{{ s.fileName }}</button>
            </template>
            <template v-else>
              <strong>当前目录 · {{ queue.length }}</strong>
              <button
                v-for="item in queue"
                :key="item.fileId"
                :aria-current="file.fileId === item.fileId"
                @click="switchFile(item)"
              >
                {{ item.fileName }}
              </button>
            </template>
          </aside>
          <div v-if="state?.busy || state?.error || message" class="gya-master-status" role="status">
            {{ state?.busy || state?.error || message }}
            <button v-if="state?.error" @click="engine?.open(file, state.time)">重试</button>
          </div>
        </section>
        <footer v-if="state && engine" @pointerenter="wake" @pointerleave="wake">
          <MasterTimeline
            :key="state.generation"
            :file="file"
            :api="api"
            :current="state.choices[state.index]"
            :duration="state.duration"
            :time="state.time"
            :blocked="!!(state.busy || state.error || state.buffering)"
            :clock="clock"
            :preview-mode="previewMode"
            :account="request.account"
            :read-list="thumbnailsEnabled ? request.account : undefined"
            @drag="dragging = $event"
            @hover="previewing = $event"
            @seek="applySeek"
          />
          <MasterIcon icon="prev" label="上一集" @click="step(-1)" />
          <MasterIcon
            :icon="state.paused ? 'play' : 'pause'"
            :label="(state.paused ? '播放' : '暂停') + ' (空格，长按 3×)'"
            @click="toggle"
          />
          <MasterIcon icon="next" label="下一集" @click="step(1)" />
          <MasterIcon
            :icon="state.mutedStart || state.muted || !state.volume ? 'mute' : 'sound'"
            :label="state.mutedStart || state.muted || !state.volume ? '开启声音' : '静音 (↑↓ 调节音量)'"
            @click="mute"
          />
          <input
            type="range"
            min="0"
            max="1"
            step="0.02"
            aria-label="音量"
            :value="state.volume"
            @input="adjustVolume"
          />
          <time
            >{{ clock(dragging ?? state.time) }}<span> / {{ clock(state.duration) }}</span></time
          >
          <div class="gya-cc-wrap" data-popup="rate">
            <button aria-label="倍速" aria-haspopup="menu" :aria-expanded="popup === 'rate'" @click="togglePopup('rate')">{{ rateLabel(state.rate) }}</button>
            <div v-if="popup === 'rate'" class="gya-cc-menu gya-cc-list" role="menu" aria-label="倍速">
              <button v-for="n in rates" :key="n" role="menuitemradio" :aria-checked="state.rate === n" @click="engine?.rate(n); closePopup()">{{ rateLabel(n) }}<small v-if="state.rate === n">✓</small></button>
            </div>
          </div>
          <button aria-label="画质" :aria-expanded="drawer === '画质'" @click="menu('画质')">
            {{ qualities[state.index]?.label ?? '画质' }}
          </button>
          <div ref="ccWrap" class="gya-cc-wrap">
            <MasterIcon
              class="gya-cc-toggle"
              icon="cc"
              :label="pgsSelected ? '字幕：PGS' : selectedSubtitle ? `字幕：${selectedSubtitle.label}` : subName ? `字幕：${subName}` : '字幕'"
              :aria-expanded="ccMenu"
              @click="toggleCc"
            />
            <div v-if="ccMenu" class="gya-cc-menu" role="menu" aria-label="字幕">
              <div class="gya-cc-list">
                <button
                  role="menuitemradio"
                  :aria-checked="(!subName && state.subtitleId === -1) ? 'true' : 'false'"
                  @click="chooseSubtitle(-1)"
                >
                  <span>关闭</span>
                </button>
                <button
                  v-for="t in state.subtitles"
                  :key="t.id"
                  role="menuitemradio"
                  :aria-checked="(!subName && state.subtitleId === t.id) ? 'true' : 'false'"
                  @click="chooseSubtitle(t.id)"
                >
                  <span>{{ t.label }}</span>
                  <small v-if="t.pgs">PGS</small>
                  <small v-else-if="t.supported === false">暂不支持</small>
                  <small v-else-if="t.needsAvPlayer">需 AVPlayer</small>
                </button>
                <button v-if="subName" role="menuitemradio" aria-checked="true" @click="closeCc()">
                  <span>{{ subName }}</span><small>外挂</small>
                </button>
              </div>
              <p v-if="!state.subtitles.length && !subName" class="gya-cc-empty">
                {{ state.scanNotice || '未扫描到内嵌字幕' }}
              </p>
              <p v-if="state.subtitles.length && state.scanNotice" class="gya-subtitle-notice">
                {{ state.scanNotice }}
              </p>
              <p v-if="state.subtitleNotice" class="gya-subtitle-notice">{{ state.subtitleNotice }}</p>
              <button class="gya-cc-more" @click="openSubtitleMore">更多字幕设置…</button>
            </div>
          </div>
          <MasterIcon icon="list" label="播放列表" :aria-expanded="drawer === '列表'" @click="menu('列表')" />
          <MasterIcon
            icon="settings"
            label="播放设置"
            :aria-expanded="drawer === '播放设置'"
            @click="menu('播放设置')"
          />
          <MasterIcon class="gya-extra" icon="shot" label="截图" @click="snapshot" />
          <MasterIcon class="gya-extra" icon="pip" label="画中画" @click="pip" />
          <MasterIcon
            class="gya-extra"
            :icon="wide ? 'restore' : 'wide'"
            :label="wide ? '还原窗口' : '网页全屏'"
            @click="wide = !wide"
          />
          <MasterIcon
            :icon="full ? 'exit' : 'full'"
            :label="full ? '退出全屏 (F)' : '全屏 (F)'"
            @click="fullscreen"
          />
        </footer>
      </div>
    </dialog>
  </Teleport>
</template>
