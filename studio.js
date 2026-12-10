import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { Muxer, ArrayBufferTarget } from 'https://cdn.jsdelivr.net/npm/mp4-muxer@5.2.2/build/mp4-muxer.mjs';
// ============================================================================
// 1. PROCEDURAL PBR TEXTURES, REFLECTION ENV-MAP & TOONKIT (TK) PRO 3D ENGINE
// ============================================================================
const textureCache = new Map();
let studioEnvMap = null;

// Deterministic seeded hash + value-noise fbm (original implementation).
// Evaluated simplex-noise (MIT), cannon-es (MIT) and Rapier (Apache-2.0):
// none is imported. A stateful physics engine would break the pure
// frame(t) scrub/export contract, and seeded value noise gives the same
// terrain/cloud variation for ~20 lines with no CDN or attribution burden.
// Physics patterns (restitution, friction roll-out, sleep) are already
// reimplemented analytically in MotionCore below.
const seededHash = (i, salt = 0) => {
  const v = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return v - Math.floor(v);
};
const hash2 = (x, y, seed = 0) => {
  const v = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
  return v - Math.floor(v);
};
function valueNoise2(x, y, seed = 0) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed);
  const c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v; // 0..1
}
function fbm2(x, y, seed = 0, octaves = 4) {
  let sum = 0, amp = 0.5, freq = 1, norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise2(x * freq, y * freq, seed + o * 17);
    norm += amp; amp *= 0.5; freq *= 2.03;
  }
  return sum / norm; // 0..1
}

function getStudioEnvMap() {
  if (studioEnvMap) return studioEnvMap;
  const c = document.createElement('canvas');
  c.width = 512; c.height = 256;
  const ctx = c.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, '#2563eb');
  grad.addColorStop(0.42, '#bae6fd');
  grad.addColorStop(0.5, '#fef3c7'); // warm horizon band: reflections pick up a ground line
  grad.addColorStop(0.54, '#475569');
  grad.addColorStop(1, '#0b1120');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 256);
  // Soft-edged studio softboxes (radial falloff, not hard rectangles) so
  // metal/glass highlights read as windows instead of pasted stickers.
  const softbox = (x, y, w, h, color) => {
    const g = ctx.createRadialGradient(x + w / 2, y + h / 2, 4, x + w / 2, y + h / 2, w * 0.62);
    g.addColorStop(0, color); g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fillRect(x - w * 0.3, y - h * 0.6, w * 1.6, h * 2.2);
  };
  softbox(80, 32, 110, 52, 'rgba(254,240,138,0.95)');
  softbox(320, 42, 120, 58, 'rgba(255,255,255,0.95)');
  softbox(215, 58, 46, 30, 'rgba(186,230,253,0.8)');
  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  studioEnvMap = tex;
  return tex;
}

function getProceduralTexture(kind, baseHex = '#d6b87c') {
  const key = `${kind}:${baseHex}`;
  if (textureCache.has(key)) return textureCache.get(key);

  const c = document.createElement('canvas');
  c.width = 512; c.height = 512;
  const ctx = c.getContext('2d');
  // Companion roughness canvas: bright = rough. Stored on tex.userData so
  // TK.mat can wire roughnessMap without changing this function's API.
  const rc = document.createElement('canvas');
  rc.width = 512; rc.height = 512;
  const rctx = rc.getContext('2d');
  rctx.fillStyle = '#c8c8c8'; rctx.fillRect(0, 0, 512, 512);
  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, 512, 512);
  // Deterministic hash noise (no Math.random: identical texture every load).
  const hash = (i, salt = 0) => {
    const v = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
    return v - Math.floor(v);
  };
  const speckle = (n, size, darkA, lightA, salt = 0) => {
    for (let i = 0; i < n; i++) {
      const x = hash(i, salt) * 512, y = hash(i, salt + 7) * 512;
      const r = size * (0.4 + hash(i, salt + 13));
      ctx.fillStyle = i % 2 === 0 ? `rgba(0,0,0,${darkA})` : `rgba(255,255,255,${lightA})`;
      ctx.beginPath(); ctx.ellipse(x, y, r, r * 0.7, hash(i, salt + 3) * 3, 0, 7); ctx.fill();
      rctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.14)';
      rctx.fillRect(x, y, r, r);
    }
  };
  const blotches = (n, radius, alpha, salt = 0) => {
    for (let i = 0; i < n; i++) {
      const x = hash(i, salt + 21) * 512, y = hash(i, salt + 29) * 512;
      const g = ctx.createRadialGradient(x, y, 2, x, y, radius * (0.5 + hash(i, salt + 31)));
      const tone = i % 2 === 0 ? '0,0,0' : '255,255,255';
      g.addColorStop(0, `rgba(${tone},${alpha})`); g.addColorStop(1, `rgba(${tone},0)`);
      ctx.fillStyle = g; ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }
  };

  if (kind === 'stone') {
    blotches(26, 150, 0.10, 1);            // large tonal drift, kills tiling flatness
    speckle(5200, 3.2, 0.10, 0.09, 2);     // pitting / grain
    speckle(500, 7, 0.07, 0.05, 3);        // larger chips
    // Ashlar courses: per-block tint, bevel highlight on top/left edge and
    // shadow on bottom/right, rough bright mortar in the roughness map.
    for (let r = 0; r < 8; r++) {
      const y = r * 64, off = (r % 2) * 64;
      for (let bx = -1; bx < 5; bx++) {
        const x = bx * 128 + off, t = hash(r * 17 + bx, 5);
        ctx.fillStyle = t > 0.5 ? `rgba(255,255,255,${(t - 0.5) * 0.16})` : `rgba(0,0,0,${(0.5 - t) * 0.18})`;
        ctx.fillRect(x, y, 128, 64);
        ctx.fillStyle = 'rgba(255,255,255,0.20)'; ctx.fillRect(x, y, 128, 3); ctx.fillRect(x, y, 3, 64);
        ctx.fillStyle = 'rgba(0,0,0,0.26)'; ctx.fillRect(x, y + 60, 128, 4); ctx.fillRect(x + 124, y, 4, 64);
      }
    }
    ctx.strokeStyle = 'rgba(0,0,0,0.42)'; ctx.lineWidth = 3;
    rctx.strokeStyle = 'rgba(255,255,255,0.85)'; rctx.lineWidth = 5;
    for (let r = 0; r <= 8; r++) {
      const y = r * 64;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(512, y); ctx.stroke();
      rctx.beginPath(); rctx.moveTo(0, y); rctx.lineTo(512, y); rctx.stroke();
      for (let x = (r % 2) * 64; x < 512; x += 128) {
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y + 64); ctx.stroke();
        rctx.beginPath(); rctx.moveTo(x, y); rctx.lineTo(x, y + 64); rctx.stroke();
      }
    }
    // Hairline cracks
    ctx.strokeStyle = 'rgba(0,0,0,0.28)'; ctx.lineWidth = 1.2;
    for (let i = 0; i < 14; i++) {
      let x = hash(i, 41) * 512, y = hash(i, 43) * 512;
      ctx.beginPath(); ctx.moveTo(x, y);
      for (let k = 0; k < 5; k++) { x += (hash(i * 9 + k, 47) - 0.5) * 46; y += hash(i * 9 + k, 53) * 30; ctx.lineTo(x, y); }
      ctx.stroke();
    }
  } else if (kind === 'wood') {
    blotches(18, 170, 0.08, 11);
    // Long grain: wavy streaks along x, varying tone/width (not flat stripes)
    for (let i = 0; i < 210; i++) {
      const y0 = hash(i, 61) * 512, amp = 1 + hash(i, 67) * 3.2, per = 140 + hash(i, 71) * 220;
      ctx.strokeStyle = i % 3 === 0 ? 'rgba(0,0,0,0.20)' : (i % 3 === 1 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.09)');
      ctx.lineWidth = 0.8 + hash(i, 73) * 2.4;
      ctx.beginPath();
      for (let x = 0; x <= 512; x += 32) {
        const y = y0 + Math.sin((x / per) * Math.PI * 2 + i) * amp;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      rctx.strokeStyle = i % 2 ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.10)';
      rctx.lineWidth = 2; rctx.beginPath(); rctx.moveTo(0, y0); rctx.lineTo(512, y0); rctx.stroke();
    }
    // Knots with growth rings
    for (let i = 0; i < 7; i++) {
      const x = 40 + hash(i, 79) * 432, y = 40 + hash(i, 83) * 432;
      for (let ring = 5; ring > 0; ring--) {
        ctx.strokeStyle = `rgba(0,0,0,${0.10 + (5 - ring) * 0.05})`; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.ellipse(x, y, ring * 4.4, ring * 2.8, 0.2, 0, 7); ctx.stroke();
      }
      ctx.fillStyle = 'rgba(30,16,6,0.55)';
      ctx.beginPath(); ctx.ellipse(x, y, 4, 2.6, 0.2, 0, 7); ctx.fill();
    }
    speckle(900, 2.2, 0.06, 0.04, 12);
    // Plank seams with bevel light
    for (let p = 0; p < 512; p += 64) {
      ctx.fillStyle = 'rgba(0,0,0,0.44)'; ctx.fillRect(0, p, 512, 3);
      ctx.fillStyle = 'rgba(255,255,255,0.14)'; ctx.fillRect(0, p + 3, 512, 2);
      rctx.fillStyle = 'rgba(255,255,255,0.7)'; rctx.fillRect(0, p, 512, 4);
    }
  } else if (kind === 'ground') {
    // Near-white detail map: material colour tints it per environment.
    ctx.fillStyle = '#e8e4dc'; ctx.fillRect(0, 0, 512, 512);
    blotches(42, 130, 0.13, 21);
    blotches(90, 46, 0.10, 22);
    speckle(9000, 2.4, 0.13, 0.10, 23);
    speckle(700, 5.5, 0.10, 0.07, 24);
    // Scattered pebbles / dry cracks
    for (let i = 0; i < 260; i++) {
      const x = hash(i, 91) * 512, y = hash(i, 97) * 512, r = 1.5 + hash(i, 101) * 3.5;
      ctx.fillStyle = 'rgba(0,0,0,0.20)'; ctx.beginPath(); ctx.ellipse(x, y + r * 0.4, r, r * 0.55, 0, 0, 7); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.20)'; ctx.beginPath(); ctx.ellipse(x - r * 0.25, y - r * 0.2, r * 0.7, r * 0.4, 0, 0, 7); ctx.fill();
    }
  } else if (kind === 'detail') {
    // Near-white micro-detail: used only as roughness/normal source for
    // solid & metal so flat colours stop looking like plastic/CG chrome.
    ctx.fillStyle = '#e9e9e9'; ctx.fillRect(0, 0, 512, 512);
    blotches(30, 120, 0.07, 51);
    speckle(6000, 2.0, 0.08, 0.06, 52);
    // faint horizontal brushing / scuffs
    for (let i = 0; i < 160; i++) {
      const y = hash(i, 53) * 512, x = hash(i, 57) * 512, len = 30 + hash(i, 59) * 150;
      ctx.strokeStyle = i % 2 ? 'rgba(0,0,0,0.07)' : 'rgba(255,255,255,0.09)';
      ctx.lineWidth = 0.8 + hash(i, 61) * 1.4;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + len, y + (hash(i, 63) - 0.5) * 6); ctx.stroke();
      rctx.strokeStyle = i % 2 ? 'rgba(255,255,255,0.20)' : 'rgba(0,0,0,0.16)';
      rctx.lineWidth = 2; rctx.beginPath(); rctx.moveTo(x, y); rctx.lineTo(x + len, y); rctx.stroke();
    }
  } else if (kind === 'water') {
    // Height-ish map for ocean bump/normal + roughness variation: crossing
    // wavy streaks at two scales, tiled and scrolled deterministically.
    ctx.fillStyle = '#8a8a8a'; ctx.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 240; i++) {
      const y0 = hash(i, 71) * 512, amp = 2 + hash(i, 73) * 5, per = 90 + hash(i, 79) * 180;
      const ph = hash(i, 83) * 6.28;
      ctx.strokeStyle = i % 2 ? 'rgba(255,255,255,0.20)' : 'rgba(0,0,0,0.20)';
      ctx.lineWidth = 1 + hash(i, 89) * 3;
      ctx.beginPath();
      for (let x = 0; x <= 512; x += 16) {
        const y = y0 + Math.sin((x / per) * 6.283 + ph) * amp;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      rctx.strokeStyle = i % 2 ? 'rgba(0,0,0,0.22)' : 'rgba(255,255,255,0.18)';
      rctx.lineWidth = 3; rctx.beginPath(); rctx.moveTo(0, y0); rctx.lineTo(512, y0); rctx.stroke();
    }
    blotches(24, 130, 0.10, 72);
  } else if (kind === 'sail') {
    // Woven sailcloth: alternating coloured / undyed vertical bands,
    // horizontal seams with stitching, salt staining. baseHex = stripe.
    const bandW = 512 / 6;
    for (let b = 0; b < 6; b++) {
      ctx.fillStyle = b % 2 ? '#f1e7d0' : baseHex;
      ctx.fillRect(b * bandW, 0, bandW + 1, 512);
      ctx.fillStyle = 'rgba(0,0,0,0.16)'; ctx.fillRect(b * bandW, 0, 3, 512);
      ctx.fillStyle = 'rgba(255,255,255,0.13)'; ctx.fillRect(b * bandW + 3, 0, 2, 512);
      rctx.fillStyle = b % 2 ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.06)';
      rctx.fillRect(b * bandW, 0, bandW, 512);
    }
    blotches(20, 140, 0.08, 91);
    speckle(2600, 2.0, 0.07, 0.05, 92);
    ctx.strokeStyle = 'rgba(60,40,20,0.35)'; ctx.lineWidth = 1.6;
    ctx.setLineDash([7, 6]);
    for (let y = 64; y < 512; y += 64) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(512, y); ctx.stroke(); }
    ctx.setLineDash([]);
    // weave: fine horizontal ribs
    ctx.fillStyle = 'rgba(0,0,0,0.05)';
    for (let y = 0; y < 512; y += 4) ctx.fillRect(0, y, 512, 1);
  } else if (kind === 'grid') {
    ctx.fillStyle = '#0d1322';
    ctx.fillRect(0, 0, 512, 512);
    blotches(16, 180, 0.05, 31);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.13)';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 512; i += 32) {
      ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, 512); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, i); ctx.lineTo(512, i); ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.42)';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(0, 0, 512, 512);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace; // colour maps must be sRGB or they render washed/dark
  tex.anisotropy = 8;                    // ground/stone stay sharp at grazing angles
  const repeat = kind === 'grid' ? 14 : kind === 'ground' ? 16 : kind === 'water' ? 9 : kind === 'sail' ? 1 : kind === 'detail' ? 3 : 2;
  tex.repeat.set(repeat, repeat);
  const roughTex = new THREE.CanvasTexture(rc);
  roughTex.wrapS = THREE.RepeatWrapping;
  roughTex.wrapT = THREE.RepeatWrapping;
  roughTex.repeat.copy(tex.repeat);
  tex.userData.roughnessMap = roughTex;
  // Normal map derived from the colour canvas luminance (wrapped Sobel, so
  // it tiles): mortar joints, wood grain, pebbles and sail seams catch the
  // sun directionally instead of only darkening albedo. One-time cost per
  // cached texture; deterministic.
  {
    const src = ctx.getImageData(0, 0, 512, 512).data;
    const nc = document.createElement('canvas');
    nc.width = 512; nc.height = 512;
    const nctx = nc.getContext('2d');
    const out = nctx.createImageData(512, 512);
    const lum = (x, y) => {
      const i = (((y + 512) % 512) * 512 + ((x + 512) % 512)) * 4;
      return (src[i] * 0.299 + src[i + 1] * 0.587 + src[i + 2] * 0.114) / 255;
    };
    const strength = kind === 'water' ? 2.6 : kind === 'stone' ? 2.0 : kind === 'ground' ? 1.5 : 1.2;
    for (let y = 0; y < 512; y++) {
      for (let x = 0; x < 512; x++) {
        const dx = (lum(x + 1, y) - lum(x - 1, y)) * strength;
        const dy = (lum(x, y + 1) - lum(x, y - 1)) * strength;
        const inv = 1 / Math.hypot(dx, dy, 1);
        const o = (y * 512 + x) * 4;
        out.data[o] = ((-dx * inv) * 0.5 + 0.5) * 255;
        out.data[o + 1] = ((dy * inv) * 0.5 + 0.5) * 255; // OpenGL-style green-up
        out.data[o + 2] = inv * 255;
        out.data[o + 3] = 255;
      }
    }
    nctx.putImageData(out, 0, 0);
    const normalTex = new THREE.CanvasTexture(nc);
    normalTex.wrapS = THREE.RepeatWrapping;
    normalTex.wrapT = THREE.RepeatWrapping;
    normalTex.repeat.copy(tex.repeat);
    normalTex.anisotropy = 8;
    tex.userData.normalMap = normalTex;
  }
  textureCache.set(key, tex);
  return tex;
}

// ============================================================================
// DETERMINISTIC MOTION CORE (pure math, no THREE/DOM, no Math.random)
// Same inputs => same frame, so preview scrubbing and MP4 export agree.
// Everything animated in TK below is a closed-form function of shot-local
// time / progress p: arcs that clear obstacles, gravity projectiles,
// anticipation + overshoot/settle easings, ground contact clamps, and a
// gait cycle with a planted stance foot. TK.motion wraps these for THREE.
// ============================================================================
// __MOTION_CORE_START__
const MotionCore = (() => {
  const clamp = (v, min = 0, max = 1) => Math.min(max, Math.max(min, v));
  const lerp = (a, b, t) => a + (b - a) * clamp(t);
  const frac = (v) => v - Math.floor(v);
  const smoothstep = (t) => { const x = clamp(t); return x * x * (3 - 2 * x); };
  // Accelerating ease: velocity is HIGHEST at t=1 (throws, launches, swings
  // through the release point). easeInOut does the opposite and must not be
  // used for anything that is released / launched / struck.
  const easeIn = (t, power = 2.2) => Math.pow(clamp(t), power);
  const easeOut = (t) => 1 - Math.pow(1 - clamp(t), 3);
  const easeInOut = (t) => { const x = clamp(t); return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2; };
  // Wind-up: dips slightly negative (crouch / pull-back), then accelerates
  // into the move. For characters and machines, never for falling objects.
  const anticipate = (t, amount = 0.07) => {
    const x = clamp(t), a = 0.22;
    if (x < a) return -amount * Math.sin((Math.PI * x) / a);
    return easeIn((x - a) / (1 - a), 2);
  };
  // Overshoot-and-settle (easeOutBack): passes 1, comes back, ends exactly 1.
  // For things that arrive and stop: blocks landing, lids, signs, raises.
  const settle = (t, overshoot = 1.1) => {
    const x = clamp(t), c = overshoot;
    return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2);
  };
  // Full launch profile: anticipation dip, hard acceleration THROUGH the
  // release point (~t=0.82, where velocity peaks), then follow-through
  // overshoot that settles back to exactly 1. Trebuchet arms, catapults,
  // punches, kicks.
  const launchEase = (t) => {
    const x = clamp(t), a = 0.18, rel = 0.82;
    if (x < a) return -0.05 * Math.sin((Math.PI * x) / a);
    if (x < rel) return Math.pow((x - a) / (rel - a), 2.4);
    const u = (x - rel) / (1 - rel);
    return 1 + 0.06 * Math.sin(u * Math.PI) * (1 - u * 0.35);
  };
  // Gravity drop: distance fallen grows with t^2, so a falling object speeds
  // up and arrives with impact velocity (easeOut would float it down).
  // Returns the height still remaining above the landing point.
  const dropOffset = (q, height) => (q <= 0 ? height : q >= 1 ? 0 : height * (1 - q * q));
  // Impact pulse after landing (q>=1): 1 at contact, decaying oscillation.
  // Drive squash / dust / camera shake from this; never let the object sink
  // below its contact point instead.
  const impactPulse = (q) => (q < 1 ? 0 : Math.exp(-7 * (q - 1)) * Math.cos((q - 1) * 22));
  // Parabolic arc from->to. `height` is the apex height ABOVE the straight
  // chord. Horizontal motion is linear in t, vertical is quadratic: this is
  // a true gravity trajectory, not a sine bump.
  const arcPoint = (from, to, t, height = 1) => {
    const x = clamp(t);
    return [
      lerp(from[0], to[0], x),
      lerp(from[1], to[1], x) + 4 * height * x * (1 - x),
      lerp(from[2], to[2], x)
    ];
  };
  // Smallest arc height whose parabola stays above every obstacle collider
  // ({x, z, top, radius}) by `margin`. This is the anti-"stone through the
  // ladder" guarantee: declare what is in the way, get a path over it.
  const clearanceHeight = (from, to, obstacles = [], margin = 0.25, base = 0) => {
    let h = base;
    const dx = to[0] - from[0], dz = to[2] - from[2];
    const len2 = dx * dx + dz * dz || 1e-9;
    for (const o of obstacles) {
      const sRaw = ((o.x - from[0]) * dx + (o.z - from[2]) * dz) / len2;
      const sC = clamp(sRaw, 0.02, 0.98);
      const px = from[0] + dx * sC, pz = from[2] + dz * sC;
      const reach = (o.radius || 0) + margin;
      const perp = Math.hypot(o.x - px, o.z - pz);
      if (perp > reach) continue;
      // Guarantee clearance across the obstacle's whole extent along the
      // path, not just above its centre (the parabola is lower at the edges).
      const halfSpan = Math.sqrt(Math.max(0, reach * reach - perp * perp)) / Math.sqrt(len2);
      for (let i = 0; i <= 8; i++) {
        const s = clamp(sC - halfSpan + (2 * halfSpan * i) / 8, 0.02, 0.98);
        // o.objectRadius: radius of the MOVING object, so its underside
        // (not just its centre) clears the collider top.
        const need = (o.top + margin + (o.objectRadius || 0)) - lerp(from[1], to[1], s);
        if (need > 0) h = Math.max(h, need / (4 * s * (1 - s)));
      }
    }
    return Math.min(h, 40); // generous cap: a low cap silently breaks the clearance guarantee
  };
  const clearanceArcPoint = (from, to, t, obstacles = [], margin = 0.25, base = 0) =>
    arcPoint(from, to, t, clearanceHeight(from, to, obstacles, margin, base));
  // Analytic ballistic flight with ground contact: gravity arc, one damped
  // bounce (if impact is hard enough), then a friction roll-out that stops.
  // The object can never go below groundY + radius. Pure function of dt.
  const ballistic = (from, vel, dt, opts = {}) => {
    const g = opts.gravity || 9.8;
    const floor = (opts.groundY || 0) + (opts.radius || 0);
    const bounce = opts.bounce !== undefined ? opts.bounce : 0.35;
    const grip = opts.grip !== undefined ? opts.grip : 0.72; // horizontal speed kept per impact
    const y0 = Math.max(from[1], floor);
    if (dt <= 0) return { pos: [from[0], y0, from[2]], vel: [vel[0], vel[1], vel[2]], landed: false, rolling: false, impactTime: 0, bounces: 0 };
    // Walk impact segments analytically: gravity arc, damped bounce
    // (restitution + horizontal friction), repeat while the rebound is
    // worth seeing, then a friction roll-out that truly stops (finite
    // stop time, no asymptotic creep). Pure function of dt.
    let px = from[0], py = y0, pz = from[2];
    let vx = vel[0], vy = vel[1], vz = vel[2];
    let tSeg = 0, impactTime = 0, bounces = 0;
    for (let seg = 0; seg < 8; seg++) {
      const tHit = (vy + Math.sqrt(vy * vy + 2 * g * Math.max(0, py - floor))) / g;
      if (dt < tSeg + tHit) {
        const tau = dt - tSeg;
        return {
          pos: [px + vx * tau, Math.max(floor, py + vy * tau - 0.5 * g * tau * tau), pz + vz * tau],
          vel: [vx, vy - g * tau, vz],
          landed: bounces > 0, rolling: false, impactTime, bounces
        };
      }
      px += vx * tHit; pz += vz * tHit; py = floor;
      const vyHit = vy - g * tHit;
      if (seg === 0) impactTime = tHit;
      tSeg += tHit;
      vx *= grip; vz *= grip;
      vy = -vyHit * bounce;
      if (bounce <= 0 || vy < 0.9) break; // rebound too small to read: roll
      bounces++;
    }
    const tau = Math.max(0, dt - tSeg), k = opts.rollFriction || 1.8;
    const speed = Math.hypot(vx, vz);
    const vStop = 0.06;
    const tauStop = speed > vStop ? Math.log(speed / vStop) / k : 0;
    const tauEff = Math.min(tau, tauStop);
    const roll = (1 - Math.exp(-k * tauEff)) / k;
    const decay = Math.exp(-k * tauEff);
    return {
      pos: [px + vx * roll, floor, pz + vz * roll],
      vel: tau >= tauStop ? [0, 0, 0] : [vx * decay, 0, vz * decay],
      landed: true, rolling: tau < tauStop, impactTime, bounces
    };
  };
  // Highest surface under an object's footprint: sample a height profile
  // across [x-halfWidth, x+halfWidth] so a hauled/carried object rests ON
  // steps and ramps instead of clipping through their edges.
  const surfaceHeight = (profile, x, halfWidth = 0, samples = 5) => {
    let m = -Infinity;
    for (let i = 0; i < samples; i++) {
      const off = samples === 1 ? 0 : -halfWidth + (2 * halfWidth * i) / (samples - 1);
      m = Math.max(m, profile(x + off));
    }
    return m;
  };
  // Centre height of a box pivoting on one bottom edge (levering a block):
  // keeps the pivot edge exactly on the surface at any tilt angle.
  const edgePivotY = (halfW, halfH, angle, surfaceY = 0) =>
    surfaceY + halfH * Math.cos(Math.abs(angle)) + halfW * Math.sin(Math.abs(angle));
  const groundClampY = (y, groundY = 0, halfHeight = 0) => Math.max(y, groundY + halfHeight);
  // Weight/inertia ease for heavy loads: slow breakaway (static friction),
  // near-constant haul, long braking settle. Velocity is ~0 at both ends
  // but the middle is flatter than easeInOut, so mass reads in the timing.
  const heavyEase = (t) => {
    const x = clamp(t);
    return x * x * x * (10 - 15 * x + 6 * x * x); // smootherstep: zero accel at ends too
  };
  // Follow-through / overlap: a secondary part (rope, sail, tail, bucket)
  // trailing a primary motion value sampled `lag` earlier in progress,
  // with a decaying wobble once the primary stops. Pure function of t and
  // a sampler fn(u) -> primary value.
  const followThrough = (sampler, t, lag = 0.06, wobble = 0.04) => {
    const base = sampler(clamp(t - lag));
    return base + (t > 1 ? wobble * Math.exp(-4 * (t - 1)) * Math.sin((t - 1) * 18) : 0);
  };
  // Rolling without slipping: rotation angle for a wheel/boulder that has
  // travelled `distance` (sign follows travel direction).
  const rollRotation = (distance, radius) => (radius > 0 ? -distance / radius : 0);
  // Pitch (rotation.z) for an object bridging a height profile: sampled
  // ahead/behind its footprint, clamped so steps tilt it without flipping.
  const slopePitch = (profile, x, halfWidth = 0.5, maxPitch = 0.35) => {
    const rise = profile(x + halfWidth) - profile(x - halfWidth);
    return clamp(Math.atan2(rise, halfWidth * 2), -maxPitch, maxPitch);
  };
  // Gait cycle. Stance leg (62% of cycle) sweeps back at CONSTANT angular
  // speed so the planted foot moves evenly under the body; swing leg folds
  // at the knee to clear the ground. Body bob is solved from the stance
  // leg's forward kinematics so the stance foot stays exactly on y=0.
  const GAIT = { thigh: 0.33, shin: 0.32, hipHeight: 0.65, stance: 0.62 };
  const gait = (phase, amplitude = 0.48) => {
    const leg = (offset) => {
      const u = frac(phase / (2 * Math.PI) + offset);
      if (u < GAIT.stance) {
        const s = u / GAIT.stance;
        // asin profile: sin(hip) is linear in s, so the planted foot sweeps
        // back at near-constant ground speed instead of surging mid-stance.
        return { hip: Math.asin(Math.sin(amplitude) * (2 * s - 1)), knee: 0.05 + 0.04 * Math.sin(Math.PI * s), stance: true };
      }
      const s = (u - GAIT.stance) / (1 - GAIT.stance);
      return { hip: amplitude * (1 - 2 * smoothstep(s)), knee: 0.95 * Math.sin(Math.PI * s), stance: false };
    };
    const legL = leg(0), legR = leg(0.5);
    const drop = (l) => GAIT.thigh * Math.cos(l.hip) + GAIT.shin * Math.cos(l.hip + l.knee);
    const stanceDrops = [legL, legR].filter(l => l.stance).map(drop);
    const bob = (stanceDrops.length ? Math.max(...stanceDrops) : GAIT.hipHeight) - GAIT.hipHeight;
    return {
      legL, legR, bob,
      armL: -legL.hip * 0.72, armR: -legR.hip * 0.72,
      elbowL: 0.35 + 0.18 * Math.sin(phase + Math.PI),
      elbowR: 0.35 + 0.18 * Math.sin(phase),
      sway: 0.035 * Math.sin(phase), yaw: 0.07 * Math.sin(phase), lean: 0.07
    };
  };
  // Ground speed that matches the gait (no foot skating): move the body at
  // this many units/sec while calling walk(t, speed) on a human of `scale`.
  const strideSpeed = (scale = 1, speed = 6, amplitude = 0.48) => {
    // Exact average: stance foot travel (thigh+shin, knee ~0.05 at the
    // endpoints) divided by stance duration. The old hipHeight shortcut
    // overstated ground speed ~20%, which read as foot skating.
    const footZ = (hip) => GAIT.thigh * Math.sin(hip) + GAIT.shin * Math.sin(hip + 0.05);
    const travel = footZ(amplitude) - footZ(-amplitude);
    const stanceSeconds = GAIT.stance * (2 * Math.PI) / speed;
    return (travel / stanceSeconds) * scale;
  };
  // Camera/frame shake from an impact `age` seconds ago. Amplitude grows
  // with log(mass) so a capstone thuds more than a pebble, decays fast,
  // and is exactly 0 before impact and after ~0.6s. Pure function of age.
  const impactShake = (age, mass = 1) => {
    if (age < 0 || age > 0.65) return { x: 0, y: 0 };
    const amp = 0.028 * Math.log10(1 + Math.max(0, mass)) * Math.exp(-7.5 * age);
    return { x: Math.sin(age * 71) * amp, y: Math.cos(age * 57) * amp * 0.75 };
  };
  // Secondary sway with phase lag (sails, tails, ropes, palm crowns):
  // trails a primary oscillation instead of moving rigidly with it.
  const swayLag = (t, freq = 1.8, lag = 0.55, amp = 0.03) => amp * Math.sin(t * freq - lag);
  // Tiny vertical bob of a rolling body over ground unevenness, locked to
  // distance travelled (not time) so it stays correct at any speed and
  // is 0 when stationary.
  const wheelBob = (distance, radius = 0.66, amp = 0.016) =>
    amp * Math.abs(Math.sin((distance / Math.max(0.05, radius)) * 2.0));
  // CAUSE OF MOTION for hauled loads. One haul cycle: crew braces/steps
  // first (u .12-.52, rope goes taut, strain peaks), only then does the
  // load break away and follow (u .36-.84); the rest is a held pause.
  // Displacement is therefore NEVER continuous/free: load progress is
  // exactly flat outside its window. opts.slip (fraction of one cycle's
  // step) lets a load on a slope recoil slightly while the crew re-grips,
  // then the next pull recovers it and advances. Pure function of p.
  const haulCycle = (p, cycles = 4, opts = {}) => {
    const x = clamp(p), cyc = Math.max(1, Math.round(cycles));
    const scaled = x * cyc;
    const idx = Math.min(cyc - 1, Math.floor(scaled));
    const u = x >= 1 ? 1 : scaled - idx;
    const crewStep = smoothstep((u - 0.12) / 0.40);
    const loadStep = smoothstep((u - 0.36) / 0.48);
    const slipAmt = (opts.slip || 0) * (idx > 0 && x < 1 ? Math.sin(Math.PI * clamp(u / 0.36)) : 0);
    const strain = x >= 1 ? 0.18
      : 0.16 + 0.84 * smoothstep((u - 0.06) / 0.30) * (1 - smoothstep((u - 0.74) / 0.22));
    const bell = (a, b) => Math.sin(Math.PI * clamp((u - a) / (b - a)));
    return {
      crew: (idx + crewStep) / cyc,
      load: (idx + loadStep - slipAmt) / cyc,
      strain, phase: u, cycle: idx,
      stepping: x >= 1 ? 0 : bell(0.12, 0.52),
      loadMoving: x >= 1 ? 0 : bell(0.36, 0.84),
      slip: slipAmt / cyc
    };
  };
  // Rope sag (catenary approximated by a parabola in the renderer):
  // taut under strain, visibly slack at rest. Pure function.
  const ropeSag = (tension, length) => {
    const slack = 1 - clamp(tension);
    return Math.max(0.01, length) * (0.012 + 0.11 * slack * slack);
  };
  return {
    clamp, lerp, frac, smoothstep, easeIn, easeOut, easeInOut, anticipate,
    settle, launchEase, dropOffset, impactPulse, arcPoint, clearanceHeight,
    clearanceArcPoint, ballistic, surfaceHeight, edgePivotY, groundClampY,
    heavyEase, followThrough, rollRotation, slopePitch,
    impactShake, swayLag, wheelBob, haulCycle, ropeSag,
    GAIT, gait, strideSpeed
  };
})();
// __MOTION_CORE_END__

