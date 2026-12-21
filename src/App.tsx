import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Card, CardItem, CardType, Role, UnassignedTrItem, User } from './types';
import {
  getCards,
  getCurrentUser,
  getUsers,
  saveCards,
  saveUsers,
  setCurrentUser,
  reassignCard,
  deleteCard,
  initStorage,
  getStoredLabels,
  getAuthenticatedUser,
  logoutUser,
  pullBoardStateFromServer,
  clearAllCards,
  safeSetStorage,
} from './services/dataStorage';
import {
  auth,
  logOutFirebase,
  onAuthStateChanged,
  signInWithGoogle,
  type FirebaseUser,
} from './firebase';
import {
  getCloudSyncStats,
  isTransientFirestoreError,
  loadCloudBoardOnce,
  resetCloudSyncSession,
  scheduleFirestoreSync,
  syncAppConfigToFirestore,
  syncDiffToFirestore,
} from './services/firebaseSync';
import { Navbar } from './components/Navbar';
import { BoardColumn } from './components/BoardColumn';
import { CreateCardModal } from './components/CreateCardModal';
import { CardDetailModal } from './components/CardDetailModal';
import { EditLabelsModal } from './components/EditLabelsModal';
import { ReassignCardModal } from './components/ReassignCardModal';
import { SummaryModal } from './components/SummaryModal';
import { SearchModal } from './components/SearchModal';
import { UserManagementModal } from './components/UserManagementModal';
import { DataSyncModal } from './components/DataSyncModal';
import { ManageLabelsModal } from './components/ManageLabelsModal';
import { LoginModal } from './components/LoginModal';
import { BulkImportModal } from './components/BulkImportModal';
import { PkPendingModal } from './components/PkPendingModal';
import { TransfersModal } from './components/TransfersModal';
import { FirebaseStatusModal } from './components/FirebaseStatusModal';
import * as XLSX from 'xlsx';
import { validateAndCreateCard, reorderCard, moveCardPosition } from './services/dataStorage';
import { Search, RotateCcw, Layers, Upload, Trash2, PackageCheck, Download, ArrowRightLeft } from 'lucide-react';

