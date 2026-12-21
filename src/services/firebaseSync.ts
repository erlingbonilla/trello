import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import type { User as FirebaseUser } from 'firebase/auth';
import { auth, db, handleFirestoreError, OperationType } from '../firebase';
import type { Card, CardLabel, UnassignedTrItem, User } from '../types';

export const BOARD_ID = 'tablero_st';
const ADMIN_EMAIL = 'erling_bonilla@yahoo.com.mx';
const TR_RETENTION_DAYS = 30;

export interface CloudSyncStatus {
  connected: boolean;
  email: string | null;
  isAuthorized: boolean;
  hydrated: boolean;
  lastSyncedAt: string | null;
  writesThisSession: number;
  readsThisSession: number;
  error: string | null;
}

const syncStats = {
  hydrated: false,
  lastSyncedAt: null as string | null,
  writesThisSession: 0,
  readsThisSession: 0,
  error: null as string | null,
};

// Track fingerprints of what is currently persisted in Firestore to ensure 0 redundant writes
const persistedCardFingerprints = new Map<string, { hash: string; payload: Record<string, any> }>();
const persistedTrFingerprints = new Map<string, { hash: string; payload: Record<string, any> }>();
let persistedConfigHash = '';
let persistedPinsHash = '';
let syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let lastCardsForSync: Card[] = [];
let lastTrsForSync: UnassignedTrItem[] = [];
let hasConfigBeenCreated = false;
let hasPinsBeenCreated = false;

export function sanitizeDocId(rawId: string): string {
  const cleaned = String(rawId || 'doc').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return cleaned || 'doc';
}

function normalizeOrder9(orderNumber: string): string {
  const digits = String(orderNumber || '').replace(/\D/g, '');
  if (!digits) return '000000000';
  return digits.slice(-9).padStart(9, '0');
}

function isWithinRetentionWindow(isoDate?: string): boolean {
  if (!isoDate) return true;
  const ms = Date.parse(isoDate);
  if (Number.isNaN(ms)) return true;
  const ageDays = (Date.now() - ms) / (1000 * 60 * 60 * 24);
  return ageDays <= TR_RETENTION_DAYS;
}

function shouldPersistCard(card: Card): boolean {
  if (card.status !== 'completed') return true;
  // Keep completed TR records for the executive summary within 30 days; prune old or OV/OF completed cards
  if (card.type === 'TR') {
    return isWithinRetentionWindow(card.completedAt || card.updatedAt || card.createdAt);
  }
  return false;
}

function buildCompactItems(items: Card['items']): Array<Record<string, any>> {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 150).map((it, idx) => ({
    id: String(it.id || `item_${idx}`).slice(0, 80),
    productCode: String(it.productCode || '').slice(0, 60),
    description: String(it.description || '').slice(0, 160),
    requestedQty: Number(it.requestedQty || 0),
    pickedQty: Number(it.pickedQty || 0),
    dispatchedQty: Number(it.dispatchedQty || 0),
    bodegaCode: String(it.bodegaCode || '600').slice(0, 30),
    location: String(it.location || 'ST').slice(0, 20),
    isFinished: Boolean(it.isFinished),
    isDispatched: Boolean(it.isDispatched),
  }));
}

