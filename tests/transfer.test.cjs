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

async function openPage(t, { admin = false, rows = [], storage = {}, rpc, invoke, fetchPart } = {}) {
  const { window } = new JSDOM(html, { runScripts: 'outside-only' });
  t.after(() => window.close());
  const el = id => window.document.getElementById(id);
  const user = { id: 'u1', email: admin ? 'admin@example.org' : 'uploader@example.org' };
  window.PRIVATE_SEND_CONFIG = {
    SUPABASE_UPLOAD_EMAIL: 'uploader@example.org', SUPABASE_ADMIN_EMAIL: 'admin@example.org',
    SUPABASE_URL: 'https://test.invalid', SUPABASE_ANON_KEY: 'eyJ-test'
  };
  const downloads = [];
  const blobs = [];
  const calls = [];
  const deliveries = [];
  const requests = [];
  window.URL.createObjectURL = blob => { blobs.push(blob); return 'blob:test'; };
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
  window.fetch = async (url, options) => {
    requests.push([url, options.credentials]);
    const part = await fetchPart(url);
    return { ok: part !== null, blob: async () => new window.Blob([part]) };
  };
  let code = 0;
  const client = {
    auth: {
      getSession: async () => ({ data: { session: { user } } }),
      getUser: async () => ({ data: { user } }),
      signOut: async () => ({})
    },
    async rpc(name, args) {
      calls.push([name, args]);
      if (name === 'file_admin_list') {
        return { data: rows.map(row => ({ id: row.object_path, paths: [row.object_path], ...row })) };
      }
      if (rpc) return rpc(name, args);
      if (name === 'file_register') return { data: String(++code).padStart(3, '0') };
      throw new Error('Unexpected RPC ' + name);
    },
    functions: {
      async invoke(name, { body }) {
        deliveries.push({ ...body });
        if (name !== 'file-delivery') throw new Error('Unexpected function ' + name);
        if (invoke) return invoke(body);
        return { data: { ok: true } };
      }
    },
    storage: { from: () => storage }
  };
  // Inject only a fake SDK, skipping the CDN loader. Browser resources stay offline.
  const codeBody = source.slice(source.indexOf('const APP_CONFIG'));
  const api = window.Function('createClient', codeBody +
    '\nreturn { appendToQueue, uploadFile, logoutUpload, downloadWithCode };')(() => client);
  await nextTurn();
  const downloadedText = (index = 0) => new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blobs[index]);
  });
  return { ...api, el, window, downloads, blobs, calls, deliveries, requests, downloadedText };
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

test('failed split upload rolls back stored parts without publishing any code', async t => {
  const objects = new Set();
  const page = await openPage(t, { admin: true,
    storage: {
      async upload(path) {
        if (objects.size) return { error: new Error('part two failed') };
        objects.add(path);
        return {};
      },
      async remove([path]) { objects.delete(path); return { data: [{ name: path }] }; }
    }
  });
  page.appendToQueue([file('large.bin', 51 * 1024 * 1024)]);
  await page.uploadFile();
  assert.match(page.el('uploadStatus').textContent, /part two failed/);
  assert.equal(page.calls.some(([name]) => name === 'file_register'), false);
  assert.equal(objects.size, 0);
  assert.equal(page.el('generatedCode').textContent, '');
});

