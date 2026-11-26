// Builds one shareable MP4 of a whole guide: title card, per-step cards, the trimmed clips
// with a lower third and the annotations burned in (rendered by libass from generated ASS files).
import fs from 'node:fs';
import path from 'node:path';
import { run, FFMPEG } from './media.js';
import { arrowPolygon, arrowTail, metrics, projectToView, COLORS, OUTLINE, sanitize } from './annotations.js';

const W = 1920;
const H = 1080;
const FPS = 30;
const H_FOV = 100;
const V_FOV = 67.7; // 16:9 at 100° horizontal

const assColor = (hex, alpha = 0) => {
  const h = hex.replace('#', '');
  const a = Math.round(alpha * 255).toString(16).padStart(2, '0').toUpperCase();
  return `&H${a}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}&`.toUpperCase();
};
const INK = assColor(OUTLINE);
const BLUE = assColor('#1F4E79');
const WHITE = assColor('#FFFFFF');

const ts = (sec) => {
  sec = Math.max(0, sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
};
const esc = (t) => String(t ?? '').replace(/\\/g, '/').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\r?\n/g, '\\N');
const r1 = (n) => Math.round(n);

function assHeader() {
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Shape,Fira Sans,20,${WHITE},${WHITE},${INK},&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: Body,Fira Sans,44,${WHITE},${WHITE},${INK},&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: Semi,Fira Sans SemiBold,52,${WHITE},${WHITE},${INK},&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: Big,Anton,200,${WHITE},${WHITE},${INK},&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: Tag,Fira Sans SemiBold,44,${INK},${INK},${assColor(COLORS.yellow)},&H00000000&,0,0,0,0,100,100,0,0,3,10,0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
}

function dlg(layer, start, end, style, text, { l = 0, r = 0, v = 0 } = {}) {
  return `Dialogue: ${layer},${ts(start)},${ts(end)},${style},,${r1(l)},${r1(r)},${r1(v)},,${text}\n`;
}

const poly = (pts) => 'm ' + pts.map(([x, y], i) => (i === 1 ? 'l ' : '') + `${r1(x)} ${r1(y)}`).join(' ');
const rect = (x, y, w, h) => `m ${r1(x)} ${r1(y)} l ${r1(x + w)} ${r1(y)} ${r1(x + w)} ${r1(y + h)} ${r1(x)} ${r1(y + h)}`;
function circlePath(cx, cy, r, ccw = false) {
  const k = 0.5523 * r;
  if (!ccw)
    return `m ${r1(cx + r)} ${r1(cy)} b ${r1(cx + r)} ${r1(cy + k)} ${r1(cx + k)} ${r1(cy + r)} ${r1(cx)} ${r1(cy + r)} b ${r1(cx - k)} ${r1(cy + r)} ${r1(cx - r)} ${r1(cy + k)} ${r1(cx - r)} ${r1(cy)} b ${r1(cx - r)} ${r1(cy - k)} ${r1(cx - k)} ${r1(cy - r)} ${r1(cx)} ${r1(cy - r)} b ${r1(cx + k)} ${r1(cy - r)} ${r1(cx + r)} ${r1(cy - k)} ${r1(cx + r)} ${r1(cy)}`;
  return `m ${r1(cx + r)} ${r1(cy)} b ${r1(cx + r)} ${r1(cy - k)} ${r1(cx + k)} ${r1(cy - r)} ${r1(cx)} ${r1(cy - r)} b ${r1(cx - k)} ${r1(cy - r)} ${r1(cx - r)} ${r1(cy - k)} ${r1(cx - r)} ${r1(cy)} b ${r1(cx - r)} ${r1(cy + k)} ${r1(cx - k)} ${r1(cy + r)} ${r1(cx)} ${r1(cy + r)} b ${r1(cx + k)} ${r1(cy + r)} ${r1(cx + r)} ${r1(cy + k)} ${r1(cx + r)} ${r1(cy)}`;
}
const shape = (color, path, { bord = 0, alpha = 0 } = {}) =>
  `{\\an7\\pos(0,0)\\p1\\bord${bord}\\shad0\\1c${assColor(color)}\\1a&H${Math.round(alpha * 255).toString(16).padStart(2, '0')}&\\3c${INK}}${path}{\\p0}`;

