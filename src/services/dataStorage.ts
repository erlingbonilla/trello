import {
  BodegaCatalogEntry,
  Card,
  CardItem,
  CardType,
  CompletedOrderAudit,
  LiOrderRecord,
  Role,
  TransactionRecord,
  UnassignedTrItem,
  User,
} from '../types';
import { INITIAL_BODEGAS, isSTLocation, getBodegaLocation } from '../data/bodegasCatalog';
import { INITIAL_CARDS, INITIAL_LI_ORDERS, INITIAL_TRANSACTIONS } from '../data/mockOneDriveData';
import { INITIAL_USERS } from '../data/initialUsers';
import { INITIAL_SEEDED_CARDS } from '../data/initialSeededCards';
import { INITIAL_CARD_LABELS } from '../data/labels';
import { normalizeProductCode, normalizeOrderNumber } from '../utils/productUtils';
import {
  clearCloudBoard,
  deleteCloudCard,
  syncAppConfigToFirestore,
} from './firebaseSync';

const STORAGE_KEYS = {
  USERS: 'app_trello_users_v3',
  CURRENT_USER: 'app_trello_current_user_v3',
  AUTH_USER: 'app_trello_auth_user_v3',
  CARDS: 'app_trello_cards_v3',
  LI_ORDERS: 'app_trello_li_orders_v3',
  TRANSACTIONS: 'app_trello_transactions_v3',
  BODEGAS: 'app_trello_bodegas_v3',
  COMPLETED_AUDITS: 'app_trello_audits_v3',
  LABELS: 'app_trello_labels_v3',
};

// Safe helper to write to localStorage without throwing QuotaExceededError
export function safeSetStorage(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (e: any) {
    console.warn(`LocalStorage quota exceeded writing to key "${key}". Pruning older cache...`, e);
    // If quota exceeded, clean up large non-critical caches
    try {
      localStorage.removeItem(STORAGE_KEYS.LI_ORDERS);
      localStorage.removeItem(STORAGE_KEYS.TRANSACTIONS);
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }
}

// Clean up bloated localStorage from previous sessions
export function cleanupStorageQuotas() {
  try {
    const rawLi = localStorage.getItem(STORAGE_KEYS.LI_ORDERS);
    if (rawLi && rawLi.length > 200000) {
      // More than 200KB, prune to safe size
      const parsed = JSON.parse(rawLi);
      if (Array.isArray(parsed)) {
        safeSetStorage(STORAGE_KEYS.LI_ORDERS, JSON.stringify(parsed.slice(0, 100)));
      }
    }
  } catch {
    localStorage.removeItem(STORAGE_KEYS.LI_ORDERS);
  }

  try {
    const rawTx = localStorage.getItem(STORAGE_KEYS.TRANSACTIONS);
    if (rawTx && rawTx.length > 200000) {
      const parsed = JSON.parse(rawTx);
      if (Array.isArray(parsed)) {
        safeSetStorage(STORAGE_KEYS.TRANSACTIONS, JSON.stringify(parsed.slice(0, 150)));
      }
    }
  } catch {
    localStorage.removeItem(STORAGE_KEYS.TRANSACTIONS);
  }
}

// Initialize storage if empty, and ensure latest default orders like 200407844 are available
export function initStorage() {
  cleanupStorageQuotas();

  // Strictly enforce ONLY users from the official CSV list (INITIAL_USERS)
  const validUsernames = new Set(INITIAL_USERS.map(u => u.username.toLowerCase()));
  try {
    const rawUsers = localStorage.getItem(STORAGE_KEYS.USERS);
    if (!rawUsers || !localStorage.getItem('app_trello_users_csv_v1')) {
      // Direct reset to only the 12 official CSV users
      safeSetStorage(STORAGE_KEYS.USERS, JSON.stringify(INITIAL_USERS));
      safeSetStorage('app_trello_users_csv_v1', 'true');
    } else {
      const parsed: User[] = JSON.parse(rawUsers);
      // Preserve custom-created users alongside official CSV users
      const filtered = parsed.filter(u => u && u.id && u.username);
      // Ensure all 12 built-ins are present with proper passwords and roles
      INITIAL_USERS.forEach(initUser => {
        const idx = filtered.findIndex(u => u.username.toLowerCase() === initUser.username.toLowerCase());
        if (idx === -1) {
          filtered.push(initUser);
        } else {
          filtered[idx].password = initUser.password;
          filtered[idx].role = initUser.role;
          filtered[idx].name = initUser.name;
        }
      });
      safeSetStorage(STORAGE_KEYS.USERS, JSON.stringify(filtered));
    }
  } catch {
    safeSetStorage(STORAGE_KEYS.USERS, JSON.stringify(INITIAL_USERS));
  }

  // Ensure current user is valid against stored users
  try {
    const allStoredUsers: User[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.USERS) || '[]');
    const allUsernames = new Set(allStoredUsers.map(u => String(u.username || '').toLowerCase()));
    const current = JSON.parse(localStorage.getItem(STORAGE_KEYS.CURRENT_USER) || 'null');
    if (!current || !allUsernames.has((current.username || '').toLowerCase())) {
      safeSetStorage(STORAGE_KEYS.CURRENT_USER, JSON.stringify(INITIAL_USERS[0])); // Erling (Master)
    }
    const auth = JSON.parse(localStorage.getItem(STORAGE_KEYS.AUTH_USER) || 'null');
    if (auth && !allUsernames.has((auth.username || '').toLowerCase())) {
      localStorage.removeItem(STORAGE_KEYS.AUTH_USER);
    }
  } catch {
    safeSetStorage(STORAGE_KEYS.CURRENT_USER, JSON.stringify(INITIAL_USERS[0]));
  }
  if (!localStorage.getItem(STORAGE_KEYS.CARDS)) {
    safeSetStorage(STORAGE_KEYS.CARDS, JSON.stringify([]));
  }
  if (!localStorage.getItem(STORAGE_KEYS.LI_ORDERS)) {
    safeSetStorage(STORAGE_KEYS.LI_ORDERS, JSON.stringify(INITIAL_LI_ORDERS));
  } else {
    // Ensure any orders in INITIAL_LI_ORDERS like 200407844 are present
    try {
      const storedLi: LiOrderRecord[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.LI_ORDERS) || '[]');
      const missing = INITIAL_LI_ORDERS.filter(
        initRow => !storedLi.some(
          sRow => sRow.orderNumber === initRow.orderNumber && sRow.productCode === initRow.productCode
        )
      );
      if (missing.length > 0) {
        safeSetStorage(STORAGE_KEYS.LI_ORDERS, JSON.stringify([...missing, ...storedLi].slice(0, 200)));
      }
    } catch {
      safeSetStorage(STORAGE_KEYS.LI_ORDERS, JSON.stringify(INITIAL_LI_ORDERS));
    }
  }
  if (!localStorage.getItem(STORAGE_KEYS.TRANSACTIONS)) {
    safeSetStorage(STORAGE_KEYS.TRANSACTIONS, JSON.stringify(INITIAL_TRANSACTIONS));
  }
  if (!localStorage.getItem(STORAGE_KEYS.BODEGAS)) {
    safeSetStorage(STORAGE_KEYS.BODEGAS, JSON.stringify(INITIAL_BODEGAS));
  }
  if (!localStorage.getItem(STORAGE_KEYS.COMPLETED_AUDITS)) {
    const sampleAudit: CompletedOrderAudit[] = [
      {
        orderNumber: '100480001',
        type: 'OV',
        client: 'DISTRIBUIDORA DE ELECTRICIDAD CAESS S.A.',
        completedAt: '2026-10-31 16:40:00',
        pickerNames: ['Miguel', 'Equipo Despacho'],
        totalItems: 1,
        transactions: INITIAL_TRANSACTIONS.filter(t => t.orderNumber === '100480001'),
      },
    ];
    localStorage.setItem(STORAGE_KEYS.COMPLETED_AUDITS, JSON.stringify(sampleAudit));
  }
  if (!localStorage.getItem(STORAGE_KEYS.LABELS)) {
    safeSetStorage(STORAGE_KEYS.LABELS, JSON.stringify(INITIAL_CARD_LABELS));
  }
}