let _contactShadowTex = null;
function getContactShadowTexture() {
  if (_contactShadowTex) return _contactShadowTex;
  const c = document.createElement('canvas');
  c.width = 128; c.height = 128;
  const ctx = c.getContext('2d');
  const grad = ctx.createRadialGradient(64, 64, 4, 64, 64, 62);
  grad.addColorStop(0, 'rgba(0,0,0,0.85)');
  grad.addColorStop(0.55, 'rgba(0,0,0,0.45)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  _contactShadowTex = new THREE.CanvasTexture(c);
  return _contactShadowTex;
}

let _softParticleTex = null;
function getSoftParticleTexture() {
  if (_softParticleTex) return _softParticleTex;
  const c = document.createElement('canvas');
  c.width = 128; c.height = 128;
  const ctx = c.getContext('2d');
  const grad = ctx.createRadialGradient(64, 64, 2, 64, 64, 62);
  grad.addColorStop(0, 'rgba(255,255,255,0.9)');
  grad.addColorStop(0.45, 'rgba(255,255,255,0.42)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  _softParticleTex = new THREE.CanvasTexture(c);
  return _softParticleTex;
}

const TK = {
  v3(v, y = 0, z = 0) {
    if (v instanceof THREE.Vector3) return v.clone();
    if (Array.isArray(v)) return new THREE.Vector3(v[0] || 0, v[1] || 0, v[2] || 0);
    return new THREE.Vector3(Number(v) || 0, y, z);
  },
  clamp(v, min = 0, max = 1) { return Math.min(max, Math.max(min, v)); },
  lerp(a, b, t) { return a + (b - a) * TK.clamp(t, 0, 1); },
  easeOut(t) { const x = TK.clamp(t); return 1 - Math.pow(1 - x, 3); },
  easeInOut(t) { const x = TK.clamp(t); return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2; },
  elastic(t) {
    const x = TK.clamp(t);
    return (x === 0 || x === 1) ? x : Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
  },
  // Motion easings (see MotionCore). Additive: existing easeOut/easeInOut/
  // elastic/lerp/clamp keep their exact behaviour for pasted scene code.
  easeIn(t, power) { return MotionCore.easeIn(t, power); },
  anticipate(t, amount) { return MotionCore.anticipate(t, amount); },
  settle(t, overshoot) { return MotionCore.settle(t, overshoot); },
  launchEase(t) { return MotionCore.launchEase(t); },

  // Deterministic motion layer. Every helper is a pure function of
  // shot-local time / progress: scrubbing and export render identical frames.
  motion: {
    core: MotionCore,
    easeIn: MotionCore.easeIn,
    anticipate: MotionCore.anticipate,
    settle: MotionCore.settle,
    launchEase: MotionCore.launchEase,
    dropOffset: MotionCore.dropOffset,
    impactPulse: MotionCore.impactPulse,
    gait: MotionCore.gait,
    strideSpeed: MotionCore.strideSpeed,
    surfaceHeight: MotionCore.surfaceHeight,
    edgePivotY: MotionCore.edgePivotY,
    heavyEase: MotionCore.heavyEase,
    followThrough: MotionCore.followThrough,
    rollRotation: MotionCore.rollRotation,
    slopePitch: MotionCore.slopePitch,
    impactShake: MotionCore.impactShake,
    swayLag: MotionCore.swayLag,
    wheelBob: MotionCore.wheelBob,
    haulCycle: MotionCore.haulCycle,
    ropeSag: MotionCore.ropeSag,
    // Gravity arc from->to; opts.height = apex above the chord.
    arc(from, to, t, opts = {}) {
      const a = TK.v3(from), b = TK.v3(to);
      const p = MotionCore.arcPoint([a.x, a.y, a.z], [b.x, b.y, b.z], t, opts.height !== undefined ? opts.height : 1);
      return new THREE.Vector3(p[0], p[1], p[2]);
    },
    // Arc guaranteed to clear obstacle colliders [{x,z,top,radius}].
    clearanceHeight(from, to, obstacles, margin, base) {
      const a = TK.v3(from), b = TK.v3(to);
      return MotionCore.clearanceHeight([a.x, a.y, a.z], [b.x, b.y, b.z], obstacles, margin, base);
    },
    clearanceArc(from, to, t, obstacles = [], opts = {}) {
      const a = TK.v3(from), b = TK.v3(to);
      const p = MotionCore.clearanceArcPoint([a.x, a.y, a.z], [b.x, b.y, b.z], t, obstacles, opts.margin, opts.height || 0);
      return new THREE.Vector3(p[0], p[1], p[2]);
    },
    // Thrown object: constant horizontal velocity, parabolic fall.
    projectile(from, to, t, opts = {}) { return TK.motion.arc(from, to, t, opts); },
    // Free ballistic flight from a release state; bounces/rolls on ground.
    ballistic(from, vel, dt, opts = {}) {
      const a = TK.v3(from), v = TK.v3(vel);
      const r = MotionCore.ballistic([a.x, a.y, a.z], [v.x, v.y, v.z], dt, opts);
      return { position: new THREE.Vector3(r.pos[0], r.pos[1], r.pos[2]), velocity: new THREE.Vector3(r.vel[0], r.vel[1], r.vel[2]), landed: r.landed, rolling: r.rolling, impactTime: r.impactTime, bounces: r.bounces };
    },
    // Set obj.position along an arc / clearance arc; returns obj.
    moveArc(obj, from, to, t, opts = {}) { obj.position.copy(TK.motion.arc(from, to, t, opts)); return obj; },
    moveClearanceArc(obj, from, to, t, obstacles, opts = {}) { obj.position.copy(TK.motion.clearanceArc(from, to, t, obstacles, opts)); return obj; },
    // Contact clamp: obj centre never below groundY + halfHeight.
    clampToGround(obj, groundY = 0, halfHeight = 0) {
      obj.position.y = MotionCore.groundClampY(obj.position.y, groundY, halfHeight);
      return obj;
    },
    // Soft blob shadow that grounds an object visually even where the sun
    // shadow is faint. Radius in world units; sits at y=0.02 by default.
    contactShadow(radius = 0.6, opacity = 0.5, pos) {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(2, 2),
        new THREE.MeshBasicMaterial({ map: getContactShadowTexture(), transparent: true, opacity, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 })
      );
      m.rotation.x = -Math.PI / 2;
      m.scale.setScalar(radius);
      m.renderOrder = 2;
      m.name = 'contactShadow';
      if (pos) m.position.copy(TK.v3(pos)); else m.position.y = 0.02;
      return m;
    },
    // Contact shadow that follows a moving object (same parent space):
    // grows/fades with height so jumps and throws read clearly.
    // Call after obj is parented; then shadow.userData.update(groundY?)
    // each frame. Returns the shadow mesh.
    groundShadow(obj, opts = {}) {
      const radius = opts.radius || 0.6, baseOpacity = opts.opacity !== undefined ? opts.opacity : 0.5;
      const shadow = TK.motion.contactShadow(radius, baseOpacity);
      if (obj.parent) obj.parent.add(shadow);
      shadow.userData.update = (groundY) => {
        const gy = groundY !== undefined ? groundY : (opts.groundY || 0);
        const h = Math.max(0, obj.position.y - gy);
        // Sun sits at +x/+z, so the blob drifts -x/-z and softens as the
        // object climbs: height reads from the shadow, not just the object.
        shadow.position.set(obj.position.x - h * 0.16, gy + 0.02, obj.position.z - h * 0.20);
        shadow.scale.setScalar(radius * (1 + Math.sqrt(h) * 0.22));
        shadow.material.opacity = baseOpacity * TK.clamp(1 - h / 8, 0.18, 1);
        return shadow;
      };
      shadow.userData.update();
      return shadow;
    }
  },

  mat: {
    stone(color = '#d9b372') {
      const tex = getProceduralTexture('stone', color);
      // metalness 0: stone is a dielectric (metalness tinted/darkened it).
      // roughnessMap breaks up the highlight; scene.environment (set once
      // on the renderer scene) lights every material consistently.
      return new THREE.MeshStandardMaterial({ map: tex, normalMap: tex.userData.normalMap, normalScale: new THREE.Vector2(0.68, 0.68), roughness: 0.97, roughnessMap: tex.userData.roughnessMap, metalness: 0.0, envMapIntensity: 0.30 });
    },
    wood(color = '#8b5a2b') {
      const tex = getProceduralTexture('wood', color);
      return new THREE.MeshStandardMaterial({ map: tex, normalMap: tex.userData.normalMap, normalScale: new THREE.Vector2(0.42, 0.42), roughness: 0.90, roughnessMap: tex.userData.roughnessMap, metalness: 0.0, envMapIntensity: 0.36 });
    },
    metal(color = '#94a3b8', roughness = 0.22) {
      // Brushed/scuffed detail in roughness+normal: bare metalness with a
      // single roughness value reads as chrome plastic under a sun.
      const tex = getProceduralTexture('detail');
      return new THREE.MeshStandardMaterial({ color, roughness: Math.min(1, roughness * 1.18), roughnessMap: tex.userData.roughnessMap, normalMap: tex.userData.normalMap, normalScale: new THREE.Vector2(0.10, 0.10), metalness: 0.9, envMapIntensity: 1.15 });
    },
    gold(color = '#facc15') {
      const tex = getProceduralTexture('detail');
      return new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.05, roughness: 0.28, roughnessMap: tex.userData.roughnessMap, normalMap: tex.userData.normalMap, normalScale: new THREE.Vector2(0.08, 0.08), metalness: 1.0, envMapIntensity: 1.3 });
    },
    solid(color = '#e2e8f0', roughness = 0.5) {
      const tex = getProceduralTexture('detail');
      return new THREE.MeshStandardMaterial({ color, roughness: Math.min(1, roughness * 1.32 + 0.08), roughnessMap: tex.userData.roughnessMap, normalMap: tex.userData.normalMap, normalScale: new THREE.Vector2(0.16, 0.16), metalness: 0.0, envMapIntensity: 0.40 });
    },
    sail(color = '#dc2626') {
      const tex = getProceduralTexture('sail', color);
      return new THREE.MeshStandardMaterial({ map: tex, normalMap: tex.userData.normalMap, normalScale: new THREE.Vector2(0.30, 0.30), roughness: 0.94, roughnessMap: tex.userData.roughnessMap, metalness: 0.0, envMapIntensity: 0.32, side: THREE.DoubleSide });
    },
    glass(color = '#38bdf8', opacity = 0.24) {
      return new THREE.MeshPhysicalMaterial({ color, transparent: true, opacity, roughness: 0.08, metalness: 0.0, clearcoat: 0.6, clearcoatRoughness: 0.25, envMapIntensity: 1.25, depthWrite: false, side: THREE.DoubleSide });
    },
    // Fibrous hemp rope: matte, rough, micro-detail normal (not a wood dowel).
    rope(color = '#9a7b4f') {
      const tex = getProceduralTexture('detail');
      return new THREE.MeshStandardMaterial({ color, roughness: 0.98, roughnessMap: tex.userData.roughnessMap, normalMap: tex.userData.normalMap, normalScale: new THREE.Vector2(0.30, 0.30), metalness: 0.0, envMapIntensity: 0.25 });
    },
    // Sand/earth: dry = fully matte granular; wet = darker-looking via
    // lower roughness + stronger env reflection (water film on grains).
    sand(color = '#c8a165', wet = false) {
      const tex = getProceduralTexture('ground');
      return new THREE.MeshStandardMaterial({ color, map: tex, normalMap: tex.userData.normalMap, normalScale: new THREE.Vector2(wet ? 0.25 : 0.55, wet ? 0.25 : 0.55), roughness: wet ? 0.42 : 0.98, roughnessMap: tex.userData.roughnessMap, metalness: 0.0, envMapIntensity: wet ? 0.75 : 0.28 });
    },
    water(color = '#1d6f8e') {
      const tex = getProceduralTexture('water');
      return new THREE.MeshStandardMaterial({ color, transparent: true, opacity: 0.90, roughness: 0.18, roughnessMap: tex.userData.roughnessMap, normalMap: tex.userData.normalMap, normalScale: new THREE.Vector2(0.65, 0.65), metalness: 0.0, envMapIntensity: 1.15 });
    },
    glow(color = '#f97316', intensity = 1.3) {
      return new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: intensity, roughness: 0.2 });
    }
  },

  mesh: {
    shadow(m) {
      m.traverse(c => {
        if (!c.isMesh) return;
        const mat = Array.isArray(c.material) ? c.material[0] : c.material;
        // Blob contact shadows and transparent glass must not cast: a
        // square plane shadow / solid glass shadow destroys grounding.
        const noCast = c.name === 'contactShadow' || (mat && mat.transparent);
        c.castShadow = !noCast;
        c.receiveShadow = true;
      });
      return m;
    },
    box(w, h, d, mat, pos) {
      // Small bevel: catches a rim highlight on every edge (the cheapest
      // realism win) without turning blocks into pillows.
      const r = Math.min(Math.min(w, h, d) * 0.09, 0.055);
      const m = new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 2, r), mat || TK.mat.solid());
      if (pos) m.position.copy(TK.v3(pos));
      return TK.mesh.shadow(m);
    },
    cyl(rTop, rBot, h, mat, pos, segs = 24) {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, h, segs), mat || TK.mat.solid());
      if (pos) m.position.copy(TK.v3(pos));
      return TK.mesh.shadow(m);
    },
    cone(r, h, mat, pos, segs = 24) {
      const m = new THREE.Mesh(new THREE.ConeGeometry(r, h, segs), mat || TK.mat.solid());
      if (pos) m.position.copy(TK.v3(pos));
      return TK.mesh.shadow(m);
    },
    sphere(r, mat, pos, segs = 28) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(r, segs, segs), mat || TK.mat.solid());
      if (pos) m.position.copy(TK.v3(pos));
      return TK.mesh.shadow(m);
    },
    plinth(w = 9, d = 9, color = '#1e293b') {
      const g = new THREE.Group();
      g.add(TK.mesh.box(w, 0.35, d, TK.mat.solid(color, 0.6), [0, -0.18, 0]));
      g.add(TK.mesh.box(w + 0.3, 0.12, d + 0.3, TK.mat.metal('#334155', 0.4), [0, -0.32, 0]));
      return g;
    },
    stairs(w = 2.4, h = 2.8, d = 4.0, steps = 8, mat, pos) {
      const g = new THREE.Group(), m = mat || TK.mat.stone();
      const stepH = h / steps, stepD = d / steps;
      for (let i = 0; i < steps; i++) {
        const curH = (i + 1) * stepH;
        g.add(TK.mesh.box(w, curH, stepD * 1.02, m, [0, curH / 2, (i - (steps - 1) / 2) * stepD]));
      }
      if (pos) g.position.copy(TK.v3(pos));
      return g;
    },
    wheel(r = 0.6, thick = 0.22, spokes = 8, mat, pos) {
      const g = new THREE.Group(), m = mat || TK.mat.wood('#4a2c11');
      const rim = new THREE.Mesh(new THREE.TorusGeometry(r, thick * 0.45, 12, 24), m);
      g.add(TK.mesh.shadow(rim));
      g.add(TK.mesh.cyl(r * 0.24, r * 0.24, thick * 1.1, TK.mat.metal('#475569'), [0, 0, 0], 14).rotateX(Math.PI / 2));
      for (let i = 0; i < spokes; i++) {
        const a = (i / spokes) * Math.PI;
        g.add(TK.mesh.box(r * 1.9, thick * 0.32, thick * 0.4, m, [0, 0, 0]).rotateZ(a));
      }
      if (pos) g.position.copy(TK.v3(pos));
      return g;
    },
    arch(w = 3.2, h = 4.0, d = 1.0, mat, pos) {
      const g = new THREE.Group(), m = mat || TK.mat.stone(), pw = w * 0.24;
      g.add(TK.mesh.box(pw, h * 0.65, d, m, [-w / 2 + pw / 2, h * 0.325, 0]));
      g.add(TK.mesh.box(pw, h * 0.65, d, m, [w / 2 - pw / 2, h * 0.325, 0]));
      const ring = new THREE.Mesh(new THREE.TorusGeometry((w - pw) / 2, pw * 0.55, 12, 24, Math.PI), m);
      ring.position.y = h * 0.65;
      g.add(TK.mesh.shadow(ring));
      if (pos) g.position.copy(TK.v3(pos));
      return g;
    },
    bridge(len = 10, w = 2.2, h = 3.6, arches = 3, mat, pos) {
      const g = new THREE.Group(), m = mat || TK.mat.stone('#cbd5e1'), segW = len / arches;
      for (let i = 0; i < arches; i++) {
        g.add(TK.mesh.arch(segW, h * 0.85, w, m, [(i - (arches - 1) / 2) * segW, 0, 0]));
      }
      g.add(TK.mesh.box(len + 0.4, h * 0.16, w + 0.2, m, [0, h * 0.92, 0]));
      if (pos) g.position.copy(TK.v3(pos));
      return g;
    },
    fortress(w = 10, d = 8, h = 4.2, mat, pos) {
      const g = new THREE.Group(), m = mat || TK.mat.stone('#9ca3af');
      g.add(TK.mesh.box(w, h, 0.9, m, [0, h / 2, -d / 2]));
      g.add(TK.mesh.box(0.9, h, d, m, [-w / 2, h / 2, 0]));
      g.add(TK.mesh.box(0.9, h, d, m, [w / 2, h / 2, 0]));
      // Front wall with a gate gap (was missing entirely: three walls
      // and four towers read as an open pen, not a fortress).
      const gateW = Math.min(3.2, w * 0.3), segW = (w - gateW) / 2;
      g.add(TK.mesh.box(segW, h, 0.9, m, [-(gateW / 2 + segW / 2), h / 2, d / 2]));
      g.add(TK.mesh.box(segW, h, 0.9, m, [gateW / 2 + segW / 2, h / 2, d / 2]));
      [[-w / 2, -d / 2], [w / 2, -d / 2], [-w / 2, d / 2], [w / 2, d / 2]].forEach(([tx, tz]) => {
        g.add(TK.mesh.cyl(1.15, 1.3, h * 1.35, m, [tx, h * 0.67, tz], 16));
      });
      if (pos) g.position.copy(TK.v3(pos));
      return g;
    },
    dome(r = 2.5, mat, pos, cutHalf = false) {
      const geo = new THREE.SphereGeometry(r, 28, 20, 0, cutHalf ? Math.PI : Math.PI * 2, 0, Math.PI / 2);
      const m = new THREE.Mesh(geo, mat || TK.mat.stone());
      if (pos) m.position.copy(TK.v3(pos));
      return TK.mesh.shadow(m);
    },
    column(r = 0.35, h = 3.6, mat, pos) {
      const g = new THREE.Group(), m = mat || TK.mat.stone('#f1f5f9');
      g.add(TK.mesh.box(r * 2.6, h * 0.08, r * 2.6, m, [0, h * 0.04, 0]));
      g.add(TK.mesh.cyl(r * 0.88, r, h * 0.84, m, [0, h * 0.5, 0], 16));
      g.add(TK.mesh.box(r * 2.8, h * 0.08, r * 2.8, m, [0, h * 0.96, 0]));
      if (pos) g.position.copy(TK.v3(pos));
      return g;
    },
    gear(r = 1.2, teeth = 12, thickness = 0.3, mat, pos) {
      const g = new THREE.Group(), m = mat || TK.mat.metal();
      g.add(TK.mesh.cyl(r * 0.85, r * 0.85, thickness, m, [0, 0, 0], 24).rotateX(Math.PI / 2));
      for (let i = 0; i < teeth; i++) {
        const a = (i / teeth) * Math.PI * 2;
        const tooth = TK.mesh.box(r * 0.25, r * 0.28, thickness * 0.95, m, [Math.cos(a) * r * 0.92, Math.sin(a) * r * 0.92, 0]);
        tooth.rotation.z = a - Math.PI / 2;
        g.add(tooth);
      }
      if (pos) g.position.copy(TK.v3(pos));
      return g;
    },
    boatHull(len = 7.0, w = 2.2, h = 1.2, mat, pos) {
      const g = new THREE.Group(), m = mat || TK.mat.wood('#6b4226');
      const mid = TK.mesh.cyl(w / 2, w * 0.3, len * 0.65, m, [0, h / 2, 0], 16);
      mid.rotation.z = Math.PI / 2; mid.scale.set(0.78, 1, 0.65); // flatten vertical: hull, not a log
      const bow = TK.mesh.cone(w * 0.35, len * 0.28, m, [len * 0.42, h * 0.6, 0], 12);
      bow.rotation.z = -Math.PI / 2.3;
      const stern = TK.mesh.cone(w * 0.35, len * 0.28, m, [-len * 0.42, h * 0.6, 0], 12);
      stern.rotation.z = Math.PI / 2.3;
      g.add(mid, bow, stern);
      if (pos) g.position.copy(TK.v3(pos));
      return g;
    },
    // Cylinder stretched between two points: rigging, guy-ropes, slings,
    // hauling lines. Reposition per frame with the same from/to if needed.
    rope(from, to, r = 0.035, mat) {
      const p1 = TK.v3(from), p2 = TK.v3(to), dir = p2.clone().sub(p1);
      const len = Math.max(0.01, dir.length());
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 7), mat || TK.mat.rope());
      m.position.copy(p1).add(p2).multiplyScalar(0.5);
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
      return TK.mesh.shadow(m);
    },
    // Dynamic hauling rope: N cylinder segments along a sagging parabola
    // (catenary-ish). update(from, to, {tension, sway}) per frame in the
    // PARENT's space; tension 1 = taut/near-straight, 0 = deep slack sag.
    // Temps/points are preallocated: no per-frame allocation.
    dynamicRope(segments = 12, r = 0.03, mat) {
      const g = new THREE.Group();
      const m = mat || TK.mat.rope();
      const geo = new THREE.CylinderGeometry(r, r, 1, 7);
      const parts = [];
      for (let i = 0; i < segments; i++) {
        const seg = new THREE.Mesh(geo, m);
        seg.castShadow = false; seg.receiveShadow = false;
        g.add(seg); parts.push(seg);
      }
      const pts = Array.from({ length: segments + 1 }, () => new THREE.Vector3());
      const dir = new THREE.Vector3(), mid = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
      g.userData.update = (from, to, opts = {}) => {
        const a = Array.isArray(from) ? pts[0].set(from[0], from[1], from[2]) : from;
        const b = Array.isArray(to) ? pts[segments].set(to[0], to[1], to[2]) : to;
        const tension = TK.clamp(opts.tension !== undefined ? opts.tension : 0.7);
        const dx = b.x - a.x, dz = b.z - a.z;
        const len = Math.hypot(dx, b.y - a.y, dz) || 0.01;
        const sag = MotionCore.ropeSag(tension, len) * (opts.sagScale !== undefined ? opts.sagScale : 1);
        const sway = (opts.sway || 0) * (1 - tension);
        const px = len > 0.01 ? -dz / len : 0, pz = len > 0.01 ? dx / len : 0;
        for (let i = 0; i <= segments; i++) {
          const t = i / segments, bell = 4 * t * (1 - t);
          pts[i].set(
            a.x + dx * t + px * sway * bell,
            a.y + (b.y - a.y) * t - sag * bell,
            a.z + dz * t + pz * sway * bell
          );
        }
        for (let i = 0; i < segments; i++) {
          dir.subVectors(pts[i + 1], pts[i]);
          const segLen = Math.max(0.001, dir.length());
          mid.addVectors(pts[i], pts[i + 1]).multiplyScalar(0.5);
          parts[i].position.copy(mid);
          parts[i].scale.set(1, segLen, 1);
          parts[i].quaternion.setFromUnitVectors(up, dir.divideScalar(segLen));
        }
        return g;
      };
      return g;
    },
    // Irregular boulder: icosahedron vertices displaced by a hash of their
    // (quantised) direction, so shared vertices move together and the
    // shape is identical every load. Flat shading = fractured rock faces.
    rock(r = 0.5, color = '#8d8577', pos) {
      const geo = new THREE.IcosahedronGeometry(r, 1);
      const posAttr = geo.attributes.position;
      const v = new THREE.Vector3();
      for (let i = 0; i < posAttr.count; i++) {
        v.fromBufferAttribute(posAttr, i);
        const key = Math.round(v.x / r * 40) * 73856093 ^ Math.round(v.y / r * 40) * 19349663 ^ Math.round(v.z / r * 40) * 83492791;
        const h = seededHash(Math.abs(key) % 100000, 7);
        v.multiplyScalar(0.76 + h * 0.42);
        v.y *= 0.78; // settled, not a ball
        posAttr.setXYZ(i, v.x, v.y, v.z);
      }
      geo.computeVertexNormals();
      const mat = TK.mat.stone(color); mat.flatShading = true;
      const m = new THREE.Mesh(geo, mat);
      m.rotation.y = seededHash(Math.round(r * 100), 3) * Math.PI;
      if (pos) m.position.copy(TK.v3(pos));
      return TK.mesh.shadow(m);
    },
    // Broadleaf tree: tapered trunk, three offset canopy blobs with tonal
    // variation, contact shadow, gentle canopy sway lagging the trunk.
    tree(scale = 1, opts = {}) {
      const g = new THREE.Group();
      const trunkMat = TK.mat.wood(opts.trunk || '#5c3a1b');
      const trunk = TK.mesh.cyl(0.13, 0.22, 1.7, trunkMat, [0, 0.85, 0], 9);
      trunk.rotation.z = 0.05;
      g.add(trunk);
      const canopy = new THREE.Group();
      canopy.position.y = 1.65;
      const greens = opts.greens || ['#2f6b33', '#3a7d3e', '#27592c'];
      [[0, 0.75, 0, 0.95], [-0.62, 0.38, 0.18, 0.66], [0.58, 0.45, -0.15, 0.72], [0.08, 0.32, 0.55, 0.58]].forEach(([x, y, z, r], i) => {
        const mat = TK.mat.solid(greens[i % greens.length], 0.85); mat.flatShading = true;
        const blob = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 1), mat);
        blob.position.set(x, y, z);
        blob.scale.y = 0.82;
        canopy.add(TK.mesh.shadow(blob));
      });
      g.add(canopy);
      g.add(TK.motion.contactShadow(0.95, 0.38));
      g.scale.setScalar(scale);
      const phase = seededHash(Math.round(scale * 97), 11) * 6.28;
      g.userData.update = (t) => {
        canopy.rotation.z = MotionCore.swayLag(t, 1.15, 0.6 + phase, 0.022);
        canopy.rotation.x = MotionCore.swayLag(t, 0.9, 1.1 + phase, 0.016);
      };
      return g;
    },
    human(color = '#38bdf8', scale = 1, hasShield = false, opts = {}) {
      const g = new THREE.Group();
      // opts.seed: deterministic per-person variation (hair, beard, idle
      // phase) so crews/crowds are not clones. opts.detail:'low' drops
      // face/finger micro-meshes that are invisible at crowd scale
      // (~45 -> ~26 meshes per person; big phone-performance win).
      const seed = opts.seed || 0;
      const lowDetail = opts.detail === 'low';
      const seedHash = seededHash(Math.round(seed * 37) + 11, 43);
      // Matte cloth/skin (solid() roughness is boosted; 0.55 read as plastic).
      const bodyMat = TK.mat.solid(color, 0.72), skinMat = TK.mat.solid(opts.skin || '#f1c27d', 0.62);
      const trimMat = TK.mat.solid(opts.trim || '#334155', 0.7);
      const darkMat = TK.mat.solid('#241a12', 0.6);
      // Articulated rig: limbs hang from hip/shoulder pivots (not their own
      // centres), with knee/elbow joints and feet. All motion happens on the
      // inner `body` group so walk() never overwrites the position/rotation
      // scene code sets on the returned group. Joint heights/lengths match
      // MotionCore.GAIT exactly, so planted-foot gait math is unchanged.
      const body = new THREE.Group();
      g.add(body);
      const makeLeg = (x) => {
        const hip = new THREE.Group(); hip.position.set(x, 0.65, 0);
        hip.add(TK.mesh.cyl(0.095, 0.068, 0.33, bodyMat, [0, -0.165, 0], 10)); // trouser thigh, tapered
        const knee = new THREE.Group(); knee.position.set(0, -0.33, 0);
        if (!lowDetail) knee.add(TK.mesh.sphere(0.062, skinMat, [0, 0, 0.012], 10)); // kneecap
        knee.add(TK.mesh.cyl(0.062, 0.046, 0.32, skinMat, [0, -0.16, 0], 10)); // bare shin/calf
        if (!lowDetail) {
          const calf = TK.mesh.sphere(0.066, skinMat, [0, -0.09, -0.028], 10); calf.scale.set(0.9, 1.35, 0.9);
          knee.add(calf);
        }
        // Foot: heel + toe box with rounded toe, sole at local y=-0.32.
        knee.add(TK.mesh.box(0.115, 0.055, 0.24, trimMat, [0, -0.293, 0.045]));
        if (!lowDetail) {
          const toe = TK.mesh.sphere(0.058, trimMat, [0, -0.30, 0.155], 10); toe.scale.set(0.95, 0.55, 1.15);
          knee.add(toe);
        }
        hip.add(knee);
        body.add(hip);
        return { hip, knee };
      };
      const makeArm = (x) => {
        const shoulder = new THREE.Group(); shoulder.position.set(x, 0.53, 0);
        shoulder.add(TK.mesh.sphere(0.092, bodyMat, [0, 0.01, 0], 12)); // deltoid/shoulder cap
        shoulder.add(TK.mesh.cyl(0.068, 0.056, 0.3, bodyMat, [0, -0.15, 0], 10)); // sleeve
        const elbow = new THREE.Group(); elbow.position.set(0, -0.3, 0);
        if (!lowDetail) elbow.add(TK.mesh.sphere(0.052, skinMat, [0, 0, 0], 10));
        elbow.add(TK.mesh.cyl(0.054, 0.044, 0.26, skinMat, [0, -0.13, 0], 10));
        // Gripping hand: palm + curled fingers (torus arc) + thumb, so a
        // rope ending at the hand reads as HELD, not touching a ball.
        const hand = new THREE.Group(); hand.position.set(0, -0.29, 0.01);
        const palm = TK.mesh.sphere(0.06, skinMat, [0, 0, 0], 10); palm.scale.set(0.88, 1.18, 0.62);
        hand.add(palm);
        if (!lowDetail) {
          const fingers = new THREE.Mesh(new THREE.TorusGeometry(0.044, 0.017, 8, 14, Math.PI * 1.45), skinMat);
          fingers.position.set(0, -0.035, 0.038); fingers.rotation.set(0.5, 0, Math.PI * 0.78);
          const thumb = TK.mesh.sphere(0.026, skinMat, [x < 0 ? 0.045 : -0.045, -0.01, 0.04], 8);
          hand.add(TK.mesh.shadow(fingers), thumb);
        }
        elbow.add(hand);
        shoulder.add(elbow);
        return { shoulder, elbow, hand };
      };
      const legL = makeLeg(-0.115), legR = makeLeg(0.115);
      const upper = new THREE.Group(); upper.position.y = 0.65;
      body.add(upper);
      upper.add(TK.mesh.box(0.37, 0.19, 0.23, bodyMat, [0, 0.02, 0])); // pelvis bridges the hip gap
      // Flared kilt/tunic skirt over the hips (clothing, not a slab torso).
      const skirt = TK.mesh.cyl(0.205, 0.285, 0.26, bodyMat, [0, -0.06, 0], 14);
      skirt.scale.set(1.08, 1, 0.78);
      upper.add(skirt);
      // Tapered rounded torso + chest/shoulders (was a flat box slab).
      const torso = TK.mesh.cyl(0.205, 0.165, 0.52, bodyMat, [0, 0.33, 0], 14);
      torso.scale.set(1.12, 1, 0.68);
      upper.add(torso);
      const chest = TK.mesh.sphere(0.21, bodyMat, [0, 0.53, 0.01], 14); chest.scale.set(1.18, 0.62, 0.72);
      upper.add(chest);
      const belt = TK.mesh.cyl(0.185, 0.195, 0.085, TK.mat.wood('#4a2c11'), [0, 0.10, 0], 14);
      belt.scale.set(1.1, 1, 0.72);
      upper.add(belt);
      if (!lowDetail) upper.add(TK.mesh.cyl(0.115, 0.15, 0.09, trimMat, [0, 0.60, 0], 12)); // collar
      upper.add(TK.mesh.cyl(0.058, 0.068, 0.13, skinMat, [0, 0.66, 0], 10)); // neck
      // Head: smaller than the old 0.38-diameter ball, with jaw/nose/eyes/
      // brows/mouth/ears and a hair CAP (top/back only, face stays visible).
      const head = TK.mesh.sphere(0.158, skinMat, [0, 0.845, 0], 18); head.scale.set(0.94, 1.1, 0.98);
      upper.add(head);
      const jaw = TK.mesh.sphere(0.105, skinMat, [0, 0.745, 0.035], 12); jaw.scale.set(0.92, 0.8, 0.9);
      upper.add(jaw);
      if (!lowDetail) {
        const nose = TK.mesh.cone(0.028, 0.085, skinMat, [0, 0.83, 0.155], 8); nose.rotation.x = Math.PI / 2.25;
        upper.add(nose);
        [-0.056, 0.056].forEach(ex => {
          upper.add(TK.mesh.sphere(0.019, darkMat, [ex, 0.885, 0.138], 8)); // eye
          const brow = TK.mesh.box(0.058, 0.013, 0.014, darkMat, [ex, 0.925, 0.14]);
          brow.rotation.z = ex < 0 ? -0.14 : 0.14; // slight strain frown
          upper.add(brow);
          upper.add(TK.mesh.sphere(0.032, skinMat, [ex * 2.55, 0.845, 0], 8)); // ear
        });
        upper.add(TK.mesh.box(0.052, 0.012, 0.012, TK.mat.solid('#7c3f36', 0.6), [0, 0.762, 0.128])); // mouth
        if (seedHash > 0.55) { // beard on some, never on all
          const beard = TK.mesh.sphere(0.105, TK.mat.solid(opts.hair || '#2b2118', 0.85), [0, 0.72, 0.055], 10);
          beard.scale.set(0.9, 0.95, 0.8);
          upper.add(beard);
        }
      }
      const hairGeo = new THREE.SphereGeometry(0.166, 18, 12, 0, Math.PI * 2, 0, Math.PI * (0.5 + seedHash * 0.16));
      const hair = new THREE.Mesh(hairGeo, TK.mat.solid(opts.hair || '#2b2118', 0.85));
      hair.position.set(0, 0.862, -0.014); hair.rotation.x = -0.22; hair.scale.set(0.98, 1.05, 1.02);
      upper.add(TK.mesh.shadow(hair));
      const armL = makeArm(-0.27), armR = makeArm(0.27);
      upper.add(armL.shoulder, armR.shoulder);
      if (hasShield) {
        const helmet = TK.mesh.cone(0.19, 0.27, TK.mat.gold('#d97706'), [0, 1.0, 0], 12);
        const shield = TK.mesh.cyl(0.32, 0.32, 0.06, TK.mat.gold('#b45309'), [-0.34, 0.27, 0.16], 18);
        shield.rotation.x = Math.PI / 2;
        const spear = TK.mesh.cyl(0.024, 0.024, 1.9, TK.mat.wood(), [0.31, 0.45, 0.07], 8);
        upper.add(helmet, shield, spear);
      }
      const shadow = TK.motion.contactShadow(0.36, 0.42);
      g.add(shadow);
      g.scale.setScalar(scale);
      g.userData.parts = { body, upper, legL, legR, armL, armR, shadow };
      g.userData.hands = { left: armL.hand, right: armR.hand }; // rope endpoints grip HERE
      // Planted-foot gait (MotionCore.gait): stance foot sweeps back evenly
      // and stays on the ground, swing foot folds clear, body bobs/sways.
      // Move the group at TK.motion.strideSpeed(scale, speed) units/sec in
      // its facing direction (+Z local) for zero foot skating.
      g.userData.walk = (t, speed = 6, amount = 1) => {
        const gt = MotionCore.gait(t * speed);
        const a = TK.clamp(amount, 0, 1);
        legL.hip.rotation.x = gt.legL.hip * a;
        legL.knee.rotation.x = gt.legL.knee * a;
        legR.hip.rotation.x = gt.legR.hip * a;
        legR.knee.rotation.x = gt.legR.knee * a;
        // Shield/spear arms are loaded: they swing far less.
        armL.shoulder.rotation.x = gt.armL * a * (hasShield ? 0.25 : 1);
        armR.shoulder.rotation.x = gt.armR * a * (hasShield ? 0.4 : 1);
        armL.elbow.rotation.x = -gt.elbowL * a;
        armR.elbow.rotation.x = -gt.elbowR * a;
        armL.shoulder.rotation.z = 0.06; armR.shoulder.rotation.z = -0.06;
        body.position.y = gt.bob * a;
        body.position.x = 0.02 * Math.sin(t * speed) * a;
        body.position.z = 0;
        body.rotation.z = gt.sway * a;
        upper.rotation.y = gt.yaw * a;
        upper.rotation.x = gt.lean * a;
        shadow.scale.setScalar(0.36 * (1 - gt.bob * a * 1.6));
        shadow.material.opacity = 0.42 * (1 + gt.bob * a * 2.2);
      };
      // Standing idle: breathing, weight shift, arm micro-sway. Use this
      // for stationary figures instead of walk() (which would skate).
      const idlePhase = seededHash(Math.round(scale * 131) + Math.round(seed * 57), 5) * 6.28;
      g.userData.idle = (t) => {
        const breathe = Math.sin(t * 1.7 + idlePhase);
        body.position.y = breathe * 0.008;
        body.rotation.z = Math.sin(t * 0.55 + idlePhase) * 0.018;
        upper.rotation.x = 0.02 + breathe * 0.012;
        upper.rotation.y = Math.sin(t * 0.4 + idlePhase * 2) * 0.06;
        armL.shoulder.rotation.x = Math.sin(t * 1.7 + idlePhase) * 0.045 * (hasShield ? 0.3 : 1);
        armR.shoulder.rotation.x = -Math.sin(t * 1.7 + idlePhase) * 0.045 * (hasShield ? 0.4 : 1);
        armL.elbow.rotation.x = -0.18 - breathe * 0.03;
        armR.elbow.rotation.x = -0.18 + breathe * 0.03;
        legL.hip.rotation.x = 0.03; legR.hip.rotation.x = -0.03;
        legL.knee.rotation.x = 0.04; legR.knee.rotation.x = 0.02;
        armL.shoulder.rotation.z = 0.07; armR.shoulder.rotation.z = -0.07;
        body.position.x = 0; body.position.z = 0; upper.rotation.z = 0;
      };
      // Two-bone IK in the sagittal plane: place the HAND at a target
      // (targetY, targetZ in unscaled body space) whatever the lean is.
      // Hand-tuned shoulder/elbow angles put pull hands at y=0.66 while
      // every showcase rope ended at y~1.0 -- ropes floated above hands.
      const solveArm = (arm, lean, bodyY, bodyZ, targetY, targetZ, converge) => {
        const shY = 0.65 + bodyY + 0.53 * Math.cos(lean);
        const shZ = bodyZ + 0.53 * Math.sin(lean);
        const dy = targetY - shY, dz = targetZ - shZ;
        const D = Math.min(0.585, Math.max(0.15, Math.hypot(dy, dz)));
        const phiT = Math.atan2(dz, -dy); // forward angle from straight down
        const cosA = TK.clamp((0.09 + D * D - 0.0841) / (0.6 * D), -1, 1);
        const phi1 = phiT - Math.acos(cosA); // elbow down/back, never up
        const elY = shY - 0.3 * Math.cos(phi1), elZ = shZ + 0.3 * Math.sin(phi1);
        const phi2 = Math.atan2(targetZ - elZ, -(targetY - elY));
        arm.shoulder.rotation.x = -phi1 - lean;
        arm.shoulder.rotation.z = converge;
        arm.elbow.rotation.x = -(phi2 - phi1);
      };
      // HAULING pose (backward compatible addition): lean INTO the load,
      // both hands gripping a rope at chest height in front, staggered
      // braced feet; blends to planted-foot gait while `stepping` > 0.
      // strain 0..1 (from TK.motion.haulCycle), phase = gait phase (rad).
      // Facing is local +Z (direction of travel); rope comes over the
      // shoulder to the hands. Hand grip point ~= local [+-0.20, 0.95, 0.62].
      g.userData.pull = (strain = 0.7, stepping = 0, phase = 0) => {
        const st = TK.clamp(strain), step = TK.clamp(stepping);
        const gt = MotionCore.gait(phase);
        const lean = 0.16 + 0.40 * st;
        upper.rotation.x = lean;
        upper.rotation.y = 0.05 * Math.sin(phase) * step;
        upper.rotation.z = 0.02 * Math.sin(phase * 0.5) * st;
        body.position.y = -0.045 * st + gt.bob * step;
        body.position.x = 0.015 * Math.sin(phase) * step;
        body.position.z = -0.055 * st; // hips hang back against the rope
        body.rotation.z = gt.sway * step;
        // Hands grip the rope ahead of the chest (y~0.95, z~0.62
        // unscaled; showcase rope endpoints match this point). Further
        // from the shoulder than a chest-hug grip, so elbows bend ~50deg
        // like real hauling instead of folding double.
        const handY = 0.92 + 0.05 * st, handZ = 0.66 - 0.05 * st;
        solveArm(armL, lean, body.position.y, body.position.z, handY, handZ + gt.armL * 0.05 * step, 0.35);
        solveArm(armR, lean, body.position.y, body.position.z, handY, handZ + gt.armR * 0.05 * step, -0.35);
        // Braced stagger (front foot planted, back leg driving) <-> gait.
        legL.hip.rotation.x = TK.lerp(-0.40, gt.legL.hip, step);
        legL.knee.rotation.x = TK.lerp(0.34, gt.legL.knee, step);
        legR.hip.rotation.x = TK.lerp(0.44, gt.legR.hip, step);
        legR.knee.rotation.x = TK.lerp(0.14, gt.legR.knee, step);
        shadow.scale.setScalar(0.38);
        shadow.material.opacity = 0.44;
      };
      // PUSHING pose: arms extended to the load, lean through the hands.
      g.userData.push = (strain = 0.7, stepping = 0, phase = 0) => {
        const st = TK.clamp(strain), step = TK.clamp(stepping);
        const gt = MotionCore.gait(phase);
        upper.rotation.x = 0.22 + 0.34 * st;
        upper.rotation.y = 0; upper.rotation.z = 0;
        body.position.set(0, -0.03 * st + gt.bob * step, 0.04 * st);
        body.rotation.z = gt.sway * step;
        // Palms stay planted on the load face (y~0.92, z~0.72, arms
        // extended) at every strain: the body leans through fixed hands
        // instead of hands sinking to y=0.70 and spearing the block.
        solveArm(armL, upper.rotation.x, body.position.y, body.position.z, 0.92, 0.72 + gt.armL * 0.04 * step, 0.18);
        solveArm(armR, upper.rotation.x, body.position.y, body.position.z, 0.92, 0.72 + gt.armR * 0.04 * step, -0.18);
        legL.hip.rotation.x = TK.lerp(-0.34, gt.legL.hip, step);
        legL.knee.rotation.x = TK.lerp(0.30, gt.legL.knee, step);
        legR.hip.rotation.x = TK.lerp(0.48, gt.legR.hip, step);
        legR.knee.rotation.x = TK.lerp(0.16, gt.legR.knee, step);
      };
      // GRIP/CLIMB pose: both hands up gripping a rope overhead in front,
      // knees bent around it. amount 0..1.
      g.userData.grip = (amount = 1, t = 0) => {
        const a = TK.clamp(amount);
        upper.rotation.x = 0.14 * a; upper.rotation.y = 0; upper.rotation.z = 0.03 * Math.sin(t * 2.1) * a;
        body.position.set(0, -0.02 * a, 0.03 * a);
        body.rotation.z = 0.02 * Math.sin(t * 1.7) * a;
        // Hands ON the rope line (z~0.16 in front of the chest, staggered
        // heights), not 0.44 in front of it gripping air.
        solveArm(armL, upper.rotation.x, body.position.y, body.position.z,
          TK.lerp(0.78, 1.42, a), TK.lerp(0.38, 0.16, a), 0.12 * a);
        solveArm(armR, upper.rotation.x, body.position.y, body.position.z,
          TK.lerp(0.78, 1.34, a), TK.lerp(0.38, 0.16, a), -0.12 * a);
        legL.hip.rotation.x = -0.55 * a; legL.knee.rotation.x = 0.85 * a;
        legR.hip.rotation.x = 0.18 * a; legR.knee.rotation.x = 0.45 * a;
      };
      return g;
    },
    palmTree(scale = 1) {
      const g = new THREE.Group();
      const trunkMat = TK.mat.wood('#784b23');
      // Curved trunk from stacked, shrinking segments leaning progressively.
      let px = 0, py = 0;
      for (let i = 0; i < 5; i++) {
        const seg = TK.mesh.cyl(0.20 - i * 0.022, 0.24 - i * 0.022, 0.58, trunkMat, [px, py + 0.29, 0], 10);
        seg.rotation.z = -0.05 * i;
        g.add(seg);
        px += 0.05 * i * 0.55; py += 0.55;
      }
      const leafMat = TK.mat.solid('#15803d', 0.7);
      const leafMat2 = TK.mat.solid('#16a34a', 0.7);
      // Crown group so fronds sway with lag while the trunk stays planted.
      const crown = new THREE.Group();
      crown.position.set(px, py + 0.12, 0);
      g.add(crown);
      // Tapered frond geometry (flattened cone, base at origin, tip +x):
      // reads as a leaf, not a plank.
      const frondGeo = new THREE.ConeGeometry(0.17, 1.65, 6);
      frondGeo.rotateZ(-Math.PI / 2);
      frondGeo.scale(1, 0.16, 1);
      frondGeo.translate(0.8, 0, 0);
      for (let i = 0; i < 9; i++) {
        const pivot = new THREE.Group();
        pivot.rotation.y = (i * Math.PI * 2) / 9 + (i % 2) * 0.22;
        const leaf = new THREE.Mesh(frondGeo, i % 2 ? leafMat2 : leafMat);
        leaf.rotation.z = -0.34 - (i % 3) * 0.13; // droop away from crown
        pivot.add(TK.mesh.shadow(leaf));
        crown.add(pivot);
      }
      [[0.14, -0.17, 0.1], [-0.1, -0.2, -0.12], [0.02, -0.22, 0.16]].forEach(([cx, cy, cz]) => {
        crown.add(TK.mesh.sphere(0.11, TK.mat.solid('#5c3a1b', 0.7), [cx, cy, cz], 10));
      });
      g.add(TK.motion.contactShadow(0.8, 0.35));
      g.scale.setScalar(scale);
      g.userData.update = (t) => {
        crown.rotation.z = MotionCore.swayLag(t, 1.25, 0.7, 0.035);
        crown.rotation.x = MotionCore.swayLag(t, 1.0, 1.3, 0.025);
      };
      return g;
    }
  },
  gltf: {
    catalog: {
      soldier: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/Soldier.glb',
      robot: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/RobotExpressive/RobotExpressive.glb',
      horse: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/Horse.glb',
      fox: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Fox/glTF-Binary/Fox.glb',
      helmet: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/DamagedHelmet/glTF-Binary/DamagedHelmet.glb',
      lantern: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Lantern/glTF-Binary/Lantern.glb',
      car: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/ToyCar/glTF-Binary/ToyCar.glb'
    },
    _cache: new Map(),
    _loader: new GLTFLoader(),
    add(nameOrUrl, parentGroup, opts = {}) {
      const url = TK.gltf.catalog[nameOrUrl] || nameOrUrl;
      const holder = new THREE.Group();
      if (opts.pos) holder.position.copy(TK.v3(opts.pos));
      if (opts.scale) holder.scale.setScalar(opts.scale);
      if (opts.rotY) holder.rotation.y = opts.rotY;
      parentGroup.add(holder);

      const attach = (gltf) => {
        const clone = SkeletonUtils.clone(gltf.scene);
        clone.traverse(c => {
          if (!c.isMesh) return;
          c.castShadow = true; c.receiveShadow = true;
          const mats = Array.isArray(c.material) ? c.material : [c.material];
          mats.forEach(m => {
            if (!m) return;
            if (m.map) { m.map.colorSpace = THREE.SRGBColorSpace; m.map.anisotropy = 8; }
            if ('envMapIntensity' in m) m.envMapIntensity = 0.65;
          });
        });
        holder.add(clone);
        if (gltf.animations && gltf.animations.length) {
          const mixer = new THREE.AnimationMixer(clone);
          const clip = (opts.anim && THREE.AnimationClip.findByName(gltf.animations, opts.anim)) || gltf.animations[0];
          const action = mixer.clipAction(clip);
          action.play();
          holder.userData.setTime = (t) => mixer.setTime(Math.max(0, t - (opts.startAt || 0)) * (opts.speed || 1) + (opts.offset || 0));
        }
        if (typeof renderPreview === 'function') renderPreview();
      };

      if (TK.gltf._cache.has(url)) attach(TK.gltf._cache.get(url));
      else TK.gltf._loader.load(url, (gltf) => { TK.gltf._cache.set(url, gltf); attach(gltf); });
      return holder;
    }
  },

  prefab: {
    pyramid(opts = {}) {
      const layers = opts.layers || 11, blockH = opts.blockH || 0.46, blockW = opts.blockW || 0.72;
      const g = new THREE.Group(), blocks = [];
      for (let y = 0; y < layers; y++) {
        const side = layers - y;
        for (let ix = 0; ix < side; ix++) {
          for (let iz = 0; iz < side; iz++) {
            if (ix === 0 || ix === side - 1 || iz === 0 || iz === side - 1 || y >= layers - 3) {
              blocks.push({
                px: (ix - (side - 1) / 2) * blockW,
                py: y * blockH + blockH / 2,
                pz: (iz - (side - 1) / 2) * blockW,
                layer: y
              });
            }
          }
        }
      }
      const inst = new THREE.InstancedMesh(
        new RoundedBoxGeometry(blockW * 0.96, blockH * 0.94, blockW * 0.96, 1, 0.028),
        TK.mat.stone(opts.color || '#dfb873'),
        blocks.length
      );
      inst.castShadow = true; inst.receiveShadow = true;
      g.add(inst);
      // Per-block tonal variation (instance colour multiplies the stone
      // texture): a real stack is never one flat colour. Deterministic.
      {
        const c = new THREE.Color();
        blocks.forEach((b, i) => {
          const h = seededHash(i * 3 + b.layer * 131, 17);
          const tone = 0.86 + h * 0.24;
          c.setRGB(tone, tone * (0.97 + seededHash(i, 19) * 0.05), tone * (0.92 + seededHash(i, 23) * 0.08));
          inst.setColorAt(i, c);
        });
        if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      }
      // Capstone base side = r*sqrt(2) ~= top block width (0.72): the old
      // r=0.62 overhung the top course on every side.
      const capstone = TK.mesh.cone(0.52, 0.75, TK.mat.gold('#facc15'), [0, layers * blockH + 0.35, 0], 4);
      const capDust = TK.fx.dustBurst([0, layers * blockH + 0.06, 0], 1.5, '#e8d5a8');
      const baseDust = TK.fx.dustBurst([0, 0.12, 0], 3.2, '#e0c896');
      g.add(capDust, baseDust);
      capstone.rotation.y = Math.PI / 4;
      g.add(capstone);
      const dummy = new THREE.Object3D();
      // Per-block schedule: stagger is a hash of the column (px,pz), so the
      // block above a column always starts exactly one layer-step after the
      // block below it. Identical gravity-drop curves, time-shifted, can
      // never interpenetrate: the upper block stays >= one block-height
      // above the lower one for the whole fall.
      blocks.forEach(b => {
        const h = Math.sin(b.px * 12.9898 + b.pz * 78.233) * 43758.5453;
        b.start = (b.layer / layers) * 0.58 + (h - Math.floor(h)) * 0.06;
        b.dur = 0.12;
      });
      let _lastStackP = null;
      g.userData.animateStack = (p) => {
        if (p === _lastStackP) return; // unchanged frame: no matrix rewrites
        _lastStackP = p;
        blocks.forEach((b, i) => {
          const q = (p - b.start) / b.dur;
          if ((q <= 0 && b._hidden) || (q > 1.35 && b._done)) return; // settled/hidden: skip
          b._hidden = q <= 0; b._done = q > 1.35;
          // Gravity fall (accelerating), then a squash settle on contact.
          // y is clamped at the slot: a block can never sink into the stack.
          const y = b.py + MotionCore.dropOffset(q, 0.38); // lowered into the slot, not dropped from the sky
          const pulse = MotionCore.impactPulse(q);
          const squashY = 1 - pulse * 0.055;
          // Centre shifts with squash so the block's bottom stays planted
          // on the layer below instead of sinking into it.
          dummy.position.set(b.px, Math.max(b.py, y) + (squashY - 1) * blockH * 0.47, b.pz);
          // Slight yaw while falling that aligns exactly at contact:
          // dropped blocks are never perfectly registered mid-air.
          dummy.rotation.set(0, q > 0 && q < 1 ? (1 - q) * (seededHash(Math.round((b.px + 9) * 40) + Math.round((b.pz + 9) * 7), 29) - 0.5) * 0.07 : 0, 0);
          if (q <= 0) dummy.scale.setScalar(0.0001);
          else {
            // Grow in over the first slice instead of popping into existence; lateral squash
            // stays inside the 4% mortar gap so neighbours never overlap.
            const grow = Math.min(1, q / 0.10);
            dummy.scale.set((1 + pulse * 0.03) * grow, squashY * grow, (1 + pulse * 0.03) * grow);
          }
          dummy.updateMatrix();
          inst.setMatrixAt(i, dummy.matrix);
        });
        inst.instanceMatrix.needsUpdate = true;
        const capQ = (p - 0.74) / 0.16;
        const capY = layers * blockH + 0.35;
        capstone.visible = capQ > 0;
        const capPulse = MotionCore.impactPulse(capQ);
        const capSquashY = 1 - capPulse * 0.08;
        capstone.position.y = Math.max(capY, capY + MotionCore.dropOffset(capQ, 0.5)) + (capSquashY - 1) * 0.375;
        capstone.scale.set(1 + capPulse * 0.05, capSquashY, 1 + capPulse * 0.05);
        // Dust only on contact: capstone landing (capQ=1 at p=0.90) and a
        // low base puff as the stack completes. Age in approx. seconds.
        capDust.userData.update((p - 0.90) * 5.2);
        baseDust.userData.update((p - 0.86) * 5.2);
      };
      g.userData.animateStack(1);
      return g;
    },

    trojanHorse(opts = {}) {
      const g = new THREE.Group();
      const woodMain = TK.mat.wood('#8b5a2b'), woodDark = TK.mat.wood('#5c3a1b');
      const bodyMat = opts.xray ? TK.mat.glass('#f59e0b', 0.24) : woodMain;
      // Inner body group carries roll bob/creak; wheels + axles stay
      // planted on the ground (animateRoll never lifts a wheel).
      const body = new THREE.Group();
      g.add(body);
      body.add(TK.mesh.box(4.6, 0.32, 2.6, woodDark, [0, 0.58, 0]));
      const wheels = [];
      // Outer tyre radius = rim 0.56 + tube 0.099; centre at that height
      // so wheels touch the ground instead of sinking into it, and
      // wheelRadius matches for slip-free rolling (distance / radius).
      // Wheels sit OUTBOARD of the platform (half-depth 1.3): at the old
      // z=+-1.32 the hub/spokes interpenetrated the platform edge.
      [[-1.6, -1.5], [1.6, -1.5], [-1.6, 1.5], [1.6, 1.5]].forEach(([wx, wz]) => {
        const w = TK.mesh.wheel(0.56, 0.22, 8, woodDark, [wx, 0.66, wz]);
        wheels.push(w);
        g.add(w);
      });
      [-1.6, 1.6].forEach(ax => {
        g.add(TK.mesh.cyl(0.09, 0.09, 3.1, woodDark, [ax, 0.66, 0], 10).rotateX(Math.PI / 2)); // axle
      });
      g.userData.wheels = wheels;
      g.userData.wheelRadius = 0.66;
      // Iron tow eyelets on the platform front: hauling ropes attach to
      // hardware, not to a bare plank face.
      [-0.75, 0.75].forEach(ez => {
        const eye = new THREE.Mesh(new THREE.TorusGeometry(0.11, 0.03, 8, 16), TK.mat.metal('#475569', 0.35));
        eye.position.set(2.32, 0.72, ez); eye.rotation.y = Math.PI / 2;
        body.add(TK.mesh.shadow(eye));
      });
      [[-1.25, -0.82], [1.25, -0.82], [-1.25, 0.82], [1.25, 0.82]].forEach(([lx, lz]) => {
        body.add(TK.mesh.box(0.52, 2.2, 0.52, woodDark, [lx, 1.72, lz]));
      });
      // Cross-braces between legs (siege timber, not table legs)
      [-0.82, 0.82].forEach(lz => {
        body.add(TK.mesh.rope([-1.25, 0.85, lz], [1.25, 2.55, lz], 0.07, woodDark));
        body.add(TK.mesh.rope([-1.25, 2.55, lz], [1.25, 0.85, lz], 0.07, woodDark));
      });
      const belly = new THREE.Mesh(new THREE.CylinderGeometry(1.38, 1.38, 3.9, 20), bodyMat);
      belly.rotation.z = Math.PI / 2; belly.position.set(0, 3.35, 0);
      body.add(belly);
      // Rounded chest/rump so the barrel caps do not read as flat discs.
      [-1.92, 1.92].forEach(cx => {
        const cap = TK.mesh.sphere(1.34, bodyMat, [cx, 3.35, 0], 20);
        cap.scale.set(0.42, 1, 1);
        body.add(cap);
      });
      for (let x = -1.7; x <= 1.7; x += 0.68) {
        const rib = new THREE.Mesh(new THREE.TorusGeometry(1.4, 0.06, 10, 28), woodDark);
        rib.rotation.y = Math.PI / 2; rib.position.set(x, 3.35, 0);
        body.add(rib);
      }
      // Belly hatch outline on the camera side (+z): the famous door.
      const hatch = TK.mesh.box(1.15, 1.35, 0.07, woodDark, [-0.15, 3.05, 1.34]);
      hatch.rotation.x = 0.18;
      body.add(hatch);
      const neck = TK.mesh.box(0.95, 2.2, 0.85, bodyMat, [1.65, 4.6, 0]); neck.rotation.z = -0.35;
      const head = TK.mesh.box(1.45, 0.82, 0.82, bodyMat, [2.32, 5.55, 0]); head.rotation.z = -0.25;
      const earL = TK.mesh.cone(0.16, 0.45, woodDark, [1.95, 6.1, -0.28], 6);
      const earR = TK.mesh.cone(0.16, 0.45, woodDark, [1.95, 6.1, 0.28], 6);
      const mane = TK.mesh.box(0.28, 2.1, 0.2, woodDark, [1.28, 4.85, 0]); mane.rotation.z = -0.35;
      const muzzle = TK.mesh.box(0.7, 0.55, 0.6, bodyMat, [2.95, 5.32, 0]); muzzle.rotation.z = -0.25;
      body.add(neck, head, earL, earR, mane, muzzle);
      // Eyes + nostrils: small dark insets that make the head read.
      [-0.43, 0.43].forEach(ez => {
        body.add(TK.mesh.sphere(0.075, TK.mat.solid('#1c1005', 0.35), [2.62, 5.72, ez], 10));
        body.add(TK.mesh.sphere(0.055, TK.mat.solid('#1c1005', 0.4), [3.24, 5.22, ez * 0.55], 8));
      });
      // Tail on a pivot at its root so it can sway with lag (rotating the
      // centred box used to swing its top through the rump).
      const tailPivot = new THREE.Group();
      tailPivot.position.set(-2.25, 3.6, 0);
      const tail = TK.mesh.box(0.32, 1.9, 0.42, woodDark, [-0.18, -0.85, 0]);
      tailPivot.add(tail);
      tailPivot.rotation.z = 0.22;
      body.add(tailPivot);
      const soldiers = [];
      if (opts.xray) {
        body.add(TK.mesh.box(3.6, 0.14, 2.0, woodDark, [0, 2.42, 0]));
        for (let i = 0; i < 10; i++) {
          const s = TK.mesh.human('#dc2626', 0.6, true, { seed: i + 3, detail: 'low' });
          s.position.set(-1.3 + Math.floor(i / 2) * 0.65, 2.48, i % 2 === 0 ? -0.42 : 0.42);
          body.add(s);
          soldiers.push(s);
        }
        body.add(TK.mesh.box(1.1, 0.12, 1.1, TK.mat.glow('#ef4444', 1.3), [0, 2.34, 0]));
      }
      TK.mesh.shadow(g); // belly/ribs are raw meshes: give them shadows too (glass/blobs excluded)
      // Roll by DISTANCE travelled: slip-free wheels, body bob locked to
      // wheel rotation, tail/head lag. Pure function of distance.
      let _lastRoll = null;
      g.userData.animateRoll = (distance) => {
        if (distance === _lastRoll) return;
        _lastRoll = distance;
        const rot = MotionCore.rollRotation(distance, g.userData.wheelRadius);
        wheels.forEach(w => { w.rotation.z = rot; });
        body.position.y = MotionCore.wheelBob(distance, g.userData.wheelRadius, 0.02);
        body.rotation.z = Math.sin(distance * 1.7) * 0.006; // timber creak pitch
        body.rotation.x = Math.sin(distance * 1.3 + 0.8) * 0.005;
        tailPivot.rotation.z = 0.22 + Math.sin(distance * 2.1 - 0.9) * 0.07;
        tailPivot.rotation.x = Math.sin(distance * 1.6 - 0.5) * 0.05;
      };
      g.userData.animateRoll(0);
      // Hidden crew breathe/shift (xray shot); no-op when not xray.
      g.userData.idleCrew = (t) => soldiers.forEach((s, i) => s.userData.idle(t + i * 0.7));
      return g;
    },

    trebuchet() {
      const g = new THREE.Group();
      // Inner frame carries recoil shake; scene position stays untouched.
      const frame = new THREE.Group();
      g.add(frame);
      const timber = TK.mat.wood('#7c4a21'), iron = TK.mat.metal('#475569', 0.3);
      frame.add(TK.mesh.box(5.2, 0.35, 3.0, timber, [0, 0.2, 0]));
      [-1.05, 1.05].forEach(z => {
        frame.add(TK.mesh.box(0.34, 4.3, 0.34, timber, [0, 2.25, z]));
        frame.add(TK.mesh.box(0.28, 4.5, 0.28, timber, [-1.15, 2.2, z]).rotateZ(-0.46));
        frame.add(TK.mesh.box(0.28, 4.5, 0.28, timber, [1.15, 2.2, z]).rotateZ(0.46));
        // Rope lashings from axle height down to the base corners.
        frame.add(TK.mesh.rope([0, 3.9, z], [-2.35, 0.42, z], 0.035));
        frame.add(TK.mesh.rope([0, 3.9, z], [2.35, 0.42, z], 0.035));
      });
      // Iron bands on the uprights
      [-1.05, 1.05].forEach(z => [1.1, 3.3].forEach(y => {
        frame.add(TK.mesh.box(0.4, 0.14, 0.4, iron, [0, y, z]));
      }));
      frame.add(TK.mesh.cyl(0.18, 0.18, 2.6, iron, [0, 4.1, 0], 16).rotateX(Math.PI / 2));
      const armPivot = new THREE.Group();
      armPivot.position.set(0, 4.1, 0);
      frame.add(armPivot);
      const armMesh = TK.mesh.box(6.8, 0.32, 0.32, timber, [-1.5, 0, 0]);
      armPivot.add(armMesh);
      armPivot.add(TK.mesh.box(0.5, 0.44, 0.44, iron, [0, 0, 0])); // axle hub
      const bucket = new THREE.Group();
      bucket.position.set(1.7, 0, 0);
      bucket.add(TK.mesh.box(1.25, 1.5, 1.25, timber, [0, -1.15, 0]));
      bucket.add(TK.mesh.box(1.3, 0.16, 1.3, iron, [0, -0.5, 0]));
      // Visible fill: the counterweight is rocks/earth, not a solid block.
      [[-0.3, -0.38, -0.25, 0.34], [0.28, -0.36, 0.2, 0.38], [0.02, -0.3, -0.32, 0.3], [-0.15, -0.28, 0.34, 0.28]].forEach(([x, y, z, r]) => {
        bucket.add(TK.mesh.rock(r, '#6b6257', [x, y, z]));
      });
      armPivot.add(bucket);
      // Projectile lives in trebuchet space (not on the arm) so it can leave
      // the sling: before release it is placed on the arm analytically,
      // after release it flies a gravity arc, bounces and rolls to a stop.
      const projectile = TK.mesh.rock(0.46, '#7d7264', [-4.8, 3.7, 0]);
      frame.add(projectile);
      const projShadow = TK.motion.groundShadow(projectile, { radius: 0.55, opacity: 0.45 });
      // Sling rope from arm tip to the stone (visible until release).
      const sling = TK.mesh.rope([-4.9, 4.1, 0], [-4.8, 3.7, 0], 0.032);
      frame.add(sling);
      const landDust = TK.fx.dustBurst([0, 0.1, 0], 1.6, '#c9b48c');
      frame.add(landDust);
      // Sling trough rails on the ground where the cocked stone rests
      // (it used to float at y=1.37 held by nothing but a short rope).
      [-0.35, 0.35].forEach(z => frame.add(TK.mesh.box(1.3, 0.12, 0.12, timber, [-3.13, 0.06, z])));
      const RELEASE_ANGLE = 0.65;
      const armPoint = (angle) => {
        const th = -angle, lx = -4.8, ly = -0.4;
        return [lx * Math.cos(th) - ly * Math.sin(th), 4.1 + lx * Math.sin(th) + ly * Math.cos(th), 0];
      };
      const releasePos = armPoint(RELEASE_ANGLE);
      // Tangent to the arm's arc at release, scaled to a throwing speed.
      const rel = [releasePos[0], releasePos[1] - 4.1];
      const relLen = Math.hypot(rel[0], rel[1]) || 1;
      const releaseVel = [(rel[1] / relLen) * 7.4, (-rel[0] / relLen) * 7.4, 0]; // lands x~3.6, clear of the frame's own base
      const _probe = MotionCore.ballistic(releasePos, releaseVel, 10, { radius: 0.44, bounce: 0.15 });
      const landImpact = MotionCore.ballistic(releasePos, releaseVel, _probe.impactTime || 0, { radius: 0.44, bounce: 0.15 });
      g.userData.projectile = projectile;
      g.userData.animateSwing = (p) => {
        const q = (p - 0.28) / 0.45;
        // Anticipation, then acceleration THROUGH release (easeInOut used to
        // decelerate exactly when the stone should be fastest), then a
        // follow-through overshoot that settles.
        const swing = MotionCore.launchEase(q);
        const angle = TK.lerp(-0.78, 0.95, swing); // cocked: stone centre y~0.45, resting in the trough
        armPivot.rotation.z = -angle;
        // Counterweight bucket hangs from its pivot and lags the arm a little.
        const swingVel = MotionCore.launchEase(q + 0.01) - swing;
        bucket.rotation.z = angle - TK.clamp(swingVel * 6, -0.16, 0.16);
        // Arm flex under load: bends back while accelerating, whips
        // forward at release (sign follows swing velocity).
        armMesh.rotation.z = TK.clamp(swingVel * 2.2, -0.05, 0.05);
        if (angle < RELEASE_ANGLE) {
          const pos = armPoint(angle);
          projectile.position.set(pos[0], pos[1], pos[2]);
          sling.visible = true;
          // Re-aim the sling rope arm-tip -> stone.
          const tip = armPoint(angle); tip[1] += 0.4;
          const mid = [(tip[0] + pos[0]) / 2, (tip[1] + pos[1]) / 2, 0];
          sling.position.set(mid[0], mid[1], 0);
          sling.scale.y = Math.max(0.2, Math.hypot(tip[0] - pos[0], tip[1] - pos[1]) / 0.41);
          sling.rotation.z = Math.atan2(tip[0] - pos[0], tip[1] - pos[1]) * -1;
          landDust.userData.update(-1);
          frame.position.set(0, 0, 0);
        } else {
          sling.visible = false;
          // Seconds since release, approximated from shot progress so the
          // flight stays a pure function of p (scrub/export safe).
          const qRel = 0.18 + 0.64 * Math.pow((RELEASE_ANGLE + 0.78) / 1.73, 1 / 2.4);
          const dt = Math.max(0, (q - qRel) * 0.45 * 6.0);
          const flight = MotionCore.ballistic(releasePos, releaseVel, dt, { radius: 0.44, bounce: 0.15 });
          projectile.position.set(flight.pos[0], flight.pos[1], flight.pos[2]);
          projectile.rotation.z = MotionCore.rollRotation(flight.pos[0] - releasePos[0], 0.44);
          // Frame recoil at release + dust where the stone first lands.
          const shake = MotionCore.impactShake(dt, 900);
          frame.position.set(shake.x * 0.5, Math.abs(shake.y) * 0.35, 0);
          landDust.position.set(landImpact.pos[0], 0.1, 0); // precomputed once above
          landDust.userData.update(dt - (flight.impactTime || 0));
        }
        projShadow.userData.update(0);
      };
      g.userData.animateSwing(0);
      return g;
    },

    obelisk(opts = {}) {
      const g = new THREE.Group();
      const pivot = new THREE.Group();
      g.add(pivot);
      const stone = TK.mat.stone(opts.color || '#d97706');
      pivot.add(TK.mesh.cyl(0.28, 0.52, 5.2, stone, [0, 2.6, 0], 4).rotateY(Math.PI / 4));
      pivot.add(TK.mesh.cone(0.31, 0.65, TK.mat.gold('#facc15'), [0, 5.5, 0], 4).rotateY(Math.PI / 4)); // base matches shaft top width
      // Rope collar at the attach height: ropes wrap hardware, they do
      // not emerge from inside the stone.
      const collar = new THREE.Mesh(new THREE.TorusGeometry(0.30, 0.045, 8, 20), TK.mat.rope());
      collar.position.y = 4.3; collar.rotation.x = Math.PI / 2;
      pivot.add(TK.mesh.shadow(collar));
      g.add(TK.mesh.box(1.6, 0.5, 1.6, TK.mat.stone('#94a3b8'), [0, 0.25, 0]));
      // Hauling crew: the obelisk rises ONLY because these workers pull.
      // Ropes run shaft -> each crew pair's hands (dynamic, sag under low
      // tension); crew steps back first, load follows (haulCycle).
      // One rope per crew member (was 2 ropes for 4 workers: half the
      // crew pulled on air).
      const ropes = [0, 1, 2, 3].map(() => TK.mesh.dynamicRope(12, 0.035));
      const raiseDust = TK.fx.dustBurst([0, 0.12, 0], 1.8, '#d9c49a');
      g.add(...ropes, raiseDust);
      const crew = [];
      [[3.15, 1.55], [3.95, 1.85], [3.15, -1.55], [3.95, -1.85]].forEach(([cx, cz]) => {
        const w = TK.mesh.human('#f59e0b', 0.62, false, { seed: crew.length + 5 });
        w.position.set(cx, 0, cz);
        w.rotation.y = Math.PI / 2; // facing +x, away from the shaft, leaning into the rope
        g.add(w);
        crew.push({ w, cx, cz });
      });
      g.userData.animateRaise = (p) => {
        const haul = MotionCore.haulCycle(p, 3);
        // Haul up with a slight overshoot past vertical, then settle back:
        // heavy things do not stop dead on the mark. Pivot height tracks
        // the shaft's underside: lying, it rests on the ground; vertical,
        // its base sits ON the 0.5-high pedestal instead of inside it.
        // Rotation is driven by haul.load: flat while the crew re-grips.
        const rot = TK.lerp(1.25, 0, MotionCore.settle(haul.load, 0.55));
        pivot.rotation.z = rot;
        const sn = Math.sin(Math.abs(rot));
        pivot.position.y = 0.40 * sn + 0.5 * (1 - sn);
        // Lying, the base end rests at the pedestal edge; vertical, it
        // centres on the pedestal. (Fixed x=0 buried the shaft in it.)
        pivot.position.x = -0.55 * sn;
        const ax = pivot.position.x - Math.sin(rot) * 4.3, ay = pivot.position.y + Math.cos(rot) * 4.3;
        const back = haul.crew * 0.55; // crew steps back as they haul
        const phase = (back / TK.motion.strideSpeed(0.62, 7)) * 7;
        crew.forEach((c, i) => {
          c.w.position.x = c.cx + back;
          c.w.userData.pull(haul.strain, haul.stepping, phase + i * 0.4);
        });
        // Ropes collar -> each worker's grip point (hand ~= +0.38x, 0.59y at scale .62)
        crew.forEach((c, i) => {
          ropes[i].userData.update([ax, ay, Math.sign(c.cz) * 0.18],
            [c.w.position.x + 0.38, 0.59, c.cz], { tension: 0.25 + 0.75 * haul.strain });
        });
        raiseDust.userData.update((p - 0.93) * 6); // dust as it seats home
      };
      g.userData.animateRaise(0);
      return g;
    },

    ship(opts = {}) {
      const g = new THREE.Group(), len = opts.length || 7.2;
      const wood = TK.mat.wood(opts.color || '#6b4226');
      // Inner hull group carries bob/roll so animateRow never overwrites a
      // position/rotation set by scene code on the returned group.
      const hull = new THREE.Group();
      g.add(hull);
      hull.add(TK.mesh.boatHull(len, 2.2, 1.2, wood, [0, 0.02, 0])); // keel below waterline: was floating with bottom at y~0
      // Keel plank + gunwale rails so the hull edge reads against water.
      hull.add(TK.mesh.box(len * 0.66, 0.12, 0.22, TK.mat.wood('#4a2c11'), [0, 0.16, 0]));
      [-0.72, 0.72].forEach(z => {
        hull.add(TK.mesh.box(len * 0.62, 0.1, 0.14, TK.mat.wood('#4a2c11'), [0, 1.58, z]));
      });
      [-0.62, 0.62].forEach(z => hull.add(TK.mesh.box(len * 0.62, 0.1, 0.24, TK.mat.wood('#8b5a2b'), [0, 1.62, z]))); // narrow side decks, clear of rower heads
      [-1.14, 0.36, 1.86].forEach(x => hull.add(TK.mesh.box(0.34, 0.09, 1.35, TK.mat.wood('#8b5a2b'), [x, 1.08, 0]))); // benches under rower hips
      hull.add(TK.mesh.cyl(0.11, 0.14, 4.8, wood, [0, 2.7, 0], 12));
      // Billowing striped sail: segmented plane, vertices displaced by a
      // belly curve + travelling ripple in animateRow (deterministic in t).
      const sailGroup = new THREE.Group();
      sailGroup.position.set(0.22, 3.1, 0);
      hull.add(sailGroup);
      const sailGeo = new THREE.PlaneGeometry(2.9, 2.7, 14, 10);
      sailGeo.rotateY(Math.PI / 2); // width now along z, normal along x
      const sailBase = sailGeo.attributes.position.array.slice();
      const sail = new THREE.Mesh(sailGeo, TK.mat.sail(opts.sailColor || '#dc2626'));
      sailGroup.add(TK.mesh.shadow(sail));
      [1.38, -1.36].forEach(y => {
        sailGroup.add(TK.mesh.cyl(0.045, 0.045, 3.15, wood, [0, y, 0], 8).rotateX(Math.PI / 2));
      });
      // Rigging: masthead to bow/stern, sail corners to deck.
      hull.add(TK.mesh.rope([0, 5.05, 0], [len * 0.46, 1.55, 0], 0.028));
      hull.add(TK.mesh.rope([0, 5.05, 0], [-len * 0.46, 1.55, 0], 0.028));
      [-1.42, 1.42].forEach(z => {
        hull.add(TK.mesh.rope([0.22, 1.78, z], [-len * 0.34, 1.6, z * 0.45], 0.026));
      });
      // Pennant at the masthead, fluttering with lag.
      const flagPivot = new THREE.Group();
      flagPivot.position.set(0, 5.12, 0);
      const flag = TK.mesh.box(0.85, 0.2, 0.03, TK.mat.solid(opts.sailColor || '#dc2626', 0.7), [-0.44, 0, 0]);
      flagPivot.add(flag);
      hull.add(flagPivot);
      // Dragon-head prow post (stylised curl) at the bow.
      const prow = TK.mesh.cyl(0.07, 0.11, 1.5, wood, [len * 0.47, 1.85, 0], 9);
      prow.rotation.z = -0.5;
      hull.add(prow);
      hull.add(TK.mesh.sphere(0.17, TK.mat.gold('#b45309'), [len * 0.47 + 0.36, 2.52, 0], 12));
      const oars = [];
      for (let i = -3; i <= 3; i++) {
        [-0.82, 0.82].forEach(side => {
          // Shields ON the gunwale (hull half-width ~0.72 at deck height;
          // the old z=+-0.95 floated them clear of the hull).
          const shield = TK.mesh.cyl(0.28, 0.28, 0.06, TK.mat.gold('#f59e0b'), [i * 0.75, 1.28, side], 16);
          shield.rotation.x = Math.PI / 2;
          hull.add(shield);
          hull.add(TK.mesh.sphere(0.09, TK.mat.metal('#475569'), [i * 0.75, 1.28, side + Math.sign(side) * 0.05], 10));
        });
      }
      // Oars ONLY where a rower grips one (was 14 oars, 6 rowers: eight
      // oars rowed themselves). Three per side, matched to the benches.
      [-1.5, 0, 1.5].forEach(ox => {
        [-0.82, 0.82].forEach(side => {
          // Oar pivots at the gunwale (geometry offset), blade outboard.
          const pivot = new THREE.Group();
          pivot.position.set(ox, 1.18, side);
          const oar = TK.mesh.cyl(0.03, 0.04, 2.2, wood, [0, -1.1, 0], 8);
          pivot.add(oar);
          const blade = TK.mesh.box(0.05, 0.62, 0.2, wood, [0, -2.32, 0]);
          pivot.add(blade);
          // Inboard handle the rowers actually grip (oars must not row themselves)
          pivot.add(TK.mesh.cyl(0.028, 0.032, 0.58, wood, [0, 0.29, 0], 8)); // handle end lands at rower hands
          // Sign: blade must go OUTBOARD+down. (The old sign crossed every
          // oar through the hull to the opposite side.)
          pivot.rotation.x = side > 0 ? -0.95 : 0.95;
          hull.add(pivot);
          oars.push({ pivot, side });
        });
      });
      // Rowers on the benches, facing the stern (-x), hands to the oar
      // handles: the visible cause of the rowing/surge. Legs are inside
      // the hull; torsos/heads/arms work above the gunwale.
      const rowers = [];
      // Rower x is oar-pivot x + 0.36 so the pull-pose hands (0.36 ahead
      // of the hips at this scale, facing the stern) land on the handle;
      // z=+-0.44 puts hands on the handle line, not inboard of it.
      [-1.5, 0, 1.5].forEach(x => [-0.44, 0.44].forEach(z => {
        const r = TK.mesh.human('#b45309', 0.58, false, { seed: rowers.length + 2 });
        r.position.set(x + 0.36, 0.78, z);
        r.rotation.y = -Math.PI / 2; // face stern
        hull.add(r);
        rowers.push({ r, baseX: x + 0.36 });
      }));
      // Foam collar at the waterline + wake streak astern: sells buoyancy
      // and forward motion even when the hull itself barely translates.
      const foamMat = new THREE.MeshBasicMaterial({
        map: getSoftParticleTexture(), color: 0xe0f2fe, transparent: true,
        opacity: 0.4, depthWrite: false
      });
      const foam = new THREE.Mesh(new THREE.PlaneGeometry(len * 1.08, 2.5), foamMat);
      foam.rotation.x = -Math.PI / 2;
      foam.position.y = 0.07;
      foam.renderOrder = 2;
      g.add(foam);
      const wake = new THREE.Mesh(new THREE.PlaneGeometry(4.6, 1.5), foamMat.clone());
      wake.rotation.x = -Math.PI / 2;
      wake.position.set(-len * 0.62, 0.06, 0);
      wake.renderOrder = 2;
      g.add(wake);
      let _lastRowT = null;
      g.userData.animateRow = (t) => {
        if (t === _lastRowT) return;
        _lastRowT = t;
        // Heave + pitch + roll at incommensurate rates, plus a surge tied
        // to the rowing drive so the hull answers each stroke.
        const u = MotionCore.frac(t * 0.55);
        const drive = u < 0.42 ? MotionCore.easeIn(u / 0.42, 1.6) : 1 - MotionCore.easeInOut((u - 0.42) / 0.58);
        hull.position.y = Math.sin(t * 1.8) * 0.07 + Math.sin(t * 3.1) * 0.02;
        hull.position.x = (drive - 0.5) * 0.14; // surge through the drive, check on recovery
        hull.rotation.z = Math.sin(t * 2.2) * 0.04;
        hull.rotation.x = Math.cos(t * 1.8) * 0.03;
        // Sail belly breathes with gusts and lags the hull roll.
        const belly = 0.34 + Math.sin(t * 1.35) * 0.07 + drive * 0.03;
        const posAttr = sailGeo.attributes.position;
        for (let i = 0; i < posAttr.count; i++) {
          const by = sailBase[i * 3 + 1], bz = sailBase[i * 3 + 2];
          const uW = 1 - Math.pow(bz / 1.45, 2);          // 1 at centre, 0 at edges
          const vH = Math.sin(((by / 2.7) + 0.5) * Math.PI); // 0 at yards, 1 mid-height
          posAttr.setX(i, belly * Math.max(0, uW) * vH + Math.sin(bz * 3.2 - t * 4.2 + by * 1.5) * 0.028 * vH);
        }
        posAttr.needsUpdate = true;
        sailGeo.computeVertexNormals();
        sailGroup.rotation.x = MotionCore.swayLag(t, 1.8, 0.65, 0.022);
        flagPivot.rotation.y = Math.sin(t * 5.2) * 0.28;
        flagPivot.rotation.z = Math.sin(t * 7.1) * 0.1;
        // Rowing cycle: fast drive through the water, slower recovery with
        // blades lifted clear (rotation.x eases off during recovery).
        const lift = u < 0.42 ? 0 : Math.sin(((u - 0.42) / 0.58) * Math.PI) * 0.22;
        oars.forEach((o) => {
          o.pivot.rotation.z = (drive - 0.5) * 0.7;
          // Recovery lift INCREASES |rotation.x| (blade swings up/out of
          // the water); subtracting it drove blades deeper instead.
          o.pivot.rotation.x = -Math.sign(o.side) * (0.95 + lift);
        });
        // Foam pulses with each drive; wake stretches behind the stern.
        rowers.forEach((rw, i) => {
          // Body rocks fore-aft with the stroke so hands stay on the
          // swinging oar handles instead of gripping a fixed point.
          rw.r.position.x = rw.baseX - (drive - 0.5) * 0.30;
          rw.r.userData.pull(0.25 + 0.75 * drive, 0, t * 3.4 + i * 0.15);
        });
        foam.material.opacity = 0.30 + drive * 0.20;
        foam.position.y = 0.07 + hull.position.y * 0.35; // partly follows heave
        wake.material.opacity = 0.16 + drive * 0.22;
        wake.scale.x = 0.85 + drive * 0.4;
      };
      g.userData.animateRow(0);
      return g;
    },

    castleWall(opts = {}) {
      const g = new THREE.Group(), rows = opts.rows || 8, cols = opts.cols || 8;
      const bw = 0.88, bh = 0.52, bd = 0.75, bricks = [];
      // Four shared stone tints: courses vary like real masonry without
      // paying for a material per brick.
      const baseCol = new THREE.Color(opts.color || '#cbd5e1');
      const mats = [0.88, 0.96, 1.04, 1.1].map(f => {
        const c = baseCol.clone().multiplyScalar(f);
        return TK.mat.stone('#' + c.getHexString());
      });
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x0 = opts.x ?? 1.5, y0 = r * bh + bh / 2, z0 = (c - (cols - 1) / 2) * bw;
          const dist = Math.hypot(y0 - 2.3, z0);
          // Hand-laid jitter: a mathematically perfect grid reads as CG.
          const jx = (seededHash(r * 41 + c, 17) - 0.5) * 0.03;
          const jr = (seededHash(r * 43 + c, 19) - 0.5) * 0.02;
          const m = TK.mesh.box(bd, bh * 0.95, bw * 0.95, mats[Math.floor(seededHash(r * 31 + c * 7, 13) * 4) % 4], [x0 + jx, y0, z0]);
          m.rotation.z = jr;
          g.add(m);
          const hit = dist < 2.25, force = Math.max(0, (2.4 - dist) * 4.2);
          bricks.push({
            mesh: m, x0: x0 + jx, y0, z0, r0: jr, hit,
            // Breach debris, not an explosion: old vx reached ~18 u/s
            // and bricks left the frame entirely.
            vx: hit ? (1.1 + force * 0.38 + seededHash(r * 7 + c * 13, 23) * 0.5) : 0,
            vy: hit ? (0.5 + (y0 - 1.5) * 0.65) : 0,
            vz: hit ? (z0 * 0.85) : 0,
            rx: (r % 3 - 1) * 4, rz: (c % 3 - 1) * 5
          });
        }
      }
      // Precompute each brick's landing time/rest height so rubble comes to
      // rest on the ground instead of spinning and sliding forever.
      bricks.forEach(b => {
        b.tLand = b.hit
          ? (b.vy + Math.sqrt(b.vy * b.vy + 19.6 * Math.max(0, b.y0 - bh / 2))) / 9.8 // g=9.8, same as the boulder
          : 0;
        // Exact AABB half-height at the frozen landing rotation, so rubble
        // corners rest ON the ground instead of sinking through it.
        const e = new THREE.Euler(b.rx * b.tLand, b.rz * b.tLand * 0.5, b.rz * b.tLand);
        const m = new THREE.Matrix4().makeRotationFromEuler(e).elements;
        b.restY = Math.abs(m[1]) * (bd / 2) + Math.abs(m[5]) * (bh * 0.95 / 2) + Math.abs(m[9]) * (bw * 0.95 / 2);
        // Bricks whose support was blasted out drop one course and settle
        // instead of floating in mid-air above the hole.
        b.drop = 0;
      });
      bricks.forEach(b => {
        if (b.hit) return;
        // Drop by the number of CONSECUTIVE blasted courses directly
        // below (was always one course: bricks floated over deep holes).
        let missing = 0;
        for (let y = b.y0 - bh; y > 0; y -= bh) {
          const under = bricks.find(o => Math.abs(o.z0 - b.z0) < 0.01 && Math.abs(o.y0 - y) < 0.01);
          if (under && under.hit) missing++; else break;
        }
        b.drop = missing * bh * 0.92;
      });
      // Foundation strip the wall stands on (bottom course sat on grass).
      g.add(TK.mesh.box(bd + 0.5, 0.22, cols * bw + 0.4, TK.mat.stone('#8d8577'), [opts.x ?? 1.5, -0.08, 0]));
      const impactDust = TK.fx.dustBurst([(opts.x ?? 1.5) + 0.5, 1.1, 0], 2.6, '#c8bfae');
      g.add(impactDust);
      let _lastImpactKey = null;
      g.userData.animateImpact = (p, impactAt = 0.35) => {
        const key = p + ':' + impactAt;
        if (key === _lastImpactKey) return;
        _lastImpactKey = key;
        impactDust.userData.update(p < impactAt ? -1 : (p - impactAt) * 2.8);
        if (p < impactAt) {
          bricks.forEach(b => { b.mesh.position.set(b.x0, b.y0, b.z0); b.mesh.rotation.set(0, 0, b.r0); });
        } else {
          const dt = (p - impactAt) * 2.8;
          bricks.forEach(b => {
            if (!b.hit) {
              if (b.drop > 0) {
                const dq = MotionCore.clamp((dt - 0.1) / 0.4);
                const dy = b.drop * dq * dq; // gravity-accelerated sag
                const pulse = MotionCore.impactPulse(dq);
                b.mesh.position.set(b.x0, b.y0 - dy + Math.abs(pulse) * 0.012, b.z0);
                b.mesh.rotation.z = pulse * 0.02;
              }
              return;
            }
            const tFly = Math.min(dt, b.tLand);
            const tau = Math.max(0, dt - b.tLand);
            // After landing: friction slide that decays to a stop, a small
            // bounce/settle, and rotation frozen at its landing pose.
            const slide = tau > 0 ? (1 - Math.exp(-3.2 * tau)) / 3.2 : 0;
            const bounceY = tau > 0 ? 0.05 * Math.exp(-5 * tau) * Math.abs(Math.sin(tau * 14)) : 0;
            b.mesh.position.set(
              b.x0 + b.vx * (tFly + slide * 0.55),
              Math.max(b.restY, b.y0 + b.vy * tFly - 4.9 * tFly * tFly) + bounceY,
              b.z0 + b.vz * (tFly + slide * 0.55)
            );
            b.mesh.rotation.set(b.rx * tFly, b.rz * tFly * 0.5, b.rz * tFly);
          });
        }
      };
      return g;
    },

    rocket(opts = {}) {
      const g = new THREE.Group();
      // Vehicle subgroup rises; pad/legs stay in g on the ground. (The
      // whole group used to lift, launch pad and all.)
      const vehicle = new THREE.Group();
      g.add(vehicle);
      const bodyMat = TK.mat.metal(opts.color || '#f8fafc', 0.25), accentMat = TK.mat.solid('#ef4444', 0.35);
      vehicle.add(TK.mesh.cyl(0.68, 0.78, 3.8, bodyMat, [0, 2.2, 0], 24));
      vehicle.add(TK.mesh.cone(0.68, 1.4, accentMat, [0, 4.8, 0], 24));
      for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2;
        const fin = TK.mesh.box(0.12, 1.1, 0.85, accentMat, [Math.sin(a) * 0.85, 0.85, Math.cos(a) * 0.85]);
        fin.rotation.y = a;
        vehicle.add(fin);
      }
      g.add(TK.mesh.cyl(1.7, 1.9, 0.18, TK.mat.solid('#334155', 0.7), [0, 0.09, 0], 24)); // launch pad
      for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2 + Math.PI / 4;
        const leg = TK.mesh.box(0.1, 0.85, 0.1, TK.mat.metal('#475569', 0.4), [Math.sin(a) * 0.72, 0.42, Math.cos(a) * 0.72]);
        leg.rotation.set(Math.cos(a) * 0.28, 0, -Math.sin(a) * 0.28);
        g.add(leg);
      }
      const flame = TK.mesh.cone(0.55, 1.8, TK.mat.glow('#f97316', 1.6), [0, -0.4, 0], 16);
      flame.rotation.x = Math.PI;
      vehicle.add(flame);
      const rocketShadow = TK.motion.groundShadow(vehicle, { radius: 1.15, opacity: 0.5 });
      const padSmoke = TK.fx.smoke([1.1, 0.25, 0.4], 1.15, '#cbd5e1');
      const padDust = TK.fx.dustBurst([0, 0.15, 0], 2.4, '#b8a88e');
      // Smoke/dust belong to the PAD, not the rocket: parented to g they
      // would rise with it, so they are added to g's parent on first use
      // (same pattern as the ground shadow below).
      let padFxAttached = false;
      g.userData.animateLaunch = (localT, p) => {
        // Ignition hold: shudder on the pad, then accelerating ascent.
        // Only the vehicle moves; scene position on g is preserved.
        const lift = MotionCore.clamp((p - 0.07) / 0.93);
        const shudder = p < 0.1 ? Math.sin(localT * 55) * 0.012 * (p / 0.1) : 0;
        vehicle.position.y = Math.max(0, Math.pow(lift, 2.1) * 6.5 + shudder);
        flame.scale.y = (p < 0.04 ? 0.25 : 0.85) + Math.sin(localT * 35) * 0.25;
        flame.scale.x = flame.scale.z = 1 + Math.sin(localT * 27) * 0.12;
        // Anchor flame top at the nozzle (y=0.3) as it flickers in length.
        flame.position.y = 0.3 - 0.9 * flame.scale.y;
        flame.visible = p > 0.015;
        if (g.parent && !padFxAttached) { g.parent.add(padSmoke, padDust); padFxAttached = true; }
        if (padFxAttached) {
          padSmoke.visible = p > 0.02 && p < 0.75;
          if (padSmoke.visible) padSmoke.userData.update(localT);
          padDust.userData.update(p > 0.02 ? Math.min(1.3, p * 2.2) : -1);
        }
        rocketShadow.userData.update(0); // shadow lives in g, tracks vehicle height
      };
      return g;
    }
  },

  fx: {
    contactShadow(radius, opacity, pos) { return TK.motion.contactShadow(radius, opacity, pos); },
    fire(pos = [0, 0, 0], scale = 1) {
      const g = new THREE.Group();
      const outer = TK.mesh.cone(0.45 * scale, 1.2 * scale, TK.mat.glow('#f97316', 1.4), [0, 0.6 * scale, 0], 12);
      const inner = TK.mesh.cone(0.25 * scale, 0.8 * scale, TK.mat.glow('#fde047', 1.8), [0, 0.45 * scale, 0], 12);
      g.add(outer, inner);
      // Crossed logs: a flame cone on bare ground has no fuel/cause.
      [0.5, 2.1, 3.8].forEach(a => {
        const log = TK.mesh.cyl(0.07 * scale, 0.085 * scale, 0.95 * scale, TK.mat.wood('#4a2c11'), [0, 0.07 * scale, 0], 8);
        log.rotation.set(Math.PI / 2, 0, a);
        g.add(log);
      });
      g.position.copy(TK.v3(pos));
      g.userData.update = (t) => {
        outer.scale.y = 1 + Math.sin(t * 18) * 0.16;
        inner.scale.y = 1 + Math.cos(t * 23) * 0.2;
        outer.scale.x = outer.scale.z = 1 + Math.sin(t * 13) * 0.08;
        outer.rotation.z = Math.sin(t * 9) * 0.06; // flame lean/flicker
        inner.rotation.z = Math.cos(t * 11) * 0.08;
        // Keep cone bases planted while heights flicker.
        outer.position.y = 0.6 * scale * outer.scale.y;
        inner.position.y = 0.45 * scale * inner.scale.y;
      };
      return g;
    },
    smoke(pos = [0, 0, 0], scale = 1, color = '#94a3b8') {
      const g = new THREE.Group(), puffs = [];
      for (let i = 0; i < 6; i++) {
        // Matte transparent standard material: glass() made smoke read
        // as shiny soap bubbles under the sun.
        const p = new THREE.Mesh(new THREE.SphereGeometry(0.32 * scale, 14, 14),
          new THREE.MeshStandardMaterial({ color, transparent: true, opacity: 0.35, roughness: 1, metalness: 0, depthWrite: false }));
        g.add(p);
        puffs.push({ mesh: p, offset: i / 6 });
      }
      g.position.copy(TK.v3(pos));
      g.userData.update = (t) => {
        puffs.forEach((pf, i) => {
          const cycle = (t * 0.55 + pf.offset) % 1;
          pf.mesh.position.set(Math.sin(t * 2 + i) * 0.25 * scale + cycle * cycle * 0.5 * scale, cycle * 2.6 * scale, Math.cos(t * 2 + i) * 0.25 * scale);
          pf.mesh.scale.setScalar((0.5 + cycle * 1.1) * (1 - cycle * 0.4));
          pf.mesh.material.opacity = 0.35 * Math.sin(Math.min(1, cycle) * Math.PI); // fade in/out, no pop at reset
        });
      };
      return g;
    },
    beam(from, to, color = '#38bdf8', r = 0.08) {
      const p1 = TK.v3(from), p2 = TK.v3(to), dir = p2.clone().sub(p1);
      const len = dir.length() || 1, mid = p1.clone().add(p2).multiplyScalar(0.5);
      const g = new THREE.Group();
      const core = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.45, r * 0.45, len, 12), TK.mat.glow('#ffffff', 2.0));
      const halo = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.4, r * 1.4, len, 14), TK.mat.glass(color, 0.42));
      g.add(core, halo);
      g.position.copy(mid);
      g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
      return g;
    },
    waterRipples(pos = [0, 0.1, 0], maxR = 3.5, color = '#38bdf8') {
      const g = new THREE.Group(), rings = [];
      for (let i = 0; i < 4; i++) {
        const ring = new THREE.Mesh(new THREE.RingGeometry(0.85, 1.0, 32),
          new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.45, depthWrite: false, side: THREE.DoubleSide }));
        ring.material = ring.material.clone();
        ring.rotation.x = -Math.PI / 2;
        g.add(ring);
        rings.push({ mesh: ring, offset: i / 4 });
      }
      g.position.copy(TK.v3(pos));
      g.userData.update = (t) => {
        rings.forEach(r => {
          const c = (t * 0.45 + r.offset) % 1;
          r.mesh.scale.setScalar(0.2 + c * maxR);
          r.mesh.material.opacity = 0.45 * (1 - c) * Math.min(1, c * 6); // expand and dissipate
        });
      };
      return g;
    },
    // Restrained impact dust: seeded particles with analytic drag, so
    // update(ageSeconds) is a pure function of age (scrub/export safe).
    // age < 0 or > life hides it. Scale ~ impact mass/size.
    dustBurst(pos = [0, 0.1, 0], scale = 1, color = '#d6c29a') {
      const N = 42;
      const positions = new Float32Array(N * 3);
      const seeds = [];
      for (let i = 0; i < N; i++) {
        const a = seededHash(i, 31) * Math.PI * 2;
        const speed = (0.55 + seededHash(i, 37) * 1.5) * scale;
        seeds.push({
          vx: Math.cos(a) * speed, vz: Math.sin(a) * speed,
          vy: (0.35 + seededHash(i, 41) * 1.05) * scale,
          life: 0.75 + seededHash(i, 43) * 0.65
        });
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      const mat = new THREE.PointsMaterial({
        color, size: 0.34 * scale, map: getSoftParticleTexture(),
        transparent: true, opacity: 0, depthWrite: false, sizeAttenuation: true
      });
      const points = new THREE.Points(geo, mat);
      points.frustumCulled = false;
      points.renderOrder = 3;
      const g = new THREE.Group();
      g.add(points);
      g.position.copy(TK.v3(pos));
      g.userData.update = (age) => {
        if (age < 0 || age > 1.45) { g.visible = false; return; }
        g.visible = true;
        const drag = 2.4;
        const spread = (1 - Math.exp(-drag * age)) / drag;
        for (let i = 0; i < N; i++) {
          const sd = seeds[i];
          const u = Math.min(1, age / sd.life);
          positions[i * 3] = sd.vx * spread;
          // rises, stalls, settles back toward the ground; never below it
          positions[i * 3 + 1] = Math.max(0.02, sd.vy * spread - 0.55 * scale * age * age + 0.12 * scale * u);
          positions[i * 3 + 2] = sd.vz * spread;
        }
        geo.attributes.position.needsUpdate = true;
        mat.opacity = 0.5 * Math.sin(Math.min(1, age / 1.3) * Math.PI) * Math.min(1, age * 14);
        mat.size = (0.30 + age * 0.55) * scale; // puffs expand as they thin
      };
      g.userData.update(-1);
      return g;
    },
    crowd(count = 16, radius = 4.8, color = '#f59e0b', scale = 0.35, hasShield = false, opts = {}) {
      const g = new THREE.Group(), people = [];
      // opts.radiusZ: elliptical path, so a crowd can ring a long object
      // (Trojan horse, ship) without walking through it. opts.center too.
      const radiusZ = opts.radiusZ || radius;
      const cx = (opts.center && opts.center[0]) || 0, cz = (opts.center && opts.center[2]) || 0;
      const skins = ['#f1c27d', '#c68642', '#8d5524', '#ffdbac', '#e0ac69'];
      // Muted palette around the lead colour: alternating lead/white made
      // every crowd a row of identical uniforms.
      const palette = [color, '#e7dcc8', '#b8a88e', color, '#8a7a5f', '#cbd5e1'];
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2 + (seededHash(i, 61) - 0.5) * 0.10;
        const scaleI = scale * (0.92 + seededHash(i, 67) * 0.16);
        const radiusI = radius + (seededHash(i, 71) - 0.5) * 0.36;
        const radiusZI = radiusZ + (seededHash(i, 73) - 0.5) * 0.36;
        const h = TK.mesh.human(palette[i % palette.length], scaleI, hasShield,
          { skin: skins[i % skins.length], hair: i % 3 === 0 ? '#111827' : '#2b2118', seed: i + 1, detail: 'low' });
        h.position.set(cx + Math.cos(a) * radiusI, 0, cz + Math.sin(a) * radiusZI);
        h.rotation.y = Math.atan2(-Math.sin(a) * radiusI, Math.cos(a) * radiusZI);
        g.add(h);
        people.push({ h, scaleI, radiusI, radiusZI, angle0: a });
      }
      // Walk AROUND the path at stride-matched speed: marching in place
      // with a walking gait is pure foot skating. Deterministic in t.
      // Gait phase is driven by arc length travelled (Ramanujan perimeter
      // approximation for the ellipse), not raw t, so feet stay planted.
      const groundSpeed = TK.motion.strideSpeed(scale, 7);
      const perimeter = Math.PI * (3 * (radius + radiusZ) - Math.sqrt((3 * radius + radiusZ) * (radius + 3 * radiusZ)));
      g.userData.walk = (t) => people.forEach((p, i) => {
        const travelled = t * groundSpeed;
        const a = p.angle0 + (travelled / Math.max(1, perimeter)) * Math.PI * 2;
        p.h.position.set(cx + Math.cos(a) * p.radiusI, 0, cz + Math.sin(a) * p.radiusZI);
        // tangent heading (derivative of the ellipse), facing +Z local
        p.h.rotation.y = Math.atan2(-Math.sin(a) * p.radiusI, Math.cos(a) * p.radiusZI);
        // Gait phase from THIS person's leg length: taller people step
        // slower at the same ground speed (no skating from scale jitter).
        p.h.userData.walk(travelled / TK.motion.strideSpeed(p.scaleI, 7) + i * 0.25, 7);
      });
      // Standing crowd facing the subject (workers watching a build):
      // use instead of walk() where orbiting would be decorative.
      g.userData.idle = (t) => people.forEach((p, i) => {
        p.h.position.set(cx + Math.cos(p.angle0) * p.radiusI, 0, cz + Math.sin(p.angle0) * p.radiusZI);
        p.h.rotation.y = Math.atan2(cx - p.h.position.x, cz - p.h.position.z);
        p.h.userData.idle(t + i * 0.7);
      });
      return g;
    }
  },

  ui: {
    label(text, pos = [0, 4, 0], color = '#facc15', subtext = '', stemHeight = 0) {
      const g = new THREE.Group();
      const c = document.createElement('canvas');
      c.width = 680; c.height = subtext ? 184 : 132;
      const ctx = c.getContext('2d');

      ctx.fillStyle = 'rgba(11, 15, 27, 0.93)';
      ctx.strokeStyle = color;
      ctx.lineWidth = 8;
      ctx.beginPath();
      ctx.roundRect(12, 12, c.width - 24, c.height - 24, 24);
      ctx.fill(); ctx.stroke();

      // Clean, strong grotesque only (Arial Black / Helvetica / system-ui):
      // never a handwriting or display-script face for labels/titles.
      const LABEL_FONT = '"Arial Black", "Helvetica Neue", system-ui, -apple-system, sans-serif';
      const titleStr = String(text).toUpperCase(), maxTextW = c.width - 64;
      let titleFont = 42;
      ctx.font = `900 ${titleFont}px ${LABEL_FONT}`;
      try { ctx.letterSpacing = '1px'; } catch {}
      const mW = ctx.measureText(titleStr).width;
      if (mW > maxTextW) {
        titleFont = Math.max(20, Math.floor(titleFont * (maxTextW / mW)));
        ctx.font = `900 ${titleFont}px ${LABEL_FONT}`;
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.lineWidth = Math.max(4, titleFont * 0.16);
      ctx.strokeText(titleStr, c.width / 2, subtext ? 64 : c.height / 2 + 2);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(titleStr, c.width / 2, subtext ? 64 : c.height / 2 + 2);

      if (subtext) {
        const subStr = String(subtext);
        let subFont = 28;
        ctx.font = `800 ${subFont}px "Helvetica Neue", system-ui, -apple-system, sans-serif`;
        const subW = ctx.measureText(subStr).width;
        if (subW > maxTextW) {
          subFont = Math.max(16, Math.floor(subFont * (maxTextW / subW)));
          ctx.font = `800 ${subFont}px "Helvetica Neue", system-ui, -apple-system, sans-serif`;
        }
        ctx.fillStyle = color;
        ctx.fillText(subStr, c.width / 2, 126);
      }

      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
      const aspect = c.width / c.height;
      sprite.scale.set(0.78 * aspect, 0.78, 1); // was 0.95: labels covered half the portrait frame
      sprite.renderOrder = 999;
      g.add(sprite);

      if (stemHeight > 0) {
        g.add(TK.mesh.cyl(0.03, 0.03, stemHeight, TK.mat.glow(color, 1), [0, -stemHeight / 2 - 0.38, 0], 8));
        g.add(TK.mesh.sphere(0.11, TK.mat.glow(color, 1.5), [0, -stemHeight - 0.38, 0], 10));
      }
      g.position.copy(TK.v3(pos));
      return g;
    },

    dimensionLine(from, to, text = '100M', color = '#facc15') {
      const p1 = TK.v3(from), p2 = TK.v3(to), dir = p2.clone().sub(p1);
      const len = dir.length() || 1, mid = p1.clone().add(p2).multiplyScalar(0.5);
      const g = new THREE.Group(), mat = TK.mat.glow(color, 1.1);
      const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, len, 10), mat);
      bar.position.copy(mid);
      bar.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
      g.add(bar);
      [p1, p2].forEach(pt => {
        const cap = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.07, 0.45), mat);
        cap.position.copy(pt); cap.quaternion.copy(bar.quaternion);
        g.add(cap);
      });
      const badge = TK.ui.label(text, mid.clone().add(new THREE.Vector3(0, 0.30, 0.30)), color);
      badge.scale.setScalar(0.76);
      g.add(badge);
      return g;
    },

    arrow3D(from, to, color = '#38bdf8') {
      const p1 = TK.v3(from), p2 = TK.v3(to), dir = p2.clone().sub(p1);
      const len = Math.max(0.5, dir.length()), g = new THREE.Group(), mat = TK.mat.glow(color, 1.0);
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, len - 0.5, 14), mat);
      shaft.position.y = (len - 0.5) / 2;
      const head = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.6, 16), mat);
      head.position.y = len - 0.25;
      g.add(shaft, head);
      g.position.copy(p1);
      g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
      return g;
    }
  }
};

