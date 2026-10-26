import { describe, expect, it } from 'vitest';
import { sci, Throughput, timeOrder } from './timeOrder';

describe('時間のオーダー', () => {
  it('10 のべきの桁で表す', () => {
    expect(timeOrder(0.00004)).toBe('1µs 未満');
    expect(timeOrder(0.0004)).toBe('1µs'); // 0.4µs はいちばん近い桁が 1µs
    expect(timeOrder(0.012)).toBe('10µs');
    expect(timeOrder(0.2)).toBe('100µs');
    expect(timeOrder(0.4)).toBe('1ms');
    expect(timeOrder(8)).toBe('10ms');
    expect(timeOrder(120)).toBe('100ms');
    expect(timeOrder(2500)).toBe('1s');
    expect(timeOrder(2e7)).toBe('10^4s');
    expect(timeOrder(0)).toBe('—');
  });

  it('演算数の書き方', () => {
    expect(sci(512)).toBe('512');
    expect(sci(65_000_000)).toBe('6.5×10^7');
  });

  it('速さは実測からならす', () => {
    const t = new Throughput();
    t.update(1e6, 2); // 短すぎるので使わない
    expect(t.measured).toBe(false);
    t.update(1e6, 10); // 10⁵ 演算/ms
    expect(t.opsPerMs).toBeCloseTo(1e5);
    t.update(1e7, 10); // 10⁶ 演算/ms → 対数で 30% だけ寄せる
    expect(t.opsPerMs).toBeCloseTo(Math.pow(10, 5.3), -3);
  });
});
