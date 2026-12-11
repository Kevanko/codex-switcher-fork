import { useEffect, useRef } from "react";

// Warping grid background. Grid vertices are pulled toward the cursor (gravity
// well); the pull eases in/out smoothly with `intensity` (no abrupt snap when the
// pointer enters/leaves), the centre gently wobbles so the grid never freezes
// while idle, and edges twinkle + brighten toward the accent near the cursor.

const CELL = 28; // grid cell size (px)
const SIGMA = 240; // soft falloff width (px) — no hard edge
const FALLOFF = 2.0; // >1 keeps the centre punchy and the outer grid gentle
const STRENGTH = 0.92; // max fraction a vertex collapses toward the cursor
const SWIRL = 0.85; // vortex twist (radians-ish), peaks mid-field
const EASE = 0.16; // per-vertex smoothing (gooey)
const INTENSITY_EASE = 0.05; // smooth fade of the whole effect in / out
const WOBBLE = 4; // idle wobble radius (px) so it never sits perfectly still
const WOBBLE_SPEED = 0.0006; // idle wobble speed
// Endless "suck-in" without winding the connected grid into a knot:
//   • the funnel breathes — its depth pulses so it keeps re-narrowing inward;
//   • rings of glow stream continuously toward the cursor.
const PUMP = 0.18; // funnel-depth breathing — the looping inward pull
const PUMP_SPEED = 0.0023; // breathing speed
const FLOW_WAVE = 150; // px between successive inward-streaming glow rings
const FLOW_SPEED = 0.004; // how fast the glow rings collapse toward the cursor
const FLOW_GLOW = 0.5; // glow-ring contrast (0..1)
const FLOW_K = (Math.PI * 2) / FLOW_WAVE; // spatial frequency of the rings
const TRAIL_DECAY = 0.965; // per-frame brightness decay once cursor moves on (~1.3s afterglow)
const EDGE = 3; // treat the cursor as "leaving" within this many px of any edge
const MARGIN = CELL * 4; // overscan so warped edges never reveal a boundary

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex.trim());
  return m
    ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)]
    : [59, 130, 246];
}