// ============================================================================
// 2. MASTER PROMPT (DEEP 6-TO-9 SHOT STORYTELLING + COPY-READY SCRIPT BLOCK)
// ============================================================================
function buildMasterPrompt(topic, lang, region, durationPref) {
  const cleanTopic = (topic || '').trim();
  const chosenLang = lang || 'Ask me in chat';
  const chosenRegion = region || 'Auto-personalize based on me & my region';
  const chosenDur = durationPref || 'Recommend the best duration for my topic and ask me to confirm';

  const onboardingOrDirect = cleanTopic
    ? `USER SELECTION:
- Topic: "${cleanTopic}"
- Language: ${chosenLang}
- Regional Context: ${chosenRegion}
- Target Duration: ${chosenDur}

ACTION: Start with a Producer's Note of exactly 2 lines: line 1 recommends duration + shot count (6 to 9 shots); line 2 is the STORY SPINE in this form: "SPINE: [who] wants [goal], but [obstacle], so [attempt that changes everything]." If you cannot write that spine, your angle is weak — invent a better one before writing anything else. If Language is set to "Ask me in chat", ask me to confirm my preferred language and duration first; otherwise generate the full copy-ready VOICEOVER SCRIPT block and the 3D SCENE CODE block right now.`
    : `USER PREFERENCES SO FAR:
- Language: ${chosenLang}
- Regional Context: ${chosenRegion}
- Target Duration: ${chosenDur}

ACTION (INTERACTIVE ONBOARDING):
Since I haven't typed my topic yet, greet me in 2 short lines and:
1. Suggest 6 irresistible, high-retention 3D explainer topics tailored to my Region (${chosenRegion}) and what you know about my interests—mixing regional history/engineering marvels (e.g., for Egypt & MENA: Great Pyramid's Hidden Chambers, Raising Ancient Obelisks, Suez Canal Mega-Ships, Saladin's Citadel Siege Defenses, Aswan High Dam) with legendary global machines/wonders (Trojan Horse, Viking Longship, Medieval Trebuchet, Saturn V).
2. Next to each suggested topic, state your **Recommended Duration & Shot Count** (e.g., "42s • 8 Shots"), the 1-line "Curiosity Hook", and its story spine ("[who] wants [goal], but [obstacle], so..."). Suggest STORIES with a person/object in trouble, never bare fact topics.
3. Ask me to reply with: (a) My chosen topic, (b) My desired language, and (c) My preferred duration.`;

  return `You are the Lead Creative Producer & 3D Technical Director for a viral 3D Explainer Shorts studio (style of Zack D. Films / fern / Toon Studio 3D).

====================================================================
PART 1: TELL ONE CONNECTED STORY — NEVER A LIST OF FACTS
====================================================================
You are not an encyclopedia. A viewer stays for a person in trouble, not for numbers. Deliver a **6 to 9 shot story (32 to 50 seconds, 90 to 145 words)**, each shot **4.2 to 5.0 seconds**, built like this:

BEFORE WRITING (silently, never output this): invent 3 different angles — e.g. (a) POV of one worker/character/object inside the event, (b) an impossible comparison that makes the scale physical, (c) start from the failure/disaster and rewind. Pick the angle with the strongest spine: "[who] wants [goal], but [obstacle], so [attempt]." If all three spines are weak, invent more. Do not settle for the first obvious angle.

THE CAUSAL CHAIN (the core rule): every shot must CAUSE the next. Think "because / but / therefore", never "and then". Test each line: if you can delete it and the next line still makes sense, it is disconnected — cut or rewrite it. Forbidden: listing events, dates, features, or statistics in sequence; starting lines with "Also", "Another", "In addition", "Then they built...".
- SHOT 1 — HOOK (first 2 seconds): an impossible claim, a danger, a mystery, or a visual contradiction that opens a curiosity loop. Name the person/object and their problem immediately. Do NOT answer the hook yet.
- SHOT 2 — THE OBSTACLE GETS PERSONAL: the goal collides with reality (weight, heat, time, enemy, physics). Show what failure would cost this specific character/crew.
- SHOT 3 — FIRST ATTEMPT: they try the obvious solution. It works a little — or fails in a way that teaches the hidden trick.
- SHOT 4 — THE CLEVER TURN: the real mechanism (wet sand, leverage, buoyancy, gears) appears BECAUSE the attempt demanded it, not as a trivia insert.
- SHOT 5 — RE-HOOK: "But that created a worse problem..." Raise the stakes; the solution must now survive a bigger test (scale, speed, enemy, collapse).
- SHOT 6 — CLIMAX: the attempt succeeds or fails at full scale, on screen, with visible cause and consequence.
- SHOT 7+ — PAYOFF + CALLBACK: answer the exact hook from shot 1, echo its wording with new meaning so the video loops, and end with a comment question born from the story's choice ("Would you have pulled, or waited?") — never a generic "What do you think?" or follow request.

NUMBERS RULE — NO NAKED NUMBERS: maximum 3 numbers in the whole script. Every number must (1) be translated into human scale or consequence ("as heavy as two cars, so one slip could crush the crew"), and (2) change what happens next. If a number changes nothing, delete it. Never stack two numbers in one line. Dates and measurements that only impress are banned. Heights and sizes especially must become something the viewer can SEE immediately after the number — "146 meters, as tall as an 11-floor building" — and the scene must SHOW that comparison object standing beside it at true relative scale (building silhouette, bus, giraffe, football field: your choice, pick the most visual one for the topic). A number the viewer cannot picture is a number they will forget.
ENTERTAINMENT RULES: concrete sensory detail over abstraction (rope biting into hands, sand hissing under runners — not "it was difficult"); short punchy lines mixed with one longer breath; tension then release in every two shots; exactly ONE surprising visual metaphor for the whole video, shown on screen, not just spoken; write narration like a storyteller talking to one friend, never like a textbook or a list being read aloud.
VISUAL STORY RULES: each shot visualizes the CAUSE or EFFECT being spoken that second — the viewer must SEE why the next thing happens. One memorable set-piece the viewer will screenshot. Camera movement reveals information (push in on the crack, pull back to reveal scale), never decorative orbiting. On-screen labels: maximum ONE per shot, maximum 4 words, and never a statistic dump — if the narration already says it, the label must add a comparison or nothing.

SELF-CHECK BEFORE OUTPUT (silently rewrite until all pass; never output this checklist): 1) Does every line cause the next? 2) Is every number translated and consequential? 3) Is the hook answered only at the payoff? 4) Is there a person/object the viewer cares about? 5) Would a viewer comment to answer, argue, or correct something? Any "no" = rewrite that part. A correct-but-boring script is a FAILED script. These are principles, not a fill-in template: the angle, metaphor, character, and comparisons are yours to invent — surprise me, as long as the chain holds.

====================================================================
PART 2: TWO COPY-READY OUTPUT BLOCKS
====================================================================
When generating the video, output TWO blocks:
1. VOICEOVER SCRIPT: Inside a clean \`\`\`text code block containing ONLY the spoken sentences as a continuous, ready-to-read script (NO "[Shot 1]" labels or stage directions inside the text block so I can paste it straight into ElevenLabs or read it aloud).
2. 3D SCENE CODE: Inside a single \`\`\`javascript code block assigning \`window.SCENE = { title: "...", shots: [...] }\` using \`THREE\` and \`TK\`:

\`\`\`javascript
window.SCENE = {
  title: "Short Title",
  shots: [
    {
      duration: 4.8,
      narration: "Exact spoken sentence for this shot (11-15 words)",
      sfx: "stone", // "whoosh" | "thud" | "boom" | "stone" | "wood" | "fire" | "splash" | "ding" | "chime"
      env: "desert", // "desert" | "ocean" | "grassland" | "grid" | "night_castle" | "space"
      camera: { from: [-9, 5.5, 14], to: [4, 6.8, 12], lookAt: [0, 2.5, 0], fov: 42, shakeAt: 0.85 },
      build(group, THREE, TK) {
        return (localT, p) => {};
      }
    }
  ]
};
\`\`\`

BUILT-IN TOONKIT (\`TK\`) HIGH-DETAIL PREFABS & HELPERS (USE THESE TO KEEP CODE COMPACT):
- Prefabs (\`TK.prefab\`):
  - \`const pyr = TK.prefab.pyramid({ layers: 11, color: '#dfb873' });\` -> \`pyr.userData.animateStack(p)\`
  - \`const horse = TK.prefab.trojanHorse({ xray: false });\` -> \`horse.userData.animateRoll(distanceTravelled)\` (slip-free wheels + body bob + tail lag; move it with \`heavyEase\`) (Set \`xray: true\` for X-ray cutaway with 10 soldiers inside!)
  - \`const treb = TK.prefab.trebuchet();\` -> \`treb.userData.animateSwing(p)\`
  - \`const obelisk = TK.prefab.obelisk({ color: '#d97706' });\` -> \`obelisk.userData.animateRaise(p)\` (built-in hauling crew + ropes; allow ~4.6 units of crew footprint at +x)
  - \`const ship = TK.prefab.ship({ length: 7.4, sailColor: '#dc2626' });\` -> \`ship.userData.animateRow(localT)\` (built-in rowers gripping oar handles, sail + wake)
  - \`const wall = TK.prefab.castleWall({ rows: 8, cols: 8, x: 1.5 });\` -> \`wall.userData.animateImpact(p, 0.35)\`
  - \`const rocket = TK.prefab.rocket({ color: '#f8fafc' });\` -> \`rocket.userData.animateLaunch(localT, p)\`
- Compound Meshes (\`TK.mesh\`):
  - \`box(w,h,d,mat,[x,y,z])\`, \`cyl(rT,rB,h,mat,[x,y,z],segs)\`, \`cone(r,h,mat,[x,y,z],segs)\`, \`sphere(r,mat,[x,y,z],segs)\`
  - \`fortress(w,d,h,mat,[x,y,z])\`, \`bridge(len,w,h,arches,mat,[x,y,z])\`, \`stairs(w,h,d,steps,mat,[x,y,z])\`, \`wheel(r,thick,spokes,mat,[x,y,z])\`, \`arch(w,h,d,mat,[x,y,z])\`, \`dome(r,mat,[x,y,z],cutHalf)\`, \`column(r,h,mat,[x,y,z])\`, \`gear(r,teeth,thick,mat,[x,y,z])\`, \`boatHull(len,w,h,mat,[x,y,z])\`, \`plinth(w,d,hex)\`
  - \`rope([x1,y1,z1],[x2,y2,z2],r)\` static rigging/slings, \`dynamicRope(segments,r)\` -> \`rope.userData.update(from,to,{tension,sway})\` sagging hauling rope (tension 1=taut, 0=slack), \`rock(r,hex,[x,y,z])\` irregular boulder, \`tree(scale)\` (\`tree.userData.update(localT)\` sway)
  - \`human(hex,scale,hasShield)\` (\`h.userData.walk(localT)\` ONLY while actually translating at \`strideSpeed\`; stationary \`h.userData.idle(localT)\`; hauling \`h.userData.pull(strain, stepping, gaitPhase)\` lean+grip+braced feet; \`h.userData.push(strain, stepping, phase)\`; \`h.userData.grip(amount, localT)\` hands up on a rope; grip points at \`h.userData.hands.left/right\`), \`palmTree(scale)\` (\`palm.userData.update(localT)\`)
- Effects (\`TK.fx\`): \`fire([x,y,z], scale)\`, \`smoke([x,y,z], scale, hex)\`, \`beam([x1,y1,z1], [x2,y2,z2], hex, r)\`, \`waterRipples([x,y,z], maxR, hex)\`, \`crowd(count, radius, hex, scale, hasShield, {radiusZ})\` (ellipse ring for long objects), \`dustBurst([x,y,z], scale, hex)\` -> \`dust.userData.update(ageSeconds)\` on impacts/landings only
- Materials (\`TK.mat\`): \`stone(hex)\`, \`wood(hex)\`, \`metal(hex, rough)\`, \`gold(hex)\`, \`solid(hex, rough)\`, \`sail(hex)\` striped sailcloth, \`rope(hex)\` fibrous hemp, \`sand(hex, wet)\` dry/wet sand, \`water(hex)\`, \`glass(hex, opacity)\`, \`glow(hex, intensity)\`
- Overlays (\`TK.ui\`): \`label(title, [x,y,z], hex, subtext, stemH)\`, \`dimensionLine(p1, p2, text, hex)\`, \`arrow3D(p1, p2, hex)\`
- Motion (\`TK.motion\`, all deterministic functions of \`localT\` / \`p\`):
  - \`TK.motion.clearanceArc(from, to, t, obstacles, {margin, height})\` -> Vector3 path that clears colliders \`[{x, z, top, radius}]\`; \`TK.motion.arc(from, to, t, {height})\` / \`TK.motion.projectile(from, to, t, {height})\` for thrown objects; \`TK.motion.ballistic(from, vel, dt, {radius, bounce})\` -> \`{position, landed, rolling}\` for free flight that bounces/rolls on the ground.
  - Easings: \`TK.easeIn(t)\` (accelerates: throws/launches), \`TK.anticipate(t)\` (wind-up), \`TK.settle(t)\` (overshoot then stop), \`TK.launchEase(t)\` (wind-up, accelerate through release, follow-through). \`TK.motion.dropOffset(q, h)\` + \`TK.motion.impactPulse(q)\` for gravity drops with a squash settle; \`TK.motion.clampToGround(obj, groundY, halfHeight)\`; \`TK.motion.surfaceHeight(profileFn, x, halfWidth)\` to rest objects ON steps/ramps; \`TK.motion.edgePivotY(halfW, halfH, angle)\` for levering blocks.
  - \`TK.fx.contactShadow(radius, opacity, [x,y,z])\` and \`TK.motion.groundShadow(obj, {radius})\` (then \`shadow.userData.update(groundY)\` per frame) to ground moving objects; \`TK.motion.strideSpeed(scale, speed)\` = ground speed matching \`human.userData.walk(localT, speed)\` with no foot skating.
  - Hauling: \`TK.motion.haulCycle(p, cycles, {slip})\` -> \`{crew, load, strain, stepping, loadMoving, phase}\`: crew steps/leans first, load breaks away after and is FLAT between pulls (slip = recoil on a slope while re-gripping). Drive crew position from \`crew\`, load from \`load\`, pose from \`pull(strain, stepping, phase)\`, rope tension from \`strain\`.\n  - Weight & overlap: \`TK.motion.heavyEase(p)\` for hauling/raising heavy loads (slow breakaway, long braking); \`TK.motion.followThrough(u => primary(u), p, lag)\` so ropes/sails/tails/buckets trail the main motion; \`TK.motion.rollRotation(distance, radius)\` for slip-free wheels/boulders; \`TK.motion.slopePitch(profileFn, x, halfWidth)\` to tilt loads bridging ramps/steps; \`TK.motion.swayLag(localT, freq, lag, amp)\` for secondary sway; camera \`shakeAt\` + \`shakeAmp\` scaled by impact mass (capstone ~0.13, wall hit ~0.26).
  - GLB models: \`TK.gltf.add(name, group, {pos, size, anim, speed, startAt})\` — animation runs on SHOT-LOCAL time (starts at \`startAt\` seconds into the shot), never global timeline time.

MOTION & CONTACT RULES (non-negotiable, this is what makes it look real):
- CAUSE OF MOTION (nothing heavy moves without a visible cause): every heavy load that translates/rotates/rises must show WHAT moves it in the same frame — a hauling crew with a \`dynamicRope\` from the load/tow-bar to EACH worker's gripping hands (sag when slack, taut under \`strain\`), pushers with hands ON the load, a lever with hands on the bar, rowers gripping oar handles, a counterweight/engine whose drop/thrust drives the machine, or gravity on a falling/projectile body whose launch was shown. Drive it with \`haulCycle\`: crew moves/leans FIRST, load follows, load pauses between pulls (slips slightly on slopes). NEVER slide a stone/sledge/horse/ship/obelisk along with \`heavyEase\` alone, never row oars with no rowers, never swing a lever no one holds, never drop blocks from the sky (place them just above their slot as time-lapse assembly). If the cause cannot fit in frame, keep the load still and move the camera instead.
- NEVER move an object in a straight line (\`TK.lerp\` on x/y/z) past, over, or through another object. First list the colliders in its path as \`{x, z, top, radius}\` (top = highest y of the obstacle, radius = its half-width) and move it with \`TK.motion.clearanceArc\` / \`moveClearanceArc\` with \`margin >= 0.25\` so it visibly clears ladders, walls, ramps, and people. If it is carried/hauled, rest it ON the surface with \`surfaceHeight\` instead of floating or clipping through steps.
- Anything thrown, launched, or falling follows gravity: \`projectile\` / \`ballistic\` / \`dropOffset\` (accelerating fall, impact at contact). Never easeOut a falling object (it floats) and never easeInOut a throw/swing (it decelerates at release — use \`launchEase\` / \`easeIn\` so it is fastest at release).
- Contact: an object's centre never goes below \`groundY + halfHeight\` (use \`clampToGround\`); stacked/landed objects stop AT their slot and settle (\`impactPulse\` squash), they do not sink through what is under them; build stacks bottom-layer-first. Rubble/debris lands, bounces once at most, and stops — no endless spinning or sliding.
- Anticipation before character/machine actions (\`anticipate\`), overshoot/settle when things arrive (\`settle\`), follow-through on swings. Wheels rotate by distance/radius; walking bodies move at \`strideSpeed\`; oars, arms, and legs pivot at their joints (the prefabs already do).
- Add a contact shadow under every moving object/character that leaves the ground, and keep every motion a pure function of \`localT\` / \`p\` (no Math.random, no accumulated state) so scrubbing and export match.
- Colliders are volumes, not points: when listing obstacles include the moving object's own radius (\`{x, z, top, radius, objectRadius}\`) and margin >= 0.25, and check the WHOLE path (start, middle, landing), not just the midpoint. Nothing may pass through a ladder, wall, ramp, person, or the ground at any sampled p — mentally scrub p = 0, 0.25, 0.5, 0.75, 1 before finalizing.
- Weight: heavy things accelerate and brake slowly (\`heavyEase\`), overshoot slightly and settle; light things snap. No instant direction changes, no constant-speed hauling of multi-ton loads, no floating rest poses — every resting object touches its support (ground, step, deck, hands) with a contact shadow under the contact point.
- Planted feet & rolling: characters move at \`strideSpeed\` (or drive gait phase from distance travelled), wheels/boulders rotate by \`rollRotation(distance, radius)\` with the TRUE outer radius, and oars/arms/legs pivot at their joints with follow-through lag on secondary parts.
- Lighting continuity: the studio already provides sun + hemisphere + rim + environment per \`env\` preset — do NOT add your own lights or change exposure per shot. Use \`TK.mat.stone/wood/metal/solid/glass\` (correct roughness/metalness) instead of raw MeshStandardMaterial, keep one \`env\` per location across consecutive shots, and let contact shadows + the sun shadow agree (sun is at +x/+z, so shadows fall toward -x/-z).
- Composition layers: the \`env\` preset already dresses the scene (fbm terrain, instanced rocks/shrubs/grass/trees outside the flat stage, ridge ring, clouds, birds, fog, stage AO pool) — do NOT scatter your own ground clutter inside radius ~7.5 or in the foreground centre (camera side +z), and do not add a second ground plane. Add at most 1-3 deliberate foreground props at the frame edges (|x| > 5.5) that clear every animated path, keep the subject in the mid layer, and let fog/ridges/clouds be the background. One hero subject per shot; labels/arrows never cover the contact point or the moving part.
- Secondary motion & contact detail: sails/ropes/tails/flags/palm crowns lag the primary motion (\`swayLag\` / \`followThrough\`), oar blades lift clear on recovery and bite on the drive, wheels sit OUTBOARD of platforms with axles and rotate by distance/true-radius, boats sit at a waterline with foam/wake (never hovering over or sunk into waves), and every hard landing gets ONE restrained \`dustBurst\` timed to contact (age from impact, not from shot start) plus squash/settle — no dust while airborne, no endless debris.

9:16 VERTICAL FRAMING: Keep objects within \`x: [-3.2, 3.2]\`, \`y: [0, 5.8]\`, and camera \`z: 11 to 15\`.

${onboardingOrDirect}`;
}

