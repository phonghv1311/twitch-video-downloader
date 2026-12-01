/**
 * lib/network.js
 * Quản lý kết nối HTTP/HTTPS Connection Pool, fetch dữ liệu và stream download có hỗ trợ Resume & Retry.
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');
const fs = require('fs');
const { pipeline } = require('stream/promises');
const { setTimeout: delay } = require('timers/promises');

const downloadBufferSize = 256 * 1024;

let sharedHttpsAgent = null;
let sharedHttpAgent = null;

function getHttpsAgent() {
  if (!sharedHttpsAgent) {
    sharedHttpsAgent = new https.Agent({
      keepAlive: true,
      maxSockets: 256,
      maxFreeSockets: 64,
      timeout: 60000,
      keepAliveMsecs: 30000
    });
  }
  return sharedHttpsAgent;
}

function getHttpAgent() {
  if (!sharedHttpAgent) {
    sharedHttpAgent = new http.Agent({
      keepAlive: true,
      maxSockets: 256,
      maxFreeSockets: 64,
      timeout: 60000,
      keepAliveMsecs: 30000
    });
  }
  return sharedHttpAgent;
}

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Accept': '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Origin': 'https://www.twitch.tv',
  'Referer': 'https://www.twitch.tv/'
};

/**
 * Thực hiện yêu cầu HTTP/HTTPS trả về chuỗi Text
 */
function fetchText(urlStr, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isHttps = parsed.protocol === 'https:';
    const client = isHttps ? https : http;
    const agent = isHttps ? getHttpsAgent() : getHttpAgent();

    const headers = { ...DEFAULT_HEADERS, ...(options.headers || {}) };
    const reqOptions = {
      method: options.method || 'GET',
      headers,
      agent,
      signal: options.signal,
      timeout: options.timeout || 30000
    };

    const req = client.request(parsed, reqOptions, (res) => {
      // Xử lý chuyển hướng (Redirects 301, 302, 307, 308)
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const redirectCount = options.redirectCount || 0;
        if (redirectCount >= 5) return reject(new Error('Yêu cầu chuyển hướng quá nhiều lần.'));
        try {
          const redirectUrl = new URL(res.headers.location, urlStr);
          return resolve(fetchText(redirectUrl, { ...options, redirectCount: redirectCount + 1 }));
        } catch (error) {
          return reject(error);
        }
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error(`Yêu cầu HTTP thất bại với mã trạng thái ${res.statusCode}.`));
      }

      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve(data));
      res.on('error', reject);
    });

    req.on('timeout', () => {
      req.destroy(new Error('Hết thời gian chờ máy chủ phản hồi.'));
    });

    req.on('error', reject);

    if (options.body) {
      req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    }
    req.end();
  });
}

/**
 * Thực hiện yêu cầu HTTP/HTTPS trả về đối tượng JSON
 */
async function fetchJSON(urlStr, options = {}) {
  const text = await fetchText(urlStr, options);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Phản hồi không phải định dạng JSON hợp lệ: ${text.substring(0, 150)}...`);
  }
}

/**
 * Tải file trực tiếp và ghi vào ổ đĩa kèm theo dõi tiến trình
 * Hỗ trợ tự động thử lại (Retry) khi gặp lỗi mạng
 */
async function downloadFileWithRetry(urlStr, destPath, options = {}, maxRetries = 3) {
  let attempt = 0;
  let lastErr = null;

  while (attempt < maxRetries) {
    attempt++;
    try {
      return await downloadFile(urlStr, destPath, options);
    } catch (err) {
      lastErr = err;
      options.signal?.throwIfAborted();
      if (err.statusCode >= 400 && err.statusCode < 500 && ![408, 425, 429].includes(err.statusCode)) throw err;
      if (attempt < maxRetries) {
        options.onRetry?.(err);
        await delay(err.retryAfterMs ?? 400 * attempt, undefined, { signal: options.signal });
      }
    }
  }
  throw lastErr;
}

/**
 * Stream download file từ URL vào destPath
 */
function downloadFile(urlStr, destPath, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isHttps = parsed.protocol === 'https:';
    const client = isHttps ? https : http;
    const agent = isHttps ? getHttpsAgent() : getHttpAgent();

    const headers = { ...DEFAULT_HEADERS, ...(options.headers || {}) };
    const reqOptions = {
      method: 'GET',
      headers,
      agent,
      signal: options.signal,
      timeout: options.timeout || 30000
    };

    const req = client.request(parsed, reqOptions, (res) => {
      // Xử lý chuyển hướng
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const redirects = options.redirects || 0;
        if (redirects >= 5) return reject(new Error('URL tải chuyển hướng quá nhiều lần.'));
        try {
          const redirectUrl = new URL(res.headers.location, urlStr);
          if (!['http:', 'https:'].includes(redirectUrl.protocol)) throw new Error('Giao thức URL tải không hợp lệ.');
          return resolve(downloadFile(redirectUrl, destPath, { ...options, redirects: redirects + 1 }));
        } catch (error) {
          return reject(error);
        }
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        const error = new Error(`Máy chủ video trả về HTTP ${res.statusCode}.`);
        error.statusCode = res.statusCode;
        const retryAfter = res.headers['retry-after'];
        if (retryAfter !== undefined) {
          const ms = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
          if (Number.isFinite(ms)) error.retryAfterMs = Math.min(30000, Math.max(0, ms));
        }
        return reject(error);
      }

      const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
      let receivedBytes = 0;

      const temporaryPath = `${destPath}.part`;
      const fileStream = fs.createWriteStream(temporaryPath, { highWaterMark: downloadBufferSize });

      res.on('data', (chunk) => {
        receivedBytes += chunk.length;
        if (typeof options.onProgress === 'function') {
          options.onProgress(chunk.length, receivedBytes, totalBytes);
        }
      });

      resolve(pipeline(res, fileStream, { signal: options.signal })
        .then(async () => {
          if (receivedBytes === 0 || (totalBytes > 0 && receivedBytes !== totalBytes)) {
            throw new Error('Phân đoạn tải về rỗng hoặc thiếu dữ liệu.');
          }
          options.signal?.throwIfAborted();
          await fs.promises.rename(temporaryPath, destPath);
          return receivedBytes;
        }).catch(async error => {
          await fs.promises.unlink(temporaryPath).catch(() => {});
          throw error;
        }));
    });

    req.on('timeout', () => {
      req.destroy(new Error('Hết thời gian chờ máy chủ video.'));
    });

    req.on('error', reject);

    req.end();
  });
}

module.exports = {
  fetchText,
  fetchJSON,
  downloadFile,
  downloadFileWithRetry,
  getHttpsAgent,
  getHttpAgent,
  DEFAULT_HEADERS
};
