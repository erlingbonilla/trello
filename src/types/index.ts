export type Role = 'master' | 'asignador' | 'pickeador' | 'despacho';

export interface User {
  id: string;
  username: string;
  name: string;
  role: Role;
  password?: string;
  active: boolean;
  avatarColor?: string;
}

export type CardType = 'OV' | 'TR' | 'OF';

export interface CardLabel {
  id: string;
  name: string;
  bg: string;
  text: string;
  border?: string;
}

export interface CardItem {
  id: string;
  productCode: string;
  description: string;
  requestedQty: number;
  pickedQty: number; // accumulated picked (sum of absolute negative deltas for PI / positive deltas for PIREQ/PIPROD)
  dispatchedQty: number; // accumulated dispatched (sum of absolute negative deltas for DL / REQDEL / TRPROD)
  bodegaCode: string;
  location: string; // e.g. "ST", "FB", "CSH"
  isFinished: boolean; // pickedQty >= requestedQty
  isDispatched: boolean; // dispatchedQty >= requestedQty
}

export interface Card {
  id: string;
  type: CardType;
  orderNumber: string; // 9 digits
  po?: string; // Correlative PO matching CORR. in _pk (e.g. 406602)
  client: string;
  assignedPickerIds: string[]; // Pickers assigned to this card
  labels: string[]; // Label IDs
  items: CardItem[];
  createdAt: string; // ISO date string
  updatedAt: string;
  isMulti: boolean; // Has products with warehouse locations other than ST
  status: 'picking' | 'despacho' | 'completed';
  despachoCardId?: string; // Reference to dispatched copy if separated
  orderIndex?: number; // Manual priority position in picker column
  fechaImp?: string; // FECHA IMP from _pk file (DD/MM/YYYY)
  horaImp?: string; // HORA IMP from _pk file (HH:MM)
  // Manual TR tracking & milestone timestamps
  isManualTr?: boolean;
  note?: string; // Bodega / Comentario (e.g. "FB TUBERIA", "SM Conductor")
  expectedLines?: number; // Optional expected unique SKU lines (undefined => "?")
  pickedUniqueCount?: number; // Unique SKU codes with PIREQ
  dispatchedUniqueCount?: number; // Unique SKU codes with REQDEL
  wmsPickerNames?: string[]; // Employee names seen in WMS PIREQ/REQDEL
  createdBy?: string;
  assignedAt?: string; // When assigned to picker(s)
  wmsFirstPickAt?: string; // Earliest PIREQ date/time from WMS
  pickedCompletedAt?: string; // When moved to despacho
  completedAt?: string; // When dispatched / closed
  manualStatusLock?: 'despacho' | 'completed'; // Manual override when expectedLines is "?"
}

export interface UnassignedTrItem {
  id: string;
  orderNumber: string; // 9 digits
  note: string; // Bodega / Comentario
  expectedLines?: number; // undefined means "?"
  labels: string[];
  createdAt: string;
  createdBy: string;
  updatedAt?: string;
}

export interface WmsUnregisteredTr {
  orderNumber: string;
  status: 'sin_despachar' | 'despachado';
  pickedUniqueCount: number;
  dispatchedUniqueCount: number;
  pickerNames: string[];
  firstPickAt?: string;
  lastPickAt?: string;
  lastDispatchAt?: string;
  bodegas: string[];
}

export interface TrSummaryRow {
  source: 'unassigned' | 'board' | 'wms_only';
  id: string;
  orderNumber: string;
  note: string;
  status: 'sin_asignar' | 'en_proceso' | 'sin_despachar' | 'despachado';
  expectedLines?: number;
  pickedUniqueCount: number;
  dispatchedUniqueCount: number;
  assignedPickerIds: string[];
  wmsPickerNames: string[];
  createdAt?: string;
  assignedAt?: string;
  wmsFirstPickAt?: string;
  pickedCompletedAt?: string;
  completedAt?: string;
  createdBy?: string;
}

export interface PkOrderRecord {
  corr: string;
  fechaImp?: string;
  horaImp?: string;
}

export interface BodegaCatalogEntry {
  code: string;
  name: string;
  location: string; // e.g. "ST", "FB", "CSH", "AV", "SM"
}

export interface LiOrderRecord {
  orderNumber: string; // 9 digits
  po?: string; // Correlative PO matching CORR. in _pk (e.g. 406602)
  client: string;
  productCode: string;
  description: string;
  requestedQty: number;
  shippedQty?: number;
  pendingQty?: number;
  bodegaCode: string;
}

export interface TransactionRecord {
  id: string;
  source: '_tr' | 'productividad';
  bodega: string;
  origenUbicacion: string;
  ubicacion: string;
  palletName: string;
  productCode: string;
  transactionType: string; // 'PI', 'DL', 'PIREQ', 'REQDEL', 'PIPROD', 'TRPROD'
  dateTime: string;
  employeeName: string;
  lisaRef: string;
  sapRef: string; // SO..., ITR..., WO...
  orderNumber: string; // Extracted last 9 digits
  origin: string;
  lotNumber: string;
  serialNumber: string;
  initialQty: number;
  finalQty: number;
  cantDelta: number;
  uom: string;
}

export interface CompletedOrderAudit {
  orderNumber: string;
  type: CardType;
  client?: string;
  completedAt?: string;
  pickerNames: string[];
  totalItems: number;
  transactions: TransactionRecord[];
}