test('one code covers ordered 50 MiB parts, survives another upload and is erased on logout', async t => {
  const slices = [];
  const paths = [];
  const page = await openPage(t, { admin: true, storage: {
    async upload(path) { paths.push(path); return {}; }
  } });
  const MiB = 1024 * 1024;
  page.appendToQueue([{
    name: 'large.bin', size: 101 * MiB, type: 'application/octet-stream',
    slice(start, end) { slices.push([start, end]); return {}; }
  }]);
  await page.uploadFile();
  const registered = page.calls.filter(([name]) => name === 'file_register');
  assert.equal(registered.length, 1);
  const args = registered[0][1];
  assert.deepEqual(slices, [[0, 50 * MiB], [50 * MiB, 100 * MiB], [100 * MiB, 101 * MiB]]);
  assert.deepEqual(Array.from(args.p_paths), paths);
  assert.match(paths[0], /^v2\/[0-9a-f-]{36}\/001\.bin$/);
  assert.equal(paths[1], paths[0].replace('001.bin', '002.bin'));
  assert.equal(paths[2], paths[0].replace('001.bin', '003.bin'));
  assert.equal(args.p_original_name, 'large.bin');
  assert.equal(args.p_size_bytes, 101 * MiB);
  assert.equal(args.p_content_type, 'application/octet-stream');
  page.appendToQueue([file('small')]);
  await page.uploadFile();
  assert.equal(page.el('generatedCode').textContent, '001 - large.bin\n002 - small');
  await page.logoutUpload();
  assert.equal(page.el('generatedCode').textContent, '');
  assert.equal(page.el('uploadQueue').textContent, '');
  assert.equal(page.el('uploadBtn').disabled, true);
});

test('files beyond the 999-part server limit fail before any upload', async t => {
  let sent = false;
  const page = await openPage(t, { admin: true, storage: {
    async upload() { sent = true; throw new Error('unexpected upload'); }
  } });
  page.appendToQueue([file('oversize', 999 * 50 * 1024 * 1024 + 1)]);
  await page.uploadFile();
  assert.equal(sent, false);
  assert.match(page.el('uploadStatus').textContent, /999 parts/);
  assert.equal(page.calls.some(([name]) => name === 'file_register'), false);
});

test('lost registration response does not remove potentially registered objects', async t => {
  let removed = false;
  const page = await openPage(t, {
    storage: {
      upload: async () => ({}),
      remove: async () => { removed = true; return {}; }
    },
    rpc: async () => ({ status: 0, error: new Error('offline') })
  });
  page.appendToQueue([file('unconfirmed')]);
  await page.uploadFile();
  assert.equal(removed, false);
  assert.match(page.el('uploadStatus').textContent, /Check the admin log/);
});

