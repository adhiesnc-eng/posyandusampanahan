import {
  initFirebaseClient,
  isCloudReady,
  saveLansiaToCloud,
  updateLansiaInCloud,
  deleteLansiaFromCloud,
  subscribeLansiaRealtime,
  flushOfflineQueue,
  getOfflineQueue,
  enqueueOfflineOperation,
  formatFirebaseError
} from './firebase-config.js';

const STORAGE_KEY = 'posyandu_lansia_2027_records';
const META_KEY = 'posyandu_lansia_2027_meta';
const PASS_STORE_KEY = 'posyandu_lansia_2027_role_pass_hashes';
const SESSION_KEY = 'posyandu_lansia_2027_session';

const DEFAULT_PKM_PASS = 'pkm2027';
const DEFAULT_KADER_PASS = 'kader2027';

const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // Sesi berlaku 12 jam saat reload
const IDLE_LOCK_MS = 30 * 60 * 1000; // Kunci otomatis bila tidak ada aktivitas 30 menit

const MONTH_LABELS = {
  '01': '01 - Januari',
  '02': '02 - Februari',
  '03': '03 - Maret',
  '04': '04 - April',
  '05': '05 - Mei',
  '06': '06 - Juni',
  '07': '07 - Juli',
  '08': '08 - Agustus',
  '09': '09 - September',
  '10': '10 - Oktober',
  '11': '11 - November',
  '12': '12 - Desember'
};

let records = [];
let desaList = [];
let unsubscribeRealtime = null;
let deferredInstallPrompt = null;
let isFlushing = false;
let isUnlocked = false;
let currentRole = 'pkm'; // 'pkm' | 'kader'
let assignedDesa = ''; // Terisi jika peran === 'kader'
let maskNikInView = true;
let idleLockTimer = null;
let pendingDeleteId = null;

const el = (id) => document.getElementById(id);

// =========================================================================
// NORMALISASI & UTILITAS RT
// =========================================================================
function normalizeRt(rawRt) {
  const cleaned = String(rawRt ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned) return '';

  // Jika hanya angka (misal "1" atau "01" atau "001")
  if (/^\d+$/.test(cleaned)) {
    const num = parseInt(cleaned, 10);
    return `RT ${String(num).padStart(2, '0')}`;
  }

  // Jika diawali "rt" diikuti angka (misal "rt 1", "RT02", "rt-3")
  const matchRt = cleaned.match(/^rt[\s.\-_:]*(\d+)$/i);
  if (matchRt) {
    const num = parseInt(matchRt[1], 10);
    return `RT ${String(num).padStart(2, '0')}`;
  }

  return cleaned.toUpperCase();
}

function getUniqueRtOptions(sourceRecords = records) {
  const fDesa = getEffectiveDesaFilter();
  const pool = fDesa
    ? sourceRecords.filter((r) => r.desa === fDesa)
    : sourceRecords;

  const uniqueSet = new Set();
  pool.forEach((r) => {
    const norm = normalizeRt(r.rt);
    if (norm) uniqueSet.add(norm);
  });

  return Array.from(uniqueSet).sort((a, b) =>
    a.localeCompare(b, 'id', { numeric: true, sensitivity: 'base' })
  );
}

function syncRtFilterOptions() {
  const filterRt = el('filterRt');
  if (!filterRt) return;

  const previousVal = normalizeRt(filterRt.value);
  const options = getUniqueRtOptions(records);

  if (previousVal && !options.includes(previousVal)) {
    options.push(previousVal);
    options.sort((a, b) =>
      a.localeCompare(b, 'id', { numeric: true, sensitivity: 'base' })
    );
  }

  filterRt.innerHTML = `<option value="">Semua RT</option>`;
  options.forEach((rtLabel) => {
    filterRt.appendChild(new Option(rtLabel, rtLabel));
  });

  if (previousVal) {
    filterRt.value = previousVal;
  }
}

