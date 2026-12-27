async function loadSupabaseCreateClient() {
  const cdnCandidates = [
    'https://esm.sh/@supabase/supabase-js@2',
    'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm',
    'https://unpkg.com/@supabase/supabase-js@2/dist/module/index.js'
  ];

  for (const url of cdnCandidates) {
    try {
      const mod = await import(url);
      if (typeof mod.createClient === 'function') return mod.createClient;
    } catch {
      // try next CDN
    }
  }

  throw new Error('Could not load Supabase SDK from CDN. Check your network/firewall and try again.');
}

const createClient = await loadSupabaseCreateClient();

const APP_CONFIG = globalThis.PRIVATE_SEND_CONFIG || {};

// ====== CHANGE THESE 4 VALUES ======
const SUPABASE_URL = APP_CONFIG.SUPABASE_URL || 'https://pnyimurfileqbesoasdl.supabase.co';
const SUPABASE_ANON_KEY = APP_CONFIG.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBueWltdXJmaWxlcWJlc29hc2RsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU0NDczMzAsImV4cCI6MjA5MTAyMzMzMH0.HCj5kpgu0D5b4-b02OkejdJrLdo4XX-ZrfzJ8ceW7UY';
const SUPABASE_UPLOAD_EMAIL = APP_CONFIG.SUPABASE_UPLOAD_EMAIL || 'upload-user@example.com';
const SUPABASE_ADMIN_EMAIL = APP_CONFIG.SUPABASE_ADMIN_EMAIL || 'admin@email.com';
// ===================================

const BUCKET = 'private-send-files';
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
const SPLIT_PART_BYTES = 50 * 1024 * 1024; // 50MB per part
const MAX_UPLOAD_PARTS = 999; // file_register uses three-digit part numbers
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const CODE_LENGTH = 3;
const LEGACY_CODE_LENGTH = 6;
const MAX_DOWNLOAD_CODES = 10;
const DOWNLOAD_RETRY_MS = 2 * 60 * 1000;
const URL_REFRESH_MS = 85 * 1000;
const pendingDownloads = new Map();
const pendingAdminDownloads = new Map();

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const hasValidSupabaseConfig = isValidHttpUrl(SUPABASE_URL) && /^eyJ/.test(String(SUPABASE_ANON_KEY || ''));
const CONFIG_ERROR_MESSAGE = hasValidSupabaseConfig
  ? ''
  : 'Invalid Supabase config. Set valid SUPABASE_URL (http/https) and SUPABASE_ANON_KEY first.';

const supabase = hasValidSupabaseConfig ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;
const supabasePublic = hasValidSupabaseConfig
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false
      }
    })
  : null;

const downloadCodeInput = document.getElementById('downloadCodeInput');
const downloadCodeRows = document.getElementById('downloadCodeRows');
const addDownloadCodeBtn = document.getElementById('addDownloadCodeBtn');
const downloadBtn = document.getElementById('downloadBtn');
const downloadStatus = document.getElementById('downloadStatus');

const uploadLoginPasswordInput = document.getElementById('uploadLoginPasswordInput');
const uploadLoginBtn = document.getElementById('uploadLoginBtn');
const uploadLogoutBtn = document.getElementById('uploadLogoutBtn');
const uploadAuthStatus = document.getElementById('uploadAuthStatus');

const fileInput = document.getElementById('fileInput');
const dropZone = document.getElementById('dropZone');
const selectedFileName = document.getElementById('selectedFileName');
const uploadBtn = document.getElementById('uploadBtn');
const uploadActions = document.getElementById('uploadActions');
const uploadHint = document.getElementById('uploadHint');
const uploadStatus = document.getElementById('uploadStatus');
const generatedCode = document.getElementById('generatedCode');
const uploadQueue = document.getElementById('uploadQueue');
const clearQueueBtn = document.getElementById('clearQueueBtn');

const adminPanel = document.getElementById('adminPanel');
const adminRefreshBtn = document.getElementById('adminRefreshBtn');
const adminLogStatus = document.getElementById('adminLogStatus');
const adminLogList = document.getElementById('adminLogList');

let uploadUser = null;
let adminUser = null;
let selectedUploadFiles = [];
let uploadFileQueue = [];
let awaitingAdminPassword = false;
let uploadInProgress = false;

function setStatus(target, message, error = false) {
  if (!target) return;
  target.textContent = message;
  target.style.color = error ? 'var(--danger)' : 'var(--text-muted)';
}

function ensureSupabaseReady(statusTarget = null) {
  if (hasValidSupabaseConfig && supabase && supabasePublic) return true;
  if (statusTarget) setStatus(statusTarget, CONFIG_ERROR_MESSAGE, true);
  return false;
}

