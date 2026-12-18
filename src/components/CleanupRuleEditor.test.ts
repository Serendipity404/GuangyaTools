// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import CleanupRuleEditor from './CleanupRuleEditor.vue';
import { createCleanupRule } from '../services/cleanerDefaults';
import type { CleanupRule } from '../types';

function button(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find(entry => entry.text() === text)!;
}
function committed(wrapper: ReturnType<typeof mount>): CleanupRule[] {
  return wrapper.emitted('commit')!.at(-1)![0] as CleanupRule[];
}

describe('CleanupRuleEditor', () => {
  it('validates size-only drafts before a direct scan', async () => {
    const wrapper = mount(CleanupRuleEditor);
    await button(wrapper, '文件大小').trigger('click');
    await wrapper.get('[aria-label="最小文件大小"]').setValue('3');
    await wrapper.get('[aria-label="最大文件大小"]').setValue('2');
    expect(wrapper.vm.commitForScan()).toBe(false);
    expect(wrapper.emitted('commit')).toBeUndefined();
    await wrapper.get('[aria-label="最大文件大小"]').setValue('8');
    expect(wrapper.vm.commitForScan()).toBe(true);
    expect(committed(wrapper)[0]).toMatchObject({kind:'size', minSizeMb:3, maxSizeMb:8});
    wrapper.unmount();
  });
  it('starts clean, synchronizes quick suffix chips, and commits one rule per unique suffix', async () => {
    const wrapper = mount(CleanupRuleEditor);
    expect(wrapper.emitted('pending-change')?.at(-1)).toEqual([false]);
    await button(wrapper, 'png').trigger('click');
    await button(wrapper, 'jpg').trigger('click');
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('png, jpg');
    await wrapper.get('textarea').setValue('.PNG, jpg txt\nhtml png');
    expect(button(wrapper, 'png').attributes('aria-pressed')).toBe('true');
    await button(wrapper, 'jpg').trigger('click');
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('png, txt, html');
    await button(wrapper, 'jpg').trigger('click');
    await wrapper.get('form').trigger('submit');
    const rules = committed(wrapper);
    expect(rules.map(rule => rule.pattern)).toEqual(['png', 'txt', 'html', 'jpg']);
    expect(new Set(rules.map(rule => rule.id)).size).toBe(4);
    expect(wrapper.emitted('pending-change')?.at(-1)).toEqual([false]);
  });

  it('rejects empty suffixes and paths without emitting a partial batch', async () => {
    const wrapper = mount(CleanupRuleEditor);
    await wrapper.get('form').trigger('submit');
    expect(wrapper.get('[role="alert"]').text()).toContain('至少一个后缀');
    await wrapper.get('textarea').setValue('png /tmp/a');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.get('[role="alert"]').text()).toContain('不要填写路径');
    expect(wrapper.emitted('commit')).toBeUndefined();
  });

  it('edits one rule with a separate draft and retains case and advanced options', async () => {
    const original = { ...createCleanupRule(), pattern: 'PNG', caseSensitive: true, maxSizeMb: 10 };
    const wrapper = mount(CleanupRuleEditor, { props: { rule: original } });
    expect(wrapper.emitted('pending-change')?.at(-1)).toEqual([true]);
    expect(wrapper.find('.gya-suffix-chips').exists()).toBe(false);
    await wrapper.get('textarea').setValue('JPG');
    expect(original.pattern).toBe('PNG');
    const advanced = wrapper.get('details').element as HTMLDetailsElement;
    advanced.open = false;
    await wrapper.get('form').trigger('submit');
    expect(committed(wrapper)).toEqual([{ ...original, pattern: 'JPG' }]);
    await wrapper.get('textarea').setValue('png jpg');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.get('[role="alert"]').text()).toContain('保留一个后缀');
    expect(wrapper.emitted('commit')).toHaveLength(1);
  });

  it('cancels the draft without changing its source rule', async () => {
    const original = createCleanupRule();
    const wrapper = mount(CleanupRuleEditor, { props: { rule: original } });
    await wrapper.get('textarea').setValue('html');
    await button(wrapper, '取消').trigger('click');
    expect(original.pattern).toBe('txt');
    expect(wrapper.emitted('commit')).toBeUndefined();
    expect(wrapper.emitted('cancel')).toHaveLength(1);
    await wrapper.setProps({ rule: null, resetKey: 1 });
    expect(wrapper.emitted('pending-change')?.at(-1)).toEqual([false]);
  });

  it('clears irrelevant conditions when switching categories and validates regex before committing', async () => {
    const wrapper = mount(CleanupRuleEditor, { props: { rule: { ...createCleanupRule(), pattern: 'png', caseSensitive: true, maxSizeMb: 2 } } });
    await button(wrapper, '文件夹名').trigger('click');
    expect(wrapper.find('[aria-label="最大文件大小"]').exists()).toBe(false);
    expect(wrapper.get('input[aria-label="名称匹配内容"]').element).toHaveProperty('value', '');
    expect(wrapper.get('.gya-advanced-fields input[type="checkbox"]').element).toHaveProperty('checked', false);
    await wrapper.get('input[aria-label="名称匹配内容"]').setValue('[invalid');
    await wrapper.get('.gya-advanced-fields input[type="checkbox"]').setValue(true);
    await wrapper.get('form').trigger('submit');
    expect(wrapper.get('[role="alert"]').text()).toContain('正则表达式无效');
    await wrapper.get('input[aria-label="名称匹配内容"]').setValue('^literal, name$');
    await wrapper.get('form').trigger('submit');
    expect(committed(wrapper)[0]).toMatchObject({ kind: 'dirName', pattern: '^literal, name$', matchMode: 'regex', caseSensitive: false, maxSizeMb: undefined });
    expect(committed(wrapper)).toHaveLength(1);
  });

  it('supports contains, exact names, and file types with only applicable controls', async () => {
    const wrapper = mount(CleanupRuleEditor);
    await button(wrapper, '文件名').trigger('click');
    await wrapper.get('input[aria-label="名称匹配内容"]').setValue('广告.txt');
    await wrapper.get('input[value="equals"]').setValue(true);
    await wrapper.get('form').trigger('submit');
    expect(committed(wrapper)[0]).toMatchObject({ kind: 'fileName', pattern: '广告.txt', matchMode: 'equals' });
    await button(wrapper, '文件类型').trigger('click');
    expect(wrapper.find('input[aria-label="名称匹配内容"]').exists()).toBe(false);
    expect(wrapper.find('.gya-advanced-fields input[type="checkbox"]').exists()).toBe(false);
    await wrapper.get('select[aria-label="文件类型"]').setValue('1');
    await wrapper.get('input[aria-label="最大文件大小"]').setValue('10');
    await wrapper.get('form').trigger('submit');
    expect(committed(wrapper)[0]).toMatchObject({ kind: 'fileType', fileType: 1, maxSizeMb: 10 });
  });

  it('clears an optional size and freezes all inputs and submissions while busy', async () => {
    const wrapper = mount(CleanupRuleEditor);
    await wrapper.get('textarea').setValue('txt');
    await wrapper.get('input[aria-label="最大文件大小"]').setValue('10');
    await wrapper.get('input[aria-label="最大文件大小"]').setValue('');
    await wrapper.get('form').trigger('submit');
    expect(committed(wrapper)[0].maxSizeMb).toBeUndefined();
    await wrapper.setProps({ disabled: true });
    expect(wrapper.findAll('input,textarea,select,button').every(entry => (entry.element as HTMLInputElement).disabled)).toBe(true);
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.emitted('commit')).toHaveLength(1);
  });
});
