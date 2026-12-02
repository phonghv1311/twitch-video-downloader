// Exercises the packaged GUI via Chromium's test-only debugging port.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

async function until(action, label, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const value = await action(); if (value) return value; } catch {}
    await delay(150);
  }
  throw new Error(`Timed out: ${label}`);
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'twitch-desktop-'));
  const portable = path.join(directory, 'Portable app tiếng Việt');
  fs.cpSync(path.resolve(__dirname, '../dist/TwitchVideoDownloader'), portable, { recursive: true });
  const executable = path.join(portable, 'TwitchVideoDownloader.exe');
  const reservation = http.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const debugPort = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const env = { ...process.env, PATH: '', FFMPEG_PATH: '', TWITCH_DOWNLOAD_DIR: path.join(directory, 'downloads') };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${path.join(directory, 'profile')}`], {
    cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  let logs = '';
  child.stdout.on('data', data => { logs += data; });
  child.stderr.on('data', data => { logs += data; });
  let socket;
  let spawnError;
  child.on('error', error => { spawnError = error; });
  try {
    const target = await until(async () => {
      if (spawnError) throw spawnError;
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
      return targets.find(target => target.type === 'page' && target.url.startsWith('http://127.0.0.1:'));
    }, 'desktop window');
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let nextId = 0;
    const pending = new Map();
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      const callback = pending.get(message.id);
      if (callback) { pending.delete(message.id); message.error ? callback.reject(new Error(message.error.message)) : callback.resolve(message.result); }
    };
    function cdp(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 8000);
        pending.set(id, { resolve: value => { clearTimeout(timeout); resolve(value); }, reject: error => { clearTimeout(timeout); reject(error); } });
        socket.send(JSON.stringify({ id, method, params }));
      });
    }
    async function evaluate(expression) {
      const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    }
    await until(() => evaluate("document.readyState === 'complete' && !!document.querySelector('#helpButton')?.onclick"), 'UI initialization');
    assert.deepEqual(await evaluate('[typeof require, typeof process]'), ['undefined', 'undefined']);
    const system = await evaluate("fetch('/api/system').then(r => r.json())");
    assert.equal(system.ffmpeg.installed, true);
    assert.equal(path.resolve(system.ffmpeg.path), path.join(portable, 'ffmpeg.exe'));
    assert.deepEqual(await evaluate("fetch('/api/history').then(r => r.json())"), []);
    assert.equal(await evaluate("document.querySelector('#helpButton').click(); document.querySelector('#helpDialog').open"), true);
    await evaluate("document.querySelector('#helpDialog').close(); document.querySelector('#twitchUrl').value = 'not-a-twitch-link'; document.querySelector('#linkForm').requestSubmit()");
    await until(() => evaluate("document.querySelector('#twitchUrl').getAttribute('aria-invalid') === 'true'"), 'invalid link feedback');
    assert.ok(await evaluate("document.querySelector('#linkFeedback').textContent.length > 0"));
    // External navigations/popups must not replace the desktop app or open a browser.
    assert.equal(await evaluate("window.open('https://example.com') === null"), true);
    await evaluate("location.href = 'https://example.com'");
    await delay(250);
    assert.equal(await evaluate('location.origin'), new URL(target.url).origin);
    await evaluate("document.querySelector('#twitchUrl').value = ''; document.querySelector('#twitchUrl').dispatchEvent(new Event('input'))");
    const evidence = path.resolve(__dirname, '../build/desktop-qa');
    fs.mkdirSync(evidence, { recursive: true });
    for (const [width, height] of [[1440, 900], [800, 650]]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await delay(200);
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, `No horizontal overflow at ${width}`);
      const screenshot = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(evidence, `desktop-${width}.png`), Buffer.from(screenshot.data, 'base64'));
    }
    await cdp('Emulation.clearDeviceMetricsOverride');
    const exited = new Promise(resolve => child.once('exit', resolve));
    await evaluate('window.close()').catch(() => {});
    await Promise.race([exited, delay(10000).then(() => { throw new Error('Desktop app did not exit when its window closed'); })]);
    assert.equal(child.exitCode, 0);
    assert.equal(await fetch(target.url, { signal: AbortSignal.timeout(500) }).then(() => true).catch(() => false), false, 'Internal server should stop with app');
    console.log('PASS: relocated desktop app without Node/FFmpeg on PATH; isolated renderer, FFmpeg, UI/help/validation, blocked external windows, responsive layout and clean shutdown.');
  } catch (error) {
    console.error(logs);
    throw error;
  } finally {
    socket?.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    }
    // Resolve the generated target before recursively removing only this test's temp directory.
    const resolved = path.resolve(directory);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('twitch-desktop-')) throw new Error('Unsafe test cleanup path');
    await delay(250);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
