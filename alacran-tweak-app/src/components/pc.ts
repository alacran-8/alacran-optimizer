// The user's computer as a glass tank: the liquid stands at the score. One canvas
// moves from page to page, so level, colour and motion carry over.
import { h } from "../dom";
import { onThemeChange, themePaint } from "../theme";
import { focalOf, LEAN, lookOf, pitchOf, prepare, screenMiddle, type Uniforms } from "./pc-gl";

export type Tone = "high" | "mid" | "low" | "ember";

const ASPECT = 1.22;
const YAW = -0.36;

// [surface, liquid near the top, liquid at the bottom, light inside]
const TONES: Record<Tone, number[]> = {
  high: [0.62, 1, 0.76, 0.07, 0.56, 0.31, 0.01, 0.17, 0.12, 0.42, 1, 0.55],
  mid: [1, 0.9, 0.56, 0.78, 0.45, 0.05, 0.27, 0.11, 0.01, 1, 0.8, 0.3],
  low: [1, 0.66, 0.58, 0.78, 0.13, 0.11, 0.25, 0.01, 0.03, 1, 0.42, 0.28],
  ember: [1, 0.8, 0.5, 0.86, 0.31, 0.06, 0.3, 0.04, 0.02, 1, 0.6, 0.2],
};

/** A theme colours the water, but a bad score stays red in all of them. */
const toneOf = (of: Tone) => (of === "low" ? null : themePaint().water) ?? TONES[of];

let canvas = newCanvas();
let gl: WebGLRenderingContext | null = null;
let at: Uniforms | null = null;
let ready = false;

let label: HTMLElement | null = null;
let laptop = false;
let source: () => number = () => 0;
let shown = 0;
let choppy = false;
let color = [...TONES.ember];
let goal = TONES.ember;
let tone: Tone = "ember";
let tilt = 0;
let speed = 0;
let stir = 0;
let yaw = YAW;
let nod = 0;
let pointer: [number, number] | null = null;
let moved = false;
let turning = false;

let raf = 0;
let last = 0;
let clock = 0;
let windowX = 0;
let windowV = 0;
let slow = 0;
let quality = 1;

function draw(): void {
  if (!ready) {
    ready = true;
    // Software rendering would eat the CPU this app is measuring.
    gl = canvas.getContext("webgl", {
      antialias: false,
      depth: false,
      preserveDrawingBuffer: true,
      failIfMajorPerformanceCaveat: true,
    });
    at = gl && prepare(gl);
    if (gl && !at) {
      // A canvas that gave out WebGL cannot draw in 2D, so the flat picture needs a new one.
      gl = null;
      const { width, height } = canvas;
      const flat = newCanvas();
      canvas.replaceWith(flat);
      canvas = flat;
      canvas.width = width;
      canvas.height = height;
    }
  }
  if (!gl) {
    drawFlat();
    return;
  }
  if (!at) return;
  const pitch = pitchOf(laptop) + nod;
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.uniform2f(at.res, canvas.width, canvas.height);
  gl.uniform1f(at.t, clock);
  gl.uniform1f(at.level, shown / 100);
  gl.uniform1f(at.tilt, tilt);
  gl.uniform1f(at.wave, Math.min(1, stir));
  gl.uniform1f(at.yaw, yaw);
  gl.uniform1f(at.pitch, pitch);
  gl.uniform1f(at.laptop, laptop ? 1 : 0);
  gl.uniform1f(at.look, lookOf(laptop));
  gl.uniform1f(at.focal, focalOf(laptop));
  const { room } = themePaint();
  gl.uniform3fv(at.cFloor, room.slice(0, 3));
  gl.uniform3fv(at.cSide, room.slice(3));
  gl.uniform3fv(at.cSurf, color.slice(0, 3));
  gl.uniform3fv(at.cMid, color.slice(3, 6));
  gl.uniform3fv(at.cDeep, color.slice(6, 9));
  gl.uniform3fv(at.cGlow, color.slice(9, 12));
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  if (label) {
    // The number turns with the glass it is printed on.
    const lean = laptop ? LEAN : 0;
    label.style.transform = `translate(-50%, -50%) perspective(900px) rotateX(${lean - pitch}rad) rotateY(${-yaw}rad)`;
  }
}

