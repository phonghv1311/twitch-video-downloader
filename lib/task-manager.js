/**
 * lib/task-manager.js
 * Quản lý vòng đời tác vụ tải video (VOD & Clip), phát tiến trình thời gian thực qua Server-Sent Events (SSE),
 * hỗ trợ tải hàng loạt vào 1 thư mục chung (Batch Folder), xuất chuẩn CapCut (1080p / 2K) và dọn dẹp ổ đĩa.
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter, once } = require('events');
const { downloadFileWithRetry } = require('./network');
const { HlsDownloader, normalizeDownloadConcurrency } = require('./hls-downloader');
const { convertClipFile, editVideo } = require('./ffmpeg');
const { parseSubPlaylistSegments } = require('./twitch');

const DEFAULT_DOWNLOAD_DIR = process.env.TWITCH_DOWNLOAD_DIR
  ? path.resolve(process.env.TWITCH_DOWNLOAD_DIR)
  : process.platform === 'win32' ? 'F:\\Video donwload' : path.join(__dirname, '..', 'public', 'outputs');

function sanitizeFileName(title, defaultName = 'twitch_video') {
  if (!title || typeof title !== 'string') return defaultName;
  const cleaned = title
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    // Loại bỏ emoji và ký tự điều khiển để tránh lỗi command line và filesystem trên Windows
    .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F1E0}-\u{1F1FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE00}-\u{FE0F}\u{1F900}-\u{1F9FF}\u{1FA70}-\u{1FAFF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, 70);

  return cleaned || defaultName;
}

function normalizeOutputFolder(folder) {
  const name = (typeof folder === 'string' ? folder : '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().replace(/[. ]+$/, '');
  return /^(?:\.|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/i.test(name) ? `_${name}` : name;
}

function normalizeVideoEdit(options) {
  if (!options) return null;
  return {
    encoder: ['auto', 'nvidia', 'cpu'].includes(options.encoder) ? options.encoder : 'auto',
    secondsMode: ['all', 'even', 'odd'].includes(options.secondsMode) ? options.secondsMode : 'all',
    shuffle: ['off', 'random', '3', '5', '20', '40', '60'].includes(options.shuffle) ? options.shuffle : 'random'
  };
}

class TaskManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.outputsDir = options.outputsDir || DEFAULT_DOWNLOAD_DIR;
    this.tasksDir = options.tasksDir || path.join(this.outputsDir, '.tasks');
    this.storageSettingsPath = path.join(this.tasksDir, 'storage.json');
    this.downloadRegistryPath = path.join(this.tasksDir, 'downloaded.json');
    this.registryTail = Promise.resolve();
    try {
      const settings = JSON.parse(fs.readFileSync(this.storageSettingsPath, 'utf8'));
      if (path.isAbsolute(settings.downloadDir)) this.outputsDir = settings.downloadDir;
    } catch {}
    this.activeTasks = new Map();
    this.downloadTail = Promise.resolve();
    this.queuePaused = false;
    this.creationTail = Promise.resolve();
    this.outputSequences = new Map();
    this.sseClients = new Map();  // taskId -> Set<res>
    this.metaCache = new Map();   // taskId -> in-memory metadata
    this.writeQueues = new Map(); // taskId -> Promise chain để serialize ghi đĩa an toàn trên Windows

  }

  getTaskDir(taskId) {
    return path.join(this.tasksDir, taskId);
  }

  async setDownloadDirectory(directory) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory.trim()) || directory.includes('\0')) {
      throw new Error('Vui lòng nhập đường dẫn thư mục tuyệt đối trên máy chủ.');
    }
    const resolved = path.resolve(directory.trim());
    return this.serializeCreation(async () => {
      await fs.promises.mkdir(resolved, { recursive: true });
      await fs.promises.access(resolved, fs.constants.W_OK);
      await fs.promises.mkdir(this.tasksDir, { recursive: true });
      const temporary = `${this.storageSettingsPath}.tmp`;
      await fs.promises.writeFile(temporary, JSON.stringify({ downloadDir: resolved }));
      await fs.promises.rename(temporary, this.storageSettingsPath);
      this.outputsDir = resolved;
      return resolved;
    });
  }

  async getDownloadedVideos() {
    try {
      return JSON.parse(await fs.promises.readFile(this.downloadRegistryPath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async rememberDownloads(tasks) {
    const completed = tasks.filter(task => task.status === 'completed');
    if (!completed.length) return;
    const write = this.registryTail.then(async () => {
      const records = new Map((await this.getDownloadedVideos()).map(record => [JSON.stringify(record), record]));
      for (const task of completed) {
        const { type, sourceId, title, broadcaster, thumbnailUrl, duration } = task;
        const record = { type, sourceId, title, broadcaster, thumbnailUrl, duration };
        records.set(JSON.stringify(record), record);
      }
      await fs.promises.mkdir(this.tasksDir, { recursive: true });
      const temporary = `${this.downloadRegistryPath}.tmp`;
      await fs.promises.writeFile(temporary, JSON.stringify([...records.values()]));
      await fs.promises.rename(temporary, this.downloadRegistryPath);
    });
    this.registryTail = write.catch(() => {});
    return write;
  }

  getMetadataPath(taskId) {
    return path.join(this.getTaskDir(taskId), 'metadata.json');
  }

  async readMetadata(taskId) {
    if (!taskId) return null;
    if (this.metaCache.has(taskId)) {
      return this.metaCache.get(taskId);
    }

    const metaPath = this.getMetadataPath(taskId);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (!fs.existsSync(metaPath)) return null;
        const raw = await fs.promises.readFile(metaPath, 'utf8');
        if (raw && raw.trim()) {
          const parsed = JSON.parse(raw);
          this.metaCache.set(taskId, parsed);
          return parsed;
        }
      } catch (e) {
        await new Promise(r => setTimeout(r, 60));
      }
    }
    return null;
  }

  async writeMetadata(taskId, metadata) {
    if (!taskId || !metadata) return;
    if (!this.metaCache.has(taskId) && metadata.isDeleted) return;

    try {
      metadata.updatedAt = Date.now();
      this.metaCache.set(taskId, metadata);

      const prevWrite = this.writeQueues.get(taskId) || Promise.resolve();
      const currentWrite = prevWrite.then(async () => {
        try {
          if (metadata.isDeleted) return;
          const taskDir = this.getTaskDir(taskId);
          if (!fs.existsSync(taskDir)) {
            await fs.promises.mkdir(taskDir, { recursive: true });
          }

          const metaPath = this.getMetadataPath(taskId);
          const tmpPath = `${metaPath}.${Date.now()}_${Math.random().toString(36).substring(2, 6)}.tmp`;
          const jsonStr = JSON.stringify(metadata, null, 2);

          await fs.promises.writeFile(tmpPath, jsonStr, 'utf8');
          try {
            await fs.promises.rename(tmpPath, metaPath);
          } catch (renameErr) {
            await fs.promises.writeFile(metaPath, jsonStr, 'utf8');
            try { await fs.promises.unlink(tmpPath); } catch (e) {}
          }
        } catch (e) {
          console.warn(`[TaskManager] Lỗi khi ghi metadata cho ${taskId}:`, e.message);
        }
      });

      this.writeQueues.set(taskId, currentWrite);
      return currentWrite;
    } catch (err) {
      console.warn(`[TaskManager] Lỗi writeMetadata cho ${taskId}:`, err.message);
    }
  }

  addSSEClient(taskId, res) {
    if (!this.sseClients.has(taskId)) {
      this.sseClients.set(taskId, new Set());
    }
    this.sseClients.get(taskId).add(res);

    const meta = this.metaCache.get(taskId);
    if (meta) {
      this.sendSSE(res, 'init', meta);
    }

    res.on('close', () => {
      const set = this.sseClients.get(taskId);
      if (set) {
        set.delete(res);
        if (set.size === 0) this.sseClients.delete(taskId);
      }
    });
  }

  sendSSE(res, eventName, data) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (e) {}
  }

  broadcastSSE(taskId, eventName, data) {
    const clients = this.sseClients.get(taskId);
    if (!clients || clients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch (e) {
        clients.delete(res);
      }
    }
  }

  /**
   * Tạo tác vụ tải mới
   * Hỗ trợ lưu trữ vào thư mục gom nhóm (targetFolder) & độ phân giải chuẩn CapCut (1080p / 2K)
   */
  async createTask(params) {
    return this.serializeCreation(async () => {
      const task = await this.prepareTask(params);
      this.scheduleTask(task, params);
      return task;
    });
  }

  serializeCreation(create) {
    const creation = this.creationTail.then(create);
    this.creationTail = creation.catch(() => {});
    return creation;
  }

  async prepareTask(params) {
    const taskId = `twitch_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const ext = params.format || 'mp4';
    if (!/^[a-z0-9]+$/i.test(ext)) throw new Error('Định dạng file không hợp lệ.');
    const targetFolder = normalizeOutputFolder(params.targetFolder);
    const finalDir = path.resolve(this.outputsDir, targetFolder);
    let sequence = this.outputSequences.get(finalDir.toLowerCase());
    if (sequence === undefined) {
      await fs.promises.mkdir(finalDir, { recursive: true });
      await fs.promises.mkdir(this.tasksDir, { recursive: true });
      sequence = 0;
      for (const filename of await fs.promises.readdir(finalDir)) {
        const match = /^video (\d+)\.[a-z0-9]+$/i.exec(filename);
        if (match) sequence = Math.max(sequence, Number(match[1]));
      }
    }
    this.outputSequences.set(finalDir.toLowerCase(), ++sequence);
    const outputFileName = `video ${sequence}.${ext}`;

    // Độ phân giải (Yêu cầu 4: chỉ có 1080p và 2k)
    const resolution = (params.resolution === '2k' || params.qualityLabel?.includes('2K')) ? '2k' : '1080p';

    const fileUrl = targetFolder
      ? `/downloads/${encodeURIComponent(targetFolder)}/${encodeURIComponent(outputFileName)}`
      : `/downloads/${encodeURIComponent(outputFileName)}`;

    const metadata = {
      id: taskId,
      type: params.type || 'vod',
      sourceId: typeof params.sourceId === 'string' ? params.sourceId : undefined,
      twitchSource: params.twitchSource,
      title: params.title || 'Twitch Media',
      broadcaster: params.broadcaster || '',
      game: params.game || '',
      thumbnailUrl: params.thumbnailUrl || '',
      duration: params.duration || 0,
      quality: params.qualityLabel || (resolution === '2k' ? '2K QHD (1440p)' : '1080p Full HD'),
      resolution,
      fastExport: params.fastExport === true,
      videoEdit: normalizeVideoEdit(params.videoEdit),
      format: ext,
      targetFolder,
      outputDir: this.outputsDir,
      concurrency: params.type === 'clip' ? 1 : normalizeDownloadConcurrency(params.concurrency),
      status: 'queued',
      percent: 0,
      downloadedBytes: 0,
      downloadedMB: '0.00',
      speedMBs: '0.00',
      etaSeconds: 0,
      currentSegment: 0,
      totalSegments: 0,
      finalFileName: outputFileName,
      fileUrl,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      logs: [`[${new Date().toLocaleTimeString()}] Tác vụ đã được khởi tạo thành công.`]
    };

    await this.writeMetadata(taskId, metadata);

    return metadata;
  }

  scheduleTask(metadata, params) {
    if (!params.downloadUrl && !params.subM3u8Url && !params.resolveSource) return;
    this.enqueueTask(metadata, params).catch(error => {
      console.error(`[TaskManager] Lỗi thực thi tác vụ ${metadata.id}:`, error);
    });
  }

  setQueuePaused(paused) {
    this.queuePaused = paused;
    if (!paused) this.emit('queue-resumed');
    return this.queuePaused;
  }

  async enqueueTask(metadata, params) {
    const abortController = new AbortController();
    this.activeTasks.set(metadata.id, { abortController, metadata });
    const previousDownload = this.downloadTail;
    let releaseDownload;
    this.downloadTail = new Promise(resolve => { releaseDownload = resolve; });
    try {
      await previousDownload;
      while (this.queuePaused && !abortController.signal.aborted) {
        await once(this, 'queue-resumed', { signal: abortController.signal });
      }
      if (abortController.signal.aborted) return;
      await this.startTaskExecution(metadata.id, params, metadata.finalFileName, abortController);
    } catch (error) {
      if (!abortController.signal.aborted) throw error;
    } finally {
      releaseDownload();
      this.activeTasks.delete(metadata.id);
    }
  }

  /**
   * Khởi chạy tải nhiều video vào 1 folder chung (Batch Download)
   */
  async createBatchTasks({ items = [], targetFolder = 'CapCut_Batch', resolution = '1080p', format = 'mp4', concurrency, videoEdit, fastExport }) {
    const sanitizedFolder = normalizeOutputFolder(targetFolder) || `CapCut_Batch_${Date.now()}`;
    const entries = items.map(item => ({ ...item, targetFolder: sanitizedFolder, resolution, format, concurrency, videoEdit, fastExport }));
    return this.serializeCreation(async () => {
      const tasks = [];
      for (const params of entries) tasks.push(await this.prepareTask(params));
      const queued = tasks.map(task => ({ ...task, logs: [...task.logs] }));
      tasks.forEach((task, index) => this.scheduleTask(task, entries[index]));
      return { success: true, targetFolder: sanitizedFolder, count: queued.length, tasks: queued };
    });
  }

  /**
   * Bắt đầu tải video (Xử lý Clip và VOD HLS)
   */
  async startTaskExecution(taskId, params, outputFileName, abortCtrl = new AbortController()) {
    const taskDir = path.join(this.getTaskDir(taskId), 'work');
    const metadata = await this.readMetadata(taskId);
    if (!metadata || metadata.isDeleted) return;

    const addLog = async (msg) => {
      if (metadata.isDeleted) return;
      const timeStr = new Date().toLocaleTimeString();
      const logLine = `[${timeStr}] ${msg}`;
      metadata.logs.push(logLine);
      if (metadata.logs.length > 80) metadata.logs.shift();
      await this.writeMetadata(taskId, metadata);
      this.broadcastSSE(taskId, 'log', { log: logLine, logs: metadata.logs });
    };

    try {
      abortCtrl.signal.throwIfAborted();
      await fs.promises.mkdir(taskDir, { recursive: true });
      abortCtrl.signal.throwIfAborted();
      metadata.status = 'downloading';
      metadata.startedAt = Date.now();
      await this.writeMetadata(taskId, metadata);
      this.broadcastSSE(taskId, 'status', metadata);

      if (params.resolveSource) {
        const source = await params.resolveSource();
        abortCtrl.signal.throwIfAborted();
        const { downloadUrl, subM3u8Url, ...details } = source;
        Object.assign(metadata, details, {
          concurrency: details.type === 'clip' ? 1 : normalizeDownloadConcurrency(params.concurrency)
        });
        params = { ...params, type: details.type, downloadUrl, subM3u8Url };
        await this.writeMetadata(taskId, metadata);
        this.broadcastSSE(taskId, 'status', metadata);
      }

      let finalFilePath = path.join(taskDir, outputFileName);
      const options = metadata.videoEdit;
      const videoEdit = options && ['mp4', 'mkv'].includes(metadata.format)
        && (metadata.resolution === '2k' || options.secondsMode !== 'all' || options.shuffle !== 'off') ? options : null;
      let duration = Number(metadata.duration);
      const downloadResolution = videoEdit ? '1080p' : metadata.resolution;
      const fastExport = metadata.fastExport && !videoEdit && downloadResolution === '1080p';
      const useOriginalClip = fastExport && metadata.format === 'mp4';

      if (params.type === 'clip') {
        await addLog(`Bắt đầu tải Clip: "${metadata.title}" [${metadata.resolution.toUpperCase()}]...`);
        const targetUrl = params.downloadUrl;
        if (!targetUrl) throw new Error('Không tìm thấy link tải trực tiếp cho Clip này.');

        const tempClipPath = path.join(taskDir, `raw_clip_${taskId}.mp4`);

        let lastUpdate = 0;
        let sampleStartedAt = Date.now();
        let previousBytes = 0;

        const clipBytes = await downloadFileWithRetry(
          targetUrl,
          tempClipPath,
          {
            signal: abortCtrl.signal,
            onRetry: () => {
              lastUpdate = 0;
              sampleStartedAt = Date.now();
              previousBytes = 0;
            },
            onProgress: (_chunk, received, total) => {
              if (metadata.isDeleted || abortCtrl.signal.aborted) return;
              const now = Date.now();
              if (now - lastUpdate < 250 && received !== total) return;
              const speedBytesPerSec = (received - previousBytes) * 1000 / Math.max(1, now - sampleStartedAt);
              previousBytes = received;
              sampleStartedAt = lastUpdate = now;
              const speedMBs = (speedBytesPerSec / (1024 * 1024)).toFixed(2);

              const percent = total > 0 ? Math.min(Math.round((received / total) * 100), 99) : 50;
              const remainingBytes = total > received ? (total - received) : 0;
              const etaSeconds = speedBytesPerSec > 0 ? Math.round(remainingBytes / speedBytesPerSec) : 0;

              metadata.percent = percent;
              metadata.downloadedBytes = received;
              metadata.downloadedMB = (received / (1024 * 1024)).toFixed(2);
              metadata.speedMBs = speedMBs;
              metadata.etaSeconds = etaSeconds;

              this.broadcastSSE(taskId, 'progress', {
                percent,
                downloadedBytes: received,
                downloadedMB: metadata.downloadedMB,
                speedMBs,
                etaSeconds
              });
            }
          },
          3
        );

        abortCtrl.signal.throwIfAborted();
        metadata.downloadedBytes = clipBytes;
        metadata.downloadedMB = (clipBytes / (1024 * 1024)).toFixed(2);

        if (useOriginalClip) {
          finalFilePath = tempClipPath;
        } else {
          metadata.status = 'remuxing';
          this.broadcastSSE(taskId, 'status', metadata);
          await convertClipFile({
            inputPath: tempClipPath,
            outputPath: finalFilePath,
            format: metadata.format,
            resolution: downloadResolution,
            onLog: addLog,
            signal: abortCtrl.signal
          });
          await fs.promises.unlink(tempClipPath).catch(() => {});
        }
      } else {
        await addLog(`Đang phân tích playlist phân đoạn HLS: "${metadata.title}" [${metadata.resolution.toUpperCase()}]...`);
        const subM3u8Url = params.subM3u8Url;
        if (!subM3u8Url) throw new Error('Không tìm thấy URL sub-playlist cho video này.');

        const parsed = await parseSubPlaylistSegments(subM3u8Url, { signal: abortCtrl.signal });
        abortCtrl.signal.throwIfAborted();
        duration = parsed.selectedDuration;
        const segments = parsed.selectedSegments;
        if (!segments?.length) {
          throw new Error('Không tìm thấy phân đoạn video nào để tải.');
        }

        metadata.totalSegments = segments.length;
        await addLog(`Tải ${segments.length} phân đoạn HLS.`);

        const downloader = new HlsDownloader({
          concurrency: metadata.concurrency,
          abortController: abortCtrl,
          taskDir,
          fastExport,
          onProgress: async (p) => {
            if (metadata.isDeleted || abortCtrl.signal.aborted) return;
            metadata.percent = p.percent;
            metadata.currentSegment = p.completedSegments;
            metadata.totalSegments = p.totalSegments;
            metadata.downloadedBytes = p.downloadedBytes;
            metadata.downloadedMB = p.downloadedMB;
            metadata.speedMBs = p.speedMBs;
            metadata.etaSeconds = p.etaSeconds;
            if (p.status) metadata.status = p.status;
            if (p.downloadStats) metadata.downloadStats = p.downloadStats;

            this.broadcastSSE(taskId, 'progress', p);
          },
          onLog: addLog
        });

        finalFilePath = await downloader.downloadSegments(
          segments,
          videoEdit ? 'mkv' : metadata.format,
          videoEdit ? 'edit-source.mkv' : outputFileName,
          downloadResolution,
          segments[0].initUrl || parsed.initUrl
        );
      }

      abortCtrl.signal.throwIfAborted();
      if (videoEdit) {
        metadata.status = 'editing';
        metadata.percent = 100;
        metadata.editPercent = 0;
        metadata.editStage = 'encoding';
        metadata.editStartedAt = Date.now();
        this.broadcastSSE(taskId, 'status', metadata);
        await addLog('Đang áp dụng tùy chọn xuất video.');
        finalFilePath = await editVideo({
          ...videoEdit,
          inputPath: finalFilePath,
          outputPath: path.join(taskDir, `edited.${metadata.format}`),
          duration,
          resolution: metadata.resolution,
          signal: abortCtrl.signal,
          onEncoder: async encoder => {
            metadata.encoderUsed = encoder;
            await addLog(encoder === 'nvidia' ? 'Mã hóa bằng GPU NVIDIA NVENC.' : 'Mã hóa bằng CPU (libx264).');
          },
          onProgress: ({ percent, stage }) => {
            if (metadata.isDeleted || abortCtrl.signal.aborted) return;
            metadata.editPercent = percent;
            metadata.editStage = stage;
            this.broadcastSSE(taskId, 'edit-progress', { percent, stage });
          }
        });
      }

      const outputDir = metadata.outputDir || this.outputsDir;
      const finalDir = path.join(outputDir, metadata.targetFolder || '');

      if (!fs.existsSync(finalDir)) {
        await fs.promises.mkdir(finalDir, { recursive: true });
      }

      const savedPath = path.join(finalDir, outputFileName);
      const { size } = await fs.promises.stat(finalFilePath);
      abortCtrl.signal.throwIfAborted();
      try {
        await fs.promises.link(finalFilePath, savedPath);
      } catch (error) {
        if (!['EXDEV', 'ENOSYS', 'ENOTSUP', 'EINVAL', 'EPERM'].includes(error.code)) throw error;
        await fs.promises.copyFile(finalFilePath, savedPath, fs.constants.COPYFILE_EXCL);
      }
      if (abortCtrl.signal.aborted) {
        await fs.promises.unlink(savedPath);
        abortCtrl.signal.throwIfAborted();
      }

      metadata.finalFilePath = savedPath;
      metadata.fileUrl = `/api/tasks/${taskId}/file`;
      metadata.status = 'completed';
      metadata.completedAt = Date.now();
      metadata.elapsedSeconds = (metadata.completedAt - metadata.startedAt) / 1000;
      if (videoEdit) metadata.editPercent = 100;
      metadata.percent = 100;
      metadata.speedMBs = '0.00';
      metadata.etaSeconds = 0;
      metadata.fileSizeBytes = size;
      metadata.fileSizeMB = (size / (1024 * 1024)).toFixed(2);
      await this.rememberDownloads([metadata]);
      try {
        await fs.promises.rm(taskDir, { recursive: true, force: true });
      } catch (error) {
        await addLog(`Không thể xóa cache: ${error.message}`);
      }
      await addLog(`Đã tải xong ${path.parse(outputFileName).name}.`);

      this.broadcastSSE(taskId, 'complete', metadata);
    } catch (err) {
      if (!metadata.isDeleted && metadata.status !== 'cancelled' && metadata.status !== 'paused') {
        metadata.status = 'failed';
        metadata.error = err.message;
        await addLog(`Tác vụ thất bại: ${err.message}`);
        this.broadcastSSE(taskId, 'error', { error: err.message, metadata });
      }
    }
  }

  async cancelTask(taskId) {
    const active = this.activeTasks.get(taskId);
    const metadata = await this.readMetadata(taskId);
    if (metadata && active && !['completed', 'failed', 'cancelled'].includes(metadata.status)) {
      metadata.status = 'cancelled';
      active.abortController.abort();
      metadata.logs.push(`[${new Date().toLocaleTimeString()}] Người dùng đã hủy tác vụ.`);
      await this.writeMetadata(taskId, metadata);
      this.broadcastSSE(taskId, 'status', metadata);
    }
    return metadata;
  }

  async getTaskHistory() {
    try {
      if (!fs.existsSync(this.tasksDir)) return [];
      const dirs = (await fs.promises.readdir(this.tasksDir, { withFileTypes: true }))
        .filter(entry => entry.isDirectory()).map(entry => entry.name);
      const list = [];

      for (const d of dirs) {
        const meta = await this.readMetadata(d);
        if (meta && !meta.isDeleted) {
          list.push(meta);
        }
      }

      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      return list;
    } catch (e) {
      console.warn('[TaskManager] Lỗi khi đọc lịch sử:', e.message);
      return [];
    }
  }

  async deleteTask(taskId) {
    const task = await this.readMetadata(taskId);
    if (task) await this.rememberDownloads([task]);
    const active = this.activeTasks.get(taskId);
    if (active && active.abortController) {
      active.abortController.abort();
    }
    this.activeTasks.delete(taskId);

    const cached = this.metaCache.get(taskId);
    if (cached) cached.isDeleted = true;
    await this.writeQueues.get(taskId);
    this.metaCache.delete(taskId);
    this.writeQueues.delete(taskId);

    const taskDir = this.getTaskDir(taskId);
    if (fs.existsSync(taskDir)) {
      await fs.promises.rm(taskDir, { recursive: true, force: true });
    }
    return { success: true };
  }

  /**
   * Xóa toàn bộ lịch sử tác vụ và dọn dẹp thư mục tác vụ
   */
  async clearAllHistory() {
    try {
      await this.rememberDownloads(await this.getTaskHistory());
      // Dừng và giải phóng tất cả các tác vụ đang hoạt động
      for (const [taskId, active] of this.activeTasks.entries()) {
        if (active && active.abortController) {
          active.metadata.isDeleted = true;
          try {
            active.abortController.abort();
          } catch (e) {}
        }
      }
      this.activeTasks.clear();
      for (const metadata of this.metaCache.values()) metadata.isDeleted = true;
      await Promise.allSettled(this.writeQueues.values());
      this.metaCache.clear();
      this.writeQueues.clear();

      let count = 0;
      if (fs.existsSync(this.tasksDir)) {
        const dirs = (await fs.promises.readdir(this.tasksDir, { withFileTypes: true }))
          .filter(entry => entry.isDirectory()).map(entry => entry.name);
        count = dirs.length;
        for (const d of dirs) {
          const taskDir = path.join(this.tasksDir, d);
          try {
            await fs.promises.rm(taskDir, { recursive: true, force: true });
          } catch (e) {}
        }
      }
      return { success: true, count };
    } catch (err) {
      console.warn('[TaskManager] Lỗi khi xóa toàn bộ lịch sử:', err.message);
      return { success: false, error: err.message };
    }
  }

  async cleanOldTasks(maxAgeMs = 24 * 60 * 60 * 1000) {
    try {
      const now = Date.now();
      const history = await this.getTaskHistory();
      for (const t of history) {
        if (this.activeTasks.has(t.id)) continue;
        if (t.status !== 'completed' && now - (t.createdAt || 0) > maxAgeMs) {
          await this.deleteTask(t.id);
        } else if (!['completed', 'failed', 'cancelled', 'paused'].includes(t.status)) {
          t.status = 'failed';
          t.error = 'Tác vụ bị gián đoạn khi máy chủ dừng. Hãy thêm video vào hàng đợi lại.';
          await this.writeMetadata(t.id, t);
        }
      }
    } catch (e) {}
  }
}

const globalTaskManager = new TaskManager();

module.exports = {
  TaskManager,
  globalTaskManager,
  DEFAULT_DOWNLOAD_DIR,
  sanitizeFileName
};
