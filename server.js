/**
 * server.js
 * Twitch Video & Clip Downloader Web Application Server
 * Built with native Node.js (Zero external npm dependencies)
 * Tích hợp Tìm kiếm/Lọc Category & Views, Tải hàng loạt vào 1 Folder,
 * Xuất chuẩn CapCut 16:9 (1080p & 2K).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const {
  parseTwitchUrl,
  getClipInfo,
  getVodInfo,
  getChannelLatestVod,
  searchTwitchVideosAndClips,
  POPULAR_CATEGORIES,
  GAME_CATEGORIES,
  COUNTRY_OPTIONS
} = require('./lib/twitch');
const { checkFfmpegInstalled } = require('./lib/ffmpeg');
const { globalTaskManager, DEFAULT_DOWNLOAD_DIR } = require('./lib/task-manager');

const INITIAL_PORT = parseInt(process.env.PORT || '3080', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');

function twitchSource(item) {
  let target = item;
  if (typeof item === 'string') {
    try { target = parseTwitchUrl(item); }
    catch { return null; }
  }
  const id = target?.type === 'channel' ? target.broadcasterLogin || target.login || target.id : target?.slug || target?.id;
  if (typeof id !== 'string') return null;
  if (target.type === 'vod' && /^\d+$/.test(id)) return { type: 'vod', id };
  if (target.type === 'clip' && /^[\w-]+$/.test(id)) return { type: 'clip', id };
  if (target.type === 'channel' && /^\w+$/.test(id)) return { type: 'channel', id };
  return null;
}

async function resolveTwitchSource(source, resolution) {
  if (!source) throw new Error('Video Twitch không hợp lệ.');
  const info = source.type === 'clip' ? await getClipInfo(source.id)
    : source.type === 'channel' ? await getChannelLatestVod(source.id) : await getVodInfo(source.id);
  const chosen = info.qualities?.find(quality => quality.id === resolution) || info.qualities?.[0];
  if (!chosen?.url) throw new Error('Không tìm thấy URL tải video.');
  return {
    type: info.type, sourceId: info.slug || info.id, title: info.title, broadcaster: info.broadcaster,
    game: info.game, thumbnailUrl: info.thumbnailUrl, duration: info.durationSeconds, quality: chosen.label,
    twitchSource: twitchSource({ type: info.type, id: info.slug || info.id }) || source,
    [info.type === 'clip' ? 'downloadUrl' : 'subM3u8Url']: chosen.url
  };
}

function safeRelativePath(root, relative) {
  const parts = relative.split(/[\\/]/);
  if (parts.some(part => !part || part.startsWith('.') || part.includes(':') || part.includes('\0'))) return null;
  const resolved = path.resolve(root, ...parts);
  const relation = path.relative(root, resolved);
  return relation && !relation.startsWith('..') && !path.isAbsolute(relation) ? resolved : null;
}

async function storageWritable() {
  let directory = globalTaskManager.outputsDir;
  for (;;) {
    try {
      if (!(await fs.promises.stat(directory)).isDirectory()) return false;
      await fs.promises.access(directory, fs.constants.W_OK);
      return true;
    } catch (error) {
      const parent = path.dirname(directory);
      if (error.code !== 'ENOENT' || parent === directory) return false;
      directory = parent;
    }
  }
}

const taskIdPattern = /^[\w-]+$/;

function legacyMediaKey({ type, title, broadcaster, thumbnailUrl }, duration) {
  if (!title || !broadcaster || !thumbnailUrl) return null;
  const thumbnail = thumbnailUrl.split('?')[0].replace(/-\d+x\d+(?=\.[a-z]+$)/i, '');
  return JSON.stringify([type, title, broadcaster, duration, thumbnail]);
}

// Khởi chạy dọn dẹp các file cũ hơn 24 giờ
globalTaskManager.cleanOldTasks().catch(() => {});

// MIME types for static files
const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.ts': 'video/mp2t',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.txt': 'text/plain; charset=UTF-8'
};

function sendJSON(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=UTF-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With'
  });
  res.end(body);
}

function readJSONBody(req, maxSize = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > maxSize) {
        req.destroy();
        reject(new Error('Payload quá lớn (Tối đa 5MB)'));
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (e) {
        reject(new Error('JSON Payload không hợp lệ'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(req, res, filePath) {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=UTF-8' });
      return res.end('404 Not Found');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const totalSize = stats.size;
    const rangeHeader = req.headers.range;

    const sendFile = options => {
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(filePath, options);
      stream.once('error', error => res.destroy(error));
      res.once('close', () => stream.destroy());
      stream.pipe(res);
    };

    if (rangeHeader) {
      const range = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
      const start = range?.[1] ? Number(range[1]) : Math.max(0, totalSize - Number(range?.[2]));
      const end = range?.[1] && range[2] ? Math.min(Number(range[2]), totalSize - 1) : totalSize - 1;

      if (!range || (!range[1] && !range[2]) || start >= totalSize || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        return res.end();
      }

      const chunkSize = (end - start) + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType,
        'Access-Control-Allow-Origin': '*'
      });
      sendFile({ start, end });
    } else {
      const isDownload = req.url.includes('download=1');
      const fileName = path.basename(filePath);
      const headers = {
        'Content-Length': totalSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*'
      };

      if (isDownload) {
        headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(fileName)}"`;
      }

      res.writeHead(200, headers);
      sendFile();
    }
  });
}

async function requestHandler(req, res) {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let pathname;
  try { pathname = decodeURIComponent(parsedUrl.pathname); }
  catch { return sendJSON(res, 400, { error: 'Đường dẫn không hợp lệ.' }); }

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    return res.end();
  }

  // 1. Phục vụ trang chủ Web UI
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    const indexPath = path.join(PUBLIC_DIR, 'index.html');
    return serveStaticFile(req, res, indexPath);
  }

  // 2. API: Lấy thông tin hệ thống (FFmpeg status, Port, Uptime, Categories)
  if (req.method === 'GET' && pathname === '/api/system') {
    const ffmpegStatus = checkFfmpegInstalled();
    return sendJSON(res, 200, {
      status: 'ok',
      ffmpeg: ffmpegStatus,
      port: INITIAL_PORT,
      downloadDir: globalTaskManager.outputsDir,
      storageAvailable: await storageWritable(),
      popularCategories: POPULAR_CATEGORIES,
      gameCategories: GAME_CATEGORIES,
      countryOptions: COUNTRY_OPTIONS,
      uptime: process.uptime()
    });
  }

  if (req.method === 'POST' && pathname === '/api/storage') {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
      return sendJSON(res, 403, { error: 'Chỉ được đổi thư mục từ ứng dụng này.' });
    }
    if (!req.headers['content-type']?.startsWith('application/json')) {
      return sendJSON(res, 415, { error: 'Yêu cầu JSON không hợp lệ.' });
    }
    try {
      const { downloadDir } = await readJSONBody(req);
      return sendJSON(res, 200, { success: true, downloadDir: await globalTaskManager.setDownloadDirectory(downloadDir) });
    } catch (error) {
      return sendJSON(res, 400, { error: error.message });
    }
  }

  // 3. YÊU CẦU 1: API Tìm kiếm & Lọc video/clip theo Category, Streamer, Thời lượng (< hoặc > X giờ), Lượt xem
  if (req.method === 'POST' && pathname === '/api/search') {
    try {
      const body = await readJSONBody(req);
      const history = await globalTaskManager.getTaskHistory();
      const downloadedIds = new Set();
      const legacyDownloads = new Set();
      const downloaded = [...await globalTaskManager.getDownloadedVideos(), ...history.filter(task => task.status === 'completed')];
      for (const task of downloaded) {
        if (task.sourceId) {
          downloadedIds.add(`${task.type}:${task.sourceId}`);
        } else {
          const key = legacyMediaKey(task, task.duration);
          if (key) legacyDownloads.add(key);
        }
      }
      const searchResult = await searchTwitchVideosAndClips(body, item =>
        !downloadedIds.has(`${item.type}:${item.id}`) &&
        !legacyDownloads.has(legacyMediaKey(item, item.durationSeconds))
      );
      return sendJSON(res, 200, { success: true, ...searchResult });
    } catch (err) {
      console.error('[API /api/search Error]', err);
      return sendJSON(res, err.code === 'TWITCH_SERVICE_UNAVAILABLE' ? 503 : 500, { error: err.message });
    }
  }

  // 4. API: Trích xuất thông tin video Twitch (VOD hoặc Clip)
  if (req.method === 'POST' && pathname === '/api/info') {
    try {
      const body = await readJSONBody(req);
      const urlInput = body.url;
      if (!urlInput) {
        return sendJSON(res, 400, { error: 'Vui lòng cung cấp link video Twitch (url).' });
      }

      const parsedTarget = parseTwitchUrl(urlInput);

      if (parsedTarget.type === 'clip') {
        const clipInfo = await getClipInfo(parsedTarget.slug);
        return sendJSON(res, 200, { success: true, ...clipInfo });
      } else if (parsedTarget.type === 'vod') {
        const vodInfo = await getVodInfo(parsedTarget.id);
        return sendJSON(res, 200, { success: true, ...vodInfo });
      } else if (parsedTarget.type === 'channel' || parsedTarget.type === 'live') {
        // Tải video đã live (Past Broadcast) gần nhất của kênh
        const vodInfo = await getChannelLatestVod(parsedTarget.login);
        return sendJSON(res, 200, { success: true, ...vodInfo });
      } else {
        return sendJSON(res, 400, {
          error: `Đường dẫn Twitch không hợp lệ.`
        });
      }
    } catch (err) {
      console.error('[API /api/info Error]', err);
      return sendJSON(res, 400, { error: err.message });
    }
  }

  // 5. API: Khởi chạy tác vụ tải video đơn lẻ
  if (req.method === 'POST' && pathname === '/api/download') {
    try {
      const body = await readJSONBody(req);
      if (!body.type || (!body.downloadUrl && !body.subM3u8Url)) {
        return sendJSON(res, 400, { error: 'Tham số tải không hợp lệ. Cần có type và URL tải.' });
      }

      const task = await globalTaskManager.createTask({
        type: body.type,
        sourceId: body.sourceId,
        twitchSource: twitchSource({ type: body.type, id: body.sourceId }),
        title: body.title,
        broadcaster: body.broadcaster,
        game: body.game,
        thumbnailUrl: body.thumbnailUrl,
        duration: body.duration,
        format: body.format || 'mp4',
        resolution: body.resolution || '1080p', // 1080p hoặc 2k
        videoEdit: body.videoEdit || (body.fastExport === true ? null : {}),
        fastExport: body.fastExport,
        qualityLabel: body.qualityLabel,
        targetFolder: body.targetFolder || '',   // Thư mục gom nhóm
        downloadUrl: body.downloadUrl,
        subM3u8Url: body.subM3u8Url,
        concurrency: body.concurrency
      });

      return sendJSON(res, 201, { success: true, taskId: task.id, metadata: task });
    } catch (err) {
      console.error('[API /api/download Error]', err);
      return sendJSON(res, 500, { error: err.message });
    }
  }

  // 6. YÊU CẦU 2: API Tải hàng loạt nhiều video vào 1 folder chung
  if (req.method === 'POST' && pathname === '/api/batch-download') {
    try {
      const body = await readJSONBody(req);
      const { items = [], targetFolder = 'CapCut_Batch', resolution = '1080p', format = 'mp4' } = body;

      if (!Array.isArray(items) || items.length === 0) {
        return sendJSON(res, 400, { error: 'Danh sách video tải hàng loạt rỗng.' });
      }

      const queuedItems = items.map(item => {
        const source = twitchSource(item);
        return {
          type: source?.type === 'channel' ? 'vod' : source?.type || item?.type,
          title: typeof item === 'string' ? item : item?.title,
          thumbnailUrl: item?.thumbnailUrl,
          twitchSource: source || undefined,
          resolveSource: () => resolveTwitchSource(source, resolution)
        };
      });

      const batchResult = await globalTaskManager.createBatchTasks({
        items: queuedItems,
        targetFolder,
        resolution,
        format,
        videoEdit: body.videoEdit || (body.fastExport === true ? null : {}),
        fastExport: body.fastExport,
        concurrency: body.concurrency
      });

      return sendJSON(res, 201, batchResult);
    } catch (err) {
      console.error('[API /api/batch-download Error]', err);
      return sendJSON(res, 500, { error: err.message });
    }
  }

  const retryMatch = /^\/api\/tasks\/([\w-]+)\/retry$/.exec(pathname);
  if (req.method === 'POST' && retryMatch) {
    const previous = await globalTaskManager.readMetadata(retryMatch[1]);
    if (!previous) return sendJSON(res, 404, { error: 'Không tìm thấy tác vụ.' });
    const source = twitchSource(previous.twitchSource || { type: previous.type, id: previous.sourceId });
    if (!source || !['failed', 'cancelled'].includes(previous.status)) {
      return sendJSON(res, 409, { error: 'Tác vụ này chưa thể tải lại.' });
    }
    try {
      const { type, title, broadcaster, game, thumbnailUrl, duration, format, resolution, videoEdit,
        fastExport, targetFolder, concurrency } = previous;
      const task = await globalTaskManager.createTask({
        type, title, broadcaster, game, thumbnailUrl, duration, format, resolution, videoEdit,
        fastExport, targetFolder, concurrency, twitchSource: source,
        resolveSource: () => resolveTwitchSource(source, resolution)
      });
      return sendJSON(res, 201, { success: true, taskId: task.id, metadata: task });
    } catch (error) {
      return sendJSON(res, 500, { error: error.message });
    }
  }

  const fileMatch = /^\/api\/tasks\/([\w-]+)\/file$/.exec(pathname);
  if (fileMatch && ['GET', 'HEAD'].includes(req.method)) {
    const task = await globalTaskManager.readMetadata(fileMatch[1]);
    if (!task || task.status !== 'completed' || !task.finalFilePath) {
      return sendJSON(res, 404, { error: 'Không tìm thấy video đã tải.' });
    }
    return serveStaticFile(req, res, task.finalFilePath);
  }

  // 7. API: Server-Sent Events (SSE) theo dõi tiến trình thời gian thực
  if (req.method === 'GET' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/events')) {
    const match = pathname.match(/^\/api\/tasks\/([\w-]+)\/events$/);
    if (!match) return sendJSON(res, 400, { error: 'Đường dẫn tác vụ không hợp lệ' });

    const taskId = match[1];

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=UTF-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });

    globalTaskManager.addSSEClient(taskId, res);

    const heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (e) { clearInterval(heartbeat); }
    }, 15000);

    req.on('close', () => clearInterval(heartbeat));
    return;
  }

  // 8. API: Lấy trạng thái tác vụ qua Polling
  if (req.method === 'GET' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/status')) {
    const match = pathname.match(/^\/api\/tasks\/([\w-]+)\/status$/);
    if (!match) return sendJSON(res, 400, { error: 'TaskId không hợp lệ' });

    const taskId = match[1];
    const meta = await globalTaskManager.readMetadata(taskId);
    if (!meta) return sendJSON(res, 404, { error: 'Không tìm thấy tác vụ' });

    return sendJSON(res, 200, meta);
  }

  // 9. API: Hủy tác vụ
  if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/cancel')) {
    const match = pathname.match(/^\/api\/tasks\/([\w-]+)\/cancel$/);
    if (!match) return sendJSON(res, 400, { error: 'TaskId không hợp lệ' });

    const taskId = match[1];
    const meta = await globalTaskManager.cancelTask(taskId);
    return sendJSON(res, 200, { success: true, metadata: meta });
  }

  if (req.method === 'POST' && pathname === '/api/queue') {
    try {
      const { paused } = await readJSONBody(req);
      if (typeof paused !== 'boolean') return sendJSON(res, 400, { error: 'Trạng thái hàng chờ không hợp lệ.' });
      return sendJSON(res, 200, { paused: globalTaskManager.setQueuePaused(paused) });
    } catch (error) {
      return sendJSON(res, 400, { error: error.message });
    }
  }

  // 10. API: Lấy danh sách lịch sử tải
  if (req.method === 'GET' && pathname === '/api/history') {
    const list = await globalTaskManager.getTaskHistory();
    res.setHeader('X-Queue-Paused', String(globalTaskManager.queuePaused));
    return sendJSON(res, 200, list.map(task => ({
      ...task,
      retryable: ['failed', 'cancelled'].includes(task.status)
        && Boolean(twitchSource(task.twitchSource || { type: task.type, id: task.sourceId }))
    })));
  }

  // 11. API: Xóa toàn bộ lịch sử tải
  if ((req.method === 'DELETE' && (pathname === '/api/history' || pathname === '/api/history/clear')) ||
      (req.method === 'POST' && pathname === '/api/history/clear')) {
    const result = await globalTaskManager.clearAllHistory();
    return sendJSON(res, 200, result);
  }

  // 12. API: Xóa một tác vụ khỏi lịch sử & đĩa cứng
  if (req.method === 'DELETE' && pathname.startsWith('/api/history/')) {
    const taskId = pathname.replace('/api/history/', '').trim();
    if (!taskIdPattern.test(taskId)) return sendJSON(res, 400, { error: 'TaskId không hợp lệ.' });

    await globalTaskManager.deleteTask(taskId);
    return sendJSON(res, 200, { success: true });
  }

  if (pathname.startsWith('/downloads/')) {
    const relPath = pathname.replace(/^\/downloads\//, '');
    const downloadFilePath = safeRelativePath(DEFAULT_DOWNLOAD_DIR, relPath);
    if (downloadFilePath && fs.existsSync(downloadFilePath) && fs.statSync(downloadFilePath).isFile()) {
      return serveStaticFile(req, res, downloadFilePath);
    }
  }

  // 13. Phục vụ file đầu ra tĩnh (/outputs/... hoặc /public/...)
  if (pathname.startsWith('/outputs/')) {
    const relPath = pathname.replace(/^\/outputs\//, '');
    const downloadFilePath = safeRelativePath(DEFAULT_DOWNLOAD_DIR, relPath);
    if (downloadFilePath && fs.existsSync(downloadFilePath) && fs.statSync(downloadFilePath).isFile()) {
      return serveStaticFile(req, res, downloadFilePath);
    }
    // Kiểm tra trong thư mục tasks tạm
    const taskFilePath = safeRelativePath(globalTaskManager.tasksDir, relPath.replace(/^tasks\//, ''));
    if (taskFilePath && fs.existsSync(taskFilePath) && fs.statSync(taskFilePath).isFile()) {
      return serveStaticFile(req, res, taskFilePath);
    }
  }

  const publicFilePath = safeRelativePath(PUBLIC_DIR, pathname.replace(/^\/(?:public\/)?/, ''));
  if (publicFilePath && fs.existsSync(publicFilePath) && fs.statSync(publicFilePath).isFile()) {
    return serveStaticFile(req, res, publicFilePath);
  }

  // 404 Not Found
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=UTF-8' });
  res.end('404 Không tìm thấy trang yêu cầu');
}

function startServer(port = INITIAL_PORT, maxAttempts = 10, options = {}) {
  const server = http.createServer(requestHandler);

  server.listen(port, options.host, () => {
    const actualPort = server.address().port;
    const url = `http://${options.host || 'localhost'}:${actualPort}`;
    console.log('');
    console.log('===============================================================');
    console.log(`🚀 Twitch Video Downloader Studio đang chạy tại:`);
    console.log(`   👉 ${url}`);
    console.log('===============================================================');
    console.log('✨ Sẵn sàng phân tích, tìm kiếm và tải video Twitch chuẩn CapCut.');
    console.log('');
    options.onListening?.(url);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && maxAttempts > 0) {
      console.log(`⚠️  Cổng ${port} đang bận, đang chuyển sang cổng ${port + 1}...`);
      startServer(port + 1, maxAttempts - 1, options);
    } else {
      console.error('❌ Lỗi khởi động máy chủ:', err.message);
      process.exit(1);
    }
  });
  return server;
}

if (require.main === module) startServer();
module.exports = { startServer };