// Labels Management
export function getStoredLabels(): import('../types').CardLabel[] {
  initStorage();
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.LABELS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // Fallback
  }
  return INITIAL_CARD_LABELS;
}

export function saveStoredLabels(labels: import('../types').CardLabel[]) {
  safeSetStorage(STORAGE_KEYS.LABELS, JSON.stringify(labels));
  syncAppConfigToFirestore(labels, getUsers()).catch(() => {});
}

export function updateLabelDefinition(id: string, updated: Partial<import('../types').CardLabel>): boolean {
  const labels = getStoredLabels();
  const idx = labels.findIndex(l => l.id === id);
  if (idx === -1) return false;
  labels[idx] = { ...labels[idx], ...updated };
  saveStoredLabels(labels);
  return true;
}

export function addCustomLabel(newLabel: Omit<import('../types').CardLabel, 'id'>): import('../types').CardLabel {
  const labels = getStoredLabels();
  const created: import('../types').CardLabel = {
    ...newLabel,
    id: `label_${Date.now()}`,
  };
  labels.push(created);
  saveStoredLabels(labels);
  return created;
}

export function deleteCustomLabel(id: string): boolean {
  const labels = getStoredLabels();
  const filtered = labels.filter(l => l.id !== id);
  saveStoredLabels(filtered);
  return true;
}

export function resetLabelsToDefault(): import('../types').CardLabel[] {
  saveStoredLabels(INITIAL_CARD_LABELS);
  return INITIAL_CARD_LABELS;
}

// Users & Authentication
export function getUsers(): User[] {
  initStorage();
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.USERS) || '[]');
  } catch {
    return INITIAL_USERS;
  }
}

export function saveUsers(users: User[]) {
  localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(users));
  syncAppConfigToFirestore(getStoredLabels(), users).catch(() => {});
}

export function getCurrentUser(): User {
  initStorage();
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.CURRENT_USER) || 'null') || INITIAL_USERS[0];
  } catch {
    return INITIAL_USERS[0];
  }
}

export function setCurrentUser(user: User) {
  localStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(user));
  localStorage.setItem(STORAGE_KEYS.AUTH_USER, JSON.stringify(user));
}

export function getAuthenticatedUser(): User | null {
  initStorage();
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.AUTH_USER);
    if (raw) {
      return JSON.parse(raw);
    }
  } catch {
    //
  }
  return null;
}

export function validateCredentials(usernameOrId: string, pass: string): User | null {
  const users = getUsers();
  const found = users.find(
    u => (u.id === usernameOrId || u.username.toLowerCase() === usernameOrId.trim().toLowerCase()) && u.active
  );
  if (!found) return null;
  if (found.password && found.password !== pass.trim()) {
    return null;
  }
  return found;
}

export function logoutUser() {
  localStorage.removeItem(STORAGE_KEYS.AUTH_USER);
}

export function addUser(user: Omit<User, 'id'>): User {
  const users = getUsers();
  const newUser: User = {
    ...user,
    id: `user_${Date.now()}`,
  };
  users.push(newUser);
  saveUsers(users);
  return newUser;
}

// Bodegas
export function getBodegas(): BodegaCatalogEntry[] {
  initStorage();
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.BODEGAS) || '[]');
  } catch {
    return INITIAL_BODEGAS;
  }
}

export function saveBodegas(bodegas: BodegaCatalogEntry[]) {
  localStorage.setItem(STORAGE_KEYS.BODEGAS, JSON.stringify(bodegas));
}

// LI Orders
export function getLiOrders(): LiOrderRecord[] {
  initStorage();
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.LI_ORDERS) || '[]');
  } catch {
    return INITIAL_LI_ORDERS;
  }
}

