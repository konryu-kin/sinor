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

  it('行の解釈（interpret）を保存・復元し、不正な値は無視する', () => {
    const raw = {
      ...newProject(),
      files: [
        {
          name: 'main',
          rows: [
            { latex: '(1, 0, 0)', color: '#000', interpret: 'color-hsv' },
            { latex: '440', color: '#000', interpret: 'tone' },
            { latex: 'x', color: '#000', interpret: 'unknown-mode' },
          ],
        },
      ],
    };
    const p = parseProject(JSON.stringify(raw));
    expect(p.files[0].rows[0].interpret).toBe('color-hsv');
    expect(p.files[0].rows[1].interpret).toBe('tone');
    expect(p.files[0].rows[2].interpret).toBeUndefined();
  });
});
