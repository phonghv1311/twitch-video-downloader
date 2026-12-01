const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Kiểm tra trạng thái hiển thị mà không cần Twitch hoặc thư viện DOM ngoài.
const source = fs.readFileSync(path.join(__dirname, '../public/studio.js'), 'utf8');
const elements = new Map();
const document = {
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, { textContent: '', dataset: {}, hidden: false, value: 0 });
    return elements.get(id);
  }
};
vm.runInNewContext(source.slice(0, source.indexOf("bindForm('linkForm'")) + `
  assert.strictEqual(formatElapsed(125), '2 phút 05 giây');
  updateMonitor({ status: 'editing', title: 'Synthetic fixture', percent: 100,
    editPercent: 67, editStage: 'joining', startedAt: Date.now() - 125000 });
  assert.strictEqual(byId('downloadProgress').value, 67);
  assert.strictEqual(byId('activeEdit').textContent, '67%');
  assert.match(byId('activeElapsed').textContent, /^2 phút/);
  assert.match(byId('segmentProgress').textContent, /ghép/);

  renderSearch = () => {};
  searchResults = [{type:'clip',id:'same'}, {type:'vod',id:'same'}, {type:'clip',id:'failed'}];
  selectedResults.add('clip:same');
  selectedResults.add('vod:same');
  queueTasks = [{type:'clip',sourceId:'same',status:'completed'},
    {type:'clip',sourceId:'failed',status:'failed'}];
  hideDownloadedResults();
  assert.strictEqual(searchResults.length, 2);
  assert.strictEqual(searchResults[0].type, 'vod');
  assert.strictEqual(selectedResults.has('clip:same'), false);
  assert.strictEqual(selectedResults.has('vod:same'), true);
`, { document, assert, Intl, Date, Set, Map });
console.log('✅ Studio: thời gian, tiến độ chỉnh sửa và ẩn video đã tải PASS.');