function buildCardPayload(card: Card, ownerUid: string): Record<string, any> {
  const docId = sanitizeDocId(card.id);
  const nowIso = new Date().toISOString();
  const payload: Record<string, any> = {
    id: docId,
    boardId: BOARD_ID,
    ownerId: ownerUid,
    type: card.type === 'TR' || card.type === 'OF' ? card.type : 'OV',
    orderNumber: normalizeOrder9(card.orderNumber),
    client: String(card.client || card.note || 'CLIENTE SIN NOMBRE').trim().slice(0, 200) || 'CLIENTE',
    assignedPickerIds: Array.isArray(card.assignedPickerIds)
      ? card.assignedPickerIds.filter(Boolean).map(String).slice(0, 15)
      : [],
    labels: Array.isArray(card.labels)
      ? card.labels.filter(Boolean).map(String).slice(0, 15)
      : [],
    items: buildCompactItems(card.items),
    clientCreatedAt: String(card.createdAt || nowIso).slice(0, 40),
    clientUpdatedAt: String(card.updatedAt || nowIso).slice(0, 40),
    isMulti: Boolean(card.isMulti),
    status: card.status === 'despacho' || card.status === 'completed' ? card.status : 'picking',
  };

  if (card.po) payload.po = String(card.po).slice(0, 40);
  if (typeof card.orderIndex === 'number' && Number.isFinite(card.orderIndex)) {
    payload.orderIndex = Math.max(0, Math.min(10000, Math.round(card.orderIndex)));
  }
  if (card.fechaImp) payload.fechaImp = String(card.fechaImp).slice(0, 32);
  if (card.horaImp) payload.horaImp = String(card.horaImp).slice(0, 32);
  if (typeof card.isManualTr === 'boolean') payload.isManualTr = card.isManualTr;
  if (card.note) payload.note = String(card.note).slice(0, 240);
  if (typeof card.expectedLines === 'number' && card.expectedLines >= 1 && card.expectedLines <= 5000) {
    payload.expectedLines = Math.round(card.expectedLines);
  }
  if (typeof card.pickedUniqueCount === 'number' && card.pickedUniqueCount >= 0) {
    payload.pickedUniqueCount = Math.min(5000, Math.round(card.pickedUniqueCount));
  }
  if (typeof card.dispatchedUniqueCount === 'number' && card.dispatchedUniqueCount >= 0) {
    payload.dispatchedUniqueCount = Math.min(5000, Math.round(card.dispatchedUniqueCount));
  }
  if (Array.isArray(card.wmsPickerNames)) {
    payload.wmsPickerNames = card.wmsPickerNames.filter(Boolean).map(String).slice(0, 20);
  }
  if (card.createdBy) payload.createdBy = String(card.createdBy).slice(0, 120);
  if (card.assignedAt) payload.assignedAt = String(card.assignedAt).slice(0, 40);
  if (card.wmsFirstPickAt) payload.wmsFirstPickAt = String(card.wmsFirstPickAt).slice(0, 40);
  if (card.pickedCompletedAt) payload.pickedCompletedAt = String(card.pickedCompletedAt).slice(0, 40);
  if (card.completedAt) payload.completedAt = String(card.completedAt).slice(0, 40);
  if (card.manualStatusLock === 'despacho' || card.manualStatusLock === 'completed') {
    payload.manualStatusLock = card.manualStatusLock;
  }

  return payload;
}

function buildUnassignedTrPayload(tr: UnassignedTrItem, ownerUid: string): Record<string, any> {
  const docId = sanitizeDocId(tr.id);
  const nowIso = new Date().toISOString();
  const payload: Record<string, any> = {
    id: docId,
    boardId: BOARD_ID,
    ownerId: ownerUid,
    orderNumber: normalizeOrder9(tr.orderNumber),
    note: String(tr.note || 'TRASLADO BODEGA ST').trim().slice(0, 240) || 'TRASLADO BODEGA ST',
    labels: Array.isArray(tr.labels) && tr.labels.length > 0
      ? tr.labels.filter(Boolean).map(String).slice(0, 15)
      : ['traslado'],
    createdBy: String(tr.createdBy || 'Master').trim().slice(0, 120) || 'Master',
    clientCreatedAt: String(tr.createdAt || nowIso).slice(0, 40),
    clientUpdatedAt: String(tr.updatedAt || tr.createdAt || nowIso).slice(0, 40),
  };

  if (typeof tr.expectedLines === 'number' && tr.expectedLines >= 1 && tr.expectedLines <= 5000) {
    payload.expectedLines = Math.round(tr.expectedLines);
  }

  return payload;
}

