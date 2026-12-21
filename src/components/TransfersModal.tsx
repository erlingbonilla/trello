import React, { useEffect, useMemo, useState } from 'react';
import { Card, UnassignedTrItem, User, WmsUnregisteredTr } from '../types';
import { getTimeElapsed } from '../utils/timeAgo';
import {
  X,
  Plus,
  RefreshCw,
  ArrowRightLeft,
  Trash2,
  UserPlus,
  CheckCircle2,
  AlertTriangle,
  Clock,
  BarChart3,
  Edit3,
  Check,
  ExternalLink,
  Search,
  Truck,
  EyeOff,
} from 'lucide-react';

interface TransfersModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: User;
  allUsers: User[];
  onDataChanged: () => void;
  onOpenCardDetail?: (card: Card) => void;
  initialTab?: 'unassigned' | 'active' | 'summary';
  initialUnassignedTrs?: UnassignedTrItem[];
}

interface OverviewResponse {
  success: boolean;
  unassignedTrs: UnassignedTrItem[];
  boardTrs: Card[];
  wmsOnlyTrs: WmsUnregisteredTr[];
  counts: {
    sinAsignar: number;
    enProceso: number;
    sinDespachar: number;
    despachados: number;
    wmsOnlyTotal: number;
    wmsSinDespachar: number;
    wmsDespachados: number;
  };
}