// =========================================================================
// SANDI BERBASIS PERAN (PETUGAS PKM vs KADER PER DESA) + HASH SHA-256
// =========================================================================
async function hashPasscode(pass) {
  const normalized = String(pass ?? '').trim();
  const encoder = new TextEncoder();
  const data = encoder.encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function getPassKeyForTarget(targetKey) {
  if (targetKey === 'pkm') return 'pkm';
  return `kader:${String(targetKey || '').trim().toLowerCase()}`;
}

function readPassStore() {
  try {
    const raw = localStorage.getItem(PASS_STORE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writePassStore(store) {
  localStorage.setItem(PASS_STORE_KEY, JSON.stringify(store));
}

async function ensureRolePasscodesInitialized(villages) {
  const store = readPassStore();
  let changed = false;

  if (!store.pkm) {
    store.pkm = await hashPasscode(DEFAULT_PKM_PASS);
    changed = true;
  }

  for (const d of villages) {
    const key = getPassKeyForTarget(d.nama);
    if (!store[key]) {
      store[key] = await hashPasscode(DEFAULT_KADER_PASS);
      changed = true;
    }
  }

  if (changed) {
    writePassStore(store);
  }
}

async function verifyRolePasscode(role, desaName, inputPass) {
  await ensureRolePasscodesInitialized(desaList);
  const store = readPassStore();
  const targetKey = role === 'pkm' ? 'pkm' : getPassKeyForTarget(desaName);
  const expectedHash = store[targetKey];
  const actualHash = await hashPasscode(inputPass);
  return Boolean(expectedHash && expectedHash === actualHash);
}

function writeSessionState(active) {
  if (!active) {
    sessionStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(SESSION_KEY);
    return;
  }
  const now = Date.now();
  const payload = JSON.stringify({
    role: currentRole,
    desa: currentRole === 'kader' ? assignedDesa : '',
    unlockedAt: now,
    lastActiveAt: now
  });
  sessionStorage.setItem(SESSION_KEY, payload);
  localStorage.setItem(SESSION_KEY, payload);
}

function touchSessionActivity() {
  if (!isUnlocked) return;
  const now = Date.now();
  let unlockedAt = now;

  try {
    const raw =
      sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(SESSION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Number(parsed.unlockedAt)) {
        unlockedAt = Number(parsed.unlockedAt);
      }
    }
  } catch {
    unlockedAt = now;
  }

  const payload = JSON.stringify({
    role: currentRole,
    desa: currentRole === 'kader' ? assignedDesa : '',
    unlockedAt,
    lastActiveAt: now
  });
  sessionStorage.setItem(SESSION_KEY, payload);
  localStorage.setItem(SESSION_KEY, payload);
}

function readValidSession() {
  const now = Date.now();
  try {
    const raw =
      sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const unlockedAt = Number(parsed?.unlockedAt || 0);
    const lastActiveAt = Number(parsed?.lastActiveAt || unlockedAt || 0);
    const role = parsed?.role === 'kader' ? 'kader' : 'pkm';
    const desa = String(parsed?.desa || '');

    if (!unlockedAt || now - unlockedAt > SESSION_MAX_AGE_MS) {
      return null;
    }
    if (lastActiveAt && now - lastActiveAt > IDLE_LOCK_MS) {
      return null;
    }
    if (role === 'kader' && !desa) {
      return null;
    }
    return { role, desa };
  } catch {
    return null;
  }
}

function applyRolePermissionsToUI() {
  const isKader = currentRole === 'kader' && Boolean(assignedDesa);
  const roleBadge = el('roleBadge');
  const roleSubtitle = el('roleSubtitle');
  const btnChangePass = el('btnChangePass');
  const metaDesa = el('metaDesa');
  const inputDesa = el('inputDesa');
  const filterDesa = el('filterDesa');
  const metaDesaHint = el('metaDesaHint');

  if (roleBadge) {
    roleBadge.textContent = isKader
      ? `Peran: Kader Desa ${assignedDesa}`
      : 'Peran: Petugas PKM (Semua Desa)';
  }

  if (roleSubtitle) {
    roleSubtitle.textContent = isKader
      ? `UPTD Puskesmas Sampanahan • Akses Data Desa ${assignedDesa}`
      : 'UPTD Puskesmas Sampanahan • Akses Seluruh Desa & Kelola Sandi';
  }

  if (btnChangePass) {
    btnChangePass.style.display = isKader ? 'none' : 'inline-flex';
  }

  if (isKader) {
    metaDesa.value = assignedDesa;
    metaDesa.disabled = true;

    inputDesa.value = assignedDesa;
    inputDesa.disabled = true;

    filterDesa.value = assignedDesa;
    filterDesa.disabled = true;

    if (metaDesaHint) {
      metaDesaHint.textContent = `Terkunci untuk Kader Desa ${assignedDesa}`;
    }
  } else {
    metaDesa.disabled = false;
    inputDesa.disabled = false;
    filterDesa.disabled = false;

    if (metaDesaHint) {
      metaDesaHint.textContent = 'Otomatis muncul di kop cetak PDF/A4 Landscape';
    }
  }

  syncRtFilterOptions();
  updatePrintHeader();
  renderTable();
}

function setLockedState(locked, options = {}) {
  const { clearSession = locked } = options;
  isUnlocked = !locked;

  const lockScreen = el('lockScreen');
  const appContent = el('appContent');
  const lockError = el('lockError');
  const unlockPass = el('unlockPassword');

  if (locked) {
    if (clearSession) {
      writeSessionState(false);
    }
    closeChangePassModal();
    closeDeleteModal();

    if (lockScreen) lockScreen.classList.remove('hidden');
    if (appContent) {
      appContent.classList.add('app-locked');
      appContent.setAttribute('aria-hidden', 'true');
    }
    if (lockError) lockError.textContent = '';
    if (unlockPass) {
      unlockPass.value = '';
      unlockPass.type = 'password';
      setTimeout(() => unlockPass.focus(), 50);
    }
    clearTimeout(idleLockTimer);
  } else {
    writeSessionState(true);
    applyRolePermissionsToUI();
    if (lockScreen) lockScreen.classList.add('hidden');
    if (appContent) {
      appContent.classList.remove('app-locked');
      appContent.setAttribute('aria-hidden', 'false');
    }
    resetIdleLockTimer();
  }
}

function resetIdleLockTimer() {
  clearTimeout(idleLockTimer);
  if (!isUnlocked) return;
  touchSessionActivity();

  idleLockTimer = setTimeout(() => {
    setLockedState(true, { clearSession: true });
    showToast('Sesi berakhir karena tidak ada aktivitas selama 30 menit.');
  }, IDLE_LOCK_MS);
}

function syncLoginRoleForm() {
  const roleVal = el('loginRoleSelect').value;
  const desaGroup = el('loginDesaGroup');
  const desaSel = el('loginDesaSelect');
  const hintEl = el('defaultPassHint');

  if (roleVal === 'kader') {
    desaGroup.style.display = 'flex';
    desaSel.required = true;
    const chosenDesa = desaSel.value || 'Desa';
    hintEl.innerHTML = `Default sandi Kader <strong>${escapeHtml(chosenDesa)}</strong>: <strong>${DEFAULT_KADER_PASS}</strong>`;
  } else {
    desaGroup.style.display = 'none';
    desaSel.required = false;
    hintEl.innerHTML = `Default sandi Petugas PKM: <strong>${DEFAULT_PKM_PASS}</strong> • Kader Desa: <strong>${DEFAULT_KADER_PASS}</strong>`;
  }
}

function bindPasswordEyes() {
  document.querySelectorAll('.btn-eye').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-target');
      const input = el(targetId);
      if (!input) return;
      const isHidden = input.type === 'password';
      input.type = isHidden ? 'text' : 'password';
      btn.textContent = isHidden ? '🙈' : '👁️';
    });
  });
}

function populateManagePassTargets() {
  const sel = el('managePassTarget');
  if (!sel) return;
  sel.innerHTML = `<option value="pkm">Petugas PKM / Admin (Semua Desa)</option>`;
  desaList.forEach((d) => {
    sel.appendChild(new Option(`Kader Desa: ${d.nama}`, d.nama));
  });
}

function openChangePassModal() {
  if (currentRole !== 'pkm') {
    showToast('Hanya Petugas PKM yang dapat mengelola sandi peran.');
    return;
  }
  populateManagePassTargets();
  el('changePassForm').reset();
  el('changePassError').textContent = '';
  document.querySelectorAll('#changePassForm input[type="text"]').forEach((inp) => {
    inp.type = 'password';
  });
  document.querySelectorAll('#changePassForm .btn-eye').forEach((b) => {
    b.textContent = '👁️';
  });
  el('changePassModal').style.display = 'flex';
  setTimeout(() => el('oldPassword').focus(), 50);
}

function closeChangePassModal() {
  const modal = el('changePassModal');
  if (modal) modal.style.display = 'none';
  const errEl = el('changePassError');
  if (errEl) errEl.textContent = '';
}

async function handleChangePassSubmit(e) {
  e.preventDefault();
  if (currentRole !== 'pkm') {
    closeChangePassModal();
    return;
  }

  const targetVal = el('managePassTarget').value;
  const oldPass = el('oldPassword').value;
  const newPass = el('newPassword').value.trim();
  const confirmPass = el('confirmPassword').value.trim();
  const errEl = el('changePassError');

  const isPkmTarget = targetVal === 'pkm';
  const isValidOld = await verifyRolePasscode(
    isPkmTarget ? 'pkm' : 'kader',
    isPkmTarget ? '' : targetVal,
    oldPass
  );

  if (!isValidOld) {
    errEl.textContent = 'Sandi lama akun target tidak sesuai.';
    el('oldPassword').focus();
    return;
  }

  if (newPass.length < 4) {
    errEl.textContent = 'Sandi baru minimal 4 karakter.';
    el('newPassword').focus();
    return;
  }

  if (newPass !== confirmPass) {
    errEl.textContent = 'Konfirmasi sandi baru tidak cocok.';
    el('confirmPassword').focus();
    return;
  }

  const store = readPassStore();
  const storeKey = getPassKeyForTarget(targetVal);
  store[storeKey] = await hashPasscode(newPass);
  writePassStore(store);

  closeChangePassModal();
  const labelTarget = isPkmTarget
    ? 'Petugas PKM'
    : `Kader Desa ${targetVal}`;
  showToast(`Sandi ${labelTarget} berhasil diperbarui.`);
}

