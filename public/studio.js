'use strict';

const byId = id => document.getElementById(id);
const activeStatuses = new Set(['downloading', 'remuxing', 'editing']);
const failedStatuses = new Set(['failed', 'cancelled']);
const statusLabels = {
  queued: 'Đang chờ', downloading: 'Đang tải', remuxing: 'Đang ghép',
  editing: 'Đang chỉnh sửa', completed: 'Hoàn tất', failed: 'Lỗi', cancelled: 'Đã hủy'
};
const numberFormat = new Intl.NumberFormat('vi-VN');

let analyzedVideo = null;
let analyzedInput = '';
let queueTasks = [];
let queuePaused = false;
let queueFilter = 'all';
let renderedQueue = '';
let historyRequest = 0;
let monitorTask = null;
let monitorStream = null;
let toastTimer;
let searchResults = [];
const selectedResults = new Set();

async function getJSON(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok || data.success === false) throw new Error(data.error || 'Không thể kết nối với Twitch Studio.');
  return { data, response };
}

function post(path, body) {
  return getJSON(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }).then(result => result.data);
}

function feedback(id, message = '', kind = '') {
  const element = byId(id);
  if (element.textContent !== message) element.textContent = message;
  element.dataset.kind = kind;
  element.hidden = !message;
}

function toast(message, kind = '') {
  feedback('toastRegion', message, kind);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => feedback('toastRegion'), 5000);
}

async function withButton(button, label, action) {
  if (button.disabled) return;
  const previous = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await action();
  } finally {
    button.textContent = previous;
    button.disabled = false;
  }
}

function selectSource(direct) {
  byId('tabDirect').setAttribute('aria-pressed', String(direct));
  byId('tabSearch').setAttribute('aria-pressed', String(!direct));
  byId('directPanel').hidden = !direct;
  byId('searchPanel').hidden = direct;
}

function exportOptions() {
  const concurrency = byId('downloadConcurrency');
  if (!concurrency.checkValidity()) {
    concurrency.closest('details').open = true;
    concurrency.reportValidity();
    return null;
  }
  return {
    resolution: document.querySelector('input[name="resolution"]:checked').value,
    targetFolder: byId('targetFolder').value.trim(),
    concurrency: Number(concurrency.value) || 30,
    fastExport: !byId('previewOptimization').checked,
    videoEdit: {
      secondsMode: byId('videoSecondsMode').value,
      shuffle: byId('videoShuffle').value,
      encoder: byId('videoEncoder').value
    }
  };
}

async function loadSystem() {
  const badge = byId('systemStatus');
  try {
    const { data } = await getJSON('/api/system');
    badge.dataset.status = data.ffmpeg.installed ? 'ready' : 'warning';
    badge.lastElementChild.textContent = data.ffmpeg.installed ? 'FFmpeg sẵn sàng' : 'Thiếu FFmpeg';
    byId('storagePath').textContent = data.downloadDir;
    byId('copyStorage').disabled = false;
    if (!data.storageAvailable) feedback('storageWarning', 'Không thể ghi vào vị trí lưu trữ. Kiểm tra ổ đĩa và quyền ghi.', 'error');
    const categories = new Set([...data.gameCategories, ...data.popularCategories]);
    for (const name of categories) byId('searchCategory').add(new Option(name, name));
    const seen = new Set();
    for (const country of [...data.countryOptions].sort((a, b) => Number(a.code === 'all') - Number(b.code === 'all'))) {
      if (country.code !== 'all') byId('searchCountry').add(new Option(country.name, country.code));
      const group = document.createElement('optgroup');
      group.label = country.name;
      for (const login of country.channels || []) {
        if (seen.has(login)) continue;
        seen.add(login);
        group.append(new Option(login, login));
      }
      if (group.childElementCount) byId('searchStreamer').append(group);
    }
  } catch {
    badge.dataset.status = 'warning';
    badge.lastElementChild.textContent = 'Mất kết nối';
    feedback('storageWarning', 'Không đọc được vị trí lưu trữ.', 'error');
  }
}

function resetAnalysis() {
  analyzedVideo = null;
  byId('videoDetails').hidden = true;
  byId('twitchUrl').removeAttribute('aria-invalid');
  feedback('linkFeedback');
}