function updateSelectedFileName(files) {
  if (!selectedFileName) return;
  if (!files || !files.length) {
    selectedFileName.textContent = '';
    return;
  }

  if (files.length === 1) {
    selectedFileName.textContent = cleanFileName(files[0].name);
    return;
  }

  selectedFileName.textContent = `${files.length}`;
}

function makeQueueId(file) {
  return `${file.name}__${file.size}__${file.lastModified}__${crypto.randomUUID()}`;
}

function queueSummary(item) {
  const statusLabel = {
    queued: 'Queued',
    uploading: `Uploading ${item.progress || 0}%`,
    uploaded: `Uploaded · ${item.transfer?.code || item.transfer?.status || 'complete'}`,
    failed: `Failed${item.error ? `: ${item.error}` : ''}`
  };
  return statusLabel[item.status] || 'Queued';
}

function renderUploadQueue() {
  if (!uploadQueue) return;
  uploadQueue.innerHTML = '';
  if (clearQueueBtn) clearQueueBtn.style.display = uploadFileQueue.length ? 'inline-block' : 'none';

  for (const item of uploadFileQueue) {
    const row = document.createElement('div');
    row.className = 'upload-queue-item';

    const name = document.createElement('span');
    name.textContent = cleanFileName(item.file.name);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'queue-remove-btn';
    removeBtn.dataset.queueId = item.id;
    removeBtn.dataset.action = 'remove';
    removeBtn.textContent = '×';

    const status = document.createElement('span');
    status.className = 'upload-queue-status';
    status.textContent = queueSummary(item);

    const actions = document.createElement('div');
    actions.className = 'upload-queue-actions';

    if (item.status === 'failed') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'queue-retry-btn';
      retryBtn.dataset.queueId = item.id;
      retryBtn.dataset.action = 'retry';
      retryBtn.textContent = 'Retry';
      actions.appendChild(retryBtn);
    }

    if (item.status !== 'uploading') {
      actions.appendChild(removeBtn);
    }

    const left = document.createElement('div');
    left.className = 'upload-queue-left';
    left.appendChild(name);
    left.appendChild(status);

    row.appendChild(left);
    row.appendChild(actions);
    uploadQueue.appendChild(row);
  }
}

function syncSelectionUI() {
  selectedUploadFiles = uploadFileQueue.map((item) => item.file);
  updateSelectedFileName(selectedUploadFiles);
  generatedCode.textContent = uploadFileQueue
    .filter((item) => item.transfer?.code)
    .map(({ transfer }) => `${transfer.code} - ${transfer.name}`)
    .join('\n');
  renderUploadQueue();
}

function appendToQueue(files) {
  if (!files?.length) return;
  const additions = files.map((file) => ({
    id: makeQueueId(file),
    file,
    status: 'queued',
    progress: 0,
    transfer: null,
    error: ''
  }));
  uploadFileQueue = [...uploadFileQueue, ...additions];
  syncSelectionUI();
}

function removeFromQueue(queueId) {
  uploadFileQueue = uploadFileQueue.filter((item) => item.id !== queueId || item.status === 'uploading');
  syncSelectionUI();
}

function updateQueueItem(queueId, patch) {
  uploadFileQueue = uploadFileQueue.map((item) => (item.id === queueId ? { ...item, ...patch } : item));
  syncSelectionUI();
}

function clearQueue() {
  // A file already in flight must finish, including all its parts.
  uploadFileQueue = uploadFileQueue.filter((item) => item.status === 'uploading');
  syncSelectionUI();
}

function onlyDigits(value) {
  return String(value || '').replace(/\D/g, '').slice(0, LEGACY_CODE_LENGTH);
}

function getDownloadInputs() {
  return Array.from(document.querySelectorAll('.download-code-input'));
}

function getDownloadCodes() {
  return getDownloadInputs()
    .map((input) => onlyDigits(input.value))
    .filter(Boolean);
}

function updateAddDownloadCodeButton() {
  if (!addDownloadCodeBtn) return;
  addDownloadCodeBtn.disabled = getDownloadInputs().length >= MAX_DOWNLOAD_CODES;
}

function addDownloadCodeInput(value = '') {
  if (!downloadCodeRows) return null;
  if (getDownloadInputs().length >= MAX_DOWNLOAD_CODES) {
    setStatus(downloadStatus, `Maximum ${MAX_DOWNLOAD_CODES} values at once.`, true);
    updateAddDownloadCodeButton();
    return null;
  }

  const row = document.createElement('div');
  row.className = 'download-code-row';

  const input = document.createElement('input');
  input.className = 'download-code-input';
  input.maxLength = LEGACY_CODE_LENGTH;
  input.inputMode = 'numeric';
  input.value = onlyDigits(value);

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'small-icon-btn';
  removeBtn.setAttribute('aria-label', 'Remove code');
  removeBtn.textContent = '×';
  removeBtn.addEventListener('click', () => {
    if (downloadBtn.disabled) return;
    row.remove();
    const inputs = getDownloadInputs();
    if (!inputs.length) addDownloadCodeInput();
    updateAddDownloadCodeButton();
  });

  row.appendChild(input);
  row.appendChild(removeBtn);
  downloadCodeRows.appendChild(row);
  updateAddDownloadCodeButton();
  input.focus();
  return input;
}