export function saveLiOrders(records: LiOrderRecord[]) {
  // Keep only a safe sliding window of items in localStorage (max 150 items)
  const trimmed = records.slice(0, 150);
  safeSetStorage(STORAGE_KEYS.LI_ORDERS, JSON.stringify(trimmed));
}

// Transactions
export function getTransactions(): TransactionRecord[] {
  initStorage();
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.TRANSACTIONS) || '[]');
  } catch {
    return INITIAL_TRANSACTIONS;
  }
}

export function saveTransactions(txs: TransactionRecord[]) {
  // Keep up to 5000 transactions in localStorage without truncating active order lines
  const trimmed = txs.slice(0, 5000);
  safeSetStorage(STORAGE_KEYS.TRANSACTIONS, JSON.stringify(trimmed));
}

// Completed audits
export function getCompletedAudits(): CompletedOrderAudit[] {
  initStorage();
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.COMPLETED_AUDITS) || '[]');
  } catch {
    return [];
  }
}

export function saveCompletedAudits(audits: CompletedOrderAudit[]) {
  safeSetStorage(STORAGE_KEYS.COMPLETED_AUDITS, JSON.stringify(audits));
}

// Cards
export function getCards(): Card[] {
  initStorage();
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.CARDS) || '[]');
  } catch {
    return INITIAL_CARDS;
  }
}

let knownServerClearEpoch = 1;

export function saveCards(cards: Card[]) {
  safeSetStorage(STORAGE_KEYS.CARDS, JSON.stringify(cards));
  if (!cards || cards.length === 0) return;
  try {
    fetch('/api/board/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cards,
        audits: getCompletedAudits(),
        source: 'mutation',
        clearEpoch: knownServerClearEpoch,
      }),
    })
      .then(res => res.json())
      .then(data => {
        if (typeof data?.clearEpoch === 'number') {
          knownServerClearEpoch = data.clearEpoch;
        }
        if (data && data.success && Array.isArray(data.cards)) {
          safeSetStorage(STORAGE_KEYS.CARDS, JSON.stringify(data.cards));
        }
      })
      .catch(() => {});
  } catch {
    //
  }
}

export async function pullBoardStateFromServer(): Promise<{
  cards: Card[];
  audits: CompletedOrderAudit[];
  unassignedTrs?: UnassignedTrItem[];
  clearEpoch?: number;
  hydratedFromCloud?: boolean;
} | null> {
  try {
    const res = await fetch('/api/board/state');
    if (!res.ok) return null;
    const data = await res.json();
    if (typeof data?.clearEpoch === 'number') {
      knownServerClearEpoch = data.clearEpoch;
    }
    if (data && data.success && Array.isArray(data.cards)) {
      safeSetStorage(STORAGE_KEYS.CARDS, JSON.stringify(data.cards));
      if (Array.isArray(data.audits)) {
        safeSetStorage(STORAGE_KEYS.COMPLETED_AUDITS, JSON.stringify(data.audits));
      }
      return {
        cards: data.cards,
        audits: data.audits || [],
        unassignedTrs: Array.isArray(data.unassignedTrs) ? data.unassignedTrs : [],
        clearEpoch: typeof data.clearEpoch === 'number' ? data.clearEpoch : undefined,
        hydratedFromCloud: Boolean(data.hydratedFromCloud),
      };
    }
  } catch {
    //
  }
  return null;
}

export function deleteCard(cardId: string): boolean {
  const cards = getCards();
  const filtered = cards.filter(c => c.id !== cardId);
  safeSetStorage(STORAGE_KEYS.CARDS, JSON.stringify(filtered));
  try {
    fetch(`/api/board/card/${encodeURIComponent(cardId)}`, { method: 'DELETE' }).catch(() => {});
  } catch {
    //
  }
  deleteCloudCard(cardId).catch(() => {});
  return true;
}

export function clearAllCards(): boolean {
  safeSetStorage(STORAGE_KEYS.CARDS, JSON.stringify([]));
  try {
    fetch('/api/board/clear', { method: 'POST' })
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (typeof data?.clearEpoch === 'number') {
          knownServerClearEpoch = data.clearEpoch;
        }
      })
      .catch(() => {});
  } catch {
    //
  }
  clearCloudBoard().catch(() => {});
  return true;
}

export function reassignCard(cardId: string, newPickerIds: string[]): boolean {
  const cards = getCards();
  const cardIndex = cards.findIndex(c => c.id === cardId);
  if (cardIndex === -1) return false;
  cards[cardIndex].assignedPickerIds = newPickerIds;
  cards[cardIndex].updatedAt = new Date().toISOString();
  saveCards(cards);
  return true;
}

export function updateCardLabels(cardId: string, labels: string[]): boolean {
  const cards = getCards();
  const cardIndex = cards.findIndex(c => c.id === cardId);
  if (cardIndex === -1) return false;
  cards[cardIndex].labels = labels;
  cards[cardIndex].updatedAt = new Date().toISOString();
  saveCards(cards);
  return true;
}

export function reorderCard(cardId: string, targetPickerId: string, newIndex: number): boolean {
  const cards = getCards();
  const cardIndex = cards.findIndex(c => c.id === cardId);
  if (cardIndex === -1) return false;

  const card = cards[cardIndex];

  // Update picker assignment if changed
  if (targetPickerId && (!card.assignedPickerIds.includes(targetPickerId) || card.assignedPickerIds.length !== 1)) {
    card.assignedPickerIds = [targetPickerId];
  }
  card.updatedAt = new Date().toISOString();

  // Get all active cards for this target picker in their current order
  const pickerCards = cards.filter(
    c => c.status === 'picking' && (c.assignedPickerIds || []).includes(targetPickerId)
  );
  pickerCards.sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));

  // Remove the dragged card from pickerCards if already present
  const remainingPickerCards = pickerCards.filter(c => c.id !== cardId);

  // Clamp target index
  const clampedIndex = Math.max(0, Math.min(newIndex, remainingPickerCards.length));

  // Insert card at clampedIndex
  remainingPickerCards.splice(clampedIndex, 0, card);

  // Assign clean sequential orderIndex to preserve exact user priority
  remainingPickerCards.forEach((c, idx) => {
    c.orderIndex = idx;
  });

  saveCards(cards);
  return true;
}

