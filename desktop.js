// Entry point for the portable Windows application (also runnable with Node.js).
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { isSea } = require('node:sea');

const appDirectory = isSea() ? path.dirname(process.execPath) : __dirname;
const bundledFfmpeg = path.join(appDirectory, 'ffmpeg.exe');
if (!process.env.FFMPEG_PATH && fs.existsSync(bundledFfmpeg)) {
  process.env.FFMPEG_PATH = bundledFfmpeg;
}
if (!process.env.TWITCH_DOWNLOAD_DIR) {
  process.env.TWITCH_DOWNLOAD_DIR = fs.existsSync('F:\\')
    ? 'F:\\Video donwload'
    : path.join(os.homedir(), 'Downloads', 'TwitchVideoDownloader');
}

const { startServer } = require('./server');
startServer(undefined, 10, {
  host: '127.0.0.1',
  onListening(url) {
    console.log('Giữ cửa sổ này mở trong khi tải. Đóng cửa sổ hoặc nhấn Ctrl+C để thoát.');
    if (process.env.TWITCH_NO_BROWSER === '1') return;
    // URL is generated locally from the bound address and port, never user input.
    const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
      detached: true, stdio: 'ignore', windowsHide: true
    });
    browser.on('error', () => console.error(`Không tự mở được trình duyệt. Hãy mở ${url}`));
    browser.unref();
  }
});