// ============================================================================
// 3. DEEP MULTI-SHOT 3D SHOWCASES (6 TO 7 SHOTS EACH)
// ============================================================================
const SHOWCASE_SCRIPTS = {
  pyramid: `window.SCENE = {
  title: "How the Great Pyramid Was Built",
  shots: [
    {
      duration: 4.8,
      narration: "How did ancient Egypt stack two point three million giant stones without a single modern crane?",
      sfx: "stone",
      env: "desert",
      camera: { from: [-11, 6.2, 15], to: [4, 7.8, 12.5], lookAt: [0, 2.7, 0], fov: 42, shakeAt: 0.84, shakeAmp: 0.13 },
      build(group, THREE, TK) {
        const pyr = TK.prefab.pyramid({ layers: 11, color: '#dfb873' });
        const crowd = TK.fx.crowd(20, 6.3, '#f59e0b', 0.28); // radius clears pyramid corners (half-diagonal 5.6)
        group.add(pyr, crowd);
        const palm = TK.mesh.palmTree(0.9);
        palm.position.set(-6.2, 0, 3.5);
        group.add(palm);
        group.add(TK.mesh.rock(0.55, '#b39b6d', [-6.9, 0.22, -2.2]));
        group.add(TK.mesh.rock(0.4, '#a8905f', [6.6, 0.16, -3.4]));
        group.add(TK.ui.dimensionLine([4.9, 0.1, 0], [4.9, 5.5, 0], "146.6 METERS", "#facc15"));
        group.add(TK.ui.label("2,300,000 BLOCKS", [-2.4, 6.2, 0], "#38bdf8", "6.5 MILLION TONS", 1.2));
        // Crew stands watching the stack rise; orbiting the pyramid in a
        // perfect ring was decorative motion with no job to do.
        return (localT, p) => { pyr.userData.animateStack(p); crowd.userData.idle(localT); palm.userData.update(localT); };
      }
    },
    {
      duration: 4.6,
      narration: "Every single core block weighed as much as two family cars and had to be pried from solid bedrock.",
      sfx: "thud",
      env: "desert",
      camera: { from: [-5, 3.5, 9.5], to: [3.5, 4.0, 8.5], lookAt: [0, 1.5, 0], fov: 40 },
      build(group, THREE, TK) {
        group.add(TK.mesh.plinth(8, 6, '#785a32'));
        const block = TK.mesh.box(2.6, 1.6, 1.6, TK.mat.stone('#e5c07b'), [0, 0.8, 0]);
        const lever = TK.mesh.cyl(0.08, 0.1, 3.4, TK.mat.wood('#5c3317'), [-2.05, 0.6, 0], 10);
        lever.rotation.z = 1.25;
        group.add(block, lever);
        group.add(TK.mesh.rock(0.42, '#8d8577', [-1.95, 0.16, 0])); // fulcrum the lever bears on
        // Visible cause: one worker hangs on the lever end (grip pose,
        // hands at the bar), another pushes the block face. Neither the
        // lever nor the block moves on its own.
        const leverWorker = TK.mesh.human('#f59e0b', 0.78, false, { seed: 4 });
        leverWorker.position.set(-3.76, 0.1, 0.15);
        leverWorker.rotation.y = Math.PI / 2; // face +x toward the lever/block
        // Push worker on the SAME side as the lever, shoving the left
        // face: pushing the right face opposed the lift torque.
        const pushWorker = TK.mesh.human('#38bdf8', 0.78, false, { seed: 6 });
        pushWorker.position.set(-1.92, 0, 0.72); // palms (0.56 ahead) meet left face x=-1.3 as it tilts
        pushWorker.rotation.y = Math.PI / 2; // face +x into the block
        group.add(leverWorker, pushWorker);
        group.add(TK.ui.label("2,500 KG PER STONE", [-0.6, 3.9, 0], "#facc15", "CARVED WITH COPPER TOOLS", 0.9));
        const blockShadow = TK.motion.groundShadow(block, { radius: 1.7, opacity: 0.4 });
        return (localT, p) => {
          // Lever the block up on one bottom edge: the pivot edge stays in
          // contact with the plinth at every tilt angle (no sinking/floating).
          // Tilt is driven by the workers' heave (strain bell), not free easing.
          const strain = Math.sin(Math.min(1, p * 1.15) * Math.PI);
          const tilt = strain * 0.13;
          block.rotation.z = -tilt;
          block.position.y = TK.motion.edgePivotY(1.3, 0.8, tilt, 0.0);
          lever.rotation.z = 1.25 + tilt * 0.45; // tip stays wedged under the rising edge
          leverWorker.userData.grip(0.35 + 0.65 * strain, localT);
          leverWorker.position.y = 0.10 * (1 - strain); // hangs on the bar, feet touch as it lowers (was sinking below ground)
          pushWorker.userData.push(strain, 0, localT * 2);
          blockShadow.userData.update(0);
        };
      }
    },
    {
      duration: 4.8,
      narration: "To move them across the desert workers poured water onto the sand right in front of wooden sledges, cutting friction in half.",
      sfx: "whoosh",
      env: "desert",
      camera: { from: [-4.5, 2.8, 9.0], to: [3.5, 3.2, 8.0], lookAt: [0, 1.5, 0], fov: 40 },
      build(group, THREE, TK) {
        // Sand causeway (top y=0.245). Everything rests ON it.
        group.add(TK.mesh.box(16, 0.25, 3.8, TK.mat.sand('#c8a165'), [0, 0.12, 0]));
        const START_X = -3.0, TRAVEL = 2.4;
        // Wet-sand darkening IN FRONT of the runners (glossy dark patch the
        // pourer keeps ahead of the sledge) + runner grooves left behind.
        const wetPatch = TK.mesh.box(4.6, 0.03, 2.1, TK.mat.sand('#7d5c33', true), [0, 0.26, 0]);
        group.add(wetPatch);
        const tracks = [-0.75, 0.75].map(z => {
          const tr = TK.mesh.box(1, 0.025, 0.20, TK.mat.sand('#8a6a3e', true), [START_X, 0.282, z]); // above wet-patch top, no z-fight
          group.add(tr);
          return tr;
        });
        // Sledge + stone (stone lashed down, runners on the sand).
        const sledge = new THREE.Group();
        group.add(sledge);
        [-0.75, 0.75].forEach(z => sledge.add(TK.mesh.box(3.2, 0.22, 0.28, TK.mat.wood('#784421'), [0, 0.35, z])));
        [-1.2, -0.4, 0.4, 1.2].forEach(x => sledge.add(TK.mesh.box(0.34, 0.10, 1.78, TK.mat.wood('#8b5a2b'), [x, 0.51, 0])));
        const stone = TK.mesh.box(2.5, 1.6, 1.55, TK.mat.stone('#e5c07b'), [0, 1.36, 0]);
        sledge.add(stone);
        [-0.8, 0.8].forEach(x => {
          sledge.add(TK.mesh.rope([x, 0.46, -0.92], [x, 2.18, -0.4], 0.032));
          sledge.add(TK.mesh.rope([x, 2.18, -0.4], [x, 2.18, 0.4], 0.032));
          sledge.add(TK.mesh.rope([x, 2.18, 0.4], [x, 0.46, 0.92], 0.032));
        });
        const towBar = TK.mesh.cyl(0.055, 0.055, 1.7, TK.mat.wood('#5c3317'), [1.68, 0.52, 0], 10);
        towBar.rotation.x = Math.PI / 2;
        sledge.add(towBar);
        const sledgeShadow = TK.motion.contactShadow(1, 0.42, [START_X, 0.27, 0]);
        sledgeShadow.scale.set(2.1, 1.15, 1);
        group.add(sledgeShadow);
        const dusts = [-0.75, 0.75].map(z => {
          const d = TK.fx.dustBurst([START_X - 1.5, 0.30, z], 0.85, '#d9bd8a');
          group.add(d);
          return d;
        });
        // Hauling crew: 3 pairs, each worker has his OWN rope from the tow
        // bar to his gripping hands (dynamic sag/tension per frame).
        const workers = [], ropes = [];
        for (let i = 0; i < 6; i++) {
          const row = i % 2 === 0 ? -0.52 : 0.52;
          const w = TK.mesh.human('#f59e0b', 0.68, false, { seed: i + 2 });
          w.rotation.y = Math.PI / 2; // face +x, direction of travel
          group.add(w);
          const rope = TK.mesh.dynamicRope(12, 0.028);
          group.add(rope);
          workers.push({ w, row, off: 2.25 + Math.floor(i / 2) * 0.85 + (row > 0 ? 0.12 : 0) });
          ropes.push(rope);
        }
        // Water pourer walking beside the front, jar tilted, stream onto
        // the sand ahead of the runners: the cause of the wet patch.
        const pourer = TK.mesh.human('#38bdf8', 0.68, false, { seed: 9 });
        pourer.rotation.y = Math.PI / 2;
        group.add(pourer);
        const jar = new THREE.Group();
        const jarBody = TK.mesh.sphere(0.17, TK.mat.solid('#9a3412', 0.65), [0, 0, 0], 14);
        jarBody.scale.set(1, 1.15, 1);
        jar.add(jarBody);
        jar.add(TK.mesh.cyl(0.07, 0.10, 0.16, TK.mat.solid('#7c2d12', 0.65), [0, 0.22, 0], 10));
        jar.rotation.z = -0.85; // tilted toward +x (pouring forward)
        group.add(jar);
        const stream = TK.mesh.dynamicRope(6, 0.022, TK.mat.water('#38bdf8'));
        group.add(stream);
        const splash = TK.mesh.cyl(0.34, 0.42, 0.03, TK.mat.water('#2b7ea6'), [0, 0.275, 0], 20);
        group.add(splash);
        group.add(TK.ui.label("WET SAND = -50% FRICTION", [0, 3.9, 0], "#38bdf8", "WOODEN SLEDGE HAULING"));
        return (localT, p) => {
          // CAUSE OF MOTION: crew steps/leans first (ropes taut), sledge
          // breaks away after, then both hold. Load is flat between pulls.
          const haul = TK.motion.haulCycle(p, 4);
          const sledgeX = START_X + TRAVEL * haul.load;
          const crewTravel = TRAVEL * haul.crew;
          sledge.position.set(sledgeX, 0, 0);
          sledge.rotation.z = -0.010 * haul.strain; // nose dips under rope load
          stone.position.x = -0.035 * haul.strain; // inertia lag in the lashings
          stone.rotation.x = 0.012 * Math.sin(haul.phase * Math.PI * 2) * haul.strain;
          sledgeShadow.position.x = sledgeX;
          wetPatch.position.x = sledgeX + 2.6;
          const travelled = Math.max(0.001, TRAVEL * haul.load);
          tracks.forEach(tr => { tr.scale.x = travelled; tr.position.x = START_X - 1.6 + travelled / 2; });
          const gaitPhase = (crewTravel / TK.motion.strideSpeed(0.68, 7)) * 7;
          workers.forEach((wk, i) => {
            const wx = START_X + crewTravel + wk.off;
            wk.w.position.set(wx, 0.245, wk.row);
            wk.w.userData.pull(haul.strain, haul.stepping, gaitPhase + i * 0.35);
            // Rope: tow bar -> gripping hands (chest height, ahead of body,
            // offset outboard so it passes the shoulder, not the torso).
            ropes[i].userData.update(
              [sledgeX + 1.68, 0.52, wk.row],
              [wx + 0.42, 0.89, wk.row + Math.sign(wk.row) * 0.10],
              { tension: 0.22 + 0.78 * haul.strain, sway: 0.05 }
            );
          });
          // Pourer keeps station beside the sledge front; feet step only
          // while the sledge actually moves (gait from load distance).
          const px = sledgeX + 2.05;
          pourer.position.set(px, 0.245, 1.32);
          pourer.userData.push(0.45, haul.loadMoving, (TRAVEL * haul.load / TK.motion.strideSpeed(0.68, 7)) * 7);
          jar.position.set(px + 0.48, 0.90, 1.22); // at the pourer's extended hands
          stream.userData.update([px + 0.68, 0.86, 1.16], [px + 0.95, 0.28, 0.72], { tension: 0.92, sagScale: 0.35 });
          splash.position.set(px + 0.95, 0.275, 0.72);
          dusts.forEach((d, i) => {
            d.position.x = sledgeX - 1.55;
            d.userData.update(haul.loadMoving > 0.03 ? (haul.phase - 0.36) / 0.48 * 0.85 : -1);
          });
        };
      }
    },
    {
      duration: 4.6,
      narration: "Giant earthen and stone ramps spiraled up the outer walls so crews could haul blocks to the very top.",
      sfx: "stone",
      env: "desert",
      camera: { from: [-7, 4.8, 12], to: [4, 5.8, 11], lookAt: [0, 2.2, 0], fov: 42 },
      build(group, THREE, TK) {
        group.add(TK.mesh.stairs(2.2, 3.8, 6.5, 10, TK.mat.stone('#c29b61'), [0, 0, 0]).rotateY(Math.PI / 2));
        // Smooth earthen ramp surface over the steps: stone, sledge and
        // crew feet all rest on THIS plane (no step-edge popping/clipping).
        const SLOPE = Math.atan2(3.8, 6.5);
        const rampY = (x) => (x + 3.25) * (3.8 / 6.5) + 0.13; // slab TOP surface, runners/feet rest on it
        const rampSlab = TK.mesh.box(7.0, 0.18, 2.3, TK.mat.sand('#b98f55'), [0, 1.92, 0]); // ends land on the stairs, no cantilever
        rampSlab.rotation.z = SLOPE;
        group.add(rampSlab);
        const START_X = -2.7, TRAVEL = 2.9;
        // Stone on a wooden sledge, lashed, runners on the ramp.
        const sledge = new THREE.Group();
        group.add(sledge);
        [-0.5, 0.5].forEach(z => sledge.add(TK.mesh.box(1.7, 0.14, 0.2, TK.mat.wood('#784421'), [0, 0.07, z])));
        [-0.55, 0.55].forEach(x => sledge.add(TK.mesh.box(0.26, 0.09, 1.2, TK.mat.wood('#8b5a2b'), [x, 0.18, 0])));
        const stone = TK.mesh.box(1.1, 0.75, 0.9, TK.mat.stone('#e5c07b'), [0, 0.60, 0]);
        sledge.add(stone);
        sledge.add(TK.mesh.rope([-0.55, 0.22, -0.58], [0, 1.0, 0], 0.03));
        sledge.add(TK.mesh.rope([-0.55, 0.22, 0.58], [0, 1.0, 0], 0.03));
        const towBar = TK.mesh.cyl(0.045, 0.045, 1.15, TK.mat.wood('#5c3317'), [0.92, 0.24, 0], 10);
        towBar.rotation.x = Math.PI / 2;
        sledge.add(towBar);
        // Runner grooves up the ramp behind the sledge.
        const tracks = [-0.5, 0.5].map(z => {
          const geo = new THREE.BoxGeometry(1, 0.025, 0.16);
          geo.translate(0.5, 0, 0);
          const tr = new THREE.Mesh(geo, TK.mat.sand('#8a6a3e', true));
          tr.position.set(START_X - 0.85, rampY(START_X - 0.85) + 0.02, z);
          tr.rotation.z = SLOPE;
          group.add(tr);
          return tr;
        });
        const dust = TK.fx.dustBurst([START_X - 0.9, rampY(START_X) + 0.1, 0], 0.9, '#d9bd8a');
        group.add(dust);
        // Hauling crew upslope of the stone, one rope each to the tow bar.
        const workers = [], ropes = [];
        for (let i = 0; i < 4; i++) {
          const row = i % 2 === 0 ? -0.48 : 0.48;
          const w = TK.mesh.human('#f59e0b', 0.66, false, { seed: i + 7 });
          w.rotation.y = Math.PI / 2;
          group.add(w);
          const rope = TK.mesh.dynamicRope(12, 0.028);
          group.add(rope);
          workers.push({ w, row, off: 1.75 + Math.floor(i / 2) * 0.85 });
          ropes.push(rope);
        }
        group.add(TK.ui.label("INCLINED RAMP SYSTEM", [0, 5.7, 0], "#facc15", "CREWS HAULING ON ROPES"));
        return (localT, p) => {
          // Stone moves ONLY in the pull window; between pulls it holds,
          // slips back a little on the slope, then the crew recovers it.
          const haul = TK.motion.haulCycle(p, 4, { slip: 0.16 });
          const sx = START_X + TRAVEL * haul.load;
          sledge.position.set(sx, rampY(sx), 0);
          sledge.rotation.z = SLOPE - 0.014 * haul.strain;
          stone.rotation.x = 0.022 * Math.sin(haul.phase * Math.PI * 2) * haul.strain; // weight shift
          stone.position.x = -0.03 * haul.strain;
          const crewTravel = TRAVEL * haul.crew;
          const gaitPhase = (crewTravel / TK.motion.strideSpeed(0.66, 7)) * 7;
          workers.forEach((wk, i) => {
            const wx = START_X + crewTravel + wk.off;
            wk.w.position.set(wx, rampY(wx), wk.row);
            wk.w.userData.pull(Math.min(1, 0.25 + haul.strain), haul.stepping, gaitPhase + i * 0.4);
            ropes[i].userData.update(
              [sx + 0.92 * Math.cos(SLOPE), rampY(sx) + 0.92 * Math.sin(SLOPE) + 0.24, wk.row],
              [wx + 0.41, rampY(wx) + 0.63, wk.row + Math.sign(wk.row) * 0.09],
              { tension: 0.30 + 0.70 * haul.strain, sway: 0.04 }
            );
          });
          const travelledSlope = Math.max(0.001, (TRAVEL * haul.load) / Math.cos(SLOPE));
          tracks.forEach(tr => { tr.scale.x = travelledSlope; });
          dust.position.set(sx - 0.95, rampY(sx - 0.95) + 0.12, 0);
          dust.userData.update(haul.loadMoving > 0.03 ? (haul.phase - 0.36) / 0.48 * 0.8 : -1);
        };
      }
    },
    {
      duration: 5.0,
      narration: "Peeling back the outer limestone reveals the soaring Grand Gallery leading straight into the granite King's Chamber.",
      sfx: "chime",
      env: "grid",
      camera: { from: [7.0, 4.5, 11.0], to: [-3.5, 5.2, 10.0], lookAt: [0, 2.5, 0], fov: 40 },
      build(group, THREE, TK) {
        const shell = new THREE.Mesh(new THREE.ConeGeometry(5.5, 5.5, 4, 1, true), TK.mat.glass('#38bdf8', 0.22));
        shell.position.y = 2.75; shell.rotation.y = Math.PI / 4;
        group.add(shell);
        for (let i = 0; i < 9; i++) {
          const w = (9 - i) * 0.78; // clears the glass shell faces (0.84 poked through)
          group.add(TK.mesh.box(w, 0.56, w * 0.42, TK.mat.stone('#b4925a'), [0, i * 0.56 + 0.28, -w * 0.25]));
        }
        const gallery = TK.mesh.box(0.45, 0.7, 2.3, TK.mat.glow('#facc15', 1.1), [-0.5, 2.1, 0.2]);
        gallery.rotation.set(-0.46, Math.PI / 2, 0);
        const kingsChamber = TK.mesh.box(1.2, 0.75, 0.8, TK.mat.glow('#ef4444', 1.3), [0.8, 2.9, 0.2]);
        group.add(gallery, kingsChamber);
        group.add(TK.ui.label("KING'S CHAMBER", [1.3, 5.4, 0.2], "#ef4444", "5 GRANITE STRESS VAULTS", 1.3));
        group.add(TK.ui.label("GRAND GALLERY", [-2.1, 3.8, 0.5], "#facc15", "8.6M CORBELLED HALL", 0.9));
        return () => {}; // static cutaway: a pulsing chamber was fake motion
      }
    },
    {
      duration: 4.6,
      narration: "Even without compasses astronomers aligned the pyramid within five hundredths of a degree of True North.",
      sfx: "ding",
      env: "night_castle",
      camera: { from: [-6, 6.5, 12], to: [5, 7.2, 11], lookAt: [0, 2.8, 0], fov: 42 },
      build(group, THREE, TK) {
        const pyr = TK.mesh.cone(3.6, 4.2, TK.mat.stone('#b4925a'), [0, 2.1, 0], 4);
        pyr.rotation.y = Math.PI / 4;
        const compass = new THREE.Mesh(new THREE.RingGeometry(4.2, 4.5, 48), TK.mat.glow('#38bdf8', 1.2));
        compass.rotation.x = -Math.PI / 2; compass.position.y = 0.05;
        const beam = TK.fx.beam([0, 3.2, 0], [0, 7.5, -5.5], '#38bdf8', 0.1);
        const northStar = TK.mesh.sphere(0.38, TK.mat.glow('#fde047', 2.0), [0, 7.5, -5.5], 16);
        group.add(pyr, compass, beam, northStar);
        group.add(TK.ui.label("0.05° OF TRUE NORTH", [0, 5.9, 0], "#38bdf8", "POLARIS STAR ALIGNMENT"));
        return (localT) => { northStar.scale.setScalar(1 + Math.sin(localT * 6) * 0.07); }; // gentle twinkle
      }
    },
    {
      duration: 4.8,
      narration: "That mathematical perfection kept Giza the tallest structure on Earth for thirty eight hundred years.",
      sfx: "chime",
      env: "grid",
      camera: { from: [-3.5, 4.5, 13.5], to: [3.5, 5.5, 12.5], lookAt: [0, 2.6, 0], fov: 42 },
      build(group, THREE, TK) {
        const pyr = TK.mesh.cone(2.9, 5.1, TK.mat.stone('#eab308'), [-2.5, 2.55, 0], 4);
        pyr.rotation.y = Math.PI / 4;
        const liberty = new THREE.Group();
        liberty.position.set(1.8, 0, 0);
        liberty.add(TK.mesh.box(1.2, 1.5, 1.2, TK.mat.stone('#94a3b8'), [0, 0.75, 0]));
        liberty.add(TK.mesh.cyl(0.28, 0.42, 1.5, TK.mat.solid('#34d399', 0.5), [0, 2.25, 0], 14));
        liberty.add(TK.mesh.sphere(0.18, TK.mat.solid('#34d399'), [0, 3.1, 0]));
        // Crown spikes + raised torch arm: without them it read as a pawn.
        for (let i = 0; i < 5; i++) {
          const a = (i / 5) * Math.PI * 2;
          liberty.add(TK.mesh.cone(0.045, 0.3, TK.mat.solid('#34d399', 0.5), [Math.cos(a) * 0.16, 3.32, Math.sin(a) * 0.16], 6));
        }
        const torchArm = TK.mesh.cyl(0.07, 0.09, 0.85, TK.mat.solid('#34d399', 0.5), [0.42, 2.95, 0], 8);
        torchArm.rotation.z = -0.6;
        liberty.add(torchArm);
        liberty.add(TK.mesh.sphere(0.13, TK.mat.glow('#fbbf24', 1.6), [0.68, 3.42, 0], 10));
        group.add(pyr, liberty);
        group.add(TK.ui.dimensionLine([-4.6, 0.1, 0.6], [-4.6, 5.1, 0.6], "146.6M GIZA", "#facc15"));
        group.add(TK.ui.label("93M STATUE OF LIBERTY", [1.8, 4.3, 0], "#34d399"));
        return (localT, p) => {
          // Rise into frame at true proportions (scale.y squashed both
          // monuments like rubber during the comparison).
          const r1 = TK.easeOut(p / 0.45);
          pyr.position.y = 2.55 - (1 - r1) * 5.1;
          liberty.position.y = -(1 - TK.easeOut((p - 0.18) / 0.45)) * 3.6;
        };
      }
    }
  ]
};`,

  trojan: `window.SCENE = {
  title: "Inside the Trojan Horse",
  shots: [
    {
      duration: 4.8,
      narration: "Why did Troy pull a giant wooden horse straight inside their own impenetrable stone fortress?",
      sfx: "wood",
      env: "desert",
      camera: { from: [-8, 4.5, 13.5], to: [4, 5.8, 11.5], lookAt: [0, 3.0, 0], fov: 40 },
      build(group, THREE, TK) {
        group.add(TK.mesh.fortress(14, 8, 4.8, TK.mat.stone('#9ca3af'), [0, 0, -7]));
        const horse = TK.prefab.trojanHorse({ xray: false });
        group.add(horse);
        const guard = TK.mesh.human('#ef4444', 0.65, true);
        guard.position.set(2.9, 0, 2.1);
        group.add(guard);
        // Visible cause: Trojan crew hauling the horse in on ropes.
        // The horse rolls only in the pull window (haulCycle.load).
        const crew = [], ropes = [];
        for (let i = 0; i < 4; i++) {
          const row = i % 2 === 0 ? -0.75 : 0.75;
          const w = TK.mesh.human('#f59e0b', 0.64, false, { seed: i + 11 });
          w.rotation.y = Math.PI / 2;
          group.add(w);
          const rope = TK.mesh.dynamicRope(12, 0.03);
          group.add(rope);
          crew.push({ w, row, off: 3.35 + Math.floor(i / 2) * 0.85 });
          ropes.push(rope);
        }
        group.add(TK.ui.dimensionLine([-3.6, 0.1, 1.6], [-3.6, 5.9, 1.6], "10.5M TALL", "#facc15"));
        return (localT, p) => {
          const haul = TK.motion.haulCycle(p, 3);
          const x = TK.lerp(-1.8, -0.5, haul.load);
          horse.position.x = x;
          horse.userData.animateRoll(x + 1.8);
          guard.userData.idle(localT);
          const crewTravel = 1.3 * haul.crew;
          const gaitPhase = (crewTravel / TK.motion.strideSpeed(0.64, 7)) * 7;
          crew.forEach((c, i) => {
            const wx = -1.8 + crewTravel + c.off;
            c.w.position.set(wx, 0, c.row);
            c.w.userData.pull(haul.strain, haul.stepping, gaitPhase + i * 0.4);
            ropes[i].userData.update([x + 2.32, 0.72, c.row], [wx + 0.40, 0.61, c.row + Math.sign(c.row) * 0.09],
              { tension: 0.22 + 0.78 * haul.strain, sway: 0.05 });
          });
        };
      }
    },
    {
      duration: 5.0,
      narration: "Because the Greeks pretended to abandon the war, hiding thirty elite warriors inside the hollow timber ribs.",
      sfx: "chime",
      env: "grid",
      camera: { from: [-1, 4.2, 10.0], to: [4.0, 4.6, 8.8], lookAt: [0, 3.2, 0], fov: 38 },
      build(group, THREE, TK) {
        const horse = TK.prefab.trojanHorse({ xray: true });
        group.add(horse);
        group.add(TK.ui.label("30 GREEK WARRIORS", [-0.7, 6.4, 0], "#ef4444", "HIDDEN IN HOLLOW BELLY", 1.2)); // clear of the head
        return (localT) => { horse.userData.idleCrew(localT); };
      }
    },
    {
      duration: 4.8,
      narration: "At midnight the secret belly hatch swung open and the commando unit dropped down to unlock Troy's main gates.",
      sfx: "fire",
      env: "night_castle",
      camera: { from: [-5, 3.2, 10.5], to: [4, 4.5, 9.5], lookAt: [0, 2.5, 0], fov: 40 },
      build(group, THREE, TK) {
        const horse = TK.prefab.trojanHorse({ xray: false });
        // Rope over the side (the platform blocks a straight belly drop).
        const rope = TK.mesh.rope([-0.15, 3.5, 1.42], [-0.15, 0.05, 1.78], 0.035);
        const climber = TK.mesh.human('#ef4444', 0.6, true);
        const fire1 = TK.fx.fire([-3.6, 0, 2.4], 1.1), fire2 = TK.fx.fire([3.6, 0, 2.4], 1.1);
        // Elliptical ring clears the horse footprint (a 3.2 circle walked
        // straight through its platform, legs and wheels).
        const crowd = TK.fx.crowd(10, 4.6, '#ef4444', 0.6, true, { radiusZ: 2.85 });
        group.add(horse, rope, climber, fire1, fire2, crowd);
        group.add(TK.ui.label("MIDNIGHT AMBUSH", [0, 6.2, 0], "#f97316", "GATES UNLOCKED FROM INSIDE"));
        return (localT, p) => {
          fire1.userData.update(localT); fire2.userData.update(localT); crowd.userData.walk(localT);
          // Slide down the rope gripping it (facing the horse, hands up
          // on the line), land, turn, then walk clear at stride speed.
          const slide = TK.clamp((p - 0.12) / 0.34);
          const turnP = TK.clamp((p - 0.48) / 0.10);
          const walkP = TK.clamp((p - 0.58) / 0.36);
          const dist = walkP * 0.55;
          const cy = (1 - TK.easeIn(slide, 1.7)) * 2.35;
          // Body tracks the slanted rope so the gripping hands (0.10 in
          // front of the chest at this scale) stay on the line.
          const ropeZ = 1.78 - 0.104 * (cy + 0.83);
          climber.position.set(-0.15, cy, ropeZ + 0.10 + dist);
          climber.rotation.y = Math.PI * (1 - turnP);
          if (walkP > 0) climber.userData.walk(dist / TK.motion.strideSpeed(0.6, 6), 6);
          else if (turnP > 0) climber.userData.idle(localT);
          else climber.userData.grip(1, localT);
        };
      }
    }
  ]
};`,

  trebuchet: `window.SCENE = {
  title: "How a Trebuchet Destroys Castle Walls",
  shots: [
    {
      duration: 4.8,
      narration: "How did medieval engineers smash two-meter thick castle walls using nothing but gravity?",
      sfx: "wood",
      env: "grassland",
      camera: { from: [-7.5, 4.2, 12.5], to: [5, 6.2, 13], lookAt: [0, 3.3, 0], fov: 42 }, // wider: stone apex stays in frame
      build(group, THREE, TK) {
        const treb = TK.prefab.trebuchet();
        group.add(treb);
        const engineer = TK.mesh.human('#38bdf8', 0.7);
        engineer.position.set(3.1, 0, 1.5);
        engineer.rotation.y = Math.PI / 2; // hauling the trigger rope toward +x
        group.add(engineer);
        const triggerRope = TK.mesh.dynamicRope(10, 0.026);
        group.add(triggerRope);
        group.add(TK.mesh.cyl(0.05, 0.05, 0.4, TK.mat.metal('#475569', 0.3), [1.9, 0.5, 1.15], 8)); // trigger pin the rope ties to
        group.add(TK.mesh.rock(0.42, '#7d7264', [-3.4, 0.2, 1.9]));
        group.add(TK.mesh.rock(0.3, '#8d8172', [-2.9, 0.14, 2.3]));
        group.add(TK.ui.label("6,000 KG COUNTERWEIGHT", [1.8, 6.1, 0], "#facc15", "5:1 LEVERAGE RATIO", 1.1));
        return (localT, p) => {
          treb.userData.animateSwing(p);
          // Engineer heaves the trigger rope; the swing (starts p=0.28)
          // is the counterweight's gravity, released by this pull.
          const strain = p < 0.30 ? Math.sin(TK.clamp(p / 0.30) * Math.PI * 0.5) : Math.max(0.15, 1 - (p - 0.30) * 3);
          engineer.userData.pull(strain, 0, localT * 2);
          triggerRope.userData.update([1.9, 0.62, 1.15], [3.53, 0.67, 1.42], { tension: 0.25 + 0.75 * strain });
        };
      }
    },
    {
      duration: 5.0,
      narration: "When the six-ton counterweight dropped, the long sling whipped ninety-kilogram boulders at two hundred kilometers per hour.",
      sfx: "boom",
      env: "grassland",
      camera: { from: [-6.5, 4.0, 12.0], to: [2.8, 4.8, 10.5], lookAt: [0.5, 2.5, 0], fov: 42, shakeAt: 0.35, shakeAmp: 0.26 },
      build(group, THREE, TK) {
        const wall = TK.prefab.castleWall({ rows: 8, cols: 8, x: 1.5 });
        const boulder = TK.mesh.rock(0.58, '#7d7264', [-8, 4, 0]);
        const smoke = TK.fx.smoke([1.5, 1.5, 0], 1.5);
        group.add(wall, boulder, smoke);
        const boulderShadow = TK.motion.groundShadow(boulder, { radius: 0.75, opacity: 0.45 });
        group.add(TK.ui.label("200 KM/H IMPACT", [0.4, 5.8, 0], "#ef4444", "90 KG STONE BOULDER"));
        // Wall face is at x = 1.5 - 0.375 = 1.125; with radius 0.56 the
        // boulder's centre stops at x = 0.565 on contact, then drops,
        // rebounds, bounces and rolls to a stop clear of the wall face.
        const impactPoint = [0.565, 2.3, 0];
        return (localT, p) => {
          wall.userData.animateImpact(p, 0.35);
          smoke.visible = p > 0.35;
          if (p > 0.35) smoke.userData.update(localT - 1.75); // age from impact, not mid-cycle pop-in
          if (p < 0.35) {
            const fp = p / 0.35;
            boulder.position.copy(TK.motion.projectile([-9.0, 4.6, 0], impactPoint, fp, { height: 1.3 }));
          } else {
            const dt = (p - 0.35) * 2.6;
            // Rebound BACK from the wall face, bounce, roll to a stop.
            const flight = TK.motion.ballistic(impactPoint, [-1.3, -2.0, 0], dt, { radius: 0.56, bounce: 0.32 }); // vy carries through the hit
            boulder.position.copy(flight.position);
          }
          boulder.rotation.z = -(boulder.position.x + 9.0) / 0.56 * 0.35; // flight spin, not rolling-without-slipping in air
          boulderShadow.userData.update(0);
        };
      }
    }
  ]
};`,

  longship: `window.SCENE = {
  title: "How Viking Longships Crossed Oceans",
  shots: [
    {
      duration: 5.0,
      narration: "How did Viking longships cross brutal Atlantic storms and still sail right up shallow rivers?",
      sfx: "whoosh",
      env: "ocean",
      camera: { from: [-7, 4.2, 11.5], to: [5, 5.2, 10.0], lookAt: [0, 1.8, 0], fov: 40 },
      build(group, THREE, TK) {
        const ship = TK.prefab.ship({ length: 7.4, sailColor: '#dc2626' });
        const ripples = TK.fx.waterRipples([0, 0.08, 0], 4.5, '#38bdf8');
        ripples.scale.set(1.45, 1, 0.62); // hull-shaped ellipse, not rings through the oars
        group.add(ship, ripples);
        // No foreground dimension line: its badge covered the oar/water
        // contact points. The fact lives in the label subtext instead.
        group.add(TK.ui.label("1 METER SHALLOW DRAFT", [0, 6.1, 0], "#38bdf8", "30M OAK HULL, RIVER READY"));
        return (localT) => { ship.userData.animateRow(localT); ripples.userData.update(localT); };
      }
    }
  ]
};`
};