// =========================================================================
// POPUP / MODAL KONFIRMASI HAPUS MODERN
// =========================================================================
function openDeleteModal(id) {
  const target = records.find((item) => item.id === id);
  if (!target) return;

  pendingDeleteId = id;
  const rtText = normalizeRt(target.rt);
  const wilayahText = rtText ? `${target.desa || '-'} • ${rtText}` : (target.desa || '-');

  el('deleteTargetNama').textContent = target.nama || '-';
  el('deleteTargetNik').textContent = target.nik || '-';
  el('deleteTargetDesa').textContent = wilayahText;
  el('deleteModal').style.display = 'flex';
  setTimeout(() => el('btnCancelDelete').focus(), 50);
}

function closeDeleteModal() {
  pendingDeleteId = null;
  const modal = el('deleteModal');
  if (modal) modal.style.display = 'none';
}

async function confirmDeleteAction() {
  const id = pendingDeleteId;
  closeDeleteModal();
  if (!id) return;

  resetIdleLockTimer();
  records = records.filter((r) => r.id !== id);
  saveLocalRecords();
  syncRtFilterOptions();
  renderTable();
  updateConnectionStatus();

  const delResult = await deleteLansiaFromCloud(id);
  updateConnectionStatus();

  if (delResult.ok && !delResult.queued) {
    showToast('Data warga berhasil dihapus dari lokal dan cloud.');
  } else {
    showToast(
      navigator.onLine
        ? `${delResult.message} (Masuk antrean hapus lokal)`
        : 'Offline: Penghapusan masuk antrean (Menunggu Sinyal).'
    );
  }
}

// =========================================================================
// SENSOR / MASKING NIK DI LAYAR (TETAP UTUH SAAT CETAK & EXPORT)
// =========================================================================
function formatNikForDisplay(nik, forceFull = false) {
  const clean = String(nik || '').replace(/\D/g, '');
  if (!clean) return '-';
  if (forceFull || !maskNikInView) return clean;
  if (clean.length <= 8) {
    return `${clean.slice(0, 2)}${'*'.repeat(Math.max(0, clean.length - 2))}`;
  }
  const head = clean.slice(0, 6);
  const tail = clean.slice(-4);
  const hiddenLen = clean.length - head.length - tail.length;
  return `${head}${'*'.repeat(Math.max(1, hiddenLen))}${tail}`;
}

function updateToggleNikButton() {
  const textEl = el('toggleNikText');
  if (textEl) {
    textEl.textContent = maskNikInView ? 'Sensor NIK: Aktif' : 'Sensor NIK: Mati';
  }
}

// =========================================================================
// PENYIMPANAN LOKAL & PENGGABUNGAN DATA REALTIME + ANTREAN OFFLINE
// =========================================================================
function loadLocalRecords() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    records = Array.isArray(parsed) ? parsed : [];
  } catch {
    records = [];
  }
}

function saveLocalRecords() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
}

function mergeRemoteWithOfflineQueue(remoteItems) {
  const queue = getOfflineQueue();
  const pendingUpserts = new Map();
  const pendingDeletes = new Set();

  for (const op of queue) {
    if (op.type === 'delete') {
      pendingDeletes.add(op.id);
      pendingUpserts.delete(op.id);
    } else if (op.type === 'upsert' && op.data) {
      pendingDeletes.delete(op.id);
      pendingUpserts.set(op.id, {
        ...op.data,
        syncStatus: 'pending'
      });
    }
  }

  const mergedMap = new Map();

  for (const remote of remoteItems) {
    if (!pendingDeletes.has(remote.id)) {
      const localExisting = records.find((r) => r.id === remote.id);
      const localUpdatedAt = Number(localExisting?.updatedAt || 0);
      const remoteUpdatedAt = Number(remote.updatedAt || 0);

      if (
        localExisting?.syncStatus === 'pending' &&
        localUpdatedAt >= remoteUpdatedAt
      ) {
        mergedMap.set(remote.id, { ...localExisting, syncStatus: 'pending' });
      } else {
        mergedMap.set(remote.id, { ...remote, syncStatus: 'synced' });
      }
    }
  }

  for (const [id, pendingData] of pendingUpserts.entries()) {
    mergedMap.set(id, {
      ...pendingData,
      syncStatus: 'pending'
    });
  }

  return Array.from(mergedMap.values()).sort(
    (a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0)
  );
}

function getPendingRecordsFromState() {
  return records.filter((r) => r.syncStatus === 'pending');
}

function getPendingTotalCount() {
  const queueIds = new Set(getOfflineQueue().map((item) => item.id));
  records.forEach((r) => {
    if (r.syncStatus === 'pending') queueIds.add(r.id);
  });
  return queueIds.size;
}

function updatePendingBadge() {
  const count = getPendingTotalCount();
  const badge = el('pendingCount');
  if (badge) badge.textContent = String(count);
}

function updateConnectionStatus() {
  const badge = el('connectionStatus');
  const text = el('connectionText');
  const online = navigator.onLine;
  const cloudActive = isCloudReady();

  if (badge) {
    badge.className = `status-badge ${online ? 'online' : 'offline'}`;
  }
  if (text) {
    if (online && cloudActive) {
      text.textContent = 'Online (Tersinkronisasi)';
    } else if (online && !cloudActive) {
      text.textContent = 'Online (Mode Lokal)';
    } else {
      text.textContent = 'Offline (Tersimpan Lokal)';
    }
  }
  updatePendingBadge();
}

async function runSyncQueue(showFeedback = false) {
  if (isFlushing) return;

  if (!navigator.onLine) {
    updateConnectionStatus();
    if (showFeedback) {
      showToast('Perangkat masih offline. Data tetap aman tersimpan lokal.');
    }
    return;
  }

  if (!isCloudReady()) {
    const retryInit = initFirebaseClient();
    if (!retryInit.ready) {
      updateConnectionStatus();
      if (showFeedback) {
        showToast(retryInit.message || 'Konfigurasi Firebase belum aktif.');
      }
      return;
    }
  }

  isFlushing = true;
  const btnSync = el('btnSyncNow');
  if (btnSync) btnSync.disabled = true;

  try {
    const statePending = getPendingRecordsFromState();
    const result = await flushOfflineQueue(statePending);

    if (result.syncedIds.length > 0) {
      records = records.map((r) =>
        result.syncedIds.includes(r.id) ? { ...r, syncStatus: 'synced' } : r
      );
    }

    if (result.deletedIds.length > 0) {
      records = records.filter((r) => !result.deletedIds.includes(r.id));
    }

    saveLocalRecords();
    syncRtFilterOptions();
    renderTable();
    updateConnectionStatus();

    if (result.failedCount > 0) {
      showToast(
        `${result.syncedCount} terkirim, ${result.failedCount} gagal: ${result.lastError}`
      );
    } else if (result.syncedCount > 0) {
      showToast(
        `${result.syncedCount} data berhasil disinkronkan ke Firestore.`
      );
    } else if (showFeedback) {
      if (getPendingTotalCount() === 0) {
        showToast('Semua data sudah tersinkronisasi (Tersimpan di cloud).');
      } else {
        showToast('Belum ada data yang berhasil dikirim. Periksa koneksi & Rules.');
      }
    }
  } catch (err) {
    updateConnectionStatus();
    showToast(`Gagal sinkronisasi: ${formatFirebaseError(err)}`);
  } finally {
    isFlushing = false;
    if (btnSync) btnSync.disabled = false;
  }
}

