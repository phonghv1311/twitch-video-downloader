/**
 * tests/server.test.js
 * Kiểm thử tích hợp các endpoint HTTP của server.js
 */

const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

console.log('🧪 Bắt đầu kiểm thử tích hợp server.js...');

const nodeExe = process.execPath;
const serverScript = path.join(__dirname, '..', 'server.js');

const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitch-server-test-'));
const fixtureId = 'completed_fixture';
fs.mkdirSync(path.join(outputDir, '.tasks', fixtureId), { recursive: true });
fs.writeFileSync(path.join(outputDir, 'fixture.mp4'), '0123456789');
fs.writeFileSync(path.join(outputDir, '.tasks', fixtureId, 'metadata.json'), JSON.stringify({
  id: fixtureId, type: 'clip', sourceId: 'SyntheticClip', status: 'completed',
  finalFilePath: path.join(outputDir, 'fixture.mp4'), createdAt: Date.now(),
  elapsedSeconds: 65, title: 'Synthetic completed fixture'
}));
const env = { ...process.env, PORT: '3456', TWITCH_DOWNLOAD_DIR: outputDir };
const srv = spawn(nodeExe, [serverScript], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let started = false;

srv.stdout.on('data', async (data) => {
  const text = data.toString();
  if (!started && text.includes('http://localhost:3456')) {
    started = true;
    try {
      await testEndpoints();
      console.log('✅ Toàn bộ bài kiểm thử server.js đã PASS thành công!');
    } catch (e) {
      console.error('❌ Kiểm thử server thất bại:', e);
      process.exitCode = 1;
    } finally {
      srv.kill();
    }
  }
});

srv.on('close', () => {
  fs.rmSync(outputDir, { recursive: true, force: true });
  if (!started) process.exitCode = 1;
});

srv.stderr.on('data', (d) => {
  console.error('Server err:', d.toString());
});

function httpGet(pathStr, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(`http://localhost:3456${pathStr}`, { headers }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

function httpPost(pathStr, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request(`http://localhost:3456${pathStr}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function httpDelete(pathStr) {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://localhost:3456${pathStr}`, {
      method: 'DELETE'
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function testEndpoints() {
  // 1. Kiểm tra trang chủ GET /
  const rIndex = await httpGet('/');
  assert.strictEqual(rIndex.status, 200);
  assert.ok(rIndex.body.includes('Twitch'));
  assert.strictEqual((await httpGet('/studio.css')).status, 200);
  assert.strictEqual((await httpGet('/studio.js')).status, 200);

  // 2. Kiểm tra GET /api/system
  const rSys = await httpGet('/api/system');
  assert.strictEqual(rSys.status, 200);
  const sysJson = JSON.parse(rSys.body);
  assert.strictEqual(sysJson.status, 'ok');
  assert.strictEqual(sysJson.ffmpeg.installed, true);
  assert.strictEqual(sysJson.downloadDir, outputDir);
  assert.strictEqual(sysJson.storageAvailable, true);
  assert.ok(Array.isArray(sysJson.popularCategories));

  // 3. Kiểm tra GET /api/history
  const rHist = await httpGet('/api/history');
  assert.strictEqual(rHist.status, 200);
  assert.ok(Array.isArray(JSON.parse(rHist.body)));

  // 4. Kiểm tra POST /api/info với URL rỗng (Phải trả về 400)
  const rInfoErr = await httpPost('/api/info', {});
  assert.strictEqual(rInfoErr.status, 400);

  // 5. Kiểm tra POST /api/batch-download với danh sách rỗng (Phải trả về 400)
  const rBatchErr = await httpPost('/api/batch-download', { items: [] });
  assert.strictEqual(rBatchErr.status, 400);

  // 6. Kiểm tra POST /api/download với payload rỗng (Phải trả về 400)
  const rDownloadErr = await httpPost('/api/download', {});
  assert.strictEqual(rDownloadErr.status, 400);

  // 7. Kiểm tra giới hạn luồng tải
  const rDownloadOk = await httpPost('/api/download', {
    type: 'vod',
    title: 'Test Stream Video',
    downloadUrl: 'https://example.com/test.mp4',
    concurrency: 40
  });
  assert.strictEqual(rDownloadOk.status, 201);
  const dlJson = JSON.parse(rDownloadOk.body);
  assert.strictEqual(dlJson.success, true);
  assert.strictEqual(dlJson.metadata.concurrency, 30);

  const retryUnavailable = await httpPost(`/api/tasks/${dlJson.taskId}/retry`, {});
  assert.strictEqual(retryUnavailable.status, 409);

  // 8. Hủy và thử lại trong hàng đợi tạm dừng, không gọi Twitch.
  assert.strictEqual((await httpPost('/api/queue', { paused: true })).status, 200);
  const batch = await httpPost('/api/batch-download', {
    items: ['https://www.twitch.tv/videos/12345678'],
    targetFolder: 'Project demo', fastExport: true, concurrency: 12
  });
  assert.strictEqual(batch.status, 201);
  const task = JSON.parse(batch.body).tasks[0];
  assert.strictEqual(JSON.parse((await httpPost(`/api/tasks/${task.id}/cancel`, {})).body).metadata.status, 'cancelled');
  const history = JSON.parse((await httpGet('/api/history')).body);
  assert.strictEqual(history.find(item => item.id === task.id).retryable, true);
  const retry = await httpPost(`/api/tasks/${task.id}/retry`, {});
  assert.strictEqual(retry.status, 201);
  const retryTask = JSON.parse(retry.body).metadata;
  assert.notStrictEqual(retryTask.id, task.id);
  assert.strictEqual(retryTask.status, 'queued');
  assert.strictEqual(retryTask.targetFolder, task.targetFolder);
  assert.strictEqual(retryTask.fastExport, true);
  assert.strictEqual(retryTask.concurrency, 12);

  fs.writeFileSync(path.join(outputDir, 'preview.mp4'), '0123456789');
  const suffix = await httpGet('/downloads/preview.mp4', { Range: 'bytes=-3' });
  assert.strictEqual(suffix.status, 206);
  assert.strictEqual(suffix.body, '789');
  assert.strictEqual((await httpGet('/downloads/preview.mp4', { Range: 'bytes=9-3' })).status, 416);

  // Kiểm tra đổi thư mục, dữ liệu không hợp lệ và link xem trước ở thư mục cũ.
  assert.strictEqual((await httpPost('/api/storage', { downloadDir: 'relative' })).status, 400);
  const nextDirectory = path.join(outputDir, 'changed');
  const storage = await httpPost('/api/storage', { downloadDir: nextDirectory });
  assert.strictEqual(storage.status, 200);
  assert.strictEqual(JSON.parse((await httpGet('/api/system')).body).downloadDir, nextDirectory);
  assert.strictEqual(JSON.parse((await httpGet(`/api/tasks/${task.id}/status`)).body).outputDir, outputDir);
  assert.strictEqual((await httpGet('/api/tasks/missing/file')).status, 404);
  const oldVideo = await httpGet(`/api/tasks/${fixtureId}/file`, { Range: 'bytes=2-5' });
  assert.strictEqual(oldVideo.status, 206);
  assert.strictEqual(oldVideo.body, '2345');

  // 9. Kiểm tra DELETE /api/history (Xóa toàn bộ lịch sử)
  const rClearHist = await httpDelete('/api/history');
  assert.strictEqual(rClearHist.status, 200);
  assert.strictEqual(JSON.parse(rClearHist.body).success, true);

  console.log('   ✓ GET / (Web UI HTML) -> 200 OK');
  console.log('   ✓ GET /api/system (FFmpeg status & categories) -> 200 OK');
  console.log('   ✓ GET /api/history (Task history) -> 200 OK');
  console.log('   ✓ POST /api/info (Error validation) -> 400 Bad Request');
  console.log('   ✓ POST /api/batch-download (Empty items validation) -> 400 Bad Request');
  console.log('   ✓ POST /api/download (Empty payload validation) -> 400 Bad Request');
  console.log('   ✓ POST /api/download (tối đa 30 luồng) -> 201 Created');
  console.log('   ✓ DELETE /api/history (Xóa toàn bộ lịch sử) -> 200 OK');
}
