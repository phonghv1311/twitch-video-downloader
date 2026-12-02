// Package the official Electron runtime without npm install hooks or build dependencies.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { execFileSync } = require('node:child_process');
const { getFfmpegPath } = require('../lib/ffmpeg');
const { desktopRuntime } = require('../package.json');

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build requires Windows x64 and Node.js >= 22.');
  const root = path.resolve(__dirname, '..');
  const cache = path.join(root, 'build', 'electron-cache');
  const dist = path.join(root, 'dist', 'TwitchVideoDownloader');
  const archiveName = `electron-v${desktopRuntime.version}-win32-x64.zip`;
  const archive = path.join(cache, archiveName);
  const ffmpeg = getFfmpegPath();
  if (!fs.existsSync(ffmpeg)) throw new Error('Install FFmpeg or set FFMPEG_PATH before building.');
  const ffmpegLicense = path.join(path.dirname(path.dirname(ffmpeg)), 'LICENSE');
  const license = fs.existsSync(ffmpegLicense) ? ffmpegLicense : path.join(root, 'FFmpeg-LICENSE.txt');
  if (!fs.existsSync(license)) throw new Error('The FFmpeg license is required for packaging.');
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(dist, { recursive: true });
  if (!fs.existsSync(archive)) {
    console.log(`Downloading official Electron ${desktopRuntime.version}...`);
    const response = await fetch(`https://github.com/electron/electron/releases/download/v${desktopRuntime.version}/${archiveName}`);
    if (!response.ok) throw new Error(`Electron download failed: HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(archive));
  }
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== desktopRuntime.sha256) throw new Error('Electron SHA-256 mismatch. Remove the cached ZIP and retry.');
  console.log('Electron SHA-256 verified.');
  execFileSync('tar.exe', ['-xf', archive, '-C', dist], { stdio: 'inherit', windowsHide: true });
  const app = path.join(dist, 'resources', 'app');
  fs.mkdirSync(app, { recursive: true });
  const files = ['desktop.js', 'server.js',
    ...fs.readdirSync(path.join(root, 'lib')).filter(n => n.endsWith('.js')).map(n => `lib/${n}`),
    'public/index.html', 'public/studio.css', 'public/studio.js'];
  // Allowlist excludes downloaded videos, history, settings, and build credentials.
  for (const name of files) {
    const destination = path.join(app, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(root, name), destination);
  }
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({
    name: 'twitch-video-downloader', productName: 'Twitch Video Downloader',
    version: require('../package.json').version, main: 'desktop.js'
  }, null, 2));
  fs.copyFileSync(path.join(dist, 'electron.exe'), path.join(dist, 'TwitchVideoDownloader.exe'));
  fs.unlinkSync(path.join(dist, 'electron.exe'));
  const wer = path.join(dist, 'electron_wer.dll');
  if (fs.existsSync(wer)) fs.renameSync(wer, path.join(dist, 'TwitchVideoDownloader_wer.dll'));
  fs.copyFileSync(ffmpeg, path.join(dist, 'ffmpeg.exe'));
  fs.copyFileSync(license, path.join(dist, 'FFmpeg-LICENSE.txt'));
  fs.writeFileSync(path.join(dist, 'HUONG-DAN.txt'), `TWITCH VIDEO DOWNLOADER - DESKTOP PORTABLE

Giải nén toàn bộ thư mục rồi nhấp đúp TwitchVideoDownloader.exe.
Ứng dụng mở trong cửa sổ riêng; không dùng trình duyệt, không mở cửa sổ terminal.
Không cần cài Node.js, Chrome, WebView2 hay FFmpeg. Hỗ trợ Windows 10/11 64-bit.
Giữ nguyên các tệp DLL, locales, resources và ffmpeg.exe cạnh chương trình.
Chép cả thư mục khi chuyển máy; không chỉ chép riêng EXE.
Đóng cửa sổ là thoát app. App sẽ hỏi trước nếu đang xử lý video.
Mặc định lưu tại F:\\Video donwload nếu có ổ F:, nếu không dùng Downloads\\TwitchVideoDownloader.
Cần Internet để tìm và tải Twitch. Có thể đổi thư mục trong Studio.

Electron/Chromium/Node: LICENSE và LICENSES.chromium.html.
FFmpeg: FFmpeg-LICENSE.txt; tuân thủ nghĩa vụ mã nguồn khi phân phối lại.
`, 'utf8');
  if (process.argv.includes('--copy-to-root')) {
    for (const entry of fs.readdirSync(dist, { withFileTypes: true })) {
      const source = path.join(dist, entry.name);
      const destination = path.join(root, entry.name);
      if (entry.isDirectory()) fs.cpSync(source, destination, { recursive: true, force: true });
      else fs.copyFileSync(source, destination);
    }
    console.log(`Root desktop EXE: ${path.join(root, 'TwitchVideoDownloader.exe')}`);
  }
  console.log(`Desktop portable app: ${dist}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
