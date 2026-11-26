// Annotation model + geometry. The same file lives in the frontend repo (annotations.js),
// where it draws markers in the Studio, the viewer and VR. Here it validates markers and positions
// them in the video export. Keep both copies identical.
//
// An annotation:
//   { id, type: 'arrow'|'circle'|'label'|'number', x, y, angle, size, text, color, t0, t1 }
//   x, y   position in the frame, 0..1 (for 360° media: u, v on the equirectangular image)
//   angle  arrow direction in degrees (0 = pointing right, 90 = pointing down); the tip sits at x, y
//   size   arrow length / circle diameter as a fraction of the frame's shorter side
//   t0,t1  visible between these media times in seconds (null = whole clip)

export const COLORS = {
  yellow: '#F7B500',
  red: '#E0352B',
  green: '#2FA36B',
  white: '#FFFFFF',
};
export const OUTLINE = '#14202B';
export const TYPES = ['arrow', 'circle', 'label', 'number'];

export function defaults(type, x = 0.5, y = 0.5) {
  const base = { id: Math.random().toString(36).slice(2, 10), type, x, y, angle: 45, size: 0.22, text: '', color: 'yellow', t0: null, t1: null };
  if (type === 'circle') base.size = 0.2;
  if (type === 'label') base.text = 'Label';
  if (type === 'number') base.text = '1';
  return base;
}

export function sanitize(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 40).map((a) => ({
    id: String(a.id || Math.random().toString(36).slice(2, 10)).slice(0, 16),
    type: TYPES.includes(a.type) ? a.type : 'arrow',
    x: clamp01(a.x),
    y: clamp01(a.y),
    angle: Number.isFinite(+a.angle) ? ((+a.angle % 360) + 360) % 360 : 45,
    size: Math.min(0.8, Math.max(0.04, Number.isFinite(+a.size) ? +a.size : 0.2)),
    text: String(a.text ?? '').slice(0, 80),
    color: COLORS[a.color] ? a.color : 'yellow',
    t0: a.t0 === null || a.t0 === undefined || a.t0 === '' || !Number.isFinite(+a.t0) ? null : Math.max(0, +a.t0),
    t1: a.t1 === null || a.t1 === undefined || a.t1 === '' || !Number.isFinite(+a.t1) ? null : Math.max(0, +a.t1),
  }));
}

const clamp01 = (v) => (Number.isFinite(+v) ? Math.min(1, Math.max(0, +v)) : 0.5);

export function isVisible(a, t) {
  if (t === undefined || t === null) return true;
  if (a.t0 !== null && t < a.t0) return false;
  if (a.t1 !== null && t > a.t1) return false;
  return true;
}

/** Sizes in pixels for a frame whose shorter side is `unit` pixels. */
export function metrics(unit) {
  return {
    shaft: Math.max(4, unit * 0.024),
    outline: Math.max(2, unit * 0.006),
    ring: Math.max(4, unit * 0.016),
    font: Math.max(14, unit * 0.045),
    badge: Math.max(14, unit * 0.045),
    pad: Math.max(6, unit * 0.016),
    pointer: Math.max(8, unit * 0.03),
  };
}