function payloadFingerprint(payload: Record<string, any>): string {
  // Exclude ownerId/boardId noise or timestamps that change identically
  const clone: Record<string, any> = { ...payload };
  delete clone.ownerId;
  delete clone.createdAt;
  delete clone.updatedAt;
  return JSON.stringify(clone);
}

function cardFromFirestoreDoc(data: Record<string, any>): Card {
  return {
    id: String(data.id),
    type: data.type,
    orderNumber: String(data.orderNumber),
    po: data.po,
    client: String(data.client || ''),
    assignedPickerIds: Array.isArray(data.assignedPickerIds) ? data.assignedPickerIds : [],
    labels: Array.isArray(data.labels) ? data.labels : [],
    items: Array.isArray(data.items) ? data.items : [],
    createdAt: String(data.clientCreatedAt || new Date().toISOString()),
    updatedAt: String(data.clientUpdatedAt || data.clientCreatedAt || new Date().toISOString()),
    isMulti: Boolean(data.isMulti),
    status: data.status || 'picking',
    orderIndex: typeof data.orderIndex === 'number' ? data.orderIndex : 0,
    fechaImp: data.fechaImp,
    horaImp: data.horaImp,
    isManualTr: data.isManualTr,
    note: data.note,
    expectedLines: typeof data.expectedLines === 'number' ? data.expectedLines : undefined,
    pickedUniqueCount: typeof data.pickedUniqueCount === 'number' ? data.pickedUniqueCount : undefined,
    dispatchedUniqueCount: typeof data.dispatchedUniqueCount === 'number' ? data.dispatchedUniqueCount : undefined,
    wmsPickerNames: Array.isArray(data.wmsPickerNames) ? data.wmsPickerNames : undefined,
    createdBy: data.createdBy,
    assignedAt: data.assignedAt,
    wmsFirstPickAt: data.wmsFirstPickAt,
    pickedCompletedAt: data.pickedCompletedAt,
    completedAt: data.completedAt,
    manualStatusLock: data.manualStatusLock,
  };
}

function trFromFirestoreDoc(data: Record<string, any>): UnassignedTrItem {
  return {
    id: String(data.id),
    orderNumber: String(data.orderNumber),
    note: String(data.note || 'TRASLADO BODEGA ST'),
    expectedLines: typeof data.expectedLines === 'number' ? data.expectedLines : undefined,
    labels: Array.isArray(data.labels) ? data.labels : ['traslado'],
    createdAt: String(data.clientCreatedAt || new Date().toISOString()),
    createdBy: String(data.createdBy || 'Master'),
    updatedAt: data.clientUpdatedAt,
  };
}

export function isVerifiedAdminEmail(user: FirebaseUser | null): boolean {
  return Boolean(user && user.emailVerified && user.email?.toLowerCase() === ADMIN_EMAIL);
}

export function isTransientFirestoreError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err || '').toLowerCase();
  const code = String((err as any)?.code || '').toLowerCase();
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    msg.includes('client is offline') ||
    msg.includes('unavailable') ||
    msg.includes('network') ||
    msg.includes('failed to fetch')
  );
}

async function withTransientRetry<T>(fn: () => Promise<T>, retries = 1, delayMs = 1200): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (retries > 0 && isTransientFirestoreError(err)) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      return withTransientRetry(fn, retries - 1, delayMs * 1.5);
    }
    throw err;
  }
}