export function GravityGrid({ theme, accent }: { theme: string; accent: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const appearance = useRef({ theme, accent });
  const repaint = useRef<(() => void) | null>(null);
  useEffect(() => {
    appearance.current = { theme, accent };
    repaint.current?.();
  }, [theme, accent]);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reduce = motion.matches;
    let baseAlpha = 0;
    const ALPHA_BUCKETS = 24;
    const COLOR_BUCKETS = 10;
    const NUM_BUCKETS = ALPHA_BUCKETS * COLOR_BUCKETS;
    const heads = new Int32Array(NUM_BUCKETS);
    const styles: string[] = [];
    let starts = new Int32Array(0), ends = new Int32Array(0), links = new Int32Array(0);
    const updateStyles = () => {
      const light = appearance.current.theme === "light";
      baseAlpha = light ? 0.05 : 0.055;
      const line = light ? [38, 52, 74] : [140, 154, 176];
      const accentColor = hexToRgb(appearance.current.accent);
      for (let key = 0; key < NUM_BUCKETS; key++) {
        const mix = Math.floor(key / ALPHA_BUCKETS) / (COLOR_BUCKETS - 1);
        const alpha = (key % ALPHA_BUCKETS + 0.5) / ALPHA_BUCKETS * 0.6;
        const [r, g, b] = line.map((channel, i) => Math.round(channel + (accentColor[i] - channel) * mix));
        styles[key] = `rgba(${r},${g},${b},${alpha})`;
      }
    };
    updateStyles();
    let cols = 0, rows = 0, W = 0, H = 0;
    let topH = 56; // bottom of the draggable topbar — a dead zone for the effect
    let ox = new Float32Array(0), oy = new Float32Array(0);
    let cx = new Float32Array(0), cy = new Float32Array(0);
    let ph = new Float32Array(0), br = new Float32Array(0);
    const mouse = { x: W / 2, y: H / 2 };
    let active = false; // pointer present & inside
    let intensity = 0; // eased 0..1
    let raf = 0;
    let running = false; // is the RAF loop currently scheduled?

    const build = () => {
      W = window.innerWidth; H = window.innerHeight;
      topH = Math.round(document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 56);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      cols = Math.ceil((W + 2 * MARGIN) / CELL) + 1;
      rows = Math.ceil((H + 2 * MARGIN) / CELL) + 1;
      const n = cols * rows;
      starts = new Int32Array(n * 2);
      ends = new Int32Array(n * 2);
      links = new Int32Array(n * 2);
      if (!active && intensity === 0) { mouse.x = W / 2; mouse.y = H / 2; }
      ox = new Float32Array(n); oy = new Float32Array(n);
      cx = new Float32Array(n); cy = new Float32Array(n);
      ph = new Float32Array(n); br = new Float32Array(n);
      for (let r = 0, i = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++, i++) {
          ox[i] = -MARGIN + c * CELL; oy[i] = -MARGIN + r * CELL;
          cx[i] = ox[i]; cy[i] = oy[i];
          ph[i] = Math.random() * Math.PI * 2;
        }
      }
    };

    const FRAME_MS = 15; // ~60 fps; the idle sleep below is the real saving
    const IDLE_MS = 1200;
    let lastFrame = 0;
    let lastMove = 0;

    const draw = (t: number) => {
      if (running && t - lastFrame < FRAME_MS) { raf = requestAnimationFrame(draw); return; }
      lastFrame = t;
      if (active && t - lastMove > IDLE_MS) active = false;
      intensity += ((active ? 1 : 0) - intensity) * INTENSITY_EASE;
      // Idle wobble so the funnel keeps gently moving when the cursor is still.
      const mx = mouse.x + Math.cos(t * WOBBLE_SPEED) * WOBBLE * intensity;
      const my = mouse.y + Math.sin(t * WOBBLE_SPEED) * WOBBLE * intensity;
      // Funnel breathing (geometry keeps re-narrowing) + inward-marching glow
      // phase. Both loop forever, neither winds the connected grid into a knot.
      const pump = 1 + PUMP * Math.sin(t * PUMP_SPEED) * intensity;
      const flow = t * FLOW_SPEED;

      ctx.clearRect(0, 0, W, H);
      const s2 = SIGMA * SIGMA;
      let maxBr = 0; // brightest edge this frame — drives idle-sleep detection
      for (let i = 0; i < ox.length; i++) {
        const dx = mx - ox[i], dy = my - oy[i];
        const r2 = dx * dx + dy * dy;
        const f = 1 / (1 + r2 / s2);
        const k = Math.pow(f, FALLOFF) * STRENGTH * intensity * pump; // breathes in/out
        const rx = dx * k, ry = dy * k;
        const ang = f * (1 - f) * SWIRL * intensity; // gentle static curl (no wind-up)
        const cs = Math.cos(ang), sn = Math.sin(ang);
        const tx = ox[i] + rx * cs - ry * sn;
        const ty = oy[i] + rx * sn + ry * cs;
        cx[i] += (tx - cx[i]) * EASE;
        cy[i] += (ty - cy[i]) * EASE;
        // Afterglow + an inward-streaming glow ring (bright band that contracts
        // toward the cursor over time) — this is what reads as "endlessly sucked in".
        const ring = 0.5 + 0.5 * Math.sin(Math.sqrt(r2) * FLOW_K + flow);
        const target = f * intensity * (1 - FLOW_GLOW + FLOW_GLOW * ring);
        br[i] = target > br[i] ? target : br[i] * TRAIL_DECAY;
        if (br[i] > maxBr) maxBr = br[i];
      }
      ctx.lineWidth = 1;
      // Collect every segment into its colour+alpha bucket...
      heads.fill(-1);
      let segment = 0;
      const addSeg = (a: number, b: number) => {
        const prox = (br[a] + br[b]) * 0.5;
        const m = prox * prox; // color mix stays tight around the actual cursor
        const tw = reduce ? 0.5 : 0.5 + 0.5 * Math.sin(t * 0.0011 + ph[a] + ph[b]);
        // Glow uses `prox` linearly (not squared) so the decaying afterglow trail
        // stays visibly brighter for longer instead of vanishing almost instantly.
        const alpha = Math.min(0.6, baseAlpha + tw * 0.05 + prox * 0.55);
        let ai = (alpha / 0.6 * ALPHA_BUCKETS) | 0;
        if (ai >= ALPHA_BUCKETS) ai = ALPHA_BUCKETS - 1;
        let mi = (m * (COLOR_BUCKETS - 1) + 0.5) | 0;
        if (mi >= COLOR_BUCKETS) mi = COLOR_BUCKETS - 1;
        const key = mi * ALPHA_BUCKETS + ai;
        starts[segment] = a;
        ends[segment] = b;
        links[segment] = heads[key];
        heads[key] = segment++;
      };
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          if (c < cols - 1) addSeg(i, i + 1);
          if (r < rows - 1) addSeg(i, i + cols);
        }
      }
      // ...then stroke each non-empty bucket once with its representative style.
      for (let key = 0; key < NUM_BUCKETS; key++) {
        if (heads[key] < 0) continue;
        ctx.beginPath();
        for (let edge = heads[key]; edge >= 0; edge = links[edge]) {
          const a = starts[edge], b = ends[edge];
          ctx.moveTo(cx[a], cy[a]);
          ctx.lineTo(cx[b], cy[b]);
        }
        ctx.strokeStyle = styles[key];
        ctx.stroke();
      }
      // Stop looping once the scene has fully settled (no cursor, intensity and
      // afterglow both faded to nothing) or the window is hidden — this is what
      // kills the idle/background CPU cost. onMove / visibility wake it back up.
      const settled = !active && intensity < 0.001 && maxBr < 0.001;
      if (reduce || settled || document.hidden) {
        running = false;
        raf = 0;
        return;
      }
      raf = requestAnimationFrame(draw);
    };

    // Wake (or keep) the loop running. No-op if already scheduled or hidden.
    const schedule = () => {
      if (running || reduce || document.hidden) return;
      running = true;
      raf = requestAnimationFrame(draw);
    };
    const stop = () => {
      running = false;
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
    };

    // Active only while the pointer is well inside the window — moving toward any
    // edge starts the smooth relax even if the leave event is swallowed by the
    // draggable topbar.
    const onMove = (e: MouseEvent) => {
      if (reduce) return;
      mouse.x = e.clientX; mouse.y = e.clientY;
      lastMove = performance.now();
      // The draggable topbar is a dead zone: hovering it counts as "cursor gone"
      // (no warp), same as leaving the window. Edges also relax the effect.
      active =
        e.clientX > EDGE && e.clientX < window.innerWidth - EDGE &&
        e.clientY > topH && e.clientY < window.innerHeight - EDGE;
      schedule(); // wake the loop if it had settled to sleep
    };
    const onLeave = () => { active = false; };
    const onOut = (e: MouseEvent) => { if (!e.relatedTarget) active = false; };
    const onResize = () => { build(); if (reduce) draw(0); else schedule(); };
    // Minimised / background / other-tab: pause entirely (the real CPU win).
    const onVisibility = () => { if (document.hidden) stop(); else schedule(); };

    const onMotion = () => {
      reduce = motion.matches;
      if (reduce) {
        stop();
        active = false;
        intensity = 0;
        cx.set(ox); cy.set(oy); br.fill(0);
        draw(performance.now());
      }
    };
    repaint.current = () => {
      updateStyles();
      if (!running && !document.hidden) draw(performance.now());
    };
    build();
    if (reduce) draw(0); else schedule();
    motion.addEventListener("change", onMotion);
    window.addEventListener("mousemove", onMove, { passive: true });
    window.addEventListener("mouseout", onOut);
    document.addEventListener("mouseleave", onLeave);
    window.addEventListener("blur", onLeave);
    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      stop();
      repaint.current = null;
      motion.removeEventListener("change", onMotion);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseout", onOut);
      document.removeEventListener("mouseleave", onLeave);
      window.removeEventListener("blur", onLeave);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return <canvas ref={ref} className="bg-fx" aria-hidden="true" />;
}