export function moveCardPosition(cardId: string, pickerId: string, direction: 'up' | 'down'): boolean {
  const cards = getCards();
  const pickerCards = cards.filter(
    c => c.status === 'picking' && (c.assignedPickerIds || []).includes(pickerId)
  );
  pickerCards.sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));

  const idx = pickerCards.findIndex(c => c.id === cardId);
  if (idx === -1) return false;

  const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= pickerCards.length) return false;

  return reorderCard(cardId, pickerId, targetIdx);
}

// Card creation validation and processing
export interface CreateCardInput {
  type: CardType;
  orderNumber: string; // 9 digits
  assignedPickerIds: string[];
  labels: string[];
  customClient?: string;
  po?: string;
  fechaImp?: string;
  horaImp?: string;
  prefetchedItems?: any[];
  prefetchedTransactions?: TransactionRecord[];
  includeAllBodegas?: boolean;
}

export interface CreateCardResult {
  success: boolean;
  message: string;
  card?: Card;
}

// Helper to resolve product description from _li orders cache
export function getProductDescriptionFromLi(productCode: string, fallback?: string): string {
  const clean = String(productCode || '').replace(/^0+/, '').toUpperCase();
  if (!clean) return fallback || productCode;
  const li = getLiOrders();
  const found = li.find(r => {
    const rClean = String(r.productCode || '').replace(/^0+/, '').toUpperCase();
    return rClean === clean && r.description && r.description.trim().length > 0;
  });
  return found?.description ? String(found.description).trim() : (fallback || `PRODUCTO ${productCode}`);
}

export function validateAndCreateCard(input: CreateCardInput): CreateCardResult {
  const cleanOrderNum = input.orderNumber.replace(/\D/g, '').slice(-9).padStart(9, '0');
  if (cleanOrderNum.length !== 9 || cleanOrderNum === '000000000') {
    return {
      success: false,
      message: 'El número de orden debe contener exactamente 9 dígitos numéricos.',
    };
  }

  if (!input.assignedPickerIds || input.assignedPickerIds.length === 0) {
    return {
      success: false,
      message: 'Debe seleccionar al menos un Pickeador para asignar la tarjeta.',
    };
  }

  const bodegasCatalog = getBodegas();
  const liOrders = getLiOrders();
  const allCards = getCards();

  // Check if card with this order number already exists in active cards
  const existingActive = allCards.find(
    c => c.orderNumber === cleanOrderNum && c.type === input.type && c.status === 'picking'
  );
  if (existingActive) {
    return {
      success: false,
      message: `Ya existe una tarjeta activa en el tablero para la orden #${cleanOrderNum}.`,
    };
  }

  let clientName = input.customClient?.trim() || '';
  let items: CardItem[] = [];
  let hasNonStBodega = false;
  let cardPo: string | undefined = (input.prefetchedItems as any)?.[0]?.po;

  if (input.type === 'OV') {
    // 1. Search in prefetched items or in local _li cache by Orden #
    const sourceRows = (input.prefetchedItems && input.prefetchedItems.length > 0)
      ? input.prefetchedItems
      : liOrders.filter(row => normalizeOrderNumber(row.orderNumber) === cleanOrderNum);

    if (sourceRows.length === 0) {
      return {
        success: false,
        message: `La Orden #${cleanOrderNum} no existe en el archivo _li de OneDrive. Verifique el número ingresado.`,
      };
    }

    clientName = clientName || sourceRows[0].client || 'Cliente Sin Nombre';
    cardPo = cardPo || sourceRows[0].po;

    // 2. Filter products: check Bodega location ST vs others
    sourceRows.forEach((row: any, idx: number) => {
      const isST = isSTLocation(row.bodegaCode, bodegasCatalog);
      if (isST) {
        items.push({
          id: `item_${cleanOrderNum}_${idx}`,
          productCode: normalizeProductCode(row.productCode),
          description: row.description,
          requestedQty: row.requestedQty,
          pickedQty: 0,
          dispatchedQty: 0,
          bodegaCode: row.bodegaCode,
          location: 'ST',
          isFinished: false,
          isDispatched: false,
        });
      } else {
        hasNonStBodega = true;
      }
    });

    // Enforce rule: Card MUST contain at least one product from location ST
    if (items.length === 0) {
      return {
        success: false,
        message: `La Orden #${cleanOrderNum} no contiene ningún producto para la ubicación ST (Bodega Estándar/Stock). No es posible crear la tarjeta de picking.`,
      };
    }
  } else {
    // For TR or OF
    const sourceRows = (input.prefetchedItems && input.prefetchedItems.length > 0)
      ? input.prefetchedItems
      : liOrders.filter(row => row.orderNumber === cleanOrderNum);

    if (sourceRows.length > 0) {
      clientName = input.customClient || clientName || sourceRows[0].client;
      sourceRows.forEach((row: any, idx: number) => {
        items.push({
          id: `item_${cleanOrderNum}_${idx}`,
          productCode: row.productCode,
          description: row.description,
          requestedQty: row.requestedQty || 10,
          pickedQty: 0,
          dispatchedQty: 0,
          bodegaCode: row.bodegaCode || '600',
          location: isSTLocation(row.bodegaCode, bodegasCatalog) ? 'ST' : 'OTRA',
          isFinished: false,
          isDispatched: false,
        });
      });
    } else {
      // Find from transactions
      const txs = getTransactions().filter(
        t => t.orderNumber === cleanOrderNum || (t.sapRef && t.sapRef.includes(cleanOrderNum))
      );
      clientName = input.customClient || (input.type === 'TR' ? 'TRASLADO INTERNO ENTRE BODEGAS' : 'ORDEN DE FABRICACION PLANTA');
      if (txs.length > 0) {
        // Group by product
        const prodMap = new Map<string, { qty: number; uom: string; bodega: string }>();
        txs.forEach(t => {
          const rawCode = String(t.productCode || '').trim();
          const code = /^\d+$/.test(rawCode) && rawCode.length < 10 ? rawCode.padStart(10, '0') : rawCode;
          if (!code) return;
          const qty = Math.abs(t.cantDelta) || t.finalQty || 10;
          const existing = prodMap.get(code);
          if (existing) {
            existing.qty = Math.max(existing.qty, qty);
          } else {
            prodMap.set(code, { qty, uom: t.uom || 'UND', bodega: t.bodega || '600' });
          }
        });
        let idx = 0;
        prodMap.forEach((info, code) => {
          const desc = getProductDescriptionFromLi(code, `PRODUCTO ${code} (${info.uom}) - ${info.bodega}`);
          items.push({
            id: `item_${cleanOrderNum}_${idx++}`,
            productCode: code,
            description: desc,
            requestedQty: info.qty,
            pickedQty: 0,
            dispatchedQty: 0,
            bodegaCode: info.bodega,
            location: 'ST',
            isFinished: false,
            isDispatched: false,
          });
        });
      } else {
        // Fallback item
        items.push({
          id: `item_${cleanOrderNum}_0`,
          productCode: `${input.type}-ITEM-01`,
          description: `MATERIAL GENERAL ${input.type} #${cleanOrderNum}`,
          requestedQty: 10,
          pickedQty: 0,
          dispatchedQty: 0,
          bodegaCode: '600',
          location: 'ST',
          isFinished: false,
          isDispatched: false,
        });
      }
    }
  }

  // Labels: add 'multi' tag if there's any product outside ST
  const labelsToApply = [...input.labels];
  if (hasNonStBodega && !labelsToApply.includes('multi')) {
    labelsToApply.push('multi');
  }
  // Ensure default type label is included
  if (input.type === 'OV' && !labelsToApply.includes('ov_tag')) {
    labelsToApply.unshift('ov_tag');
  } else if (input.type === 'TR' && !labelsToApply.includes('traslado')) {
    labelsToApply.unshift('traslado');
  }

  const newCard: Card = {
    id: `card_${Date.now()}_${cleanOrderNum}`,
    type: input.type,
    orderNumber: cleanOrderNum,
    po: input.po || cardPo,
    fechaImp: input.fechaImp,
    horaImp: input.horaImp,
    client: clientName || `CLIENTE ORDEN ${cleanOrderNum}`,
    assignedPickerIds: input.assignedPickerIds,
    labels: labelsToApply,
    items,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    isMulti: hasNonStBodega,
    status: 'picking',
  };

  if (input.prefetchedTransactions && input.prefetchedTransactions.length > 0) {
    const existingTxs = getTransactions();
    const merged = [
      ...input.prefetchedTransactions,
      ...existingTxs.filter(e => !input.prefetchedTransactions!.some(t => t.id === e.id)),
    ];
    saveTransactions(merged);
  }

  allCards.push(newCard);
  saveCards(allCards);

  // Recalculate progress immediately against existing transactions in case some were already logged
  syncCardsWithTransactions();

  return {
    success: true,
    message: `Tarjeta ${input.type} #${cleanOrderNum} creada exitosamente para ${clientName}.`,
    card: newCard,
  };
}

