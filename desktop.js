// Native desktop entry point. The renderer has no Node.js or filesystem access.
const { app, BrowserWindow, dialog, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

app.setName('Twitch Video Downloader');
const appDirectory = path.dirname(process.execPath);
const ffmpeg = path.join(appDirectory, 'ffmpeg.exe');
if (!process.env.FFMPEG_PATH && fs.existsSync(ffmpeg)) process.env.FFMPEG_PATH = ffmpeg;
if (!process.env.TWITCH_DOWNLOAD_DIR) {
  process.env.TWITCH_DOWNLOAD_DIR = fs.existsSync('F:\\')
    ? 'F:\\Video donwload' : path.join(os.homedir(), 'Downloads', 'TwitchVideoDownloader');
}

let window;
let server;
let taskManager;
let quitting = false;
let confirmingClose = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });

  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    const { startServer } = require('./server');
    taskManager = require('./lib/task-manager').globalTaskManager;
    // An ephemeral internal endpoint preserves the downloader API and SSE.
    // It is shown only inside the app, never opened in an external browser.
    const url = await new Promise(resolve => {
      server = startServer(0, 0, { host: '127.0.0.1', onListening: resolve });
    });
    window = new BrowserWindow({
      title: 'Twitch Video Downloader', width: 1440, height: 960,
      minWidth: 800, minHeight: 600, backgroundColor: '#111218', show: false,
      autoHideMenuBar: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
    });
    window.removeMenu();
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event, destination) => {
      if (new URL(destination).origin !== url) event.preventDefault();
    });
    window.webContents.on('will-attach-webview', event => event.preventDefault());
    window.webContents.on('page-title-updated', event => event.preventDefault());
    window.once('ready-to-show', () => window.show());
    window.on('close', event => {
      if (quitting || !taskManager.activeTasks.size) return;
      event.preventDefault();
      if (confirmingClose) return;
      confirmingClose = true;
      dialog.showMessageBox(window, {
        type: 'question', title: 'Đang tải video',
        message: 'Đang có video được xử lý. Thoát ứng dụng sẽ dừng các lượt tải này.',
        buttons: ['Tiếp tục tải', 'Thoát ứng dụng'], defaultId: 0, cancelId: 0
      }).then(({ response }) => {
        confirmingClose = false;
        if (response === 1) { quitting = true; app.quit(); }
      });
    });
    window.on('closed', () => { window = null; });
    await window.loadURL(url);
  }).catch(error => {
    dialog.showErrorBox('Không mở được Twitch Video Downloader', error.message);
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (!quitting && taskManager?.activeTasks.size && window) {
      event.preventDefault();
      window.close();
      return;
    }
    quitting = true;
    for (const active of taskManager?.activeTasks.values() || []) active.abortController.abort();
    server?.close();
    server?.closeAllConnections();
  });
}
