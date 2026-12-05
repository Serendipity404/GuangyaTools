import { describe, expect, it } from 'vitest';
import { FileType, type CleanupRule } from '../types';
import { createCleanupRule, parseCleanerDefaultsPreset, serializeCleanerDefaultsPreset } from '../services/cleanerDefaults';
import { cleanupRuleSummary, normalizeCleanupSuffixes } from './cleanupRulePresentation';

describe('cleanup rule presentation', () => {
  it('normalizes batches of suffixes without changing case-sensitive input', () => {
    expect(normalizeCleanupSuffixes('png jpg\ntxt,html')).toEqual(['png', 'jpg', 'txt', 'html']);
    expect(normalizeCleanupSuffixes('.PNG, .jpg，png; JPG')).toEqual(['png', 'jpg']);
    expect(normalizeCleanupSuffixes('PNG png PNG', true)).toEqual(['PNG', 'png']);
    expect(normalizeCleanupSuffixes(' , . \n')).toEqual([]);
  });

  it('summarizes all active conditions for each kind', () => {
    expect(cleanupRuleSummary({ ...createCleanupRule(), maxSizeMb: 10 })).toBe('后缀为 txt · 不超过 10 MB');
    expect(cleanupRuleSummary({ ...createCleanupRule('fileName'), pattern: '广告', caseSensitive: true })).toBe('文件名包含 广告 · 区分大小写');
    expect(cleanupRuleSummary({ ...createCleanupRule('dirName'), pattern: '^temp$', matchMode: 'regex' })).toBe('文件夹名匹配正则 ^temp$');
    expect(cleanupRuleSummary({ ...createCleanupRule('fileType'), fileType: FileType.IMAGE, maxSizeMb: 0 })).toBe('文件类型为 图片 · 不超过 0 MB');
  });

  it('keeps existing V1 defaults and batch-generated suffix rules compatible', () => {
    const rules: CleanupRule[] = normalizeCleanupSuffixes('.png jpg txt html').map(pattern => ({ ...createCleanupRule(), pattern }));
    const original = { ...createCleanupRule('fileName'), pattern: 'literal, name', matchMode: 'equals' as const, caseSensitive: true };
    const stored = serializeCleanerDefaultsPreset([...rules, original], { includeRecursive: true, recursive: true });
    const restored = parseCleanerDefaultsPreset(stored)!;
    expect(stored.version).toBe(1);
    expect(restored.recursive).toBe(true);
    expect(restored.rules.map(({ id: _, ...rule }) => rule)).toEqual([...rules, original].map(({ id: _, ...rule }) => rule));
  });
});
