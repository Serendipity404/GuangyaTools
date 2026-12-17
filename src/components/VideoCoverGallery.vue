<template>
  <section ref="root" class="gyvc" aria-label="视频缩略图预览">
    <div v-if="displayFrames.length" class="gyvc__frames">
      <button
        v-for="(frame, index) in displayFrames"
        :key="frame.seekTime"
        type="button"
        :style="{ gridColumn: frame.slotIndex + 1, gridRow: 1 }"
        class="gyvc__frame"
        :aria-label="`查看第 ${frame.slotIndex + 1} 张视频缩略图`"
        @click.stop="activeIndex = index"
        @dblclick.stop
      >
        <img
          :src="frame.url"
          :alt="`视频缩略图 ${frame.slotIndex + 1}`"
          class="gyvc__frame-image"
        >
      </button>
      <div v-if="status === 'error'" class="gyvc__frames-error">
        <span role="status">{{ errorMessage }}</span>
        <button type="button" @click.stop="retry" @dblclick.stop>重试缺失画面</button>
      </div>
    </div>
    <div v-else-if="status === 'error'" class="gyvc__error">
      <span role="status">{{ errorMessage }}</span>
      <button type="button" @click.stop="retry" @dblclick.stop>重试</button>
      <button type="button" @click.stop="navigateToNativePlayer(file.fileId)" @dblclick.stop>原生播放</button>
    </div>
    <div v-else class="gyvc__skeleton" aria-label="正在生成视频缩略图" />

    <Teleport to="body">
      <div
        v-if="activeFrame"
        role="dialog"
        aria-modal="true"
        aria-label="视频缩略图大图"
        :style="lightboxStyle"
        @click.self="closeLightbox"
      >
        <button
          type="button"
          aria-label="上一张视频缩略图"
          :style="[lightboxButtonStyle, lightboxPreviousStyle]"
          @click.stop="moveActiveFrame(-1)"
        >
          ‹
        </button>
        <img
          :src="activeFrame.url"
          :alt="`视频缩略图大图 ${activeIndex + 1}`"
          title="点击查看下一张"
          :style="lightboxImageStyle"
          @click.stop="moveActiveFrame(1)"
          @dblclick.stop
        >
        <button
          type="button"
          aria-label="下一张视频缩略图"
          :style="[lightboxButtonStyle, lightboxNextStyle]"
          @click.stop="moveActiveFrame(1)"
        >
          ›
        </button>
        <div :style="lightboxCounterStyle">
          {{ activeIndex + 1 }} / {{ displayFrames.length }}
        </div>
      </div>
    </Teleport>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { cycleFrameIndex } from '@/components/videoCoverGalleryNavigation'
import { coverFailure, type VideoCoverLoader } from '@/services/videoCoverLoader'
import { navigateToNativePlayer } from '@/services/videoPlayback'
import type { CoverFrame, VideoFileRecord } from '@/types/guangya'

interface DisplayFrame extends CoverFrame {
  url: string
  slotIndex: number
}

const props = defineProps<{
  file: VideoFileRecord
  loader: VideoCoverLoader
  scrollTarget?: HTMLElement
}>()

const root = ref<HTMLElement>()
const status = ref<'idle' | 'loading' | 'ready' | 'error'>('idle')
const errorMessage = ref('')
const displayFrames = ref<DisplayFrame[]>([])
const activeIndex = ref(-1)
const activeFrame = computed(() => displayFrames.value[activeIndex.value])
let observer: IntersectionObserver | undefined
let controller: AbortController | undefined
let scrollTimer: number | undefined
let visible = false
let strictlyVisible = false
let started = false

const lightboxStyle = {
  position: 'fixed',
  zIndex: '2147483647',
  inset: '0',
  display: 'grid',
  placeItems: 'center',
  padding: '24px',
  background: 'rgba(0, 0, 0, .86)',
} as const
const lightboxImageStyle = {
  maxWidth: '88vw',
  maxHeight: '92vh',
  objectFit: 'contain',
  cursor: 'pointer',
} as const
const lightboxButtonStyle = {
  position: 'fixed',
  top: '50%',
  zIndex: '1',
  width: '52px',
  height: '72px',
  padding: '0',
  border: '1px solid rgba(255, 255, 255, .24)',
  borderRadius: '12px',
  color: '#fff',
  background: 'rgba(0, 0, 0, .42)',
  fontSize: '52px',
  lineHeight: '64px',
  cursor: 'pointer',
  transform: 'translateY(-50%)',
} as const
const lightboxPreviousStyle = { left: '24px' } as const
const lightboxNextStyle = { right: '24px' } as const
const lightboxCounterStyle = {
  position: 'fixed',
  left: '50%',
  bottom: '20px',
  padding: '6px 12px',
  borderRadius: '999px',
  color: '#fff',
  background: 'rgba(0, 0, 0, .48)',
  fontSize: '14px',
  transform: 'translateX(-50%)',
} as const

function moveActiveFrame(delta: number): void {
  activeIndex.value = cycleFrameIndex(activeIndex.value, delta, displayFrames.value.length)
}

function closeLightbox(): void {
  activeIndex.value = -1
}

