<script setup lang="ts">
import { defaults, clamp, type SubtitleStyle } from '../services/masterPlayer/subtitleStyle'
const prefs = defineModel<SubtitleStyle>({ required: true })
const delay = defineModel<number>('delay', { required: true })
const swatches = ['#ffffff', '#ffe76a', '#6fffc0', '#79ccff', '#ff95a8']
function move(x: number, y: number) {
  prefs.value = { ...prefs.value, x: clamp(prefs.value.x + x), y: clamp(prefs.value.y + y) }
}
function reset(positionOnly: boolean) {
  prefs.value = positionOnly ? { ...prefs.value, x: defaults.x, y: defaults.y } : { ...defaults }
  if (!positionOnly) delay.value = 0
}
</script>
<template>
  <p>拖动画面中的字幕，或用方向按钮微调。</p>
  <div>
    <button aria-label="字幕左移" @click="move(-2, 0)">←</button
    ><button aria-label="字幕上移" @click="move(0, -2)">↑</button
    ><button aria-label="字幕下移" @click="move(0, 2)">↓</button
    ><button aria-label="字幕右移" @click="move(2, 0)">→</button><button @click="reset(true)">位置重置</button>
  </div>
  <label>字号 {{ prefs.size }} px<input v-model.number="prefs.size" type="range" min="12" max="80" /></label>
  <div>
    <button
      v-for="c in swatches"
      :key="c"
      :aria-label="'字幕颜色 ' + c"
      :style="{ background: c, width: '24px', height: '24px', borderRadius: '50%' }"
      @click="prefs.color = c"
    /><input aria-label="自定义字幕颜色" v-model="prefs.color" type="color" />
  </div>
  <label>加粗<input v-model="prefs.bold" type="checkbox" /></label>
  <label
    >文字透明度 {{ 100 - prefs.opacity }}%<input
      type="range"
      :value="100 - prefs.opacity"
      @input="prefs.opacity = 100 - Number(($event.target as HTMLInputElement).value)"
  /></label>
  <label>描边颜色<input type="color" v-model="prefs.edge" /></label>
  <label
    >描边 {{ prefs.stroke }} px<input v-model.number="prefs.stroke" type="range" min="0" max="8" step="0.5"
  /></label>
  <label>背景颜色<input type="color" v-model="prefs.background" /></label>
  <label
    >背景透明度 {{ 100 - prefs.shade }}%<input
      type="range"
      :value="100 - prefs.shade"
      @input="prefs.shade = 100 - Number(($event.target as HTMLInputElement).value)"
  /></label>
  <label
    >延迟（秒，负值提前）<input
      type="number"
      min="-60"
      max="60"
      step="0.1"
      :value="delay"
      @change="delay = clamp(Number(($event.target as HTMLInputElement).value), -60, 60)"
  /></label>
  <button @click="reset(false)">恢复默认样式和延迟</button>
  <p>位图、画面自带字幕和无法读取的内嵌轨道不支持样式调整。</p>
</template>
