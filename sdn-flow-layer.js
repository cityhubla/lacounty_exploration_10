/**
 * SdnFlowLayer — Tapered static lines along the LA County storm drain network.
 * Implements the MapLibre GL JS v4 CustomLayerInterface.
 *
 * Each segment is rendered as a tapered quad: a near-zero-width tip at the
 * upstream end growing to `maxWidth` device pixels at the downstream end.
 * Overlapping segments at confluences naturally accumulate opacity, giving
 * the visual impression of channel hierarchy without explicit ordering data.
 *
 * PROJECTION LIMITATION
 *   Mercator projection only.
 *
 * DISCLAIMER
 *   Directional illustration only.
 */
class SdnFlowLayer {
  constructor() {
    this.id            = "sdn-flow";
    this.type          = "custom";
    this.renderingMode = "2d";

    this.maxWidth = 5; // base width in device pixels at the downstream end

    this._segments  = null;
    this._segCount  = 0;
    this._map       = null;
    this._vbuf      = null;
    this._bufData   = null;
    this._vertCount = 0;
    this._dirty     = false;
    this._ready     = false;
  }

  onAdd(map, gl) {
    this._map = map;

    // Each segment is two triangles forming a tapered quad.
    // a_pos: endpoint in Mercator; a_dir: segment vector (Mercator, unnorm);
    // a_side: −1/+1; a_t: 0=tip (upstream), 1=base (downstream).
    // Screen-space perpendicular is computed from two projected points so the
    // width stays in device pixels regardless of map rotation or zoom.
    const vert = `
      precision highp float;
      attribute vec2  a_pos;
      attribute vec2  a_dir;
      attribute float a_side;
      attribute float a_t;
      uniform mat4    u_matrix;
      uniform vec2    u_resolution;
      uniform float   u_maxWidth;
      varying float   v_t;
      void main() {
        vec2 d    = length(a_dir) > 1e-9 ? normalize(a_dir) : vec2(1.0, 0.0);
        vec4 p0   = u_matrix * vec4(a_pos, 0.0, 1.0);
        vec4 p1   = u_matrix * vec4(a_pos + d * 0.0001, 0.0, 1.0);
        vec2 ndc0 = p0.xy / p0.w;
        vec2 diff = (p1.xy / p1.w - ndc0) * u_resolution * 0.5;
        vec2 d_px = length(diff) > 1e-6 ? normalize(diff) : vec2(1.0, 0.0);
        vec2 perp = vec2(-d_px.y, d_px.x) / (u_resolution * 0.5);
        gl_Position = vec4(ndc0 + perp * a_side * a_t * u_maxWidth * 0.5,
                           p0.z / p0.w, 1.0);
        v_t = a_t;
      }`;

    // Fade in quickly from the tip so the triangle apex blends smoothly.
    const frag = `
      precision mediump float;
      uniform vec4  u_color;
      varying float v_t;
      void main() {
        float a = smoothstep(0.0, 0.3, v_t) * u_color.a;
        gl_FragColor = vec4(u_color.rgb, a);
      }`;

    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
        console.error("[SdnFlowLayer] shader error:", gl.getShaderInfoLog(s));
      return s;
    };

    this._prog = gl.createProgram();
    gl.attachShader(this._prog, compile(gl.VERTEX_SHADER, vert));
    gl.attachShader(this._prog, compile(gl.FRAGMENT_SHADER, frag));
    gl.linkProgram(this._prog);
    if (!gl.getProgramParameter(this._prog, gl.LINK_STATUS)) {
      console.error("[SdnFlowLayer] link error:", gl.getProgramInfoLog(this._prog));
      return;
    }