/** ASS events for one annotation at pixel position (px, py) inside a frame with shorter side `unit`. */
function annotationEvents(a, px, py, unit, start, end) {
  const m = metrics(unit);
  const color = COLORS[a.color] || COLORS.yellow;
  const textOn = a.color === 'red' || a.color === 'green' ? WHITE : INK;
  const tag = (text, x, y) =>
    dlg(5, start, end, 'Tag', `{\\an5\\pos(${r1(x)},${r1(y)})\\fs${r1(m.font)}\\bord${r1(m.pad * 0.7)}\\3c${assColor(color)}\\1c${textOn}}${esc(text)}`);
  let out = '';
  if (a.type === 'arrow') {
    const len = a.size * unit;
    out += dlg(4, start, end, 'Shape', shape(color, poly(arrowPolygon(px, py, a.angle, len, unit)), { bord: r1(m.outline) }));
    if (a.text) {
      const [tx, ty] = arrowTail(px, py, a.angle, len, unit);
      out += tag(a.text, tx, ty);
    }
  } else if (a.type === 'circle') {
    const r = (a.size * unit) / 2;
    const ring = circlePath(px, py, r + m.ring / 2) + ' ' + circlePath(px, py, r - m.ring / 2, true);
    out += dlg(4, start, end, 'Shape', shape(color, ring, { bord: r1(m.outline) }));
    if (a.text) out += tag(a.text, px, py + r + m.ring + m.font * 0.9);
  } else if (a.type === 'number') {
    out += dlg(4, start, end, 'Shape', shape(color, circlePath(px, py, m.badge), { bord: r1(m.outline * 1.2) }));
    out += dlg(6, start, end, 'Semi', `{\\an5\\pos(${r1(px)},${r1(py)})\\fs${r1(m.badge * 1.15)}\\bord0\\1c${textOn}}${esc((a.text || '1').slice(0, 3))}`);
  } else if (a.type === 'label') {
    out += dlg(4, start, end, 'Shape', shape(color, circlePath(px, py, m.outline * 2.2), { bord: r1(m.outline * 0.8) }));
    const ty = py - m.pointer - m.font * 0.75;
    out += dlg(4, start, end, 'Shape', shape(color, poly([[px - m.pointer * 0.55, ty + m.font * 0.6], [px + m.pointer * 0.55, ty + m.font * 0.6], [px, py - m.outline * 2.5]])));
    out += tag(a.text || 'Label', px, ty);
  }
  return out;
}

function lowerThird(step, index, total, dur) {
  const bandH = 150;
  let out = '';
  out += dlg(2, 0, dur, 'Shape', shape('#14202B', rect(0, H - bandH, W, bandH), { alpha: 0.28 }));
  out += dlg(3, 0, dur, 'Big', `{\\an1\\pos(64,${H - 26})\\fs120\\1c${WHITE}}${index + 1}`);
  out += dlg(3, 0, dur, 'Semi', `{\\an4\\pos(${index + 1 >= 10 ? 232 : 170},${H - bandH / 2 + 4})\\fs54\\q2}${esc(step.title || `Step ${index + 1}`)}`);
  out += dlg(3, 0, dur, 'Body', `{\\an6\\pos(${W - 64},${H - bandH / 2 + 4})\\fs36\\1a&H40&}${index + 1} / ${total}`);
  if (step.warning) {
    out += dlg(2, 0, dur, 'Shape', shape(COLORS.yellow, rect(0, 0, W, 96)));
    out += dlg(3, 0, dur, 'Semi', `{\\an4\\pos(64,48)\\fs44\\1c${INK}\\q2}${esc(step.warning).slice(0, 140)}`);
  }
  return out;
}

function fitRect(w, h) {
  const s = Math.min(W / w, H / h);
  const fw = Math.max(2, Math.round((w * s) / 2) * 2);
  const fh = Math.max(2, Math.round((h * s) / 2) * 2);
  return { fw, fh, ox: Math.floor((W - fw) / 2), oy: Math.floor((H - fh) / 2) };
}

const OUT_ARGS = (dur) => [
  '-t', dur.toFixed(3),
  '-c:v', 'libx264', '-preset', process.env.VIDEO_PRESET || 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-r', String(FPS),
  '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-video_track_timescale', '30000',
];
const SILENCE = ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'];

