import type { VideoFileRecord } from '@/types/guangya'

const LIST_ROW_SELECTOR = '[data-ui="file-list-table"][data-slot="row"][role="listitem"]'
const LIST_BODY_SELECTOR = '[data-ui="file-list-table"][data-slot="titleCell"]'
const GRID_CARD_SELECTOR = '[data-ui="file-list-grid"][data-slot="card"]'
const GRID_BODY_SELECTOR = '[data-ui="file-list-grid"][data-slot="thumbnail"],[data-ui="file-list-grid"][data-slot="content"]'
const LABEL_SELECTOR = '[data-slot="label"]'
const EXCLUDED_SELECTOR = [
  'button',
  'a',
  'input',
  'select',
  'textarea',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[contenteditable="true"]',
  '[data-guangya-video-covers]',
].join(',')
const VIDEO_EXTENSIONS = new Set(['mp4', 'mkv', 'mov', 'avi', 'flv', 'webm', 'm4v', 'ts', 'mts', 'm2ts', 'wmv', 'asf'])

export type DirectPlaybackTarget =
  | { kind: 'ignored' }
  | { kind: 'resolved'; file: VideoFileRecord }
  | { kind: 'unavailable'; fileName: string }
  | { kind: 'ambiguous'; fileName: string }

function closestWithin(target: Element, selector: string, container: HTMLElement): Element | null {
  const match = target.closest(selector)
  return match && container.contains(match) ? match : null
}

function fileNameFrom(container: HTMLElement): string {
  const label = container.querySelector<HTMLElement>(LABEL_SELECTOR)
  return (label?.getAttribute('title') || label?.textContent || container.getAttribute('title') || '').trim()
}

function looksLikeVideo(container: HTMLElement, fileName: string): boolean {
  const extension = fileName.split('.').pop()?.toLowerCase() ?? ''
  if (VIDEO_EXTENSIONS.has(extension)) return true
  const iconLabel = container
    .querySelector<HTMLElement>('[data-ui="file-icon"] [role="img"][aria-label]')
    ?.getAttribute('aria-label') ?? ''
  return /playplayer|typevideo|video/i.test(iconLabel)
}

function clickContainer(target: Element): HTMLElement | null {
  const listRow = target.closest<HTMLElement>(LIST_ROW_SELECTOR)
  if (listRow) return closestWithin(target, LIST_BODY_SELECTOR, listRow) ? listRow : null

  const gridCard = target.closest<HTMLElement>(GRID_CARD_SELECTOR)
  if (gridCard) return closestWithin(target, GRID_BODY_SELECTOR, gridCard) ? gridCard : null
  return null
}

export function resolveDirectPlaybackTarget(
  event: MouseEvent,
  files: readonly VideoFileRecord[],
): DirectPlaybackTarget {
  if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return { kind: 'ignored' }

  const target = event.target
  if (!(target instanceof Element) || target.closest(EXCLUDED_SELECTOR))
    return { kind: 'ignored' }

  const container = clickContainer(target)
  if (!container) return { kind: 'ignored' }

  const fileName = fileNameFrom(container)
  if (!fileName) return { kind: 'ignored' }
  const matches = files.filter(file => file.fileName === fileName)
  if (matches.length === 1) return { kind: 'resolved', file: matches[0] }
  if (matches.length > 1) return { kind: 'ambiguous', fileName }
  return looksLikeVideo(container, fileName)
    ? { kind: 'unavailable', fileName }
    : { kind: 'ignored' }
}