function formatMilestone(val?: string): string {
  if (!val) return '—';
  const d = new Date(val);
  if (!isNaN(d.getTime())) {
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dd}/${mm} ${hh}:${min}`;
  }
  // Fallback for raw WMS dateTime strings
  return String(val).slice(0, 16);
}

function getDaysSinceCreation(val?: string): { days: number; label: string } | null {
  if (!val) return null;
  // Support ISO strings and "YYYY-MM-DD HH:MM:SS"
  const normalized = String(val).trim().includes('T')
    ? String(val).trim()
    : String(val).trim().replace(' ', 'T');
  const d = new Date(normalized);
  if (isNaN(d.getTime())) return null;
  const diffMs = Math.max(0, Date.now() - d.getTime());
  const days = Math.floor(diffMs / 86400000);
  return {
    days,
    label: days === 1 ? '1 día' : `${days} días`,
  };
}

export const TransfersModal: React.FC<TransfersModalProps> = ({
  isOpen,
  onClose,
  currentUser,
  allUsers,
  onDataChanged,
  onOpenCardDetail,
  initialTab = 'unassigned',
  initialUnassignedTrs = [],
}) => {
  const [activeTab, setActiveTab] = useState<'unassigned' | 'active' | 'summary'>(initialTab);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showMobileCreateForm, setShowMobileCreateForm] = useState(false);
  const [overview, setOverview] = useState<OverviewResponse>({
    success: true,
    unassignedTrs: initialUnassignedTrs,
    boardTrs: [],
    wmsOnlyTrs: [],
    counts: {
      sinAsignar: initialUnassignedTrs.length,
      enProceso: 0,
      sinDespachar: 0,
      despachados: 0,
      wmsOnlyTotal: 0,
      wmsSinDespachar: 0,
      wmsDespachados: 0,
    },
  });

  // Create form state (3 simple fields: Numero, Bodega/Comentario, Lineas opcional)
  const [newOrderNumber, setNewOrderNumber] = useState('');
  const [newNote, setNewNote] = useState('');
  const [newExpectedLines, setNewExpectedLines] = useState('');
  const [creating, setCreating] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Picker selection per unassigned TR
  const [selectedPickersMap, setSelectedPickersMap] = useState<Record<string, string[]>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  // Inline edit lines/note state (works for both unassigned & board TRs)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editNote, setEditNote] = useState('');
  const [editLines, setEditLines] = useState('');

  // Summary filters
  const [summaryFilter, setSummaryFilter] = useState<'all' | 'sin_asignar' | 'en_proceso' | 'sin_despachar' | 'despachado' | 'wms_only'>('all');
  const [summarySearch, setSummarySearch] = useState('');

  const canManage = currentUser.role === 'master' || currentUser.role === 'asignador';
  const pickers = useMemo(
    () => allUsers.filter(u => u.role === 'pickeador' && u.active),
    [allUsers]
  );
  const userNameMap = useMemo(
    () => new Map(allUsers.map(u => [u.id, u.name])),
    [allUsers]
  );

  const fetchJsonWithTimeout = async (url: string, options: RequestInit = {}, timeoutMs = 15000) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      const text = await res.text();
      let json: any = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          throw new Error(
            res.ok
              ? 'El servidor devolvió una respuesta inesperada.'
              : `El servidor respondió con error (${res.status}). Intenta de nuevo.`
          );
        }
      }
      return { res, json };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new Error('El servidor tardó demasiado en responder. Verifica tu conexión e intenta de nuevo.');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  const fetchOverview = async (attempt = 1) => {
    setLoading(true);
    setLoadError(null);
    try {
      const { res, json } = await fetchJsonWithTimeout('/api/tr/overview', { cache: 'no-store' }, 15000);
      if (!res.ok) {
        throw new Error(json?.message || `Error ${res.status} al cargar traslados.`);
      }
      if (json && json.success) {
        setOverview({
          ...json,
          unassignedTrs: Array.isArray(json.unassignedTrs) ? json.unassignedTrs : [],
          boardTrs: Array.isArray(json.boardTrs) ? json.boardTrs : [],
          wmsOnlyTrs: Array.isArray(json.wmsOnlyTrs) ? json.wmsOnlyTrs : [],
        });
      } else {
        throw new Error(json?.message || 'Respuesta inválida del servidor.');
      }
    } catch (e: any) {
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 900));
        return fetchOverview(attempt + 1);
      }
      console.error('Error cargando resumen de traslados:', e);
      setLoadError(e?.message || 'No se pudieron cargar los traslados. Toca Reintentar.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setFeedback(null);
      setLoadError(null);
      setShowMobileCreateForm(false);
      // Pre-populate immediately from app state so mobile never flashes "0 traslados" while fetching
      if (initialUnassignedTrs.length > 0) {
        setOverview(prev => ({
          ...prev,
          unassignedTrs: initialUnassignedTrs,
          counts: { ...prev.counts, sinAsignar: initialUnassignedTrs.length },
        }));
      }
      fetchOverview();
    }
  }, [isOpen, initialTab]);

  const handleCreateTr = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    const clean = newOrderNumber.replace(/\D/g, '').slice(0, 9);
    if (clean.length !== 9) {
      setFeedback({ type: 'error', message: 'El número de traslado debe tener exactamente 9 dígitos.' });
      return;
    }

    setCreating(true);
    try {
      const { res, json } = await fetchJsonWithTimeout('/api/tr/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderNumber: clean,
          note: newNote.trim(),
          expectedLines: newExpectedLines.trim() === '' ? undefined : Number(newExpectedLines),
          createdBy: currentUser.name,
        }),
      });
      if (!res.ok || !json?.success) {
        setFeedback({ type: 'error', message: json?.message || 'No se pudo crear el traslado.' });
        return;
      }

      setNewOrderNumber('');
      setNewNote('');
      setNewExpectedLines('');
      setFeedback({
        type: 'success',
        message: `TR #${clean} agregado a la cola Sin asignar (etiqueta TR aplicada automáticamente).`,
      });
      fetchOverview();
      onDataChanged();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Error de conexión.' });
    } finally {
      setCreating(false);
    }
  };

  const togglePicker = (trId: string, pickerId: string) => {
    setSelectedPickersMap(prev => {
      const current = prev[trId] || [];
      const next = current.includes(pickerId)
        ? current.filter(id => id !== pickerId)
        : [...current, pickerId];
      return { ...prev, [trId]: next };
    });
  };

  const handleAssignTr = async (tr: UnassignedTrItem) => {
    const pickerIds = selectedPickersMap[tr.id] || [];
    if (pickerIds.length === 0) {
      setFeedback({ type: 'error', message: `Seleccione al menos un pickeador para asignar TR #${tr.orderNumber}.` });
      return;
    }
    setBusyId(tr.id);
    setFeedback(null);
    let assignedCard: Card | null = null;
    try {
      const { res, json } = await fetchJsonWithTimeout(
        `/api/tr/${encodeURIComponent(tr.id)}/assign`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pickerIds }),
        },
        15000
      );
      if (!res.ok || !json?.success) {
        setFeedback({ type: 'error', message: json?.message || 'Error al asignar traslado.' });
        if (res.status === 404) {
          fetchOverview();
          onDataChanged();
        }
        return;
      }
      assignedCard = json.card || null;
      const pickerNames = pickerIds.map(id => userNameMap.get(id) || id).join(', ');
      setOverview(prev => {
        const nextUnassigned = prev.unassignedTrs.filter(item => item.id !== tr.id);
        const nextBoard = assignedCard
          ? [...prev.boardTrs.filter(c => !(c.type === 'TR' && c.orderNumber === tr.orderNumber)), assignedCard]
          : prev.boardTrs;
        return {
          ...prev,
          unassignedTrs: nextUnassigned,
          boardTrs: nextBoard,
          counts: {
            ...prev.counts,
            sinAsignar: nextUnassigned.length,
            enProceso: nextBoard.filter(c => c.status === 'picking').length,
          },
        };
      });
      setSelectedPickersMap(prev => {
        const copy = { ...prev };
        delete copy[tr.id];
        return copy;
      });
      setFeedback({
        type: 'success',
        message: `TR #${tr.orderNumber} asignado a ${pickerNames} y enviado al tablero.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Error de conexión al asignar el traslado.' });
      return;
    } finally {
      setBusyId(null);
    }

    onDataChanged();
    fetchOverview();
  };

  const handleDeleteUnassigned = async (tr: UnassignedTrItem) => {
    setBusyId(tr.id);
    setFeedback(null);
    try {
      const { res, json } = await fetchJsonWithTimeout(`/api/tr/${encodeURIComponent(tr.id)}`, { method: 'DELETE' });
      if (!res.ok || !json?.success) {
        setFeedback({ type: 'error', message: json?.message || 'No se pudo eliminar el traslado.' });
        return;
      }
      setOverview(prev => {
        const nextUnassigned = prev.unassignedTrs.filter(item => item.id !== tr.id);
        return {
          ...prev,
          unassignedTrs: nextUnassigned,
          counts: { ...prev.counts, sinAsignar: nextUnassigned.length },
        };
      });
      onDataChanged();
      fetchOverview();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Error de conexión al eliminar.' });
    } finally {
      setBusyId(null);
    }
  };

  const startEdit = (id: string, note: string, expectedLines?: number) => {
    setEditingId(id);
    setEditNote(note || '');
    setEditLines(expectedLines && expectedLines > 0 ? String(expectedLines) : '');
  };

  const saveEditUnassigned = async (id: string) => {
    setBusyId(id);
    setFeedback(null);
    try {
      const { res, json } = await fetchJsonWithTimeout(`/api/tr/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          note: editNote.trim(),
          expectedLines: editLines.trim() === '' ? null : Number(editLines),
        }),
      });
      if (!res.ok || !json?.success) {
        setFeedback({ type: 'error', message: json?.message || 'No se pudo guardar los cambios.' });
        return;
      }
      setEditingId(null);
      onDataChanged();
      fetchOverview();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Error de conexión al guardar.' });
    } finally {
      setBusyId(null);
    }
  };

  const saveEditBoardCard = async (cardId: string) => {
    setBusyId(cardId);
    setFeedback(null);
    try {
      const { res, json } = await fetchJsonWithTimeout(`/api/tr/card/${encodeURIComponent(cardId)}/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          note: editNote.trim(),
          expectedLines: editLines.trim() === '' ? null : Number(editLines),
        }),
      });
      if (!res.ok || !json?.success) {
        setFeedback({ type: 'error', message: json?.message || 'No se pudo actualizar la tarjeta.' });
        return;
      }
      setEditingId(null);
      onDataChanged();
      fetchOverview();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Error de conexión al actualizar.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleSetBoardTrStatus = async (cardId: string, status: 'picking' | 'despacho' | 'completed') => {
    setBusyId(cardId);
    setFeedback(null);
    try {
      const { res, json } = await fetchJsonWithTimeout(`/api/tr/card/${encodeURIComponent(cardId)}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok || !json?.success) {
        setFeedback({ type: 'error', message: json?.message || 'No se pudo cambiar el estado.' });
        return;
      }
      onDataChanged();
      fetchOverview();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Error de conexión al cambiar estado.' });
    } finally {
      setBusyId(null);
    }
  };

  const activeBoardTrs = useMemo(
    () => overview.boardTrs.filter(c => c.status !== 'completed'),
    [overview.boardTrs]
  );

  // Unified executive summary rows
  const summaryRows = useMemo(() => {
    const rows: Array<{
      source: 'unassigned' | 'board' | 'wms_only';
      id: string;
      orderNumber: string;
      note: string;
      status: 'sin_asignar' | 'en_proceso' | 'sin_despachar' | 'despachado';
      expectedLines?: number;
      pickedUniqueCount: number;
      dispatchedUniqueCount: number;
      assignedNames: string[];
      wmsNames: string[];
      createdAt?: string;
      assignedAt?: string;
      pickedMilestone?: string;
      completedAt?: string;
      cardRef?: Card;
    }> = [];

    overview.unassignedTrs.forEach(tr => {
      rows.push({
        source: 'unassigned',
        id: tr.id,
        orderNumber: tr.orderNumber,
        note: tr.note || 'TRASLADO BODEGA ST',
        status: 'sin_asignar',
        expectedLines: tr.expectedLines,
        pickedUniqueCount: 0,
        dispatchedUniqueCount: 0,
        assignedNames: [],
        wmsNames: [],
        createdAt: tr.createdAt,
      });
    });

    overview.boardTrs.forEach(c => {
      const status: 'en_proceso' | 'sin_despachar' | 'despachado' =
        c.status === 'completed'
          ? 'despachado'
          : c.status === 'despacho'
          ? 'sin_despachar'
          : 'en_proceso';

      rows.push({
        source: 'board',
        id: c.id,
        orderNumber: c.orderNumber,
        note: c.note || c.client || 'TRASLADO BODEGA ST',
        status,
        expectedLines: c.expectedLines,
        pickedUniqueCount: c.pickedUniqueCount ?? (c.items || []).filter(i => (i.pickedQty || 0) > 0).length,
        dispatchedUniqueCount: c.dispatchedUniqueCount ?? (c.items || []).filter(i => (i.dispatchedQty || 0) > 0).length,
        assignedNames: (c.assignedPickerIds || []).map(pid => userNameMap.get(pid) || pid),
        wmsNames: c.wmsPickerNames || [],
        createdAt: c.createdAt,
        assignedAt: c.assignedAt,
        pickedMilestone: c.pickedCompletedAt || c.wmsFirstPickAt,
        completedAt: c.completedAt,
        cardRef: c,
      });
    });

    overview.wmsOnlyTrs.forEach(w => {
      rows.push({
        source: 'wms_only',
        id: `wms_${w.orderNumber}`,
        orderNumber: w.orderNumber,
        note: w.bodegas.length > 0 ? `Solo WMS (${w.bodegas.join(', ')})` : 'Solo WMS (no registrado)',
        status: w.status,
        expectedLines: undefined,
        pickedUniqueCount: w.pickedUniqueCount,
        dispatchedUniqueCount: w.dispatchedUniqueCount,
        assignedNames: [],
        wmsNames: w.pickerNames,
        createdAt: undefined,
        assignedAt: undefined,
        pickedMilestone: w.firstPickAt,
        completedAt: w.lastDispatchAt,
      });
    });

    const term = summarySearch.trim().toLowerCase();
    return rows.filter(r => {
      if (summaryFilter === 'wms_only' && r.source !== 'wms_only') return false;
      if (summaryFilter !== 'all' && summaryFilter !== 'wms_only' && r.status !== summaryFilter) return false;
      if (!term) return true;
      return (
        r.orderNumber.toLowerCase().includes(term) ||
        r.note.toLowerCase().includes(term) ||
        r.assignedNames.some(n => n.toLowerCase().includes(term)) ||
        r.wmsNames.some(n => n.toLowerCase().includes(term))
      );
    });
  }, [overview, summaryFilter, summarySearch, userNameMap]);

  if (!isOpen) return null;

  const statusBadge = (status: 'sin_asignar' | 'en_proceso' | 'sin_despachar' | 'despachado') => {
    switch (status) {
      case 'sin_asignar':
        return <span className="text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300 px-2 py-0.5 rounded">Sin asignar</span>;
      case 'en_proceso':
        return <span className="text-[10px] font-bold bg-blue-100 text-blue-900 border border-blue-300 px-2 py-0.5 rounded">En proceso</span>;
      case 'sin_despachar':
        return <span className="text-[10px] font-bold bg-orange-100 text-orange-900 border border-orange-300 px-2 py-0.5 rounded">Sin despachar</span>;
      case 'despachado':
        return <span className="text-[10px] font-bold bg-emerald-100 text-emerald-900 border border-emerald-300 px-2 py-0.5 rounded">Despachado</span>;
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden animate-in fade-in duration-150">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-900 text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-slate-700 flex items-center justify-center border border-slate-600">
              <ArrowRightLeft className="w-4.5 h-4.5 text-amber-300" />
            </div>
            <div>
              <h2 className="text-base font-bold leading-tight">Control y Resumen de Traslados (TR)</h2>
              <p className="text-[11px] text-slate-300">
                Cola sin asignar, avance por códigos únicos y detección automática de TR en WMS
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => fetchOverview(1)}
              disabled={loading}
              className="p-2 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
              title="Actualizar datos de traslados"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={onClose}
              className="p-2 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="px-5 pt-3 bg-slate-50 border-b border-slate-200 flex items-center gap-2 overflow-x-auto shrink-0">
          <button
            onClick={() => setActiveTab('unassigned')}
            className={`px-3.5 py-2 text-xs font-bold border-b-2 transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'unassigned'
                ? 'border-slate-900 text-slate-900 bg-white rounded-t-lg'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <UserPlus className="w-3.5 h-3.5" />
            <span>Sin asignar</span>
            <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-amber-100 text-amber-900">
              {overview.counts.sinAsignar}
            </span>
          </button>

          <button
            onClick={() => setActiveTab('active')}
            className={`px-3.5 py-2 text-xs font-bold border-b-2 transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'active'
                ? 'border-slate-900 text-slate-900 bg-white rounded-t-lg'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Truck className="w-3.5 h-3.5" />
            <span>En tablero</span>
            <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-blue-100 text-blue-900">
              {activeBoardTrs.length}
            </span>
          </button>

          <button
            onClick={() => setActiveTab('summary')}
            className={`px-3.5 py-2 text-xs font-bold border-b-2 transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'summary'
                ? 'border-slate-900 text-slate-900 bg-white rounded-t-lg'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <BarChart3 className="w-3.5 h-3.5" />
            <span>Resumen Gerencial</span>
            {overview.counts.wmsOnlyTotal > 0 && (
              <span
                className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-rose-100 text-rose-800"
                title="TR detectados en WMS sin registrar en la app"
              >
                {overview.counts.wmsOnlyTotal} solo WMS
              </span>
            )}
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-4">
          {feedback && (
            <div
              className={`p-3 rounded-xl border text-xs flex items-center gap-2 font-medium ${
                feedback.type === 'error'
                  ? 'bg-red-50 text-red-800 border-red-200'
                  : 'bg-emerald-50 text-emerald-800 border-emerald-200'
              }`}
            >
              {feedback.type === 'error' ? (
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              )}
              <span>{feedback.message}</span>
            </div>
          )}

          {/* TAB 1: SIN ASIGNAR + CREATE FORM */}
          {activeTab === 'unassigned' && (
            <div className="space-y-3 sm:space-y-4">
              {loadError && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-900 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                    <span className="truncate">{loadError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => fetchOverview(1)}
                    className="px-2.5 py-1 bg-white border border-red-300 rounded-lg font-bold text-red-800 hover:bg-red-100 shrink-0 cursor-pointer"
                  >
                    Reintentar
                  </button>
                </div>
              )}

              {canManage && (
                <>
                  <button
                    type="button"
                    onClick={() => setShowMobileCreateForm(v => !v)}
                    className="sm:hidden w-full px-3.5 py-2 bg-slate-900 text-white text-xs font-bold rounded-xl flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{showMobileCreateForm ? 'Ocultar formulario' : 'Crear nuevo Traslado TR'}</span>
                  </button>

                  <form
                    onSubmit={handleCreateTr}
                    className={`${showMobileCreateForm ? 'block' : 'hidden'} sm:block p-3.5 sm:p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3`}
                  >
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <h3 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                        <Plus className="w-4 h-4 text-slate-700" />
                        <span>Crear nuevo Traslado TR</span>
                      </h3>
                      <span className="text-[10.5px] text-slate-500">
                        La etiqueta <strong className="bg-slate-800 text-white px-1.5 py-0.2 rounded text-[9.5px]">TR</strong> se asigna automáticamente. Líneas vacías quedan como <strong>?</strong>.
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                      <div className="sm:col-span-3">
                        <label className="block text-[10px] font-bold text-slate-600 uppercase mb-1">
                          1. Número TR (9 dígitos)
                        </label>
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={9}
                          value={newOrderNumber}
                          onChange={e => setNewOrderNumber(e.target.value.replace(/\D/g, '').slice(0, 9))}
                          placeholder="200064929"
                          className="w-full px-3 py-2 text-xs font-mono font-bold bg-white border border-slate-300 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-slate-900/20"
                        />
                      </div>

                      <div className="sm:col-span-5">
                        <label className="block text-[10px] font-bold text-slate-600 uppercase mb-1">
                          2. Bodega / Comentario
                        </label>
                        <input
                          type="text"
                          value={newNote}
                          onChange={e => setNewNote(e.target.value)}
                          placeholder="Ej. FB TUBERIA, SM Conductor"
                          className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-slate-900/20"
                        />
                      </div>

                      <div className="sm:col-span-2">
                        <label className="block text-[10px] font-bold text-slate-600 uppercase mb-1">
                          3. Líneas (opc.)
                        </label>
                        <input
                          type="number"
                          min={1}
                          value={newExpectedLines}
                          onChange={e => setNewExpectedLines(e.target.value)}
                          placeholder="?"
                          className="w-full px-3 py-2 text-xs font-mono font-bold bg-white border border-slate-300 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-slate-900/20"
                        />
                      </div>

                      <div className="sm:col-span-2 flex items-end">
                        <button
                          type="submit"
                          disabled={creating}
                          className="w-full px-3 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-bold rounded-lg transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>{creating ? 'Guardando...' : 'Crear TR'}</span>
                        </button>
                      </div>
                    </div>
                  </form>
                </>
              )}

              {loading && overview.unassignedTrs.length === 0 ? (
                <div className="p-10 text-center bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-600 flex flex-col items-center gap-2">
                  <RefreshCw className="w-5 h-5 text-slate-500 animate-spin" />
                  <span>Cargando traslados TR...</span>
                </div>
              ) : overview.unassignedTrs.length === 0 ? (
                <div className="p-10 text-center bg-slate-50 border border-dashed border-slate-300 rounded-xl text-xs text-slate-500">
                  No hay traslados TR pendientes de asignar.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {overview.unassignedTrs.map(tr => {
                    const selected = selectedPickersMap[tr.id] || [];
                    const isEditing = editingId === tr.id;
                    return (
                      <div
                        key={tr.id}
                        className="p-3.5 bg-white border border-slate-200 rounded-xl shadow-2xs space-y-2.5"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="space-y-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="bg-slate-900 text-white text-[10px] font-black px-2 py-0.5 rounded uppercase">
                                TR
                              </span>
                              <span className="font-mono font-black text-sm text-slate-900">
                                #{tr.orderNumber}
                              </span>
                              {tr.expectedLines ? (
                                <span className="text-[10.5px] font-mono font-bold bg-indigo-50 text-indigo-800 border border-indigo-200 px-2 py-0.5 rounded">
                                  Líneas: {tr.expectedLines}
                                </span>
                              ) : (
                                <span className="text-[10.5px] font-mono font-bold bg-amber-50 text-amber-800 border border-amber-300 px-2 py-0.5 rounded" title="Sin número de líneas definido; no se cerrará automáticamente">
                                  Líneas: ?
                                </span>
                              )}
                              <span className="text-[10.5px] text-slate-500 font-mono flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                {formatMilestone(tr.createdAt)} ({getTimeElapsed(tr.createdAt)})
                              </span>
                            </div>
                            <div className="text-xs font-semibold text-slate-700">
                              {tr.note}
                              <span className="text-[10.5px] font-normal text-slate-400 ml-2">
                                · Creado por {tr.createdBy}
                              </span>
                            </div>
                          </div>

                          {canManage && (
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                onClick={() => startEdit(tr.id, tr.note, tr.expectedLines)}
                                className="p-1.5 text-slate-500 hover:text-indigo-700 hover:bg-indigo-50 rounded-lg transition-colors cursor-pointer"
                                title="Editar bodega/comentario o número de líneas"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => handleDeleteUnassigned(tr)}
                                disabled={busyId === tr.id}
                                className="p-1.5 text-slate-500 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                                title="Eliminar traslado de cola"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </div>

                        {isEditing && (
                          <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center gap-2 text-xs">
                            <input
                              type="text"
                              value={editNote}
                              onChange={e => setEditNote(e.target.value)}
                              placeholder="Bodega / Comentario"
                              className="flex-1 min-w-[160px] px-2.5 py-1.5 bg-white border border-slate-300 rounded-md"
                            />
                            <input
                              type="number"
                              min={1}
                              value={editLines}
                              onChange={e => setEditLines(e.target.value)}
                              placeholder="Líneas (?)"
                              className="w-24 px-2.5 py-1.5 font-mono bg-white border border-slate-300 rounded-md"
                            />
                            <button
                              onClick={() => saveEditUnassigned(tr.id)}
                              disabled={busyId === tr.id}
                              className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-md flex items-center gap-1 cursor-pointer"
                            >
                              <Check className="w-3.5 h-3.5" /> Guardar
                            </button>
                            <button
                              onClick={() => setEditingId(null)}
                              className="px-2.5 py-1.5 text-slate-600 hover:bg-slate-200 rounded-md cursor-pointer"
                            >
                              Cancelar
                            </button>
                          </div>
                        )}

                        {canManage && (
                          <div className="pt-2 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[10.5px] font-bold text-slate-500 mr-1">Pickeador:</span>
                              {pickers.map(p => {
                                const isSel = selected.includes(p.id);
                                return (
                                  <button
                                    key={p.id}
                                    type="button"
                                    onClick={() => togglePicker(tr.id, p.id)}
                                    className={`px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer ${
                                      isSel
                                        ? 'bg-slate-900 text-white border-slate-900'
                                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                                    }`}
                                  >
                                    {p.name}
                                  </button>
                                );
                              })}
                            </div>

                            <button
                              type="button"
                              onClick={() => handleAssignTr(tr)}
                              disabled={busyId === tr.id || selected.length === 0}
                              className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold rounded-lg transition-colors shrink-0 cursor-pointer"
                            >
                              {busyId === tr.id ? 'Asignando...' : 'Asignar al tablero'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB 2: EN TABLERO */}
          {activeTab === 'active' && (
            <div className="space-y-2.5">
              {activeBoardTrs.length === 0 ? (
                <div className="p-10 text-center bg-slate-50 border border-dashed border-slate-300 rounded-xl text-xs text-slate-500">
                  No hay traslados TR activos en el tablero actualmente.
                </div>
              ) : (
                activeBoardTrs.map(card => {
                  const pickedUnique = card.pickedUniqueCount ?? (card.items || []).filter(i => (i.pickedQty || 0) > 0).length;
                  const expected = card.expectedLines;
                  const isEditing = editingId === card.id;
                  const assignedNames = (card.assignedPickerIds || []).map(pid => userNameMap.get(pid) || pid).join(', ');
                  const ratioLabel = expected ? `${pickedUnique}/${expected}` : `${pickedUnique}/?`;

                  return (
                    <div
                      key={card.id}
                      className="p-3.5 bg-white border border-slate-200 rounded-xl shadow-2xs space-y-2"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="bg-slate-900 text-white text-[10px] font-black px-2 py-0.5 rounded uppercase">
                              TR
                            </span>
                            <span className="font-mono font-black text-sm text-slate-900">
                              #{card.orderNumber}
                            </span>
                            {statusBadge(card.status === 'despacho' ? 'sin_despachar' : 'en_proceso')}
                            <span
                              className={`text-[10.5px] font-mono font-bold px-2 py-0.5 rounded border ${
                                expected
                                  ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                  : 'bg-amber-50 text-amber-800 border-amber-300'
                              }`}
                            >
                              Códigos: {ratioLabel}
                            </span>
                            <span className="text-[10.5px] text-slate-500 font-mono">
                              {getTimeElapsed(card.createdAt)}
                            </span>
                          </div>
                          <div className="text-xs font-semibold text-slate-700">
                            {card.note || card.client}
                            <span className="text-[10.5px] font-normal text-slate-500 ml-2">
                              · Asignado: {assignedNames || '—'}
                              {card.wmsPickerNames && card.wmsPickerNames.length > 0 && (
                                <span className="text-emerald-700 font-medium"> · WMS: {card.wmsPickerNames.join(', ')}</span>
                              )}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                          {canManage && (
                            <>
                              <button
                                onClick={() => startEdit(card.id, card.note || card.client, card.expectedLines)}
                                className="px-2 py-1 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
                                title="Editar líneas o comentario"
                              >
                                Editar
                              </button>
                              {card.status === 'picking' ? (
                                <button
                                  onClick={() => handleSetBoardTrStatus(card.id, 'despacho')}
                                  disabled={busyId === card.id}
                                  className="px-2 py-1 text-[11px] font-bold text-amber-900 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded-md cursor-pointer"
                                >
                                  Pasar a Despacho
                                </button>
                              ) : (
                                <button
                                  onClick={() => handleSetBoardTrStatus(card.id, 'completed')}
                                  disabled={busyId === card.id}
                                  className="px-2 py-1 text-[11px] font-bold text-emerald-900 bg-emerald-100 hover:bg-emerald-200 border border-emerald-300 rounded-md cursor-pointer"
                                >
                                  Marcar Despachado
                                </button>
                              )}
                            </>
                          )}
                          {onOpenCardDetail && (
                            <button
                              onClick={() => {
                                onClose();
                                onOpenCardDetail(card);
                              }}
                              className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md cursor-pointer"
                              title="Ver detalle de tarjeta"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {isEditing && (
                        <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center gap-2 text-xs">
                          <input
                            type="text"
                            value={editNote}
                            onChange={e => setEditNote(e.target.value)}
                            placeholder="Bodega / Comentario"
                            className="flex-1 min-w-[160px] px-2.5 py-1.5 bg-white border border-slate-300 rounded-md"
                          />
                          <input
                            type="number"
                            min={1}
                            value={editLines}
                            onChange={e => setEditLines(e.target.value)}
                            placeholder="Líneas (?)"
                            className="w-24 px-2.5 py-1.5 font-mono bg-white border border-slate-300 rounded-md"
                          />
                          <button
                            onClick={() => saveEditBoardCard(card.id)}
                            disabled={busyId === card.id}
                            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-md flex items-center gap-1 cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" /> Guardar
                          </button>
                          <button
                            onClick={() => setEditingId(null)}
                            className="px-2.5 py-1.5 text-slate-600 hover:bg-slate-200 rounded-md cursor-pointer"
                          >
                            Cancelar
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* TAB 3: RESUMEN GERENCIAL */}
          {activeTab === 'summary' && (
            <div className="space-y-4">
              {/* KPI Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                <button
                  onClick={() => setSummaryFilter('sin_asignar')}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    summaryFilter === 'sin_asignar'
                      ? 'bg-amber-100 border-amber-400 ring-2 ring-amber-300/60'
                      : 'bg-amber-50 border-amber-200 hover:border-amber-300'
                  }`}
                >
                  <div className="text-[10px] font-bold uppercase text-amber-800">Sin asignar</div>
                  <div className="text-2xl font-mono font-bold text-amber-950 tabular-nums">
                    {overview.counts.sinAsignar}
                  </div>
                </button>

                <button
                  onClick={() => setSummaryFilter('en_proceso')}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    summaryFilter === 'en_proceso'
                      ? 'bg-blue-100 border-blue-400 ring-2 ring-blue-300/60'
                      : 'bg-blue-50 border-blue-200 hover:border-blue-300'
                  }`}
                >
                  <div className="text-[10px] font-bold uppercase text-blue-800">En proceso</div>
                  <div className="text-2xl font-mono font-bold text-blue-950 tabular-nums">
                    {overview.counts.enProceso}
                  </div>
                </button>

                <button
                  onClick={() => setSummaryFilter('sin_despachar')}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    summaryFilter === 'sin_despachar'
                      ? 'bg-orange-100 border-orange-400 ring-2 ring-orange-300/60'
                      : 'bg-orange-50 border-orange-200 hover:border-orange-300'
                  }`}
                >
                  <div className="text-[10px] font-bold uppercase text-orange-800">Sin despachar</div>
                  <div className="text-2xl font-mono font-bold text-orange-950 tabular-nums">
                    {overview.counts.sinDespachar}
                  </div>
                </button>

                <button
                  onClick={() => setSummaryFilter('despachado')}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    summaryFilter === 'despachado'
                      ? 'bg-emerald-100 border-emerald-400 ring-2 ring-emerald-300/60'
                      : 'bg-emerald-50 border-emerald-200 hover:border-emerald-300'
                  }`}
                >
                  <div className="text-[10px] font-bold uppercase text-emerald-800">Despachados</div>
                  <div className="text-2xl font-mono font-bold text-emerald-950 tabular-nums">
                    {overview.counts.despachados}
                  </div>
                </button>

                <button
                  onClick={() => setSummaryFilter('wms_only')}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    summaryFilter === 'wms_only'
                      ? 'bg-rose-100 border-rose-400 ring-2 ring-rose-300/60'
                      : 'bg-rose-50 border-rose-200 hover:border-rose-300'
                  }`}
                  title="Traslados detectados en WMS (_tr/Productividad) que nunca fueron cargados en la app"
                >
                  <div className="text-[10px] font-bold uppercase text-rose-800 flex items-center gap-1">
                    <EyeOff className="w-3 h-3" />
                    <span>Solo WMS</span>
                  </div>
                  <div className="text-2xl font-mono font-bold text-rose-950 tabular-nums">
                    {overview.counts.wmsOnlyTotal}
                  </div>
                  <div className="text-[9.5px] text-rose-700 leading-tight">
                    {overview.counts.wmsSinDespachar} sin desp. · {overview.counts.wmsDespachados} desp.
                  </div>
                </button>
              </div>

              {/* Filter & search bar */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="relative flex-1 max-w-sm">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={summarySearch}
                    onChange={e => setSummarySearch(e.target.value)}
                    placeholder="Buscar #TR, bodega o pickeador..."
                    className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-slate-900/20"
                  />
                </div>
                <div className="flex items-center gap-1.5 text-[11px]">
                  {summaryFilter !== 'all' && (
                    <button
                      onClick={() => setSummaryFilter('all')}
                      className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-md cursor-pointer"
                    >
                      Ver todos
                    </button>
                  )}
                  <span className="text-slate-500">
                    Mostrando <strong className="font-mono text-slate-900">{summaryRows.length}</strong> traslados
                  </span>
                </div>
              </div>

              {/* Executive milestone table */}
              <div className="border border-slate-200 rounded-xl overflow-x-auto">
                <table className="w-full text-left text-[11px] min-w-[850px]">
                  <thead className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                    <tr>
                      <th className="py-2.5 px-3">Traslado / Bodega</th>
                      <th className="py-2.5 px-2.5">Estado</th>
                      <th className="py-2.5 px-2.5 text-center">Días en tablero</th>
                      <th className="py-2.5 px-2.5 text-center">Códigos únicos</th>
                      <th className="py-2.5 px-2.5">Pickeador(es)</th>
                      <th className="py-2.5 px-2.5 text-center">Creado</th>
                      <th className="py-2.5 px-2.5 text-center">Asignado</th>
                      <th className="py-2.5 px-2.5 text-center">Picking / Desp. listo</th>
                      <th className="py-2.5 px-2.5 text-center">Despachado</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {summaryRows.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-8 text-center text-slate-500">
                          No hay traslados para este filtro.
                        </td>
                      </tr>
                    ) : (
                      summaryRows.map(row => {
                        const progressLabel =
                          row.source === 'wms_only'
                            ? `${row.pickedUniqueCount} PIREQ / ${row.dispatchedUniqueCount} REQDEL`
                            : row.expectedLines
                            ? `${row.pickedUniqueCount}/${row.expectedLines}`
                            : `${row.pickedUniqueCount}/?`;

                        const combinedPickers = Array.from(
                          new Set([...row.wmsNames, ...row.assignedNames])
                        );

                        return (
                          <tr
                            key={`${row.source}_${row.id}`}
                            onClick={() => {
                              if (row.cardRef && onOpenCardDetail) {
                                onClose();
                                onOpenCardDetail(row.cardRef);
                              }
                            }}
                            className={`hover:bg-slate-50 transition-colors ${
                              row.cardRef && onOpenCardDetail ? 'cursor-pointer' : ''
                            }`}
                          >
                            <td className="py-2.5 px-3">
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono font-bold text-slate-900">
                                  #{row.orderNumber}
                                </span>
                                {row.source === 'wms_only' && (
                                  <span className="text-[9px] font-bold uppercase bg-rose-100 text-rose-800 border border-rose-200 px-1.5 py-0.2 rounded">
                                    Solo WMS
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] text-slate-500 truncate max-w-[200px]" title={row.note}>
                                {row.note}
                              </div>
                            </td>
                            <td className="py-2.5 px-2.5">{statusBadge(row.status)}</td>
                            <td className="py-2.5 px-2.5 text-center whitespace-nowrap">
                              {(() => {
                                const originDate = row.createdAt || row.pickedMilestone;
                                const info = getDaysSinceCreation(originDate);
                                if (!info) return <span className="text-slate-400">—</span>;
                                const isFromWms = !row.createdAt && Boolean(row.pickedMilestone);
                                const badgeClass =
                                  info.days >= 7
                                    ? 'bg-rose-100 text-rose-800 border-rose-200'
                                    : info.days >= 3
                                    ? 'bg-amber-100 text-amber-900 border-amber-200'
                                    : 'bg-slate-100 text-slate-800 border-slate-200';
                                return (
                                  <span
                                    className={`inline-block font-mono font-bold text-[10px] px-2 py-0.5 rounded border tabular-nums ${badgeClass}`}
                                    title={
                                      isFromWms
                                        ? `Desde 1er PIREQ en WMS: ${originDate}`
                                        : `Desde creación: ${formatMilestone(row.createdAt)}`
                                    }
                                  >
                                    {info.label}
                                  </span>
                                );
                              })()}
                            </td>
                            <td className="py-2.5 px-2.5 text-center font-mono font-bold text-slate-800">
                              <span
                                className={`px-1.5 py-0.5 rounded ${
                                  row.source !== 'wms_only' && !row.expectedLines
                                    ? 'bg-amber-50 text-amber-900 border border-amber-200'
                                    : 'bg-slate-100'
                                }`}
                              >
                                {progressLabel}
                              </span>
                            </td>
                            <td className="py-2.5 px-2.5">
                              {combinedPickers.length > 0 ? (
                                <div className="flex flex-wrap gap-1">
                                  {combinedPickers.map((name, i) => (
                                    <span
                                      key={i}
                                      className="bg-slate-100 border border-slate-200 text-slate-800 px-1.5 py-0.2 rounded text-[10px] font-medium"
                                    >
                                      {name}
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className="text-slate-400">Sin asignar</span>
                              )}
                            </td>
                            <td className="py-2.5 px-2.5 text-center font-mono text-[10px] text-slate-600 whitespace-nowrap">
                              {formatMilestone(row.createdAt)}
                            </td>
                            <td className="py-2.5 px-2.5 text-center font-mono text-[10px] text-slate-600 whitespace-nowrap">
                              {formatMilestone(row.assignedAt)}
                            </td>
                            <td className="py-2.5 px-2.5 text-center font-mono text-[10px] text-slate-600 whitespace-nowrap">
                              {formatMilestone(row.pickedMilestone)}
                            </td>
                            <td className="py-2.5 px-2.5 text-center font-mono text-[10px] text-emerald-700 font-semibold whitespace-nowrap">
                              {formatMilestone(row.completedAt)}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex justify-end shrink-0">
          <button
            onClick={onClose}
            className="px-4 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
          >
            Cerrar
          </button>
        </div>
      </div>
    </div>
  );
};