    this._aPos  = gl.getAttribLocation(this._prog, "a_pos");
    this._aDir  = gl.getAttribLocation(this._prog, "a_dir");
    this._aSide = gl.getAttribLocation(this._prog, "a_side");
    this._aT    = gl.getAttribLocation(this._prog, "a_t");
    this._uMat  = gl.getUniformLocation(this._prog, "u_matrix");
    this._uRes  = gl.getUniformLocation(this._prog, "u_resolution");
    this._uMaxW = gl.getUniformLocation(this._prog, "u_maxWidth");
    this._uCol  = gl.getUniformLocation(this._prog, "u_color");
    this._vbuf  = gl.createBuffer();
    this._ready = true;
  }

  // GeoJSON path kept for backward compatibility
  updateSegments(features) {
    const pts = [];
    for (const f of features) {
      if (!f.geometry || f.geometry.type !== "LineString") continue;
      const c = f.geometry.coordinates;
      for (let i = 0; i < c.length - 1; i++) {
        const p0 = c[i], p1 = c[i + 1];
        if (!p0 || !p1 || p0[0] == null || p0[1] == null || p1[0] == null || p1[1] == null) continue;
        const a = maplibregl.MercatorCoordinate.fromLngLat(p0);
        const b = maplibregl.MercatorCoordinate.fromLngLat(p1);
        pts.push(a.x, a.y, b.x, b.y);
      }
    }
    this.setSegments(pts);
  }

  // Primary path: flat [x0,y0,x1,y1,...] array already in Mercator [0,1]
  setSegments(pts) {
    if (!pts.length) return;
    this._segments = new Float32Array(pts);
    this._segCount = pts.length / 4;
    this._buildMesh();
    if (this._map) this._map.triggerRepaint();
  }

  _buildMesh() {
    const seg = this._segments;
    // 6 vertices × 6 floats (x, y, dx, dy, side, t) per segment
    const buf = new Float32Array(this._segCount * 36);
    let   i   = 0;

    for (let s = 0; s < this._segCount; s++) {
      const b  = s * 4;
      const x0 = seg[b], y0 = seg[b + 1], x1 = seg[b + 2], y1 = seg[b + 3];
      const dx = x1 - x0, dy = y1 - y0;

      // Triangle 1: tipLeft, tipRight, baseLeft
      buf[i++]=x0; buf[i++]=y0; buf[i++]=dx; buf[i++]=dy; buf[i++]=-1; buf[i++]=0;
      buf[i++]=x0; buf[i++]=y0; buf[i++]=dx; buf[i++]=dy; buf[i++]= 1; buf[i++]=0;
      buf[i++]=x1; buf[i++]=y1; buf[i++]=dx; buf[i++]=dy; buf[i++]=-1; buf[i++]=1;
      // Triangle 2: tipRight, baseLeft, baseRight
      buf[i++]=x0; buf[i++]=y0; buf[i++]=dx; buf[i++]=dy; buf[i++]= 1; buf[i++]=0;
      buf[i++]=x1; buf[i++]=y1; buf[i++]=dx; buf[i++]=dy; buf[i++]=-1; buf[i++]=1;
      buf[i++]=x1; buf[i++]=y1; buf[i++]=dx; buf[i++]=dy; buf[i++]= 1; buf[i++]=1;
    }

    this._bufData   = buf;
    this._vertCount = this._segCount * 6;
    this._dirty     = true;
  }

  render(gl, options) {
    if (!this._ready || !this._segCount) return;

    const matrix = options?.defaultProjectionData?.mainMatrix ?? options?.mainMatrix ?? options;
    if (!matrix) return;

    gl.useProgram(this._prog);
    if (gl.bindVertexArray) gl.bindVertexArray(null);

    gl.bindBuffer(gl.ARRAY_BUFFER, this._vbuf);
    if (this._dirty) {
      gl.bufferData(gl.ARRAY_BUFFER, this._bufData, gl.STATIC_DRAW);
      this._dirty = false;
    }

    const stride = 24; // 6 floats × 4 bytes
    gl.enableVertexAttribArray(this._aPos);
    gl.vertexAttribPointer(this._aPos,  2, gl.FLOAT, false, stride,  0);
    gl.enableVertexAttribArray(this._aDir);
    gl.vertexAttribPointer(this._aDir,  2, gl.FLOAT, false, stride,  8);
    gl.enableVertexAttribArray(this._aSide);
    gl.vertexAttribPointer(this._aSide, 1, gl.FLOAT, false, stride, 16);
    gl.enableVertexAttribArray(this._aT);
    gl.vertexAttribPointer(this._aT,    1, gl.FLOAT, false, stride, 20);

    const canvas = this._map.getCanvas();
    const dpr    = window.devicePixelRatio || 1;
    gl.uniformMatrix4fv(this._uMat, false, matrix);
    gl.uniform2f(this._uRes, canvas.width, canvas.height);
    gl.uniform1f(this._uMaxW, this.maxWidth * dpr);
    gl.uniform4f(this._uCol, 0.082, 0.549, 0.753, 0.70); // #158cc0 @ 70%

    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    gl.drawArrays(gl.TRIANGLES, 0, this._vertCount);

    gl.disableVertexAttribArray(this._aPos);
    gl.disableVertexAttribArray(this._aDir);
    gl.disableVertexAttribArray(this._aSide);
    gl.disableVertexAttribArray(this._aT);
    // No triggerRepaint — static rendering, redrawn only on camera move
  }

  onRemove(_map, gl) {
    gl.deleteBuffer(this._vbuf);
    gl.deleteProgram(this._prog);
    this._ready = false;
  }
}
