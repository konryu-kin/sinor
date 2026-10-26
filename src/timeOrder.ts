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

// 6.5×10^7 のような書き方。1000 未満はそのまま。
// 上付きの数字（10⁷）は小さくて読みにくいので ^ で書く
export function sci(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return String(Math.round(n));
  const k = Math.floor(Math.log10(n));
  const m = n / Math.pow(10, k);
  return `${m.toFixed(1)}×10^${k}`;
}

// 時間（ミリ秒）を、いちばん近い 10 のべきの桁で表す: 10ms、100µs、1s など
export function timeOrder(ms: number): string {
  if (!(ms > 0)) return '—';
  const k = Math.round(Math.log10(ms));
  if (k < -3) return '1µs 未満';
  if (k < 0) return `${Math.pow(10, k + 3)}µs`;
  if (k < 3) return `${Math.pow(10, k)}ms`;
  if (k < 6) return `${Math.pow(10, k - 3)}s`;
  return `10^${k - 3}s`;
}

// 回数を 48.2k のように短く表示する
export function compact(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'G';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}
