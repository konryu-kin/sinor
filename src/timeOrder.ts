// 演算数から「かかる時間の桁（オーダー）」を見積もる。
//
// 1ミリ秒あたりに何演算できるかは端末によって違うので、実際の描画の
// 「CPU で計算した演算数 ÷ かかった時間」を毎回測って、ならした値を使う。

// まだ測っていないときの仮の速さ（1ミリ秒あたりの演算数）
const INITIAL_OPS_PER_MS = 1e5;

export class Throughput {
  opsPerMs = INITIAL_OPS_PER_MS;
  measured = false;

  // 描画1回分の結果で更新する。短すぎる描画は測定誤差が大きいので使わない
  update(cpuOps: number, ms: number) {
    if (ms < 4 || cpuOps < 1e4) return;
    const r = cpuOps / ms;
    // 桁の話なので、対数でならす（急に遅い描画が1回あっても大きく振れないように）
    this.opsPerMs = this.measured ? Math.exp(0.7 * Math.log(this.opsPerMs) + 0.3 * Math.log(r)) : r;
    this.measured = true;
  }
}

const SUP: Record<string, string> = { '-': '⁻', '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹' };
const sup = (n: number) => [...String(n)].map((c) => SUP[c] ?? c).join('');

// 6.5×10⁷ のような書き方。1000 未満はそのまま
export function sci(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return String(Math.round(n));
  const k = Math.floor(Math.log10(n));
  const m = n / Math.pow(10, k);
  return `${m.toFixed(1)}×10${sup(k)}`;
}

// 時間（ミリ秒）を、いちばん近い 10 のべきの桁で表す: 10ms、100µs、1s など
export function timeOrder(ms: number): string {
  if (!(ms > 0)) return '—';
  const k = Math.round(Math.log10(ms));
  if (k < -3) return '1µs 未満';
  if (k < 0) return `${Math.pow(10, k + 3)}µs`;
  if (k < 3) return `${Math.pow(10, k)}ms`;
  if (k < 6) return `${Math.pow(10, k - 3)}s`;
  return `10${sup(k - 3)}s`;
}
