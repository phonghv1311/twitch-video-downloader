/**
 * tests/task-manager.test.js
 * Kiểm thử TaskManager (ghi đĩa an toàn, đọc metadata, quản lý lịch sử)
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { TaskManager } = require('../lib/task-manager');

console.log('🧪 Bắt đầu kiểm thử lib/task-manager.js...');

async function runTests() {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitch-manager-test-'));
  const tm = new TaskManager({ outputsDir: testDir });

  // 1. Tạo tác vụ mới
  const meta = await tm.createTask({
    type: 'vod',
    title: 'Test Stream Video',
    broadcaster: 'ProGamer',
    duration: 3600,
    format: 'mp4',
    qualityLabel: '1080p60'
  });

  assert.ok(meta.id.startsWith('twitch_'));
  assert.strictEqual(meta.title, 'Test Stream Video');
  assert.ok(meta.status === 'queued' || meta.status === 'downloading');

  // 2. Đọc metadata
  const readBack = await tm.readMetadata(meta.id);
  assert.ok(readBack);
  assert.strictEqual(readBack.broadcaster, 'ProGamer');

  // 3. Ghi cập nhật metadata
  readBack.percent = 50;
  readBack.status = 'downloading';
  await tm.writeMetadata(meta.id, readBack);

  const updated = await tm.readMetadata(meta.id);
  assert.strictEqual(updated.percent, 50);

  // 4. Lấy lịch sử
  const history = await tm.getTaskHistory();
  assert.ok(history.length >= 1);
  assert.strictEqual(history[0].id, meta.id);

  // 5. Xóa tác vụ đơn lẻ
  await tm.deleteTask(meta.id);
  const deletedCheck = await tm.readMetadata(meta.id);
  assert.strictEqual(deletedCheck, null);

  // 6. Kiểm thử xóa toàn bộ lịch sử (clearAllHistory)
  await tm.createTask({ type: 'vod', title: 'Task 1' });
  await tm.createTask({ type: 'clip', title: 'Task 2' });
  const histBefore = await tm.getTaskHistory();
  assert.strictEqual(histBefore.length, 2);

  const clearResult = await tm.clearAllHistory();
  assert.strictEqual(clearResult.success, true);
  const histAfter = await tm.getTaskHistory();
  assert.strictEqual(histAfter.length, 0);

  // Đổi thư mục không làm đổi đích của các tác vụ đã xếp hàng.
  const storageTask = await tm.createTask({ type: 'clip', sourceId: 'SavedClip' });
  const changedDir = path.join(testDir, 'new-storage');
  await assert.rejects(() => tm.setDownloadDirectory('relative-folder'));
  await tm.setDownloadDirectory(changedDir);
  assert.strictEqual(storageTask.outputDir, testDir);
  assert.strictEqual((await tm.createTask({ type: 'vod' })).outputDir, changedDir);
  assert.strictEqual(new TaskManager({ outputsDir: testDir }).outputsDir, changedDir);
  assert.strictEqual(tm.tasksDir, path.join(testDir, '.tasks'));

  // Danh sách video đã tải tồn tại độc lập với lịch sử tác vụ và thư mục lưu.
  storageTask.status = 'completed';
  await tm.writeMetadata(storageTask.id, storageTask);
  await tm.deleteTask(storageTask.id);
  assert.strictEqual((await tm.getDownloadedVideos())[0].sourceId, 'SavedClip');
  await tm.clearAllHistory();
  const restarted = new TaskManager({ outputsDir: testDir });
  assert.strictEqual(restarted.outputsDir, changedDir);
  assert.strictEqual((await restarted.getDownloadedVideos())[0].sourceId, 'SavedClip');

  // Tải Clip qua HTTP thật: đo thời gian từ lúc chạy và lưu đúng thư mục.
  const fixture = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': 10 });
    res.end('0123456789');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const completedTask = await restarted.createTask({
      type: 'clip', sourceId: 'TimingFixture', title: 'Synthetic timing fixture',
      fastExport: true, downloadUrl: `http://127.0.0.1:${fixture.address().port}/clip.mp4`
    });
    await restarted.creationTail;
    await restarted.downloadTail;
    assert.strictEqual(completedTask.status, 'completed');
    assert.ok(completedTask.startedAt >= completedTask.createdAt);
    assert.ok(completedTask.completedAt >= completedTask.startedAt);
    assert.ok(completedTask.elapsedSeconds >= 0);
    assert.strictEqual(fs.readFileSync(completedTask.finalFilePath, 'utf8'), '0123456789');
    assert.strictEqual(path.dirname(completedTask.finalFilePath), changedDir);
    assert.strictEqual(completedTask.fileUrl, `/api/tasks/${completedTask.id}/file`);
  } finally {
    await new Promise(resolve => fixture.close(resolve));
  }

  // Dọn dẹp thư mục test
  if (fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }

  console.log('✅ Toàn bộ bài kiểm thử lib/task-manager.js đã PASS thành công!');
}

runTests().catch(err => {
  console.error('❌ Thất bại:', err);
  process.exit(1);
});
