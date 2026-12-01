// Uses Node's built-in SEA/VFS support; no npm build dependencies or downloads.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { getFfmpegPath } = require('../lib/ffmpeg');

const [major, minor] = process.versions.node.split('.').map(Number);
if (process.platform !== 'win32' || major < 26 || (major === 26 && minor < 9)) {
  throw new Error('Build requires Windows and Node.js >= 26.9 with SEA/VFS support.');
}
const root = path.resolve(__dirname, '..');
const build = path.join(root, 'build');
const dist = path.join(root, 'dist', 'TwitchVideoDownloader');
const ffmpeg = getFfmpegPath();
if (!fs.existsSync(ffmpeg)) throw new Error('Install FFmpeg or set FFMPEG_PATH before building.');
const ffmpegRoot = path.dirname(path.dirname(ffmpeg));
const ffmpegLicense = path.join(ffmpegRoot, 'LICENSE');
const nodeLicense = path.join(path.dirname(process.execPath), 'LICENSE');
if (!fs.existsSync(ffmpegLicense) || !fs.existsSync(nodeLicense)) {
  throw new Error('Node.js and FFmpeg LICENSE files must accompany the installed build tools.');
}
fs.mkdirSync(build, { recursive: true });
fs.mkdirSync(dist, { recursive: true });
const assets = {};
// Explicit allowlist prevents embedding downloads, history, or local configuration.
for (const name of ['server.js', ...fs.readdirSync(path.join(root, 'lib')).filter(n => n.endsWith('.js')).map(n => `lib/${n}`),
  'public/index.html', 'public/studio.css', 'public/studio.js']) {
  assets[name] = path.join(root, name);
}
const config = path.join(build, 'sea-config.json');
const executable = path.join(dist, 'TwitchVideoDownloader.exe');
fs.writeFileSync(config, JSON.stringify({
  main: path.join(root, 'desktop.js'), output: executable,
  useVfs: true, disableExperimentalSEAWarning: true, execArgvExtension: 'none', assets
}, null, 2));
execFileSync(process.execPath, ['--build-sea', config], { cwd: root, stdio: 'inherit' });
fs.copyFileSync(ffmpeg, path.join(dist, 'ffmpeg.exe'));
fs.copyFileSync(ffmpegLicense, path.join(dist, 'FFmpeg-LICENSE.txt'));
fs.copyFileSync(nodeLicense, path.join(dist, 'Node-LICENSE.txt'));
fs.writeFileSync(path.join(dist, 'HUONG-DAN.txt'), `TWITCH VIDEO DOWNLOADER - WINDOWS PORTABLE

1. Giải nén toàn bộ thư mục nếu nhận bản ZIP.
2. Nhấp đúp TwitchVideoDownloader.exe. Giao diện tự mở trong trình duyệt.
3. Giữ cửa sổ chương trình mở trong khi tải video.
4. Đóng cửa sổ hoặc nhấn Ctrl+C để thoát; đóng tab không tắt chương trình.

Không cần cài Node.js. Giữ ffmpeg.exe cùng thư mục với chương trình.
Mặc định lưu ở F:\\Video donwload nếu có ổ F:, nếu không dùng Downloads\\TwitchVideoDownloader.
Có thể đổi thư mục trong Studio. Cần Internet để tìm và tải video Twitch.
Nếu cổng đang bận, chương trình tự chọn cổng tiếp theo.

FFmpeg được sao chép từ bản cài trên máy build; xem FFmpeg-LICENSE.txt.
Khi phân phối lại FFmpeg, tuân thủ giấy phép và nghĩa vụ cung cấp mã nguồn tương ứng.
Node.js: xem Node-LICENSE.txt.
`, 'utf8');
console.log(`Portable app created: ${executable}`);
