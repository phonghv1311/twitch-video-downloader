/**
 * lib/hls-downloader.js
 * Quản lý tải song song đa luồng các phân đoạn HLS (.ts),
 * tự động khôi phục (Resume/Checkpoint), tính toán tốc độ/ETA thời gian thực và remux thành phẩm.
 */

const fs = require('fs');
const path = require('path');
const { setMaxListeners } = require('events');
const { pipeline } = require('stream/promises');
const { downloadFileWithRetry } = require('./network');
const { remuxSegments } = require('./ffmpeg');

const MAX_DOWNLOAD_CONCURRENCY = 30;
const segmentName = index => `seg_${String(index).padStart(6, '0')}.ts`;

function normalizeDownloadConcurrency(value) {
  const count = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(count) || count <= 0) return MAX_DOWNLOAD_CONCURRENCY;
  return Math.max(1, Math.min(MAX_DOWNLOAD_CONCURRENCY, Math.trunc(count)));
}

class HlsDownloader {
  constructor(options = {}) {
    this.concurrency = normalizeDownloadConcurrency(options.concurrency);
    this.taskDir = options.taskDir;
    this.segmentsDir = path.join(this.taskDir, 'segments');
    this.onProgress = options.onProgress || (() => {});
    this.onLog = options.onLog || (() => {});
    this.fastExport = options.fastExport === true;
    this.abortController = options.abortController || new AbortController();
    setMaxListeners(3 * (this.concurrency + 1), this.abortController.signal);

    if (!fs.existsSync(this.segmentsDir)) {
      fs.mkdirSync(this.segmentsDir, { recursive: true });
    }
  }

  cancel() {
    this.abortController.abort();
  }

