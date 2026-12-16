import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import ToolDrawer from './ToolDrawer.vue';

describe('ToolDrawer', () => {
  it('takes focus, blocks dismissal while busy and returns focus after closing', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const wrapper = mount(ToolDrawer, { props: { title: '清理文件', busy: true } });
    await flushPromises();
    const panel = new DOMWrapper(document.querySelector<HTMLElement>('.gya-drawer')!);
    const mask = new DOMWrapper(document.querySelector<HTMLElement>('.gya-drawer-mask')!);
    expect(document.activeElement).toBe(panel.element);
    expect(panel.get('.gya-close').attributes('disabled')).toBeDefined();
    await panel.trigger('keydown', { key: 'Escape' });
    await mask.trigger('click');
    expect(wrapper.emitted('close')).toBeUndefined();
    await wrapper.setProps({ busy: false });
    await panel.trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