async function analyzeLink() {
  const url = byId('twitchUrl').value.trim();
  if (!url) return;
  await withButton(byId('analyzeButton'), 'Đang phân tích…', async () => {
    resetAnalysis();
    feedback('linkFeedback', 'Đang lấy thông tin video từ Twitch…');
    try {
      const video = await post('/api/info', { url });
      if (url !== byId('twitchUrl').value.trim()) return;
      if (!video.qualities?.some(quality => quality.url)) throw new Error('Twitch không có chất lượng nào có thể tải.');
      analyzedVideo = video;
      analyzedInput = url;
      byId('videoTitle').textContent = video.title;
      byId('videoDuration').textContent = video.formattedDuration || '';
      byId('videoMeta').textContent = [video.broadcaster, video.game, video.type === 'clip' ? 'Clip' : 'VOD'].filter(Boolean).join(' · ');
      setImage(byId('videoThumbnail'), video.thumbnailUrl);
      byId('videoDetails').hidden = false;
      feedback('linkFeedback', 'Đã phân tích video.', 'success');
    } catch (error) {
      if (url !== byId('twitchUrl').value.trim()) return;
      byId('twitchUrl').setAttribute('aria-invalid', 'true');
      feedback('linkFeedback', error.message, 'error');
    }
  });
}

function setImage(img, url) {
  img.hidden = true;
  if (!url) {
    img.removeAttribute('src');
    return;
  }
  img.onerror = () => { img.hidden = true; };
  img.src = url;
  img.hidden = false;
}

async function queueAnalyzedVideo() {
  const options = exportOptions();
  if (!options || !analyzedVideo || analyzedInput !== byId('twitchUrl').value.trim()) return;
  const video = analyzedVideo;
  const quality = video.qualities.find(item => item.id === options.resolution && item.url)
    || video.qualities.find(item => item.url);
  await withButton(byId('queueVideo'), 'Đang thêm…', async () => {
    try {
      await post('/api/download', {
        ...options, type: video.type, sourceId: video.slug || video.id, title: video.title,
        broadcaster: video.broadcaster, game: video.game, thumbnailUrl: video.thumbnailUrl,
        duration: video.durationSeconds, qualityLabel: quality.label,
        [video.type === 'clip' ? 'downloadUrl' : 'subM3u8Url']: quality.url
      });
      toast('Đã thêm video vào hàng đợi.');
      refreshHistory();
    } catch (error) {
      feedback('linkFeedback', error.message, 'error');
    }
  });
}