export async function ensureBoardMemberOrAdmin(user: FirebaseUser): Promise<boolean> {
  if (!user.emailVerified) return false;
  const boardRef = doc(db, 'boards', BOARD_ID);

  try {
    const boardSnap = await withTransientRetry(() => getDoc(boardRef), 2, 1200);
    syncStats.readsThisSession += 1;

    if (!boardSnap.exists()) {
      if (isVerifiedAdminEmail(user)) {
        await setDoc(boardRef, {
          name: 'Tablero Logístico ST',
          ownerId: user.uid,
          clearEpoch: 1,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        syncStats.writesThisSession += 1;
        return true;
      }
      return false;
    }

    if (isVerifiedAdminEmail(user)) return true;

    const adminSnap = await withTransientRetry(() => getDoc(doc(db, 'admins', user.uid)), 1, 1000);
    syncStats.readsThisSession += 1;
    if (adminSnap.exists() && adminSnap.data()?.active === true) return true;

    const memberSnap = await withTransientRetry(
      () => getDoc(doc(db, 'boards', BOARD_ID, 'members', user.uid)),
      1,
      1000
    );
    syncStats.readsThisSession += 1;
    return memberSnap.exists() && memberSnap.data()?.active === true;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `boards/${BOARD_ID}`);
  }
}

export interface HydratedCloudState {
  cards: Card[];
  unassignedTrs: UnassignedTrItem[];
  labels?: CardLabel[];
  users?: User[];
}

/**
 * One-time startup read (quota-safe: never runs on intervals).
 * Loads active board cards, queued TRs, custom labels, and roster from Firestore.
 */
export async function loadCloudBoardOnce(user: FirebaseUser): Promise<HydratedCloudState | null> {
  const authorized = await ensureBoardMemberOrAdmin(user);
  if (!authorized) {
    syncStats.error = 'Tu cuenta Google aún no está autorizada como miembro del tablero.';
    return null;
  }

  persistedCardFingerprints.clear();
  persistedTrFingerprints.clear();

  const cardsPath = `boards/${BOARD_ID}/cards`;
  const trsPath = `boards/${BOARD_ID}/unassigned_trs`;
  const configPath = `boards/${BOARD_ID}/settings/app_config`;
  const secretsPath = `boards/${BOARD_ID}/admin_secrets/user_pins`;

  let cards: Card[] = [];
  let unassignedTrs: UnassignedTrItem[] = [];
  let labels: CardLabel[] | undefined;
  let users: User[] | undefined;

  try {
    const cardsSnap = await getDocs(
      query(collection(db, cardsPath), where('boardId', '==', BOARD_ID), limit(250))
    );
    syncStats.readsThisSession += Math.max(1, cardsSnap.size);

    cardsSnap.forEach(docSnap => {
      const raw = docSnap.data();
      const card = cardFromFirestoreDoc(raw);
      const payload = buildCardPayload(card, String(raw.ownerId || user.uid));
      persistedCardFingerprints.set(docSnap.id, {
        hash: payloadFingerprint(payload),
        payload,
      });
      cards.push(card);
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, cardsPath);
  }

  try {
    const trsSnap = await getDocs(
      query(collection(db, trsPath), where('boardId', '==', BOARD_ID), limit(250))
    );
    syncStats.readsThisSession += Math.max(1, trsSnap.size);

    trsSnap.forEach(docSnap => {
      const raw = docSnap.data();
      const tr = trFromFirestoreDoc(raw);
      const payload = buildUnassignedTrPayload(tr, String(raw.ownerId || user.uid));
      persistedTrFingerprints.set(docSnap.id, {
        hash: payloadFingerprint(payload),
        payload,
      });
      unassignedTrs.push(tr);
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, trsPath);
  }

  try {
    const cfgSnap = await getDoc(doc(db, configPath));
    syncStats.readsThisSession += 1;
    if (cfgSnap.exists()) {
      hasConfigBeenCreated = true;
      const cfg = cfgSnap.data();
      if (Array.isArray(cfg.labels) && cfg.labels.length > 0) {
        labels = cfg.labels;
      }
      let pinsMap: Record<string, string> = {};
      if (isVerifiedAdminEmail(user)) {
        try {
          const pinSnap = await getDoc(doc(db, secretsPath));
          syncStats.readsThisSession += 1;
          if (pinSnap.exists()) {
            hasPinsBeenCreated = true;
            pinsMap = (pinSnap.data()?.pins as Record<string, string>) || {};
            persistedPinsHash = JSON.stringify(pinsMap);
          }
        } catch {
          // Non-fatal if secrets doc doesn't exist yet
        }
      }
      if (Array.isArray(cfg.roster) && cfg.roster.length > 0) {
        users = cfg.roster.map((u: any) => ({
          id: String(u.id),
          username: String(u.username),
          name: String(u.name),
          role: u.role,
          active: Boolean(u.active),
          avatarColor: u.avatarColor,
          password: pinsMap[String(u.id)] || undefined,
        }));
      }
      persistedConfigHash = JSON.stringify({
        labels: cfg.labels || [],
        roster: cfg.roster || [],
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, configPath);
  }

  syncStats.hydrated = true;
  syncStats.error = null;
  syncStats.lastSyncedAt = new Date().toISOString();

  return { cards, unassignedTrs, labels, users };
}

/**
 * Computes diff against cached Firestore fingerprints and writes ONLY changed/added/deleted docs.
 * Guarantees zero redundant writes during normal polling.
 */
export async function syncDiffToFirestore(cards: Card[], unassignedTrs: UnassignedTrItem[]): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const isAdminUser = isVerifiedAdminEmail(user);

  // Safety guard: never wipe an entire non-empty Firestore board from an empty poll
  // (explicit full clears must go through clearCloudBoard())
  if (
    cards.length === 0 &&
    unassignedTrs.length === 0 &&
    (persistedCardFingerprints.size > 0 || persistedTrFingerprints.size > 0)
  ) {
    return;
  }

  let firstSyncError: string | null = null;
  const desiredCardIds = new Set<string>();
  const desiredTrIds = new Set<string>();

  // 1. Cards diff
  for (const card of cards) {
    if (!shouldPersistCard(card)) continue;
    const docId = sanitizeDocId(card.id);
    desiredCardIds.add(docId);

    const prev = persistedCardFingerprints.get(docId);
    const ownerUid = prev?.payload?.ownerId || user.uid;
    const nextPayload = buildCardPayload(card, ownerUid);
    const nextHash = payloadFingerprint(nextPayload);

    if (!prev) {
      const cardPath = `boards/${BOARD_ID}/cards/${docId}`;
      try {
        await setDoc(doc(db, cardPath), {
          ...nextPayload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        persistedCardFingerprints.set(docId, { hash: nextHash, payload: nextPayload });
        syncStats.writesThisSession += 1;
      } catch (err) {
        firstSyncError = firstSyncError || (err instanceof Error ? err.message : String(err));
        console.error(`Firestore CREATE error (${cardPath}):`, err);
      }
    } else if (prev.hash !== nextHash) {
      // Terminal state check: skip update for non-admin if already completed
      if (prev.payload.status === 'completed' && !isAdminUser) {
        continue;
      }

      const cardPath = `boards/${BOARD_ID}/cards/${docId}`;
      const diffFields: Record<string, any> = {};
      const allKeys = new Set([...Object.keys(prev.payload), ...Object.keys(nextPayload)]);
      allKeys.forEach(k => {
        if (k === 'id' || k === 'boardId' || k === 'ownerId' || k === 'clientCreatedAt') return;
        if (JSON.stringify(prev.payload[k]) !== JSON.stringify(nextPayload[k])) {
          if (nextPayload[k] !== undefined) {
            diffFields[k] = nextPayload[k];
          }
        }
      });

      if (Object.keys(diffFields).length > 0) {
        diffFields.clientUpdatedAt = nextPayload.clientUpdatedAt;
        diffFields.updatedAt = serverTimestamp();

        // Determine if update touches strictly one non-admin action or needs split
        const metadataKeys = new Set([
          'assignedPickerIds', 'labels', 'orderIndex', 'note', 'client',
          'expectedLines', 'assignedAt', 'isManualTr', 'manualStatusLock',
          'status', 'pickedCompletedAt', 'clientUpdatedAt', 'updatedAt',
        ]);
        const progressKeys = new Set([
          'po', 'fechaImp', 'horaImp', 'items', 'isMulti',
          'pickedUniqueCount', 'dispatchedUniqueCount', 'wmsPickerNames',
          'wmsFirstPickAt', 'pickedCompletedAt', 'completedAt', 'status',
          'manualStatusLock', 'clientUpdatedAt', 'updatedAt',
        ]);

        const changedKeys = Object.keys(diffFields);
        const fitsMeta = changedKeys.every(k => metadataKeys.has(k));
        const fitsProgress = changedKeys.every(k => progressKeys.has(k));

        try {
          if (isAdminUser || fitsMeta || fitsProgress) {
            await updateDoc(doc(db, cardPath), diffFields);
            syncStats.writesThisSession += 1;
          } else {
            const metaPatch: Record<string, any> = {};
            const progressPatch: Record<string, any> = {};
            changedKeys.forEach(k => {
              if (k === 'clientUpdatedAt' || k === 'updatedAt') return;
              if (metadataKeys.has(k)) metaPatch[k] = diffFields[k];
              else if (progressKeys.has(k)) progressPatch[k] = diffFields[k];
            });
            if (Object.keys(metaPatch).length > 0) {
              await updateDoc(doc(db, cardPath), {
                ...metaPatch,
                clientUpdatedAt: nextPayload.clientUpdatedAt,
                updatedAt: serverTimestamp(),
              });
              syncStats.writesThisSession += 1;
            }
            if (Object.keys(progressPatch).length > 0) {
              await updateDoc(doc(db, cardPath), {
                ...progressPatch,
                clientUpdatedAt: nextPayload.clientUpdatedAt,
                updatedAt: serverTimestamp(),
              });
              syncStats.writesThisSession += 1;
            }
          }
          persistedCardFingerprints.set(docId, { hash: nextHash, payload: nextPayload });
        } catch (err) {
          firstSyncError = firstSyncError || (err instanceof Error ? err.message : String(err));
          console.error(`Firestore UPDATE error (${cardPath}):`, err);
        }
      }
    }
  }

  // Delete cards that were removed individually (never mass-wipe when array is unexpectedly empty)
  if (cards.length > 0 || persistedCardFingerprints.size <= 1) {
    for (const existingDocId of Array.from(persistedCardFingerprints.keys())) {
      if (!desiredCardIds.has(existingDocId)) {
        const cardPath = `boards/${BOARD_ID}/cards/${existingDocId}`;
        try {
          await deleteDoc(doc(db, cardPath));
          persistedCardFingerprints.delete(existingDocId);
          syncStats.writesThisSession += 1;
        } catch (err) {
          firstSyncError = firstSyncError || (err instanceof Error ? err.message : String(err));
          console.error(`Firestore DELETE error (${cardPath}):`, err);
        }
      }
    }
  }

  // 2. Unassigned TRs diff
  for (const tr of unassignedTrs) {
    const docId = sanitizeDocId(tr.id);
    desiredTrIds.add(docId);

    const prev = persistedTrFingerprints.get(docId);
    const ownerUid = prev?.payload?.ownerId || user.uid;
    const nextPayload = buildUnassignedTrPayload(tr, ownerUid);
    const nextHash = payloadFingerprint(nextPayload);

    if (!prev) {
      const trPath = `boards/${BOARD_ID}/unassigned_trs/${docId}`;
      try {
        await setDoc(doc(db, trPath), {
          ...nextPayload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        persistedTrFingerprints.set(docId, { hash: nextHash, payload: nextPayload });
        syncStats.writesThisSession += 1;
      } catch (err) {
        firstSyncError = firstSyncError || (err instanceof Error ? err.message : String(err));
        console.error(`Firestore CREATE error (${trPath}):`, err);
      }
    } else if (prev.hash !== nextHash) {
      const trPath = `boards/${BOARD_ID}/unassigned_trs/${docId}`;
      const diffFields: Record<string, any> = {
        note: nextPayload.note,
        labels: nextPayload.labels,
        clientUpdatedAt: nextPayload.clientUpdatedAt,
        updatedAt: serverTimestamp(),
      };
      if (nextPayload.expectedLines !== undefined) {
        diffFields.expectedLines = nextPayload.expectedLines;
      }
      try {
        await updateDoc(doc(db, trPath), diffFields);
        persistedTrFingerprints.set(docId, { hash: nextHash, payload: nextPayload });
        syncStats.writesThisSession += 1;
      } catch (err) {
        firstSyncError = firstSyncError || (err instanceof Error ? err.message : String(err));
        console.error(`Firestore UPDATE error (${trPath}):`, err);
      }
    }
  }

  if (unassignedTrs.length > 0 || persistedTrFingerprints.size <= 1) {
    for (const existingTrId of Array.from(persistedTrFingerprints.keys())) {
      if (!desiredTrIds.has(existingTrId)) {
        const trPath = `boards/${BOARD_ID}/unassigned_trs/${existingTrId}`;
        try {
          await deleteDoc(doc(db, trPath));
          persistedTrFingerprints.delete(existingTrId);
          syncStats.writesThisSession += 1;
        } catch (err) {
          firstSyncError = firstSyncError || (err instanceof Error ? err.message : String(err));
          console.error(`Firestore DELETE error (${trPath}):`, err);
        }
      }
    }
  }

  syncStats.lastSyncedAt = new Date().toISOString();
  syncStats.error = firstSyncError;
}

export function scheduleFirestoreSync(cards: Card[], unassignedTrs: UnassignedTrItem[]) {
  if (!auth.currentUser || !auth.currentUser.emailVerified || !syncStats.hydrated) return;
  lastCardsForSync = cards;
  lastTrsForSync = unassignedTrs;
  if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
  syncDebounceTimer = setTimeout(() => {
    syncDiffToFirestore(lastCardsForSync, lastTrsForSync).catch(err => {
      syncStats.error = err instanceof Error ? err.message : String(err);
    });
  }, 1500);
}

export async function clearCloudBoard(): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  if (syncDebounceTimer) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }

  const cardsPath = `boards/${BOARD_ID}/cards`;
  const batch = writeBatch(db);
  let ops = 0;

  try {
    const cardsSnap = await getDocs(
      query(collection(db, cardsPath), where('boardId', '==', BOARD_ID), limit(250))
    );
    syncStats.readsThisSession += Math.max(1, cardsSnap.size);

    cardsSnap.forEach(d => {
      batch.delete(d.ref);
      ops += 1;
    });

    if (ops > 0) {
      await batch.commit();
      syncStats.writesThisSession += ops;
    }

    const boardRef = doc(db, 'boards', BOARD_ID);
    await updateDoc(boardRef, {
      clearEpoch: Date.now(),
      updatedAt: serverTimestamp(),
    });
    syncStats.writesThisSession += 1;

    persistedCardFingerprints.clear();
    syncStats.lastSyncedAt = new Date().toISOString();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, cardsPath);
  }
}

export async function deleteCloudCard(cardId: string): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;
  const docId = sanitizeDocId(cardId);
  const cardPath = `boards/${BOARD_ID}/cards/${docId}`;
  try {
    await deleteDoc(doc(db, cardPath));
    persistedCardFingerprints.delete(docId);
    syncStats.writesThisSession += 1;
    syncStats.lastSyncedAt = new Date().toISOString();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, cardPath);
  }
}

export async function deleteCloudUnassignedTr(trId: string): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;
  const docId = sanitizeDocId(trId);
  const trPath = `boards/${BOARD_ID}/unassigned_trs/${docId}`;
  try {
    await deleteDoc(doc(db, trPath));
    persistedTrFingerprints.delete(docId);
    syncStats.writesThisSession += 1;
    syncStats.lastSyncedAt = new Date().toISOString();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, trPath);
  }
}

export async function syncAppConfigToFirestore(labels: CardLabel[], users: User[]): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified || !syncStats.hydrated) return;

  const cleanLabels = (labels || []).slice(0, 50).map(l => ({
    id: String(l.id).slice(0, 60),
    name: String(l.name).slice(0, 80),
    bg: String(l.bg || '').slice(0, 40),
    text: String(l.text || '').slice(0, 40),
    border: String(l.border || '').slice(0, 40),
  }));

  // Strip passwords/PII from shared roster
  const cleanRoster = (users || []).slice(0, 50).map(u => ({
    id: String(u.id).slice(0, 80),
    username: String(u.username).slice(0, 60),
    name: String(u.name).slice(0, 100),
    role: u.role,
    active: Boolean(u.active),
    avatarColor: String(u.avatarColor || 'bg-slate-700').slice(0, 40),
  }));

  const nextHash = JSON.stringify({ labels: cleanLabels, roster: cleanRoster });
  const configPath = `boards/${BOARD_ID}/settings/app_config`;

  if (nextHash !== persistedConfigHash) {
    try {
      if (!hasConfigBeenCreated) {
        await setDoc(doc(db, configPath), {
          boardId: BOARD_ID,
          ownerId: user.uid,
          labels: cleanLabels,
          roster: cleanRoster,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        hasConfigBeenCreated = true;
      } else {
        await updateDoc(doc(db, configPath), {
          labels: cleanLabels,
          roster: cleanRoster,
          updatedAt: serverTimestamp(),
        });
      }
      persistedConfigHash = nextHash;
      syncStats.writesThisSession += 1;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, configPath);
    }
  }

  // Admin-only isolated credentials store for custom users
  if (isVerifiedAdminEmail(user)) {
    const pinsMap: Record<string, string> = {};
    (users || []).slice(0, 50).forEach(u => {
      if (u.password) pinsMap[String(u.id)] = String(u.password).slice(0, 60);
    });
    const nextPinsHash = JSON.stringify(pinsMap);
    if (nextPinsHash !== persistedPinsHash) {
      const secretsPath = `boards/${BOARD_ID}/admin_secrets/user_pins`;
      try {
        if (!hasPinsBeenCreated) {
          await setDoc(doc(db, secretsPath), {
            boardId: BOARD_ID,
            ownerId: user.uid,
            pins: pinsMap,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          hasPinsBeenCreated = true;
        } else {
          await updateDoc(doc(db, secretsPath), {
            pins: pinsMap,
            updatedAt: serverTimestamp(),
          });
        }
        persistedPinsHash = nextPinsHash;
        syncStats.writesThisSession += 1;
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, secretsPath);
      }
    }
  }
}

export function getCloudSyncStats(): CloudSyncStatus {
  const user = auth.currentUser;
  return {
    connected: Boolean(user),
    email: user?.email || null,
    isAuthorized: Boolean(user && (syncStats.hydrated || isVerifiedAdminEmail(user))),
    hydrated: syncStats.hydrated,
    lastSyncedAt: syncStats.lastSyncedAt,
    writesThisSession: syncStats.writesThisSession,
    readsThisSession: syncStats.readsThisSession,
    error: syncStats.error,
  };
}

export function resetCloudSyncSession() {
  persistedCardFingerprints.clear();
  persistedTrFingerprints.clear();
  persistedConfigHash = '';
  persistedPinsHash = '';
  hasConfigBeenCreated = false;
  hasPinsBeenCreated = false;
  syncStats.hydrated = false;
  syncStats.lastSyncedAt = null;
  syncStats.error = null;
  if (syncDebounceTimer) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }
}