// =========================================================================
// MUAT DAFTAR DESA DARI desa.json
// =========================================================================
function loadMeta() {
  try {
    const raw = localStorage.getItem(META_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveMeta() {
  const effectiveDesa =
    currentRole === 'kader' && assignedDesa ? assignedDesa : el('metaDesa').value;

  const meta = {
    puskesmas: el('metaPuskesmas').value.trim(),
    desa: effectiveDesa,
    tanggal: el('metaTanggal').value
  };
  localStorage.setItem(META_KEY, JSON.stringify(meta));
  updatePrintHeader();
}

function updatePrintHeader() {
  const effectiveDesa =
    currentRole === 'kader' && assignedDesa
      ? assignedDesa
      : el('metaDesa').value || el('filterDesa').value || 'Semua Desa';

  const rtFilterVal = normalizeRt(el('filterRt')?.value || '');
  const wilayahCetak = rtFilterVal
    ? `${effectiveDesa} (${rtFilterVal})`
    : effectiveDesa;

  const bulanVal = el('filterBulan')?.value || '';
  const bulanLabel = bulanVal ? MONTH_LABELS[bulanVal] || bulanVal : 'Semua Bulan';

  el('printPuskesmas').textContent =
    el('metaPuskesmas').value.trim() || 'UPTD Puskesmas Sampanahan';
  el('printDesa').textContent = wilayahCetak;
  if (el('printBulan')) {
    el('printBulan').textContent = bulanLabel;
  }
  el('printTanggal').textContent = formatHariTanggalIndo(el('metaTanggal').value);
  el('printSigDate').textContent = formatTanggalIndo(el('metaTanggal').value);
}

async function loadDesaJson() {
  try {
    const res = await fetch('./desa.json');
    if (!res.ok) throw new Error('Gagal memuat desa.json');
    desaList = await res.json();
  } catch {
    desaList = [
      { kode: '1', nama: 'Sampanahan' },
      { kode: '2', nama: 'Sampanahan Hilir' },
      { kode: '3', nama: 'Sukamaju' },
      { kode: '4', nama: 'Banjarsari' }
    ];
  }

  const metaDesa = el('metaDesa');
  const inputDesa = el('inputDesa');
  const filterDesa = el('filterDesa');
  const loginDesaSelect = el('loginDesaSelect');

  metaDesa.innerHTML = `<option value="">-- Semua / Pilih Desa --</option>`;
  inputDesa.innerHTML = `<option value="">-- Pilih Desa --</option>`;
  filterDesa.innerHTML = `<option value="">Semua Desa</option>`;
  loginDesaSelect.innerHTML = `<option value="">-- Pilih Desa Kader --</option>`;

  desaList.forEach((d) => {
    metaDesa.appendChild(new Option(d.nama, d.nama));
    inputDesa.appendChild(new Option(d.nama, d.nama));
    filterDesa.appendChild(new Option(d.nama, d.nama));
    loginDesaSelect.appendChild(new Option(d.nama, d.nama));
  });

  if (desaList.length > 0 && !loginDesaSelect.value) {
    loginDesaSelect.value = desaList[0].nama;
  }

  const savedMeta = loadMeta();
  if (savedMeta.desa) {
    metaDesa.value = savedMeta.desa;
    inputDesa.value = savedMeta.desa;
  }
}

// =========================================================================
// UTILITAS TANGGAL, BULAN, UMUR & PARSING NIK 16 DIGIT
// =========================================================================
function getRecordMonthKey(record) {
  const tgl = String(record?.tanggalKegiatan || '').trim();
  if (tgl) {
    const parts = tgl.split('-');
    if (parts.length >= 2 && parts[1]) {
      return parts[1].padStart(2, '0');
    }
  }
  const ts = Number(record?.createdAt || record?.updatedAt || 0);
  if (ts > 0) {
    const dt = new Date(ts);
    if (!isNaN(dt.getTime())) {
      return String(dt.getMonth() + 1).padStart(2, '0');
    }
  }
  return '';
}

function calculateAge(dobStr) {
  if (!dobStr) return '';
  const dob = new Date(dobStr);
  if (isNaN(dob.getTime())) return '';
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  const m = today.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < dob.getDate())) {
    age--;
  }
  return age >= 0 ? `${age} Thn` : '';
}

function parseNik(nik) {
  const clean = (nik || '').replace(/\D/g, '');
  if (clean.length !== 16) return null;

  let dd = parseInt(clean.substring(6, 8), 10);
  const mm = parseInt(clean.substring(8, 10), 10);
  const yy = parseInt(clean.substring(10, 12), 10);

  let jk = 'L';
  if (dd > 40) {
    jk = 'P';
    dd -= 40;
  }

  if (dd < 1 || dd > 31 || mm < 1 || mm > 12) return null;

  const currentYY = new Date().getFullYear() % 100;
  const fullYear = yy <= currentYY ? 2000 + yy : 1900 + yy;
  const dob = `${fullYear}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  return { dob, jk };
}

function formatTanggalIndo(dateStr) {
  if (!dateStr) return '-';
  const d = new Date(`${dateStr}T00:00:00`);
  if (isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('id-ID', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  });
}

function formatHariTanggalIndo(dateStr) {
  if (!dateStr) return '-';
  const d = new Date(`${dateStr}T00:00:00`);
  if (isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('id-ID', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });
}

// =========================================================================
// EVALUASI INDIKATOR RISIKO KESEHATAN
// =========================================================================
function evalTD(tdStr) {
  if (!tdStr || !tdStr.includes('/')) return { status: 'none', label: '' };
  const [sysStr, diaStr] = tdStr.split('/');
  const sys = parseInt(sysStr, 10);
  const dia = parseInt(diaStr, 10);
  if (isNaN(sys) || isNaN(dia)) return { status: 'none', label: '' };
  if (sys >= 140 || dia >= 90) return { status: 'red', label: 'Hipertensi' };
  if (sys >= 130 || dia >= 85) return { status: 'yellow', label: 'Waspada' };
  return { status: 'green', label: 'Normal' };
}

function evalGula(val) {
  const n = parseFloat(val);
  if (isNaN(n)) return { status: 'none', label: '' };
  if (n >= 200) return { status: 'red', label: 'Tinggi' };
  if (n >= 140) return { status: 'yellow', label: 'Waspada' };
  return { status: 'green', label: 'Normal' };
}

function evalKolesterol(val) {
  const n = parseFloat(val);
  if (isNaN(n)) return { status: 'none', label: '' };
  if (n >= 240) return { status: 'red', label: 'Tinggi' };
  if (n >= 200) return { status: 'yellow', label: 'Batas Atas' };
  return { status: 'green', label: 'Normal' };
}

function evalAsamUrat(val, jk) {
  const n = parseFloat(val);
  if (isNaN(n)) return { status: 'none', label: '' };
  const batas = jk === 'L' ? 7.0 : 6.0;
  if (n > batas) return { status: 'red', label: 'Tinggi' };
  return { status: 'green', label: 'Normal' };
}

// =========================================================================
// RENDER REKAP PER RT, DASHBOARD RINGKASAN & TABEL DATA
// =========================================================================
function getEffectiveDesaFilter() {
  if (currentRole === 'kader' && assignedDesa) {
    return assignedDesa;
  }
  return el('filterDesa').value;
}

function getRecordsExcludingRtFilter() {
  const q = el('searchInput').value.trim().toLowerCase();
  const fBulan = el('filterBulan')?.value || '';
  const fDesa = getEffectiveDesaFilter();
  const fJk = el('filterJk').value;
  const fBpjs = el('filterBpjs').value;

  return records.filter((r) => {
    const rtNorm = normalizeRt(r.rt);
    const matchQ =
      !q ||
      (r.nama || '').toLowerCase().includes(q) ||
      (r.nik || '').toLowerCase().includes(q) ||
      rtNorm.toLowerCase().includes(q) ||
      String(r.rt || '').toLowerCase().includes(q);
    const matchBulan = !fBulan || getRecordMonthKey(r) === fBulan;
    const matchDesa = !fDesa || r.desa === fDesa;
    const matchJk = !fJk || r.jk === fJk;
    const matchBpjs = !fBpjs || r.bpjs === fBpjs;
    return matchQ && matchBulan && matchDesa && matchJk && matchBpjs;
  });
}

function getFilteredRecords() {
  const fRt = normalizeRt(el('filterRt')?.value || '');
  const base = getRecordsExcludingRtFilter();
  if (!fRt) return base;
  return base.filter((r) => normalizeRt(r.rt) === fRt);
}

window.selectRtSummary = function (rtKey) {
  resetIdleLockTimer();
  const filterRt = el('filterRt');
  if (!filterRt) return;

  const currentVal = normalizeRt(filterRt.value);
  const nextVal = currentVal === rtKey ? '' : rtKey;
  syncRtFilterOptions();
  filterRt.value = nextVal;
  updatePrintHeader();
  renderTable();
};

function renderRtSummaryPanel() {
  const grid = el('rtSummaryGrid');
  const metaEl = el('rtSummaryMeta');
  const btnResetRt = el('btnResetRtFilter');
  if (!grid || !metaEl) return;

  const activeRt = normalizeRt(el('filterRt')?.value || '');
  const pool = getRecordsExcludingRtFilter();

  if (btnResetRt) {
    btnResetRt.style.display = activeRt ? 'inline-flex' : 'none';
  }

  if (pool.length === 0) {
    metaEl.textContent = '0 RT terdata';
    grid.innerHTML = `<div class="rt-empty-note">Belum ada data lansia untuk direkap per RT pada filter saat ini.</div>`;
    return;
  }

  const buckets = new Map();
  pool.forEach((r) => {
    const norm = normalizeRt(r.rt);
    const key = norm || '__TANPA_RT__';
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        label: norm || 'Tanpa RT',
        total: 0,
        lCount: 0,
        pCount: 0,
        htCount: 0
      });
    }
    const item = buckets.get(key);
    item.total++;
    if (r.jk === 'L') item.lCount++;
    if (r.jk === 'P') item.pCount++;
    if (evalTD(r.td).status === 'red') item.htCount++;
  });

  const sortedItems = Array.from(buckets.values()).sort((a, b) => {
    if (a.key === '__TANPA_RT__') return 1;
    if (b.key === '__TANPA_RT__') return -1;
    return a.label.localeCompare(b.label, 'id', {
      numeric: true,
      sensitivity: 'base'
    });
  });

  metaEl.textContent = `${sortedItems.length} kelompok RT • Total ${pool.length} lansia`;

  grid.innerHTML = sortedItems
    .map((b) => {
      const isSelected = activeRt && activeRt === b.key;
      const htBadge =
        b.htCount > 0
          ? `<span class="rt-risk-tag">HT: ${b.htCount}</span>`
          : '';
      const escapedKey = escapeHtml(b.key);

      return `
        <button
          type="button"
          class="rt-card ${isSelected ? 'is-active' : ''}"
          onclick="window.selectRtSummary('${escapedKey}')"
          title="Klik untuk memfilter tabel ke ${escapeHtml(b.label)}"
        >
          <div class="rt-card-top">
            <span class="rt-card-name">${escapeHtml(b.label)}</span>
            ${htBadge}
          </div>
          <div class="rt-card-count">${b.total} <small>Lansia</small></div>
          <div class="rt-card-sub">L: ${b.lCount} • P: ${b.pCount}</div>
        </button>
      `;
    })
    .join('');
}

function renderDashboard(filtered) {
  let lCount = 0,
    pCount = 0,
    bpjsYa = 0,
    bpjsTdk = 0;
  let htCount = 0,
    gulaCount = 0,
    kolCount = 0,
    auCount = 0;

  filtered.forEach((r) => {
    if (r.jk === 'L') lCount++;
    if (r.jk === 'P') pCount++;
    if (r.bpjs === 'Ya') bpjsYa++;
    else bpjsTdk++;

    if (evalTD(r.td).status === 'red') htCount++;
    if (evalGula(r.gula).status === 'red') gulaCount++;
    if (parseFloat(r.kolesterol) >= 200) kolCount++;
    if (evalAsamUrat(r.asamUrat, r.jk).status === 'red') auCount++;
  });

  el('statTotal').textContent = filtered.length;
  el('statGender').textContent = `L: ${lCount} | P: ${pCount}`;
  el('statBpjsYa').textContent = bpjsYa;
  el('statBpjsTdk').textContent = `Non-BPJS: ${bpjsTdk}`;
  el('statHipertensi').textContent = htCount;
  el('statGula').textContent = gulaCount;
  el('statKolesterol').textContent = kolCount;
  el('statAsamUrat').textContent = auCount;

  const fDesa = getEffectiveDesaFilter();
  const fRt = normalizeRt(el('filterRt')?.value || '');
  const fBulan = el('filterBulan')?.value || '';
  const bulanLabel = fBulan ? MONTH_LABELS[fBulan] || fBulan : '';

  const scopeParts = [];
  if (currentRole === 'kader' && assignedDesa) {
    scopeParts.push(`Kader Desa: ${assignedDesa}`);
  } else if (fDesa) {
    scopeParts.push(`Desa: ${fDesa}`);
  } else {
    scopeParts.push('Semua desa');
  }
  if (fRt) {
    scopeParts.push(fRt === '__TANPA_RT__' ? 'Tanpa RT' : fRt);
  }
  if (bulanLabel) {
    scopeParts.push(`Bulan ${bulanLabel}`);
  }

  el('dashboardScope').textContent = scopeParts.join(' • ');
}

function renderPill(ev) {
  if (!ev || ev.status === 'none') return '';
  return `<br><span class="pill pill-${ev.status}">${ev.label}</span>`;
}

function renderTable(forceFullNik = false) {
  renderRtSummaryPanel();
  const filtered = getFilteredRecords();
  renderDashboard(filtered);
  const tbody = el('tableBody');

  if (filtered.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="15" style="padding:24px; color:#64748b;">
          Belum ada data yang sesuai. Silakan tambahkan data baru atau reset filter.
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = filtered
    .map((r, idx) => {
      const tdEv = evalTD(r.td);
      const gulaEv = evalGula(r.gula);
      const kolEv = evalKolesterol(r.kolesterol);
      const auEv = evalAsamUrat(r.asamUrat, r.jk);
      const ageText = r.umur || calculateAge(r.tglLahir);
      const syncHtml =
        r.syncStatus === 'pending'
          ? `<div class="sync-tag pending">Menunggu Sinyal</div>`
          : `<div class="sync-tag synced">Tersimpan</div>`;

      const nikDisplay = formatNikForDisplay(r.nik, forceFullNik);
      const nikFull = escapeHtml(r.nik || '-');
      const rtNorm = normalizeRt(r.rt) || '-';
      const subInfoParts = [r.desa || '-'];
      if (r.tanggalKegiatan) {
        subInfoParts.push(formatTanggalIndo(r.tanggalKegiatan));
      }

      return `
        <tr>
          <td class="col-no">${idx + 1}</td>
          <td class="col-nama text-left">
            <strong>${escapeHtml(r.nama)}</strong>
            <div class="hint no-print">${escapeHtml(subInfoParts.join(' • '))}</div>
            ${syncHtml}
          </td>
          <td class="col-nik">
            <span class="no-print">${escapeHtml(nikDisplay)}</span>
            <span class="print-only-nik" style="display:none;">${nikFull}</span>
          </td>
          <td class="col-tgl">
            ${formatTanggalIndo(r.tglLahir)}<br>
            <small><strong>${escapeHtml(ageText)}</strong></small>
          </td>
          <td class="col-jk"><strong>${escapeHtml(r.jk)}</strong></td>
          <td class="col-rt"><strong>${escapeHtml(rtNorm)}</strong></td>
          <td class="col-bb">${r.bb || '-'}</td>
          <td class="col-tb">${r.tb || '-'}</td>
          <td class="col-lp">${r.lp || '-'}</td>
          <td class="col-td">${escapeHtml(r.td || '-')}${renderPill(tdEv)}</td>
          <td class="col-gula">${r.gula || '-'}${renderPill(gulaEv)}</td>
          <td class="col-kol">${r.kolesterol || '-'}${renderPill(kolEv)}</td>
          <td class="col-au">${r.asamUrat || '-'}${renderPill(auEv)}</td>
          <td class="col-bpjs">
            <span class="pill ${r.bpjs === 'Ya' ? 'pill-blue' : 'pill-gray'}">${escapeHtml(r.bpjs)}</span>
            <span style="display:none;">${escapeHtml(r.bpjs)}</span>
          </td>
          <td class="col-action">
            <button type="button" class="btn btn-warning btn-sm" onclick="window.editRecord('${r.id}')" title="Edit">✏️</button>
            <button type="button" class="btn btn-danger btn-sm" onclick="window.deleteRecord('${r.id}')" title="Hapus">🗑️</button>
          </td>
        </tr>
      `;
    })
    .join('');

  if (forceFullNik) {
    tbody.querySelectorAll('.print-only-nik').forEach((span) => {
      span.style.display = 'inline';
    });
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// =========================================================================
// CRUD: TAMBAH (MENDUKUNG KUNJUNGAN BULANAN), EDIT, HAPUS
// =========================================================================
async function handleFormSubmit(e) {
  e.preventDefault();
  resetIdleLockTimer();

  const nikClean = el('inputNik').value.replace(/\D/g, '');
  if (nikClean && nikClean.length !== 16) {
    showToast('NIK harus 16 digit angka (atau kosongkan).');
    el('inputNik').focus();
    return;
  }

  const editId = el('editId').value;
  const isEdit = Boolean(editId);
  const targetDesa =
    currentRole === 'kader' && assignedDesa
      ? assignedDesa
      : el('inputDesa').value;
  const rtNormalized = normalizeRt(el('inputRt')?.value || '');

  const nowMs = Date.now();
  const existingRecord = isEdit
    ? records.find((r) => r.id === editId)
    : null;
  const id =
    editId || `PL-${nowMs}-${Math.random().toString(36).substring(2, 6)}`;

  const record = {
    id,
    nama: el('inputNama').value.trim(),
    nik: nikClean,
    tglLahir: el('inputTglLahir').value,
    umur: el('inputUmur').value || calculateAge(el('inputTglLahir').value),
    jk: el('inputJk').value,
    desa: targetDesa,
    rt: rtNormalized,
    tanggalKegiatan: el('metaTanggal').value,
    bb: el('inputBb').value,
    tb: el('inputTb').value,
    lp: el('inputLp').value,
    td: el('inputTd').value.trim(),
    gula: el('inputGula').value,
    kolesterol: el('inputKolesterol').value,
    asamUrat: el('inputAsamUrat').value,
    bpjs: el('inputBpjs').value,
    createdAt: existingRecord ? Number(existingRecord.createdAt || nowMs) : nowMs,
    updatedAt: nowMs,
    syncStatus: 'pending'
  };

  if (isEdit) {
    records = records.map((item) => (item.id === id ? record : item));
  } else {
    records.push(record);
  }

  saveLocalRecords();
  syncRtFilterOptions();
  renderTable();
  updateConnectionStatus();
  resetForm();

  const cloudResult = isEdit
    ? await updateLansiaInCloud(record)
    : await saveLansiaToCloud(record);

  if (cloudResult.ok && !cloudResult.queued) {
    records = records.map((item) =>
      item.id === id ? { ...item, syncStatus: 'synced' } : item
    );
    saveLocalRecords();
    syncRtFilterOptions();
    renderTable();
    updateConnectionStatus();
    showToast(
      isEdit
        ? 'Data diperbarui & tersinkron ke Firebase.'
        : 'Data tersimpan & tersinkron ke Firebase.'
    );
  } else {
    updateConnectionStatus();
    showToast(
      navigator.onLine
        ? `${cloudResult.message} (Masuk antrean lokal)`
        : 'Offline: Tersimpan lokal (Menunggu Sinyal).'
    );
  }
}

window.editRecord = function (id) {
  resetIdleLockTimer();
  const r = records.find((item) => item.id === id);
  if (!r) return;

  el('editId').value = r.id;
  el('inputNama').value = r.nama || '';
  el('inputNik').value = r.nik || '';
  el('inputTglLahir').value = r.tglLahir || '';
  el('inputUmur').value = r.umur || calculateAge(r.tglLahir);
  el('inputJk').value = r.jk || 'L';
  el('inputDesa').value =
    currentRole === 'kader' && assignedDesa
      ? assignedDesa
      : r.desa || el('metaDesa').value || '';
  if (el('inputRt')) {
    el('inputRt').value = normalizeRt(r.rt) || '';
  }
  el('inputBb').value = r.bb ?? '';
  el('inputTb').value = r.tb ?? '';
  el('inputLp').value = r.lp ?? '';
  el('inputTd').value = r.td || '';
  el('inputGula').value = r.gula ?? '';
  el('inputKolesterol').value = r.kolesterol ?? '';
  el('inputAsamUrat').value = r.asamUrat ?? '';
  el('inputBpjs').value = r.bpjs || 'Ya';

  el('formHeading').textContent = `Edit Data Lansia: ${r.nama}`;
  el('btnSubmit').textContent = '🔄 Update Data';
  window.scrollTo({ top: 0, behavior: 'smooth' });
};

window.deleteRecord = function (id) {
  resetIdleLockTimer();
  openDeleteModal(id);
};

function resetForm() {
  el('lansiaForm').reset();
  el('editId').value = '';
  el('inputUmur').value = '';
  if (el('inputRt')) {
    el('inputRt').value = '';
  }
  el('inputDesa').value =
    currentRole === 'kader' && assignedDesa
      ? assignedDesa
      : el('metaDesa').value || '';
  el('formHeading').textContent = 'Input Data Pemeriksaan Lansia';
  el('btnSubmit').textContent = '💾 Simpan Data Lansia';
}

// =========================================================================
// EXPORT EXCEL, BACKUP & RESTORE JSON (NIK TETAP UTUH 16 DIGIT)
// =========================================================================
function exportToExcel() {
  resetIdleLockTimer();
  const filtered = getFilteredRecords();
  if (filtered.length === 0) {
    showToast('Tidak ada data untuk diexport.');
    return;
  }

  const rows = filtered.map((r, i) => ({
    NO: i + 1,
    'Tanggal Kunjungan': formatTanggalIndo(r.tanggalKegiatan),
    Nama: r.nama,
    'NIK KTP/KK': String(r.nik || ''),
    'Tanggal Lahir': formatTanggalIndo(r.tglLahir),
    Umur: r.umur || calculateAge(r.tglLahir),
    'Jenis Kelamin (L/P)': r.jk,
    Desa: r.desa || '',
    RT: normalizeRt(r.rt),
    'BB (kg)': r.bb || '',
    'TB (cm)': r.tb || '',
    'LP (cm)': r.lp || '',
    'Tekanan Darah': r.td || '',
    'Gula Darah': r.gula || '',
    Kolesterol: r.kolesterol || '',
    'Asam Urat': r.asamUrat || '',
    'Mempunyai BPJS (Ya/Tdk)': r.bpjs
  }));

  if (typeof XLSX !== 'undefined') {
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Posyandu Lansia 2027');
    const desaName = (getEffectiveDesaFilter() || 'Semua').replace(
      /\s+/g,
      '_'
    );
    const rtKey = (normalizeRt(el('filterRt')?.value || '') || 'Semua_RT').replace(
      /\s+/g,
      '_'
    );
    const bulanKey = el('filterBulan')?.value || 'Semua_Bulan';
    XLSX.writeFile(
      wb,
      `Posyandu_Lansia_2027_${desaName}_${rtKey}_${bulanKey}.xlsx`
    );
    showToast('File Excel berhasil diunduh (NIK lengkap).');
  } else {
    const headers = Object.keys(rows[0]);
    const csv = [
      headers.join(','),
      ...rows.map((row) =>
        headers.map((h) => `"${String(row[h]).replace(/"/g, '""')}"`).join(',')
      )
    ].join('\n');
    downloadBlob(csv, 'Posyandu_Lansia_2027.csv', 'text/csv;charset=utf-8;');
    showToast('Offline: Data diunduh dalam format CSV (NIK lengkap).');
  }
}