function handleDownloadCodeInput(event) {
  const target = event.target;
  if (target instanceof HTMLInputElement) target.value = onlyDigits(target.value);
}

// Read the clipboard before the browser truncates it to maxlength="6".
function handleCodePaste(event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  const raw = event.clipboardData?.getData('text')?.trim();
  if (!raw || /^\d{1,6}$/.test(raw)) return;
  event.preventDefault();
  const codes = /^\d+$/.test(raw) && raw.length % CODE_LENGTH === 0
    ? raw.match(/\d{3}/g) : raw.split(/[\s,;|]+/);
  if (!codes.every((code) => /^(?:\d{3}|\d{6})$/.test(code))) {
    setStatus(downloadStatus, 'Paste complete 3 or 6 digit codes.', true);
    return;
  }
  const fields = getDownloadInputs();
  const empty = fields.filter((field) => field !== input && !field.value);
  const capacity = 1 + empty.length + MAX_DOWNLOAD_CODES - fields.length;
  if (codes.length > capacity) {
    setStatus(downloadStatus, `Maximum ${MAX_DOWNLOAD_CODES} values at once.`, true);
    return;
  }
  input.value = codes.shift();
  for (const code of codes) {
    const field = empty.shift() || addDownloadCodeInput();
    field.value = code;
  }
  setStatus(downloadStatus, '');
}

function cleanFileName(name) {
  const cleaned = String(name || 'file.bin')
    .normalize('NFC')
    .replace(/[\/\\]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '_')
    .trim();

  return cleaned || 'file.bin';
}

function cleanAsciiExtension(name) {
  const match = cleanFileName(name).match(/\.([a-zA-Z0-9]{1,16})$/);
  return match ? `.${match[1].toLowerCase()}` : '';
}

function isFresh(createdAt) {
  const age = Date.now() - new Date(createdAt).getTime();
  return Number.isFinite(age) && age <= RETENTION_MS;
}