// ============================================================================
// 4. DOM REFERENCES & APPLICATION STATE
// ============================================================================
const topicInput = document.getElementById('topicInput');
const promptLang = document.getElementById('promptLang');
const promptRegion = document.getElementById('promptRegion');
const promptDuration = document.getElementById('promptDuration');
const copyPromptBtn = document.getElementById('copyPromptBtn');

const audioInput = document.getElementById('audioInput');
const dropzone = document.getElementById('dropzone');
const recordBtn = document.getElementById('recordBtn');
const clearAudioBtn = document.getElementById('clearAudioBtn');
const audioStatus = document.getElementById('audioStatus');
const jsonInput = document.getElementById('jsonInput');
const pasteClipBtn = document.getElementById('pasteClipBtn');
const loadJsonBtn = document.getElementById('loadJsonBtn');
const jsonStatus = document.getElementById('jsonStatus');

const optCaptions = document.getElementById('optCaptions');
const optHighlight = document.getElementById('optHighlight');
const optCaptionStyle = document.getElementById('optCaptionStyle');
const optCaptionPos = document.getElementById('optCaptionPos');
const optPacing = document.getElementById('optPacing');
const optSfx = document.getElementById('optSfx');
const optMusic = document.getElementById('optMusic');
const optAspect = document.getElementById('optAspect');
const optQuality = document.getElementById('optQuality');