// Processing transactions against cards and triggering automated moves/closures
export function syncCardsWithTransactions(incomingTxs?: TransactionRecord[]): {
  updatedCount: number;
  movedToDespachoCount: number;
  completedCount: number;
} {
  let transactions = getTransactions();
  if (incomingTxs && incomingTxs.length > 0) {
    const existing = transactions;
    const existingIds = new Set(existing.map(e => e.id));
    const toAdd = incomingTxs.filter(t => !existingIds.has(t.id));
    if (toAdd.length > 0) {
      const merged = [...toAdd, ...existing];
      saveTransactions(merged);
      transactions = merged;
    } else {
      transactions = existing;
    }
  }

  const cards = getCards();
  const audits = getCompletedAudits();
  const users = getUsers();
  const despachoUser = users.find(u => u.role === 'despacho') || { id: 'user_despacho', name: 'Equipo Despacho' };

  let updatedCount = 0;
  let movedToDespachoCount = 0;
  let completedCount = 0;

  const cardsToKeep: Card[] = [];
  const newDespachoCards: Card[] = [];

  cards.forEach(card => {
    // Relevant transactions for this order
    const cleanCardOrder = card.orderNumber.replace(/\D/g, '').slice(-9).padStart(9, '0');
    const orderTxs = transactions.filter(t => {
      // 1. Must be in location ST
      if (!isSTLocation(t.bodega)) return false;

      // 2. Order number match
      const cleanT = String(t.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
      const cleanSap = String(t.sapRef || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
      const matchesOrder = cleanT === cleanCardOrder || cleanSap === cleanCardOrder || t.orderNumber === card.orderNumber || (t.sapRef && t.sapRef.includes(cleanCardOrder));
      if (!matchesOrder) return false;

      // 3. SAP prefix match: OV -> SO, TR -> ITR, OF -> WO
      const sap = String(t.sapRef || '').trim().toUpperCase();
      const txType = String(t.transactionType || '').trim().toUpperCase();

      if (card.type === 'OV') {
        if (!sap.includes('SO')) return false;
        return txType === 'PI' || txType === 'DL';
      } else if (card.type === 'TR') {
        if (!sap.includes('ITR')) return false;
        return txType === 'PIREQ' || txType === 'REQDEL';
      } else if (card.type === 'OF') {
        if (!sap.includes('WO')) return false;
        return txType === 'PIPROD' || txType === 'TRPROD';
      }
      return false;
    });

    // Track if any changes happened
    let cardModified = false;

    // Synchronize items with real WMS transactions:
    // If card has placeholder item or items that don't match orderTxs, replace/augment with the real WMS products!
    if (orderTxs.length > 0) {
      const isPlaceholder = card.items.length === 1 && (
        card.items[0].productCode.includes('ITEM') ||
        !orderTxs.some(t => {
          const c1 = String(t.productCode || '').replace(/^0+/, '').toUpperCase();
          const c2 = String(card.items[0].productCode || '').replace(/^0+/, '').toUpperCase();
          return c1 === c2;
        })
      );

      if (isPlaceholder) {
        const prodMap = new Map<string, any>();
        orderTxs.forEach(t => {
          const rawCode = String(t.productCode || '').trim();
          const code = /^\d+$/.test(rawCode) && rawCode.length < 10 ? rawCode.padStart(10, '0') : rawCode;
          if (!code) return;
          const delta = typeof t.cantDelta === 'number' ? t.cantDelta : parseFloat(String(t.cantDelta).replace(',', '.')) || 0;
          if (delta < 0) {
            const qty = Math.abs(delta);
            const existing = prodMap.get(code);
            if (existing) {
              existing.requestedQty += qty;
            } else {
              const desc = getProductDescriptionFromLi(code, `PRODUCTO ${code} (${t.uom || 'UND'}) - ${t.bodega || 'ST'}`);
              prodMap.set(code, {
                id: `item_${cleanCardOrder}_${code}`,
                productCode: code,
                description: desc,
                requestedQty: qty,
                pickedQty: 0,
                dispatchedQty: 0,
                bodegaCode: t.bodega || '600',
                location: 'ST',
                isFinished: false,
                isDispatched: false,
              });
            }
          }
        });

        if (prodMap.size > 0) {
          card.items = Array.from(prodMap.values());
          cardModified = true;
        }
      }
    }

    // Also enrich any existing card items that have placeholder descriptions with real names from _li
    card.items.forEach(it => {
      if (!it.description || it.description.startsWith('PRODUCTO ') || it.description.includes('ITEM')) {
        const enriched = getProductDescriptionFromLi(it.productCode, it.description);
        if (enriched && enriched !== it.description) {
          it.description = enriched;
          cardModified = true;
        }
      }
    });

    // Recalculate picked and dispatched quantities for each product item
    card.items.forEach(item => {
      const itemCodeClean = String(item.productCode || '').replace(/^0+/, '').toUpperCase();
      const prodTxs = orderTxs.filter(t => {
        const tCodeClean = String(t.productCode || '').replace(/^0+/, '').toUpperCase();
        return tCodeClean === itemCodeClean || normalizeProductCode(t.productCode).toUpperCase() === normalizeProductCode(item.productCode).toUpperCase();
      });

      let pickedTotal = 0;
      let dispatchedTotal = 0;

      if (card.type === 'OV') {
        // Step 2: For OV, look ONLY for "PI" transactions and sum only negative values of Cant. Delta
        const piTxs = prodTxs.filter(t => t.transactionType === 'PI');
        piTxs.forEach(t => {
          if (t.cantDelta < 0) {
            pickedTotal += Math.abs(t.cantDelta);
          }
        });

        // Step 4: For Despacho, look ONLY for "DL" transactions and sum negative values of Cant. Delta
        const dlTxs = prodTxs.filter(t => t.transactionType === 'DL');
        dlTxs.forEach(t => {
          if (t.cantDelta < 0) {
            dispatchedTotal += Math.abs(t.cantDelta);
          }
        });
      } else if (card.type === 'TR') {
        // TR: ONLY PIREQ for picking, ONLY REQDEL for dispatch (summing negative values of Cant. Delta from bin)
        const piReqTxs = prodTxs.filter(t => t.transactionType === 'PIREQ');
        piReqTxs.forEach(t => {
          if (t.cantDelta < 0) {
            pickedTotal += Math.abs(t.cantDelta);
          }
        });

        const reqDelTxs = prodTxs.filter(t => t.transactionType === 'REQDEL');
        reqDelTxs.forEach(t => {
          if (t.cantDelta < 0) {
            dispatchedTotal += Math.abs(t.cantDelta);
          }
        });
      } else if (card.type === 'OF') {
        // OF: ONLY PIPROD for picking, ONLY TRPROD for dispatch (summing negative values of Cant. Delta)
        const piProdTxs = prodTxs.filter(t => t.transactionType === 'PIPROD');
        piProdTxs.forEach(t => {
          if (t.cantDelta < 0) {
            pickedTotal += Math.abs(t.cantDelta);
          }
        });

        const trProdTxs = prodTxs.filter(t => t.transactionType === 'TRPROD');
        trProdTxs.forEach(t => {
          if (t.cantDelta < 0) {
            dispatchedTotal += Math.abs(t.cantDelta);
          }
        });
      }

      if (item.pickedQty !== pickedTotal || item.dispatchedQty !== dispatchedTotal) {
        item.pickedQty = pickedTotal;
        item.dispatchedQty = dispatchedTotal;
        item.isFinished = item.requestedQty > 0 && pickedTotal >= item.requestedQty;
        item.isDispatched = item.requestedQty > 0 && dispatchedTotal >= item.requestedQty;
        cardModified = true;
      }
    });

    // For manual TRs, server reconciliation is the source of truth (unique-code tracking & "?" safeguard)
    if (card.type === 'TR' && card.isManualTr) {
      if (card.status !== 'completed') {
        cardsToKeep.push(card);
      }
      return;
    }

    if (card.status === 'picking') {
      const allItemsFinished = card.items.length > 0 && card.items.every(i => i.isFinished || (i.pickedQty || 0) >= i.requestedQty);
      const allItemsDispatched = card.items.length > 0 && card.items.every(i => i.isDispatched || (i.dispatchedQty || 0) >= i.requestedQty);

      if (allItemsDispatched) {
        // Fully complete with DL! Remove from active board and record audit
        completedCount++;
        const pickerNames = Array.from(
          new Set(orderTxs.map(t => t.employeeName).filter(Boolean))
        );
        audits.unshift({
          orderNumber: card.orderNumber,
          type: card.type,
          client: card.client,
          completedAt: new Date().toISOString(),
          pickerNames: pickerNames.length > 0 ? pickerNames : ['Miguel', 'Equipo Despacho'],
          totalItems: card.items.length,
          transactions: orderTxs,
        });
      } else {
        if (allItemsFinished) {
          card.status = 'despacho';
          movedToDespachoCount++;
        } else {
          card.status = 'picking';
        }
        cardsToKeep.push(card);
      }
    } else if (card.status === 'despacho') {
      const allItemsDispatched = card.items.length > 0 && card.items.every(i => i.isDispatched || (i.dispatchedQty || 0) >= i.requestedQty);
      if (allItemsDispatched) {
        completedCount++;
        const pickerNames = Array.from(
          new Set(orderTxs.map(t => t.employeeName).filter(Boolean))
        );
        audits.unshift({
          orderNumber: card.orderNumber,
          type: card.type,
          client: card.client,
          completedAt: new Date().toISOString(),
          pickerNames: pickerNames.length > 0 ? pickerNames : ['Miguel', 'Equipo Despacho'],
          totalItems: card.items.length,
          transactions: orderTxs,
        });
      } else {
        cardsToKeep.push(card);
      }
    }
  });

  // Deduplicate by clean order number + card type
  const cardMap = new Map<string, Card>();
  cardsToKeep.forEach(c => {
    const cleanOrd = String(c.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
    const key = `${c.type}_${cleanOrd}`;
    const existing = cardMap.get(key);
    if (!existing) {
      cardMap.set(key, c);
    } else {
      const cTime = new Date(c.updatedAt).getTime();
      const eTime = new Date(existing.updatedAt).getTime();
      if (cTime >= eTime) {
        cardMap.set(key, c);
      }
    }
  });

  const finalCards = Array.from(cardMap.values());
  saveCards(finalCards);
  saveCompletedAudits(audits);

  return { updatedCount, movedToDespachoCount, completedCount };
}

// Quick Picking and Dispatch Helpers
export function quickPickItem(cardId: string, itemId: string, employeeName = 'Miguel'): { cardDeleted: boolean; finished: boolean } {
  const cards = getCards();
  const card = cards.find(c => c.id === cardId);
  if (!card) return { cardDeleted: true, finished: true };

  const item = card.items.find(i => i.id === itemId);
  if (!item) return { cardDeleted: false, finished: false };

  const remaining = Math.max(0, item.requestedQty - (item.pickedQty || 0));
  if (remaining <= 0) return { cardDeleted: false, finished: true };

  // Generate appropriate transaction
  const txType = card.type === 'OV' ? 'PI' : card.type === 'TR' ? 'PIREQ' : 'PIPROD';
  let cantDelta = -Math.abs(remaining);
  if (txType === 'PIREQ' || txType === 'PIPROD') {
    cantDelta = Math.abs(remaining);
  }

  const sapPrefix = card.type === 'OV' ? 'SO' : card.type === 'TR' ? 'ITR' : 'WO';
  const newTx: TransactionRecord = {
    id: `quick_pi_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    source: '_tr',
    bodega: item.bodegaCode || '600',
    origenUbicacion: 'ST-01-01',
    ubicacion: 'ST-RAMPA-PICK',
    palletName: 'PL-QUICK-PICK',
    productCode: item.productCode,
    transactionType: txType,
    dateTime: new Date().toISOString().replace('T', ' ').substring(0, 19),
    employeeName,
    lisaRef: `LISA-${Math.floor(1000 + Math.random() * 9000)}`,
    sapRef: `${sapPrefix}${card.orderNumber}`,
    orderNumber: card.orderNumber,
    origin: 'PICKING',
    lotNumber: 'LT-2026',
    serialNumber: '',
    initialQty: 100,
    finalQty: 100 + cantDelta,
    cantDelta,
    uom: 'UND',
  };

  const txs = getTransactions();
  txs.unshift(newTx);
  saveTransactions(txs);

  syncCardsWithTransactions();

  // Check if card was deleted
  const freshCards = getCards();
  const cardStillExists = freshCards.some(c => c.id === cardId);
  return { cardDeleted: !cardStillExists, finished: true };
}

export function quickPickAllItems(cardId: string, employeeName = 'Miguel'): { cardDeleted: boolean } {
  const cards = getCards();
  const card = cards.find(c => c.id === cardId);
  if (!card) return { cardDeleted: true };

  const txs = getTransactions();
  const txType = card.type === 'OV' ? 'PI' : card.type === 'TR' ? 'PIREQ' : 'PIPROD';
  const sapPrefix = card.type === 'OV' ? 'SO' : card.type === 'TR' ? 'ITR' : 'WO';

  card.items.forEach(item => {
    const remaining = Math.max(0, item.requestedQty - (item.pickedQty || 0));
    if (remaining > 0) {
      let cantDelta = -Math.abs(remaining);
      if (txType === 'PIREQ' || txType === 'PIPROD') {
        cantDelta = Math.abs(remaining);
      }
      txs.unshift({
        id: `quick_pi_all_${Date.now()}_${item.id}`,
        source: '_tr',
        bodega: item.bodegaCode || '600',
        origenUbicacion: 'ST-01-01',
        ubicacion: 'ST-RAMPA-PICK',
        palletName: 'PL-QUICK-PICK',
        productCode: item.productCode,
        transactionType: txType,
        dateTime: new Date().toISOString().replace('T', ' ').substring(0, 19),
        employeeName,
        lisaRef: `LISA-${Math.floor(1000 + Math.random() * 9000)}`,
        sapRef: `${sapPrefix}${card.orderNumber}`,
        orderNumber: card.orderNumber,
        origin: 'PICKING',
        lotNumber: 'LT-2026',
        serialNumber: '',
        initialQty: 100,
        finalQty: 100 + cantDelta,
        cantDelta,
        uom: 'UND',
      });
    }
  });

  saveTransactions(txs);
  syncCardsWithTransactions();

  const freshCards = getCards();
  const cardStillExists = freshCards.some(c => c.id === cardId);
  return { cardDeleted: !cardStillExists };
}

export function quickDispatchItem(cardId: string, itemId: string, employeeName = 'Equipo Despacho'): { cardDeleted: boolean; finished: boolean } {
  const cards = getCards();
  const card = cards.find(c => c.id === cardId);
  if (!card) return { cardDeleted: true, finished: true };

  const item = card.items.find(i => i.id === itemId);
  if (!item) return { cardDeleted: false, finished: false };

  const remaining = Math.max(0, item.requestedQty - (item.dispatchedQty || 0));
  if (remaining <= 0) return { cardDeleted: false, finished: true };

  const txType = card.type === 'OV' ? 'DL' : card.type === 'TR' ? 'REQDEL' : 'TRPROD';
  const cantDelta = -Math.abs(remaining);
  const sapPrefix = card.type === 'OV' ? 'SO' : card.type === 'TR' ? 'ITR' : 'WO';

  const newTx: TransactionRecord = {
    id: `quick_dl_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    source: '_tr',
    bodega: item.bodegaCode || '600',
    origenUbicacion: 'RAMPA-DESPACHO',
    ubicacion: 'SALIDA-TRANSPORTE',
    palletName: 'PL-DL-OUT',
    productCode: item.productCode,
    transactionType: txType,
    dateTime: new Date().toISOString().replace('T', ' ').substring(0, 19),
    employeeName,
    lisaRef: `DL-${Math.floor(1000 + Math.random() * 9000)}`,
    sapRef: `${sapPrefix}${card.orderNumber}`,
    orderNumber: card.orderNumber,
    origin: 'DESPACHO',
    lotNumber: 'LT-2026',
    serialNumber: '',
    initialQty: 100,
    finalQty: 100 + cantDelta,
    cantDelta,
    uom: 'UND',
  };

  const txs = getTransactions();
  txs.unshift(newTx);
  saveTransactions(txs);

  syncCardsWithTransactions();

  const freshCards = getCards();
  const cardStillExists = freshCards.some(c => c.id === cardId);
  return { cardDeleted: !cardStillExists, finished: true };
}

export function quickDispatchAllItems(cardId: string, employeeName = 'Equipo Despacho'): { cardDeleted: boolean } {
  const cards = getCards();
  const card = cards.find(c => c.id === cardId);
  if (!card) return { cardDeleted: true };

  const txs = getTransactions();
  const txType = card.type === 'OV' ? 'DL' : card.type === 'TR' ? 'REQDEL' : 'TRPROD';
  const sapPrefix = card.type === 'OV' ? 'SO' : card.type === 'TR' ? 'ITR' : 'WO';

  card.items.forEach(item => {
    const remaining = Math.max(0, item.requestedQty - (item.dispatchedQty || 0));
    if (remaining > 0) {
      const cantDelta = -Math.abs(remaining);
      txs.unshift({
        id: `quick_dl_all_${Date.now()}_${item.id}`,
        source: '_tr',
        bodega: item.bodegaCode || '600',
        origenUbicacion: 'RAMPA-DESPACHO',
        ubicacion: 'SALIDA-TRANSPORTE',
        palletName: 'PL-DL-OUT',
        productCode: item.productCode,
        transactionType: txType,
        dateTime: new Date().toISOString().replace('T', ' ').substring(0, 19),
        employeeName,
        lisaRef: `DL-${Math.floor(1000 + Math.random() * 9000)}`,
        sapRef: `${sapPrefix}${card.orderNumber}`,
        orderNumber: card.orderNumber,
        origin: 'DESPACHO',
        lotNumber: 'LT-2026',
        serialNumber: '',
        initialQty: 100,
        finalQty: 100 + cantDelta,
        cantDelta,
        uom: 'UND',
      });
    }
  });

  saveTransactions(txs);
  syncCardsWithTransactions();

  const freshCards = getCards();
  const cardStillExists = freshCards.some(c => c.id === cardId);
  return { cardDeleted: !cardStillExists };
}

// Search Order
export interface SearchOrderResult {
  foundOnBoard: boolean;
  card?: Card;
  audit?: CompletedOrderAudit;
  transactions: TransactionRecord[];
  assignedEmployees: string[];
}

export function searchOrder(query: string): SearchOrderResult | null {
  const clean = query.replace(/\D/g, '').slice(-9).padStart(9, '0');
  if (!clean || clean === '000000000') return null;

  const cards = getCards();
  const txs = getTransactions().filter(t => t.orderNumber === clean);
  const audits = getCompletedAudits();

  // 1. Check active board
  const foundCard = cards.find(c => c.orderNumber === clean);
  if (foundCard) {
    const employees = Array.from(
      new Set([
        ...foundCard.assignedPickerIds.map(id => {
          const u = getUsers().find(user => user.id === id);
          return u ? u.name : id;
        }),
        ...txs.map(t => t.employeeName),
      ])
    ).filter(Boolean);

    return {
      foundOnBoard: true,
      card: foundCard,
      transactions: txs,
      assignedEmployees: employees,
    };
  }

  // 2. Check completed audits
  const foundAudit = audits.find(a => a.orderNumber === clean);
  const employeeNames = Array.from(
    new Set([
      ...(foundAudit?.pickerNames || []),
      ...txs.map(t => t.employeeName),
    ])
  ).filter(Boolean);

  if (foundAudit || txs.length > 0) {
    return {
      foundOnBoard: false,
      audit: foundAudit,
      transactions: txs,
      assignedEmployees: employeeNames.length > 0 ? employeeNames : ['No registrado'],
    };
  }

  return null;
}

// Reset data to initial official state
export function resetToInitialState() {
  localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(INITIAL_USERS));
  localStorage.setItem(STORAGE_KEYS.CARDS, JSON.stringify(INITIAL_CARDS));
  localStorage.setItem(STORAGE_KEYS.LI_ORDERS, JSON.stringify(INITIAL_LI_ORDERS));
  localStorage.setItem(STORAGE_KEYS.TRANSACTIONS, JSON.stringify(INITIAL_TRANSACTIONS));
  localStorage.setItem(STORAGE_KEYS.BODEGAS, JSON.stringify(INITIAL_BODEGAS));
}
