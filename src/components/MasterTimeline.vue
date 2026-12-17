<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import type { CoverFrame, PlaybackCandidate, VideoFileRecord } from '../types/guangya'
import type { VideoGuangyaApi } from '../services/videoGuangyaApi'
import { createPreview } from '../services/masterPlayer/preview'

const props = defineProps<{
  file: VideoFileRecord
  api: VideoGuangyaApi
  current?: PlaybackCandidate
  duration: number
  time: number
  blocked: boolean
  readList?: string
  clock: (t: number) => string
}>()
const emit = defineEmits<{ seek: [point: number]; drag: [point?: number]; hover: [visible: boolean] }>()
const point = ref<number>()
const left = ref(0)
const dragging = ref(false)
const image = ref('')
const frame = shallowRef<CoverFrame>()
let preview: ReturnType<typeof createPreview> | undefined
function display(next?: CoverFrame) {
  if (next?.blob === frame.value?.blob) return
  if (image.value) URL.revokeObjectURL(image.value)
  image.value = next ? URL.createObjectURL(next.blob) : ''
  frame.value = next
}
function request() {
  if (point.value === undefined || !props.current || !props.duration) return
  preview ??= createPreview(props.api, props.file, props.current, props.duration, props.readList, display)
  preview.request(point.value, props.blocked)
}
function move(event: PointerEvent) {
  if (!props.duration) return
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  left.value = Math.max(0, Math.min(box.width, event.clientX - box.left))
  point.value = (props.duration * left.value) / Math.max(1, box.width)
  emit('hover', true)
  if (dragging.value) emit('drag', point.value)
  request()
}
function start(event: PointerEvent) {
  if (!props.duration) return
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  dragging.value = true
  move(event)
}
function end() {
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
watch(() => props.blocked, request)
watch(() => [props.current, props.file, props.duration, props.readList], reset)
onBeforeUnmount(reset)
</script>
<template>
  <div class="gya-progress">
    <div v-if="point !== undefined" class="gya-preview" :style="{ '--point': `${left}px` }">
      <img v-if="image" :src="image" alt="" />
      <div>{{ clock(point) }}</div>
      <small v-if="frame && (frame.keyframeOnly || frame.packetPosition !== undefined)">附近关键帧</small>
      <small v-else-if="frame && Math.abs((frame.sampledAt ?? frame.seekTime) - point) > 0.25"
        >附近画面 · {{ clock(frame.sampledAt ?? frame.seekTime) }}</small
      >
    </div>
    <input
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