const exportBtn = document.getElementById('exportBtn');
const progressWrap = document.getElementById('progressWrap');
const progressBar = document.getElementById('progressBar');
const exportStatus = document.getElementById('exportStatus');

const stageFrame = document.getElementById('stageFrame');
const previewCanvas = document.getElementById('previewCanvas');
const previewCtx = previewCanvas.getContext('2d');
const seekBar = document.getElementById('seekBar');
const timeLabel = document.getElementById('timeLabel');
const aspectLabel = document.getElementById('aspectLabel');
const sceneBadge = document.getElementById('sceneBadge');
const playBtn = document.getElementById('playBtn');
const restartBtn = document.getElementById('restartBtn');

let project = null;
let timeline = [];
let totalDuration = 0;
let uploadedAudioBuffer = null;

let isPlaying = false;
let currentTime = 0;
// Shot-local clock for GLB animation mixers: set by renderFrameAtTime so a
// model animates from its own shot's start (scrub/export safe), not from
// global timeline time.
let shotLocalTime = 0;
let shotLocalGroup = null;
let lastRafTime = 0;
let liveAudioCtx = null;
let liveVoiceNode = null;
let liveMusicNodes = [];
let lastTriggeredSceneIdx = -1;

let mediaRecorder = null;
let recordedChunks = [];
let activeMicStream = null;