test('expired entries are hidden without client-side removal', async t => {
  const rows = [{ created_at: new Date(Date.now() - 9 * 86400000).toISOString(), object_path: 'old' }];
  let removed = false;
  const page = await openPage(t, { admin: true, rows, storage: {
    async remove() { removed = true; }
  } });
  assert.deepEqual(page.calls.map(([name]) => name), ['file_admin_list']);
  assert.equal(removed, false);
  assert.equal(page.el('adminLogList').children.length, 0);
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

const claim = (code, urls = [code], size = null) => ({ data: {
  original_name: code + '.bin', content_type: 'application/octet-stream',
  urls, size_bytes: size, created_at: new Date().toISOString()
} });
const unavailable = { error: { context: { status: 404 } } };
const acknowledged = { data: { ok: true } };

test('multi-code download clears successes, refreshes missing parts only and acknowledges each file', async t => {
  let attempts = 0;
  const page = await openPage(t, {
    async invoke({ action, code }) {
      if (action === 'received') return acknowledged;
      if (code === '001') return claim(code);
      attempts++;
      return attempts > 2 ? unavailable : claim(code, ['A', 'B', 'C'].map(x => x + attempts), 3);
    },
    async fetchPart(url) { return url === 'B1' ? null : url[0]; }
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
  assert.deepEqual(page.deliveries.map(call => call.action), ['claim', 'received', 'claim']);
  await page.downloadWithCode();
  assert.equal(second.value, '');
  assert.equal(await page.downloadedText(1), 'ABC');
  assert.equal(page.blobs[1].type, 'application/octet-stream');
  assert.deepEqual(page.requests, ['001', 'A1', 'B1', 'B2', 'C2'].map(path => [path, 'omit']));
  assert.deepEqual(page.deliveries.map(call => call.action), ['claim', 'received', 'claim', 'claim', 'received']);
  const [a, ackA, b, retryB, ackB] = page.deliveries;
  assert.equal(a.receipt, ackA.receipt);
  assert.equal(b.receipt, retryB.receipt);
  assert.equal(ackB.receipt, retryB.receipt);
  assert.notEqual(a.receipt, b.receipt);
  assert.match(page.el('downloadStatus').textContent, /Browser received/);
  second.value = '002';
  await page.downloadWithCode();
  assert.notEqual(page.deliveries.at(-1).receipt, b.receipt);
  assert.match(page.el('downloadStatus').textContent, /already used/);
  assert.deepEqual(page.downloads, ['001.bin', '002.bin']);
});

test('a slow multipart transfer refreshes signed URLs between parts using only the existing receipt', async t => {
  let now = Date.now();
  let version = 0;
  const elapsed = [84, 2, 84, 2, 1];
  const page = await openPage(t, {
    async invoke({ action }) {
      if (action === 'received') return acknowledged;
      version++;
      return claim('025', ['A', 'B', 'C', 'D', 'E'].map(x => x + version), 5);
    },
    async fetchPart(url) {
      now += elapsed.shift() * 1000;
      return url[0];
    }
  });
  page.window.Date.now = () => now;
  page.el('downloadCodeInput').value = '025';
  await page.downloadWithCode();
  assert.deepEqual(page.deliveries.map(call => call.action), ['claim', 'refresh', 'refresh', 'received']);
  const receipt = page.deliveries[0].receipt;
  assert.deepEqual(page.deliveries[1], { action: 'refresh', receipt });
  assert.deepEqual(page.deliveries[2], { action: 'refresh', receipt });
  assert.deepEqual(page.requests.map(([url]) => url), ['A1', 'B1', 'C2', 'D2', 'E3']);
  assert.equal(await page.downloadedText(), 'ABCDE');
});

test('a failed refresh does not extend the two-minute manual retry window', async t => {
  let now = Date.now();
  const page = await openPage(t, {
    async invoke({ action }) {
      if (action === 'refresh') return { error: { context: { status: 503 } } };
      return page.deliveries.length === 1 ? claim('005', ['a', 'b'], 2) : unavailable;
    },
    async fetchPart(url) { now += 100000; return url; }
  });
  page.window.Date.now = () => now;
  page.el('downloadCodeInput').value = '005';
  await page.downloadWithCode();
  assert.match(page.el('downloadStatus').textContent, /Retry in this tab within 20s/);
  now += 21000;
  await page.downloadWithCode();
  assert.deepEqual(page.deliveries.map(call => call.action), ['claim', 'refresh', 'claim']);
  assert.notEqual(page.deliveries[0].receipt, page.deliveries[2].receipt);
  assert.equal(page.requests.length, 1);
  assert.equal(page.downloads.length, 0);
});

test('truncated bytes do not produce a file or receipt until the size matches', async t => {
  let size = 2;
  const page = await openPage(t, {
    invoke: async ({ action, code }) => action === 'claim' ? claim(code, ['file'], 3) : acknowledged,
    fetchPart: async () => 'abc'.slice(0, size)
  });
  page.el('downloadCodeInput').value = '045';
  await page.downloadWithCode();
  assert.equal(page.downloads.length, 0);
  assert.deepEqual(page.deliveries.map(call => call.action), ['claim']);
  size = 3;
  await page.downloadWithCode();
  assert.equal(await page.downloadedText(), 'abc');
  assert.equal(page.deliveries.at(-1).action, 'received');
});

test('same receipt recovers a lost claim response and a failed acknowledgment never starts another download', async t => {
  let claims = 0;
  let receipts = 0;
  const page = await openPage(t, {
    async invoke({ action, code }) {
      if (action === 'received') return ++receipts === 1 ? { data: { error: 'offline' } } : acknowledged;
      if (!claims++) throw new Error('lost claim');
      return claim(code);
    },
    fetchPart: async () => 'legacy'
  });
  const input = page.el('downloadCodeInput');
  input.value = '045678';
  await page.downloadWithCode();
  assert.match(page.el('downloadStatus').textContent, /Retry in this tab/);
  await page.downloadWithCode();
  assert.match(page.el('downloadStatus').textContent, /resend only the receipt/);
  await page.downloadWithCode();
  assert.equal(input.value, '');
  assert.equal(new Set(page.deliveries.map(call => call.receipt)).size, 1);
  assert.deepEqual(page.deliveries.map(call => call.action), ['claim', 'claim', 'received', 'received']);
  assert.deepEqual(page.downloads, ['045678.bin']);
  assert.equal(await page.downloadedText(), 'legacy');
});

test('failed receipt expires after two minutes, even when timers are delayed', async t => {
  let calls = 0;
  const page = await openPage(t, {
    invoke: async () => ++calls === 1 ? claim('003') : unavailable,
    fetchPart: async () => null
  });
  page.el('downloadCodeInput').value = '003';
  await page.downloadWithCode();
  assert.match(page.el('downloadStatus').textContent, /Retry in this tab/);
  page.window.Date.now = () => Date.now() + 121000;
  await page.downloadWithCode();
  assert.equal(calls, 2);
  assert.notEqual(page.deliveries[0].receipt, page.deliveries[1].receipt);
  assert.match(page.el('downloadStatus').textContent, /already used/);
});

test('rate limiting does not start a download or claim completion', async t => {
  const page = await openPage(t, { invoke: async () => ({ error: { context: { status: 429 } } }) });
  page.el('downloadCodeInput').value = '003';
  await page.downloadWithCode();
  assert.match(page.el('downloadStatus').textContent, /Too many requests/);
  assert.equal(page.requests.length, 0);
  assert.equal(page.downloads.length, 0);
});

test('admin first confirms, reissues a used code without reupload, revokes, then reissues again', async t => {
  const now = new Date().toISOString();
  const rows = [{ id: 'legacy:key', original_name: 'old.txt', code: '123456', paths: ['old'],
    created_at: now, code_used_at: now, received_at: now }];
  const page = await openPage(t, { admin: true, rows,
    async rpc(name, args) {
      if (name === 'file_revoke') return { data: true };
      return { data: args.p_expected_code === '123456' ? '009' : '000' };
    }
  });
  const list = page.el('adminLogList');
  const click = async action => {
    list.querySelector('[data-action="' + action + '"]').click();
    await nextTurn();
  };
  assert.match(list.textContent, /Browser received/);
  page.window.confirm = () => false;
  await click('reissue');
  assert.equal(page.calls.length, 1);
  page.window.confirm = () => true;
  await click('reissue');
  assert.match(list.textContent, /Active/);
  assert.equal(list.querySelector('.admin-transfer-code').textContent, '009');
  page.window.confirm = () => false;
  await click('revoke');
  assert.equal(page.calls.length, 2);
  page.window.confirm = () => true;
  await click('revoke');
  assert.match(list.textContent, /Revoked/);
  assert.equal(list.querySelector('.admin-transfer-code'), null);
  await click('reissue');
  assert.equal(list.querySelector('.admin-transfer-code').textContent, '000');
  assert.deepEqual(page.calls.slice(1).map(([name, args]) => [name, args.p_id, args.p_expected_code]), [
    ['file_reissue', 'legacy:key', '123456'], ['file_revoke', 'legacy:key', '009'], ['file_reissue', 'legacy:key', '009']
  ]);
  assert.equal(page.deliveries.length, 0);
});

test('admin assembles ordered parts via Storage without consuming a user code', async t => {
  const now = new Date().toISOString();
  const rows = [{ id: 'new:key', code: '021', original_name: 'big.dat', created_at: now, code_used_at: now,
    paths: ['first', 'second'], size_bytes: 3 }];
  const paths = [];
  let interrupt = true;
  const page = await openPage(t, { admin: true, rows, storage: {
    async download(path) {
      paths.push(path);
      if (path === 'second' && interrupt) { interrupt = false; return { error: new Error('offline') }; }
      return { data: new page.window.Blob([path === 'first' ? 'ab' : 'c']) };
    }
  } });
  const list = page.el('adminLogList');
  assert.match(list.textContent, /receipt pending/);
  const download = list.querySelector('[data-action="download"]');
  download.click();
  await nextTurn();
  assert.equal(page.downloads.length, 0);
  download.click();
  await nextTurn();
  assert.deepEqual(page.downloads, ['big.dat']);
  assert.deepEqual(paths, ['first', 'second', 'second']);
  assert.equal(await page.downloadedText(), 'abc');
  assert.equal(page.deliveries.length, 0);
});
