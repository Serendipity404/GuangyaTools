import { FileType, type CleanupRule } from '../types';

export const cleanupFileTypes = [
  [FileType.IMAGE, '图片'], [FileType.VIDEO, '视频'], [FileType.AUDIO, '音频'],
  [FileType.DOCUMENT, '文档'], [FileType.ARCHIVE, '压缩包'], [FileType.SUBTITLE, '字幕'],
  [FileType.FONT, '字体'], [FileType.INSTALLER, '安装包'], [FileType.TORRENT, '种子'],
  [FileType.CODE, '代码'], [FileType.OTHER, '其他'], [FileType.UNKNOWN, '未知'],
] as const;

export function normalizeCleanupSuffixes(input: string, caseSensitive = false): string[] {
  const suffixes = input.split(/[\s,，;；]+/u).map(value => value.replace(/^\.+/, '')).filter(Boolean);
  return [...new Set(suffixes.map(value => caseSensitive ? value : value.toLocaleLowerCase()))];
}

export function cleanupRuleSummary(rule: CleanupRule): string {
  let text: string;
  if (rule.kind === 'keepMedia') return '非视频和字幕文件';
  if (rule.kind === 'size') text = '文件大小';
  else if (rule.kind === 'quick') text = [rule.pattern && `后缀 ${rule.pattern}`, rule.keyword && `含 ${rule.keyword}`].filter(Boolean).join(' · ') || '文件大小';
  else if (rule.kind === 'suffix') text = `后缀为 ${rule.pattern || '（未填写）'}`;
  else if (rule.kind === 'fileType') text = `文件类型为 ${cleanupFileTypes.find(([value]) => value === rule.fileType)?.[1] || '未知'}`;
  else {
    const target = rule.kind === 'fileName' ? '文件名' : '文件夹名';
    const mode = rule.matchMode === 'regex' ? '匹配正则' : rule.matchMode === 'equals' ? '完整匹配' : '包含';
    text = `${target}${mode} ${rule.pattern || '（未填写）'}`;
  }
  const conditions = [text];
  if (rule.kind !== 'fileType' && rule.caseSensitive) conditions.push('区分大小写');
  if (rule.kind !== 'dirName' && rule.minSizeMb != null) conditions.push(`不小于 ${rule.minSizeMb} MB`);
  if (rule.kind !== 'dirName' && rule.maxSizeMb != null) conditions.push(`不超过 ${rule.maxSizeMb} MB`);
  return conditions.join(' · ');
}
