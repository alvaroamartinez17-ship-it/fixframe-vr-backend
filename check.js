// Smoke test: starts the API on a temporary data folder and walks through the main calls.
//   npm run check
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixframe-check-'));
const port = 18000 + Math.floor(Math.random() * 1000);
const B = `http://127.0.0.1:${port}`;
const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'index.js'], {
  env: { ...process.env, DATA_DIR: dir, PORT: String(port), VIEWER_URL: 'https://app.example.com/viewer.html?g={slug}' },
  stdio: ['ignore', 'inherit', 'inherit'],
});

const call = async (method, p, body, token) => {
  const res = await fetch(B + p, {
    method,
    redirect: 'manual',
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* not json */
  }
  return { status: res.status, headers: res.headers, data };
};

try {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${B}/healthz`)).ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const pre = await fetch(`${B}/api/guides`, { method: 'OPTIONS', headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Headers': 'authorization' } });
  assert.equal(pre.status, 204, 'CORS preflight');
  assert.match(pre.headers.get('access-control-allow-headers') || '', /Authorization/);

  assert.equal((await call('GET', '/api/guides')).status, 401, 'guides need sign-in');
  const setup = await call('POST', '/api/auth/setup', { email: 'check@example.com', name: 'Check', password: 'check-pass-1' });
  assert.equal(setup.status, 200, 'setup');
  const token = setup.data.token;
  assert.ok(token, 'setup returns a token');
  assert.equal((await call('POST', '/api/auth/setup', { email: 'x@example.com', password: 'whatever1' })).status, 409, 'setup only once');

  const created = await call('POST', '/api/guides', { title: 'Check guide', machine: 'M-1' }, token);
  assert.equal(created.status, 201);
  const g = created.data.guide;
  assert.equal(g.steps.length, 1, 'new guide has a first step');
  assert.equal(g.publicUrl, `https://app.example.com/viewer.html?g=${g.slug}`, 'public link uses VIEWER_URL');

  const patched = await call('PATCH', `/api/steps/${g.steps[0].id}`, { title: 'Open it', annotations: [{ type: 'arrow', x: 2, y: 0.5 }] }, token);
  assert.equal(patched.data.step.annotations[0].x, 1, 'markers are clamped');

  assert.equal((await call('GET', `/api/public/guides/${g.slug}`)).status, 404, 'drafts are hidden');
  assert.equal((await call('GET', `/api/public/guides/${g.slug}?preview=1`, null, token)).status, 200, 'editors can preview drafts');
  await call('POST', `/api/guides/${g.id}/publish`, {}, token);
  const pub = await call('GET', `/api/public/guides/${g.slug}`);
  assert.equal(pub.status, 200, 'published guide is public');
  assert.equal(pub.data.guide.steps[0].title, 'Open it');

  const redirect = await call('GET', `/g/${g.slug}`);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), g.publicUrl, '/g/<slug> redirects to the viewer');

  assert.equal((await fetch(`${B}/media/..%2Ffixframe.db`)).status, 404, 'no path traversal');
  assert.equal((await call('POST', '/api/auth/logout', {}, token)).status, 200);
  assert.equal((await call('GET', '/api/guides', null, token)).status, 401, 'token is gone after sign-out');
  console.log('All checks passed');
} catch (e) {
  console.error('CHECK FAILED:', e.message);
  process.exitCode = 1;
} finally {
  proc.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}
