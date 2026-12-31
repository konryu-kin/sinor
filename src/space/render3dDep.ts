// 3D タブの出力をオフスクリーン WebGL2 で透過レンダリングし、2D タブから tab3d(x, y) として参照できる SamplerBuffer に変換する。

import type { TabDep } from '../engine/program';
import { makeCanvas, prepareTextures } from '../engine/renderer';
import type { SamplerBuffer } from '../engine/samplers';
import { DEFAULT_VIEW_3D, type View3D } from './geometry';
import { SpaceRenderer, type RGB, type Theme } from './renderer3d';
import { buildScene, evalCameraOverride } from './scene';

const rgb = (hex: string): RGB => [
  parseInt(hex.slice(1, 3), 16) / 255,
  parseInt(hex.slice(3, 5), 16) / 255,
  parseInt(hex.slice(5, 7), 16) / 255,
];
const LIGHT: Theme = { background: rgb('#fcfcfc'), frame: rgb('#6b6e73') };
const DARK: Theme = { background: rgb('#242936'), frame: rgb('#8a9199') };

let sharedRenderer: SpaceRenderer | null = null;
let sharedCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;

export function render3dTabDep(
  dep: TabDep,
  width: number,
  height: number,
  fallbackView3d: View3D = DEFAULT_VIEW_3D,
  t: number,
  dark: boolean,
): SamplerBuffer | null {
  if (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined') return null;
  try {
    if (!sharedCanvas) sharedCanvas = makeCanvas(width, height);
    if (sharedCanvas.width !== width || sharedCanvas.height !== height) {
      sharedCanvas.width = width;
      sharedCanvas.height = height;
    }
    sharedRenderer ??= new SpaceRenderer(sharedCanvas);
    const v3 = dep.view3d ?? fallbackView3d;
    const override = evalCameraOverride(dep.program, t);
    const effRange = override?.range ?? v3.range;
    const { scene } = buildScene(dep.program, { range: effRange, t, clip: v3.clip, resolution: v3.surfaceRes });
    sharedRenderer.setScene(scene);
    const textures =
      dep.program.tabDeps.length > 0 || dep.program.externalSamplers.size > 0
        ? prepareTextures(dep.program, { step: 1, dark, mode: 'gpu', dpr: 1, t })
        : undefined;
    sharedRenderer.draw(v3, dark ? DARK : LIGHT, true, override, t, textures, v3.rayQuality ?? 1);

    const gl = sharedCanvas.getContext('webgl2') as WebGL2RenderingContext | null;
    if (!gl) return null;
    const raw = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    // WebGL の readPixels は下端が y=0 なので、画像座標（上端が y=0）に上下反転する
    const data = new Uint8ClampedArray(width * height * 4);
    const rowBytes = width * 4;
    for (let y = 0; y < height; y++) {
      const srcOff = (height - 1 - y) * rowBytes;
      data.set(raw.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
    }
    // 2D ワールド座標上で固定サイズ（横 [-range, range]、縦は縦横比維持）に配置する
    const halfX = v3.range;
    const halfY = v3.range * (height / Math.max(1, width));
    return {
      kind: 'rgba2d',
      width,
      height,
      data,
      xMin: -halfX,
      xMax: halfX,
      yMin: -halfY,
      yMax: halfY,
      version: ++dep.version,
    };
  } catch {
    return null;
  }
}