function backupJson() {
  resetIdleLockTimer();
  const payload = {
    app: 'FORMAT POSYANDU LANSIA 2027',
    exportedAt: new Date().toISOString(),
    meta: loadMeta(),
    records
  };
  downloadBlob(
    JSON.stringify(payload, null, 2),
    'backup_posyandu_lansia_2027.json',
    'application/json'
  );
  showToast('Backup JSON berhasil diunduh.');
}

function restoreJson(e) {
  resetIdleLockTimer();
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (ev) => {
    try {
      const parsed = JSON.parse(ev.target.result);
      const imported = Array.isArray(parsed) ? parsed : parsed.records;
      if (!Array.isArray(imported)) throw new Error('Format tidak valid');

      const map = new Map();
      records.forEach((r) => map.set(r.id, r));

      for (const r of imported) {
        if (r && r.id && r.nama) {
          const item = {
            ...r,
            rt: normalizeRt(r.rt),
            updatedAt: Number(r.updatedAt || Date.now()),
            syncStatus: 'pending'
          };
          map.set(item.id, item);
          enqueueOfflineOperation({ type: 'upsert', id: item.id, data: item });
        }
      }

      records = Array.from(map.values()).sort(
        (a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0)
      );
      saveLocalRecords();
      syncRtFilterOptions();
      renderTable();
      updateConnectionStatus();
      showToast(`${imported.length} data berhasil di-restore.`);
      await runSyncQueue(false);
    } catch {
      showToast('File JSON tidak valid.');
    }
    e.target.value = '';
  };
  reader.readAsText(file);
}

