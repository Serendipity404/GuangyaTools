import { beforeEach, describe, expect, it } from 'vitest'
import { normalizeVideoFile } from './authCapture'
import { resolveDirectPlaybackTarget } from '@/services/videoDirectPlayback'
import type { VideoFileRecord } from '@/types/guangya'

function video(fileName = 'movie.mkv', fileId = 'video-id'): VideoFileRecord {
  return { fileId, fileName, ext: fileName.split('.').pop() }
}

function eventFor(target: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent('click', { button: 0, bubbles: true, ...init })
  Object.defineProperty(event, 'target', { configurable: true, value: target })
  return event
}

function listFixture(fileName = 'movie.mkv'): { row: HTMLElement; title: HTMLElement; label: HTMLElement; selection: HTMLElement } {
  document.body.innerHTML = `
    <div data-ui="file-list-table" data-slot="row" role="listitem">
      <div data-ui="file-list-table" data-slot="selectionCell"><input type="checkbox"></div>
      <div data-ui="file-list-table" data-slot="titleCell">
        <span data-ui="file-icon"><span role="img" aria-label="playplayer"></span></span>
        <div data-slot="label"></div>
      </div>
    </div>`
  const row = document.querySelector<HTMLElement>('[data-slot="row"]')!
  const title = row.querySelector<HTMLElement>('[data-slot="titleCell"]')!
  const label = row.querySelector<HTMLElement>('[data-slot="label"]')!
  const selection = row.querySelector<HTMLElement>('[data-slot="selectionCell"]')!
  label.textContent = fileName
  return { row, title, label, selection }
}

function gridFixture(fileName = 'movie.mkv'): { card: HTMLElement; thumbnail: HTMLElement; label: HTMLElement } {
  document.body.innerHTML = `
    <div data-ui="file-list-grid" data-slot="card" draggable="true">
      <div data-ui="file-list-grid" data-slot="selection"><input type="checkbox"></div>
      <div data-ui="file-list-grid" data-slot="thumbnail">
        <span data-ui="file-icon"><span role="img" aria-label="playplayer"></span></span>
      </div>
      <div data-ui="file-list-grid" data-slot="content"><div data-slot="label"></div></div>
    </div>`
  const card = document.querySelector<HTMLElement>('[data-slot="card"]')!
  const thumbnail = card.querySelector<HTMLElement>('[data-slot="thumbnail"]')!
  const label = card.querySelector<HTMLElement>('[data-slot="label"]')!
  label.textContent = fileName
  card.title = fileName
  return { card, thumbnail, label }
}

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('resolveDirectPlaybackTarget', () => {
  it.each(['avi', 'FLV', 'asf', 'wmv', 'rm', 'RMVB'])('recognises %s in API data and both layouts', ext => {
    const fileName = `fixture.${ext}`
    const record = normalizeVideoFile({ fileName, fileId: 'fixture' })!
    expect(record).toBeDefined()
    const list = listFixture(fileName)
    list.title.querySelector('[data-ui="file-icon"]')?.remove()
    expect(resolveDirectPlaybackTarget(eventFor(list.label), [record]).kind).toBe('resolved')
    expect(resolveDirectPlaybackTarget(eventFor(gridFixture(fileName).thumbnail), [record]).kind).toBe('resolved')
  })

  it('resolves a unique video from the list title area', () => {
    const { label } = listFixture()
    expect(resolveDirectPlaybackTarget(eventFor(label), [video()])).toEqual({ kind: 'resolved', file: video() })
  })

  it('resolves grid thumbnail and content clicks', () => {
    const { thumbnail, label } = gridFixture()
    expect(resolveDirectPlaybackTarget(eventFor(thumbnail), [video()]).kind).toBe('resolved')
    expect(resolveDirectPlaybackTarget(eventFor(label), [video()]).kind).toBe('resolved')
  })

  it('ignores selection areas, interactive controls, galleries, modifiers, and non-primary clicks', () => {
    const { title, selection } = listFixture()
    const button = document.createElement('button')
    title.append(button)
    const gallery = document.createElement('div')
    gallery.dataset.guangyaVideoCovers = 'mounted'
    title.append(gallery)

    expect(resolveDirectPlaybackTarget(eventFor(selection), [video()]).kind).toBe('ignored')
    expect(resolveDirectPlaybackTarget(eventFor(button), [video()]).kind).toBe('ignored')
    expect(resolveDirectPlaybackTarget(eventFor(gallery), [video()]).kind).toBe('ignored')
    expect(resolveDirectPlaybackTarget(eventFor(title, { ctrlKey: true }), [video()]).kind).toBe('ignored')
    expect(resolveDirectPlaybackTarget(eventFor(title, { button: 2 }), [video()]).kind).toBe('ignored')
  })

  it('ignores directories and non-video files that are absent from bridge records', () => {
    const { label } = listFixture('Documents')
    label.closest<HTMLElement>('[data-slot="titleCell"]')!
      .querySelector<HTMLElement>('[role="img"]')!
      .setAttribute('aria-label', 'typefolder')
    expect(resolveDirectPlaybackTarget(eventFor(label), []).kind).toBe('ignored')
  })

  it('reports video records that are unavailable or ambiguous without guessing', () => {
    const { label } = listFixture('same.mkv')
    expect(resolveDirectPlaybackTarget(eventFor(label), [])).toEqual({ kind: 'unavailable', fileName: 'same.mkv' })
    expect(resolveDirectPlaybackTarget(eventFor(label), [video('same.mkv', 'one'), video('same.mkv', 'two')]))
      .toEqual({ kind: 'ambiguous', fileName: 'same.mkv' })
  })
})
