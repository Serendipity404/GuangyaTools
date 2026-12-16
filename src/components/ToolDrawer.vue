<script setup lang="ts">
import { ref, useId } from 'vue';
import { useDialogFocus } from '../composables/useDialogFocus';
import '../styles/dialog.css';

const props = defineProps<{
  title: string;
  busy: boolean;
  context?: string;
  wide?: boolean;
  panelClass?: string;
  testId?: string;
}>();
const emit = defineEmits<{ close: [] }>();
const titleId = `gya-tool-${useId()}`;
const panel = ref<HTMLElement>();
useDialogFocus(panel);
function close(): void {
  if (!props.busy) emit('close');
}
</script>

<template>
  <Teleport to="body">
    <div class="gya-dialog-theme gya-drawer-mask" @click.self="close" @keydown.esc.prevent.stop="close">
      <section ref="panel" class="gya-panel gya-drawer" :class="[panelClass, { 'is-wide': wide }]"
        :data-test="testId" role="dialog" aria-modal="true" :aria-labelledby="titleId" tabindex="-1">
        <header class="gya-panel-header">
          <h2 :id="titleId">{{ title }}</h2>
          <span v-if="context" class="gya-drawer-context" :title="context">{{ context }}</span>
          <button type="button" class="gya-close" :disabled="busy" :aria-label="`关闭${title}`" @click="close">×</button>
        </header>
        <div class="gya-panel-body"><slot /></div>
        <footer class="gya-panel-footer"><slot name="footer" /></footer>
      </section>
    </div>
  </Teleport>
</template>