function onLightboxKeydown(event: KeyboardEvent): void {
  if (activeIndex.value < 0)
    return
  if (event.key === 'ArrowLeft')
    moveActiveFrame(-1)
  else if (event.key === 'ArrowRight')
    moveActiveFrame(1)
  else if (event.key === 'Escape')
    closeLightbox()
  else
    return
  event.preventDefault()
  event.stopPropagation()
}

function presentFrame(frame: CoverFrame, slotIndex: number): void {
  const next = [...displayFrames.value]
  const existingIndex = next.findIndex(candidate => candidate.slotIndex === slotIndex)
  if (existingIndex >= 0 && next[existingIndex]?.seekTime === frame.seekTime) return
  const displayFrame: DisplayFrame = {
    ...frame,
    slotIndex,
    url: URL.createObjectURL(frame.blob),
  }
  if (existingIndex >= 0) {
    URL.revokeObjectURL(next[existingIndex]!.url)
    next[existingIndex] = displayFrame
  }
  else {
    next.push(displayFrame)
  }
  next.sort((left, right) => left.slotIndex - right.slotIndex)
  displayFrames.value = next
}

function cleanupUrls(): void {
  displayFrames.value.forEach(frame => URL.revokeObjectURL(frame.url))
  displayFrames.value = []
}

function intersectsScrollTarget(margin = 160): boolean {
  if (!root.value)
    return false
  if (!props.scrollTarget)
    return true
  const elementRect = root.value.getBoundingClientRect()
  const viewportRect = props.scrollTarget.getBoundingClientRect()
  return elementRect.width > 0
    && elementRect.height > 0
    && elementRect.bottom > viewportRect.top - margin
    && elementRect.top < viewportRect.bottom + margin
    && elementRect.right > viewportRect.left
    && elementRect.left < viewportRect.right
}

function cancelIncompleteLoad(): void {
  if (status.value === 'ready' || status.value === 'error')
    return
  controller?.abort()
  controller = undefined
  started = false
  status.value = 'idle'
}

function retry(): void {
  if (props.loader.paused || status.value !== 'error' || controller) return
  started = false
  void load(true)
}

async function load(retrying = false): Promise<void> {
  if (props.loader.paused || started || !visible || !intersectsScrollTarget())
    return
  started = true
  const currentController = new AbortController()
  controller = currentController
  status.value = 'loading'
  let expected = 0
  try {
    const frames = await props.loader.load(
      props.file,
      currentController.signal,
      (frame, index, total) => {
        expected = total
        if (!currentController.signal.aborted)
          presentFrame(frame, index)
      },
      () => strictlyVisible ? 'visible' : 'preload',
      retrying ? { frames: displayFrames.value } : undefined,
    )
    if (currentController.signal.aborted)
      return
    // The returned array can be sparse in time. Prefer the slots supplied by the loader.
    if (!expected) frames.forEach((frame, index) => presentFrame(frame, index))
    if (displayFrames.value.length < expected) {
      errorMessage.value = `已生成 ${displayFrames.value.length}/${expected} 张`
      status.value = 'error'
    } else status.value = 'ready'
  }
  catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      if (controller === currentController) {
        controller = undefined
        started = false
        status.value = 'idle'
        if (visible)
          scheduleAfterScroll()
      }
      return
    }
    if (currentController.signal.aborted || controller !== currentController) return
    errorMessage.value = coverFailure(error).message
    status.value = 'error'
  }
  finally {
    if (controller === currentController)
      controller = undefined
  }
}

watch(() => props.loader.paused, paused => {
  if (paused) {
    window.clearTimeout(scrollTimer)
    scrollTimer = undefined
    cancelIncompleteLoad()
  } else if (!started) {
    scheduleAfterScroll()
  }
}, { flush: 'sync' })

function scheduleAfterScroll(): void {
  if (props.loader.paused) return
  if (scrollTimer !== undefined)
    window.clearTimeout(scrollTimer)
  scrollTimer = window.setTimeout(() => {
    scrollTimer = undefined
    if (props.scrollTarget) {
      visible = intersectsScrollTarget()
      strictlyVisible = intersectsScrollTarget(0)
    }
    if (visible)
      void load(displayFrames.value.length > 0)
    else
      cancelIncompleteLoad()
  }, 150)
}

onMounted(() => {
  window.addEventListener('keydown', onLightboxKeydown, true)
  if (!root.value)
    return
  observer = new IntersectionObserver((entries) => {
    visible = entries.some(entry => entry.isIntersecting && entry.intersectionRatio > 0)
      && intersectsScrollTarget()
    strictlyVisible = visible && intersectsScrollTarget(0)
    scheduleAfterScroll()
  }, {
    root: props.scrollTarget ?? null,
    rootMargin: '160px 0px',
    threshold: 0,
  })
  observer.observe(root.value)
  props.scrollTarget?.addEventListener('scroll', scheduleAfterScroll, { passive: true })
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onLightboxKeydown, true)
  observer?.disconnect()
  props.scrollTarget?.removeEventListener('scroll', scheduleAfterScroll)
  if (scrollTimer !== undefined)
    window.clearTimeout(scrollTimer)
  controller?.abort()
  cleanupUrls()
})
</script>
