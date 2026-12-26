const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { JSDOM } = require('jsdom');

const read = name => readFileSync(join(__dirname, '..', name), 'utf8');
const source = read('app.js');
const html = read('index.html');
const file = (name, size = 10) => ({ name, size, slice: () => ({ name }) });

async function openPage(t, { admin = false, rows = [], storage = {}, rpc } = {}) {
  const { window } = new JSDOM(html, { runScripts: 'outside-only' });
  t.after(() => window.close());
  const el = id => window.document.getElementById(id);
  const user = { id: 'u1', email: admin ? 'admin@example.org' : 'uploader@example.org' };
  window.PRIVATE_SEND_CONFIG = {
    SUPABASE_UPLOAD_EMAIL: 'uploader@example.org', SUPABASE_ADMIN_EMAIL: 'admin@example.org',
    SUPABASE_URL: 'https://test.invalid', SUPABASE_ANON_KEY: 'eyJ-test'
  };
  const downloads = [];
  window.URL.createObjectURL = () => 'blob:test';
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
  const client = {
    auth: {
      getSession: async () => ({ data: { session: { user } } }),
      getUser: async () => ({ data: { user } }),
      signOut: async () => ({})
    },
    rpc: rpc || (async () => ({})),
    storage: { from: () => storage },
    from() {
      let result = [...rows];
      return {
        select() { return this; },
        lt(key, cutoff) { result = result.filter(row => row[key] < cutoff); return this; },
        order(key, { ascending }) {
          result.sort((a, b) => (ascending ? 1 : -1) * a[key].localeCompare(b[key]));
          return this;
        },
        async limit(n) { return { data: result.slice(0, n) }; },
        delete() { return this; },
        async eq(key, value) {
          const index = rows.findIndex(row => row[key] === value);
          if (index >= 0) rows.splice(index, 1);
          return { count: index >= 0 ? 1 : 0 };
        }
      };
    }
  };
  // Inject only a fake SDK, skipping the CDN loader. Browser resources stay offline.
  const code = source.slice(source.indexOf('const APP_CONFIG'));
  const api = window.Function('createClient', code +
    '\nreturn { appendToQueue, uploadFile, logoutUpload, downloadWithCode };')(() => client);
  await nextTurn();
  return { ...api, el, window, downloads };
}

test('the two entry points use identical transfer logic', () => {
  assert.equal(read('public/app.js'), source);
});

test('neither page sets the old browser tab title', () => {
  for (const page of [html, read('public/index.html')]) {
    assert.doesNotMatch(page, /<title>\s*Private Send\s*<\/title>/i);
  }
});

test('only the admin log shows unused 3-digit codes, preserving leading zeros', async t => {
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 8 * 86400000).toISOString();
  const rows = [
    { original_name: 'ready.txt', code: '007', code_used_at: null, created_at: now },
    { original_name: 'zero.txt', code: '000', code_used_at: null, created_at: now },
    { original_name: 'used.txt', code: '892', code_used_at: now, created_at: now },
    { original_name: 'legacy.txt', code: '123456', code_used_at: null, created_at: now },
    { original_name: 'expired.txt', code: '753', code_used_at: null, created_at: old }
  ].map(row => ({ ...row, object_path: row.original_name }));
  const normal = await openPage(t, { rows });
  assert.ok(normal.el('adminPanel').classList.contains('hidden'));
  assert.equal(normal.el('adminLogList').children.length, 0);

  const admin = await openPage(t, { admin: true, rows, storage: {
    remove: async ([path]) => ({ data: [{ name: path }] })
  } });
  const list = admin.el('adminLogList');
  const displayed = () => Array.from(list.querySelectorAll('.admin-transfer-code'), el => el.textContent);
  assert.ok(!admin.el('adminPanel').classList.contains('hidden'));
  assert.deepEqual(displayed(), ['007', '000']);
  const headers = Array.from(list.querySelectorAll('.admin-log-head'), el => el.textContent);
  assert.match(headers.find(line => line.includes('ready.txt')), /007/);
  assert.doesNotMatch(headers.find(line => line.includes('used.txt')), /892/);
  assert.doesNotMatch(headers.find(line => line.includes('legacy.txt')), /123|456/);
  assert.doesNotMatch(list.textContent, /expired\.txt/);

  rows[0].code_used_at = now;
  admin.el('adminRefreshBtn').click();
  await nextTurn();
  assert.deepEqual(displayed(), ['000']);
  await admin.logoutUpload();
  assert.equal(list.children.length, 0);
});

for (const action of ['remove', 'clear']) {
  test(action + ' skips pending files without interrupting the active file', async t => {
    const uploaded = [];
    const gate = Promise.withResolvers();
    const page = await openPage(t, { storage: {
      async upload(path, part) { uploaded.push(part.name); await gate.promise; return {}; }
    } });
    page.appendToQueue([file('A'), file('B')]);
    const upload = page.uploadFile();
    await nextTurn();
    assert.deepEqual(uploaded, ['A']);
    if (action === 'clear') page.el('clearQueueBtn').click();
    else page.el('uploadQueue').querySelector('[data-action="remove"]').click();
    page.appendToQueue([file('C')]);
    const duplicate = page.uploadFile();
    gate.resolve();
    await Promise.all([upload, duplicate]);
    assert.deepEqual(uploaded, ['A']);
    assert.match(page.el('generatedCode').textContent, / - A$/);
    await page.uploadFile();
    assert.deepEqual(uploaded, ['A', 'C']);
  });
}

