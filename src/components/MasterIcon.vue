<script setup lang="ts">
const paths = {
  play: 'M6 4v16l14-8Z',
  pause: 'M7 4v16M17 4v16',
  prev: 'M5 5v14M19 5v14L8 12Z',
  next: 'M19 5v14M5 5v14l11-7Z',
  sound: 'M3 9h4l5-5v16l-5-5H3ZM16 8q4 4 0 8M19 5q6 7 0 14',
  mute: 'M3 9h4l5-5v16l-5-5H3ZM16 9l6 6m0-6-6 6',
  cc: 'M2 5h20v14H2ZM10 10c-5-4-5 8 0 4M18 10c-5-4-5 8 0 4',
  list: 'M3 5h18M3 12h9M3 19h9M16 11v9l6-4.5Z',
  settings: 'M4 7h4m4 0h8M4 17h9m4 0h3M8 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  shot: 'M2 7h5l2-3h6l2 3h5v13H2ZM8 13a4 4 0 1 0 8 0 4 4 0 1 0-8 0',
  pip: 'M2 5h20v14H2ZM12 11h7v5h-7Z',
  wide: 'M2 4h20v16H2ZM2 8h20',
  restore: 'M7 7V3h14v14h-4M3 7h14v14H3Z',
  full: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6',
  exit: 'M9 3v6H3m12-6v6h6m0 6h-6v6m-6 0v-6H3',
  close: 'M5 5l14 14M19 5 5 19',
}
defineProps<{ icon: keyof typeof paths; label: string }>()
</script>
<template>
  <button type="button" class="gya-icon" :aria-label="label" :title="label">
    <svg
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path :d="paths[icon]" />
    </svg>
  </button>
</template>