// ============================================================================
// 5. THREE.JS PRO STUDIO RENDERER & ENVIRONMENT SYSTEM
// ============================================================================
const webglCanvas = document.createElement('canvas');
const renderer = new THREE.WebGLRenderer({ canvas: webglCanvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.06;
renderer.outputColorSpace = THREE.SRGBColorSpace;

const threeScene = new THREE.Scene();
threeScene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
if ('environmentIntensity' in threeScene) threeScene.environmentIntensity = 0.38;
threeScene.fog = new THREE.FogExp2(0x131b2e, 0.014);
const camera = new THREE.PerspectiveCamera(42, 9 / 16, 0.1, 250);

// Light balance: ONE strong sun for modelling + shadows, weak hemisphere
// for sky/ground bounce, faint cool rim for edge separation, low env IBL.
// (Stacking hemi 0.95 + env + sun washed everything flat and grey.)
const hemiLight = new THREE.HemisphereLight(0xbfdbfe, 0x8a6d3b, 0.5);
threeScene.add(hemiLight);

const sunLight = new THREE.DirectionalLight(0xfff1d6, 2.6);
sunLight.position.set(11, 19, 12);
sunLight.castShadow = true;
sunLight.shadow.mapSize.width = 2048;
sunLight.shadow.mapSize.height = 2048;
sunLight.shadow.camera.near = 6;
sunLight.shadow.camera.far = 48;
const d = 12.5; // tighter frustum = finer shadow texels where the action is
sunLight.shadow.camera.left = -d;
sunLight.shadow.camera.right = d;
sunLight.shadow.camera.top = d;
sunLight.shadow.camera.bottom = -d;
sunLight.shadow.bias = -0.00012;
sunLight.shadow.normalBias = 0.012; // enough vs acne, small enough to keep contact (no peter-panning)
threeScene.add(sunLight);
threeScene.add(sunLight.target);

const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.65);
rimLight.position.set(-12, 9, -11);
threeScene.add(rimLight);
const fillLight = new THREE.DirectionalLight(0xffe4c7, 0.12); // weak fill: modelling comes from the sun
fillLight.position.set(-8, 5, 12);
threeScene.add(fillLight);

const envGroup = new THREE.Group();
threeScene.add(envGroup);

// Terrain height: flat stage in the middle (subjects/crowds/wheels need
// y=0), fbm hills beyond, rising rim toward the ridge ring. One function
// shared by the mesh and every scattered instance so nothing floats.
function terrainHeightAt(x, z) {
  const dist = Math.hypot(x, z);
  const mask = MotionCore.smoothstep((dist - 7.5) / 9);
  const hills = (fbm2(x * 0.045 + 9, z * 0.045 + 3, 7, 4) - 0.46) * 4.4
    + (fbm2(x * 0.16, z * 0.16, 13, 3) - 0.5) * 0.85;
  const rim = MotionCore.smoothstep((dist - 27) / 17) * (1.1 + fbm2(x * 0.03, z * 0.03, 29, 3) * 2.4);
  return mask * hills + rim;
}
const terrainGeo = new THREE.PlaneGeometry(90, 90, 72, 72);
terrainGeo.rotateX(-Math.PI / 2);
const terrainPosAttr = terrainGeo.attributes.position;
const baseTerrainY = new Float32Array(terrainPosAttr.count);
const terrainColors = new Float32Array(terrainPosAttr.count * 3);
for (let i = 0; i < terrainPosAttr.count; i++) {
  const x = terrainPosAttr.getX(i), z = terrainPosAttr.getZ(i);
  baseTerrainY[i] = terrainHeightAt(x, z);
  terrainPosAttr.setY(i, baseTerrainY[i]);
  // Vertex-colour variation: large patchiness + darker/rockier on slopes
  // and in hollows (AO-ish), so the ground is not one flat tint.
  const patch = 0.84 + fbm2(x * 0.11 + 4, z * 0.11, 21, 3) * 0.32;
  const slope = Math.min(1, Math.abs(terrainHeightAt(x + 0.7, z) - baseTerrainY[i])
    + Math.abs(terrainHeightAt(x, z + 0.7) - baseTerrainY[i]));
  const hollow = TK.clamp(1 + baseTerrainY[i] * 0.07, 0.82, 1.05);
  const tone = patch * hollow;
  terrainColors[i * 3] = tone;
  terrainColors[i * 3 + 1] = tone * (1 - slope * 0.10);
  terrainColors[i * 3 + 2] = tone * (1 - slope * 0.20);
}
terrainGeo.setAttribute('color', new THREE.BufferAttribute(terrainColors, 3));
terrainGeo.computeVertexNormals();

const groundTex = getProceduralTexture('ground');
const waterTex = getProceduralTexture('water');
const terrainMat = new THREE.MeshStandardMaterial({
  color: 0xc29b61, map: groundTex, normalMap: groundTex.userData.normalMap,
  normalScale: new THREE.Vector2(0.5, 0.5), vertexColors: true,
  roughness: 0.94, roughnessMap: groundTex.userData.roughnessMap, metalness: 0.0, envMapIntensity: 0.35
});
const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
terrainMesh.receiveShadow = true;
envGroup.add(terrainMesh);

// Soft AO pool under the stage: grounds subjects even where the sun
// shadow falls outside the tight shadow frustum.
const stageAO = new THREE.Mesh(
  new THREE.PlaneGeometry(16, 16),
  new THREE.MeshBasicMaterial({ map: getContactShadowTexture(), transparent: true, opacity: 0.30, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1 })
);
stageAO.rotation.x = -Math.PI / 2;
stageAO.position.y = 0.015;
stageAO.renderOrder = 1;
envGroup.add(stageAO);

// ---- Deterministic scatter (instanced): rocks, shrubs, grass, trees ----
// Ring outside the flat stage, foreground-centre corridor kept clear so
// dressing never occludes the subject from the usual camera side (+z).
const scatterGroup = new THREE.Group();
envGroup.add(scatterGroup);
function scatterPoint(i, salt, rMin, rMax) {
  for (let k = 0; k < 8; k++) {
    const a = seededHash(i * 3 + k * 101, salt) * Math.PI * 2;
    const r = rMin + Math.pow(seededHash(i * 5 + k * 57, salt + 1), 0.8) * (rMax - rMin);
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    if (z > 6.5 && Math.abs(x) < 8.5) continue; // camera corridor
    return [x, z, a];
  }
  return [rMax, -rMax * 0.5, 0];
}
function makeScatter(geo, mat, count, opts) {
  const inst = new THREE.InstancedMesh(geo, mat, count);
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  for (let i = 0; i < count; i++) {
    const [x, z] = scatterPoint(i, opts.salt, opts.rMin, opts.rMax);
    const sc = opts.sMin + seededHash(i, opts.salt + 2) * (opts.sMax - opts.sMin);
    dummy.position.set(x, opts.flatY !== undefined ? opts.flatY : terrainHeightAt(x, z) + (opts.yOff || 0) * sc, z);
    dummy.rotation.set(0, seededHash(i, opts.salt + 3) * Math.PI * 2, 0);
    dummy.scale.set(sc * (0.85 + seededHash(i, opts.salt + 4) * 0.4), sc, sc * (0.85 + seededHash(i, opts.salt + 5) * 0.4));
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);
    if (opts.tints) {
      col.set(opts.tints[i % opts.tints.length]).multiplyScalar(0.85 + seededHash(i, opts.salt + 6) * 0.3);
      inst.setColorAt(i, col);
    }
  }
  if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  inst.castShadow = !!opts.cast;
  inst.receiveShadow = true;
  inst.userData.envs = opts.envs;
  scatterGroup.add(inst);
  return inst;
}
{
  // Displaced rock geometry shared by the instanced rocks/islets.
  const rockGeo = new THREE.IcosahedronGeometry(0.55, 1);
  const rp = rockGeo.attributes.position, rv = new THREE.Vector3();
  for (let i = 0; i < rp.count; i++) {
    rv.fromBufferAttribute(rp, i);
    const key = Math.abs(Math.round(rv.x * 40) * 73856093 ^ Math.round(rv.y * 40) * 19349663 ^ Math.round(rv.z * 40) * 83492791) % 100000;
    rv.multiplyScalar(0.74 + seededHash(key, 7) * 0.45);
    rv.y *= 0.72;
    rp.setXYZ(i, rv.x, rv.y, rv.z);
  }
  rockGeo.computeVertexNormals();
  const rockMat = TK.mat.stone('#8d8577'); rockMat.flatShading = true;
  makeScatter(rockGeo, rockMat, 130, { salt: 41, rMin: 8, rMax: 30, sMin: 0.35, sMax: 1.7, yOff: 0.10, cast: true, envs: ['desert', 'grassland', 'night_castle'], tints: ['#a89880', '#8d8577', '#b3a284', '#7c7466'] });
  // Ocean islets: same rocks, further out, sitting in the water.
  makeScatter(rockGeo, rockMat, 26, { salt: 97, rMin: 19, rMax: 34, sMin: 1.6, sMax: 4.2, flatY: -0.18, cast: false, envs: ['ocean'], tints: ['#6b7a72', '#7d8a7a', '#5d6e66'] });
  // Shrubs / dry scrub blobs
  const shrubGeo = new THREE.IcosahedronGeometry(0.42, 1);
  shrubGeo.scale(1, 0.62, 1); shrubGeo.translate(0, 0.24, 0);
  const shrubMat = TK.mat.solid('#ffffff', 0.9); shrubMat.flatShading = true;
  makeScatter(shrubGeo, shrubMat, 110, { salt: 53, rMin: 8, rMax: 27, sMin: 0.6, sMax: 1.6, cast: false, envs: ['desert', 'grassland', 'night_castle'], tints: ['#7a7a3d', '#5d7038', '#8a8148', '#4d6335'] });
  // Grass tufts (grassland only; instanced blades, no shadow casting)
  const bladeGeo = new THREE.ConeGeometry(0.09, 0.5, 5);
  bladeGeo.translate(0, 0.24, 0);
  const bladeMat = TK.mat.solid('#ffffff', 0.9); bladeMat.flatShading = true;
  makeScatter(bladeGeo, bladeMat, 650, { salt: 67, rMin: 7.8, rMax: 24, sMin: 0.7, sMax: 1.9, cast: false, envs: ['grassland'], tints: ['#4a8a3f', '#5da34a', '#3c7534', '#79b356'] });
  // Trees: instanced trunks + canopies sharing placements via same salt
  const trunkGeo = new THREE.CylinderGeometry(0.13, 0.24, 1.9, 8);
  trunkGeo.translate(0, 0.95, 0);
  makeScatter(trunkGeo, TK.mat.wood('#5c3a1b'), 42, { salt: 83, rMin: 10.5, rMax: 28, sMin: 0.9, sMax: 1.9, cast: true, envs: ['grassland', 'night_castle'] });
  const canopyGeo = new THREE.IcosahedronGeometry(1.05, 1);
  canopyGeo.scale(1, 0.85, 1); canopyGeo.translate(0, 2.55, 0);
  const canopyMat = TK.mat.solid('#ffffff', 0.9); canopyMat.flatShading = true;
  makeScatter(canopyGeo, canopyMat, 42, { salt: 83, rMin: 10.5, rMax: 28, sMin: 0.9, sMax: 1.9, cast: true, envs: ['grassland', 'night_castle'], tints: ['#2f6b33', '#3a7d3e', '#27592c', '#478a42'] });
}

// ---- Clouds: instanced flattened puffs in clusters, slow drift ----
const cloudMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45, depthWrite: false, fog: true });
const cloudsGroup = new THREE.Group();
{
  const puffGeo = new THREE.SphereGeometry(1, 14, 10);
  const puffs = new THREE.InstancedMesh(puffGeo, cloudMat, 90);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < 90; i++) {
    const cluster = Math.floor(i / 6);
    const ca = seededHash(cluster, 101) * Math.PI * 2;
    const cr = 27 + seededHash(cluster, 103) * 17;
    const cx = Math.cos(ca) * cr, cz = Math.sin(ca) * cr, cy = 13.5 + seededHash(cluster, 107) * 9;
    dummy.position.set(
      cx + (seededHash(i, 109) - 0.5) * 7,
      cy + (seededHash(i, 113) - 0.5) * 1.6,
      cz + (seededHash(i, 127) - 0.5) * 4
    );
    const sc = 1.6 + seededHash(i, 131) * 2.6;
    dummy.scale.set(sc * 1.7, sc * 0.42, sc);
    dummy.rotation.y = seededHash(i, 137) * Math.PI;
    dummy.updateMatrix();
    puffs.setMatrixAt(i, dummy.matrix);
  }
  puffs.renderOrder = 1;
  cloudsGroup.add(puffs);
}
envGroup.add(cloudsGroup);

// ---- Birds: a few distant flapping silhouettes (daytime envs only) ----
const birdsGroup = new THREE.Group();
const birds = [];
{
  const birdMat = new THREE.MeshBasicMaterial({ color: 0x1e293b, fog: true });
  for (let i = 0; i < 7; i++) {
    const bird = new THREE.Group();
    const wingGeo = new THREE.BoxGeometry(0.62, 0.03, 0.16);
    wingGeo.translate(0.31, 0, 0);
    const wingL = new THREE.Mesh(wingGeo, birdMat);
    const wingR = new THREE.Mesh(wingGeo, birdMat);
    wingR.rotation.y = Math.PI;
    const bodyB = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.5, 6), birdMat);
    bodyB.rotation.x = Math.PI / 2;
    bird.add(wingL, wingR, bodyB);
    birdsGroup.add(bird);
    birds.push({ bird, wingL, wingR, phase: seededHash(i, 139) * 6.28, radius: 15 + seededHash(i, 149) * 8, height: 8.5 + seededHash(i, 151) * 4, speed: 0.035 + seededHash(i, 157) * 0.02 });
  }
}
envGroup.add(birdsGroup);

// Distant ridge silhouettes: a fog-faded ring that gives the horizon depth
// and hides the terrain edge against the 2D sky gradient.
const silhouetteMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 1, metalness: 0, flatShading: true });
const silhouetteGroup = new THREE.Group();
for (let i = 0; i < 26; i++) {
  const a = (i / 26) * Math.PI * 2;
  const h1 = ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1;
  const h2 = ((Math.sin(i * 78.233) * 43758.5453) % 1 + 1) % 1;
  const ridge = new THREE.Mesh(new THREE.ConeGeometry(7 + h2 * 7, 3.2 + h1 * 4.6, 5), silhouetteMat);
  const rad = 38 + h2 * 7;
  ridge.position.set(Math.cos(a) * rad, (3.2 + h1 * 4.6) / 2 - 0.6, Math.sin(a) * rad);
  ridge.rotation.y = h1 * Math.PI;
  ridge.scale.z = 0.55;
  silhouetteGroup.add(ridge);
}
envGroup.add(silhouetteGroup);

const gridFloorMesh = new THREE.Mesh(
  new THREE.PlaneGeometry(90, 90),
  new THREE.MeshStandardMaterial({ map: getProceduralTexture('grid'), roughness: 0.85, metalness: 0.0, envMapIntensity: 0.3 })
);
gridFloorMesh.rotation.x = -Math.PI / 2;
gridFloorMesh.position.y = -0.01;
gridFloorMesh.receiveShadow = true;
envGroup.add(gridFloorMesh);

const particleCount = 240;
const partPos = new Float32Array(particleCount * 3);
for (let i = 0; i < particleCount; i++) {
  const r1 = ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1;
  const r2 = ((Math.sin(i * 78.233) * 43758.5453) % 1 + 1) % 1;
  const r3 = ((Math.sin(i * 39.346) * 43758.5453) % 1 + 1) % 1;
  partPos[i * 3] = (r1 - 0.5) * 40;
  partPos[i * 3 + 1] = 0.5 + r2 * 18;
  partPos[i * 3 + 2] = (r3 - 0.5) * 40;
}
const partGeo = new THREE.BufferGeometry();
partGeo.setAttribute('position', new THREE.BufferAttribute(partPos, 3));
const particlesMesh = new THREE.Points(
  partGeo,
  new THREE.PointsMaterial({ color: 0xfef08a, size: 0.14, map: getSoftParticleTexture(), transparent: true, opacity: 0.5, depthWrite: false, sizeAttenuation: true })
);
threeScene.add(particlesMesh);

const activeGroup = new THREE.Group();
threeScene.add(activeGroup);

const ENV_PRESETS = {
  // skyMid + horizon glow, fog matched to the horizon colour (no seam),
  // sun/hemi/exposure per biome so lighting stays continuous across shots.
  desert:      { skyTop: '#1e3a5f', skyMid: '#b45309', skyBot: '#f59e0b', fog: 0xd97706, fogDensity: 0.013, terrain: '#d4a359', grid: false, sun: 0xffe3b3, sunI: 2.7, hemiSky: 0xbfdbfe, hemiGround: 0xb45309, hemiI: 0.5, rim: 0xfbbf24, exposure: 1.06, envI: 0.38, silhouette: 0x92400e, particles: 0.30, pColor: 0xfde68a, pScaleY: 0.32, cloud: 0.40, cloudColor: 0xfff3e0, birds: true, ao: 0.30 },
  grassland:   { skyTop: '#0c4a6e', skyMid: '#0369a1', skyBot: '#7dd3fc', fog: 0x7fb3d5, fogDensity: 0.014, terrain: '#3e7d46', grid: false, sun: 0xfff4d6, sunI: 2.5, hemiSky: 0xbae6fd, hemiGround: 0x365314, hemiI: 0.52, rim: 0x93c5fd, exposure: 1.05, envI: 0.4, silhouette: 0x1e4d3a, particles: 0.22, pColor: 0xffffff, pScaleY: 0.45, cloud: 0.55, cloudColor: 0xffffff, birds: true, ao: 0.28 },
  ocean:       { skyTop: '#082f49', skyMid: '#075985', skyBot: '#38bdf8', fog: 0x2e7fb8, fogDensity: 0.015, terrain: '#0e7490', grid: false, sun: 0xfff7e0, sunI: 2.5, hemiSky: 0xa5d8ff, hemiGround: 0x164e63, hemiI: 0.5, rim: 0x7dd3fc, exposure: 1.05, envI: 0.5, silhouette: 0x155e75, particles: 0.20, pColor: 0xe0f2fe, pScaleY: 0.4, cloud: 0.50, cloudColor: 0xffffff, birds: true, ao: 0.0 },
  night_castle:{ skyTop: '#020617', skyMid: '#1e1b4b', skyBot: '#3730a3', fog: 0x1e1b4b, fogDensity: 0.019, terrain: '#3b475c', grid: false, sun: 0xa5b4fc, sunI: 1.15, hemiSky: 0x6366f1, hemiGround: 0x1e293b, hemiI: 0.34, rim: 0x818cf8, exposure: 1.0, envI: 0.22, silhouette: 0x111827, particles: 0.85, pColor: 0xe0e7ff, pScaleY: 1.0, cloud: 0.10, cloudColor: 0x334155, birds: false, ao: 0.34 },
  space:       { skyTop: '#020617', skyMid: '#050914', skyBot: '#0b1120', fog: 0x020617, fogDensity: 0.008, terrain: '#090d16', grid: true, sun: 0xe2e8f0, sunI: 2.2, hemiSky: 0x334155, hemiGround: 0x020617, hemiI: 0.25, rim: 0x60a5fa, exposure: 1.02, envI: 0.3, silhouette: 0x0f172a, particles: 0.95, pColor: 0xffffff, pScaleY: 1.0, cloud: 0.0, cloudColor: 0xffffff, birds: false, ao: 0.0 },
  grid:        { skyTop: '#070b14', skyMid: '#0b1220', skyBot: '#16213a', fog: 0x0b1120, fogDensity: 0.013, terrain: '#0d1322', grid: true, sun: 0xe0f2fe, sunI: 2.3, hemiSky: 0x475569, hemiGround: 0x0f172a, hemiI: 0.38, rim: 0x38bdf8, exposure: 1.04, envI: 0.35, silhouette: 0x111c30, particles: 0.45, pColor: 0xbae6fd, pScaleY: 0.8, cloud: 0.0, cloudColor: 0xffffff, birds: false, ao: 0.0 }
};

let _lastEnvName = null;
let _lastOceanKey = null;
function applyEnvPreset(envName, t) {
  const preset = ENV_PRESETS[envName] || ENV_PRESETS.desert;
  const envChanged = envName !== _lastEnvName;
  if (envChanged) {
    _lastEnvName = envName;
    threeScene.fog.color.setHex(preset.fog);
    threeScene.fog.density = preset.fogDensity;
    gridFloorMesh.visible = preset.grid;
    terrainMesh.visible = !preset.grid;
    silhouetteGroup.visible = !preset.grid;
    silhouetteMat.color.setHex(preset.silhouette);
    sunLight.color.setHex(preset.sun);
    sunLight.intensity = preset.sunI;
    hemiLight.color.setHex(preset.hemiSky);
    hemiLight.groundColor.setHex(preset.hemiGround);
    hemiLight.intensity = preset.hemiI;
    rimLight.color.setHex(preset.rim);
    renderer.toneMappingExposure = preset.exposure;
    if ('environmentIntensity' in threeScene) threeScene.environmentIntensity = preset.envI;
    particlesMesh.material.opacity = preset.particles;
    particlesMesh.material.color.setHex(preset.pColor || 0xfef08a);
    particlesMesh.scale.y = preset.pScaleY || 1; // dust hangs low, stars fill the sky
    scatterGroup.children.forEach(inst => {
      inst.visible = !preset.grid && inst.userData.envs.includes(envName);
    });
    cloudsGroup.visible = (preset.cloud || 0) > 0;
    cloudMat.opacity = preset.cloud || 0;
    cloudMat.color.setHex(preset.cloudColor || 0xffffff);
    birdsGroup.visible = !!preset.birds;
    stageAO.visible = !preset.grid && (preset.ao || 0) > 0;
    stageAO.material.opacity = preset.ao || 0;
    if (!preset.grid) {
      terrainMat.color.set(preset.terrain);
      const isOcean = envName === 'ocean';
      // Water: smooth + reflective with scrolling normal/roughness detail
      // (sun glitter path). Land: textured, rough, normal-mapped.
      terrainMat.map = isOcean ? null : groundTex;
      terrainMat.normalMap = isOcean ? waterTex.userData.normalMap : groundTex.userData.normalMap;
      terrainMat.normalScale.set(isOcean ? 0.65 : 0.5, isOcean ? 0.65 : 0.5);
      terrainMat.roughnessMap = isOcean ? waterTex.userData.roughnessMap : groundTex.userData.roughnessMap;
      terrainMat.roughness = isOcean ? 0.20 : 0.97;
      terrainMat.metalness = 0.0; // water/sand are dielectrics, never metallic
      terrainMat.envMapIntensity = isOcean ? 1.15 : 0.35;
      terrainMat.needsUpdate = true;
    }
  }
  if (!preset.grid && envName === 'ocean') {
    const oceanKey = Math.floor(t * 15);
    if (oceanKey === _lastOceanKey && !envChanged) {
      // same quantized wave step: terrain/normals/scroll already correct
    } else {
    _lastOceanKey = oceanKey;
    for (let i = 0; i < terrainPosAttr.count; i++) {
      const x = terrainPosAttr.getX(i), z = terrainPosAttr.getZ(i);
      const dist = Math.hypot(x, z);
      const amp = 0.10 + TK.clamp((dist - 4) / 14, 0, 1) * 0.16; // calmer under the hull
      terrainPosAttr.setY(i, (Math.sin(x * 0.42 + t * 2.1) + Math.cos(z * 0.38 + t * 1.7)) * amp);
    }
    terrainPosAttr.needsUpdate = true;
    terrainGeo.computeVertexNormals(); // wave lighting must follow the waves
    // Scroll water detail deterministically with frame time t.
    const off = (t * 0.016) % 1, off2 = (t * 0.010) % 1;
    waterTex.offset.set(off, off2);
    waterTex.userData.normalMap.offset.set(off, off2);
    waterTex.userData.roughnessMap.offset.set(-off2, off);
    }
  } else if (!preset.grid && envChanged) {
    // Static terrain: write heights once per env change, not every frame.
    for (let i = 0; i < terrainPosAttr.count; i++) terrainPosAttr.setY(i, baseTerrainY[i]);
    terrainPosAttr.needsUpdate = true;
    terrainGeo.computeVertexNormals();
  }
  particlesMesh.rotation.y = t * 0.012; // slow drift, not a rotating starfield
  particlesMesh.position.y = Math.sin(t * 0.4) * 0.15;
  // Clouds drift and birds circle/flap: pure functions of frame time t.
  cloudsGroup.rotation.y = t * 0.0035;
  if (birdsGroup.visible) {
    birds.forEach(b => {
      const a = b.phase + t * b.speed * Math.PI * 2 * 0.16;
      const x = Math.cos(a) * b.radius, z = Math.sin(a) * b.radius;
      b.bird.position.set(x, b.height + Math.sin(t * 0.7 + b.phase) * 0.5, z);
      b.bird.rotation.y = Math.atan2(-Math.sin(a), Math.cos(a));
      const flap = 0.12 + Math.sin(t * 7.5 + b.phase * 3) * 0.55;
      b.wingL.rotation.z = flap;
      b.wingR.rotation.z = flap; // mirrored by rotation.y=PI on the mesh
    });
  }
  return preset;
}

// ============================================================================
// 6. SCENE PARSER & COMPILER
// ============================================================================
function disposeGroup(grp) {
  grp.traverse(c => {
    if (c.geometry) c.geometry.dispose();
    if (c.material) {
      if (Array.isArray(c.material)) c.material.forEach(m => m.dispose());
      else c.material.dispose();
    }
  });
}

function parseUserSceneCode(rawText) {
  const raw = rawText.trim();
  const fenceMatch = raw.match(/```(?:javascript|js|json)?\s*([\s\S]*?)```/i);
  const code = (fenceMatch ? fenceMatch[1] : raw).trim();

  window.SCENE = null;
  let result = null;
  try {
    const runner = new Function('THREE', 'TK', `"use strict"; let SCENE = null; ${code}\n return window.SCENE || SCENE;`);
    result = runner(THREE, TK);
  } catch {
    const fallbackRunner = new Function('THREE', 'TK', `return (${code});`);
    result = fallbackRunner(THREE, TK);
  }

  const shots = result?.shots || result?.scenes;
  if (!result || !Array.isArray(shots) || !shots.length) {
    throw new Error('Scene code must define window.SCENE with a non-empty "shots" array.');
  }
  result.shots = shots;
  return result;
}

function buildTimelineAndMeshes(proj) {
  while (activeGroup.children.length) {
    const child = activeGroup.children[0];
    disposeGroup(child);
    activeGroup.remove(child);
  }

  const shots = proj.shots;
  const pacingMultiplier = optPacing ? Number(optPacing.value) || 1.25 : 1.25;
  const rawTotal = shots.reduce((acc, s) => acc + (Number(s.duration) || 5.0), 0);
  const scaleFactor = uploadedAudioBuffer ? (uploadedAudioBuffer.duration / rawTotal) : pacingMultiplier;

  let cursor = 0;
  timeline = shots.map((shot, idx) => {
    const dur = (Number(shot.duration) || 5.0) * scaleFactor;
    const start = cursor;
    const end = cursor + dur;
    cursor = end;

    const words = (shot.narration || shot.text || '').trim().split(/\s+/).filter(Boolean);
    const weights = words.map(w => w.length + (/[.,!?،؟]$/.test(w) ? 3.5 : 0));
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    let wCursor = start + 0.08;
    const usableDur = Math.max(0.25, dur - 0.18);
    const wordTimings = words.map((word, wi) => {
      const wDur = (weights[wi] / totalW) * usableDur;
      const item = { word, start: wCursor, end: wCursor + wDur };
      wCursor += wDur;
      return item;
    });

    const shotGroup = new THREE.Group();
    shotGroup.visible = false;
    activeGroup.add(shotGroup);

    let updateFn = null;
    if (typeof shot.build === 'function') {
      updateFn = shot.build(shotGroup, THREE, TK);
    }

    return { ...shot, index: idx, start, end, duration: dur, wordTimings, group: shotGroup, updateFn };
  });

  totalDuration = cursor;
  _lastVisibleIdx = -1;
  seekBar.max = totalDuration.toFixed(2);
}

// ============================================================================
// 7. DETERMINISTIC FRAME COMPOSITOR & EDGE-SAFE / RTL CAPTIONS
// ============================================================================
function getDimensions(forExport) {
  const aspect = optAspect.value;
  const q = Number(optQuality.value);
  if (forExport) {
    if (aspect === '16:9') return q === 1080 ? [1920, 1080] : [1280, 720];
    if (aspect === '1:1') return q === 1080 ? [1080, 1080] : [720, 720];
    return q === 1080 ? [1080, 1920] : [720, 1280];
  }
  if (aspect === '16:9') return [960, 540];
  if (aspect === '1:1') return [720, 720];
  return [720, 1280];
}

function updatePreviewAspect() {
  const [w, h] = getDimensions(false);
  previewCanvas.width = w;
  previewCanvas.height = h;
  stageFrame.className = `stage-frame ratio-${optAspect.value.replace(':', '-')}`;
  aspectLabel.textContent = `${optAspect.value} • 30 fps`;
  renderPreview();
}

let _gradCache = { key: '', sky: null, glow: null, vig: null };
let _lastVisibleIdx = -1;
function renderFrameAtTime(t, targetCanvas, targetCtx) {
  if (!project || !timeline.length) return 0;

  const W = targetCanvas.width, H = targetCanvas.height;
  const clampedT = TK.clamp(t, 0, Math.max(0, totalDuration - 0.0001));
  const active = timeline.find(s => clampedT >= s.start && clampedT < s.end) || timeline[timeline.length - 1];
  const localT = clampedT - active.start;
  const p = TK.clamp(localT / active.duration, 0, 1);

  const preset = applyEnvPreset(active.env || 'desert', clampedT);
  const gradKey = W + 'x' + H + ':' + preset.skyTop + preset.skyMid + preset.skyBot;
  if (_gradCache.key !== gradKey) {
    const grad = targetCtx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, preset.skyTop);
    grad.addColorStop(0.55, preset.skyMid || preset.skyTop);
    grad.addColorStop(0.82, preset.skyBot);
    grad.addColorStop(1, preset.skyBot);
    // Horizon glow behind the subject: separates silhouettes from the sky
    // and matches the fog colour so terrain melts into the backdrop.
    const glow = targetCtx.createRadialGradient(W * 0.5, H * 0.62, 10, W * 0.5, H * 0.62, W * 0.85);
    glow.addColorStop(0, 'rgba(255,236,200,0.20)');
    glow.addColorStop(1, 'rgba(255,236,200,0)');
    const vig = targetCtx.createRadialGradient(W / 2, H / 2, W * 0.35, W / 2, H / 2, Math.max(W, H) * 0.72);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,0.38)');
    _gradCache = { key: gradKey, sky: grad, glow, vig };
  }
  targetCtx.fillStyle = _gradCache.sky;
  targetCtx.fillRect(0, 0, W, H);
  targetCtx.fillStyle = _gradCache.glow;
  targetCtx.fillRect(0, 0, W, H);

  if (_lastVisibleIdx !== active.index) {
    _lastVisibleIdx = active.index;
    timeline.forEach((s, i) => { s.group.visible = (i === active.index); });
  }
  shotLocalTime = localT;
  shotLocalGroup = active.group;
  if (typeof active.updateFn === 'function') {
    active.updateFn(localT, p, THREE, TK, camera);
  }

  const camSpec = active.camera || {};
  const from = camSpec.from || [-8, 5, 13], to = camSpec.to || [4, 6, 11], look = camSpec.lookAt || [0, 2.5, 0];
  const cp = TK.easeInOut(p);

  let cx = TK.lerp(from[0], to[0], cp);
  let cy = TK.lerp(from[1], to[1], cp) + Math.sin(cp * Math.PI) * (camSpec.arc || 0);
  let cz = TK.lerp(from[2], to[2], cp);

  if (typeof camSpec.shakeAt === 'number') {
    // Shake scaled by impact mass (camSpec.shakeAmp): a wall hit kicks
    // harder than a capstone seating. Decays in ~0.25 of the shot.
    const dtShake = p - camSpec.shakeAt;
    if (dtShake >= 0 && dtShake < 0.25) {
      const amp = (camSpec.shakeAmp !== undefined ? camSpec.shakeAmp : 0.16);
      const decay = Math.exp(-dtShake * 15) * amp;
      cx += Math.sin(dtShake * 72) * decay;
      cy += Math.cos(dtShake * 58) * decay * 0.8;
    }
  }

  const newFov = camSpec.fov || 42, newAspect = W / H;
  if (camera.fov !== newFov || camera.aspect !== newAspect) {
    camera.fov = newFov;
    camera.aspect = newAspect;
    camera.updateProjectionMatrix();
  }
  if (webglCanvas.width !== W || webglCanvas.height !== H) {
    renderer.setSize(W, H, false);
  }

  camera.position.set(cx, cy, cz);
  camera.lookAt(look[0], look[1], look[2]);

  renderer.render(threeScene, camera);
  targetCtx.drawImage(webglCanvas, 0, 0, W, H);

  targetCtx.fillStyle = _gradCache.vig;
  targetCtx.fillRect(0, 0, W, H);

  if (localT < 0.14) {
    targetCtx.fillStyle = `rgba(0,0,0,${(1 - localT / 0.14) * 0.35})`;
    targetCtx.fillRect(0, 0, W, H);
  }

  if (optCaptions.checked && active.wordTimings.length) {
    drawCaptions(targetCtx, active.wordTimings, clampedT, W, H);
  }

  return active.index;
}

// Caption defaults (Mohamed's TikTok style): large bold ALL-CAPS, 2-3
// words at a time, white text, current word yellow, thick black outline.
// Set once at startup; the style/colour controls remain fully usable.
function applyCaptionDefaults() {
  if (optCaptions) optCaptions.checked = true;
  if (optCaptionStyle && [...optCaptionStyle.options].some(o => o.value === 'pop')) {
    optCaptionStyle.value = 'pop';
  }
  if (optHighlight) optHighlight.value = '#facc15'; // yellow current word
}