function downloadBlob(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

let toastTimer;
function showToast(msg) {
  const t = el('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

// =========================================================================
// PWA SERVICE WORKER & INSTALL PROMPT
// =========================================================================
function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .then((reg) => {
        if (reg.waiting) {
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
      })
      .catch((err) => console.warn('Registrasi Service Worker gagal:', err));
  }
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  el('btnInstallPwa').style.display = 'inline-flex';
});

// =========================================================================
// BOOTSTRAP APLIKASI
// =========================================================================
document.addEventListener('DOMContentLoaded', async () => {
  const savedMeta = loadMeta();
  el('metaPuskesmas').value =
    savedMeta.puskesmas || 'UPTD Puskesmas Sampanahan';
  el('metaTanggal').value =
    savedMeta.tanggal || new Date().toISOString().split('T')[0];

  loadLocalRecords();
  await loadDesaJson();
  await ensureRolePasscodesInitialized(desaList);

  bindPasswordEyes();
  syncLoginRoleForm();
  updateToggleNikButton();
  syncRtFilterOptions();

  const activeSession = readValidSession();
  if (activeSession) {
    currentRole = activeSession.role;
    assignedDesa = activeSession.role === 'kader' ? activeSession.desa : '';
    setLockedState(false);
  } else {
    setLockedState(true, { clearSession: true });
  }

  updatePrintHeader();
  renderTable();

  const fbInit = initFirebaseClient();
  updateConnectionStatus();
  registerServiceWorker();

  if (fbInit.ready) {
    if (navigator.onLine) {
      await runSyncQueue(false);
    }
    if (typeof unsubscribeRealtime === 'function') {
      unsubscribeRealtime();
    }
    unsubscribeRealtime = subscribeLansiaRealtime(
      (remoteItems) => {
        records = mergeRemoteWithOfflineQueue(remoteItems);
        saveLocalRecords();
        syncRtFilterOptions();
        renderTable();
        updateConnectionStatus();
      },
      (errMsg) => {
        console.warn('Listener Firestore:', errMsg);
        updateConnectionStatus();
      }
    );
  }

  // Event pilihan peran & desa pada layar masuk
  el('loginRoleSelect').addEventListener('change', () => {
    el('lockError').textContent = '';
    syncLoginRoleForm();
  });
  el('loginDesaSelect').addEventListener('change', () => {
    el('lockError').textContent = '';
    syncLoginRoleForm();
  });

  // Event buka kunci, kunci manual & kelola sandi
  el('unlockForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const roleVal = el('loginRoleSelect').value;
    const desaVal = el('loginDesaSelect').value;
    const passVal = el('unlockPassword').value;

    if (roleVal === 'kader' && !desaVal) {
      el('lockError').textContent = 'Silakan pilih desa kader terlebih dahulu.';
      el('loginDesaSelect').focus();
      return;
    }

    const ok = await verifyRolePasscode(roleVal, desaVal, passVal);
    if (ok) {
      currentRole = roleVal;
      assignedDesa = roleVal === 'kader' ? desaVal : '';
      setLockedState(false);
      showToast(
        roleVal === 'kader'
          ? `Masuk sebagai Kader Desa ${desaVal}.`
          : 'Masuk sebagai Petugas PKM (Semua Desa).'
      );
    } else {
      el('lockError').textContent =
        roleVal === 'kader'
          ? `Sandi Kader Desa ${desaVal} salah (default: ${DEFAULT_KADER_PASS}).`
          : `Sandi Petugas PKM salah (default: ${DEFAULT_PKM_PASS}).`;
      el('unlockPassword').select();
    }
  });

  el('btnLockApp').addEventListener('click', () => {
    setLockedState(true, { clearSession: true });
    showToast('Aplikasi dikunci.');
  });

  el('btnChangePass').addEventListener('click', () => {
    resetIdleLockTimer();
    openChangePassModal();
  });

  el('btnClosePassModal').addEventListener('click', closeChangePassModal);
  el('btnCancelPassModal').addEventListener('click', closeChangePassModal);
  el('changePassModal').addEventListener('click', (e) => {
    if (e.target === el('changePassModal')) closeChangePassModal();
  });
  el('changePassForm').addEventListener('submit', handleChangePassSubmit);

  // Event popup konfirmasi hapus modern
  el('btnCancelDelete').addEventListener('click', closeDeleteModal);
  el('btnCloseDeleteModal').addEventListener('click', closeDeleteModal);
  el('deleteModal').addEventListener('click', (e) => {
    if (e.target === el('deleteModal')) closeDeleteModal();
  });
  el('btnConfirmDelete').addEventListener('click', confirmDeleteAction);

  // Tombol reset filter RT dari panel rekap RT
  if (el('btnResetRtFilter')) {
    el('btnResetRtFilter').addEventListener('click', () => {
      resetIdleLockTimer();
      if (el('filterRt')) el('filterRt').value = '';
      updatePrintHeader();
      renderTable();
    });
  }

  // Tombol Esc untuk menutup modal yang terbuka
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeDeleteModal();
      closeChangePassModal();
    }
  });

  // Aktivitas pengguna untuk memperpanjang sesi & timer idle
  ['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach((evName) => {
    window.addEventListener(evName, resetIdleLockTimer, { passive: true });
  });

  // Sensor NIK di layar (Cetak & Export tetap penuh)
  el('btnToggleNik').addEventListener('click', () => {
    resetIdleLockTimer();
    maskNikInView = !maskNikInView;
    updateToggleNikButton();
    renderTable();
    showToast(
      maskNikInView
        ? 'Sensor NIK di layar diaktifkan.'
        : 'NIK penuh ditampilkan di layar.'
    );
  });

  window.addEventListener('beforeprint', () => {
    updatePrintHeader();
    renderTable(true);
  });

  window.addEventListener('afterprint', () => {
    renderTable(false);
  });

  // Event Meta & Form
  el('metaPuskesmas').addEventListener('input', saveMeta);
  el('metaTanggal').addEventListener('change', saveMeta);
  el('metaDesa').addEventListener('change', () => {
    if (currentRole === 'kader' && assignedDesa) {
      el('metaDesa').value = assignedDesa;
      return;
    }
    el('inputDesa').value = el('metaDesa').value;
    saveMeta();
  });

  el('inputNik').addEventListener('input', () => {
    const val = el('inputNik').value.replace(/\D/g, '');
    el('inputNik').value = val;
    const parsed = parseNik(val);
    if (parsed) {
      el('inputTglLahir').value = parsed.dob;
      el('inputJk').value = parsed.jk;
      el('inputUmur').value = calculateAge(parsed.dob);
      el('nikHint').textContent = `Terdeteksi: ${formatTanggalIndo(parsed.dob)} (${parsed.jk === 'L' ? 'Laki-laki' : 'Perempuan'})`;
    } else {
      el('nikHint').textContent =
        'Otomatis hitung tgl lahir & L/P jika 16 digit valid';
    }
  });

  el('inputTglLahir').addEventListener('change', () => {
    el('inputUmur').value = calculateAge(el('inputTglLahir').value);
  });

  el('lansiaForm').addEventListener('submit', handleFormSubmit);
  el('btnReset').addEventListener('click', resetForm);
  el('btnExportExcel').addEventListener('click', exportToExcel);
  el('btnPrint').addEventListener('click', () => {
    resetIdleLockTimer();
    updatePrintHeader();
    renderTable(true);
    window.print();
    setTimeout(() => renderTable(false), 300);
  });
  el('btnBackupJson').addEventListener('click', backupJson);
  el('inputRestoreJson').addEventListener('change', restoreJson);
  el('btnSyncNow').addEventListener('click', () => {
    resetIdleLockTimer();
    runSyncQueue(true);
  });

  el('btnInstallPwa').addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    el('btnInstallPwa').style.display = 'none';
  });

  // Filter Real-Time (Termasuk Filter Bulan & Filter RT)
  [
    'searchInput',
    'filterBulan',
    'filterDesa',
    'filterRt',
    'filterJk',
    'filterBpjs'
  ].forEach((id) => {
    const node = el(id);
    if (!node) return;
    node.addEventListener('input', () => {
      if (id === 'filterDesa') {
        syncRtFilterOptions();
      }
      updatePrintHeader();
      renderTable();
    });
    node.addEventListener('change', () => {
      if (id === 'filterDesa' && currentRole === 'kader' && assignedDesa) {
        el('filterDesa').value = assignedDesa;
      }
      if (id === 'filterDesa') {
        syncRtFilterOptions();
      }
      updatePrintHeader();
      renderTable();
    });
  });

  el('btnClearFilter').addEventListener('click', () => {
    el('searchInput').value = '';
    if (el('filterBulan')) el('filterBulan').value = '';
    if (currentRole === 'kader' && assignedDesa) {
      el('filterDesa').value = assignedDesa;
    } else {
      el('filterDesa').value = '';
    }
    syncRtFilterOptions();
    if (el('filterRt')) el('filterRt').value = '';
    el('filterJk').value = '';
    el('filterBpjs').value = '';
    updatePrintHeader();
    renderTable();
  });

  // Status Online / Offline Browser
  window.addEventListener('online', async () => {
    updateConnectionStatus();
    showToast('Koneksi kembali online. Menyinkronkan data...');
    await runSyncQueue(false);
  });

  window.addEventListener('offline', () => {
    updateConnectionStatus();
    showToast('Koneksi terputus (Offline). Data tetap tersimpan lokal.');
  });
});