/** Arrow outline as a list of [x, y] points (pixels), tip at (px, py). */
export function arrowPolygon(px, py, angleDeg, length, unit) {
  const m = metrics(unit);
  const hl = Math.max(length * 0.38, unit * 0.06);
  const hw = hl * 0.95;
  const sw = m.shaft;
  const local = [
    [0, 0],
    [-hl, -hw / 2],
    [-hl, -sw / 2],
    [-length, -sw / 2],
    [-length, sw / 2],
    [-hl, sw / 2],
    [-hl, hw / 2],
  ];
  const r = (angleDeg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return local.map(([x, y]) => [px + x * c - y * s, py + x * s + y * c]);
}

/** Where an arrow's caption goes: just past the tail. */
export function arrowTail(px, py, angleDeg, length, unit) {
  const r = (angleDeg * Math.PI) / 180;
  const d = length + metrics(unit).font * 0.9;
  return [px - Math.cos(r) * d, py - Math.sin(r) * d];
}

/**
 * Draw annotations on a 2D canvas context.
 * rect = { x, y, w, h } is the video's area inside the canvas (pixels).
 * opts.time = media time for visibility, opts.pulse = 0..1 animation phase, opts.selectedId.
 */
export function drawAnnotations(ctx, rect, list, opts = {}) {
  const unit = Math.min(rect.w, rect.h);
  const m = metrics(unit);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (const a of list) {
    if (!isVisible(a, opts.time)) continue;
    const px = rect.x + a.x * rect.w;
    const py = rect.y + a.y * rect.h;
    drawOne(ctx, a, px, py, unit, m, opts);
    if (opts.selectedId === a.id) {
      ctx.save();
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, Math.max(18, m.badge * 1.4), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }
  ctx.restore();
}

export function drawOne(ctx, a, px, py, unit, m = metrics(unit), opts = {}) {
  const color = COLORS[a.color] || COLORS.yellow;
  const fontFamily = opts.fontFamily || '"Fira Sans", system-ui, sans-serif';
  const pulse = opts.pulse;
  if (a.type === 'arrow') {
    const len = a.size * unit;
    const pts = arrowPolygon(px, py, a.angle, len, unit);
    // gentle nudge along the arrow direction to draw the eye
    if (typeof pulse === 'number') {
      const r = (a.angle * Math.PI) / 180;
      const off = Math.sin(pulse * Math.PI * 2) * unit * 0.008;
      for (const p of pts) {
        p[0] += Math.cos(r) * off;
        p[1] += Math.sin(r) * off;
      }
    }
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.lineWidth = m.outline * 2;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fill();
    if (a.text) {
      const [tx, ty] = arrowTail(px, py, a.angle, len, unit);
      textTag(ctx, a.text, tx, ty, m, color, fontFamily, 'center');
    }
  } else if (a.type === 'circle') {
    const r = (a.size * unit) / 2;
    if (typeof pulse === 'number') {
      ctx.save();
      ctx.globalAlpha = 0.5 * (1 - pulse);
      ctx.lineWidth = m.ring * 0.6;
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.arc(px, py, r + m.ring + pulse * unit * 0.05, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.lineWidth = m.ring + m.outline * 2;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke();
    ctx.lineWidth = m.ring;
    ctx.strokeStyle = color;
    ctx.stroke();
    if (a.text) textTag(ctx, a.text, px, py + r + m.ring + m.font * 0.9, m, color, fontFamily, 'center');
  } else if (a.type === 'number') {
    const r = m.badge;
    if (typeof pulse === 'number') {
      ctx.save();
      ctx.globalAlpha = 0.55 * (1 - pulse);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(px, py, r * (1 + pulse * 0.9), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = m.outline * 1.5;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke();
    ctx.fillStyle = a.color === 'red' || a.color === 'green' ? '#FFFFFF' : OUTLINE;
    ctx.font = `600 ${Math.round(r * 1.15)}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((a.text || '1').slice(0, 3), px, py + r * 0.06);
  } else if (a.type === 'label') {
    // pin + tag above it
    ctx.beginPath();
    ctx.arc(px, py, m.outline * 2.2, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = m.outline;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke();
    const box = textTag(ctx, a.text || 'Label', px, py - m.pointer - m.font * 0.75, m, color, fontFamily, 'center', true);
    // pointer triangle from tag to pin
    ctx.beginPath();
    ctx.moveTo(px - m.pointer * 0.55, box.y + box.h - 1);
    ctx.lineTo(px + m.pointer * 0.55, box.y + box.h - 1);
    ctx.lineTo(px, py - m.outline * 2.5);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }
}

/** Text in a solid tag. Returns the box. */
function textTag(ctx, text, cx, cy, m, color, fontFamily, align = 'center') {
  ctx.font = `600 ${Math.round(m.font)}px ${fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  const w = ctx.measureText(text).width + m.pad * 2;
  const h = m.font * 1.45;
  const x = cx - w / 2;
  const y = cy - h / 2;
  ctx.beginPath();
  roundRect(ctx, x, y, w, h, Math.min(6, h / 4));
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = m.outline;
  ctx.strokeStyle = OUTLINE;
  ctx.stroke();
  ctx.fillStyle = color === COLORS.red || color === COLORS.green ? '#FFFFFF' : OUTLINE;
  ctx.fillText(text, cx, cy + m.font * 0.04);
  return { x, y, w, h };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/** Hit test in pixel space: returns the annotation under (px, py) or null. */
export function hitTest(list, rect, px, py, time) {
  const unit = Math.min(rect.w, rect.h);
  const m = metrics(unit);
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i];
    if (!isVisible(a, time)) continue;
    const ax = rect.x + a.x * rect.w;
    const ay = rect.y + a.y * rect.h;
    let r = Math.max(26, m.badge * 1.5);
    if (a.type === 'circle') r = Math.max(r, (a.size * unit) / 2 + m.ring);
    if (a.type === 'label') {
      if (Math.abs(px - ax) < m.font * 3 && py < ay + r && py > ay - m.pointer - m.font * 2) return a;
    }
    if (Math.hypot(px - ax, py - ay) <= r) return a;
    if (a.type === 'arrow') {
      // along the shaft
      const rad = (a.angle * Math.PI) / 180;
      const len = a.size * unit;
      for (let k = 0.2; k <= 1; k += 0.2) {
        if (Math.hypot(px - (ax - Math.cos(rad) * len * k), py - (ay - Math.sin(rad) * len * k)) < r * 0.8) return a;
      }
    }
  }
  return null;
}

// ---- 360° helpers -------------------------------------------------------------
// Convention: u = 0.5 is straight ahead, u grows to the right; v = 0 is straight up.
// Direction vectors use OpenGL axes: +x right, +y up, -z forward.

export function uvToDir(u, v) {
  const lon = (u - 0.5) * 2 * Math.PI;
  const lat = (0.5 - v) * Math.PI;
  return [Math.cos(lat) * Math.sin(lon), Math.sin(lat), -Math.cos(lat) * Math.cos(lon)];
}

export function dirToUv([x, y, z]) {
  const len = Math.hypot(x, y, z) || 1;
  const lat = Math.asin(Math.max(-1, Math.min(1, y / len)));
  const lon = Math.atan2(x, -z);
  return [((lon / (2 * Math.PI) + 0.5) % 1 + 1) % 1, 0.5 - lat / Math.PI];
}

/**
 * Project a 360° annotation into a flat view looking at yaw/pitch (degrees),
 * with the given horizontal/vertical field of view. Returns [nx, ny] in 0..1 or null if behind.
 */
export function projectToView(u, v, yawDeg, pitchDeg, hfovDeg, vfovDeg) {
  let [x, y, z] = uvToDir(u, v);
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (-pitchDeg * Math.PI) / 180;
  // undo yaw (rotate about y by +yaw)
  [x, z] = [x * Math.cos(yaw) + z * Math.sin(yaw), -x * Math.sin(yaw) + z * Math.cos(yaw)];
  // undo pitch (rotate about x by -pitch)
  [y, z] = [y * Math.cos(pitch) - z * Math.sin(pitch), y * Math.sin(pitch) + z * Math.cos(pitch)];
  if (z >= -0.05) return null;
  const nx = x / -z / Math.tan((hfovDeg * Math.PI) / 360);
  const ny = y / -z / Math.tan((vfovDeg * Math.PI) / 360);
  if (Math.abs(nx) > 1.2 || Math.abs(ny) > 1.2) return null;
  return [(nx + 1) / 2, (1 - ny) / 2];
}
