import { describe, expect, it } from 'vitest'
import {
  FileListPublicationAccumulator,
  copyPrivateHeaders,
  normalizeFileListResponse,
  normalizeVideoFile,
} from './networkBridge'

describe('Guangya list normalization', () => {
  it('keeps only video records and supports nested response shapes', () => {
    const result = normalizeFileListResponse({
      code: 0,
      data: {
        list: [
          {
            fileId: 'file-video-a',
            fileName: 'sample.mp4',
            fileType: 2,
            duration: 100,
            gcid: 'content-a',
          },
          { fileId: 'file-document-a', fileName: 'notes.txt', fileType: 3 },
        ],
      },
    })
    expect(result).toEqual([{
      fileId: 'file-video-a',
      fileName: 'sample.mp4',
      listIndex: 0,
      duration: 100,
      gcid: 'content-a',
    }])
  })

  it('normalizes snake-case fields without requiring a captured credential', () => {
    expect(normalizeVideoFile({
      file_id: 'file-video-b',
      file_name: 'clip.mkv',
      extension: 'mkv',
      utime: 'fixture-time',
    })).toEqual({
      fileId: 'file-video-b',
      fileName: 'clip.mkv',
      ext: 'mkv',
      modifiedAt: 'fixture-time',
    })
  })

  it('recognizes WMV and ASF suffixes without relying on fileType metadata', () => {
    expect(normalizeVideoFile({
      file_id: 'file-video-wmv',
      file_name: 'legacy.WMV',
    })).toEqual({
      fileId: 'file-video-wmv',
      fileName: 'legacy.WMV',
    })
    expect(normalizeVideoFile({
      file_id: 'file-video-asf',
      file_name: 'legacy.asf',
    })).toEqual({
      fileId: 'file-video-asf',
      fileName: 'legacy.asf',
    })
  })

  it('copies allowlisted headers from a page-owned Headers-like realm', () => {
    class ForeignHeaders {
      forEach(callback: (value: string, key: string) => void): void {
        callback('fixture-auth-context', 'Authorization')
        callback('device-fixture', 'Did')
        callback('must-not-cross', 'X-Private-Noise')
      }
    }
    expect(copyPrivateHeaders(new ForeignHeaders())).toEqual({
      authorization: 'fixture-auth-context',
      did: 'device-fixture',
    })
  })

  it('renames a loaded video by file ID without changing its paging or media identity', () => {
    const accumulator = new FileListPublicationAccumulator()
    const endpoint = 'https://api.guangyapan.com/userres/v1/file/get_file_list'
    const context = accumulator.begin(endpoint, { parentId: 'dir-a', page: 0 }, 'https://www.guangyapan.com/folder/dir-a')
    accumulator.publish(context, { data: { list: [
      { fileId: 'folder', fileName: 'folder', fileType: 1 },
      { fileId: 'video', fileName: 'old.mkv', fileType: 2, gcid: 'content', utime: '10', duration: 120 },
    ] } }, 'https://www.guangyapan.com/folder/dir-a')

    expect(accumulator.renameFile('video', 'new.mkv')).toEqual([{
      fileId: 'video',
      fileName: 'new.mkv',
      listIndex: 1,
      gcid: 'content',
      modifiedAt: '10',
      duration: 120,
    }])
    expect(accumulator.currentSeed()?.pages[0]?.[1].files[0]).toMatchObject({
      fileId: 'video', fileName: 'new.mkv', listIndex: 1, gcid: 'content',
    })
    expect(accumulator.renameFile('missing', 'unused.mkv')).toBeUndefined()
  })

  it('merges loaded pages and ignores stale directory responses', () => {
    const accumulator = new FileListPublicationAccumulator()
    const endpoint = 'https://api.guangyapan.com/userres/v1/file/get_file_page_data'
    const first = accumulator.begin(endpoint, { fileId: 'dir-a', page: 0 }, 'https://www.guangyapan.com/folder/dir-a')
    expect(accumulator.publish(first, { data: { list: [
      { fileId: 'folder', fileName: 'folder', fileType: 1 },
      { fileId: 'a', fileName: 'a.mp4', fileType: 2 },
      { fileId: 'notes', fileName: 'notes.txt', fileType: 3 },
    ] } }, 'https://www.guangyapan.com/folder/dir-a')).toEqual([
      expect.objectContaining({ fileId: 'a', listIndex: 1 }),
    ])

    const second = accumulator.begin(endpoint, { fileId: 'dir-a', page: 2 }, 'https://www.guangyapan.com/folder/dir-a')
    const merged = accumulator.publish(second, { data: { list: [
      { fileId: 'image', fileName: 'image.jpg', fileType: 4 },
      { fileId: 'b', fileName: 'b.mp4', fileType: 2 },
    ] } }, 'https://www.guangyapan.com/folder/dir-a')
    expect(merged?.map(file => ({ fileId: file.fileId, listIndex: file.listIndex }))).toEqual([
      { fileId: 'a', listIndex: 1 },
      { fileId: 'b', listIndex: 4 },
    ])

    accumulator.begin(endpoint, { fileId: 'dir-b', page: 0 }, 'https://www.guangyapan.com/folder/dir-b')
    expect(accumulator.publish(second, { data: { list: [] } }, 'https://www.guangyapan.com/folder/dir-b')).toBeUndefined()
  })
})