test('failed split upload rolls back stored parts and registered rows together', async t => {
  const rows = [];
  const objects = new Set();
  const page = await openPage(t, { admin: true, rows,
    storage: {
      async upload(path) { objects.add(path); return {}; },
      async remove([path]) { objects.delete(path); return { data: [{ name: path }] }; }
    },
    async rpc(name, args) {
      if (rows.length) return { error: new Error('part two failed') };
      rows.push({ object_path: args.p_object_path });
      return {};
    }
  });
  page.appendToQueue([file('large.bin', 51 * 1024 * 1024)]);
  await page.uploadFile();
  assert.match(page.el('uploadStatus').textContent, /part two failed/);
  assert.equal(rows.length, 0);
  assert.equal(objects.size, 0);
  assert.equal(page.el('generatedCode').textContent, '');
});

test('all part codes survive a later upload and are erased on logout', async t => {
  const page = await openPage(t, { admin: true, storage: { upload: async () => ({}) } });
  page.appendToQueue([file('large.bin', 51 * 1024 * 1024)]);
  await page.uploadFile();
  page.appendToQueue([file('small')]);
  await page.uploadFile();
  assert.match(page.el('generatedCode').textContent, /^\d{3} - large\.bin\.001\n\d{3} - large\.bin\.002\n\d{3} - small$/);
  await page.logoutUpload();
  assert.equal(page.el('generatedCode').textContent, '');
  assert.equal(page.el('uploadQueue').textContent, '');
  assert.equal(page.el('uploadBtn').disabled, true);
});

test('expiry scans beyond the latest 200 and keeps metadata when Storage fails', async t => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    created_at: new Date().toISOString(), object_path: 'fresh' + i
  }));
  const expired = new Date(Date.now() - 9 * 86400000).toISOString();
  for (const object_path of ['first', 'second']) rows.push({ created_at: expired, object_path });
  const page = await openPage(t, { admin: true, rows, storage: {
    async remove([path]) {
      return path === 'first' ? { error: new Error('offline') } : { data: [{ name: path }] };
    }
  } });
  assert.equal(rows.length, 201);
  assert.equal(rows.at(-1).object_path, 'first');
  assert.match(page.el('adminLogStatus').textContent, /1 expired/);
});

test('paste handles 3- and 6-digit codes before maxlength truncation', async t => {
  const { el, window } = await openPage(t);
  const paste = new window.Event('paste', { bubbles: true, cancelable: true });
  paste.clipboardData = { getData: () => '001 234567\n890' };
  el('downloadCodeInput').dispatchEvent(paste);
  assert.ok(paste.defaultPrevented);
  const inputs = window.document.querySelectorAll('.download-code-input');
  assert.deepEqual(Array.from(inputs, input => input.value), ['001', '234567', '890']);
});

test('partial downloads retry only failed bytes and never reuse a successful receipt', async t => {
  const consumed = [];
  let interrupt = true;
  const page = await openPage(t, {
    async rpc(name, { p_code }) {
      const used = consumed.includes(p_code);
      consumed.push(p_code);
      return { data: used ? [] : [{ object_path: p_code, original_name: p_code, created_at: new Date().toISOString() }] };
    },
    storage: { async download(path) {
      if (path === '002' && interrupt) { interrupt = false; return { error: new Error('offline') }; }
      return { data: path };
    } }
  });
  const first = page.el('downloadCodeInput');
  first.value = '001';
  page.el('addDownloadCodeBtn').click();
  const second = page.el('downloadCodeRows').querySelectorAll('input')[1];
  second.value = '002';
  await Promise.all([page.downloadWithCode(), page.downloadWithCode()]);
  assert.equal(first.value, '');
  assert.equal(second.value, '002');
  assert.match(page.el('downloadStatus').textContent, /Retry in this tab/);
  await page.downloadWithCode();
  assert.deepEqual(consumed, ['001', '002']);
  second.value = '002';
  await page.downloadWithCode();
  assert.deepEqual(consumed, ['001', '002', '002']);
  assert.deepEqual(page.downloads, ['001', '002']);
});

test('failed receipt expires after two minutes, even when timers are delayed', async t => {
  let calls = 0;
  const page = await openPage(t, {
    async rpc() {
      calls++;
      return { data: calls === 1 ? [{ object_path: 'file', created_at: new Date().toISOString() }] : [] };
    },
    storage: { download: async () => ({ error: new Error('offline') }) }
  });
  page.el('downloadCodeInput').value = '003';
  await page.downloadWithCode();
  assert.match(page.el('downloadStatus').textContent, /Retry in this tab/);
  page.window.Date.now = () => Date.now() + 121000;
  await page.downloadWithCode();
  assert.equal(calls, 2);
  assert.match(page.el('downloadStatus').textContent, /already used/);
});
