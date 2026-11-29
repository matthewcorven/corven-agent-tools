import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { watch } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
let error = null;
let focusError = null;
let committed = null;
const clients = new Set();
let child;
let pending = false;
let stopping = false;
let timer;
const deckPath = join(root, '.cache/deck.json');
const send = (name, payload, id) => {
  const frame = `${id ? `id: ${id}\n` : ''}event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of clients) client.write(frame);
  return frame;
};
const meta = () => committed && ({ revision: committed.revision, builtAt: committed.builtAt, focus: committed.focus,
  phase: committed.phase, title: committed.title, scriptSha: committed.scriptSha });
// Only a clean, complete build or a validated focus change reaches the browser; in-flight edits never do.
async function commit() {
  const next = JSON.parse(await readFile(deckPath, 'utf8'));
  const previous = committed;
  committed = next;
  const current = JSON.parse(await readFile(join(root, 'focus.json'), 'utf8'));
  if (next.ids.includes(current.focus)) committed = { ...next, ...current };
  if (!previous || previous.revision !== committed.revision) send('revision', meta(), committed.revision);
  else if (previous.focus !== committed.focus) send('focus', meta(), committed.revision);
}
async function checkFocus() {
  if (!committed) return;
  try {
    const current = JSON.parse(await readFile(join(root, 'focus.json'), 'utf8'));
    const failure = committed.ids.includes(current.focus) ? null : `Unknown focus: ${current.focus}`;
    const changed = failure !== focusError;
    focusError = failure;
    if (failure) { if (changed) send('status', { error: failure }); return; }
    if (changed) send('status', { error: error });
    if (current.focus !== committed.focus) {
      committed = { ...committed, ...current };
      send('focus', meta(), committed.revision);
    }
  } catch (failure) {
    focusError = `Invalid focus.json: ${failure.message}`;
    send('status', { error: focusError });
  }
}
function build() {
  if (stopping) return;
  if (child) { pending = true; return; }
  child = spawn(process.execPath, ['build.mjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let message = '';
  child.stdout.on('data', data => process.stdout.write(data));
  child.stderr.on('data', data => { message = (message + data).slice(-16000); process.stderr.write(data); });
  child.on('error', failure => { message = failure.message; });
  child.on('close', async code => {
    const previousError = error;
    error = code === 0 ? null : message.trim() || `Build exited ${code}`;
    child = null;
    if (pending) { pending = false; build(); return; }
    if (error) { send('status', { error }); return; }
    try {
      await commit();
      if (previousError || focusError) send('status', { error: focusError });
    } catch (failure) {
      error = `Committed deck unreadable: ${failure.message}`;
      send('status', { error });
    }
  });
}
const watched = new Set(['deck.md', 'theme.css', 'app.css', 'app.js', 'sources.json']);
let focusTimer;
const watcher = watch(root, (_, file) => {
  if (file === 'focus.json') { clearTimeout(focusTimer); focusTimer = setTimeout(checkFocus, 100); return; }
  if (!watched.has(file)) return;
  clearTimeout(timer);
  timer = setTimeout(build, 250);
});
watcher.on('error', failure => { error = `File watcher: ${failure.message}`; console.error(error); });
const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (request.method !== 'GET') { response.writeHead(405, { Allow: 'GET' }).end('Method not allowed'); return; }
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/__status') {
      const [manifest, focus] = await Promise.all([
        readFile(join(root, '.cache/build.json'), 'utf8'), readFile(join(root, 'focus.json'), 'utf8')
      ]);
      const built = JSON.parse(manifest);
      const current = JSON.parse(focus);
      const unknownFocus = !built.ids.includes(current.focus) ? `Unknown focus: ${current.focus}` : null;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ...built, ...current, error: error || unknownFocus, building: Boolean(child) }));
    } else if (url.pathname === '/__deck') {
      if (!committed) { response.writeHead(503, { 'Content-Type': 'text/plain' }).end('No committed build yet'); return; }
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(committed));
    } else if (url.pathname === '/__events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
      response.write('retry: 1500\n\n');
      if (committed) response.write(`id: ${committed.revision}\nevent: revision\ndata: ${JSON.stringify(meta())}\n\n`);
      const failure = error || focusError;
      if (failure) response.write(`event: status\ndata: ${JSON.stringify({ error: failure })}\n\n`);
      clients.add(response);
      const keepalive = setInterval(() => response.write(': keepalive\n\n'), 15000);
      request.on('close', () => { clearInterval(keepalive); clients.delete(response); });
    } else if (url.pathname === '/' || url.pathname === '/index.html') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(await readFile(join(root, 'index.html')));
    } else if (url.pathname === '/favicon.ico') {
      response.writeHead(204).end();
    } else {
      response.writeHead(404).end('Not found');
    }
  } catch (failure) {
    response.writeHead(503, { 'Content-Type': 'text/plain' }).end(`Preview unavailable: ${failure.message}`);
  }
});
try {
  await stat(join(root, 'index.html'));
  const port = Number(process.env.PORT ?? 4178);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be an integer from 0 to 65535');
  try { committed = JSON.parse(await readFile(deckPath, 'utf8')); } catch { build(); }
  server.listen(port, '127.0.0.1', () => console.log(`Preview: http://127.0.0.1:${server.address().port}`));
} catch (failure) {
  watcher.close();
  throw failure;
}
server.on('error', failure => { console.error(failure.message); watcher.close(); process.exitCode = 1; });
function stop() {
  stopping = true;
  clearTimeout(timer);
  clearTimeout(focusTimer);
  watcher.close();
  if (child) child.kill('SIGTERM');
  for (const client of clients) client.end();
  server.close();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
