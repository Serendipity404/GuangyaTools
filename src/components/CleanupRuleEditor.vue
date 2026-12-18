<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { CleanupRule, CleanupRuleKind } from '../types';
import { createCleanupRule } from '../services/cleanerDefaults';
import { validateCleanupRule } from '../services/cleaner';
import { cleanupFileTypes, cleanupRuleSummary, normalizeCleanupSuffixes } from '../utils/cleanupRulePresentation';

const props = defineProps<{ rule?: CleanupRule | null; disabled?: boolean; resetKey?: number }>();
const emit = defineEmits<{ commit: [rules: CleanupRule[]]; cancel: []; 'pending-change': [pending: boolean] }>();
const categories: Array<{ value: CleanupRuleKind; label: string }> = [
  { value: 'suffix', label: '文件后缀' }, { value: 'fileType', label: '文件类型' },
  { value: 'size', label: '文件大小' },
  { value: 'fileName', label: '文件名' }, { value: 'dirName', label: '文件夹名' },
];
const quickSuffixes = ['png', 'jpg', 'txt', 'html'];
function emptyDraft(kind: CleanupRuleKind = 'suffix'): CleanupRule {
  return { ...createCleanupRule(kind), pattern: '' };
}
const draft = ref<CleanupRule>(emptyDraft());
const baseline = ref('');
const errorMessage = ref('');
const advancedOpen = ref(false);
function fingerprint(rule: CleanupRule): string { return JSON.stringify(rule); }
function resetDraft(): void {
  draft.value = props.rule ? { ...props.rule } : emptyDraft();
  baseline.value = fingerprint(draft.value);
  advancedOpen.value = Boolean(draft.value.kind === 'size' || draft.value.minSizeMb != null || draft.value.caseSensitive || draft.value.maxSizeMb != null || draft.value.matchMode === 'regex');
  errorMessage.value = '';
}
watch(() => [props.rule, props.resetKey], resetDraft, { immediate: true });
const pending = computed(() => Boolean(props.rule) || fingerprint(draft.value) !== baseline.value);
watch(pending, value => emit('pending-change', value), { immediate: true });
const selectedSuffixes = computed(() => normalizeCleanupSuffixes(draft.value.pattern, draft.value.caseSensitive));
const advancedSummary = computed(() => [
  draft.value.matchMode === 'regex' ? '正则表达式' : '',
  draft.value.caseSensitive ? '区分大小写' : '',
  draft.value.maxSizeMb != null ? `≤ ${draft.value.maxSizeMb} MB` : '',
].filter(Boolean).join(' · '));
function changeCategory(kind: CleanupRuleKind): void {
  if (props.disabled || draft.value.kind === kind) return;
  draft.value = { ...emptyDraft(kind), id: draft.value.id, enabled: draft.value.enabled };
  errorMessage.value = '';
  advancedOpen.value = kind === 'size';
}
function toggleSuffix(suffix: string): void {
  if (props.disabled) return;
  const values = selectedSuffixes.value;
  const next = values.includes(suffix) ? values.filter(value => value !== suffix) : [...values, suffix];
  draft.value.pattern = next.join(', ');
  errorMessage.value = '';
}
function commit(): void {
  if (props.disabled) return;
  const base = { ...draft.value };
  let next: CleanupRule[];
  if (base.kind === 'suffix') {
    const suffixes = normalizeCleanupSuffixes(base.pattern, base.caseSensitive);
    if (!suffixes.length) { errorMessage.value = '请填写或选择至少一个后缀'; return; }
    if (props.rule && suffixes.length !== 1) { errorMessage.value = '编辑时请保留一个后缀；多个后缀请通过添加规则创建'; return; }
    if (suffixes.some(value => /[\\/*?:]/u.test(value))) { errorMessage.value = '请填写后缀，例如 png，不要填写路径或通配符'; return; }
    next = suffixes.map((pattern, index) => ({ ...base, id: index === 0 ? base.id : createCleanupRule('suffix').id, pattern }));
  } else next = [base];
  const error = next.map(rule => validateCleanupRule({ ...rule, enabled: true })).find(Boolean);
  if (error) { errorMessage.value = error; return; }
  emit('commit', next);
  resetDraft();
}
function commitForScan(): boolean {
  if (!pending.value) return true;
  const d = draft.value;
  if (!props.rule && d.kind !== 'fileType' && !d.pattern.trim() && d.minSizeMb == null && d.maxSizeMb == null) {
    cancel();
    return true;
  }
  commit();
  return !errorMessage.value;
}
defineExpose({ commitForScan });
function cancel(): void {
  if (props.disabled) return;
  resetDraft();
  emit('cancel');
}
</script>

<template>
  <form class="gya-rule-editor" aria-label="清理规则编辑器" @submit.prevent="commit">
    <div class="gya-editor-heading"><strong>{{ rule ? '编辑规则' : '添加清理条件' }}</strong><small>{{ rule ? '保存后才会更新规则列表' : '先选择清理类别，再填写条件' }}</small></div>
    <div class="gya-rule-categories" role="group" aria-label="清理类别">
      <button v-for="category in categories" :key="category.value" type="button" :aria-pressed="draft.kind === category.value" :disabled="disabled" @click="changeCategory(category.value)">{{ category.label }}</button>
    </div>

    <template v-if="draft.kind === 'suffix'">
      <div v-if="!rule" class="gya-suffix-chips" role="group" aria-label="常用后缀">
        <button v-for="suffix in quickSuffixes" :key="suffix" type="button" :aria-pressed="selectedSuffixes.includes(suffix)" :disabled="disabled" @click="toggleSuffix(suffix)">{{ suffix }}</button>
      </div>
      <label class="gya-editor-field">{{ rule ? '文件后缀' : '后缀，可一次填写多个' }}
        <textarea v-model="draft.pattern" :disabled="disabled" aria-label="文件后缀" rows="2" :placeholder="rule ? '例如 txt' : '例如 png, jpg, txt, html；也支持空格或换行'" spellcheck="false" />
      </label>
      <small class="gya-editor-help">{{ rule ? '修改这一条后缀，其他规则保持不变' : '点击上方后缀可多选；每个后缀会添加为一条规则' }}</small>
    </template>
    <label v-else-if="draft.kind === 'fileType'" class="gya-editor-field">选择文件类型
      <select v-model.number="draft.fileType" :disabled="disabled" aria-label="文件类型"><option v-for="entry in cleanupFileTypes" :key="entry[0]" :value="entry[0]">{{ entry[1] }}</option></select>
    </label>
    <template v-else-if="draft.kind !== 'size'">
      <label class="gya-editor-field">{{ draft.kind === 'fileName' ? '文件名条件' : '文件夹名条件' }}
        <input v-model="draft.pattern" :disabled="disabled" aria-label="名称匹配内容" :placeholder="draft.matchMode === 'regex' ? '输入正则表达式' : '输入关键词或完整名称'">
      </label>
      <div class="gya-name-mode" role="group" aria-label="名称匹配方式">
        <label><input v-model="draft.matchMode" type="radio" value="contains" :disabled="disabled"> 包含</label>
        <label><input v-model="draft.matchMode" type="radio" value="equals" :disabled="disabled"> 完整匹配</label>
        <span v-if="draft.matchMode === 'regex'">正在使用正则表达式</span>
      </div>
    </template>

    <details :open="advancedOpen" class="gya-editor-advanced" @toggle="advancedOpen = ($event.target as HTMLDetailsElement).open">
      <summary>高级条件<span v-if="advancedSummary"> · {{ advancedSummary }}</span></summary>
      <div class="gya-advanced-fields">
        <label v-if="draft.kind === 'fileName' || draft.kind === 'dirName'"><input :checked="draft.matchMode === 'regex'" type="checkbox" :disabled="disabled" @change="draft.matchMode = ($event.target as HTMLInputElement).checked ? 'regex' : 'contains'"> 使用正则表达式</label>
        <label v-if="draft.kind !== 'fileType' && draft.kind !== 'size'"><input v-model="draft.caseSensitive" type="checkbox" :disabled="disabled"> 区分大小写</label>
        <label v-if="draft.kind !== 'dirName'" class="gya-editor-size">文件大小不小于 <input :value="draft.minSizeMb" type="number" min="0" step="any" :disabled="disabled" aria-label="最小文件大小" placeholder="不限" @input="draft.minSizeMb = ($event.target as HTMLInputElement).value === '' ? undefined : ($event.target as HTMLInputElement).valueAsNumber"> MB</label>
        <label v-if="draft.kind !== 'dirName'" class="gya-editor-size">文件大小不超过 <input :value="draft.maxSizeMb" type="number" min="0" step="any" :disabled="disabled" aria-label="最大文件大小" placeholder="不限" @input="draft.maxSizeMb = ($event.target as HTMLInputElement).value === '' ? undefined : Number(($event.target as HTMLInputElement).value)"> MB</label>
      </div>
    </details>
    <p v-if="pending && draft.pattern.trim()" class="gya-draft-summary">{{ cleanupRuleSummary(draft) }}</p>
    <p v-if="errorMessage" class="gya-editor-error" role="alert">{{ errorMessage }}</p>
    <div class="gya-editor-actions">
      <span v-if="pending" class="gya-editor-help">尚未{{ rule ? '保存修改' : '添加到规则列表' }}</span>
      <button v-if="pending" class="gya-secondary" type="button" :disabled="disabled" @click="cancel">取消</button>
      <button class="gya-primary" :disabled="disabled" type="submit">{{ rule ? '保存修改' : '添加规则' }}</button>
    </div>
  </form>
</template>

<style scoped>
.gya-rule-editor{min-width:0;padding:16px;border:1px solid #e2e8f0;border-radius:10px;background:#fafbfc}.gya-editor-heading{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;margin-bottom:12px}.gya-editor-heading small,.gya-editor-help{font-size:12px;color:#64748b}.gya-rule-categories{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-bottom:14px}.gya-rule-categories button,.gya-suffix-chips button{padding:8px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#475569;cursor:pointer}.gya-rule-categories button[aria-pressed=true],.gya-suffix-chips button[aria-pressed=true]{border-color:#fb923c;background:#fff7ed;color:#c2410c}.gya-suffix-chips{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}.gya-suffix-chips button{padding:5px 14px}.gya-editor-field{display:grid;gap:6px;font-size:13px;color:#475569}.gya-editor-field :is(input,textarea,select){width:100%;box-sizing:border-box}.gya-editor-field textarea{resize:vertical;overflow-wrap:anywhere}.gya-name-mode{display:flex;flex-wrap:wrap;gap:14px;margin-top:10px;font-size:13px}.gya-editor-advanced{margin-top:14px;font-size:13px}.gya-editor-advanced summary{cursor:pointer;color:#475569}.gya-editor-advanced summary span{font-size:12px;color:#9a3412}.gya-advanced-fields{display:flex;align-items:center;flex-wrap:wrap;gap:12px 18px;margin-top:12px}.gya-editor-size{display:flex;align-items:center;gap:6px}.gya-editor-size input{width:90px}.gya-draft-summary{font-size:12px;color:#64748b;overflow-wrap:anywhere}.gya-editor-error{color:#b91c1c}.gya-editor-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:14px}.gya-editor-actions>span{margin-right:auto}.gya-rule-editor :is(button,input,textarea,select):disabled{opacity:.5;cursor:not-allowed}
@media(max-width:560px){.gya-rule-editor{padding:12px}.gya-rule-categories{grid-template-columns:repeat(2,minmax(0,1fr))}.gya-editor-actions{flex-wrap:wrap}.gya-editor-actions>span{flex-basis:100%}.gya-editor-size{flex-wrap:wrap}}
</style>