  /**
   * Khởi chạy quá trình tải đa luồng danh sách phân đoạn
   */
  async downloadSegments(segments, format = 'mp4', outputFileName = 'video.mp4', resolution = '1080p', initUrl = null) {
    const totalSegments = segments.length;
    let completedCount = 0;
    let totalBytesDownloaded = 0;

    const resolvedInitUrl = initUrl || segments.find(s => s.initUrl)?.initUrl || null;
    const initFilePath = path.join(this.taskDir, 'init.mp4');
    const { signal } = this.abortController;

    // Bộ đo tốc độ mạng theo cửa sổ trượt (Rolling Window)
    const speedSamples = [];
    const windowMs = 3000;

    const cachedSegments = new Set(await fs.promises.readdir(this.segmentsDir));
    const pendingIndices = [];
    for (let i = 0; i < totalSegments; i++) {
      const segFileName = segmentName(i);
      const stat = cachedSegments.has(segFileName)
        ? fs.statSync(path.join(this.segmentsDir, segFileName), { throwIfNoEntry: false })
        : undefined;
      if (stat?.isFile() && stat.size > 0) {
        completedCount++;
        totalBytesDownloaded += stat.size;
      } else {
        pendingIndices.push(i);
      }
    }

    if (completedCount > 0) {
      this.onLog(`Phát hiện tiến trình cũ: Khôi phục và bỏ qua ${completedCount}/${totalSegments} phân đoạn đã tải sẵn.`);
    }

    let nextQueueIdx = 0;
    let retryCount = 0;
    let receivedBytes = 0;
    const startedAt = Date.now();
    let lastProgressAt = 0;

    const worker = async () => {
      while (nextQueueIdx < pendingIndices.length) {
        if (this.abortController.signal.aborted) {
          throw new Error('Tác vụ tải đã bị hủy hoặc tạm dừng.');
        }

        const segIndex = pendingIndices[nextQueueIdx++];
        const seg = segments[segIndex];
        const segFileName = segmentName(segIndex);
        const segPath = path.join(this.segmentsDir, segFileName);

        let bytesInSegment = 0;
        await downloadFileWithRetry(
          seg.url,
          segPath,
          {
            signal,
            onRetry: () => { retryCount++; totalBytesDownloaded -= bytesInSegment; bytesInSegment = 0; },
            onProgress: (chunkBytes) => {
              const now = Date.now();
              totalBytesDownloaded += chunkBytes;
              bytesInSegment += chunkBytes;
              const bucket = Math.floor(now / 100) * 100;
              const latest = speedSamples.at(-1);
              if (latest?.time === bucket) latest.bytes += chunkBytes;
              else {
                speedSamples.push({ time: bucket, bytes: chunkBytes });
                while (speedSamples[0].time < bucket - windowMs) speedSamples.shift();
              }
            }
          },
          3
        );

        completedCount++;
        receivedBytes += bytesInSegment;

        // Tính tốc độ trung bình và ước tính thời gian hoàn thành (ETA)
        const now = Date.now();
        if (now - lastProgressAt < 200 && completedCount !== totalSegments) continue;
        lastProgressAt = now;
        const recentBytes = speedSamples.reduce((sum, s) => now - s.time <= windowMs ? sum + s.bytes : sum, 0);
        const speedBytesPerSec = recentBytes * 1000 / Math.max(100, Math.min(now - startedAt, windowMs));
        const speedMBs = (speedBytesPerSec / (1024 * 1024)).toFixed(2);

        const percent = Math.min(Math.round((completedCount / totalSegments) * 100), 99);
        const remainingSegments = totalSegments - completedCount;
        const avgSegBytes = completedCount > 0 ? (totalBytesDownloaded / completedCount) : 0;
        const estimatedBytesRemaining = remainingSegments * avgSegBytes;
        const etaSeconds = speedBytesPerSec > 0 ? Math.round(estimatedBytesRemaining / speedBytesPerSec) : 0;

        this.onProgress({
          status: 'downloading',
          percent,
          completedSegments: completedCount,
          totalSegments,
          downloadedBytes: totalBytesDownloaded,
          downloadedMB: (totalBytesDownloaded / (1024 * 1024)).toFixed(2),
          speedMBs,
          etaSeconds,
          log: `Đang tải phân đoạn ${completedCount}/${totalSegments} (${percent}%) - Tốc độ: ${speedMBs} MB/s`
        });
      }
    };

    // Chạy song song N worker
    const threadCount = Math.min(this.concurrency, pendingIndices.length);
    if (threadCount > 0) {
      this.onLog(`Tải ${pendingIndices.length} phân đoạn video bằng ${threadCount} luồng song song...`);
    }
    const workers = Array.from({ length: threadCount }, () => worker());
    if (resolvedInitUrl && !fs.statSync(initFilePath, { throwIfNoEntry: false })?.size) {
      this.onLog('Đang tải phân đoạn khởi tạo fMP4 song song với phân đoạn video.');
      workers.push(downloadFileWithRetry(resolvedInitUrl, initFilePath, { signal }));
    }
    try {
      await Promise.all(workers);
    } catch (error) {
      this.abortController.abort();
      await Promise.allSettled(workers);
      throw error;
    }

    signal.throwIfAborted();
    const elapsed = (Date.now() - startedAt) / 1000;
    const downloadStats = {
      workers: threadCount,
      averageMBs: (receivedBytes / (1024 * 1024) / Math.max(elapsed, 0.001)).toFixed(2),
      retries: retryCount
    };
    this.onLog(`Tất cả ${totalSegments} phân đoạn đã được tải về hoàn tất! Bắt đầu ghép nối (Remux)...`);

    this.onProgress({
      status: 'remuxing',
      percent: 99,
      completedSegments: totalSegments,
      totalSegments,
      downloadedBytes: totalBytesDownloaded,
      downloadedMB: (totalBytesDownloaded / (1024 * 1024)).toFixed(2),
      speedMBs: '0.00',
      etaSeconds: 0,
      downloadStats,
      log: 'Đang tiến hành ghép nối dữ liệu stream thành video hoàn chỉnh...'
    });

    // Đường dẫn file video thành phẩm
    const finalOutputPath = path.join(this.taskDir, outputFileName);
    const remuxDownloaded = async source => {
      const options = {
        ...source, outputPath: finalOutputPath, format, resolution,
        onLog: this.onLog, signal, fastExport: this.fastExport
      };
      try {
        await remuxSegments(options);
      } catch (error) {
        this.abortController.signal.throwIfAborted();
        if (format !== 'mkv' || !/3199971767|-1094995529|invalid data|corrupt/i.test(error.message)) throw error;
        this.onLog('Không thể ghép trực tiếp. FFmpeg đang thử khôi phục các phân đoạn lỗi.');
        await remuxSegments({ ...options, recoverDamagedInput: true });
      }
    };

    if (resolvedInitUrl) {
      this.onLog(`Đang ghép nối các phân đoạn fMP4 và init header thành luồng video hoàn chỉnh...`);
      const combinedRawPath = path.join(this.taskDir, 'combined_raw.mp4');
      const segmentsDir = this.segmentsDir;
      async function* readFragments() {
        const options = { signal, highWaterMark: 256 * 1024 };
        yield* fs.createReadStream(initFilePath, options);
        for (let i = 0; i < totalSegments; i++) {
          yield* fs.createReadStream(path.join(segmentsDir, segmentName(i)), options);
        }
      }
      try {
        await remuxSegments({
          inputStream: readFragments, outputPath: finalOutputPath, format, resolution,
          isFmp4: true, onLog: this.onLog, signal, fastExport: this.fastExport
        });
      } catch (error) {
        signal.throwIfAborted();
        this.onLog('Ghép fMP4 trực tiếp thất bại. Đang thử lại với file trung gian.');
        await pipeline(readFragments(), fs.createWriteStream(combinedRawPath), { signal });
        await remuxDownloaded({ inputPath: combinedRawPath, isFmp4: true });
      }

      // Dọn dẹp các phân đoạn tạm sau khi remux thành công để giải phóng dung lượng
      try {
        this.cleanupSegments();
        if (fs.existsSync(combinedRawPath)) fs.unlinkSync(combinedRawPath);
        if (fs.existsSync(initFilePath)) fs.unlinkSync(initFilePath);
      } catch (e) {
        this.onLog(`Cảnh báo khi dọn dẹp phân đoạn tạm: ${e.message}`);
      }
    } else {
      // Dành cho luồng MPEG-TS truyền thống (không dùng init.mp4)
      const concatListPath = path.join(this.taskDir, 'concat.txt');
      const concatLines = [];
      for (let i = 0; i < totalSegments; i++) {
        const segFileName = segmentName(i);
        concatLines.push(`file 'segments/${segFileName}'`);
      }
      fs.writeFileSync(concatListPath, concatLines.join('\n'), 'utf8');

      await remuxDownloaded({ concatListPath });

      try {
        this.cleanupSegments();
        if (fs.existsSync(concatListPath)) fs.unlinkSync(concatListPath);
      } catch (e) {
        this.onLog(`Cảnh báo khi dọn dẹp phân đoạn tạm: ${e.message}`);
      }
    }

    return finalOutputPath;
  }

  cleanupSegments() {
    if (fs.existsSync(this.segmentsDir)) {
      const files = fs.readdirSync(this.segmentsDir);
      for (const f of files) {
        try {
          fs.unlinkSync(path.join(this.segmentsDir, f));
        } catch (e) {}
      }
      try {
        fs.rmdirSync(this.segmentsDir);
      } catch (e) {}
    }
  }
}

module.exports = {
  HlsDownloader,
  MAX_DOWNLOAD_CONCURRENCY,
  normalizeDownloadConcurrency
};
