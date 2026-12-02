/**
 * lib/ffmpeg.js
 * Quản lý định vị và thực thi FFmpeg để ghép nối (remux) các phân đoạn .ts thành file MP4/MKV/MP3
 * Tối ưu hóa đặc biệt cho CapCut (tỷ lệ 16:9, chuẩn màu yuv420p, faststart metadata và 2 mức phân giải 1080p / 2K).
 */

const { spawn, execSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { randomInt } = require('crypto');
const { pipeline } = require('stream/promises');

let cachedFfmpegPath = null;
let cachedFfmpegStatus = null;

const COMMON_FFMPEG_PATHS = [
  'C:\\Users\\phong\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.0.2-full_build\\bin\\ffmpeg.exe',
  'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
  'C:\\ffmpeg\\bin\\ffmpeg.exe',
  'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe'
];

function getFfmpegPath() {
  if (cachedFfmpegPath) return cachedFfmpegPath;

  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    cachedFfmpegPath = process.env.FFMPEG_PATH;
    return cachedFfmpegPath;
  }

  try {
    const isWindows = process.platform === 'win32';
    const checkCmd = isWindows ? 'where ffmpeg' : 'which ffmpeg';
    const output = execSync(checkCmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    if (output) {
      const firstLine = output.split(/[\r\n]+/)[0].trim();
      if (fs.existsSync(firstLine)) {
        cachedFfmpegPath = firstLine;
        return cachedFfmpegPath;
      }
    }
  } catch (e) {}

  for (const candidate of COMMON_FFMPEG_PATHS) {
    if (fs.existsSync(candidate)) {
      cachedFfmpegPath = candidate;
      return cachedFfmpegPath;
    }
  }

  return 'ffmpeg';
}

function checkFfmpegInstalled() {
  if (cachedFfmpegStatus) return cachedFfmpegStatus;
  try {
    const ffmpegPath = getFfmpegPath();
    const output = execFileSync(ffmpegPath, ['-version'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    cachedFfmpegStatus = {
      installed: true,
      path: ffmpegPath,
      version: output.split('\n')[0].trim()
    };
    return cachedFfmpegStatus;
  } catch (e) {
    return {
      installed: false,
      path: null,
      error: e.message
    };
  }
}

/**
 * Ghép nối các phân đoạn .ts thành file hoàn chỉnh
 * Hỗ trợ chuẩn CapCut (16:9, H.264, AAC 48kHz, FastStart) và 2 mức phân giải 1080p / 2K
 */
function remuxSegments({
  concatListPath,
  inputPath,
  inputStream,
  outputPath,
  format = 'mp4',
  resolution = '1080p', // '1080p' hoặc '2k'
  isFmp4 = false,
  fastExport = false,
  recoverDamagedInput = false,
  onLog,
  signal
}) {
  return new Promise((resolve, reject) => {
    const ffmpegPath = getFfmpegPath();
    const args = ['-y', '-hide_banner', '-loglevel', 'warning', '-nostats'];
    if (recoverDamagedInput) args.push('-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err');

    if (inputStream) {
      args.push('-f', 'mov', '-i', 'pipe:0');
    } else if (inputPath) {
      args.push('-i', inputPath);
    } else if (concatListPath) {
      args.push('-f', 'concat', '-safe', '0', '-i', concatListPath);
    } else {
      return reject(new Error('Vui lòng cung cấp inputPath hoặc concatListPath cho FFmpeg'));
    }

    if (format === 'mp3') {
      args.push('-vn', '-acodec', 'libmp3lame', '-q:a', '2');
    } else if (format === 'm4a') {
      args.push('-vn', '-c:a', 'copy');
    } else if (recoverDamagedInput) {
      args.push('-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'superfast',
        '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-af', 'aresample=async=1');
    } else if (format === 'mkv') {
      args.push('-c', 'copy');
    } else {
      // Định dạng MP4 tối ưu hóa cho CapCut
      if (resolution === '2k') {
        // Xuất chuẩn 2K QHD 2560x1440 tỷ lệ 16:9 chuẩn màu yuv420p
        if (onLog) onLog('Áp dụng bộ lọc chất lượng cao Lanczos xuất chuẩn 2K QHD (2560x1440, 16:9) cho CapCut...');
        args.push(
          '-vf', 'scale=2560:1440:flags=lanczos,setdar=16/9,format=yuv420p',
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-crf', '18',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-ar', '48000',
          '-movflags', '+faststart'
        );
      } else {
        // Chuẩn 1080p Full HD (1920x1080, 16:9) Direct Stream Copy siêu tốc cho CapCut
        args.push('-c', 'copy');
        if (!isFmp4 && concatListPath) {
          args.push('-bsf:a', 'aac_adtstoasc');
        }
        if (!fastExport) args.push('-movflags', '+faststart');
      }
    }

    args.push(outputPath);

    if (onLog) {
      onLog(`Khởi chạy FFmpeg: ${ffmpegPath} ${args.join(' ')}`);
    }

    const proc = spawn(ffmpegPath, args, { signal, windowsHide: true, stdio: [inputStream ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
    let spawnError;
    let streamError;
    const streamed = inputStream
      ? pipeline(inputStream(), proc.stdin, { signal }).catch(error => {
        streamError = error;
        proc.kill();
      })
      : Promise.resolve();
    let stderrData = '';
    const diagnostics = [];

    proc.stderr.on('data', chunk => {
      const text = chunk.toString();
      stderrData = (stderrData + text).slice(-4000);
      const lines = text.split(/[\r\n]+/);
      for (const line of lines) {
        if (diagnostics.length < 5 && /invalid|error|corrupt|failed/i.test(line)) {
          diagnostics.push(line.trim());
        }
      }
    });

    proc.on('close', async code => {
      await streamed;
      if (spawnError) return reject(spawnError);
      if (code === 0 && !streamError) {
        if (onLog) onLog(`FFmpeg xử lý thành công! File xuất: ${outputPath}`);
        resolve(outputPath);
      } else {
        const errorMsg = `FFmpeg kết thúc với mã lỗi ${code}. Chi tiết: ${diagnostics.join(' ') || stderrData.slice(-700) || streamError?.message || ''}`;
        if (onLog) onLog(errorMsg);
        reject(new Error(errorMsg));
      }
    });

    proc.on('error', err => {
      if (onLog) onLog(`Lỗi khi khởi chạy FFmpeg: ${err.message}`);
      spawnError = err;
    });
  });
}

/**
 * Chuyển đổi file Clip sang định dạng tối ưu CapCut (1080p hoặc 2K)
 */
function convertClipFile(options) {
  return remuxSegments(options);
}

function runVideoEdit(args, signal, onTime) {
  return new Promise((resolve, reject) => {
    const proc = spawn(getFfmpegPath(), [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-progress', 'pipe:1', '-stats_period', '0.5', ...args
    ], {
      signal,
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    });
    let spawnError;
    let stderr = '';
    let progress = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      const lines = (progress + chunk).split('\n');
      progress = lines.pop();
      for (const line of lines) {
        const match = /^out_time_us=(\d+)\s*$/.exec(line);
        if (match && onTime) onTime(Number(match[1]) / 1e6);
      }
    });
    proc.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-1500); });
    proc.on('error', error => { spawnError = error; });
    proc.on('close', code => {
      if (code === 0 && !spawnError) resolve();
      else reject(spawnError || new Error(`FFmpeg chỉnh video thất bại (${code}): ${stderr.trim()}`));
    });
  });
}

async function editVideo({ inputPath, outputPath, duration, secondsMode, shuffle, resolution, encoder = 'auto', signal, onProgress, onEncoder }) {
  let lastPercent = -1;
  const report = (percent, stage) => {
    percent = Math.max(0, Math.min(100, Math.floor(percent)));
    if (percent <= lastPercent) return;
    lastPercent = percent;
    if (onProgress) onProgress({ percent, stage });
  };
  report(0, 'encoding');
  const args = ['-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k'];
  if (resolution === '2k') args.push('-vf', 'scale=2560:1440:flags=lanczos,setdar=16/9');
  const mp4Flags = path.extname(outputPath).toLowerCase() === '.mp4' ? ['-movflags', '+faststart'] : [];
  const dir = path.dirname(outputPath);
  const isEditSegment = name => /^edit-\d{8}\.mp4$/.test(name);
  const encode = async (outputArgs, progress) => {
    if (encoder !== 'cpu') {
      await onEncoder?.('nvidia');
      try {
        await runVideoEdit([
          ...args, '-c:v', 'h264_nvenc', '-preset', 'p3', '-tune', 'hq',
          '-rc', 'vbr', '-cq', '19', '-b:v', '0', ...outputArgs
        ], signal, progress);
        return;
      } catch (error) {
        signal?.throwIfAborted();
        if (error.code || !/FFmpeg chỉnh video thất bại/.test(error.message)) throw error;
        for (const file of (await fs.promises.readdir(dir)).filter(isEditSegment)) {
          await fs.promises.unlink(path.join(dir, file));
        }
      }
    }
    await onEncoder?.('cpu');
    await runVideoEdit([...args, '-c:v', 'libx264', '-preset', 'superfast', '-crf', '18', ...outputArgs], signal, progress);
  };
  if (secondsMode === 'all' && shuffle === 'off') {
    await encode([...mp4Flags, outputPath], time => {
      if (duration > 0) report(Math.min(99, time / duration * 100), 'encoding');
    });
    report(100, 'done');
    return outputPath;
  }
  const interval = secondsMode !== 'all' || shuffle === 'random' ? 1 : Number(shuffle);
  await encode([
    '-bf', '0', '-force_key_frames', `expr:gte(t,n_forced*${interval})`, '-f', 'segment',
    '-segment_time', String(interval), '-reset_timestamps', '1', path.join(dir, 'edit-%08d.mp4')
  ], time => {
    if (duration > 0) report(Math.min(89, time / duration * 90), 'encoding');
  });
  let files = (await fs.promises.readdir(dir)).filter(isEditSegment).sort();
  if (secondsMode !== 'all') {
    const parity = secondsMode === 'odd' ? 1 : 0;
    files = files.filter((_, index) => index % 2 === parity);
  }
  if (files.length === 0) throw new Error('Video quá ngắn để áp dụng chế độ chọn giây.');
  if (shuffle !== 'off') {
    const groups = [];
    for (let index = 0; index < files.length;) {
      const size = shuffle === 'random' ? randomInt(2, 5) : Number(shuffle) / interval;
      groups.push(files.slice(index, index + size));
      index += size;
    }
    let changed = false;
    for (let index = groups.length - 1; index > 0; index--) {
      const other = randomInt(index + 1);
      if (other !== index) changed = true;
      [groups[index], groups[other]] = [groups[other], groups[index]];
    }
    if (!changed && groups.length > 1) groups.push(groups.shift());
    files = groups.flat();
  }
  const manifest = path.join(dir, 'edited-concat.txt');
  await fs.promises.writeFile(manifest, files.map(file => `file '${file}'`).join('\n'));
  report(90, 'joining');
  const segmentLength = files.length * interval;
  const editedLength = duration > 0 ? Math.min(duration, segmentLength) : segmentLength;
  await runVideoEdit(['-f', 'concat', '-i', manifest, '-c', 'copy', ...mp4Flags, outputPath], signal,
    time => report(Math.min(99, 90 + time / editedLength * 10), 'joining'));
  report(100, 'done');
  return outputPath;
}

module.exports = {
  getFfmpegPath,
  checkFfmpegInstalled,
  remuxSegments,
  convertClipFile,
  editVideo
};