/** Flat picture for PCs without a usable GPU. */
function drawFlat(): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { width: w, height: H } = canvas;
  const rgb = (i: number) => `rgb(${color.slice(i, i + 3).map((c) => Math.round(c * 255)).join()})`;
  const mid = screenMiddle(laptop) * H;
  const [x, y, sw, sh] = [w * 0.14, mid - w * 0.23, w * 0.72, w * 0.46];
  ctx.clearRect(0, 0, w, H);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, sw, sh, w * 0.03);
  ctx.fillStyle = "#120c0a";
  ctx.fill();
  ctx.clip();
  const top = y + sh * (1 - (shown / 100) * 0.93);
  const fill = ctx.createLinearGradient(0, top, 0, y + sh);
  fill.addColorStop(0, rgb(3));
  fill.addColorStop(1, rgb(6));
  ctx.fillStyle = fill;
  ctx.fillRect(x, top, sw, sh);
  ctx.fillStyle = rgb(0);
  ctx.fillRect(x, top, sw, w * 0.005);
  ctx.restore();
  ctx.lineWidth = w * 0.008;
  ctx.strokeStyle = "rgba(255, 240, 230, 0.55)";
  ctx.stroke();
  ctx.fillStyle = "#3a2e29";
  if (laptop) ctx.fillRect(w * 0.08, y + sh + w * 0.01, w * 0.84, w * 0.03);
  else {
    ctx.fillRect(w * 0.46, y + sh, w * 0.08, w * 0.08);
    ctx.fillRect(w * 0.34, y + sh + w * 0.08, w * 0.32, w * 0.02);
  }
}

// Runs at about 30 frames a second and only while the window is in front, so it
// costs nothing during a game.
const mayMove = () => !document.hidden && (document.hasFocus() || turning); // it finishes its turn before it rests

function resize(): void {
  const width = canvas.parentElement?.offsetWidth || canvas.clientWidth || 440;
  const dpr = Math.max(1.35, Math.min(2, window.devicePixelRatio || 1)) * quality;
  const w = Math.round(width * dpr);
  if (canvas.width === w) return;
  canvas.width = w;
  canvas.height = Math.round(w / ASPECT);
}

const target = () => Math.max(0, Math.min(100, source()));

function tick(now: number): void {
  raf = 0;
  if (!canvas.isConnected || !mayMove()) {
    last = 0;
    return;
  }
  raf = requestAnimationFrame(tick);
  if (last && now - last < (turning ? 0 : 12)) return; // every frame of the display while it follows the pointer
  const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 30;
  // A GPU that cannot keep up gets fewer pixels instead of a stutter.
  slow = last && now - last > (quality > 0.7 ? 28 : 55) ? slow + 1 : Math.max(0, slow - 0.25);
  if (slow > 20 && quality > 0.5) {
    quality *= 0.75;
    slow = 0;
  }
  if (!last) windowX = window.screenX;
  last = now;
  clock += dt;
  // Dragging the window makes the liquid lag behind it.
  const v = (window.screenX - windowX) / dt;
  windowX = window.screenX;
  speed += (-tilt * 30 - speed * 1.5 + Math.max(-9, Math.min(9, (v - windowV) * 0.003)) * 12) * dt;
  windowV = v;
  tilt = Math.max(-0.35, Math.min(0.35, tilt + speed * dt));

  const to = target();
  const step = (to - shown) * (1 - Math.exp(-dt * 2.6));
  shown = Math.abs(to - shown) < 0.05 ? to : shown + step;
  const push = Math.min(1, Math.abs(step) * 0.5 + Math.abs(speed) * 0.5 + (choppy ? 0.4 : 0));
  stir += (push - stir) * (1 - Math.exp(-dt * (push > stir ? 8 : 1.1)));
  const ease = 1 - Math.exp(-dt * 3);
  color = color.map((c, i) => c + (goal[i] - c) * ease);
  follow(dt);
  resize();
  draw();
}

