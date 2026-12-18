<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { CoverFrame, PlaybackCandidate, VideoFileRecord } from '../types/guangya'
import type { VideoGuangyaApi } from '../services/videoGuangyaApi'
import type { PreviewMode } from '../services/videoPlaybackSettings'
import { createPreview, matchesPointer } from '../services/masterPlayer/preview'

const props = defineProps<{
  file: VideoFileRecord
  api: VideoGuangyaApi
  current?: PlaybackCandidate
  duration: number
  time: number
  blocked: boolean
  previewMode?: PreviewMode
  account?: string
  readList?: string
  clock: (t: number) => string
}>()
const emit = defineEmits<{ seek: [point: number]; drag: [point?: number]; hover: [visible: boolean] }>()
const point = ref<number>()
const left = ref(0)
const dragging = ref(false)
const picture = ref<HTMLElement>()
const frame = shallowRef<CoverFrame>()
let preview: ReturnType<typeof createPreview> | undefined
let paint = 0
let pending: CoverFrame | undefined
let activeUrl = '', loadingUrl = '', sequence = 0
function accepts(candidate: CoverFrame) {
  return props.previewMode !== 'fast' || (point.value !== undefined &&
    matchesPointer(candidate, Math.min(point.value, Math.max(0, props.duration - 0.05))))
}
function display(next?: CoverFrame) {
  if (next && !accepts(next)) return
  if (next && pending?.blob === next.blob) return
  const ticket = ++sequence
  if (loadingUrl) URL.revokeObjectURL(loadingUrl)
  loadingUrl = ''
  pending = next
  if (!next) {
    picture.value?.replaceChildren()
    if (activeUrl) URL.revokeObjectURL(activeUrl)
    activeUrl = ''
    frame.value = undefined
    return
  }
  if (next.blob === frame.value?.blob) return
  const img = new Image()
  img.alt = ''
  img.dataset.sample = String(next.sampledAt ?? next.seekTime)
  img.src = loadingUrl = URL.createObjectURL(next.blob)
  void img.decode().then(() => requestAnimationFrame(() => {
    if (ticket !== sequence || !picture.value) return
    if (!accepts(next)) return display()
    picture.value.replaceChildren(img)
    if (activeUrl) URL.revokeObjectURL(activeUrl)
    activeUrl = loadingUrl
    loadingUrl = ''
    frame.value = next
  }), () => {
    if (ticket !== sequence) return
    URL.revokeObjectURL(loadingUrl)
    loadingUrl = ''
    pending = undefined
  })
}
const timeline = ref<HTMLInputElement>()
function ensurePreview() {
  if (!props.current || !Number.isFinite(props.duration) || props.duration <= 0) return
  return preview ??= createPreview(props.api, props.file, props.current, props.duration, props.readList, display, props.account)
}
function request() {
  if (point.value !== undefined) ensurePreview()?.request(point.value, props.blocked || document.hidden)
}
function invalidateStaleFrame() {
  if ((frame.value && !accepts(frame.value)) || (pending && !accepts(pending))) display()
}
function sync() {
  invalidateStaleFrame()
  if (props.blocked || document.hidden) ensurePreview()?.pause(props.previewMode)
  else if (props.previewMode) ensurePreview()?.prepare(props.previewMode, props.time, timeline.value?.clientWidth || 800)
  request()
}
function move(event: PointerEvent) {
  if (!props.duration) return
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  left.value = Math.max(0, Math.min(box.width, event.clientX - box.left))
  point.value = (props.duration * left.value) / Math.max(1, box.width)
  // Invalidate the old image before Vue renders the new pointer time, even before the next animation frame.
  invalidateStaleFrame()
  emit('hover', true)
  if (dragging.value) emit('drag', point.value)
  if (event.type !== 'pointermove') request()
  else if (!paint) paint = requestAnimationFrame(() => { paint = 0; request() })
}
function start(event: PointerEvent) {
  if (!props.duration) return
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  dragging.value = true
  move(event)
}
function end() {
  if (paint) cancelAnimationFrame(paint)
  paint = 0
  dragging.value = false
  point.value = undefined
  emit('drag')
  emit('hover', false)
  preview?.cancel()
}
function commit(event: PointerEvent) {
  if (!dragging.value) return
  move(event)
  if (point.value !== undefined) emit('seek', point.value)
  end()
}
function reset() {
  end()
  preview?.dispose()
  preview = undefined
}
watch(() => [props.blocked, props.previewMode], sync)
watch(() => [props.current, props.file, props.duration, props.readList, props.account], () => { reset(); sync() })
onMounted(() => {
  document.addEventListener('visibilitychange', sync)
  sync()
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', sync)
  reset()
})
</script>
<template>
  <div class="gya-progress">
    <div v-if="point !== undefined" class="gya-preview" :style="{ '--point': `${left}px` }">
      <div ref="picture"></div>
      <div>{{ clock(point) }}</div>
      <small v-if="previewMode === 'fast'"></small>
      <small v-else-if="frame && (frame.keyframeOnly || frame.packetPosition !== undefined)">附近关键帧{{ frame.sampledAt === undefined ? '' : ` · ${clock(frame.sampledAt)}` }}</small>
      <small v-else-if="frame && Math.abs((frame.sampledAt ?? frame.seekTime) - point) > 0.125"
        >附近画面 · {{ clock(frame.sampledAt ?? frame.seekTime) }}</small
      >
      <small v-else></small>
    </div>
    <input
      ref="timeline"
      class="gya-timeline"
      aria-label="播放进度"
      type="range"
      min="0"
      :max="duration"
      step="0.1"
      :disabled="!duration"
      :value="dragging ? point : time"
      :style="{ '--progress': `${duration ? Math.min(100, ((dragging ? point ?? 0 : time) / duration) * 100) : 0}%` }"
      @pointerdown.left.prevent="start"
      @pointermove="move"
      @pointerenter="move"
      @pointerleave="!dragging && end()"
      @pointerup.left="commit"
      @pointercancel="end"
      @lostpointercapture="dragging && end()"
      @change="!dragging && emit('seek', Number(($event.target as HTMLInputElement).value))"
    />
  </div>
</template>