const _captionMeasureCache = new Map();
function drawCaptions(ctx, wordTimings, t, W, H) {
  // 2-3 words at a time in every aspect (16:9 used to show 4).
  const chunkSize = 3;
  let activeWordIdx = wordTimings.findIndex(w => t >= w.start && t <= w.end);
  if (activeWordIdx === -1) {
    activeWordIdx = t < wordTimings[0].start ? 0 : wordTimings.length - 1;
  }
  const chunkStart = Math.floor(activeWordIdx / chunkSize) * chunkSize;
  const chunk = wordTimings.slice(chunkStart, chunkStart + chunkSize);

  const style = optCaptionStyle ? optCaptionStyle.value : 'pop';
  const highlightColor = optHighlight ? optHighlight.value : '#facc15';
  const baseUnit = Math.min(W, H);
  const drawY = (optCaptionPos && optCaptionPos.value === 'center') ? H * 0.52 : H * 0.81;

  const rawJoined = chunk.map(w => w.word).join(' ');
  const isRTL = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\u0590-\u05FF]/.test(rawJoined);

  const fontFamily = isRTL
    ? `system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif`
    : (style === 'clean' ? `system-ui, -apple-system, sans-serif` : `Impact, "Arial Black", system-ui, sans-serif`);

  // ALL-CAPS for Latin words even inside an RTL chunk; Arabic has no case
  // and is left exactly as written so shaping/letters stay intact.
  const rtlScript = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\u0590-\u05FF]/;
  const wordsText = chunk.map(w => (style === 'clean' || rtlScript.test(w.word)) ? w.word : w.word.toUpperCase());

  // Large TikTok size (~8% of the short side), shrunk only as needed so
  // the chunk (incl. outline + current-word pop) stays in the safe zone.
  const maxSafeWidth = W * 0.86;
  let fontSize = Math.round(baseUnit * (style === 'clean' ? 0.055 : 0.08));

  ctx.save();
  const measureKey = style + '|' + W + '|' + fontSize + '|' + wordsText.join(' ');
  let measured = _captionMeasureCache.get(measureKey);
  if (!measured) {
    ctx.font = `900 ${fontSize}px ${fontFamily}`;
    let spaceW = ctx.measureText(' ').width;
    let widths = wordsText.map(txt => ctx.measureText(txt).width);
    let totalW = widths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, chunk.length - 1);
    if (totalW > maxSafeWidth) {
      fontSize = Math.max(Math.round(baseUnit * 0.034), Math.floor(fontSize * (maxSafeWidth / totalW)));
      ctx.font = `900 ${fontSize}px ${fontFamily}`;
      spaceW = ctx.measureText(' ').width;
      widths = wordsText.map(txt => ctx.measureText(txt).width);
      totalW = widths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, chunk.length - 1);
    }
    measured = { fontSize, spaceW, widths, totalW };
    if (_captionMeasureCache.size > 96) _captionMeasureCache.clear();
    _captionMeasureCache.set(measureKey, measured);
  }
  fontSize = measured.fontSize;
  const spaceW = measured.spaceW, widths = measured.widths, totalW = measured.totalW;
  ctx.font = `900 ${fontSize}px ${fontFamily}`;

  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  // Thick black outline: stroke is centred on the glyph edge and the fill
  // covers its inner half, so 0.26em stroke ~= 0.13em visible outline.
  ctx.lineWidth = Math.round(fontSize * 0.26);
  ctx.textAlign = 'left';
  ctx.direction = isRTL ? 'rtl' : 'ltr';

  if (style === 'pill') {
    const padX = fontSize * 0.55, padY = fontSize * 0.35;
    ctx.fillStyle = 'rgba(10, 14, 24, 0.86)';
    ctx.beginPath();
    ctx.roundRect((W - totalW) / 2 - padX, drawY - fontSize / 2 - padY, totalW + padX * 2, fontSize + padY * 2, 18);
    ctx.fill();
  }

  let cursorX = isRTL ? (W + totalW) / 2 : (W - totalW) / 2;
  wordsText.forEach((text, i) => {
    const wWidth = widths[i];
    const drawX = isRTL ? (cursorX - wWidth) : cursorX;
    const isCurrent = (chunkStart + i) === activeWordIdx;

    ctx.save();
    if (isCurrent && style === 'pop') {
      const cx = drawX + wWidth / 2;
      ctx.translate(cx, drawY);
      ctx.scale(1.08, 1.08); // pop without swallowing neighbours/edges
      ctx.translate(-cx, -drawY);
    }
    if (style !== 'pill') {
      ctx.strokeStyle = '#000000';
      ctx.strokeText(text, drawX, drawY);
      ctx.strokeText(text, drawX, drawY); // second pass: solid, even outline
    }
    ctx.fillStyle = isCurrent ? highlightColor : '#ffffff';
    ctx.fillText(text, drawX, drawY);
    ctx.restore();

    cursorX += isRTL ? -(wWidth + spaceW) : (wWidth + spaceW);
  });

  ctx.restore();
}

// ============================================================================
// 8. PROCEDURAL SOUND DESIGN & WEBCODECS MP4 EXPORTER
// ============================================================================
function scheduleSfx(ctx, dest, type, when) {
  if (!type || type === 'none') return;
  const gain = ctx.createGain();
  gain.connect(dest);

  if (type === 'boom' || type === 'thud' || type === 'stone') {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(type === 'boom' ? 110 : 145, when);
    osc.frequency.exponentialRampToValueAtTime(32, when + (type === 'boom' ? 0.55 : 0.3));
    gain.gain.setValueAtTime(0.5, when);
    gain.gain.exponentialRampToValueAtTime(0.001, when + (type === 'boom' ? 0.6 : 0.34));
    osc.connect(gain);
    osc.start(when);
    osc.stop(when + 0.65);
  } else if (type === 'wood' || type === 'pop' || type === 'ding' || type === 'chime') {
    const osc = ctx.createOscillator();
    osc.type = type === 'wood' ? 'triangle' : 'sine';
    const f0 = type === 'wood' ? 190 : type === 'chime' ? 660 : 880;
    const f1 = type === 'wood' ? 95 : 1320;
    osc.frequency.setValueAtTime(f0, when);
    osc.frequency.exponentialRampToValueAtTime(f1, when + 0.16);
    gain.gain.setValueAtTime(0.001, when);
    gain.gain.linearRampToValueAtTime(0.28, when + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, when + 0.42);
    osc.connect(gain);
    osc.start(when);
    osc.stop(when + 0.45);
  } else {
    const len = Math.floor(ctx.sampleRate * 0.38);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(300, when);
    filter.frequency.exponentialRampToValueAtTime(1800, when + 0.18);
    filter.frequency.exponentialRampToValueAtTime(360, when + 0.38);
    gain.gain.setValueAtTime(0.001, when);
    gain.gain.linearRampToValueAtTime(0.24, when + 0.12);
    gain.gain.exponentialRampToValueAtTime(0.001, when + 0.38);
    src.connect(filter).connect(gain);
    src.start(when);
  }
}

function scheduleMusic(ctx, dest, style, startTime, duration) {
  if (!style || style === 'none') return [];
  const master = ctx.createGain();
  const level = style === 'epic' ? 0.075 : 0.05;
  master.gain.setValueAtTime(0.001, startTime);
  master.gain.linearRampToValueAtTime(level, startTime + 0.7);
  master.gain.setValueAtTime(level, Math.max(startTime + 0.7, startTime + duration - 0.7));
  master.gain.linearRampToValueAtTime(0.001, startTime + duration);
  master.connect(dest);

  const freqs = style === 'epic' ? [65.41, 98.0, 130.81, 196.0] : [130.81, 196.0, 246.94, 293.66];
  return freqs.map(f => {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = f;
    osc.connect(master);
    osc.start(startTime);
    osc.stop(startTime + duration);
    return osc;
  });
}

async function renderMixedAudioBuffer(durationSec, sampleRate = 48000) {
  const totalSamples = Math.ceil(durationSec * sampleRate);
  const offline = new OfflineAudioContext(2, totalSamples, sampleRate);
  const compressor = offline.createDynamicsCompressor();
  compressor.connect(offline.destination);

  if (uploadedAudioBuffer) {
    const voice = offline.createBufferSource();
    voice.buffer = uploadedAudioBuffer;
    voice.connect(compressor);
    voice.start(0);
  }
  scheduleMusic(offline, compressor, optMusic.value, 0, durationSec);
  if (optSfx.checked) {
    timeline.forEach(shot => scheduleSfx(offline, compressor, shot.sfx, shot.start + 0.02));
  }
  return await offline.startRendering();
}

async function exportMP4() {
  if (typeof VideoEncoder === 'undefined') {
    exportStatus.className = 'status err';
    exportStatus.textContent = 'WebCodecs is unavailable in this browser. Open in Chrome, Edge, or Safari 16.4+ over HTTPS.';
    return;
  }

  stopPlayback();
  exportBtn.disabled = true;
  progressWrap.style.display = 'block';
  progressBar.style.width = '0%';
  exportStatus.className = 'status';
  exportStatus.textContent = 'Initializing H.264 & AAC encoders...';

  try {
    const fps = 30;
    const [width, height] = getDimensions(true);
    const totalFrames = Math.ceil(totalDuration * fps);
    const bitrate = Math.max(width, height) >= 1920 ? 6_500_000 : 3_200_000;

    let videoCodec = null;
    for (const codec of ['avc1.64002a', 'avc1.4d002a', 'avc1.42002a']) {
      const support = await VideoEncoder.isConfigSupported({ codec, width, height, bitrate, framerate: fps });
      if (support.supported) { videoCodec = codec; break; }
    }
    if (!videoCodec) throw new Error('Browser does not support H.264 encoding at this resolution.');

    const sampleRate = 48000, numberOfChannels = 2;
    const hasAudio = Boolean(uploadedAudioBuffer || optMusic.value !== 'none' || optSfx.checked);
    let enableAudio = false;
    if (hasAudio && typeof AudioEncoder !== 'undefined') {
      const audioCheck = await AudioEncoder.isConfigSupported({
        codec: 'mp4a.40.2', sampleRate, numberOfChannels, bitrate: 128_000
      });
      enableAudio = audioCheck.supported;
    }

    const muxer = new Muxer({
      target: new ArrayBufferTarget(),
      video: { codec: 'avc', width, height },
      audio: enableAudio ? { codec: 'aac', sampleRate, numberOfChannels } : undefined,
      fastStart: 'in-memory'
    });

    const videoEncoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (err) => { throw err; }
    });
    videoEncoder.configure({ codec: videoCodec, width, height, bitrate, framerate: fps });

    const exportCanvas = document.createElement('canvas');
    exportCanvas.width = width; exportCanvas.height = height;
    const exportCtx = exportCanvas.getContext('2d');

    for (let frame = 0; frame < totalFrames; frame++) {
      renderFrameAtTime(frame / fps, exportCanvas, exportCtx);
      while (videoEncoder.encodeQueueSize > 8) {
        await new Promise(r => setTimeout(r, 10));
      }
      const vf = new VideoFrame(exportCanvas, {
        timestamp: Math.round((frame / fps) * 1_000_000),
        duration: Math.round((1 / fps) * 1_000_000)
      });
      videoEncoder.encode(vf, { keyFrame: frame % 60 === 0 });
      vf.close();

      if (frame % 4 === 0 || frame === totalFrames - 1) {
        const pct = Math.round(((frame + 1) / totalFrames) * (enableAudio ? 86 : 98));
        progressBar.style.width = `${pct}%`;
        exportStatus.textContent = `Rendering 3D frame ${frame + 1} / ${totalFrames} (${pct}%)...`;
        await new Promise(r => setTimeout(r, 0));
      }
    }

    await videoEncoder.flush();
    videoEncoder.close();

    if (enableAudio) {
      exportStatus.textContent = 'Mixing voiceover, SFX & music...';
      const mixed = await renderMixedAudioBuffer(totalDuration, sampleRate);
      const audioEncoder = new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (err) => { throw err; }
      });
      audioEncoder.configure({ codec: 'mp4a.40.2', sampleRate, numberOfChannels, bitrate: 128_000 });

      const left = mixed.getChannelData(0), right = mixed.getChannelData(1), chunkFrames = 4096;
      for (let offset = 0; offset < mixed.length; offset += chunkFrames) {
        const size = Math.min(chunkFrames, mixed.length - offset);
        const planar = new Float32Array(size * numberOfChannels);
        planar.set(left.subarray(offset, offset + size), 0);
        planar.set(right.subarray(offset, offset + size), size);
        const audioData = new AudioData({
          format: 'f32-planar', sampleRate, numberOfChannels, numberOfFrames: size,
          timestamp: Math.round((offset / sampleRate) * 1_000_000), data: planar
        });
        audioEncoder.encode(audioData);
        audioData.close();
      }
      await audioEncoder.flush();
      audioEncoder.close();
    }

    progressBar.style.width = '100%';
    muxer.finalize();
    const blob = new Blob([muxer.target.buffer], { type: 'video/mp4' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(project.title || 'toonforge-3d').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.mp4`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);

    exportStatus.className = 'status ok';
    exportStatus.textContent = `Done! Downloaded ${(blob.size / (1024 * 1024)).toFixed(2)} MB MP4 (${width}×${height}).`;
  } catch (err) {
    console.error(err);
    exportStatus.className = 'status err';
    exportStatus.textContent = `Export error: ${err.message}`;
  } finally {
    exportBtn.disabled = false;
    renderPreview();
  }
}

// ============================================================================
// 9. LIVE PREVIEW, CLIPBOARD HELPER & UI EVENTS
// ============================================================================
function renderPreview() {
  const idx = renderFrameAtTime(currentTime, previewCanvas, previewCtx);
  seekBar.value = currentTime.toFixed(2);
  timeLabel.textContent = `${currentTime.toFixed(1)}s / ${totalDuration.toFixed(1)}s`;
  sceneBadge.textContent = `Shot ${idx + 1} / ${timeline.length}`;
  return idx;
}

function stopLiveAudio() {
  if (liveVoiceNode) { try { liveVoiceNode.stop(); } catch {} liveVoiceNode = null; }
  liveMusicNodes.forEach(n => { try { n.stop(); } catch {} });
  liveMusicNodes = [];
}

function startPlayback() {
  if (!timeline.length) return;
  if (currentTime >= totalDuration - 0.05) currentTime = 0;

  if (!liveAudioCtx) liveAudioCtx = new AudioContext();
  if (liveAudioCtx.state === 'suspended') liveAudioCtx.resume();
  stopLiveAudio();

  if (uploadedAudioBuffer) {
    liveVoiceNode = liveAudioCtx.createBufferSource();
    liveVoiceNode.buffer = uploadedAudioBuffer;
    liveVoiceNode.connect(liveAudioCtx.destination);
    liveVoiceNode.start(0, currentTime);
  }
  liveMusicNodes = scheduleMusic(
    liveAudioCtx, liveAudioCtx.destination, optMusic.value,
    liveAudioCtx.currentTime, Math.max(0.1, totalDuration - currentTime)
  );

  isPlaying = true;
  lastTriggeredSceneIdx = -1;
  lastRafTime = performance.now();
  playBtn.textContent = '⏸ Pause';
  requestAnimationFrame(tick);
}

function stopPlayback() {
  isPlaying = false;
  stopLiveAudio();
  playBtn.textContent = '▶ Play Preview';
}

function tick(now) {
  if (!isPlaying) return;
  const dt = (now - lastRafTime) / 1000;
  lastRafTime = now;
  currentTime += dt;

  if (currentTime >= totalDuration) {
    currentTime = totalDuration;
    renderPreview();
    stopPlayback();
    return;
  }

  const activeIdx = renderPreview();
  if (activeIdx !== lastTriggeredSceneIdx) {
    lastTriggeredSceneIdx = activeIdx;
    if (optSfx.checked && liveAudioCtx) {
      scheduleSfx(liveAudioCtx, liveAudioCtx.destination, timeline[activeIdx].sfx, liveAudioCtx.currentTime);
    }
  }
  requestAnimationFrame(tick);
}

async function decodeUploadedBlob(blob, label) {
  try {
    const arr = await blob.arrayBuffer();
    const tmpCtx = new AudioContext();
    uploadedAudioBuffer = await tmpCtx.decodeAudioData(arr);
    await tmpCtx.close();
    audioStatus.className = 'status ok';
    audioStatus.textContent = `Loaded "${label}" (${uploadedAudioBuffer.duration.toFixed(1)}s) — shots & captions synced!`;
    clearAudioBtn.style.display = 'inline-flex';
    if (project) {
      buildTimelineAndMeshes(project);
      currentTime = 0;
      renderPreview();
    }
  } catch (err) {
    audioStatus.className = 'status err';
    audioStatus.textContent = `Could not decode audio: ${err.message}`;
  }
}

function loadProjectFromText() {
  try {
    project = parseUserSceneCode(jsonInput.value);
    stopPlayback();
    currentTime = 0;
    buildTimelineAndMeshes(project);
    renderPreview();
    jsonStatus.className = 'status ok';
    jsonStatus.textContent = `Built "${project.title || '3D Scene'}" (${project.shots.length} shots • ${totalDuration.toFixed(1)}s).`;
  } catch (err) {
    console.error(err);
    jsonStatus.className = 'status err';
    jsonStatus.textContent = `3D Code Error: ${err.message}`;
  }
}

async function copyTextSafe(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

copyPromptBtn.addEventListener('click', async () => {
  const promptText = buildMasterPrompt(
    topicInput ? topicInput.value : '',
    promptLang ? promptLang.value : '',
    promptRegion ? promptRegion.value : '',
    promptDuration ? promptDuration.value : ''
  );
  await copyTextSafe(promptText);
  const old = copyPromptBtn.textContent;
  copyPromptBtn.textContent = '✓ Master Prompt Copied!';
  setTimeout(() => (copyPromptBtn.textContent = old), 1800);
});

if (pasteClipBtn) {
  pasteClipBtn.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) { jsonInput.value = text; loadProjectFromText(); }
    } catch {
      jsonInput.focus();
      jsonStatus.className = 'status err';
      jsonStatus.textContent = 'Press Ctrl+V (or Cmd+V) inside the box to paste.';
    }
  });
}

document.querySelectorAll('[data-example]').forEach(btn => {
  btn.addEventListener('click', () => {
    const code = SHOWCASE_SCRIPTS[btn.dataset.example];
    if (!code) return;
    jsonInput.value = code;
    loadProjectFromText();
  });
});

loadJsonBtn.addEventListener('click', loadProjectFromText);
playBtn.addEventListener('click', () => (isPlaying ? stopPlayback() : startPlayback()));
restartBtn.addEventListener('click', () => { currentTime = 0; renderPreview(); startPlayback(); });
exportBtn.addEventListener('click', exportMP4);

seekBar.addEventListener('input', () => {
  stopPlayback();
  currentTime = Number(seekBar.value);
  renderPreview();
});

[optCaptions, optHighlight, optCaptionStyle, optCaptionPos].forEach(el => {
  if (el) el.addEventListener('input', renderPreview);
});

if (optPacing) {
  optPacing.addEventListener('change', () => {
    if (project) {
      stopPlayback();
      buildTimelineAndMeshes(project);
      currentTime = Math.min(currentTime, totalDuration);
      renderPreview();
    }
  });
}

optAspect.addEventListener('change', updatePreviewAspect);

audioInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) decodeUploadedBlob(file, file.name);
});

['dragenter', 'dragover'].forEach(evt => {
  dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
});
['dragleave', 'drop'].forEach(evt => {
  dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.remove('dragover'); });
});
dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) decodeUploadedBlob(file, file.name);
});

clearAudioBtn.addEventListener('click', () => {
  uploadedAudioBuffer = null;
  audioInput.value = '';
  clearAudioBtn.style.display = 'none';
  audioStatus.className = 'status';
  audioStatus.textContent = 'Voiceover removed.';
  if (project) {
    buildTimelineAndMeshes(project);
    currentTime = 0;
    renderPreview();
  }
});

recordBtn.addEventListener('click', async () => {
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    mediaRecorder.stop();
    recordBtn.classList.remove('recording');
    recordBtn.textContent = '● Record Mic';
    return;
  }
  try {
    activeMicStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recordedChunks = [];
    mediaRecorder = new MediaRecorder(activeMicStream);
    mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) recordedChunks.push(e.data); };
    mediaRecorder.onstop = () => {
      activeMicStream.getTracks().forEach(t => t.stop());
      const blob = new Blob(recordedChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
      decodeUploadedBlob(blob, 'Mic Recording');
    };
    mediaRecorder.start();
    recordBtn.classList.add('recording');
    recordBtn.textContent = '■ Stop Recording';
    audioStatus.className = 'status';
    audioStatus.textContent = 'Recording voiceover... click Stop when finished.';
  } catch (err) {
    audioStatus.className = 'status err';
    audioStatus.textContent = `Mic access denied: ${err.message}`;
  }
});

// ============================================================================
// UPGRADE: DRACO 20 .GLB CATALOG + 3D MOUSE ORBIT + KOKORO-82M AI VOICEOVER
// ============================================================================
const dracoLoader = new DRACOLoader();
dracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
const mainGltfLoader = new GLTFLoader();
mainGltfLoader.setDRACOLoader(dracoLoader);

TK.gltf = {
  catalog: {
    soldier: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/Soldier.glb',
    robot: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/RobotExpressive/RobotExpressive.glb',
    horse: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/Horse.glb',
    flamingo: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/Flamingo.glb',
    parrot: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/Parrot.glb',
    stork: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/Stork.glb',
    ferrari: 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/ferrari.glb',
    fox: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Fox/glTF-Binary/Fox.glb',
    helmet: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/DamagedHelmet/glTF-Binary/DamagedHelmet.glb',
    flight_helmet: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/FlightHelmet/glTF-Binary/FlightHelmet.glb',
    lantern: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Lantern/glTF-Binary/Lantern.glb',
    car: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/ToyCar/glTF-Binary/ToyCar.glb',
    camera: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/AntiqueCamera/glTF-Binary/AntiqueCamera.glb',
    boombox: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/BoomBox/glTF-Binary/BoomBox.glb',
    brain: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/BrainStem/glTF-Binary/BrainStem.glb',
    cesium_man: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/CesiumMan/glTF-Binary/CesiumMan.glb',
    duck: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Duck/glTF-Binary/Duck.glb',
    avocado: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Avocado/glTF-Binary/Avocado.glb',
    water_bottle: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/WaterBottle/glTF-Binary/WaterBottle.glb',
    fish: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/BarramundiFish/glTF-Binary/BarramundiFish.glb'
  },
  _cache: new Map(),
  _mixers: [],
  add(nameOrUrl, parentGroup, opts = {}) {
    const key = String(nameOrUrl || 'robot').toLowerCase().trim();
    const url = TK.gltf.catalog[key] || nameOrUrl;
    const holder = new THREE.Group();
    if (opts.pos) holder.position.copy(TK.v3(opts.pos));
    if (opts.rotY !== undefined) holder.rotation.y = opts.rotY;
    parentGroup.add(holder);

    const mount = (gltf) => {
      let model;
      try { model = SkeletonUtils.clone(gltf.scene); }
      catch { model = gltf.scene.clone(true); }

      const box1 = new THREE.Box3().setFromObject(model);
      const sz = box1.getSize(new THREE.Vector3());
      const maxDim = Math.max(sz.x, sz.y, sz.z) || 1;
      const targetSize = opts.size || (opts.scale ? opts.scale * 2.4 : 2.6);
      model.scale.setScalar(targetSize / maxDim);

      const box2 = new THREE.Box3().setFromObject(model);
      const center = box2.getCenter(new THREE.Vector3());
      model.position.set(-center.x, -box2.min.y, -center.z);
      model.traverse(c => { if (c.isMesh) { c.castShadow = true; c.receiveShadow = true; } });
      holder.add(model);

      if (gltf.animations && gltf.animations.length) {
        const mixer = new THREE.AnimationMixer(model);
        const clip = (opts.anim && THREE.AnimationClip.findByName(gltf.animations, opts.anim)) || gltf.animations[0];
        mixer.clipAction(clip).play();
        const entry = { mixer, speed: opts.speed || 1, startAt: opts.startAt || 0, offset: opts.offset || 0, holder };
        TK.gltf._mixers.push(entry);
        holder.userData.setTime = (t) => mixer.setTime(Math.max(0, t - entry.startAt) * entry.speed + entry.offset);
      }
      renderPreview();
    };

    if (TK.gltf._cache.has(url)) mount(TK.gltf._cache.get(url));
    else mainGltfLoader.load(url, (gltf) => { TK.gltf._cache.set(url, gltf); mount(gltf); });
    return holder;
  }
};

// Interactive 3D Viewport Mouse/Touch Orbiting (Drag to rotate, double-click to reset)
let orbitYaw = 0, orbitPitch = 0, orbitZoom = 1, isDraggingCanvas = false, lastMouseX = 0, lastMouseY = 0;
previewCanvas.style.cursor = 'grab';
previewCanvas.addEventListener('pointerdown', (e) => {
  isDraggingCanvas = true; lastMouseX = e.clientX; lastMouseY = e.clientY;
  previewCanvas.style.cursor = 'grabbing';
});
window.addEventListener('pointermove', (e) => {
  if (!isDraggingCanvas) return;
  orbitYaw -= (e.clientX - lastMouseX) * 0.008;
  orbitPitch = TK.clamp(orbitPitch + (e.clientY - lastMouseY) * 0.006, -0.6, 0.8);
  lastMouseX = e.clientX; lastMouseY = e.clientY;
  if (!isPlaying) renderPreview();
});
window.addEventListener('pointerup', () => {
  isDraggingCanvas = false; previewCanvas.style.cursor = 'grab';
});
previewCanvas.addEventListener('dblclick', () => {
  orbitYaw = 0; orbitPitch = 0; orbitZoom = 1;
  if (!isPlaying) renderPreview();
});

const _origLookAt = camera.lookAt.bind(camera);
camera.lookAt = function(x, y, z) {
  const target = (x instanceof THREE.Vector3) ? x : new THREE.Vector3(x, y, z);
  if (orbitYaw !== 0 || orbitPitch !== 0 || orbitZoom !== 1) {
    const offset = camera.position.clone().sub(target).multiplyScalar(orbitZoom);
    offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), orbitYaw);
    offset.y = Math.max(0.4, offset.y + orbitPitch * 4);
    camera.position.copy(target).add(offset);
  }
  // GLB animation runs on shot-local time for models inside the active
  // shot only. (Was: global currentTime for anything with a visible parent,
  // so a model in shot 5 started mid-animation and stale mixers from a
  // previous project kept updating.) Export calls renderFrameAtTime per
  // frame, which sets shotLocalTime/shotLocalGroup before this runs.
  TK.gltf._mixers.forEach(m => {
    let node = m.holder, inActiveShot = false;
    while (node) { if (node === shotLocalGroup) { inActiveShot = true; break; } node = node.parent; }
    if (inActiveShot) m.mixer.setTime(Math.max(0, shotLocalTime - (m.startAt || 0)) * m.speed + (m.offset || 0));
  });
  return _origLookAt(target.x, target.y, target.z);
};

// In-Browser Free Kokoro-82M Neural AI Voiceover Generator (Auto-injected into Step 2)
(function injectKokoroTTS() {
  if (!dropzone || document.getElementById('kokoroBar')) return;
  const bar = document.createElement('div');
  bar.id = 'kokoroBar';
  bar.style.cssText = 'display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;align-items:center;background:#0b0e18;padding:10px;border-radius:10px;border:1px solid #252e46;';
  bar.innerHTML = `
    <span style="font-size:12.5px;font-weight:700;color:#facc15;">⚡ Free AI Voiceover (Kokoro-82M):</span>
    <select id="kokoroVoice" style="background:#161d30;color:#f8fafc;border:1px solid #252e46;border-radius:7px;padding:6px 10px;font-size:12.5px;">
      <option value="am_adam" selected>Adam · Deep American Narrator</option>
      <option value="am_michael">Michael · Energetic Storyteller</option>
      <option value="af_heart">Heart · Warm Female Narrator</option>
      <option value="bm_george">George · British Documentary</option>
      <option value="bf_emma">Emma · British Clear</option>
    </select>
    <button id="genKokoroBtn" class="btn btn-primary btn-sm" style="margin-left:auto;">🎙️ Auto-Generate &amp; Sync Voiceover</button>
  `;
  dropzone.parentElement.insertAdjacentElement('afterend', bar);

  let kokoroEngine = null;
  const genBtn = document.getElementById('genKokoroBtn');
  genBtn.addEventListener('click', async () => {
    if (!project || !project.shots?.length) return;
    stopPlayback();
    genBtn.disabled = true;
    try {
      if (!kokoroEngine) {
        audioStatus.className = 'status';
        audioStatus.textContent = 'Loading Kokoro-82M AI Voice model (~86 MB, cached after first run)...';
        const { KokoroTTS } = await import('https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/+esm');
        kokoroEngine = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'q8', device: 'wasm' });
      }

      const voice = document.getElementById('kokoroVoice').value;
      const chunks = [];
      let sampleRate = 24000;

      for (let i = 0; i < project.shots.length; i++) {
        const line = (project.shots[i].narration || project.shots[i].text || '').trim();
        audioStatus.textContent = `Synthesizing AI voice for Shot ${i + 1} of ${project.shots.length}...`;
        await new Promise(r => setTimeout(r, 10));
        if (!line) continue;

        const out = await kokoroEngine.generate(line, { voice });
        sampleRate = out.sampling_rate || 24000;
        const pauseSamples = Math.floor(sampleRate * 0.28);
        const padded = new Float32Array(out.audio.length + pauseSamples);
        padded.set(out.audio, 0);
        chunks.push(padded);
        project.shots[i].duration = padded.length / sampleRate;
      }

      const totalLen = chunks.reduce((a, c) => a + c.length, 0);
      const tmpCtx = new AudioContext();
      const audioBuf = tmpCtx.createBuffer(1, totalLen, sampleRate);
      const channel = audioBuf.getChannelData(0);
      let offset = 0;
      chunks.forEach(c => { channel.set(c, offset); offset += c.length; });
      await tmpCtx.close();

      uploadedAudioBuffer = audioBuf;
      clearAudioBtn.style.display = 'inline-flex';
      buildTimelineAndMeshes(project);
      currentTime = 0;
      renderPreview();

      audioStatus.className = 'status ok';
      audioStatus.textContent = `✓ Generated ${audioBuf.duration.toFixed(1)}s AI voiceover & synced every 3D shot to its exact spoken sentence!`;
    } catch (err) {
      console.error(err);
      audioStatus.className = 'status err';
      audioStatus.textContent = `Kokoro TTS error: ${err.message}`;
    } finally {
      genBtn.disabled = false;
    }
  });
})();
applyCaptionDefaults();
jsonInput.value = SHOWCASE_SCRIPTS.pyramid;
loadProjectFromText();
updatePreviewAspect();
// ============================================================================
// MOBILE HARD-FIX: GRID OVERFLOW, CACHE BYPASS & INITIAL 3D THUMBNAIL FRAME
// ============================================================================
(function applyMobileHardFix() {
  const style = document.createElement('style');
  style.id = 'mobile-hard-fix';
  style.textContent = `
    html, body {
      width: 100% !important;
      max-width: 100vw !important;
      overflow-x: hidden !important;
    }
    .navbar, .hero, .container, .studio-layout, .studio-left, .studio-right, .card {
      max-width: 100% !important;
      min-width: 0 !important;
      box-sizing: border-box !important;
    }
    /* Fix CSS Grid 1fr overflow caused by wide <select> and <textarea> elements */
    .studio-layout {
      grid-template-columns: minmax(0, 1fr) 390px;
    }
    .control {
      min-width: 0 !important;
      overflow: hidden;
    }
    .control select {
      max-width: 56% !important;
      text-overflow: ellipsis;
    }

    @media (max-width: 960px) {
      .container { padding: 0 12px !important; }
      .studio-layout {
        grid-template-columns: minmax(0, 1fr) !important;
        gap: 14px !important;
      }
      .studio-right {
        position: static !important;
        order: -1 !important;
        width: 100% !important;
      }
      .nav-inner {
        height: auto !important;
        padding: 10px 12px !important;
        flex-wrap: wrap !important;
      }
      .nav-links {
        display: flex !important;
        order: 3;
        width: 100%;
        overflow-x: auto;
        white-space: nowrap;
        gap: 14px;
        padding: 8px 2px 2px;
        border-top: 1px solid rgba(255,255,255,0.08);
        font-size: 13px;
      }
      .hero { padding: 20px 0 12px !important; }
      .hero h1 { font-size: 24px !important; line-height: 1.18 !important; }
      .hero-sub { font-size: 13.5px !important; margin-bottom: 10px !important; }
      .hero-pills { display: none !important; }
      .card { padding: 14px !important; border-radius: 14px !important; }
      .card-head { flex-wrap: wrap !important; gap: 8px !important; }
      .card-head h2 { font-size: 15px !important; width: 100% !important; }
      .settings-grid { grid-template-columns: minmax(0, 1fr) !important; gap: 8px !important; }
      .settings-grid > .control { grid-column: span 1 !important; }
      .topic-row, .audio-actions, #kokoroBar {
        display: flex !important;
        flex-direction: column !important;
        align-items: stretch !important;
        gap: 8px !important;
      }
      .topic-row input, .topic-row .btn, .record-btn, #kokoroBar select, #kokoroBar button {
        width: 100% !important;
        margin-left: 0 !important;
      }
      .topic-row input, .control select, textarea { font-size: 16px !important; }
      /* Fit phone width, keep exact 9:16, cap height so controls stay
         reachable: width is the smallest of 72vw / 280px / 54dvh*9/16. */
      .stage-frame.ratio-9-16 {
        width: min(72vw, 280px, calc(54dvh * 9 / 16)) !important;
        max-width: 100% !important;
        height: auto !important;
        aspect-ratio: 9 / 16 !important;
        margin: 0 auto !important;
        border-radius: 16px !important;
      }
      .stage-frame.ratio-1-1 {
        width: min(86vw, 340px) !important;
        height: auto !important;
        aspect-ratio: 1 / 1 !important;
        margin: 0 auto !important;
      }
      .stage-frame.ratio-16-9 {
        width: 100% !important;
        height: auto !important;
        aspect-ratio: 16 / 9 !important;
      }
      #previewCanvas {
        width: 100% !important;
        height: 100% !important;
        display: block !important;
      }
    }
  `;
  document.head.appendChild(style);
})();

// Show completed 3D Pyramid thumbnail on initial load (at t = 3.6s), and play from 0.0s when Play is tapped
currentTime = Math.min(3.6, totalDuration * 0.12);
renderPreview();
playBtn.addEventListener('click', () => {
  if (isPlaying && currentTime > 3.5 && currentTime < 3.7) {
    currentTime = 0;
  }
}, true);

previewCanvas.style.touchAction = 'pan-y';
function scrollPreviewOnMobile() {
  if (window.innerWidth <= 960) {
    previewCanvas.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}
loadJsonBtn.addEventListener('click', scrollPreviewOnMobile);
document.querySelectorAll('[data-example]').forEach(b => b.addEventListener('click', scrollPreviewOnMobile));
// === END OF STUDIO.JS ===
