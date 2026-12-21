import React, { useState } from 'react';
import {
  X,
  Cloud,
  CheckCircle2,
  AlertTriangle,
  Copy,
  Check,
  RefreshCw,
  LogOut,
  LogIn,
} from 'lucide-react';

interface FirebaseStatusModalProps {
  isOpen: boolean;
  onClose: () => void;
  firebaseEmail: string | null;
  isAuthorized: boolean;
  authErrorCode: string | null;
  authErrorMessage: string | null;
  onSignIn: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onManualSync: () => Promise<void>;
}

const AUTHORIZED_ADMIN_EMAIL = 'erling_bonilla@yahoo.com.mx';

export const FirebaseStatusModal: React.FC<FirebaseStatusModalProps> = ({
  isOpen,
  onClose,
  firebaseEmail,
  isAuthorized,
  authErrorCode,
  authErrorMessage,
  onSignIn,
  onSignOut,
  onManualSync,
}) => {
  const [copiedDomain, setCopiedDomain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncDone, setSyncDone] = useState(false);

  if (!isOpen) return null;

  const currentDomain = typeof window !== 'undefined' ? window.location.hostname : '';
  const isUnauthorizedDomain = authErrorCode === 'auth/unauthorized-domain';
  const isProviderDisabled = authErrorCode === 'auth/operation-not-allowed';
  const isOfflineError =
    authErrorCode === 'unavailable' ||
    /client is offline|unavailable|sin conexión|failed to fetch|network/i.test(authErrorMessage || '');
  const isWrongEmail =
    Boolean(firebaseEmail) &&
    !isAuthorized &&
    !isOfflineError &&
    firebaseEmail?.toLowerCase() !== AUTHORIZED_ADMIN_EMAIL;

  const displayErrorMessage = isOfflineError
    ? 'No se pudo contactar con Firebase en este momento (conexión móvil lenta o sin señal). Reintenta en unos segundos.'
    : authErrorMessage;

  const handleCopyDomain = () => {
    if (!currentDomain) return;
    navigator.clipboard?.writeText(currentDomain).then(() => {
      setCopiedDomain(true);
      setTimeout(() => setCopiedDomain(false), 2000);
    });
  };

  const handleConnectClick = async () => {
    setBusy(true);
    setSyncDone(false);
    try {
      await onSignIn();
    } finally {
      setBusy(false);
    }
  };

  const handleSyncClick = async () => {
    setBusy(true);
    setSyncDone(false);
    try {
      await onManualSync();
      setSyncDone(true);
      setTimeout(() => setSyncDone(false), 3000);
    } finally {
      setBusy(false);
    }
  };

  const handleSignOutClick = async () => {
    setBusy(true);
    try {
      await onSignOut();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md max-h-[90vh] flex flex-col overflow-hidden animate-in fade-in duration-150">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50 shrink-0">
          <div className="flex items-center gap-2.5">
            <div
              className={`p-2 rounded-xl ${
                firebaseEmail && isAuthorized && !authErrorMessage
                  ? 'bg-emerald-100 text-emerald-700'
                  : authErrorMessage
                  ? 'bg-red-100 text-red-700'
                  : 'bg-amber-100 text-amber-700'
              }`}
            >
              {firebaseEmail && isAuthorized && !authErrorMessage ? (
                <CheckCircle2 className="w-5 h-5" />
              ) : authErrorMessage ? (
                <AlertTriangle className="w-5 h-5" />
              ) : (
                <Cloud className="w-5 h-5" />
              )}
            </div>
            <div>
              <h3 className="font-bold text-slate-900 text-sm">Respaldo en Firebase</h3>
              <p className="text-[11px] text-slate-500">
                Persistencia en la nube para tarjetas y traslados
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200 rounded-lg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 text-xs overflow-y-auto flex-1">
          {firebaseEmail && isAuthorized && !isOfflineError ? (
            <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 space-y-1.5">
              <div className="flex items-center gap-2 font-bold text-emerald-900">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>Conectado correctamente a Firebase</span>
              </div>
              <p className="text-emerald-800 break-all">
                Cuenta activa: <span className="font-mono font-bold">{firebaseEmail}</span>
              </p>
              <p className="text-[11px] text-emerald-700">
                Los cambios de tarjetas, traslados TR, etiquetas y usuarios se guardan automáticamente en la nube.
              </p>
            </div>
          ) : firebaseEmail && isOfflineError ? (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 space-y-1.5">
              <div className="flex items-center gap-2 font-bold text-amber-900">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>Sin conexión temporal con Firebase</span>
              </div>
              <p className="text-amber-800 break-all">
                Tu sesión (<span className="font-mono font-bold">{firebaseEmail}</span>) sigue activa y autorizada, pero el teléfono perdió respuesta momentánea de la nube.
              </p>
            </div>
          ) : isWrongEmail ? (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 space-y-2">
              <div className="flex items-center gap-2 font-bold text-amber-900">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>Cuenta sin permiso de escritura</span>
              </div>
              <p className="text-amber-800 break-all">
                Iniciaste sesión con <span className="font-mono font-bold">{firebaseEmail}</span>, pero el administrador autorizado es{' '}
                <span className="font-mono font-bold">{AUTHORIZED_ADMIN_EMAIL}</span>.
              </p>
            </div>
          ) : firebaseEmail && !isAuthorized ? (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 space-y-1.5">
              <div className="flex items-center gap-2 font-bold text-amber-900">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>Verificando acceso con Firebase</span>
              </div>
              <p className="text-amber-800 break-all">
                Sesión activa: <span className="font-mono font-bold">{firebaseEmail}</span>. Presiona <strong>Reintentar conexión</strong> si no completó la carga.
              </p>
            </div>
          ) : (
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-slate-700 space-y-1">
              <div className="font-bold text-slate-900">Aún no hay sesión de Google conectada</div>
              <p className="text-[11px] text-slate-600">
                Conecta tu cuenta <span className="font-mono font-semibold">{AUTHORIZED_ADMIN_EMAIL}</span> para respaldar el tablero en Firebase.
              </p>
            </div>
          )}

          {displayErrorMessage && (
            <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 space-y-2.5 text-red-900">
              <div className="flex items-start gap-2 font-bold">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <span className="break-words">{displayErrorMessage}</span>
              </div>

              {isUnauthorizedDomain && currentDomain && (
                <div className="bg-white/90 border border-red-200 rounded-lg p-3 space-y-2 text-[11px] text-slate-800">
                  <p className="font-bold text-slate-900">
                    Por eso se cerró la ventana rápida: Firebase aún no tiene autorizado este dominio de Render.
                  </p>
                  <div className="flex items-center justify-between gap-2 bg-slate-100 px-2.5 py-1.5 rounded border border-slate-200">
                    <span className="font-mono font-bold text-slate-900 truncate">{currentDomain}</span>
                    <button
                      type="button"
                      onClick={handleCopyDomain}
                      className="inline-flex items-center gap-1 px-2 py-0.5 bg-white border border-slate-300 rounded text-[10px] font-bold hover:bg-slate-50 shrink-0"
                    >
                      {copiedDomain ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-600" />
                          <span>Copiado</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3 text-slate-600" />
                          <span>Copiar</span>
                        </>
                      )}
                    </button>
                  </div>
                  <ol className="list-decimal list-inside space-y-1 text-slate-700">
                    <li>Abre Firebase Console → tu proyecto → <strong>Authentication</strong>.</li>
                    <li>Ve a <strong>Settings</strong> → <strong>Authorized domains</strong>.</li>
                    <li>Haz clic en <strong>Add domain</strong> y pega <span className="font-mono font-semibold">{currentDomain}</span>.</li>
                  </ol>
                </div>
              )}

              {isProviderDisabled && (
                <div className="bg-white/90 border border-red-200 rounded-lg p-3 text-[11px] text-slate-800">
                  Activa el inicio de sesión con <strong>Google</strong> en Firebase Console → <strong>Authentication</strong> → <strong>Sign-in method</strong>.
                </div>
              )}
            </div>
          )}

          {syncDone && (
            <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 font-semibold text-center">
              Tablero sincronizado con Firebase correctamente.
            </div>
          )}
        </div>

        {/* Footer actions */}
        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-end gap-2 shrink-0">
          {firebaseEmail && (isAuthorized || !isWrongEmail) ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={handleSignOutClick}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-red-700 bg-white hover:bg-red-50 border border-red-200 rounded-xl transition-colors disabled:opacity-50"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Desconectar</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleSyncClick}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-2xs transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
                <span>{isOfflineError || !isAuthorized ? 'Reintentar conexión' : 'Sincronizar ahora'}</span>
              </button>
            </>
          ) : (
            <>
              {firebaseEmail && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleSignOutClick}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 rounded-xl transition-colors disabled:opacity-50"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Cerrar sesión</span>
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={handleConnectClick}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-2xs transition-colors disabled:opacity-50"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>{firebaseEmail ? 'Cambiar cuenta Google' : 'Conectar con Google'}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
