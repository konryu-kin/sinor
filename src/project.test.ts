import { describe, expect, it } from 'vitest';
import { fileBase, nameFromFile, newProject, parseProject, sanitizeProjectName } from './project';

describe('プロジェクトの名前', () => {
  it('保存した名前を読み込む（日本語・空白も使える）', () => {
    const p = parseProject(JSON.stringify({ ...newProject(), name: '  春の 曲線  ' }));
    expect(p.name).toBe('春の 曲線');
  });

  it('名前のないファイルは、ファイル名から名前を付ける', () => {
    const { name: _, ...noName } = newProject();
    expect(parseProject(JSON.stringify(noName), 'spiral.photon.json').name).toBe('spiral');
    expect(parseProject(JSON.stringify(noName), 'spiral.photon (2).json').name).toBe('spiral');
    expect(parseProject(JSON.stringify(noName), 'untitled.photon (1).json').name).toBe('');
    expect(parseProject(JSON.stringify(noName)).name).toBe('');
  });

  it('改行は除き、長すぎる名前は切る', () => {
    expect(sanitizeProjectName('a\nb')).toBe('ab');
    expect(sanitizeProjectName('x'.repeat(200)).length).toBe(80);
  });

  it('ファイル名に使えない記号は _ にする', () => {
    expect(fileBase('a/b:c?')).toBe('a_b_c_');
    expect(fileBase('')).toBe('untitled');
    expect(nameFromFile('my art.json')).toBe('my art');
  });
});
