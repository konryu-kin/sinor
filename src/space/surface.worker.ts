// 陽関数曲面（z = f(x, y) 等）のメッシュ再計算を別スレッドで行う Web Worker。
// メインスレッドから source / range / t / resolution を受け取り、計算済みの型付き配列を Transferable で返す。

import { clock } from '../engine/compiler';
import { buildProgram, type Program } from '../engine/program';
import type { ProgramSource } from '../renderProtocol';
import { surfaceMesh, type Mesh } from './geometry';

export interface SurfaceWorkerRequest {
  id: number;
  sourceKey: string;
  source?: ProgramSource;
  range: number;
  t: number;
  clip: boolean;
  resolution: number;
}

export interface SurfaceMeshResult {
  rowId: string;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

export interface SurfaceWorkerReply {
  id: number;
  meshes: SurfaceMeshResult[];
  errors: [string, string][];
}

let cachedKey = '';
let cachedProgram: Program | null = null;

self.addEventListener('message', (e: MessageEvent<SurfaceWorkerRequest>) => {
  const req = e.data;
  try {
    if (req.source && req.sourceKey !== cachedKey) {
      cachedProgram = buildProgram(req.source.files, req.source.active, req.source.options);
      cachedKey = req.sourceKey;
    }
    const program = cachedProgram;
    if (!program) {
      (self as unknown as Worker).postMessage({ id: req.id, meshes: [], errors: [] } satisfies SurfaceWorkerReply);
      return;
    }
    clock.t = req.t;
    const span = req.clip ? 1 : 10;
    const meshes: SurfaceMeshResult[] = [];
    const errors: [string, string][] = [];
    const transfer: Transferable[] = [];
    for (const plot of program.plots) {
      if (plot.kind !== 'surface') continue;
      try {
        const m: Mesh = surfaceMesh(plot.fn, req.range, req.resolution, plot.axis ?? 'z', span);
        // subarray の場合も独立したバッファにして安全に transfer する
        const positions = m.positions.slice();
        const normals = m.normals.slice();
        const indices = m.indices.slice();
        meshes.push({ rowId: plot.rowId, positions, normals, indices });
        transfer.push(positions.buffer, normals.buffer, indices.buffer);
      } catch (err) {
        errors.push([
          plot.rowId,
          err instanceof RangeError ? '再帰が深すぎます' : err instanceof Error ? err.message : String(err),
        ]);
      }
    }
    (self as unknown as Worker).postMessage({ id: req.id, meshes, errors } satisfies SurfaceWorkerReply, transfer);
  } catch (err) {
    (self as unknown as Worker).postMessage({
      id: req.id,
      meshes: [],
      errors: [['', err instanceof Error ? err.message : String(err)]],
    } satisfies SurfaceWorkerReply);
  }
});
