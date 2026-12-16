import { watch, type Ref } from 'vue';

/** Each mounted dialog restores focus to the control that opened it. */
export function useDialogFocus(panel: Ref<HTMLElement | null | undefined>): void {
  watch(panel, (element, _, onCleanup) => {
    if (!element) return;
    const opener = document.activeElement;
    element.focus({ preventScroll: true });
    function cycle(event: KeyboardEvent): void {
      if (event.key !== 'Tab' || !element) return;
      const controls = Array.from(element.querySelectorAll<HTMLElement>(
        'button, input, select, textarea, summary, a[href], [tabindex]',
      )).filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length);
      const first = controls[0];
      const last = controls.at(-1);
      if (!first || document.activeElement === element || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
    element.addEventListener('keydown', cycle);
    onCleanup(() => {
      element.removeEventListener('keydown', cycle);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    });
  }, { flush: 'post' });
}