// Retain only complete chunks. Blob composition avoids copying the entire
// file into a contiguous JavaScript array buffer.
async function assembleFile(transfer, sources, parts, readPart, status) {
  if (!Array.isArray(sources) || !sources.length) throw new Error('Missing file parts.');
  const total = transfer.size_bytes;
  const checkChunks = total != null && Math.max(1, Math.ceil(total / SPLIT_PART_BYTES)) === sources.length;
  for (let i = parts.length; i < sources.length; i += 1) {
    if (sources.length > 1) setStatus(status, `Receiving part ${i + 1} of ${sources.length}…`);
    const part = await readPart(sources[i], i);
    if (!(part instanceof Blob)) throw new Error('Missing file data.');
    if (checkChunks && part.size !== Math.min(SPLIT_PART_BYTES, total - i * SPLIT_PART_BYTES)) {
      throw new Error(`Part ${i + 1} has the wrong size.`);
    }
    parts.push(part);
  }
  const file = new Blob(parts, { type: transfer.content_type || 'application/octet-stream' });
  if (total != null && file.size !== total) {
    parts.length = 0;
    throw new Error('The received size does not match the original file.');
  }
  return file;
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = cleanFileName(filename);
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

function refreshUploadAuthUI() {
  const loggedInUploader = Boolean(uploadUser);
  const loggedInAdmin = Boolean(adminUser);
  const canUpload = loggedInUploader || loggedInAdmin;

  if (uploadBtn) uploadBtn.disabled = !canUpload || uploadInProgress;
  if (fileInput) fileInput.disabled = !canUpload;

  if (uploadLogoutBtn) uploadLogoutBtn.style.display = loggedInUploader || loggedInAdmin ? 'inline-block' : 'none';
  if (uploadActions) uploadActions.classList.toggle('hidden', !canUpload);
  if (uploadHint) uploadHint.style.display = loggedInUploader || loggedInAdmin ? 'none' : 'block';
  if (adminPanel) adminPanel.classList.toggle('hidden', !loggedInAdmin);

  if (loggedInUploader) {
    setStatus(uploadAuthStatus, '●');
  } else if (loggedInAdmin) {
    setStatus(uploadAuthStatus, '●●');
  } else {
    setStatus(uploadAuthStatus, '');
  }

}

async function loginForUploadOrAdmin() {
  if (uploadLoginBtn.disabled || uploadInProgress) return;
  if (!ensureSupabaseReady(uploadAuthStatus)) {
    return;
  }

  uploadLoginBtn.disabled = true;

  try {
    const authValue = String(uploadLoginPasswordInput.value || '');

    if (awaitingAdminPassword) {
      if (authValue.trim().toLowerCase() === 'admin') {
        awaitingAdminPassword = false;
        uploadLoginPasswordInput.value = '';
        setStatus(uploadAuthStatus, 'Admin mode canceled. Enter upload password or type admin again.');
        return;
      }

      if (!authValue) {
        setStatus(uploadAuthStatus, 'Admin password needed.', true);
        return;
      }
      const { data, error } = await supabase.auth.signInWithPassword({
        email: SUPABASE_ADMIN_EMAIL,
        password: authValue
      });

      if (error) throw error;
      if (uploadUser) clearUploadSession();
      adminUser = data.user;
      uploadUser = null;
      uploadLoginPasswordInput.value = '';
      awaitingAdminPassword = false;
      refreshUploadAuthUI();
      setStatus(uploadStatus, '●●');
      adminRefreshBtn.disabled = false;
      void loadAdminLogs();
      return;
    }

    if (authValue.trim().toLowerCase() === 'admin') {
      awaitingAdminPassword = true;
      uploadLoginPasswordInput.value = '';
      setStatus(uploadAuthStatus, 'Admin mode. Enter admin password, then press Enter again.');
      return;
    }

    const password = authValue;
    if (!password) {
      setStatus(uploadAuthStatus, 'Enter upload account password.', true);
      return;
    }

    const { data, error } = await supabase.auth.signInWithPassword({
      email: SUPABASE_UPLOAD_EMAIL,
      password
    });

    if (error) throw error;
    if (adminUser) clearUploadSession();
    uploadUser = data.user;
    adminUser = null;
    uploadLoginPasswordInput.value = '';
    awaitingAdminPassword = false;
    refreshUploadAuthUI();
    setStatus(uploadStatus, '●');
  } catch (error) {
    setStatus(uploadAuthStatus, error.message || 'Login failed.', true);
  } finally {
    uploadLoginBtn.disabled = false;
  }
}

function clearUploadSession() {
  for (const id of pendingAdminDownloads.keys()) forgetAdminDownload(id);
  uploadUser = null;
  adminUser = null;
  uploadFileQueue = [];
  awaitingAdminPassword = false;
  fileInput.value = '';
  syncSelectionUI();
  uploadLoginPasswordInput.value = '';
  if (adminLogList) adminLogList.innerHTML = '';
  if (adminRefreshBtn) adminRefreshBtn.disabled = false;
  setStatus(adminLogStatus, '');
  refreshUploadAuthUI();
  setStatus(uploadStatus, '');
}

async function logoutUpload() {
  if (uploadInProgress || uploadLoginBtn.disabled) return;
  uploadLoginBtn.disabled = true;
  clearUploadSession();
  try {
    const result = await supabase.auth.signOut();
    if (result?.error) throw result.error;
  } catch (error) {
    setStatus(uploadAuthStatus, error.message || 'Could not confirm sign-out.', true);
  } finally {
    uploadLoginBtn.disabled = false;
  }
}

async function uploadSingleFile(queueItem) {
  const { file } = queueItem;
  updateQueueItem(queueItem.id, { status: 'uploading', progress: 0, error: '' });
  if (file.size > MAX_UPLOAD_BYTES && !adminUser) throw new Error('Over 50MB is admin-only.');

  const paths = [];
  const totalParts = Math.max(1, Math.ceil(file.size / SPLIT_PART_BYTES));
  if (totalParts > MAX_UPLOAD_PARTS) {
    throw new Error(`File is too large. Maximum ${MAX_UPLOAD_PARTS} parts of 50 MiB each.`);
  }
  const uploadId = crypto.randomUUID();
  const extension = cleanAsciiExtension(file.name);
  const name = cleanFileName(file.name);
  let registrationPending = false;

  try {
    for (let index = 0; index < totalParts; index += 1) {
      const start = index * SPLIT_PART_BYTES;
      const part = file.slice(start, Math.min(file.size, start + SPLIT_PART_BYTES));
      const path = `v2/${uploadId}/${String(index + 1).padStart(3, '0')}${extension}`;
      const { error } = await supabase.storage.from(BUCKET).upload(path, part, { upsert: false });
      if (error) throw error;
      paths.push(path);
      updateQueueItem(queueItem.id, { progress: Math.floor(95 * paths.length / totalParts) });
    }

    // Publish a single transfer only when every part is in Storage.
    registrationPending = true;
    const { data: code, error, status } = await supabase.rpc('file_register', {
      p_paths: paths,
      p_original_name: name,
      p_content_type: file.type || 'application/octet-stream',
      p_size_bytes: file.size
    });
    if (error) {
      // A network interruption can hide a successful commit.
      registrationPending = status === 0 || status >= 500;
      throw error;
    }
    if (typeof code !== 'string' || !/^\d{3}$/.test(code)) throw new Error('Missing transfer code.');
    return { name, code };
  } catch (error) {
    if (registrationPending) {
      throw new Error('Registration result unknown. Check the admin log before retrying.');
    }
    let failures = 0;
    for (const path of paths) {
      try {
        const result = await supabase.storage.from(BUCKET).remove([path]);
        if (result.error || !result.data?.length) failures += 1;
      } catch {
        failures += 1;
      }
    }
    if (failures) {
      throw new Error(`${error.message || 'Upload failed.'} Cleanup incomplete for ${failures} part(s). Contact the admin.`);
    }
    throw error;
  }
}

async function uploadFile() {
  if (uploadInProgress || uploadLoginBtn.disabled) return;
  if (!ensureSupabaseReady(uploadStatus)) return;
  const queuedItems = uploadFileQueue.filter((item) => item.status === 'queued');
  const canUpload = Boolean(uploadUser || adminUser);

  if (!canUpload) {
    setStatus(uploadStatus, 'Upload access required first.', true);
    return;
  }

  if (!queuedItems.length) {
    setStatus(uploadStatus, 'No queued items to upload.', true);
    return;
  }

  for (const { file } of queuedItems) {
    if (file.size > MAX_UPLOAD_BYTES && !adminUser) {
      setStatus(uploadStatus, `Item too large for this account (max 50 MB): ${cleanFileName(file.name)}`, true);
      return;
    }
  }

  uploadInProgress = true;
  uploadBtn.disabled = true;
  uploadLogoutBtn.disabled = true;
  uploadLoginBtn.disabled = true;
  setStatus(uploadStatus, 'Working...');

  try {
    const { data: userInfo, error: authError } = await supabase.auth.getUser();
    if (!userInfo?.user || userInfo.user.id !== (adminUser || uploadUser).id) {
      clearUploadSession();
      throw new Error('Session expired. Re-enter access.');
    }
    if (authError) throw authError;

    let uploaded = 0;
    const failed = [];

    for (const { id } of queuedItems) {
      // Allow removal while another file is uploading. New files wait for the next batch.
      const item = uploadFileQueue.find((entry) => entry.id === id && entry.status === 'queued');
      if (!item) continue;
      try {
        const transfer = await uploadSingleFile(item);
        updateQueueItem(item.id, { status: 'uploaded', transfer, progress: 100, error: '' });
        uploaded += 1;
      } catch (error) {
        const msg = error.message || 'failed';
        updateQueueItem(item.id, { status: 'failed', error: msg, progress: 0 });
        failed.push(`${cleanFileName(item.file.name)} (${msg})`);
      }
    }

    if (!uploaded) {
      if (failed.length) throw new Error(failed[0]);
      setStatus(uploadStatus, 'Upload canceled.');
      return;
    }

    const successText = `${uploaded} file(s) uploaded.`;
    const failText = failed.length ? ` ${failed.length} failed.` : '';
    setStatus(uploadStatus, `Done. ${successText}${failText}`);

    if (failed.length) {
      setStatus(uploadAuthStatus, `Failed: ${failed.join(', ')}`, true);
    }

    fileInput.value = '';
    syncSelectionUI();
    if (adminUser) void loadAdminLogs();
  } catch (error) {
    setStatus(uploadStatus, error.message || 'Action failed', true);
  } finally {
    uploadInProgress = false;
    uploadBtn.disabled = !uploadUser && !adminUser;
    uploadLogoutBtn.disabled = false;
    uploadLoginBtn.disabled = false;
  }
}

class DeliveryError extends Error {
  constructor(message, permanent = false) {
    super(message);
    this.permanent = permanent;
  }
}

async function requestDelivery(body) {
  const { data, error } = await supabasePublic.functions.invoke('file-delivery', { body });
  const status = error?.context?.status || error?.status;
  if (status === 404 || data?.error === 'unavailable') {
    throw new DeliveryError('Code unavailable, expired, revoked or already used.', true);
  }
  if (status === 400) throw new DeliveryError('Invalid transfer request.', true);
  if (status === 429) throw new DeliveryError('Too many requests. Wait before trying again.');
  if (error || data?.error || !data) throw new DeliveryError('Delivery service unavailable.');
  return data;
}

function forgetDownload(code) {
  const state = pendingDownloads.get(code);
  if (state) clearTimeout(state.timer);
  pendingDownloads.delete(code);
}

async function receiveTransfer(code, state) {
  // Reuse the receipt even if the first claim response was lost.
  let refreshAt = Date.now() + URL_REFRESH_MS;
  const transfer = await requestDelivery({ action: 'claim', code, receipt: state.receipt });
  let urls = transfer.urls;
  const readPart = async (_url, index) => {
    // Renew only between parts of this active download, never the manual retry window.
    if (urls.length > 1 && Date.now() >= refreshAt) {
      refreshAt = Date.now() + URL_REFRESH_MS;
      const fresh = await requestDelivery({ action: 'refresh', receipt: state.receipt });
      if (!Array.isArray(fresh.urls) || fresh.urls.length !== urls.length ||
          fresh.original_name !== transfer.original_name || fresh.size_bytes !== transfer.size_bytes) {
        throw new DeliveryError('Transfer details changed. Request a new code.', true);
      }
      urls = fresh.urls;
    }
    const response = await fetch(urls[index], { credentials: 'omit' });
    if (!response.ok) throw new DeliveryError('Could not retrieve file data.');
    return response.blob();
  };
  const blob = await assembleFile(transfer, urls, state.parts, readPart, downloadStatus);
  triggerDownload(blob, transfer.original_name || `download-${code}`);
}

async function downloadOneCode(code) {
  const previous = pendingDownloads.get(code);
  if (previous && Date.now() >= previous.expiresAt) forgetDownload(code);
  const state = pendingDownloads.get(code) || {
    receipt: crypto.randomUUID(), parts: [], expiresAt: Date.now() + DOWNLOAD_RETRY_MS
  };

  try {
    if (!state.received) {
      await receiveTransfer(code, state);
      state.parts.length = 0;
      state.received = true;
      state.expiresAt = Date.now() + DOWNLOAD_RETRY_MS;
    }

    // Receipt confirms arrival in this browser. Disk writes are outside the page's control.
    const result = await requestDelivery({ action: 'received', receipt: state.receipt });
    if (result.ok !== true) throw new DeliveryError('Receipt not confirmed.');
    forgetDownload(code);
    return {};
  } catch (error) {
    forgetDownload(code);
    const remaining = state.expiresAt - Date.now();
    const retry = !error.permanent && remaining > 0;
    if (retry) {
      pendingDownloads.set(code, state);
      state.timer = setTimeout(() => forgetDownload(code), remaining);
    }
    const hint = retry ? ` Retry in this tab within ${Math.ceil(remaining / 1000)}s` : '';
    if (state.received) {
      return { retry, warning: 'Receipt not confirmed.' + (retry ? hint + ' to resend only the receipt.' : '') };
    }
    const message = error instanceof DeliveryError ? error.message : 'Could not retrieve file data.';
    throw new Error(message + (retry ? hint + '.' : ''));
  }
}

async function downloadWithCode() {
  if (downloadBtn.disabled) return;
  if (!ensureSupabaseReady(downloadStatus)) return;

  const inputs = getDownloadInputs();
  for (const input of inputs) input.value = onlyDigits(input.value);

  const codes = [...new Set(getDownloadCodes())].slice(0, MAX_DOWNLOAD_CODES);
  if (!codes.length) {
    setStatus(downloadStatus, 'Enter at least one value.', true);
    return;
  }

  const invalidCode = codes.find((code) => code.length !== CODE_LENGTH && code.length !== LEGACY_CODE_LENGTH);
  if (invalidCode) {
    setStatus(downloadStatus, `Each value must be ${CODE_LENGTH} or ${LEGACY_CODE_LENGTH} digits.`, true);
    return;
  }

  downloadBtn.disabled = true;
  for (const input of inputs) input.disabled = true;
  if (addDownloadCodeBtn) addDownloadCodeBtn.disabled = true;
  setStatus(downloadStatus, `Checking ${codes.length} item(s)...`);

  const failed = [];
  const warnings = [];
  let completed = 0;

  try {
    for (const code of codes) {
      try {
        const result = await downloadOneCode(code);
        if (result.warning) warnings.push(`${code} (${result.warning})`);
        for (const input of inputs) {
          if (!result.retry && input.value === code) input.value = '';
        }
        completed += 1;
        setStatus(downloadStatus, `Browser received ${completed}/${codes.length}.`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      } catch (error) {
        failed.push(`${code} (${error.message || 'failed'})`);
      }
    }

    const summary = [`Browser received ${completed}/${codes.length}.`];
    if (completed) summary.push('Check your browser’s downloads.');
    if (failed.length) summary.push(`Failed: ${failed.join(', ')}`);
    summary.push(...warnings);
    setStatus(downloadStatus, summary.join(' '), Boolean(failed.length || warnings.length));
    if (adminUser && completed) void loadAdminLogs();
  } catch (error) {
    setStatus(downloadStatus, error.message || 'Action failed', true);
  } finally {
    for (const input of inputs) input.disabled = false;
    downloadBtn.disabled = false;
    updateAddDownloadCodeButton();
  }
}


function transferStatus(row) {
  if (row.revoked_at) return 'Revoked';
  if (row.received_at) return 'Browser received';
  if (row.code_used_at) return 'Code used · receipt pending';
  return 'Active';
}

function syncAdminCodes(rows) {
  for (const { transfer } of uploadFileQueue) {
    if (!transfer) continue;
    const match = rows.find((row) => transfer.id ? row.id === transfer.id
      : row.code === transfer.code && row.original_name === transfer.name);
    if (!match) continue;
    transfer.id = match.id;
    transfer.status = transferStatus(match);
    transfer.code = transfer.status === 'Active' ? match.code : null;
  }
  syncSelectionUI();
}

async function adminDownload(row, sessionAdmin) {
  const state = pendingAdminDownloads.get(row.id) || { parts: [] };
  const readPart = async (path) => {
    if (adminUser !== sessionAdmin) throw new Error('Session ended.');
    const { data, error } = await supabase.storage.from(BUCKET).download(path);
    if (error) throw error;
    return data;
  };
  try {
    const blob = await assembleFile(row, row.paths, state.parts, readPart, adminLogStatus);
    forgetAdminDownload(row.id);
    if (adminUser !== sessionAdmin) return;
    triggerDownload(blob, row.original_name);
    setStatus(adminLogStatus, 'Browser received the file. Check your downloads.');
  } catch (error) {
    if (adminUser !== sessionAdmin) return;
    if (!state.parts.length) throw error;
    forgetAdminDownload(row.id);
    pendingAdminDownloads.set(row.id, state);
    state.timer = setTimeout(() => forgetAdminDownload(row.id), DOWNLOAD_RETRY_MS);
    throw new Error('Download interrupted. Retry within 2 minutes to resume.');
  }
}

function forgetAdminDownload(id) {
  const state = pendingAdminDownloads.get(id);
  if (state) clearTimeout(state.timer);
  pendingAdminDownloads.delete(id);
}

function setAdminBusy(busy) {
  adminRefreshBtn.disabled = busy;
  for (const button of adminLogList.querySelectorAll('button')) button.disabled = busy;
}

async function adminAction(action, row, rows) {
  if (!adminUser || adminRefreshBtn.disabled) return;
  const sessionAdmin = adminUser;
  const reissue = action === 'reissue';
  if (action !== 'download') {
    const prompt = reissue
      ? 'Issue a new code and invalidate the old code'
      : 'Revoke access through this code';
    if (!window.confirm(`${prompt} for “${row.original_name}”?\nThis cannot recall data already sent.`)) return;
  }

  setAdminBusy(true);
  try {
    if (action === 'download') {
      await adminDownload(row, sessionAdmin);
      return;
    }

    const { data, error } = await supabase.rpc(reissue ? 'file_reissue' : 'file_revoke', {
      p_id: row.id, p_expected_code: row.code
    });
    if (adminUser !== sessionAdmin) return;
    if (error) throw error;
    if (reissue ? typeof data !== 'string' || !/^\d{3}$/.test(data) || data === row.code : data !== true) {
      throw new Error('Code update not confirmed. Refresh the log and check the current code.');
    }

    forgetDownload(row.code);
    if (reissue) {
      Object.assign(row, { code: data, revoked_at: null, code_used_at: null, received_at: null });
    } else {
      row.revoked_at = new Date().toISOString();
    }
    renderAdminRows(rows);
    setStatus(adminLogStatus, reissue ? `New code for ${row.original_name}: ${data}` : 'Code revoked.');
  } catch (error) {
    if (adminUser === sessionAdmin) setStatus(adminLogStatus, error.message || 'Action failed. Refresh the log.', true);
  } finally {
    if (adminUser === sessionAdmin) setAdminBusy(false);
  }
}

function renderAdminRows(rows) {
  adminLogList.innerHTML = '';
  if (!adminUser) return;

  const freshRows = rows.filter((row) => isFresh(row.created_at));
  syncAdminCodes(freshRows);
  if (!freshRows.length) {
    setStatus(adminLogStatus, 'No logs in the last 7 days.');
    return;
  }
  setStatus(adminLogStatus, `Showing ${freshRows.length} item(s), last 7 days.`);

  for (const row of freshRows) {
    const entry = document.createElement('div');
    entry.className = 'admin-log-item';

    const top = document.createElement('div');
    top.className = 'admin-log-head';
    const status = transferStatus(row);
    top.textContent = `${row.original_name} · ${status}`;
    if (status === 'Active' && /^\d{3}$/.test(row.code)) {
      const code = document.createElement('code');
      code.className = 'admin-transfer-code';
      code.textContent = row.code;
      top.append(' · Code', code);
    }

    const meta = document.createElement('div');
    meta.className = 'admin-log-meta';
    const info = [`Created ${new Date(row.created_at).toLocaleString()}`];
    if (row.paths.length > 1) info.push(`${row.paths.length} parts`);
    if (row.received_at) info.push(`Browser received ${new Date(row.received_at).toLocaleString()}`);
    meta.textContent = info.join(' · ');

    const rowActions = document.createElement('div');
    rowActions.className = 'admin-log-actions';
    const actions = [['download', 'Download'], ['reissue', 'Reissue']];
    if (!row.revoked_at) actions.push(['revoke', 'Revoke']);
    for (const [action, label] of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.dataset.action = action;
      button.addEventListener('click', () => adminAction(action, row, freshRows));
      rowActions.appendChild(button);
    }
    entry.append(top, meta, rowActions);
    adminLogList.appendChild(entry);
  }
}

async function loadAdminLogs() {
  if (!adminUser || adminRefreshBtn.disabled) return;
  if (!ensureSupabaseReady(adminLogStatus)) return;

  const sessionAdmin = adminUser;
  setAdminBusy(true);
  setStatus(adminLogStatus, 'Loading...');

  try {
    const { data: rows, error } = await supabase.rpc('file_admin_list');
    if (error) throw error;
    if (adminUser === sessionAdmin) renderAdminRows(rows);
  } catch (error) {
    if (adminUser === sessionAdmin) setStatus(adminLogStatus, error.message || 'Could not load admin logs.', true);
  } finally {
    if (adminUser === sessionAdmin) setAdminBusy(false);
  }
}

if (downloadCodeRows) {
  downloadCodeRows.addEventListener('paste', handleCodePaste);
  downloadCodeRows.addEventListener('input', handleDownloadCodeInput);
  downloadCodeRows.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    if (!(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    downloadWithCode();
  });
}
if (addDownloadCodeBtn) addDownloadCodeBtn.addEventListener('click', () => addDownloadCodeInput());

if (uploadLoginBtn) uploadLoginBtn.addEventListener('click', loginForUploadOrAdmin);
if (uploadLoginPasswordInput) {
  uploadLoginPasswordInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    loginForUploadOrAdmin();
  });
}
if (uploadLogoutBtn) uploadLogoutBtn.addEventListener('click', logoutUpload);
if (downloadBtn) downloadBtn.addEventListener('click', downloadWithCode);
if (uploadBtn) uploadBtn.addEventListener('click', uploadFile);
if (adminRefreshBtn) adminRefreshBtn.addEventListener('click', loadAdminLogs);