function bulkLinks() {
  const lines = byId('bulkUrls').value.split(/\s+/).filter(Boolean);
  const links = new Map();
  for (const line of lines) {
    const clean = line.trim().replace(/[?#].*$/, '').replace(/\/$/, '');
    const key = clean.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    if (key && !links.has(key)) links.set(key, clean);
  }
  return [...links.values()];
}

async function queueBatch(items) {
  const options = exportOptions();
  if (!options) return null;
  const data = await post('/api/batch-download', { ...options, items, targetFolder: options.targetFolder || 'CapCut_Batch' });
  toast(`Đã thêm ${data.count} video vào hàng đợi.`);
  refreshHistory();
  return data;
}

async function queueBulkLinks() {
  const links = bulkLinks();
  if (!links.length) return;
  await withButton(byId('queueBulk'), 'Đang thêm…', async () => {
    feedback('bulkFeedback');
    try {
      if (!await queueBatch(links)) return;
      byId('bulkUrls').value = '';
      updateBulkCount();
    } catch (error) {
      feedback('bulkFeedback', error.message, 'error');
    }
  });
}

function updateBulkCount() {
  byId('bulkCount').textContent = `${bulkLinks().length} link`;
}

function updateSearchScope() {
  const channelOnly = byId('searchScope').value === 'channel_archives' || Boolean(byId('searchStreamer').value);
  byId('searchCountry').disabled = channelOnly;
  byId('searchInput').placeholder = channelOnly ? 'Ví dụ: shroud hoặc link kênh' : 'Ví dụ: Minecraft, shroud';
}

async function searchTwitch() {
  const minDuration = Number(byId('durationMin').value) * 60;
  const maxDuration = Number(byId('durationMax').value) * 60;
  if (maxDuration && minDuration > maxDuration) {
    feedback('searchFeedback', 'Thời lượng bắt đầu phải nhỏ hơn hoặc bằng thời lượng kết thúc.', 'error');
    byId('durationMin').focus();
    return;
  }
  await withButton(byId('searchButton'), 'Đang tìm…', async () => {
    feedback('searchFeedback', 'Đang tìm video trên Twitch…');
    try {
      const data = await post('/api/search', {
        query: byId('searchInput').value.trim(), searchScope: byId('searchScope').value,
        streamer: byId('searchStreamer').value, category: byId('searchCategory').value,
        country: byId('searchCountry').disabled ? 'all' : byId('searchCountry').value,
        gamesOnly: byId('gamesOnly').checked,
        sortBy: byId('searchSort').value, minDuration, maxDuration, limit: 30
      });
      searchResults = data.items || [];
      selectedResults.clear();
      renderSearch();
      feedback('searchFeedback', searchResults.length ? `Hiển thị ${searchResults.length} video phù hợp.` : 'Không có video phù hợp.');
      hideDownloadedResults();
      byId('searchResults').scrollTop = 0;
    } catch (error) {
      feedback('searchFeedback', error.message, 'error');
    }
  });
}

function searchKey(item) {
  return `${item.type}:${item.id}`;
}

function hideDownloadedResults() {
  const downloaded = new Set(queueTasks.filter(task => task.status === 'completed' && task.sourceId)
    .map(task => `${task.type}:${task.sourceId}`));
  const remaining = searchResults.filter(item => !downloaded.has(searchKey(item)));
  if (remaining.length === searchResults.length) return;
  searchResults = remaining;
  for (const key of selectedResults) if (downloaded.has(key)) selectedResults.delete(key);
  renderSearch();
  feedback('searchFeedback', remaining.length ? `Hiển thị ${remaining.length} video chưa tải.` : 'Không còn video chưa tải trong kết quả này.');
}

function formatElapsed(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)} phút ${String(total % 60).padStart(2, '0')} giây`;
}

function updateSelection() {
  byId('searchSelection').hidden = searchResults.length === 0;
  byId('selectResults').checked = searchResults.length > 0 && selectedResults.size === searchResults.length;
  byId('selectResults').indeterminate = selectedResults.size > 0 && selectedResults.size < searchResults.length;
  byId('queueSelection').textContent = `Thêm (${selectedResults.size})`;
  byId('queueSelection').disabled = !selectedResults.size;
}

function renderSearch() {
  const fragment = document.createDocumentFragment();
  for (const item of searchResults) {
    const key = searchKey(item);
    const card = document.createElement('article');
    card.className = 'search-result';
    card.innerHTML = `
      <div class="result-thumb"><img loading="lazy" alt=""><span class="tag result-type"></span><span class="duration-chip"></span></div>
      <div><h3 class="result-title"></h3><p class="result-meta"></p></div>
      <div class="result-actions"><label class="checkbox"><input type="checkbox" value=""><span>Chọn</span></label><button class="button button-quiet" type="button">Phân tích</button></div>`;
    setImage(card.querySelector('img'), item.thumbnailUrl);
    card.querySelector('.result-type').textContent = item.type === 'clip' ? 'Clip' : 'VOD';
    card.querySelector('.duration-chip').textContent = item.formattedDuration;
    const title = card.querySelector('h3');
    title.textContent = title.title = item.title;
    card.querySelector('.result-meta').textContent = [item.broadcaster, item.game, `${numberFormat.format(item.viewCount || 0)} lượt xem`].filter(Boolean).join(' · ');
    const checkbox = card.querySelector('input');
    checkbox.value = key;
    checkbox.checked = selectedResults.has(key);
    checkbox.setAttribute('aria-label', `Chọn ${item.title}`);
    checkbox.onchange = () => {
      if (checkbox.checked) selectedResults.add(key);
      else selectedResults.delete(key);
      updateSelection();
    };
    card.querySelector('button').onclick = () => {
      selectSource(true);
      byId('twitchUrl').value = item.url;
      byId('twitchUrl').focus();
      analyzeLink();
    };
    fragment.append(card);
  }
  byId('searchResults').replaceChildren(fragment);
  updateSelection();
}

function queueState(task) {
  if (activeStatuses.has(task.status)) return 'active';
  if (failedStatuses.has(task.status)) return 'failed';
  return task.status === 'queued' ? 'pending' : task.status;
}

function updateMonitor(task) {
  const isActive = task && activeStatuses.has(task.status);
  byId('activityEmpty').hidden = Boolean(isActive);
  byId('activityCurrent').hidden = !isActive;
  byId('activityBadge').dataset.status = isActive ? task.status : queuePaused ? 'paused' : 'idle';
  const label = isActive ? statusLabels[task.status] : queuePaused ? 'Đã tạm dừng' : 'Sẵn sàng';
  if (byId('activityLabel').textContent !== label) byId('activityLabel').textContent = label;
  if (!isActive) {
    const idle = queuePaused ? 'Tiếp tục hàng đợi để tải các video đang chờ.' : 'Tiến độ sẽ xuất hiện khi video bắt đầu tải.';
    if (byId('idleMessage').textContent !== idle) byId('idleMessage').textContent = idle;
    return;
  }
  byId('activeTitle').textContent = task.title;
  const progress = task.status === 'editing' ? task.editPercent : task.percent;
  byId('progressValue').textContent = `${progress || 0}%`;
  byId('downloadProgress').value = progress || 0;
  byId('segmentProgress').textContent = task.status === 'editing'
    ? task.editStage === 'joining' ? 'Đang ghép các đoạn đã chỉnh sửa.' : 'Đang mã hóa video.'
    : task.totalSegments ? `${task.currentSegment || 0} / ${task.totalSegments} phân đoạn` : '';
  byId('activeSpeed').textContent = task.status === 'downloading' ? `${task.speedMBs || '0.00'} MB/s` : '—';
  byId('activeSize').textContent = `${task.downloadedMB || '0.00'} MB`;
  byId('activeEta').textContent = task.etaSeconds > 0 ? `${task.etaSeconds} giây` : '—';
  byId('activeElapsed').textContent = task.startedAt ? formatElapsed((Date.now() - task.startedAt) / 1000) : '—';
  byId('activeEdit').textContent = task.status === 'editing' ? `${task.editPercent || 0}%` : '—';
  const logs = task.logs?.join('\n') || '';
  if (byId('activityLogs').textContent !== logs) byId('activityLogs').textContent = logs;
}

function connectMonitor(task) {
  if (monitorTask?.id === task?.id && monitorStream) return;
  monitorStream?.close();
  monitorStream = null;
  monitorTask = task || null;
  updateMonitor(monitorTask);
  if (!task) return;

  const events = new EventSource(`/api/tasks/${encodeURIComponent(task.id)}/events`);
  monitorStream = events;
  function mergeEvent(event, convert = data => data) {
    if (events !== monitorStream || !event.data) return;
    Object.assign(monitorTask, convert(JSON.parse(event.data)));
    updateMonitor(monitorTask);
  }
  for (const name of ['init', 'status', 'log']) events.addEventListener(name, event => mergeEvent(event));
  events.addEventListener('progress', event => mergeEvent(event, p => ({ ...p, currentSegment: p.completedSegments })));
  events.addEventListener('edit-progress', event => mergeEvent(event, p => ({ editPercent: p.percent, editStage: p.stage })));
  for (const name of ['complete', 'error']) {
    events.addEventListener(name, event => {
      if (events !== monitorStream || !event.data) return;
      const data = JSON.parse(event.data);
      toast(name === 'complete' ? `Đã tải xong ${data.finalFileName}.` : data.error, name === 'error' ? 'error' : '');
      refreshHistory();
    });
  }
}

async function refreshHistory() {
  const request = ++historyRequest;
  try {
    const { data, response } = await getJSON('/api/history');
    if (request !== historyRequest) return;
    queueTasks = data;
    hideDownloadedResults();
    queuePaused = response.headers.get('X-Queue-Paused') === 'true';
    const active = queueTasks.find(task => activeStatuses.has(task.status));
    connectMonitor(active);
    if (active && monitorTask?.id === active.id) {
      // SSE carries finer updates. The snapshot also recovers missed events.
      if (!monitorStream || monitorStream.readyState !== EventSource.OPEN) {
        Object.assign(monitorTask, active);
        updateMonitor(monitorTask);
      }
    }
    renderQueue();
  } catch (error) {
    if (request === historyRequest) feedback('queueFeedback', error.message, 'error');
  }
}

function actionButton(label, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button button-quiet';
  button.textContent = label;
  button.onclick = action;
  return button;
}

function renderQueue() {
  let pending = 0;
  let completed = 0;
  let failed = 0;
  for (const task of queueTasks) {
    const state = queueState(task);
    if (state === 'pending') pending++;
    if (state === 'completed') completed++;
    if (state === 'failed') failed++;
  }
  byId('pendingCount').textContent = pending;
  byId('completedCount').textContent = completed;
  byId('failedCount').textContent = failed;
  byId('pauseQueue').disabled = false;
  byId('pauseQueue').textContent = queuePaused ? 'Tiếp tục' : 'Tạm dừng';
  byId('pauseQueue').setAttribute('aria-pressed', String(queuePaused));
  byId('clearHistory').disabled = !queueTasks.length;

  const groupRank = { active: 0, pending: 1 };
  const filtered = queueTasks.filter(task => queueFilter === 'all' || queueState(task) === queueFilter);
  const ordered = filtered.sort((first, second) => {
    const firstRank = groupRank[queueState(first)] ?? 2;
    const secondRank = groupRank[queueState(second)] ?? 2;
    return firstRank - secondRank || (firstRank === 1 ? first.createdAt - second.createdAt : second.createdAt - first.createdAt);
  });
  feedback('queueFeedback', !queueTasks.length ? 'Chưa có video trong hàng đợi.' : !ordered.length ? 'Không có lượt tải ở bộ lọc này.' : '');
  const nextView = JSON.stringify(ordered.map(task => [
    task.id, task.status, task.title, task.error, task.finalFileName, task.fileSizeMB,
    task.downloadStats, task.encoderUsed, task.targetFolder, task.fileUrl, task.retryable,
    task.elapsedSeconds, task.editPercent, task.percent
  ]));
  if (renderedQueue === nextView) return;
  renderedQueue = nextView;
  byId('queueList').replaceChildren(...ordered.map(createQueueItem));
}

function createQueueItem(task) {
  const item = document.createElement('li');
  item.className = 'queue-item';
  item.innerHTML = '<h3></h3><div class="queue-meta"><strong class="queue-state"></strong><span></span></div><div class="queue-item-actions"></div>';
  item.querySelector('h3').textContent = task.title;
  const state = item.querySelector('.queue-state');
  state.dataset.status = task.status;
  state.textContent = statusLabels[task.status] || task.status;
  if (task.status === 'editing') state.textContent += ` · ${task.editPercent || 0}%`;
  item.querySelector('.queue-meta span').textContent = [
    task.finalFileName, task.targetFolder, task.fileSizeMB && `${task.fileSizeMB} MB`,
    task.encoderUsed === 'nvidia' ? 'NVENC' : task.encoderUsed === 'cpu' ? 'CPU' : ''
  ].filter(Boolean).join(' · ');
  const actions = item.querySelector('.queue-item-actions');

  if (task.elapsedSeconds != null) {
    const elapsed = document.createElement('p');
    elapsed.className = 'queue-meta';
    elapsed.textContent = `Hoàn tất trong ${formatElapsed(task.elapsedSeconds)}`;
    actions.before(elapsed);
  }

  if (task.downloadStats && task.status === 'completed') {
    const stats = document.createElement('p');
    stats.className = 'queue-meta';
    stats.textContent = `${task.downloadStats.workers} luồng · ${task.downloadStats.averageMBs} MB/s TB · ${task.downloadStats.retries} lần thử lại`;
    actions.before(stats);
  }
  if (task.error) {
    const error = document.createElement('p');
    error.className = 'queue-error';
    error.textContent = task.error;
    actions.before(error);
  }
  if (task.status === 'completed' && task.fileUrl?.startsWith('/')) {
    actions.append(actionButton('Xem trước', () => previewVideo(task)));
    const save = document.createElement('a');
    save.className = 'button button-quiet';
    save.href = `${task.fileUrl}?download=1`;
    save.setAttribute('download', task.finalFileName);
    save.textContent = 'Lưu bản sao';
    actions.append(save);
  }
  if (failedStatuses.has(task.status) && task.retryable) {
    actions.append(actionButton('Thử lại', event => withButton(event.currentTarget, 'Đang thêm…', () => queueAction('retry', task))));
  }
  if (task.status === 'queued') actions.append(actionButton('Hủy', () => cancelTask(task)));
  if (!activeStatuses.has(task.status) && task.status !== 'queued') {
    actions.append(actionButton('Xóa lịch sử', () => {
      if (confirm('Xóa lượt tải này khỏi lịch sử?')) queueAction('delete', task);
    }));
  }
  return item;
}

function previewVideo(task) {
  byId('previewTitle').textContent = task.title;
  byId('previewPlayer').src = task.fileUrl;
  byId('previewDialog').showModal();
}

async function queueAction(action, task) {
  const id = encodeURIComponent(task?.id || '');
  try {
    if (action === 'retry') {
      await post(`/api/tasks/${id}/retry`);
      toast('Đã thêm lượt tải lại vào hàng đợi.');
    } else if (action === 'cancel') {
      const result = await post(`/api/tasks/${id}/cancel`);
      if (result.metadata?.status !== 'cancelled') throw new Error('Lượt tải đã kết thúc hoặc không thể hủy.');
      toast('Đã hủy lượt tải.');
    } else {
      await getJSON(`/api/history${id ? `/${id}` : ''}`, { method: 'DELETE' });
      toast('Đã xóa lịch sử đã chọn.');
    }
    await refreshHistory();
  } catch (error) {
    toast(error.message, 'error');
  }
}

function cancelTask(task) {
  if (task && confirm(`Hủy lượt tải “${task.title}”?`)) queueAction('cancel', task);
}

function bindForm(id, submit) {
  byId(id).addEventListener('submit', event => {
    event.preventDefault();
    submit();
  });
}

bindForm('linkForm', analyzeLink);
bindForm('bulkForm', queueBulkLinks);
bindForm('searchForm', searchTwitch);
byId('tabDirect').onclick = () => selectSource(true);
byId('tabSearch').onclick = () => selectSource(false);
byId('twitchUrl').oninput = resetAnalysis;
byId('bulkUrls').oninput = () => { updateBulkCount(); feedback('bulkFeedback'); };
byId('queueVideo').onclick = queueAnalyzedVideo;
byId('searchScope').onchange = updateSearchScope;
byId('searchStreamer').onchange = updateSearchScope;
byId('selectResults').onchange = event => {
  const checked = event.target.checked;
  selectedResults.clear();
  for (const input of byId('searchResults').querySelectorAll('input[type="checkbox"]')) {
    input.checked = checked;
    if (checked) selectedResults.add(input.value);
  }
  updateSelection();
};
byId('queueSelection').onclick = async event => {
  await withButton(event.currentTarget, 'Đang thêm…', async () => {
    try {
      if (!await queueBatch(searchResults.filter(item => selectedResults.has(searchKey(item))))) return;
      selectedResults.clear();
      renderSearch();
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  updateSelection();
};
byId('pasteLink').onclick = async () => {
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) return;
    byId('twitchUrl').value = text;
    resetAnalysis();
    byId('twitchUrl').focus();
  } catch {
    byId('twitchUrl').focus();
    feedback('linkFeedback', 'Dùng Ctrl+V để dán link.', 'error');
  }
};
byId('copyStorage').onclick = async () => {
  try {
    await navigator.clipboard.writeText(byId('storagePath').textContent);
    toast('Đã sao chép đường dẫn thư mục.');
  } catch {
    toast('Không thể sao chép tự động. Hãy chọn đường dẫn và dùng Ctrl+C.', 'error');
  }
};
byId('changeStorage').onclick = () => {
  byId('storageDirectory').value = byId('storagePath').textContent;
  feedback('storageFeedback');
  byId('storageDialog').showModal();
  byId('storageDirectory').focus();
};
bindForm('storageForm', () => withButton(byId('saveStorage'), 'Đang lưu…', async () => {
  try {
    const data = await post('/api/storage', { downloadDir: byId('storageDirectory').value.trim() });
    byId('storagePath').textContent = data.downloadDir;
    byId('copyStorage').disabled = false;
    feedback('storageWarning');
    byId('storageDialog').close();
    toast('Đã đổi thư mục lưu cho các lượt tải mới.');
  } catch (error) {
    feedback('storageFeedback', error.message, 'error');
  }
}));
byId('helpButton').onclick = () => byId('helpDialog').showModal();
byId('previewDialog').addEventListener('close', () => {
  const video = byId('previewPlayer');
  video.pause();
  video.removeAttribute('src');
  video.load();
});
byId('cancelActive').onclick = () => cancelTask(monitorTask);
byId('pauseQueue').onclick = event => withButton(event.currentTarget, 'Đang cập nhật…', async () => {
  try {
    await post('/api/queue', { paused: !queuePaused });
  } catch (error) {
    toast(error.message, 'error');
  }
}).then(refreshHistory);
byId('clearHistory').onclick = () => {
  if (confirm('Xóa toàn bộ lịch sử và hủy các lượt còn trong hàng đợi? Tệp đã lưu sẽ được giữ lại.')) queueAction('delete');
};
byId('queueFilters').addEventListener('click', event => {
  const button = event.target.closest('button[data-filter]');
  if (!button) return;
  queueFilter = button.dataset.filter;
  for (const control of byId('queueFilters').querySelectorAll('button')) {
    control.setAttribute('aria-pressed', String(control === button));
  }
  renderQueue();
});

async function pollHistory() {
  await refreshHistory();
  setTimeout(pollHistory, 2500);
}

loadSystem();
pollHistory();
setInterval(() => {
  if (monitorTask && activeStatuses.has(monitorTask.status)) updateMonitor(monitorTask);
}, 1000);
