// WebGL2 でシェーダーを動かし、色マッピングを描く。
// 描いた結果は 2D の Canvas に drawImage で貼り付ける。Web Worker の中でも動く（OffscreenCanvas）。

export interface GpuFrame {
  width: number; // デバイスピクセル
  height: number;
  cx: number;
  cy: number;
  scale: number; // デバイスピクセルあたり
  t: number;
  bg: [number, number, number];
}

const VERTEX = `#version 300 es
in vec2 pos;
void main() { gl_Position = vec4(pos, 0.0, 1.0); }
`;

export class ShaderRenderer {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  private gl: WebGL2RenderingContext | null;
  private source: string | null = null;
  private prog: WebGLProgram | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};

  constructor() {
    this.canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
    this.gl = this.canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false }) as WebGL2RenderingContext | null;
    if (this.gl) {
      const gl = this.gl;
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    }
  }

  get available(): boolean {
    return this.gl !== null;
  }

  // シェーダーを描く。失敗したらエラーメッセージを投げる
  draw(source: string, f: GpuFrame): HTMLCanvasElement | OffscreenCanvas {
    const gl = this.gl;
    if (!gl) throw new Error('このブラウザは WebGL2 に対応していません');
    if (source !== this.source) this.compile(source);
    if (this.canvas.width !== f.width || this.canvas.height !== f.height) {
      this.canvas.width = f.width;
      this.canvas.height = f.height;
    }
    gl.viewport(0, 0, f.width, f.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.uniform2f(this.uniforms.u_center, f.cx, f.cy);
    gl.uniform1f(this.uniforms.u_scale, f.scale);
    gl.uniform2f(this.uniforms.u_size, f.width, f.height);
    gl.uniform1f(this.uniforms.u_t, f.t);
    gl.uniform3f(this.uniforms.u_bg, f.bg[0], f.bg[1], f.bg[2]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return this.canvas;
  }

  private compile(source: string) {
    const gl = this.gl!;
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error(`シェーダーのコンパイルに失敗しました: ${log}`);
      }
      return s;
    };
    const vs = shader(gl.VERTEX_SHADER, VERTEX);
    const fs = shader(gl.FRAGMENT_SHADER, source);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`シェーダーのリンクに失敗しました: ${gl.getProgramInfoLog(prog)}`);
    }
    if (this.prog) gl.deleteProgram(this.prog);
    this.prog = prog;
    this.source = source;
    const loc = gl.getAttribLocation(prog, 'pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    for (const u of ['u_center', 'u_scale', 'u_size', 'u_t', 'u_bg']) this.uniforms[u] = gl.getUniformLocation(prog, u);
  }
}