if (fileInput) {
  fileInput.addEventListener('change', () => {
    const files = fileInput.files ? Array.from(fileInput.files) : [];
    appendToQueue(files);
    fileInput.value = '';
  });
}

if (uploadQueue) {
  uploadQueue.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const queueId = target.dataset.queueId;
    const action = target.dataset.action;
    if (!queueId) return;
    if (action === 'retry') {
      updateQueueItem(queueId, { status: 'queued', error: '', progress: 0, transfer: null });
      setStatus(uploadStatus, 'Queue item ready to retry.');
      return;
    }
    removeFromQueue(queueId);
    setStatus(uploadStatus, 'Queue item removed.');
  });
}

if (clearQueueBtn) {
  clearQueueBtn.addEventListener('click', () => {
    clearQueue();
    setStatus(uploadStatus, uploadFileQueue.length ? 'Queue cleared. Current upload will finish.' : 'Queue cleared.');
  });
}

function bindDropZone() {
  if (!dropZone) return;

  const prevent = (event) => {
    event.preventDefault();
    event.stopPropagation();
  };

  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach((eventName) => {
    dropZone.addEventListener(eventName, prevent);
  });

  ['dragenter', 'dragover'].forEach((eventName) => {
    dropZone.addEventListener(eventName, () => {
      dropZone.style.borderColor = '#9a9aaa';
      dropZone.style.background = '#2a2a30';
    });
  });

  ['dragleave', 'drop'].forEach((eventName) => {
    dropZone.addEventListener(eventName, () => {
      dropZone.style.borderColor = '#62626d';
      dropZone.style.background = 'transparent';
    });
  });

  dropZone.addEventListener('drop', (event) => {
    if (!uploadUser && !adminUser) return;
    const droppedFiles = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
    if (!droppedFiles.length) return;
    appendToQueue(droppedFiles);
    setStatus(uploadStatus, `${droppedFiles.length} item(s) added to queue.`);
  });
}

(async () => {
  if (!downloadCodeInput || !downloadBtn || !uploadLoginPasswordInput || !uploadLoginBtn) {
    console.error('UI wiring failed: required elements are missing.');
    return;
  }

  if (!ensureSupabaseReady(uploadAuthStatus)) {
    if (uploadBtn) uploadBtn.disabled = true;
    if (downloadBtn) downloadBtn.disabled = true;
    return;
  }

  const { data } = await supabase.auth.getSession();
  const user = data.session?.user || null;

  if (user && user.email === SUPABASE_UPLOAD_EMAIL) {
    uploadUser = user;
  } else if (user && user.email === SUPABASE_ADMIN_EMAIL) {
    adminUser = user;
  }

  refreshUploadAuthUI();
  syncSelectionUI();
  updateAddDownloadCodeButton();
  bindDropZone();

  if (adminUser) {
    await loadAdminLogs();
  }
})();
