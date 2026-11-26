// ffprobe / ffmpeg wrappers: inspect uploads, make web-ready MP4s, posters and images.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const MAX_FLAT = Number(process.env.MAX_FLAT_SIZE || 1920); // long side of normal videos
const MAX_360 = Number(process.env.MAX_360_WIDTH || 3840); // width of 360° videos
const CRF = String(process.env.VIDEO_CRF || 23);
const PRESET = process.env.VIDEO_PRESET || 'veryfast';

export function run(cmd, args, { onStdout, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => {
      const s = d.toString();
      if (onStdout) onStdout(s);
      else out += s;
    });
    p.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 20000) err = err.slice(-20000);
    });
    p.on('error', (e) => reject(new Error(`Could not start ${cmd}: ${e.message}`)));
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(cmd)} failed (${code}): ${err.trim().split('\n').slice(-4).join(' | ')}`));
    });
  });
}

// -fps_mode arrived in ffmpeg 5.1; older builds (e.g. Ubuntu 22.04's 4.4) need -vsync.
let modernFfmpeg = true;
export async function checkFfmpeg() {
  try {
    const v = await run(FFMPEG, ['-hide_banner', '-version']);
    await run(FFPROBE, ['-hide_banner', '-version']);
    const m = /version n?(\d+)\.(\d+)/.exec(v);
    if (m) modernFfmpeg = Number(m[1]) > 5 || (Number(m[1]) === 5 && Number(m[2]) >= 1);
    return v.split('\n')[0];
  } catch (e) {
    return null;
  }
}

/** Inspect a media file. Returns display dimensions (rotation applied), duration and 360 hints. */
export async function probe(file) {
  const out = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const info = JSON.parse(out);
  const v = (info.streams || []).find((s) => s.codec_type === 'video');
  const a = (info.streams || []).find((s) => s.codec_type === 'audio');
  if (!v) throw new Error('No video or picture found in the file');
  let rotation = 0;
  for (const sd of v.side_data_list || []) if (typeof sd.rotation === 'number') rotation = sd.rotation;
  if (v.tags?.rotate) rotation = Number(v.tags.rotate);
  let width = v.width;
  let height = v.height;
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  const spherical = (v.side_data_list || []).some((sd) => /spherical/i.test(sd.side_data_type || ''));
  let duration = Number(v.duration || info.format?.duration);
  if (!Number.isFinite(duration)) duration = null;
  const formatName = info.format?.format_name || '';
  const isImage = /image2|png_pipe|jpeg_pipe|webp_pipe|heif|gif|bmp/.test(formatName) || (!duration && !a) || v.codec_name === 'mjpeg' && (!duration || duration < 0.1);
  const looks360 = spherical || (Math.abs(width / height - 2) < 0.02 && width >= 2000);
  return { width, height, duration, hasAudio: !!a, isImage, projection: looks360 ? 'equirect' : 'flat', codec: v.codec_name };
}

function progressParser(totalSeconds, onProgress) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const [k, val] = line.split('=');
      if ((k === 'out_time_us' || k === 'out_time_ms') && totalSeconds) {
        const sec = Number(val) / 1e6;
        if (Number.isFinite(sec)) onProgress(Math.max(0, Math.min(0.99, sec / totalSeconds)));
      }
    }
  };
}

const evenScaleFlat = (max) => `scale=w='if(gte(iw,ih),min(${max},iw),-2)':h='if(gte(iw,ih),-2,min(${max},ih))'`;
const evenScale360 = (max) => `scale=w='min(${max},iw)':h=-2`;

/** Make a web-ready H.264/AAC MP4 with the index at the front (fast start). */
export async function transcodeVideo(input, output, { projection, duration, hasAudio }, onProgress = () => {}) {
  const vf = [projection === 'equirect' ? evenScale360(MAX_360) : evenScaleFlat(MAX_FLAT), 'format=yuv420p'].join(',');
  const args = ['-hide_banner', '-y', '-i', input, '-map', '0:v:0'];
  if (hasAudio) args.push('-map', '0:a:0');
  args.push(
    '-vf', vf,
    '-c:v', 'libx264', '-preset', PRESET, '-crf', CRF, '-profile:v', 'high', '-level:v', projection === 'equirect' ? '5.1' : '4.1',
    // phone recordings (MediaRecorder) have variable frame rates: keep the timestamps
    ...(modernFfmpeg ? ['-fps_mode', 'vfr'] : ['-vsync', '2']),
  );
  if (hasAudio) args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
  else args.push('-an');
  args.push('-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', output);
  await run(FFMPEG, args, { onStdout: progressParser(duration, onProgress) });
}

/** Poster frame. 360° clips get a normal-looking front view so thumbnails make sense. */
export async function makePoster(input, output, { projection, duration, isImage, yaw = 0, pitch = 0 }) {
  const at = isImage ? 0 : Math.min(1, (duration || 0) / 3);
  const vf =
    projection === 'equirect'
      ? `v360=input=e:output=flat:h_fov=100:v_fov=67.7:w=960:h=540:yaw=${yaw.toFixed(2)}:pitch=${pitch.toFixed(2)}`
      : `scale=w='if(gte(iw,ih),min(960,iw),-2)':h='if(gte(iw,ih),-2,min(960,ih))'`;
  const args = ['-hide_banner', '-y'];
  if (!isImage) args.push('-ss', at.toFixed(2));
  args.push('-i', input, '-frames:v', '1', '-vf', vf, '-q:v', '4', output);
  await run(FFMPEG, args);
}

/** Pictures: normalise to JPEG, apply orientation, cap the size. */
export async function processImage(input, output, { projection }) {
  const vf = projection === 'equirect' ? evenScale360(Math.min(MAX_360 * 2, 8192)) : evenScaleFlat(2560);
  await run(FFMPEG, ['-hide_banner', '-y', '-i', input, '-frames:v', '1', '-vf', vf, '-q:v', '3', output]);
}

export function removeFiles(dir, ...names) {
  for (const n of names) if (n) fs.rm(path.join(dir, n), { force: true }, () => {});
}
