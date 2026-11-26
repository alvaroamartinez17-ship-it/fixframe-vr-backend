// Creates a demo guide with generated clips (4 normal + 1 360°) so you can try the Studio and viewer
// without filming anything. Run with the server stopped or running (same data folder):
//   npm run seed                     -> uses data/, creates admin@example.com / demo-pass-123 if no user exists
//   DATA_DIR=/srv/data npm run seed
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createUser } from './auth.js';
import { randomId, nowIso } from './util.js';
import { run, FFMPEG, checkFfmpeg } from './media.js';
import { JobQueue } from './jobs.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const dirs = { data: DATA, uploads: path.join(DATA, 'uploads'), media: path.join(DATA, 'media'), tmp: path.join(DATA, 'tmp'), fonts: ROOT };
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
const FONT = path.join(ROOT, 'FiraSans-SemiBold.ttf').replace(/\\/g, '/').replace(/:/g, '\\:');

if (!(await checkFfmpeg())) {
  console.error('ffmpeg/ffprobe not found. Install ffmpeg first.');
  process.exit(1);
}

const db = openDb(path.join(DATA, 'fixframe.db'));
let owner = db.prepare("SELECT id, email FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get();
if (!owner) {
  owner = createUser(db, { email: 'admin@example.com', name: 'Demo admin', password: 'demo-pass-123', role: 'admin' });
  console.log('Created admin account: admin@example.com / demo-pass-123  (change it after signing in)');
}

const text = (t, x, y, size = 44, color = 'white') =>
  `drawtext=fontfile='${FONT}':text='${t.replace(/'/g, '')}':x=${x}:y=${y}:fontsize=${size}:fontcolor=${color}`;

// A stylised "machine": housing, cover, screws, a moving part, and a DEMO watermark.
async function flatClip(file, { label, seconds = 7, cover = true, coverOffset = '0', part = false }) {
  const vf = [
    'drawbox=x=0:y=0:w=iw:h=ih:color=0x2B3640:t=fill',
    'drawbox=x=260:y=120:w=1400:h=820:color=0x5D6B75:t=fill',
    `drawbox=x='520+${coverOffset}':y=260:w=880:h=540:color=0x1F4E79:t=${cover ? 'fill' : '6'}`,
    ...(cover ? [[560, 300], [1320, 300], [560, 720], [1320, 720]].map(([x, y]) => `drawbox=x='${x}+${coverOffset}':y=${y}:w=40:h=40:color=0xC9D1D6:t=fill`) : []),
    ...(part ? ["drawbox=x='760+120*max(0,sin(t*0.9))':y=380:w=400:h=300:color=0xE3E6E4:t=fill", "drawbox=x='940+120*max(0,sin(t*0.9))':y=440:w=40:h=180:color=0x14202B:t=fill"] : []),
    'drawbox=x=300:y=860:w=140:h=60:color=0xC8322A:t=fill',
    text('DEMO CLIP – film your own machine', 40, 30, 34, 'white@0.75'),
    text(label, 40, 'h-80', 40, 'white@0.9'),
  ].join(',');
  await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=1920x1080:r=30:d=${seconds}`, '-f', 'lavfi', '-i', `sine=f=180:d=${seconds}:sample_rate=48000`,
    '-vf', vf, '-af', 'volume=0.08', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file]);
}

// A 360° workshop: panels at front, right, back and left, with a slowly blinking status lamp.
async function panoClip(file, seconds = 8) {
  const W = 3840;
  const H = 1920;
  const at = (u) => Math.round(u * W);
  const vf = [
    'drawbox=x=0:y=0:w=iw:h=ih*0.55:color=0x3A4651:t=fill',
    'drawbox=x=0:y=ih*0.55:w=iw:h=ih*0.45:color=0x22292F:t=fill',
    'drawgrid=w=160:h=160:t=1:c=white@0.08',
    `drawbox=x=${at(0.5) - 360}:y=640:w=720:h=560:color=0x5D6B75:t=fill`,
    `drawbox=x=${at(0.5) - 200}:y=760:w=400:h=260:color=0x1F4E79:t=fill`,
    `drawbox=x=${at(0.5) + 220}:y=760:w=70:h=70:color=0x2FA36B:t='fill':enable='lt(mod(t,1.2),0.6)'`,
    text('FRONT – control panel', at(0.5) - 250, 560, 52),
    `drawbox=x=${at(0.75) - 300}:y=620:w=600:h=700:color=0x6E7C87:t=fill`,
    `drawbox=x=${at(0.75) - 120}:y=760:w=240:h=420:color=0xE3E6E4:t=fill`,
    text('RIGHT – filter housing', at(0.75) - 260, 540, 52),
    `drawbox=x=${at(0.02)}:y=560:w=500:h=760:color=0x4A5966:t=fill`,
    text('BEHIND – power cabinet', at(0.02), 480, 52),
    `drawbox=x=${at(0.25) - 260}:y=700:w=520:h=520:color=0x55616B:t=fill`,
    text('LEFT – compressor block', at(0.25) - 270, 620, 52),
    text('DEMO 360° CLIP', at(0.5) - 190, 1500, 60, 'white@0.6'),
  ].join(',');
  await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=30:d=${seconds}`, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', file]);
}

const STEPS = [
  {
    title: 'Switch off and lock out the compressor',
    body: 'Turn the main switch to 0 and hang your padlock on it. Wait until the pressure gauge shows 0 bar.',
    warning: 'The tank stays under pressure after switching off. Wait for 0 bar.',
    clip: { label: 'Main switch at the bottom left', cover: true },
    annotations: [{ type: 'circle', x: 0.19, y: 0.82, size: 0.16, text: 'Main switch', color: 'red' }],
  },
  {
    title: 'Open the service cover',
    body: 'Undo the four T25 screws in the corners and lift the cover off.',
    clip: { label: 'Four T25 screws', cover: true },
    annotations: [
      { type: 'number', x: 0.3, y: 0.295, text: '1' },
      { type: 'number', x: 0.697, y: 0.295, text: '2' },
      { type: 'number', x: 0.3, y: 0.685, text: '3' },
      { type: 'number', x: 0.697, y: 0.685, text: '4' },
    ],
  },
  {
    title: 'Find the filter housing',
    body: 'The filter housing is on the right side of the machine. Look around: the control panel is in front, the power cabinet behind you.',
    pano: true,
    annotations: [
      { type: 'label', x: 0.75, y: 0.3, text: 'Filter housing' },
      { type: 'arrow', x: 0.715, y: 0.5, angle: 0, size: 0.18 },
      { type: 'circle', x: 0.557, y: 0.414, size: 0.09, text: 'Status lamp', color: 'green' },
    ],
    viewYaw: 35,
  },
  {
    title: 'Pull out the old cartridge',
    body: 'Hold the cartridge by the handle and pull it straight out. Do not twist it. Put it in the bag for disposal.',
    clip: { label: 'Pull straight out', cover: false, part: true },
    annotations: [{ type: 'arrow', x: 0.78, y: 0.49, angle: 0, size: 0.24, text: 'Pull', t0: null, t1: null }],
  },
  {
    title: 'Fit the new cartridge and close the cover',
    body: 'Push the new cartridge in until it clicks. Put the cover back and tighten the four screws crosswise: 1, 4, 2, 3.',
    clip: { label: 'Push in until it clicks', cover: true },
    annotations: [{ type: 'label', x: 0.5, y: 0.48, text: 'Click!' }],
  },
];

const guideId = randomId(12);
let slug = randomId(10);
while (db.prepare('SELECT 1 FROM guides WHERE slug = ?').get(slug)) slug = randomId(10);
db.prepare(
  `INSERT INTO guides (id, slug, title, machine, description, safety, tools, est_minutes, language, status, created_by, created_at, updated_at, published_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'en', 'published', ?, ?, ?, ?)`,
).run(
  guideId, slug, 'Demo: Replace the air filter cartridge', 'CX-200 screw compressor (demo machine)',
  'A demo guide made from generated clips. Film your own machine in the Studio to replace them.',
  'Only trained staff may open the machine. Switch off and lock out the main switch first.',
  JSON.stringify(['Torx T25 screwdriver', 'New filter cartridge', 'Padlock']), 15, owner.id, nowIso(), nowIso(), nowIso(),
);

const queue = new JobQueue({ db, dirs, brand: process.env.BRAND_NAME || 'FixFrame VR' });
for (let i = 0; i < STEPS.length; i++) {
  const s = STEPS[i];
  const stepId = randomId(12);
  const mediaId = randomId(14);
  const original = `${mediaId}.mp4`;
  process.stdout.write(`Step ${i + 1}: generating clip… `);
  if (s.pano) await panoClip(path.join(dirs.uploads, original));
  else await flatClip(path.join(dirs.uploads, original), s.clip);
  db.prepare("INSERT INTO media (id, guide_id, kind, status, original_name, original_file, projection, created_at, updated_at) VALUES (?, ?, 'video', 'uploaded', ?, ?, 'auto', ?, ?)").run(
    mediaId, guideId, `demo-step-${i + 1}.mp4`, original, nowIso(), nowIso(),
  );
  db.prepare(
    'INSERT INTO steps (id, guide_id, position, title, body, warning, media_id, view_yaw, annotations, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(stepId, guideId, i, s.title, s.body, s.warning || '', mediaId, s.viewYaw || 0, JSON.stringify(s.annotations.map((a, k) => ({ id: `a${k}`, angle: 45, size: 0.2, text: '', color: 'yellow', t0: null, t1: null, ...a }))), nowIso(), nowIso());
  process.stdout.write('processing… ');
  await queue.transcode(mediaId);
  console.log('done');
}
process.stdout.write('Building the whole-guide video… ');
await queue.export(guideId);
console.log('done');
const viewer = (process.env.VIEWER_URL || 'http://localhost:5173/viewer.html?g={slug}').replace('{slug}', slug);
console.log(`\nDemo guide ready.\n  Customer link: ${viewer}\n  Studio: open the frontend's studio.html and sign in`);