async function renderCard(dir, name, { color, dur, ass }) {
  fs.writeFileSync(path.join(dir, `${name}.ass`), ass);
  await run(
    FFMPEG,
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', `color=c=0x${color.replace('#', '')}:s=${W}x${H}:r=${FPS}:d=${dur}`, ...SILENCE,
      '-filter_complex', `[0:v]subtitles=filename=${name}.ass:fontsdir=fonts,format=yuv420p[v]`, '-map', '[v]', '-map', '1:a', ...OUT_ARGS(dur), `${name}.mp4`],
    { cwd: dir },
  );
}

/**
 * guide: { title, machine, safety, brand }
 * steps: [{ title, warning, annotations, trim_start, trim_end, image_seconds, view_yaw, view_pitch, media: { kind, file, projection, width, height, duration, has_audio } }]
 */
export async function exportGuide({ guide, steps, mediaDir, workDir, fontsDir, output, onProgress = () => {} }) {
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  // libass reads fonts from a folder; link it next to the scripts so paths stay simple in the filter graph.
  fs.mkdirSync(path.join(workDir, 'fonts'));
  for (const f of fs.readdirSync(fontsDir).filter((n) => /\.(ttf|otf)$/i.test(n))) {
    try {
      fs.symlinkSync(path.join(fontsDir, f), path.join(workDir, 'fonts', f));
    } catch {
      fs.copyFileSync(path.join(fontsDir, f), path.join(workDir, 'fonts', f));
    }
  }
  const usable = steps.filter((s) => s.media && s.media.status === 'ready' && s.media.file);
  if (!usable.length) throw new Error('Add at least one step with a processed video or picture first');
  const segments = [];
  const total = usable.length * 2 + 2;
  let done = 0;
  const tick = () => onProgress(Math.min(0.98, ++done / total));

  // Title card
  {
    let ass = assHeader();
    const d = 3.5;
    // Text wraps inside the left/right margins; positions come from alignment + margins, not \\pos.
    ass += dlg(1, 0, d, 'Shape', shape(COLORS.yellow, rect(120, 170, 14, 330)));
    ass += dlg(2, 0, d, 'Big', `{\\an7\\fs140\\q0}${esc(guide.title || 'Repair guide')}`, { l: 170, r: 160, v: 160 });
    if (guide.machine) ass += dlg(2, 0, d, 'Semi', `{\\an1\\fs56\\1a&H20&}${esc(guide.machine)}`, { l: 174, r: 160, v: H - 500 });
    ass += dlg(2, 0, d, 'Body', `{\\an1\\fs38\\1a&H50&}${esc(`${usable.length} steps`)}${guide.brand ? esc(`   ${guide.brand}`) : ''}`, { l: 174, r: 160, v: 80 });
    if (guide.safety) {
      ass += dlg(3, 0, d, 'Tag', `{\\an1\\fs40\\bord14\\q0}${esc(guide.safety).slice(0, 200)}`, { l: 188, r: 520, v: 200 });
    }
    await renderCard(workDir, 'seg000', { color: '#1F4E79', dur: d, ass });
    segments.push('seg000.mp4');
    tick();
  }

  for (let i = 0; i < usable.length; i++) {
    const step = usable[i];
    const media = step.media;
    const name = `seg${String(i + 1).padStart(3, '0')}`;

    // Step card
    {
      const d = 2.2;
      let ass = assHeader();
      ass += dlg(2, 0, d, 'Big', `{\\an1\\pos(160,${H / 2 + 150})\\fs420\\1c${assColor(COLORS.yellow)}}${i + 1}`);
      ass += dlg(2, 0, d, 'Semi', `{\\an7\\pos(${i + 1 >= 10 ? 760 : 520},${H / 2 - 100})\\fs72\\q0}${esc(step.title || `Step ${i + 1}`)}`);
      ass += dlg(2, 0, d, 'Body', `{\\an7\\pos(${i + 1 >= 10 ? 764 : 524},${H / 2 + 40})\\fs40\\1a&H50&}${esc(`Step ${i + 1} of ${usable.length}`)}`);
      await renderCard(workDir, `${name}c`, { color: '#14202B', dur: d, ass });
      segments.push(`${name}c.mp4`);
      tick();
    }

    // Clip
    const isImage = media.kind === 'image';
    const src = path.join(mediaDir, media.file);
    let start = isImage ? 0 : Math.max(0, Number(step.trim_start) || 0);
    let end = isImage ? Number(step.image_seconds) || 6 : Number.isFinite(+step.trim_end) && step.trim_end > start ? +step.trim_end : media.duration || start + 5;
    if (!isImage && media.duration) end = Math.min(end, media.duration);
    const dur = Math.max(0.5, end - start);

    let ass = assHeader() + lowerThird(step, i, usable.length, dur);
    const anns = sanitize(JSON.parse(step.annotations || '[]'));
    let vchain;
    if (media.projection === 'equirect') {
      const yaw = Number(step.view_yaw) || 0;
      const pitch = Number(step.view_pitch) || 0;
      vchain = `[0:v]fps=${FPS},v360=input=e:output=flat:h_fov=${H_FOV}:v_fov=${V_FOV}:w=${W}:h=${H}:yaw=${yaw.toFixed(2)}:pitch=${pitch.toFixed(2)}`;
      for (const a of anns) {
        const p = projectToView(a.x, a.y, yaw, pitch, H_FOV, V_FOV);
        if (!p) continue;
        const [t0, t1] = [isImage || a.t0 === null ? 0 : a.t0 - start, isImage || a.t1 === null ? dur : a.t1 - start];
        if (t1 <= 0 || t0 >= dur) continue;
        // In 360° space one annotation "unit" spans 60° (same as the viewer's billboards).
        ass += annotationEvents(a, p[0] * W, p[1] * H, H * (60 / V_FOV), Math.max(0, t0), Math.min(dur, t1));
      }
      vchain += `,subtitles=filename=${name}.ass:fontsdir=fonts,format=yuv420p[v]`;
    } else {
      const { fw, fh, ox, oy } = fitRect(media.width || W, media.height || H);
      if (fw === W && fh === H) vchain = `[0:v]fps=${FPS},scale=${W}:${H},setsar=1`;
      else
        vchain =
          `[0:v]fps=${FPS},setsar=1,split=2[a][b];` +
          `[a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=28:3,eq=brightness=-0.14:saturation=0.6[bg];` +
          `[b]scale=${fw}:${fh}[fg];[bg][fg]overlay=${ox}:${oy}`;
      vchain += `,subtitles=filename=${name}.ass:fontsdir=fonts,format=yuv420p[v]`;
      const unit = Math.min(fw, fh);
      for (const a of anns) {
        const t0 = isImage || a.t0 === null ? 0 : a.t0 - start;
        const t1 = isImage || a.t1 === null ? dur : a.t1 - start;
        if (t1 <= 0 || t0 >= dur) continue;
        ass += annotationEvents(a, ox + a.x * fw, oy + a.y * fh, unit, Math.max(0, t0), Math.min(dur, t1));
      }
    }
    fs.writeFileSync(path.join(workDir, `${name}.ass`), ass);

    const args = ['-hide_banner', '-y'];
    if (isImage) args.push('-loop', '1', '-framerate', String(FPS), '-t', dur.toFixed(3), '-i', src);
    else args.push('-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', src);
    const withAudio = !isImage && media.has_audio;
    if (!withAudio) args.push(...SILENCE);
    args.push('-filter_complex', vchain, '-map', '[v]');
    if (withAudio) args.push('-map', '0:a:0', '-af', 'aresample=48000,aformat=channel_layouts=stereo');
    else args.push('-map', '1:a');
    args.push(...OUT_ARGS(dur), `${name}.mp4`);
    await run(FFMPEG, args, { cwd: workDir });
    segments.push(`${name}.mp4`);
    tick();
  }

  // End card
  {
    const d = 2.5;
    let ass = assHeader();
    ass += dlg(2, 0, d, 'Big', `{\\an4\\pos(170,${H / 2 - 40})\\fs180}Done`);
    ass += dlg(2, 0, d, 'Semi', `{\\an7\\pos(176,${H / 2 + 80})\\fs52\\1a&H30&\\q0}${esc(guide.title || '')}`);
    await renderCard(workDir, 'seg999', { color: '#1F4E79', dur: d, ass });
    segments.push('seg999.mp4');
    tick();
  }

  fs.writeFileSync(path.join(workDir, 'list.txt'), segments.map((s) => `file '${s}'`).join('\n') + '\n');
  await run(FFMPEG, ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', '-movflags', '+faststart', path.resolve(output)], { cwd: workDir });
  fs.rmSync(workDir, { recursive: true, force: true });
  onProgress(1);
}
