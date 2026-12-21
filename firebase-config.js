import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

// Konfigurasi Project Firebase (posyandu-9e97c)
export const firebaseConfig = {
  apiKey: 'AIzaSyA9FhhE055cpVLt_hlPjSo3zk_pKlYR_Js',
  authDomain: 'posyandu-9e97c.firebaseapp.com',
  projectId: 'posyandu-9e97c',
  storageBucket: 'posyandu-9e97c.firebasestorage.app',
  messagingSenderId: '494377789976',
  appId: '1:494377789976:web:556f1f859531785a36316d'
};

export const COLLECTION_NAME = 'posyandu_lansia_2027';
const OFFLINE_QUEUE_KEY = 'posyandu_lansia_2027_offline_queue';

let app = null;
let db = null;
let isFirebaseConfigured = false;

export function isCloudReady() {
  return Boolean(isFirebaseConfigured && db);
}

export function initFirebaseClient() {
  const hasValidConfig =
    Boolean(firebaseConfig.apiKey) &&
    !firebaseConfig.apiKey.startsWith('GANTI_DENGAN_') &&
    Boolean(firebaseConfig.projectId) &&
    !firebaseConfig.projectId.startsWith('GANTI_DENGAN_');

  if (!hasValidConfig) {
    isFirebaseConfigured = false;
    return {
      ready: false,
      db: null,
      message: 'Konfigurasi Firebase belum diisi. Berjalan dalam mode penyimpanan lokal.'
    };
  }

  try {
    if (!app) {
      app = initializeApp(firebaseConfig);
    }
    if (!db) {
      db = initializeFirestore(app, {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager()
        })
      });
    }
    isFirebaseConfigured = true;
    return {
      ready: true,
      db,
      message: 'Firebase Firestore aktif dengan Offline Persistence.'
    };
  } catch (error) {
    isFirebaseConfigured = false;
    return {
      ready: false,
      db: null,
      message: formatFirebaseError(error)
    };
  }
}

export function formatFirebaseError(error) {
  const code = error?.code || '';
  if (code === 'permission-denied') {
    return 'Akses ditolak oleh Firestore Rules. Periksa aturan di Firebase Console.';
  }
  if (
    code === 'unavailable' ||
    code === 'failed-precondition' ||
    code === 'deadline-exceeded'
  ) {
    return 'Koneksi ke server Firestore belum tersedia. Data aman di antrean lokal.';
  }
  if (code === 'invalid-argument') {
    return 'Format data tidak sesuai dengan aturan Firestore.';
  }
  if (code === 'not-found') {
    return 'Dokumen atau koleksi Firestore tidak ditemukan.';
  }
  return error?.message || 'Terjadi kendala saat menghubungkan ke Firebase.';
}

