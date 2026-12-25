// Ray-marched glass computer whose screen is a tank of liquid.

const VERT = "attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";

const CAMERA = 6.4; // distance from the point looked at
export const LEAN = 0.2; // how far the laptop lid leans back, radians

export const pitchOf = (laptop: boolean) => (laptop ? 0.3 : 0.1);
/** Half height of the picture at distance 1: the open laptop needs more room. */
export const focalOf = (laptop: boolean) => (laptop ? 0.32 : 0.262);
export const lookOf = (laptop: boolean) => (laptop ? -0.42 : -0.32);

/** Height of the middle of the screen in the picture, 0 (top) to 1 (bottom). */
export function screenMiddle(laptop: boolean): number {
  const pitch = pitchOf(laptop);
  const y = (laptop ? 0.95 * Math.cos(LEAN) - 0.95 : 0) - lookOf(laptop);
  const z = laptop ? -0.95 * Math.sin(LEAN) : 0;
  const up = y * Math.cos(pitch) - z * Math.sin(pitch);
  const toward = y * Math.sin(pitch) + z * Math.cos(pitch);
  return 0.5 - up / (CAMERA - toward) / focalOf(laptop) / 2;
}

const FRAG = `
precision highp float;
uniform vec2 res;
uniform float t, level, tilt, wave, yaw, pitch, laptop, look, focal;
uniform vec3 cSurf, cMid, cDeep, cGlow, cFloor, cSide;

const vec3 CASE = vec3(1.5, 0.95, 0.15);
const vec3 TANK = vec3(1.4, 0.85, 0.1);

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }

float box(vec3 p, vec3 b, float r) {
  vec3 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}
// Laptop: keyboard half. Desktop: neck and foot.
float stand(vec3 p) {
  if (laptop > 0.5) return box(p - vec3(0, -1.03, 0.94), vec3(1.5, 0.055, 0.92), 0.05);
  return min(box(p - vec3(0, -1.2, -0.16), vec3(0.17, 0.36, 0.05), 0.04),
             box(p - vec3(0, -1.53, 0.0), vec3(0.66, 0.035, 0.4), 0.03));
}
float shell(vec3 p) { return box(p, CASE, 0.13); }
vec3 shellNormal(vec3 p) {
  vec2 e = vec2(0.002, -0.002);
  return normalize(e.xyy * shell(p + e.xyy) + e.yyx * shell(p + e.yyx) + e.yxy * shell(p + e.yxy) + e.xxx * shell(p + e.xxx));
}
vec3 standNormal(vec3 p) {
  vec2 e = vec2(0.002, -0.002);
  return normalize(e.xyy * stand(p + e.xyy) + e.yyx * stand(p + e.yyx) + e.yxy * stand(p + e.yxy) + e.xxx * stand(p + e.xxx));
}

float surfaceAt(vec2 q) {
  float amp = 0.014 + 0.085 * wave;
  float w = sin(q.x * 3.1 + t * 1.7) * 0.6 + sin(q.x * 5.7 - t * 2.3 + q.y * 5.0) * 0.32 + sin(q.x * 9.5 + t * 3.1) * 0.12;
  return mix(-TANK.y - 0.03, TANK.y * 0.86, level) + tilt * q.x + amp * w;
}
float above(vec3 p) { return p.y - surfaceAt(p.xz); }

vec3 liquid(vec3 p, vec3 d, float len) {
  float depth = clamp((surfaceAt(p.xz) - p.y) / 1.5, 0.0, 1.0);
  vec3 c = mix(cMid * 1.12, cDeep, smoothstep(0.0, 1.0, depth));
  vec3 back = p + d * len;
  // Two sheets of drifting light at different depths
  vec2 a = p.xy * 1.5 + vec2(t * 0.07, -t * 0.11);
  float n = noise(a + 1.7 * noise(a * 1.6 + t * 0.15));
  c += cGlow * pow(smoothstep(0.42, 0.9, n), 2.0) * 0.5;
  vec2 b = back.xy * 2.6 + vec2(-t * 0.1, t * 0.06);
  float m = noise(b + 2.1 * noise(b * 1.3 - t * 0.2));
  c += cGlow * pow(1.0 - abs(m * 2.0 - 1.0), 7.0) * 0.36 * (1.0 - depth * 0.6);
  // Light pooled along the bottom glass
  c += cGlow * smoothstep(-0.62, -0.86, p.y) * (0.26 + 0.25 * noise(vec2(p.x * 5.0, t * 0.6)));
  return c;
}

vec3 bubbles(vec3 p) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 13; i++) {
    float k = float(i);
    float r1 = fract(sin(k * 12.9898) * 43758.5453), r2 = fract(sin(k * 78.233) * 24634.6345);
    float life = fract(t * (0.05 + 0.09 * r2) + r1);
    float x = (fract(k * 0.618) * 2.0 - 1.0) * 1.28 + 0.03 * sin(t * 1.8 + k);
    float top = surfaceAt(vec2(x, 0.0)) - 0.05;
    float y = mix(-0.84, top, life);
    if (top < -0.8) continue;
    float size = (0.016 + 0.034 * r1 * r1) * (0.6 + 0.4 * life);
    vec2 off = (p.xy - vec2(x, y)) / size;
    float q = length(off);
    if (q > 1.2) continue;
    float ring = smoothstep(1.0, 0.86, q) * (0.1 + 0.9 * smoothstep(0.5, 1.0, q));
    sum += (mix(cSurf, vec3(1.0), 0.4) * ring * 0.7 + smoothstep(0.42, 0.1, length(off - vec2(-0.35, 0.42)))) * smoothstep(0.0, 0.08, life);
  }
  return sum;
}

vec3 room(vec3 d) {
  vec3 c = mix(vec3(0.03), cFloor, smoothstep(0.1, -0.9, d.y) * 0.5);
  c += vec3(1.0, 0.95, 0.9) * smoothstep(0.45, 0.95, d.y) * 1.1;
  return c + cSide * smoothstep(0.7, 1.0, abs(d.x)) * 0.5;
}

void main() {
  vec2 uv = (gl_FragCoord.xy * 2.0 - res) / res.y;
  float px = focal * 2.0 / res.y;
  vec3 o = vec3(0.0, 0.0, ${CAMERA.toFixed(2)}), d = normalize(vec3(uv * focal, -1.0));
  mat2 rx = rot(pitch), ry = rot(yaw);
  // A monitor turns on its stand, so the stand and the desk keep still. A laptop turns as a whole.
  vec3 fo = o, fd = d;
  mat2 fx = laptop > 0.5 ? rx : rot(${pitchOf(false).toFixed(2)}), fy = laptop > 0.5 ? ry : rot(0.0);
  fo.yz = fx * fo.yz; fd.yz = fx * fd.yz;
  fo.xz = fy * fo.xz; fd.xz = fy * fd.xz;
  fo.y += look;
  o.yz = rx * o.yz; d.yz = rx * d.yz;
  o.xz = ry * o.xz; d.xz = ry * d.xz;
  o.y += look;
  float lit = 0.25 + 0.75 * level;
  vec3 spill = mix(cMid, cGlow, 0.25); // dimmed glow alone turns olive on black
  vec4 acc = vec4(0.0);

  // Desk: contact shadow and the light the tank throws on it
  float floorY = laptop > 0.5 ? -1.1 : -1.57;
  float tf = (floorY - fo.y) / fd.y;
  if (tf > 0.0) {
    vec3 g = fo + fd * tf - vec3(0, 0, laptop > 0.5 ? 0.9 : 0.1);
    float near = exp(-dot(g.xz * vec2(0.62, 0.85), g.xz * vec2(0.62, 0.85)) * 0.9);
    float fade = smoothstep(1.0, 0.72, abs(uv.y)) * smoothstep(res.x / res.y, res.x / res.y - 0.3, abs(uv.x));
    acc = vec4(spill * near * 0.4 * lit, near * 0.55) * fade;
  }

  float ts = 3.5, near = 1e3, at = 0.0;
  for (int i = 0; i < 44; i++) {
    float h = stand(fo + fd * ts);
    if (h / ts < near) { near = h / ts; at = ts; }
    if (h < 0.0015 || ts > 9.5) break;
    ts += h;
  }
  float cs = 1.0 - smoothstep(0.0, px, near - 0.0004);
  vec4 standCol = vec4(0.0);
  if (cs > 0.0) {
    vec3 p = fo + fd * at, n = standNormal(p);
    vec3 r = reflect(fd, n);
    vec3 c = vec3(0.05, 0.043, 0.042) + room(r) * (0.1 + 0.5 * pow(1.0 - max(0.0, dot(-fd, n)), 4.0));
    if (laptop > 0.5) {
      float z = p.z - 0.02;
      if (n.y > 0.9) {
        // Screen light on the deck, rippling like light under water
        float rip = noise(vec2(p.x * 4.0 + t * 0.5, z * 5.0 - t * 0.4));
        c += mix(cMid, cGlow, 0.35) * exp(-z * 1.7) * lit * (0.45 + 0.5 * rip);
        vec2 k = vec2((p.x + 1.32) / 2.64 * 13.0, (z - 0.26) / 0.92 * 5.0);
        if (k.x > 0.0 && k.x < 13.0 && k.y > 0.0 && k.y < 5.0) {
          vec2 cell = fract(k) - 0.5;
          if (k.y > 4.0 && k.x > 4.0 && k.x < 9.0) cell.x = (k.x - 6.5) / 5.0;
          float w = max(abs(cell.x), abs(cell.y));
          float key = smoothstep(0.46, 0.38, w);
          c = mix(c + spill * 0.42 * lit, c * 0.42 + 0.012, key);
          c += 0.05 * smoothstep(0.36, 0.4, w) * key * step(cell.y, 0.0);
        }
        vec2 pad = abs(vec2(p.x, z - 1.46)) - vec2(0.44, 0.2);
        float e = max(pad.x, pad.y);
        c += vec3(0.055) * smoothstep(0.012, 0.0, abs(e)) + vec3(0.012) * step(e, 0.0);
      }
    } else {
      c += spill * 0.36 * lit * exp(-max(0.0, p.y + 1.53) * 2.4) * max(0.0, n.y);
      c += spill * 0.3 * lit * smoothstep(-1.25, -0.95, p.y);
    }
    standCol = vec4(c, 1.0) * cs;
  }

  // Glass screen
  vec3 so = o, sd = d;
  if (laptop > 0.5) {
    mat2 lean = rot(-${LEAN.toFixed(2)});
    so.y += 0.95; so.yz = lean * so.yz; so.y -= 0.95;
    sd.yz = lean * sd.yz;
  }
  float tg = 3.5; near = 1e3; at = 0.0;
  for (int i = 0; i < 36; i++) {
    float h = shell(so + sd * tg);
    if (h / tg < near) { near = h / tg; at = tg; }
    if (h < 0.001 || tg > 9.5) break;
    tg += h;
  }
  float cg = 1.0 - smoothstep(0.0, px, near - 0.0003);
  vec4 glassCol = vec4(0.0);
  if (cg > 0.0) {
    vec3 p = so + sd * at, n = shellNormal(p);
    vec3 col = vec3(0.03, 0.02, 0.018);
    float alpha = 0.6;
    vec3 inD = refract(sd, n, 1.0 / 1.2);
    // Entry into the tank through its front pane
    vec3 q = p + inD * max(0.0, (p.z - TANK.z) / max(0.05, -inD.z));
    float edge = box(vec3(q.xy, 0.0), vec3(TANK.xy, 1.0), 0.09);
    float inside = smoothstep(px * 5.0, -px * 5.0, edge);
    if (inside > 0.0) {
      float len = min(0.45, TANK.z * 2.0 / max(0.05, -inD.z));
      vec3 back = q + inD * len;
      float f0 = above(q), f1 = above(back), soft = px * 6.0;
      vec3 air = vec3(0.045, 0.03, 0.028) + cMid * 0.14 * smoothstep(0.9, 0.0, f0);
      vec3 body = liquid(q, inD, len) + bubbles(q + inD * len * 0.4);
      // Top of the liquid, seen between the front and the back pane
      float across = clamp(f0 / max(0.001, f0 - f1), 0.0, 1.0);
      vec3 top = mix(cSurf, cMid * 1.5, across * 0.6) + vec3(0.25) * pow(noise(vec2(q.x * 4.0 + t, across * 2.0)), 3.0);
      float wetFront = smoothstep(soft, -soft, f0), wetBack = smoothstep(soft, -soft, f1);
      vec3 c = mix(mix(air, top, wetBack), body, wetFront);
      c += cSurf * 0.75 * smoothstep(0.022, 0.0, abs(f0));
      float vign = smoothstep(0.0, -0.16, edge);
      c *= 0.62 + 0.38 * vign;
      col = mix(col, c, inside);
      alpha = mix(alpha, mix(0.72, 1.0, max(wetFront, wetBack)), inside);
    }
    col += cGlow * 0.55 * lit * smoothstep(0.0, 0.05, edge) * smoothstep(0.12, 0.03, edge) * smoothstep(0.6, -0.9, p.y);
    float fres = 0.05 + 0.95 * pow(1.0 - max(0.0, dot(-sd, n)), 3.0);
    vec3 mirror = room(reflect(sd, n)) * fres * 1.3;
    // Window light sliding over the front as the computer turns
    float band = p.x * 0.8 + p.y * 0.62 + yaw * 1.6;
    float sheen = smoothstep(-0.62, -0.6, band) * smoothstep(-0.02, -0.36, band) * 0.13
                + smoothstep(0.1, 0.12, band) * smoothstep(0.26, 0.2, band) * 0.09;
    mirror += vec3(1.0, 0.96, 0.92) * sheen * smoothstep(0.85, 0.98, n.z) * smoothstep(-0.9, 0.8, p.y);
    float rim = 1.0 - smoothstep(0.2, 0.96, n.z);
    mirror += vec3(1.0, 0.95, 0.9) * rim * (0.12 + 0.75 * pow(max(0.0, dot(normalize(n.xy + 0.0001), vec2(-0.5, 0.86))), 2.0));
    col += mirror;
    alpha = clamp(max(alpha, max(mirror.r, rim * 0.8)), 0.0, 1.0);
    col = col / (1.0 + 0.15 * col);
    glassCol = vec4(col * alpha, alpha) * cg;
  }

  bool standFront = cs > 0.0 && ts < tg;
  vec4 far = standFront ? glassCol : standCol, close = standFront ? standCol : glassCol;
  acc = far + acc * (1.0 - far.a);
  acc = close + acc * (1.0 - close.a);
  gl_FragColor = clamp(acc, 0.0, 1.0);
}`;

const UNIFORMS = [
  "res", "t", "level", "tilt", "wave", "yaw", "pitch", "laptop", "look", "focal", "cSurf", "cMid", "cDeep", "cGlow",
  "cFloor", "cSide",
] as const;
export type Uniforms = Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>;

/** Compiles the program on a new or restored context. Null when the PC cannot run it. */
export function prepare(gl: WebGLRenderingContext): Uniforms | null {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) console.warn("[pc]", gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const slot = gl.getAttribLocation(program, "a");
  gl.enableVertexAttribArray(slot);
  gl.vertexAttribPointer(slot, 2, gl.FLOAT, false, 0, 0);
  const at = {} as Uniforms;
  for (const name of UNIFORMS) at[name] = gl.getUniformLocation(program, name);
  return at;
}
