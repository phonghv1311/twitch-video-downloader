// Run after npm run build:exe. Tests the actual binary with no Node/FFmpeg on PATH.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'twitch-exe-'));
  const executable = path.resolve(__dirname, '../dist/TwitchVideoDownloader/TwitchVideoDownloader.exe');
  const occupied = http.createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  const port = occupied.address().port;
  const child = spawn(executable, [], {
    cwd: directory,
    env: { ...process.env, PATH: '', PORT: String(port), TWITCH_NO_BROWSER: '1',
      TWITCH_DOWNLOAD_DIR: directory, FFMPEG_PATH: '' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  let output = '';
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`EXE startup timeout: ${output}`)), 20000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('exit', code => { clearTimeout(timer); reject(new Error(`EXE exited (${code}): ${output}`)); });
      child.stderr.on('data', data => { output += data; });
      child.stdout.on('data', data => {
        output += data;
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) { clearTimeout(timer); resolve(match[0]); }
      });
    });
    assert.equal(new URL(url).port, String(port + 1), 'Busy port should advance to next port');
    for (const asset of ['/', '/studio.js', '/studio.css']) {
      const response = await fetch(url + asset);
      assert.equal(response.status, 200, asset);
      assert.ok((await response.text()).length > 100, asset);
    }
    const system = await (await fetch(url + '/api/system')).json();
    assert.equal(system.ffmpeg.installed, true);
    assert.equal(path.resolve(system.ffmpeg.path), path.join(path.dirname(executable), 'ffmpeg.exe'));
    assert.deepEqual(await (await fetch(url + '/api/history')).json(), []);
    const invalid = await fetch(url + '/api/info', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    assert.equal(invalid.status, 400);
    console.log('PASS: EXE, embedded assets, busy-port fallback, bundled FFmpeg, history and validation without Node on PATH.');
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    }
    await new Promise(resolve => occupied.close(resolve));
    // Only remove the exact temporary directory created by this test.
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