export function getOfflineQueue() {
  try {
    const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeOfflineQueue(queue) {
  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
}

export function enqueueOfflineOperation(operation) {
  const opType = operation?.type === 'delete' ? 'delete' : 'upsert';
  const id = String(operation?.id || '').trim();
  if (!id) return getOfflineQueue();

  const current = getOfflineQueue().filter((item) => item.id !== id);
  current.push({
    type: opType,
    id,
    data: opType === 'upsert' ? normalizeCloudRecord(operation.data || { id }) : null,
    queuedAt: Date.now()
  });
  writeOfflineQueue(current);
  return current;
}

export function removeOfflineOperation(id) {
  const cleanId = String(id || '').trim();
  const updated = getOfflineQueue().filter((item) => item.id !== cleanId);
  writeOfflineQueue(updated);
  return updated;
}

function normalizeCloudRecord(record) {
  const nowMs = Date.now();
  return {
    id: String(record.id),
    nama: String(record.nama || '').trim(),
    nik: String(record.nik || '').replace(/\D/g, ''),
    tglLahir: String(record.tglLahir || ''),
    umur: String(record.umur || ''),
    jk: record.jk === 'P' ? 'P' : 'L',
    desa: String(record.desa || ''),
    tanggalKegiatan: String(record.tanggalKegiatan || ''),
    bb: record.bb === '' || record.bb === undefined ? '' : Number(record.bb),
    tb: record.tb === '' || record.tb === undefined ? '' : Number(record.tb),
    lp: record.lp === '' || record.lp === undefined ? '' : Number(record.lp),
    td: String(record.td || '').trim(),
    gula: record.gula === '' || record.gula === undefined ? '' : Number(record.gula),
    kolesterol:
      record.kolesterol === '' || record.kolesterol === undefined
        ? ''
        : Number(record.kolesterol),
    asamUrat:
      record.asamUrat === '' || record.asamUrat === undefined ? '' : Number(record.asamUrat),
    bpjs: record.bpjs === 'Tdk' ? 'Tdk' : 'Ya',
    createdAt: Number(record.createdAt || nowMs),
    updatedAt: Number(record.updatedAt || nowMs)
  };
}

export async function saveLansiaToCloud(record) {
  const cleanData = normalizeCloudRecord({
    ...record,
    updatedAt: Date.now()
  });

  if (!isCloudReady() || !navigator.onLine) {
    enqueueOfflineOperation({
      type: 'upsert',
      id: cleanData.id,
      data: cleanData
    });
    return {
      ok: true,
      queued: true,
      syncStatus: 'pending',
      message: 'Tersimpan lokal (Menunggu Sinyal).'
    };
  }

  try {
    const docRef = doc(db, COLLECTION_NAME, cleanData.id);
    await setDoc(
      docRef,
      {
        ...cleanData,
        syncedAt: serverTimestamp()
      },
      { merge: true }
    );
    removeOfflineOperation(cleanData.id);
    return {
      ok: true,
      queued: false,
      syncStatus: 'synced',
      message: 'Data tersimpan ke Firestore.'
    };
  } catch (error) {
    enqueueOfflineOperation({
      type: 'upsert',
      id: cleanData.id,
      data: cleanData
    });
    return {
      ok: false,
      queued: true,
      syncStatus: 'pending',
      message: formatFirebaseError(error)
    };
  }
}

export async function updateLansiaInCloud(record) {
  return saveLansiaToCloud({
    ...record,
    updatedAt: Date.now()
  });
}

export async function deleteLansiaFromCloud(id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) {
    return { ok: false, queued: false, message: 'ID data tidak valid.' };
  }

  if (!isCloudReady() || !navigator.onLine) {
    enqueueOfflineOperation({
      type: 'delete',
      id: cleanId
    });
    return {
      ok: true,
      queued: true,
      message: 'Penghapusan tersimpan di antrean lokal (Menunggu Sinyal).'
    };
  }

  try {
    const docRef = doc(db, COLLECTION_NAME, cleanId);
    await deleteDoc(docRef);
    removeOfflineOperation(cleanId);
    return {
      ok: true,
      queued: false,
      message: 'Data dihapus dari Firestore.'
    };
  } catch (error) {
    enqueueOfflineOperation({
      type: 'delete',
      id: cleanId
    });
    return {
      ok: false,
      queued: true,
      message: formatFirebaseError(error)
    };
  }
}

export async function flushOfflineQueue() {
  const queue = getOfflineQueue();
  if (!isCloudReady() || !navigator.onLine || queue.length === 0) {
    return {
      syncedCount: 0,
      syncedIds: [],
      deletedIds: [],
      remainingCount: queue.length
    };
  }

  let syncedCount = 0;
  const syncedIds = [];
  const deletedIds = [];

  for (const item of [...queue]) {
    try {
      if (item.type === 'delete') {
        await deleteDoc(doc(db, COLLECTION_NAME, item.id));
        deletedIds.push(item.id);
      } else if (item.type === 'upsert' && item.data) {
        const cleanData = normalizeCloudRecord({
          ...item.data,
          updatedAt: Number(item.data.updatedAt || Date.now())
        });
        await setDoc(
          doc(db, COLLECTION_NAME, cleanData.id),
          {
            ...cleanData,
            syncedAt: serverTimestamp()
          },
          { merge: true }
        );
        syncedIds.push(cleanData.id);
      }
      removeOfflineOperation(item.id);
      syncedCount++;
    } catch (error) {
      console.warn(
        'Gagal menyinkronkan item antrean:',
        item.id,
        formatFirebaseError(error)
      );
    }
  }

  return {
    syncedCount,
    syncedIds,
    deletedIds,
    remainingCount: getOfflineQueue().length
  };
}

export function subscribeLansiaRealtime(onRemoteSnapshot, onError) {
  if (!isCloudReady()) {
    return () => {};
  }

  try {
    const q = query(collection(db, COLLECTION_NAME), orderBy('createdAt', 'asc'));
    return onSnapshot(
      q,
      (snapshot) => {
        const remoteItems = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data();
          remoteItems.push({
            ...data,
            id: String(data.id || docSnap.id),
            syncStatus: 'synced'
          });
        });
        onRemoteSnapshot(remoteItems);
      },
      (error) => {
        if (typeof onError === 'function') {
          onError(formatFirebaseError(error));
        }
      }
    );
  } catch (error) {
    if (typeof onError === 'function') {
      onError(formatFirebaseError(error));
    }
    return () => {};
  }
}