/** Turns the screen to face the pointer, measured from where the computer stands. A smaller yaw faces right. */
function follow(dt: number): void {
  // Until the pointer first moves it stands at an angle; once it has, it faces the pointer or straight ahead.
  let toYaw = moved ? 0 : YAW;
  let toNod = moved ? -pitchOf(laptop) * 0.6 : 0;
  if (pointer) {
    const box = canvas.getBoundingClientRect();
    const away = Math.max(1, box.width * 0.6);
    const x = pointer[0] - box.left - box.width / 2;
    const y = pointer[1] - box.top - box.height * screenMiddle(laptop);
    toYaw = -Math.max(-0.5, Math.min(0.5, Math.atan(x / away) * 0.6));
    toNod += Math.max(-0.18, Math.min(0.18, Math.atan(y / away) * 0.3));
  }
  const ease = 1 - Math.exp(-dt * 6);
  const turn = (toYaw - yaw) * ease;
  yaw += turn;
  tilt = Math.max(-0.35, Math.min(0.35, tilt + turn * 0.6)); // the liquid stays behind while the screen turns, then swings back
  nod += (toNod - nod) * ease;
  turning = Math.abs(toYaw - yaw) + Math.abs(toNod - nod) > 0.004;
}

function wake(): void {
  if (!raf) raf = requestAnimationFrame(tick);
}
window.addEventListener("focus", wake);
document.addEventListener("visibilitychange", wake);
window.addEventListener("pointermove", (e) => {
  pointer = [e.clientX, e.clientY];
  moved = true;
});
const rest = () => {
  if (!pointer) return;
  pointer = null;
  turning = true;
  wake();
};
document.documentElement.addEventListener("pointerleave", rest);
window.addEventListener("blur", rest);

onThemeChange(() => {
  goal = toneOf(tone);
  if (!mayMove()) color = [...goal];
  if (!canvas.isConnected) return;
  draw();
  wake();
});

function newCanvas(): HTMLCanvasElement {
  const el = document.createElement("canvas");
  el.setAttribute("aria-hidden", "true");
  el.addEventListener("click", () => {
    speed += speed < 0 ? -1.5 : 1.5;
    stir = 1;
  });
  el.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    at = null;
  });
  el.addEventListener("webglcontextrestored", () => {
    at = gl && prepare(gl);
    draw();
  });
  return el;
}

/** The computer as it stands now, drawn `width` pixels wide, and where the middle of its screen is. */
export function pcPicture(width: number): { image: HTMLCanvasElement; screenMiddle: number } {
  const old = canvas.width;
  const size = (w: number) => {
    canvas.width = w;
    canvas.height = Math.round(w / ASPECT);
    draw();
  };
  const pose = [yaw, nod];
  [yaw, nod] = [YAW, 0]; // the card always shows it from the same side
  shown = target();
  size(width);
  const image = document.createElement("canvas");
  image.width = canvas.width;
  image.height = canvas.height;
  image.getContext("2d")?.drawImage(canvas, 0, 0);
  [yaw, nod] = pose;
  size(old);
  return { image, screenMiddle: screenMiddle(laptop) };
}

export interface PcView {
  el: HTMLElement;
  /** Level 0..100; a function is asked again on every frame. `waving` keeps the surface choppy until the next call. */
  set(value: number | (() => number), tone: Tone, waving?: boolean): void;
}

/** Puts the computer into a new element. `text` is shown on its screen. */
export function pcView(isLaptop: boolean, text: HTMLElement | null, size = ""): PcView {
  laptop = isLaptop;
  label = text;
  text?.classList.add("pc-label");
  if (text) text.style.top = `${screenMiddle(isLaptop) * 100}%`;
  const el = h("div", `pc ${size}`, canvas, text);
  return {
    el,
    set(value, next, waving = false) {
      source = typeof value === "number" ? () => value : value;
      tone = next;
      goal = toneOf(tone);
      choppy = waving;
      if (!mayMove()) {
        shown = target();
        color = [...goal];
        stir = 0;
      }
      resize();
      draw();
      wake();
    },
  };
}