export default function App() {
  // Initialization: only pull authoritative state from server (never push stale localStorage on mount)
  useEffect(() => {
    initStorage();
    setCards(getCards());

    // Pull latest shared state from server on startup if server is already hydrated
    pullBoardStateFromServer().then(res => {
      if (res && res.cards && (res.hydratedFromCloud || res.cards.length > 0 || (res.unassignedTrs?.length || 0) > 0)) {
        updateUnassignedTrs(res.unassignedTrs || []);
        setCards(res.cards);
      }
    });
  }, []);

  const [users, setUsers] = useState<User[]>(() => getUsers());
  const [authenticatedUser, setAuthenticatedUser] = useState<User | null>(() => getAuthenticatedUser());
  const [currentUser, setCurrentUserState] = useState<User>(() => getCurrentUser());
  const [cards, setCards] = useState<Card[]>(() => getCards());
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [firebaseAuthorized, setFirebaseAuthorized] = useState(false);
  const [firebaseModalOpen, setFirebaseModalOpen] = useState(false);
  const [firebaseErrorCode, setFirebaseErrorCode] = useState<string | null>(null);
  const [firebaseErrorMessage, setFirebaseErrorMessage] = useState<string | null>(null);

  const cloudHydratedRef = useRef(false);
  const rehydratingRef = useRef(false);
  const [unassignedTrs, setUnassignedTrs] = useState<UnassignedTrItem[]>([]);
  const unassignedTrsRef = useRef<UnassignedTrItem[]>([]);
  const currentUserRef = useRef<User>(currentUser);
  currentUserRef.current = currentUser;

  const updateUnassignedTrs = (nextTrs: UnassignedTrItem[]) => {
    unassignedTrsRef.current = nextTrs;
    setUnassignedTrs(nextTrs);
  };

  const hydrateFromFirebase = async (fbUser: FirebaseUser) => {
    if (rehydratingRef.current) return;
    rehydratingRef.current = true;
    try {
      const cloudState = await loadCloudBoardOnce(fbUser);
      if (!cloudState) {
        cloudHydratedRef.current = false;
        setFirebaseAuthorized(false);
        const stats = getCloudSyncStats();
        setFirebaseErrorCode('permission-denied');
        setFirebaseErrorMessage(stats.error || 'Esta cuenta no está autorizada para escribir en el tablero.');
        setFirebaseModalOpen(true);
        return;
      }

      setFirebaseAuthorized(true);
      setFirebaseErrorCode(null);
      setFirebaseErrorMessage(null);

      // Restore custom labels & custom users if present in Firestore
      if (Array.isArray(cloudState.labels) && cloudState.labels.length > 0) {
        safeSetStorage('app_trello_labels_v3', JSON.stringify(cloudState.labels));
      }

      let mergedUsers = getUsers();
      if (Array.isArray(cloudState.users) && cloudState.users.length > 0) {
        const existingMap = new Map(mergedUsers.map(u => [u.id, u]));
        cloudState.users.forEach(cu => {
          const existing = existingMap.get(cu.id);
          if (!existing) {
            mergedUsers.push(cu);
          } else {
            existingMap.set(cu.id, {
              ...existing,
              name: cu.name,
              username: cu.username,
              role: cu.role,
              active: cu.active,
              avatarColor: cu.avatarColor || existing.avatarColor,
              password: cu.password || existing.password,
            });
          }
        });
        mergedUsers = Array.from(new Map(mergedUsers.map(u => [u.id, u])).values());
        safeSetStorage('app_trello_users_v3', JSON.stringify(mergedUsers));
        setUsers(mergedUsers);
      }

      // Hydrate Express server RAM if Render cold-started empty
      const hydrateRes = await fetch('/api/board/hydrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cards: cloudState.cards,
          unassignedTrs: cloudState.unassignedTrs,
          customUsers: mergedUsers,
        }),
      });
      const hydratedData = hydrateRes.ok ? await hydrateRes.json() : null;

      cloudHydratedRef.current = true;

      const finalCards: Card[] = Array.isArray(hydratedData?.cards)
        ? hydratedData.cards
        : cloudState.cards;
      const finalTrs: UnassignedTrItem[] = Array.isArray(hydratedData?.unassignedTrs)
        ? hydratedData.unassignedTrs
        : cloudState.unassignedTrs;

      updateUnassignedTrs(finalTrs);
      safeSetStorage('app_trello_cards_v3', JSON.stringify(finalCards));
      setCards(finalCards);
      refreshBadges();

      // Sync any server-side changes back to Firestore (dirty-diff: 0 writes if identical)
      if (currentUserRef.current.role === 'master' || currentUserRef.current.role === 'asignador') {
        await syncDiffToFirestore(finalCards, finalTrs);
        await syncAppConfigToFirestore(getStoredLabels(), mergedUsers);
      }
    } catch (err: any) {
      console.warn('Error hydrating board from Firebase:', err);
      const isOffline = isTransientFirestoreError(err);
      setFirebaseAuthorized(false);
      setFirebaseErrorCode(isOffline ? 'unavailable' : err?.code || 'firestore-error');
      setFirebaseErrorMessage(
        isOffline
          ? 'No se pudo contactar con Firebase en este momento (conexión móvil lenta o sin señal). Reintenta en unos segundos.'
          : err?.message || 'No se pudo completar la conexión con Firebase.'
      );
      if (!isOffline) {
        setFirebaseModalOpen(true);
      }
    } finally {
      rehydratingRef.current = false;
    }
  };

  // Firebase Auth subscription & one-time cold-start hydration
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async fbUser => {
      setFirebaseUser(fbUser);
      setAuthReady(true);

      if (!fbUser) {
        cloudHydratedRef.current = false;
        setFirebaseAuthorized(false);
        resetCloudSyncSession();
        return;
      }

      if (!fbUser.emailVerified) {
        cloudHydratedRef.current = false;
        setFirebaseAuthorized(false);
        setFirebaseErrorCode('auth/email-not-verified');
        setFirebaseErrorMessage(`La cuenta ${fbUser.email || ''} no tiene correo verificado en Google.`);
        setFirebaseModalOpen(true);
        return;
      }

      await hydrateFromFirebase(fbUser);
    });

    return () => unsub();
  }, []);

  const handleFirebaseSignIn = async () => {
    setFirebaseErrorCode(null);
    setFirebaseErrorMessage(null);
    try {
      await signInWithGoogle();
    } catch (err: any) {
      const code = String(err?.code || '');
      let msg = err?.message || 'No se pudo iniciar sesión con Google.';
      if (code === 'auth/unauthorized-domain') {
        msg = `El dominio ${window.location.hostname} no está autorizado en Firebase Authentication.`;
      } else if (code === 'auth/operation-not-allowed') {
        msg = 'El inicio de sesión con Google está deshabilitado en Firebase Authentication.';
      } else if (code === 'auth/popup-blocked') {
        msg = 'El navegador bloqueó la ventana emergente de Google. Permite ventanas emergentes para este sitio.';
      } else if (code === 'auth/popup-closed-by-user') {
        msg = 'La ventana de Google se cerró antes de completar el inicio de sesión.';
      }
      setFirebaseErrorCode(code || 'auth/error');
      setFirebaseErrorMessage(msg);
      setFirebaseModalOpen(true);
    }
  };

  // Multi-device poll against Express RAM (0 Firestore reads; re-hydrates Render if it wakes up cold)
  useEffect(() => {
    const syncState = () => {
      pullBoardStateFromServer().then(res => {
        if (!res || !res.cards) return;

        // If Render slept & restarted cold (unhydrated empty RAM), restore from Firestore instead of wiping!
        if (!res.hydratedFromCloud && res.cards.length === 0 && (res.unassignedTrs?.length || 0) === 0) {
          if (auth.currentUser?.emailVerified) {
            hydrateFromFirebase(auth.currentUser);
          }
          return;
        }

        const nextTrs = res.unassignedTrs || [];
        updateUnassignedTrs(nextTrs);
        setCards(res.cards);
        if (
          authReady &&
          firebaseUser?.emailVerified &&
          cloudHydratedRef.current &&
          (currentUserRef.current.role === 'master' || currentUserRef.current.role === 'asignador')
        ) {
          scheduleFirestoreSync(res.cards, nextTrs);
        }
      });
    };

    const handleOnline = () => {
      syncState();
      if (auth.currentUser?.emailVerified && !cloudHydratedRef.current) {
        hydrateFromFirebase(auth.currentUser);
      }
    };

    const interval = setInterval(syncState, 10000);
    window.addEventListener('focus', syncState);
    window.addEventListener('online', handleOnline);

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', syncState);
      window.removeEventListener('online', handleOnline);
    };
  }, [authReady, firebaseUser]);

  // Live timer interval to update elapsed time every 30s
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => {
      setTick(t => t + 1);
    }, 30000);
    return () => clearInterval(timer);
  }, []);

  // Modals state
  const [createCardOpen, setCreateCardOpen] = useState(false);
  const [createDefaultPickerId, setCreateDefaultPickerId] = useState<string | undefined>(undefined);
  const [selectedCardForDetail, setSelectedCardForDetail] = useState<Card | null>(null);
  const [selectedCardForLabels, setSelectedCardForLabels] = useState<Card | null>(null);
  const [selectedCardForReassign, setSelectedCardForReassign] = useState<Card | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [dataSyncOpen, setDataSyncOpen] = useState(false);
  const [userMgmtOpen, setUserMgmtOpen] = useState(false);
  const [manageLabelsOpen, setManageLabelsOpen] = useState(false);
  const [bulkImportOpen, setBulkImportOpen] = useState(false);
  const [pkModalOpen, setPkModalOpen] = useState(false);
  const [transfersModalOpen, setTransfersModalOpen] = useState(false);
  const [badgeCounts, setBadgeCounts] = useState<{ pkUnassignedCount: number; trUnassignedCount: number }>({
    pkUnassignedCount: 0,
    trUnassignedCount: 0,
  });

  const refreshBadges = () => {
    fetch('/api/board/badges')
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (data && data.success) {
          setBadgeCounts({
            pkUnassignedCount: data.pkUnassignedCount || 0,
            trUnassignedCount: data.trUnassignedCount || 0,
          });
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    refreshBadges();
    const badgeInterval = setInterval(refreshBadges, 15000);
    return () => clearInterval(badgeInterval);
  }, []);

  const handleCreateCardFromPk = (orderNumber: string, type: 'OV' | 'TR' | 'OF', pickerIds: string[]) => {
    fetch(`/api/onedrive/order/${orderNumber}`)
      .then(res => res.json())
      .then(data => {
        const prefetchedItems = data && data.items ? data.items : undefined;
        const result = validateAndCreateCard({
          type,
          orderNumber,
          assignedPickerIds: pickerIds,
          labels: [type === 'TR' ? 'traslado' : 'ov_tag'],
          po: data?.po,
          fechaImp: data?.fechaImp,
          horaImp: data?.horaImp,
          prefetchedItems,
        });
        if (result.success) {
          refreshData();
        } else {
          alert(result.message);
        }
      })
      .catch(() => {
        const result = validateAndCreateCard({
          type,
          orderNumber,
          assignedPickerIds: pickerIds,
          labels: [type === 'TR' ? 'traslado' : 'ov_tag'],
        });
        if (result.success) {
          refreshData();
        } else {
          alert(result.message);
        }
      });
  };

  // Filters state
  const [searchFilter, setSearchFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState<'ALL' | CardType>('ALL');
  const [labelFilter, setLabelFilter] = useState<string>('ALL');

  // Reload data from localStorage, refresh cached badges & schedule delta sync
  const refreshData = () => {
    const latestCards = getCards();
    setCards(latestCards);
    setUsers(getUsers());
    refreshBadges();
    if (
      authReady &&
      firebaseUser?.emailVerified &&
      cloudHydratedRef.current &&
      (currentUserRef.current.role === 'master' || currentUserRef.current.role === 'asignador')
    ) {
      scheduleFirestoreSync(latestCards, unassignedTrsRef.current);
    }
  };

  // Login handler
  const handleLoginSuccess = (user: User) => {
    setAuthenticatedUser(user);
    setCurrentUserState(user);
    refreshData();
  };

  // Logout handler
  const handleLogout = () => {
    logoutUser();
    setAuthenticatedUser(null);
  };

  // Switch current user
  const handleSwitchUser = (newUser: User) => {
    setCurrentUser(newUser);
    setCurrentUserState(newUser);
    setAuthenticatedUser(newUser);
  };

  // Reassign / Move card
  const handleDropCardOnPicker = (cardId: string, targetPickerId: string) => {
    const card = cards.find(c => c.id === cardId);
    if (!card) return;
    reassignCard(cardId, [targetPickerId]);
    refreshData();
  };

  // Manual reorder card handler (drag & drop into specific position in column)
  const handleReorderCard = (cardId: string, targetPickerId: string, targetIndex: number) => {
    reorderCard(cardId, targetPickerId, targetIndex);
    refreshData();
  };

  // Move card position handler (one step up or down via button)
  const handleMoveCard = (cardId: string, pickerId: string, direction: 'up' | 'down') => {
    moveCardPosition(cardId, pickerId, direction);
    refreshData();
  };

  // Delete card handler
  const handleDeleteCard = (cardId: string) => {
    if (confirm('¿Está seguro de eliminar esta tarjeta del tablero?')) {
      deleteCard(cardId);
      refreshData();
    }
  };

  const handleClearAllCards = () => {
    if (confirm('¿Está seguro de VACIAR TODO EL TABLERO? Se eliminarán todas las tarjetas activas de prueba.')) {
      clearAllCards();
      setCards([]);
      refreshData();
    }
  };

  const handleExportBoard = (format: 'xlsx' | 'csv') => {
    const userMap = new Map(users.map((u, idx) => [u.id, { name: u.name, order: idx }]));
    const rawRows: Array<{
      pickerOrder: number;
      orderIndex: number;
      Numero: string;
      Tipo: string;
      Pickeador: string;
    }> = [];

    cards
      .filter(c => c.status !== 'completed')
      .forEach(c => {
        const pickerIds =
          Array.isArray(c.assignedPickerIds) && c.assignedPickerIds.length > 0
            ? c.assignedPickerIds
            : ['__unassigned__'];

        pickerIds.forEach(pid => {
          const userInfo = userMap.get(pid);
          const pickerName =
            pid === '__unassigned__'
              ? 'Sin asignar'
              : userInfo?.name || pid.replace(/^picker_/, '').replace(/^user_/, '');

          rawRows.push({
            pickerOrder: userInfo?.order ?? 999,
            orderIndex: c.orderIndex ?? 0,
            Numero: String(c.orderNumber || ''),
            Tipo: c.type,
            Pickeador: pickerName,
          });
        });
      });

    rawRows.sort((a, b) => a.pickerOrder - b.pickerOrder || a.orderIndex - b.orderIndex);

    const exportRows = rawRows.map(({ Numero, Tipo, Pickeador }) => ({
      Numero,
      Tipo,
      Pickeador,
    }));

    const dateStr = new Date().toISOString().slice(0, 10);

    if (format === 'csv') {
      const header = 'Numero;Tipo;Pickeador';
      const lines = exportRows.map(r => `${r.Numero};${r.Tipo};${r.Pickeador}`);
      const csvContent = '\uFEFF' + [header, ...lines].join('\n');
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `ordenes_tablero_${dateStr}.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      return;
    }

    const ws = XLSX.utils.json_to_sheet(
      exportRows.length > 0 ? exportRows : [{ Numero: '', Tipo: '', Pickeador: '' }],
      { header: ['Numero', 'Tipo', 'Pickeador'] }
    );
    ws['!cols'] = [{ wch: 16 }, { wch: 8 }, { wch: 24 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Ordenes');
    XLSX.writeFile(wb, `ordenes_tablero_${dateStr}.xlsx`);
  };

  // Filtered cards
  const filteredCards = useMemo(() => {
    return cards.filter(card => {
      // Filter by search query (order number, client, products)
      if (searchFilter.trim()) {
        const query = searchFilter.toLowerCase().trim();
        const matchesOrder = String(card.orderNumber || '').includes(query);
        const matchesClient = String(card.client || '').toLowerCase().includes(query);
        const matchesProd = (card.items || []).some(
          (i: CardItem) => String(i?.productCode || '').toLowerCase().includes(query) || String(i?.description || '').toLowerCase().includes(query)
        );
        if (!matchesOrder && !matchesClient && !matchesProd) return false;
      }

      // Filter by type
      if (typeFilter !== 'ALL' && card.type !== typeFilter) {
        return false;
      }

      // Filter by label
      if (labelFilter !== 'ALL' && !(card.labels || []).includes(labelFilter)) {
        return false;
      }

      return true;
    });
  }, [cards, searchFilter, typeFilter, labelFilter]);

  // Determine which columns to show based on Role:
  // - Master & Asignador: All active pickers columns + Despacho column
  // - Pickeador: Only their OWN column
  // - Despacho: Only the Despacho column
  const pickers = useMemo(() => {
    return users.filter(u => u.role === 'pickeador' && u.active);
  }, [users]);

  const despachoUser: User = useMemo(() => {
    return (
      users.find(u => u.role === 'despacho') || {
        id: 'user_despacho',
        name: 'Equipo Despacho',
        username: 'despacho',
        role: 'despacho' as Role,
        active: true,
        avatarColor: 'bg-slate-800',
      }
    );
  }, [users]);

  const visibleColumns = useMemo(() => {
    if (currentUser.role === 'master' || currentUser.role === 'asignador') {
      return pickers;
    }
    if (currentUser.role === 'pickeador') {
      return pickers.filter(p => p.id === currentUser.id);
    }
    return []; // For despacho role, handled separately
  }, [currentUser, pickers]);

  const showDespachoColumn =
    currentUser.role === 'master' || currentUser.role === 'asignador' || currentUser.role === 'despacho';

  return (
    <div className="min-h-screen bg-slate-100 flex flex-col antialiased">
      {/* Login Screen Modal overlay if not authenticated */}
      <LoginModal
        isOpen={!authenticatedUser}
        onLoginSuccess={handleLoginSuccess}
      />

      {/* Top Bar */}
      <Navbar
        currentUser={currentUser}
        allUsers={users}
        onSwitchUser={handleSwitchUser}
        onLogout={handleLogout}
        onOpenCreateCard={() => {
          setCreateDefaultPickerId(undefined);
          setCreateCardOpen(true);
        }}
        onOpenSummary={() => setSummaryOpen(true)}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenDataSync={() => setDataSyncOpen(true)}
        onOpenUserManagement={() => setUserMgmtOpen(true)}
        onOpenManageLabels={() => setManageLabelsOpen(true)}
        onOpenBulkImport={() => setBulkImportOpen(true)}
        firebaseEmail={firebaseUser?.email || null}
        firebaseAuthorized={firebaseAuthorized}
        onFirebaseClick={() => {
          if (!firebaseUser) {
            handleFirebaseSignIn();
          } else {
            setFirebaseModalOpen(true);
          }
        }}
      />

      {/* Main Board Subheader: Title, Filters & Stats */}
      <div className="bg-white border-b border-slate-200 px-4 sm:px-6 py-2.5">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row md:items-center justify-between gap-3">
          {/* Role Context Notification */}
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-semibold text-slate-500">Vista activa:</span>
            <span className="text-xs font-bold text-slate-900 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
              {currentUser.role === 'master' && 'Master (Control Total - Todas las listas)'}
              {currentUser.role === 'asignador' && 'Asignador (Gestión de Listas y Tarjetas)'}
              {currentUser.role === 'pickeador' && `Pickeador: ${currentUser.name} (Lista Individual)`}
              {currentUser.role === 'despacho' && 'Despacho (Órdenes en Proceso de Entrega)'}
            </span>
            {(currentUser.role === 'master' || currentUser.role === 'asignador') && (
              <>
                <button
                  onClick={() => setBulkImportOpen(true)}
                  className="inline-flex items-center gap-1 text-[11px] font-bold text-indigo-700 hover:text-indigo-900 bg-indigo-50 hover:bg-indigo-100 px-2 py-0.5 rounded border border-indigo-200 transition-colors shadow-2xs cursor-pointer"
                  title="Subir lote de tarjetas desde archivo CSV o Trello"
                >
                  <Upload className="w-3 h-3 text-indigo-600" />
                  <span>Subir CSV</span>
                </button>

                <button
                  onClick={() => setPkModalOpen(true)}
                  className="inline-flex items-center gap-1.5 text-[11px] font-bold text-emerald-800 hover:text-emerald-950 bg-emerald-50 hover:bg-emerald-100 px-2 py-0.5 rounded border border-emerald-300 transition-colors shadow-2xs cursor-pointer"
                  title="Ver órdenes ST pendientes del archivo _pk del mes actual"
                >
                  <PackageCheck className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Órdenes ST _pk</span>
                  <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-emerald-200/80 text-emerald-950">
                    {badgeCounts.pkUnassignedCount}
                  </span>
                </button>

                <button
                  onClick={() => setTransfersModalOpen(true)}
                  className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-900 hover:text-black bg-amber-50 hover:bg-amber-100 px-2 py-0.5 rounded border border-amber-300 transition-colors shadow-2xs cursor-pointer"
                  title="Gestionar traslados TR sin asignar, avance y resumen gerencial"
                >
                  <ArrowRightLeft className="w-3.5 h-3.5 text-amber-700" />
                  <span>Traslados TR</span>
                  <span
                    className={`font-mono text-[10px] px-1.5 py-0.2 rounded ${
                      badgeCounts.trUnassignedCount > 0
                        ? 'bg-amber-400 text-amber-950 font-black'
                        : 'bg-amber-200/70 text-amber-900'
                    }`}
                  >
                    {badgeCounts.trUnassignedCount}
                  </span>
                </button>

                <button
                  onClick={() => handleExportBoard('xlsx')}
                  disabled={cards.filter(c => c.status !== 'completed').length === 0}
                  className="inline-flex items-center gap-1 text-[11px] font-bold text-sky-800 hover:text-sky-950 bg-sky-50 hover:bg-sky-100 px-2 py-0.5 rounded border border-sky-300 transition-colors shadow-2xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Descargar listado Excel (Número, Tipo y Pickeador)"
                >
                  <Download className="w-3 h-3 text-sky-600" />
                  <span>Descargar Excel</span>
                </button>

                <button
                  onClick={() => handleExportBoard('csv')}
                  disabled={cards.filter(c => c.status !== 'completed').length === 0}
                  className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-700 hover:text-slate-900 bg-slate-50 hover:bg-slate-100 px-2 py-0.5 rounded border border-slate-300 transition-colors shadow-2xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Descargar CSV (Numero;Tipo;Pickeador)"
                >
                  <Download className="w-3 h-3 text-slate-500" />
                  <span>CSV</span>
                </button>
              </>
            )}

            {currentUser.role === 'master' && (
              <button
                onClick={handleClearAllCards}
                className="inline-flex items-center gap-1 text-[11px] font-bold text-red-700 hover:text-red-900 bg-red-50 hover:bg-red-100 px-2 py-0.5 rounded border border-red-200 transition-colors shadow-2xs cursor-pointer"
                title="Eliminar todas las tarjetas de prueba del tablero (Exclusivo Master)"
              >
                <Trash2 className="w-3 h-3 text-red-600" />
                <span>Vaciar Tablero</span>
              </button>
            )}
          </div>

          {/* Quick Filters */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {/* Search Input Filter */}
            <div className="relative">
              <input
                type="text"
                value={searchFilter}
                onChange={e => setSearchFilter(e.target.value)}
                placeholder="Filtrar por orden, cliente o código..."
                className="pl-7 pr-3 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs w-52 focus:w-64 transition-all focus:outline-hidden focus:ring-1 focus:ring-emerald-500"
              />
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-2" />
            </div>

            {/* Type Segmented Filter */}
            <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200/80">
              <button
                onClick={() => setTypeFilter('ALL')}
                className={`px-2 py-1 rounded-md font-semibold transition-colors ${
                  typeFilter === 'ALL' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
                }`}
              >
                Todos
              </button>
              <button
                onClick={() => setTypeFilter('OV')}
                className={`px-2 py-1 rounded-md font-semibold transition-colors ${
                  typeFilter === 'OV' ? 'bg-emerald-600 text-white shadow-2xs' : 'text-slate-600'
                }`}
              >
                OV
              </button>
              <button
                onClick={() => setTypeFilter('TR')}
                className={`px-2 py-1 rounded-md font-semibold transition-colors ${
                  typeFilter === 'TR' ? 'bg-slate-900 text-white shadow-2xs' : 'text-slate-600'
                }`}
              >
                TR
              </button>
              <button
                onClick={() => setTypeFilter('OF')}
                className={`px-2 py-1 rounded-md font-semibold transition-colors ${
                  typeFilter === 'OF' ? 'bg-purple-700 text-white shadow-2xs' : 'text-slate-600'
                }`}
              >
                OF
              </button>
            </div>

            {/* Label Filter Dropdown */}
            <select
              value={labelFilter}
              onChange={e => setLabelFilter(e.target.value)}
              className="px-2 py-1 bg-slate-50 border border-slate-200 rounded-lg font-medium text-slate-700 text-xs"
            >
              <option value="ALL">Todas las etiquetas</option>
              {getStoredLabels().map(l => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>

            {(searchFilter || typeFilter !== 'ALL' || labelFilter !== 'ALL') && (
              <button
                onClick={() => {
                  setSearchFilter('');
                  setTypeFilter('ALL');
                  setLabelFilter('ALL');
                }}
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
                title="Limpiar filtros"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Trello Board Canvas: Adaptive for Single Column (Mobile Phone) vs Multi Column (Desktop) */}
      <main className="flex-1 overflow-x-auto p-3 sm:p-6">
        {(() => {
          const isDespachoRole = currentUser.role === 'despacho';
          const isSingleCol = visibleColumns.length === 1 && !showDespachoColumn;
          const despachoCards = filteredCards.filter(
            c =>
              c.status !== 'completed' &&
              (c.status === 'despacho' ||
                (!c.isManualTr && (c.items || []).some(i => (i.pickedQty || 0) > (i.dispatchedQty || 0))))
          );
          const despachoOvCards = despachoCards.filter(c => c.type !== 'TR');
          const despachoTrCards = despachoCards.filter(c => c.type === 'TR');

          return (
            <div
              className={`flex items-start gap-4 pb-4 ${
                isSingleCol
                  ? 'w-full max-w-lg mx-auto justify-center'
                  : isDespachoRole
                  ? 'w-full max-w-4xl mx-auto justify-center flex-col sm:flex-row'
                  : 'min-w-max'
              }`}
            >
              {/* Picker Columns (Each pickeador is a Trello List) */}
              {visibleColumns.map(picker => {
                const pickerCards = filteredCards
                  .filter(
                    c =>
                      c.status === 'picking' &&
                      (c.assignedPickerIds || []).includes(picker.id) &&
                      (c.isManualTr ||
                        !((c.items || []).length > 0 && (c.items || []).every(i => i.isFinished || (i.pickedQty || 0) >= i.requestedQty)))
                  )
                  .sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));

                return (
                  <BoardColumn
                    key={picker.id}
                    user={picker}
                    cards={pickerCards}
                    currentUser={currentUser}
                    allUsers={users}
                    onOpenDetail={card => setSelectedCardForDetail(card)}
                    onEditLabels={card => setSelectedCardForLabels(card)}
                    onReassign={card => setSelectedCardForReassign(card)}
                    onDelete={handleDeleteCard}
                    onQuickCreateForPicker={pickerId => {
                      setCreateDefaultPickerId(pickerId);
                      setCreateCardOpen(true);
                    }}
                    onDropCardOnPicker={handleDropCardOnPicker}
                    onReorderCard={handleReorderCard}
                    onMoveCard={handleMoveCard}
                    isSingleColumn={isSingleCol}
                  />
                );
              })}

              {/* Despacho Role: Split into 2 dedicated columns (OV/OF vs Traslados TR) */}
              {showDespachoColumn && isDespachoRole && (
                <>
                  <BoardColumn
                    key="column_despacho_ov"
                    user={despachoUser}
                    cards={despachoOvCards}
                    currentUser={currentUser}
                    allUsers={users}
                    isDespacho={true}
                    titleOverride="Despacho · OV / OF"
                    subtitleOverride="PK"
                    onOpenDetail={card => setSelectedCardForDetail(card)}
                    onEditLabels={card => setSelectedCardForLabels(card)}
                    onReassign={card => setSelectedCardForReassign(card)}
                    onDelete={handleDeleteCard}
                    isSingleColumn={false}
                  />
                  <BoardColumn
                    key="column_despacho_tr"
                    user={despachoUser}
                    cards={despachoTrCards}
                    currentUser={currentUser}
                    allUsers={users}
                    isDespacho={true}
                    titleOverride="Despacho · Traslados TR"
                    subtitleOverride="TR"
                    onOpenDetail={card => setSelectedCardForDetail(card)}
                    onEditLabels={card => setSelectedCardForLabels(card)}
                    onReassign={card => setSelectedCardForReassign(card)}
                    onDelete={handleDeleteCard}
                    isSingleColumn={false}
                  />
                </>
              )}

              {/* Master / Asignador: Keep single Despacho column to avoid extra horizontal width */}
              {showDespachoColumn && !isDespachoRole && (
                <BoardColumn
                  key="column_despacho"
                  user={despachoUser}
                  cards={despachoCards}
                  currentUser={currentUser}
                  allUsers={users}
                  isDespacho={true}
                  onOpenDetail={card => setSelectedCardForDetail(card)}
                  onEditLabels={card => setSelectedCardForLabels(card)}
                  onReassign={card => setSelectedCardForReassign(card)}
                  onDelete={handleDeleteCard}
                  isSingleColumn={isSingleCol}
                />
              )}

              {/* If pickeador has no column visible (e.g. inactive) */}
              {visibleColumns.length === 0 && !showDespachoColumn && (
                <div className="p-12 text-center bg-white rounded-xl border border-slate-200 mx-auto max-w-md">
                  <Layers className="w-10 h-10 text-slate-300 mx-auto mb-3" />
                  <h3 className="font-bold text-slate-800 text-sm mb-1">Sin listas asignadas</h3>
                  <p className="text-xs text-slate-500">
                    El usuario actual no cuenta con listas activas en el tablero. Cambie de usuario desde la barra superior.
                  </p>
                </div>
              )}
            </div>
          );
        })()}
      </main>

      {/* Modals */}
      <CreateCardModal
        isOpen={createCardOpen}
        onClose={() => setCreateCardOpen(false)}
        onSuccess={refreshData}
        allUsers={users}
        defaultPickerId={createDefaultPickerId}
      />

      <CardDetailModal
        card={selectedCardForDetail}
        isOpen={!!selectedCardForDetail}
        onClose={() => setSelectedCardForDetail(null)}
        onCardUpdated={refreshData}
        currentUser={currentUser}
        allUsers={users}
      />

      <EditLabelsModal
        card={selectedCardForLabels}
        isOpen={!!selectedCardForLabels}
        onClose={() => setSelectedCardForLabels(null)}
        onUpdated={refreshData}
        onOpenManageLabels={() => setManageLabelsOpen(true)}
      />

      <ReassignCardModal
        card={selectedCardForReassign}
        isOpen={!!selectedCardForReassign}
        onClose={() => setSelectedCardForReassign(null)}
        onUpdated={refreshData}
        allUsers={users}
      />

      <SummaryModal
        isOpen={summaryOpen}
        onClose={() => setSummaryOpen(false)}
        cards={cards}
        allUsers={users}
        onSelectCard={card => {
          setSummaryOpen(false);
          setSelectedCardForDetail(card);
        }}
      />

      <SearchModal
        isOpen={searchOpen}
        onClose={() => setSearchOpen(false)}
        onOpenCardDetail={card => {
          setSelectedCardForDetail(card);
        }}
      />

      <UserManagementModal
        isOpen={userMgmtOpen}
        onClose={() => setUserMgmtOpen(false)}
        currentUser={currentUser}
        allUsers={users}
        onUsersUpdated={refreshData}
      />

      <DataSyncModal
        isOpen={dataSyncOpen}
        onClose={() => setDataSyncOpen(false)}
        onDataRefreshed={refreshData}
      />

      <ManageLabelsModal
        isOpen={manageLabelsOpen}
        onClose={() => setManageLabelsOpen(false)}
        onUpdated={refreshData}
      />

      <BulkImportModal
        isOpen={bulkImportOpen}
        onClose={() => setBulkImportOpen(false)}
        onSuccess={() => {
          pullBoardStateFromServer().then(res => {
            if (res && res.cards) {
              const nextTrs = res.unassignedTrs || [];
              updateUnassignedTrs(nextTrs);
              setCards(res.cards);
              if (
                authReady &&
                firebaseUser?.emailVerified &&
                cloudHydratedRef.current &&
                (currentUserRef.current.role === 'master' || currentUserRef.current.role === 'asignador')
              ) {
                scheduleFirestoreSync(res.cards, nextTrs);
              }
            }
            refreshBadges();
          });
        }}
        allUsers={users}
      />

      <PkPendingModal
        isOpen={pkModalOpen}
        onClose={() => setPkModalOpen(false)}
        currentUser={currentUser}
        allUsers={users}
        onCreateCardFromPk={handleCreateCardFromPk}
      />

      <TransfersModal
        isOpen={transfersModalOpen}
        onClose={() => setTransfersModalOpen(false)}
        currentUser={currentUser}
        allUsers={users}
        initialUnassignedTrs={unassignedTrs}
        onDataChanged={() => {
          pullBoardStateFromServer().then(res => {
            if (res && res.cards) {
              const nextTrs = res.unassignedTrs || [];
              updateUnassignedTrs(nextTrs);
              setCards(res.cards);
              if (
                authReady &&
                firebaseUser?.emailVerified &&
                cloudHydratedRef.current &&
                (currentUserRef.current.role === 'master' || currentUserRef.current.role === 'asignador')
              ) {
                scheduleFirestoreSync(res.cards, nextTrs);
              }
            }
            refreshBadges();
          });
        }}
        onOpenCardDetail={card => setSelectedCardForDetail(card)}
      />

      <FirebaseStatusModal
        isOpen={firebaseModalOpen}
        onClose={() => setFirebaseModalOpen(false)}
        firebaseEmail={firebaseUser?.email || null}
        isAuthorized={firebaseAuthorized}
        authErrorCode={firebaseErrorCode}
        authErrorMessage={firebaseErrorMessage}
        onSignIn={handleFirebaseSignIn}
        onSignOut={async () => {
          await logOutFirebase();
          setFirebaseAuthorized(false);
          setFirebaseErrorCode(null);
          setFirebaseErrorMessage(null);
        }}
        onManualSync={async () => {
          if (auth.currentUser?.emailVerified && !cloudHydratedRef.current) {
            await hydrateFromFirebase(auth.currentUser);
            return;
          }
          const res = await pullBoardStateFromServer();
          if (
            res &&
            !res.hydratedFromCloud &&
            res.cards.length === 0 &&
            (res.unassignedTrs?.length || 0) === 0 &&
            auth.currentUser?.emailVerified
          ) {
            await hydrateFromFirebase(auth.currentUser);
            return;
          }
          const latestCards = res?.cards || cards;
          const latestTrs = res?.unassignedTrs || unassignedTrsRef.current;
          await syncDiffToFirestore(latestCards, latestTrs);
          await syncAppConfigToFirestore(getStoredLabels(), getUsers());
          const stats = getCloudSyncStats();
          if (stats.error) {
            setFirebaseErrorMessage(stats.error);
          } else {
            setFirebaseErrorCode(null);
            setFirebaseErrorMessage(null);
          }
        }}
      />
    </div>
  );
}
