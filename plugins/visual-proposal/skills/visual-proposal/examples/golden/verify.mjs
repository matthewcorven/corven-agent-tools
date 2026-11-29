import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readFile, writeFile, mkdir, mkdtemp, copyFile, cp, symlink, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { plantumlPath, verifyJar } from './plantuml.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const read = name => readFile(join(root, name), 'utf8');
const [html, markdown, manifestText, sourcesText, focusText, appScript] =
  await Promise.all(['index.html', 'deck.md', '.cache/build.json', 'sources.json', 'focus.json', 'app.js'].map(read));
assert.doesNotMatch(appScript, /location\.(replace|reload|assign)\(|setTimeout\(poll/, 'C11: viewer must never reload or poll');
assert.match(appScript, /new EventSource\('\/__events'\)/, 'C11: viewer must subscribe to committed-build events');
assert.match(html, /id="follow"[^>]*>Follow latest build</, 'C11: Follow control is labelled "Follow latest build"');
const manifest = JSON.parse(manifestText);
const focus = JSON.parse(focusText);
const evidence = join(root, 'evidence');
await mkdir(evidence, { recursive: true });
const report = { revision: manifest.revision, htmlSha256: createHash('sha256').update(html).digest('hex'),
  testedAt: new Date().toISOString(), slides: manifest.slides, diagrams: manifest.diagrams.length,
  viewports: [], checks: [], layoutIssues: [] };
assert.equal(report.htmlSha256, manifest.htmlSha256, 'HTML must match the built revision');
assert.equal([...markdown.matchAll(/```(?:mermaid|plantuml)\n/g)].length, manifest.diagrams.length);
assert.ok(manifest.diagrams.some(diagram => diagram.language === 'plantuml'));
assert.ok(manifest.diagrams.some(diagram => diagram.language === 'mermaid'));
assert.throws(() => verifyJar(Buffer.from('not the pinned jar')), /SHA-256 mismatch/);
const browser = await chromium.launch({ headless: true });
const pageErrors = [];
const network = [];
let server;
let fixture;
let serverLog = '';
const inventory = async page => {
  assert.equal(await page.locator('#deck section').count(), manifest.slides, 'Slide inventory mismatch');
  assert.equal(await page.locator('img[data-diagram]').count(), manifest.diagrams.length, 'Diagram inventory mismatch');
};
const diagrams = async locator => locator.evaluateAll(async images => {
  await Promise.all(images.map(async image => {
    await image.decode();
    const xml = new DOMParser().parseFromString(atob(image.src.split(',')[1]), 'image/svg+xml');
    if (xml.querySelector('parsererror') || ![...xml.querySelectorAll('text')].some(text => text.textContent.trim())) {
      throw new Error(`Invalid or empty SVG: ${image.alt}`);
    }
    if (!image.naturalWidth || !image.naturalHeight) throw new Error(`Missing SVG dimensions: ${image.alt}`);
  }));
});
const observe = page => page.on('pageerror', error => pageErrors.push(error.message));
async function openEvents(url) {
  const controller = new AbortController();
  const response = await fetch(`${url}/__events`, { signal: controller.signal });
  const events = [];
  (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const name = frame.match(/^event: (.+)$/m)?.[1];
        const payload = frame.match(/^data: (.+)$/m)?.[1];
        if (name) events.push({ name, data: JSON.parse(payload), at: Date.now() });
      }
    }
  })().catch(() => {});
  return { response, events, close: () => controller.abort() };
}
async function until(predicate, label, timeout = 45000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${label}\n${serverLog}`);
}
async function waitForStatus(url, predicate, label) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const response = await fetch(`${url}/__status`);
    const status = await response.json();
    if (predicate(status)) return status;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out: ${label}\n${serverLog}`);
}
try {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }, { width: 216, height: 713 }]) {
    const context = await browser.newContext({ viewport, acceptDownloads: true });
    const page = await context.newPage();
    observe(page);
    page.on('request', request => { if (/^https?:/.test(request.url())) network.push(request.url()); });
    await context.setOffline(true);
    await page.goto(pathToFileURL(join(root, 'index.html')).href);
    await inventory(page);
    assert.equal(await page.locator('#live-status').textContent(), 'Standalone edition - everything is embedded');
    const embedded = await page.locator('#deck-data').textContent();
    assert.deepEqual(JSON.parse(embedded).sources, JSON.parse(sourcesText), 'Source provenance must be embedded unchanged');
    for (let index = 0; index < manifest.slides; index++) {
      await page.selectOption('#slide-picker', String(index));
      const slide = page.locator('#deck section').nth(index);
      await diagrams(slide.locator('img[data-diagram]'));
      assert.equal(await page.locator('#deck section:visible').count(), 1);
      assert.equal(await slide.isVisible(), true);
      const overflow = await slide.evaluate(section => {
        const bounds = section.getBoundingClientRect();
        const offenders = [...section.querySelectorAll('h1,h2,h3,p,.columns,table,.diagram')].filter(element => {
          const box = element.getBoundingClientRect();
          return box.bottom > bounds.bottom + 2 || box.top < bounds.top - 2 || box.right > bounds.right + 2 || box.left < bounds.left - 2;
        }).map(element => `${element.tagName}: ${element.textContent.slice(0, 60)}`);
        if (document.documentElement.scrollWidth > innerWidth + 1) offenders.push('page width');
        return offenders;
      });
      if (overflow.length) report.layoutIssues.push({ id: manifest.ids[index], width: viewport.width, overflow });
      if (viewport.width !== 216) await slide.screenshot({ path: join(evidence, `${viewport.width}-${manifest.ids[index]}.png`) });
    }
    await page.selectOption('#slide-picker', '0');
    assert.equal(await page.locator('#previous').isDisabled(), true);
    await page.click('#next');
    assert.equal(await page.locator('#slide-picker').inputValue(), '1');
    await page.locator('h2:visible').click();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#slide-picker').inputValue(), '2');
    const downloadEvent = page.waitForEvent('download');
    await page.click('#source');
    const download = await downloadEvent;
    assert.equal(download.suggestedFilename(), focus.downloadName);
    assert.equal(await readFile(await download.path(), 'utf8'), markdown, 'Embedded Markdown must match authoring source');
    await page.click('#reading');
    assert.equal(await page.locator('#deck section:visible').count(), manifest.slides);
    await page.click('#reading');
    assert.equal(await page.locator('#deck section:visible').count(), 1);
    const before = await page.locator('#deck').evaluate(deck => deck.getBoundingClientRect().width);
    await page.click('#zoom');
    assert.ok(await page.locator('#deck').evaluate(deck => deck.getBoundingClientRect().width) > before);
    const leftVisible = await page.locator('#deck').evaluate(deck => deck.getBoundingClientRect().left >= 0);
    assert.equal(leftVisible, true, 'Zoom must not strand the left edge outside the scrollable stage');
    await page.click('#zoom');
    report.viewports.push({ ...viewport, allSlidesInspected: true, controls: true, sourceDownload: true });
    await context.close();
  }
  assert.deepEqual(network, [], 'Standalone rendering must make zero HTTP requests');
  report.checks.push('Every slide and diagram inspected at three widths', 'Exact Markdown download and source inventory',
    'Offline with zero HTTP requests', 'Navigation, keyboard, read-all and actual zoom dimensions');

  fixture = await mkdtemp(join(tmpdir(), 'visual-proposal-test-'));
  for (const name of ['build.mjs', 'serve.mjs', 'plantuml.mjs', 'deck.md', 'theme.css', 'app.css', 'app.js',
    'sources.json', 'focus.json', 'package.json', 'package-lock.json', 'index.html']) {
    await copyFile(join(root, name), join(fixture, name));
  }
  await cp(join(root, '.cache'), join(fixture, '.cache'), { recursive: true });
  await symlink(join(root, 'node_modules'), join(fixture, 'node_modules'), 'junction');
  server = spawn(process.execPath, ['serve.mjs'], {
    cwd: fixture, env: { ...process.env, PORT: '0', PLANTUML_JAR: plantumlPath }, stdio: ['ignore', 'pipe', 'pipe']
  });
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Preview startup timeout\n${serverLog}`)), 15000);
    server.on('error', error => { clearTimeout(timer); reject(error); });
    server.on('exit', code => { clearTimeout(timer); reject(new Error(`Preview exited ${code}\n${serverLog}`)); });
    server.stderr.on('data', data => { serverLog += data; });
    server.stdout.on('data', data => {
      serverLog += data;
      const match = serverLog.match(/Preview: (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  assert.equal((await fetch(`${url}/deck.md`)).status, 404, 'Server must not expose source files');
  assert.equal((await fetch(`${url}/__status`, { method: 'POST' })).status, 405, 'Preview cannot accept decisions');
  await waitForStatus(url, status => !status.building && !status.error, 'initial readiness');
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const live = await context.newPage();
  observe(live);
  await live.goto(url);
  const writeFocus = value => writeFile(join(fixture, 'focus.json'), JSON.stringify({ ...focus, focus: value }));
  await writeFocus(manifest.ids[2]);
  await live.waitForFunction(id => location.hash === `#${id}`, manifest.ids[2]);
  await live.click('#previous');
  const manual = await live.evaluate(() => location.hash);
  await writeFocus(manifest.ids[3]);
  await live.waitForTimeout(1600);
  assert.equal(await live.evaluate(() => location.hash), manual, 'Manual navigation pauses following');
  await live.click('#follow');
  await live.waitForFunction(id => location.hash === `#${id}`, manifest.ids[3]);
  await live.click('#previous');
  const preserved = await live.evaluate(() => location.hash);
  await writeFile(join(fixture, 'deck.md'), `${markdown}\n<!-- live-rebuild-fixture -->\n`);
  const updated = await waitForStatus(url, status => !status.building && !status.error && status.revision !== manifest.revision, 'watcher rebuild');
  await live.waitForFunction(revision => JSON.parse(document.getElementById('deck-data').textContent).revision === revision, updated.revision);
  assert.equal(await live.evaluate(() => location.hash), preserved, 'Manual position survives real rebuild');
  assert.equal(await live.locator('#follow').getAttribute('aria-pressed'), 'false');
  const lastGood = await readFile(join(fixture, 'index.html'), 'utf8');
  await writeFile(join(fixture, 'deck.md'), `${markdown}\n<!-- slide: opening -->\n`);
  await waitForStatus(url, status => !status.building && status.error?.includes('Slide metadata mismatch'), 'invalid source rejection');
  await live.waitForFunction(() => document.getElementById('live-status').textContent.includes('Build failed:'));
  assert.equal(await readFile(join(fixture, 'index.html'), 'utf8'), lastGood, 'Failed build preserves exact last-good HTML');
  await writeFile(join(fixture, 'deck.md'), markdown);
  await waitForStatus(url, status => !status.building && !status.error, 'recovery after corrected source');
  await writeFocus('does-not-exist');
  await live.waitForFunction(() => document.getElementById('live-status').textContent.includes('Unknown focus'));
  await writeFocus(manifest.ids[0]);
  await waitForStatus(url, status => !status.error, 'focus correction');
  // C11: committed-revision SSE and in-place DOM updates (no reload, no focus or zoom reset)
  const sse = await openEvents(url);
  assert.match(sse.response.headers.get('content-type'), /^text\/event-stream/);
  assert.match(sse.response.headers.get('cache-control'), /no-cache/);
  assert.equal((await fetch(`${url}/__events`, { method: 'POST' })).status, 405, 'Event stream is read-only');
  const snapshot = await (await fetch(`${url}/__deck`)).json();
  assert.deepEqual(Object.keys(snapshot.slides[0]).sort(), ['html', 'index', 'name', 'title']);
  assert.equal(snapshot.slides.length, manifest.slides);
  assert.ok(snapshot.revision && snapshot.builtAt && snapshot.focus, '/__deck carries { revision, builtAt, focus, slides }');
  await until(() => sse.events.some(event => event.name === 'revision' && event.data.revision === snapshot.revision), 'initial committed snapshot event');
  const c11 = await context.newPage();
  observe(c11);
  let navigations = 0;
  await c11.goto(url);
  c11.on('load', () => { navigations++; });
  await c11.evaluate(() => {
    window.__c11NoReloadSentinel = 'alive';
    window.__c11FirstSlide = document.querySelector('#deck section');
    window.__c11Origin = performance.timeOrigin;
  });
  assert.equal(await c11.locator('#follow').textContent(), 'Follow latest build');
  await c11.click('#next');
  assert.equal(await c11.locator('#follow').getAttribute('aria-pressed'), 'false', 'Manual navigation pauses following');
  await c11.click('#zoom');
  await c11.locator('#slide-picker').focus();
  const zoomedWidth = await c11.locator('#deck').evaluate(deck => deck.getBoundingClientRect().width);
  const position = await c11.evaluate(() => location.hash);
  const last = manifest.ids.length - 1;

  // An invalid (uncommitted) build must emit no revision event and leave the committed deck untouched.
  const beforeInvalid = sse.events.length;
  await writeFile(join(fixture, 'deck.md'), `${markdown}\n<!-- slide: opening -->\n`);
  await waitForStatus(url, status => !status.building && status.error?.includes('Slide metadata mismatch'), 'C11 invalid build');
  await until(() => sse.events.slice(beforeInvalid).some(event => event.name === 'status' && event.data.error), 'failure status event');
  assert.deepEqual(sse.events.slice(beforeInvalid).filter(event => ['revision', 'focus'].includes(event.name)), [],
    'No revision/focus event for an uncommitted or failed build');
  assert.equal((await (await fetch(`${url}/__deck`)).json()).revision, snapshot.revision, 'Committed deck is unchanged by a failed build');

  const beforeCommit = sse.events.length;
  await writeFile(join(fixture, 'deck.md'), `${markdown}\nC11 in-place marker\n`);
  const committed = await until(() => sse.events.slice(beforeCommit).find(event => event.name === 'revision'), 'committed revision event');
  const afterStatus = await (await fetch(`${url}/__status`)).json();
  assert.notEqual(committed.data.revision, snapshot.revision);
  assert.equal(afterStatus.revision, committed.data.revision, 'Event names the build that was actually committed');
  assert.equal((await (await fetch(`${url}/__deck`)).json()).revision, committed.data.revision);
  await c11.waitForFunction(revision => JSON.parse(document.getElementById('deck-data').textContent).revision === revision, committed.data.revision);
  await c11.waitForFunction(id => document.querySelector(`#deck section[data-slide-id="${id}"]`)?.textContent.includes('C11 in-place marker'), manifest.ids[last]);
  const kept = await c11.evaluate(() => ({
    sentinel: window.__c11NoReloadSentinel, firstSlideSame: window.__c11FirstSlide === document.querySelector('#deck section'),
    firstSlideConnected: window.__c11FirstSlide.isConnected, origin: performance.timeOrigin === window.__c11Origin,
    active: document.activeElement.id, zoomed: document.body.classList.contains('zoomed'),
    zoomLabel: document.getElementById('zoom').textContent, hash: location.hash,
    follow: document.getElementById('follow').getAttribute('aria-pressed'), picker: document.getElementById('slide-picker').options.length
  }));
  assert.equal(kept.sentinel, 'alive', 'C11: page was not reloaded');
  assert.equal(navigations, 0, 'C11: no document load occurred after the first');
  assert.ok(kept.origin && kept.firstSlideSame && kept.firstSlideConnected, 'Unchanged slides keep their DOM nodes');
  assert.equal(kept.active, 'slide-picker', 'C11: keyboard focus survives the committed update');
  assert.equal(kept.zoomed, true, 'C11: zoom survives');
  assert.equal(kept.zoomLabel, 'Fit slide');
  assert.equal(await c11.locator('#deck').evaluate(deck => deck.getBoundingClientRect().width), zoomedWidth, 'Zoom geometry survives');
  assert.equal(kept.hash, position, 'Manual slide position survives while follow is off');
  assert.equal(kept.follow, 'false');
  assert.equal(kept.picker, manifest.slides);

  // Follow ON: a committed focus change moves the slide in place, still without reload or focus loss.
  await c11.click('#follow');
  assert.equal(await c11.locator('#follow').getAttribute('aria-pressed'), 'true');
  await writeFocus(manifest.ids[4]);
  await c11.waitForFunction(id => location.hash === `#${id}`, manifest.ids[4]);
  const beforeSecond = sse.events.length;
  await writeFile(join(fixture, 'deck.md'), `${markdown}\nC11 in-place marker two\n`);
  await until(() => sse.events.slice(beforeSecond).some(event => event.name === 'revision'), 'second committed revision');
  await c11.waitForFunction(id => document.querySelector(`#deck section[data-slide-id="${id}"]`)?.textContent.includes('marker two'), manifest.ids[last]);
  assert.equal(await c11.evaluate(() => location.hash), `#${manifest.ids[4]}`, 'Follow ON keeps the committed focus slide');
  assert.equal(await c11.evaluate(() => document.activeElement.id), 'follow', 'Focus survives with follow ON');
  assert.equal(await c11.evaluate(() => window.__c11NoReloadSentinel), 'alive');
  assert.equal(await c11.evaluate(() => document.body.classList.contains('zoomed')), true);
  assert.equal(navigations, 0);

  // Keyboard navigation and the Page # + Name picker still work on the patched DOM.
  await c11.locator('h2:visible').click();
  await c11.keyboard.press('ArrowRight');
  assert.equal(await c11.locator('#slide-picker').inputValue(), '5');
  assert.equal(await c11.locator('#follow').getAttribute('aria-pressed'), 'false');
  await c11.keyboard.press('Home');
  assert.equal(await c11.locator('#slide-picker').inputValue(), '0');
  await c11.keyboard.press('End');
  assert.equal(await c11.locator('#slide-picker').inputValue(), String(last));
  await c11.selectOption('#slide-picker', '2');
  assert.match(await c11.locator('#slide-picker option:checked').textContent(), /^3 \/ \d+ - .+/);
  assert.equal(await c11.evaluate(() => window.__c11NoReloadSentinel), 'alive');
  await c11.close();
  sse.close();
  await writeFile(join(fixture, 'deck.md'), markdown);
  await writeFocus(manifest.ids[0]);
  await waitForStatus(url, status => !status.building && !status.error && status.focus === manifest.ids[0], 'C11 cleanup');
  report.checks.push('C11: /__events delivers committed revision/focus only; failed builds emit status without a revision',
    'C11: committed rebuild patches slides in place: sentinel, DOM identity, no navigation, focus, zoom and position survive',
    'C11: Follow latest build moves in place; keyboard and Page # + Name picker work after patching');
  const closed = once(server, 'exit');
  server.kill('SIGTERM');
  await closed;
  await live.waitForFunction(() => document.getElementById('live-status').textContent.includes('Preview disconnected'));
  await inventory(live);
  await diagrams(live.locator('img[data-diagram]'));
  await live.locator('img[data-diagram]').first().evaluate(image => image.remove());
  await assert.rejects(() => inventory(live), /Diagram inventory mismatch/);
  await live.locator('img[data-diagram]').first().evaluate(image => { image.src = 'data:image/svg+xml;base64,YnJva2Vu'; });
  await assert.rejects(() => diagrams(live.locator('img[data-diagram]')));
  report.checks.push('Real loopback server routes, watch/rebuild, focus and manual follow persistence',
    'Invalid source and focus rejected; last-good HTML retained; correction recovers',
    'Disconnected server displays explicit retained-state error',
    'Same inventory/decode assertions reject removed and corrupt emitted diagrams',
    'Incorrect PlantUML jar rejected by SHA-256');
  await context.close();
  assert.deepEqual(pageErrors, [], 'No browser JavaScript exceptions');
  assert.deepEqual(report.layoutIssues, [], 'Slide content must not overflow; see evidence/report.json');
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.stack;
  throw error;
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const closed = once(server, 'exit');
    server.kill('SIGTERM');
    await closed;
  }
  await browser.close();
  if (fixture) await rm(fixture, { recursive: true, force: true });
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
console.log(`PASS: ${report.slides} slides, ${report.diagrams} diagrams, three viewports; offline/live/mutation checks.`);
