import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

const origin = process.env.WRC_WEB_ORIGIN ?? 'http://127.0.0.1:5173';
const matchId = process.env.WRC_MATCH_ID;
const matchPath = '/matches/' + encodeURIComponent(matchId ?? '');
const apiPath = '/api/v1' + matchPath;
const chromePath = process.env.CHROME_PATH ?? (
  process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'chromium'
);

async function until(probe, description) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await wait(70);
  }
  assert.fail(description);
}

async function openBrowser(context, { language = 'en', motion = 'no-preference' } = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'wrc-compare-browser-'));
  const chrome = spawn(chromePath, [
    '--headless', '--no-first-run', '--disable-sync', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  context.after(async () => {
    chrome.kill();
    await wait(100);
    if (dirname(resolve(profile)) === resolve(tmpdir()) && basename(profile).startsWith('wrc-compare-browser-')) {
      await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    }
  });
  const server = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome did not start')), 15_000);
    chrome.on('error', error => { clearTimeout(timer); reject(error); });
    chrome.stderr.on('data', data => {
      const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/u.exec(data.toString())?.[1];
      if (port) {
        clearTimeout(timer);
        resolve('http://127.0.0.1:' + port);
      }
    });
  });
  const target = await (await fetch(server + '/json/new?about:blank', { method: 'PUT' })).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  context.after(() => socket.close());
  const requests = [];
  const pending = new Map();
  const interceptors = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      pending.get(message.id)?.(message);
      return;
    }
    if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request.url);
    interceptors.get(message.method)?.(message.params);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Chrome timed out: ' + method));
    }, 10_000);
    pending.set(id, message => {
      pending.delete(id);
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true });
    assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description);
    return result.result.value;
  };
  await send('Network.enable');
  await send('Page.enable');
  await send('Page.bringToFront');
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('wrc.language', ${JSON.stringify(language)});
    localStorage.setItem('wrc.language.mode', 'manual');
  ` });
  const selectors = '#statistics .comparison-controls select';
  return {
    requests, send, evaluate,
    intercept(method, callback) { interceptors.set(method, callback); },
    open: path => send('Page.navigate', { url: origin + path }),
    size: width => send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 600 }),
    choice: () => evaluate(`[...document.querySelectorAll(${JSON.stringify(selectors)})].map(select => select.value)`),
    choose: (column, player) => evaluate(`(() => {
      const select = document.querySelectorAll(${JSON.stringify(selectors)})[${column}];
      select.value = ${JSON.stringify(player)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`),
  };
}

test('real saved report preserves statistics and restores comparison without extra requests', { timeout: 72_000 }, async context => {
  assert.ok(matchId, 'Set WRC_MATCH_ID to a saved match with analytics and a stored rating.');
  const response = await fetch(origin + apiPath);
  assert.equal(response.status, 200);
  const match = await response.json();
  const a = match.players[0];
  const teammate = match.players.find(player => player.id !== a.id && player.id !== match.players[1]?.id && player.teamId === a.teamId);
  const opponent = match.players.find(player => player.teamId !== a.teamId);
  assert.ok(teammate && opponent && match.rounds.length);
  const storedRating = await (await fetch(origin + apiPath + '/experimental-participation-rating')).json();
  assert.ok(storedRating.scorerVersion);

  const browser = await openBrowser(context);
  await browser.size(1280);
  await browser.open(matchPath + '?round=' + encodeURIComponent(match.rounds[0].id) + '&keep=1');
  await until(() => browser.evaluate('!!document.querySelector("#statistics .comparison-table") && !!document.querySelector("#statistics .grenade-chart")'
    + ' && !!document.querySelector(".round-detail .replay-shell")'), 'Report, grenade chart and opened round did not load');
  await until(() => browser.evaluate(`document.querySelector(".comparison-table tbody tr:first-child th")?.textContent === ${JSON.stringify(storedRating.scorerVersion)}`),
    'The report’s saved rating version did not reach the comparison');
  assert.equal(await browser.evaluate('new URLSearchParams(location.search).has("compareA")'), false);
  await browser.evaluate('document.querySelector(".report-nav a[href=\'#statistics\']").click()');
  await until(() => browser.evaluate('!!document.querySelector(".round-detail canvas.replay-canvas")'), 'The selected round did not finish loading');
  await until(() => browser.evaluate('location.hash === "#statistics" && document.querySelector("#statistics").getBoundingClientRect().top < 275'), 'Statistics anchor')
    .catch(async error => {
      const geometry = await browser.evaluate(`({ hash: location.hash, scroll: scrollY,
        sectionTop: document.querySelector('#statistics').getBoundingClientRect().top,
        headerBottom: document.querySelector('.site-header').getBoundingClientRect().bottom,
      })`);
      throw new Error('Statistics anchor: ' + JSON.stringify(geometry), { cause: error });
    });
  const counts = () => browser.requests.filter(url => new URL(url).pathname.startsWith(apiPath)).length;
  const requests = counts();

  await browser.choose(1, teammate.id);
  await until(async () => (await browser.choice())[1] === teammate.id, 'Could not select teammate');
  await browser.choose(0, opponent.id);
  await until(async () => (await browser.choice())[0] === opponent.id, 'Could not select opponent');
  await browser.evaluate('document.querySelector(".comparison-swap").focus()');
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await until(async () => (await browser.choice())[0] === teammate.id, 'Keyboard swap');
  assert.deepEqual(await browser.choice(), [teammate.id, opponent.id]);
  assert.ok(await browser.evaluate(`(() => {
    const params = new URLSearchParams(location.search);
    return params.get('compareA') === ${JSON.stringify(teammate.id)}
      && params.get('compareB') === ${JSON.stringify(opponent.id)}
      && params.get('round') === ${JSON.stringify(match.rounds[0].id)} && params.get('keep') === '1'
      && location.hash === '#statistics' && !!document.querySelector('.round-detail');
  })()`));
  assert.equal(counts(), requests);
  const saved = await browser.evaluate('location.pathname + location.search');
  for (const column of [0, 1]) {
    const { next, down } = await browser.evaluate(`(() => {
      const field = document.querySelectorAll('.comparison-controls select')[${column}];
      field.focus();
      const down = field.selectedIndex < field.options.length - 1;
      return { down, next: field.options[field.selectedIndex + (down ? 1 : -1)]?.value };
    })()`);
    assert.ok(next);
    const key = down ? 'ArrowDown' : 'ArrowUp';
    for (const type of ['rawKeyDown', 'keyUp']) {
      await browser.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: down ? 40 : 38 });
    }
    await until(async () => (await browser.choice())[column] === next, 'Selection with ' + key);
  }
  for (const width of [360, 768, 1280]) {
    await browser.size(width);
    assert.ok(await browser.evaluate('document.documentElement.scrollWidth <= innerWidth && document.querySelector(".comparison-table").getBoundingClientRect().right <= innerWidth'));
  }
  assert.equal(counts(), requests);
  await browser.send('Page.navigate', { url: 'about:blank' });
  await browser.open(saved);
  await until(() => browser.evaluate('!!document.querySelector(".round-detail canvas.replay-canvas")'), 'The deep-linked round did not finish loading');
  await until(async () => JSON.stringify(await browser.choice()) === JSON.stringify([teammate.id, opponent.id])
    && await browser.evaluate('document.querySelector("#statistics").getBoundingClientRect().top < 275'), 'Direct URL without fragment did not open comparison');
});

test('synthetic unavailable rating preserves live analytics in RTL on mobile', { timeout: 45_000 }, async context => {
  assert.ok(matchId, 'Set WRC_MATCH_ID to a saved match with analytics.');
  const browser = await openBrowser(context, { language: 'ar', motion: 'reduce' });
  await browser.size(360);
  let interception;
  browser.intercept('Fetch.requestPaused', event => {
    interception = browser.send('Fetch.fulfillRequest', {
      requestId: event.requestId, responseCode: 409,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      body: Buffer.from(JSON.stringify({ error: { code: 'REPORT_NOT_READY' } })).toString('base64'),
    });
  });
  await browser.send('Fetch.enable', { patterns: [{ urlPattern: origin + apiPath + '/experimental-participation-rating' }] });
  await browser.open(matchPath + '#statistics');
  await until(() => browser.evaluate('document.documentElement.dir === "rtl" && !!document.querySelector(".comparison-table .comparison-track")'), 'RTL factual metrics did not load');
  assert.ok(interception, 'The synthetic rating response was not exercised');
  await interception;
  assert.deepEqual(await browser.evaluate('[...document.querySelectorAll(".comparison-table tbody tr:first-child td")].map(cell => cell.textContent.trim())'), ['—', '—']);
  assert.ok(await browser.evaluate('!!document.querySelector("#statistics .bar-chart") && !!document.querySelector("#statistics .grenade-chart")'));
  assert.ok(await browser.evaluate('document.documentElement.scrollWidth <= innerWidth'));
});
