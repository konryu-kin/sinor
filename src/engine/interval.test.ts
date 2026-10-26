import { describe, expect, it } from 'vitest';
import { add, cos, div, INTERVAL_BUILTINS, mul, pow, point, range, sin, sub, type Iv } from './interval';

const floor = INTERVAL_BUILTINS.floor;

// 区間 a の中の点をいくつか取り、f(点) が F(a) に必ず入るかを調べる
function encloses(F: (a: Iv) => Iv, f: (x: number) => number, lo: number, hi: number) {
  const r = F(range(lo, hi));
  for (let i = 0; i <= 50; i++) {
    const x = lo + ((hi - lo) * i) / 50;
    const v = f(x);
    if (Number.isFinite(v)) {
      expect(r.lo).toBeLessThanOrEqual(v);
      expect(r.hi).toBeGreaterThanOrEqual(v);
    }
  }
}

describe('区間演算', () => {
  it('四則演算', () => {
    const a = range(1, 2);
    const b = range(-3, 4);
    const s = add(a, b);
    expect(s.lo).toBeLessThanOrEqual(-2);
    expect(s.hi).toBeGreaterThanOrEqual(6);
    const m = mul(a, b);
    expect(m.lo).toBeLessThanOrEqual(-6);
    expect(m.hi).toBeGreaterThanOrEqual(8);
    // 0 をまたぐ割り算は何でもありうる
    expect(div(a, b).cont).toBe(false);
    // 0.1 + 0.2 の区間は 0.3 を含む（外向き丸め）
    const t = add(point(0.1), point(0.2));
    expect(t.lo).toBeLessThanOrEqual(0.3);
    expect(t.hi).toBeGreaterThanOrEqual(0.3);
  });

  it('偶数乗は依存関係で広がらない', () => {
    const r = pow(range(-1, 2), point(2));
    expect(r.lo).toBe(0);
    expect(r.hi).toBeGreaterThanOrEqual(4);
  });

  it('関数の区間が真の値を含む', () => {
    encloses(sin, Math.sin, -0.3, 2.1);
    encloses(cos, Math.cos, 2.9, 3.5);
    encloses((a) => pow(a, point(1 / 3)), (x) => Math.sign(x) * Math.abs(x) ** (1 / 3), -8, 1);
  });

  it('cos x ≥ 1: 2π を含むマスだけが「満たしうる」', () => {
    const g = (lo: number, hi: number) => sub(cos(range(lo, hi)), point(1));
    const px = 0.02; // 1ピクセルの幅（数学座標）
    const at = 2 * Math.PI;
    // 2π を含むマス: g の上限がちょうど 0 → ≥ は満たしうる、> は満たさない
    const hit = g(at - px / 3, at + (2 * px) / 3);
    expect(hit.hi).toBe(0);
    // 隣のマス: 上限が負 → 満たさない
    const next = g(at + (2 * px) / 3, at + (5 * px) / 3);
    expect(next.hi).toBeLessThan(0);
    // 原点を含むマスも同様
    expect(g(-px / 2, px / 2).hi).toBe(0);
  });

  it('段差をまたぐと連続でない', () => {
    expect(floor(range(0.5, 1.5)).cont).toBe(false);
    expect(floor(range(1.1, 1.5)).cont).toBe(true);
  });
});
