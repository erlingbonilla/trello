import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { createServer as createViteServer, build as viteBuild } from 'vite';
import * as XLSX from 'xlsx';
import { resolveOneDriveFolderContext } from './src/services/onedriveFolderSync';
import { isWithinSyncSchedule, getSyncScheduleInfo } from './src/utils/syncSchedule';
import { isSTLocation } from './src/data/bodegasCatalog';
import { INITIAL_SEEDED_CARDS } from './src/data/initialSeededCards';
import { INITIAL_USERS } from './src/data/initialUsers';

async function startServer() {
  const app = express();
  const port = process.env.PORT || 3000;

  app.use(express.json({ limit: '50mb' }));

  // In-memory cache for OneDrive synced data & O(1) fast indexed maps
  let cachedSyncResult: any = null;
  let cachedLiOrderMap = new Map<string, any[]>();
  let cachedLiPoMap = new Map<string, any[]>();
  let cachedTxOrderMap = new Map<string, any[]>();
  let cachedProductDescMap = new Map<string, string>();
  let cachedPkOrders: string[] = [];
  let cachedPkMap = new Map<string, { fechaImp?: string; horaImp?: string }>();
  let cachedPkFileName: string = '';
  let cachedPkMonth: string = '';
  let cachedPkUnassignedResult: any = null;
  let cachedWmsItrTrs: any[] | null = null;
  let pkBadgeDirty = true;
  let isSyncing = false;
  let lastSyncError: string | null = null;
  let syncPromise: Promise<any> | null = null;

  const rebuildIndexes = (result: any) => {
    if (!result) return;
    const liMap = new Map<string, any[]>();
    const poMap = new Map<string, any[]>();
    const prodDescMap = new Map<string, string>();
    (result.liRecords || []).forEach((r: any) => {
      const k = String(r.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
      if (k && k !== '000000000') {
        if (!liMap.has(k)) liMap.set(k, []);
        liMap.get(k)!.push(r);
      }
      if (r.po) {
        const cleanPo = String(r.po).trim().replace(/\D/g, '').replace(/^0+/, '');
        if (cleanPo) {
          if (!poMap.has(cleanPo)) poMap.set(cleanPo, []);
          poMap.get(cleanPo)!.push(r);
        }
      }
      const rawProd = String(r.productCode || '').trim();
      const cleanProd = rawProd.replace(/^0+/, '').toUpperCase();
      if (cleanProd && r.description && !prodDescMap.has(cleanProd)) {
        prodDescMap.set(cleanProd, String(r.description).trim());
      }
    });
    cachedLiOrderMap = liMap;
    cachedLiPoMap = poMap;
    cachedProductDescMap = prodDescMap;

    const txMap = new Map<string, any[]>();
    (result.transactions || []).forEach((t: any) => {
      const cleanT = String(t.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
      if (cleanT && cleanT !== '000000000') {
        if (!txMap.has(cleanT)) txMap.set(cleanT, []);
        txMap.get(cleanT)!.push(t);
      }
      const cleanSap = String(t.sapRef || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
      if (cleanSap && cleanSap !== '000000000' && cleanSap !== cleanT) {
        if (!txMap.has(cleanSap)) txMap.set(cleanSap, []);
        txMap.get(cleanSap)!.push(t);
      }
    });
    cachedTxOrderMap = txMap;

    const incomingMonth = result.pkMonth || getElSalvadorMonthStr();
    const incomingFileName = result.pkFileName || '';
    const incomingPkOrders = Array.isArray(result.pkOrders) ? result.pkOrders : [];
    const incomingIsFallback = incomingFileName.includes('Respaldo');
    const hasValidRealCacheForMonth =
      cachedPkOrders.length > 0 &&
      cachedPkMonth === incomingMonth &&
      Boolean(cachedPkFileName) &&
      !cachedPkFileName.includes('Respaldo');

    // Keep real current-month _pk cache if OneDrive is mid-overwrite (transient empty or fallback),
    // while allowing upgrades from fallback -> real _pk or rollovers to a new month.
    if (
      Array.isArray(result.pkOrders) &&
      (incomingPkOrders.length > 0 || !hasValidRealCacheForMonth) &&
      !(incomingIsFallback && hasValidRealCacheForMonth)
    ) {
      cachedPkOrders = incomingPkOrders;
      cachedPkFileName = incomingFileName;
      cachedPkMonth = incomingMonth;
      if (Array.isArray(result.pkRecords)) {
        const pkMap = new Map<string, { fechaImp?: string; horaImp?: string }>();
        result.pkRecords.forEach((rec: any) => {
          if (rec && rec.corr) {
            pkMap.set(String(rec.corr).trim(), {
              fechaImp: rec.fechaImp,
              horaImp: rec.horaImp,
            });
          }
        });
        cachedPkMap = pkMap;
      }
    }
    cachedWmsItrTrs = null;
    pkBadgeDirty = true;
  };

  const resolvePkInfo = (orderNumber: string, existingPo?: string): { po?: string; fechaImp?: string; horaImp?: string } => {
    const cleanOrd = String(orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
    const cleanExistingPo = existingPo ? String(existingPo).trim().replace(/\D/g, '').replace(/^0+/, '') : '';
    const liPo = (cachedLiOrderMap.get(cleanOrd) || [])[0]?.po;
    const resolvedPo = cleanExistingPo || (liPo ? String(liPo).trim().replace(/\D/g, '').replace(/^0+/, '') : '');
    const pkEntry = (resolvedPo ? cachedPkMap.get(resolvedPo) : undefined) || cachedPkMap.get(cleanOrd.replace(/^0+/, ''));
    return {
      po: resolvedPo || undefined,
      fechaImp: pkEntry?.fechaImp,
      horaImp: pkEntry?.horaImp,
    };
  };


  const getProductDesc = (code: string, fallback: string): string => {
    const clean = String(code || '').replace(/^0+/, '').toUpperCase();
    return cachedProductDescMap.get(clean) || fallback;
  };

  const performFolderSync = async (folderUrl?: string) => {
    if (syncPromise) return syncPromise;
    const url =
      folderUrl ||
      'https://1drv.ms/f/c/a97927f4218d75aa/IgCbdjPW2zZxQaUGss9bS2uwAcCLWIYQb6IgbAJmCI0lvZw?e=LmSKmD';
    syncPromise = (async () => {
      isSyncing = true;
      try {
        console.log('Iniciando resolveOneDriveFolderContext:', url);
        const result = await resolveOneDriveFolderContext(url);
        if (!result.prodOk && cachedSyncResult?.transactions) {
          const prevProd = cachedSyncResult.transactions.filter((t: any) => t.source === 'productividad');
          if (prevProd.length > 0) {
            const seen = new Set(
              (result.transactions || []).map(
                (tx: any) => `${tx.sapRef}|${tx.lisaRef}|${tx.productCode}|${tx.transactionType}|${tx.cantDelta}|${tx.ubicacion}|${tx.dateTime}`
              )
            );
            for (const tx of prevProd) {
              const key = `${tx.sapRef}|${tx.lisaRef}|${tx.productCode}|${tx.transactionType}|${tx.cantDelta}|${tx.ubicacion}|${tx.dateTime}`;
              if (!seen.has(key)) {
                result.transactions.push(tx);
                seen.add(key);
              }
            }
            result.prodCount = result.transactions.filter((t: any) => t.source === 'productividad').length;
            console.warn(`[OneDrive Sync] Productividad.xlsx no disponible en esta lectura; se conservaron ${prevProd.length} movimientos en vivo previos.`);
          }
        }
        cachedSyncResult = result;
        lastSyncError = null;
        rebuildIndexes(result);
        console.log(`Sincronización completada: ${result.liCount} órdenes _li (${cachedLiOrderMap.size} únicas), ${result.trCount} _tr + ${result.prodCount} productividad.`);
        return result;
      } catch (err: any) {
        lastSyncError = err?.message || 'Error al sincronizar con OneDrive';
        throw err;
      } finally {
        isSyncing = false;
        syncPromise = null;
      }
    })();
    return syncPromise;
  };

  // Status endpoint
  app.get('/api/onedrive/status', (_req, res) => {
    if (!cachedSyncResult) {
      return res.json({
        isSynced: false,
        isSyncing,
        liCount: 0,
        trCount: 0,
        prodCount: 0,
        filesFound: [],
        lastSync: null,
        lastSyncError,
      });
    }
    return res.json({
      isSynced: true,
      isSyncing,
      liCount: cachedSyncResult.liCount,
      trCount: cachedSyncResult.trCount + cachedSyncResult.prodCount,
      prodCount: cachedSyncResult.prodCount,
      filesFound: cachedSyncResult.filesFound,
      lastSync: cachedSyncResult.timestamp,
      lastSyncError,
    });
  });

  const getElSalvadorMonthStr = () => {
    const svNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/El_Salvador' }));
    return `${svNow.getFullYear()}${String(svNow.getMonth() + 1).padStart(2, '0')}`;
  };

  const computePkUnassigned = () => {
    const currentMonthStr = getElSalvadorMonthStr();

    // Set of orders currently active on the board (not completed)
    const activeBoardOrders = new Set(
      sharedCards
        .filter(c => c.status !== 'completed')
        .flatMap(c => {
          const ord = String(c.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
          const po = c.po ? String(c.po).replace(/\D/g, '').replace(/^0+/, '') : '';
          return [ord, po].filter(Boolean);
        })
    );

    const unassignedOrders: any[] = [];
    const seenOrderNumbers = new Set<string>();

    cachedPkOrders.forEach(ord => {
      const rawCorr = String(ord || '').trim();
      const cleanCorr = rawCorr.replace(/\D/g, '').replace(/^0+/, '');
      if (!cleanCorr) return;

      // Match in _li: CORR. in _pk is the PO in _li
      let liRows = cachedLiPoMap.get(cleanCorr);
      if (!liRows || liRows.length === 0) {
        const norm9 = rawCorr.replace(/\D/g, '').slice(-9).padStart(9, '0');
        liRows = cachedLiOrderMap.get(norm9);
      }

      if (!liRows || liRows.length === 0) return;

      const firstRow = liRows[0];
      const realOrderNum = String(firstRow.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
      if (!realOrderNum || realOrderNum === '000000000') return;

      if (seenOrderNumbers.has(realOrderNum)) return;
      if (activeBoardOrders.has(realOrderNum) || activeBoardOrders.has(cleanCorr)) return;

      const stRows = liRows.filter(r => isSTLocation(r.bodegaCode));
      if (stRows.length === 0) return;

      const txs = [
        ...(cachedTxOrderMap.get(realOrderNum) || []),
        ...(cleanCorr !== realOrderNum ? (cachedTxOrderMap.get(cleanCorr) || []) : []),
      ];
      const stTxs = txs.filter(t => isSTLocation(t.bodega));

      // Evaluate completion per ST line rather than discarding the entire order on a single DL,
      // so partially dispatched orders with remaining ST lines stay visible in Pending to Assign.
      let allItemsFinished = true;
      let anyItemPicked = false;
      let finishedItemsCount = 0;
      let piEmployee: string | undefined = undefined;

      const itemsWithProgress = stRows.map((r, idx) => {
        const rProdClean = String(r.productCode || '').replace(/^0+/, '').toUpperCase();
        const prodTxs = stTxs.filter(t => {
          const tProdClean = String(t.productCode || '').replace(/^0+/, '').toUpperCase();
          return tCodeMatch(tProdClean, rProdClean);
        });

        let pickedTotal = 0;
        let deliveredTotal = 0;
        prodTxs.forEach(t => {
          const txType = String(t.transactionType || '').toUpperCase();
          if (t.cantDelta < 0 && (txType === 'PI' || txType === 'PIREQ' || txType === 'PIPROD')) {
            pickedTotal += Math.abs(t.cantDelta);
            if (!piEmployee && t.employeeName) {
              piEmployee = t.employeeName;
            }
          } else if (t.cantDelta < 0 && (txType === 'DL' || txType === 'REQDEL' || txType === 'TRPROD')) {
            deliveredTotal += Math.abs(t.cantDelta);
            if (!piEmployee && t.employeeName) {
              piEmployee = t.employeeName;
            }
          }
        });

        const req = r.requestedQty || 1;
        const shippedInLi = typeof r.pendingQty === 'number' && r.pendingQty <= 0;
        const isItemDone =
          shippedInLi ||
          (req > 0 && (pickedTotal >= req || deliveredTotal >= req));

        const effectivePicked = Math.max(pickedTotal, deliveredTotal, shippedInLi ? req : 0);

        if (isItemDone) {
          finishedItemsCount++;
          anyItemPicked = true;
        } else {
          allItemsFinished = false;
          if (effectivePicked > 0 || (typeof r.shippedQty === 'number' && r.shippedQty > 0)) {
            anyItemPicked = true;
          }
        }

        return {
          id: `pk_item_${realOrderNum}_${idx}`,
          productCode: r.productCode,
          description: r.description,
          requestedQty: req,
          pickedQty: effectivePicked,
          bodegaCode: r.bodegaCode,
          isFinished: isItemDone,
        };
      });

      if (stRows.length > 0 && allItemsFinished) {
        return;
      }

      const pendingItems = itemsWithProgress.filter(it => !it.isFinished);

      seenOrderNumbers.add(realOrderNum);

      const pkEntry = cachedPkMap.get(cleanCorr);

      unassignedOrders.push({
        orderNumber: realOrderNum,
        po: cleanCorr,
        type: 'OV',
        client: firstRow.client || `CLIENTE ORDEN ${realOrderNum}`,
        bodegaCode: (pendingItems[0] || stRows[0]).bodegaCode || '600',
        fechaImp: pkEntry?.fechaImp,
        horaImp: pkEntry?.horaImp,
        wmsStatus: anyItemPicked ? 'parcial' : 'sin_iniciar',
        pickedEmployeeName: piEmployee || undefined,
        finishedItemsCount,
        totalItemsCount: stRows.length,
        items: pendingItems,
      });
    });

    const result = {
      success: true,
      currentMonth: cachedPkMonth || currentMonthStr,
      fileName: cachedPkFileName || '',
      missingPkFile: !cachedPkFileName && cachedPkOrders.length === 0,
      totalPkOrders: cachedPkOrders.length,
      unassignedCount: unassignedOrders.length,
      unassignedOrders,
    };
    cachedPkUnassignedResult = result;
    pkBadgeDirty = false;
    return result;
  };

  const tCodeMatch = (a: string, b: string) => a === b;

  // Endpoint to get unassigned ST orders for the current month's _pk file
  app.get('/api/onedrive/pk-unassigned', async (req, res) => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const currentMonthStr = getElSalvadorMonthStr();
    const lastSyncAgeMs = cachedSyncResult?.timestamp
      ? Date.now() - new Date(cachedSyncResult.timestamp).getTime()
      : Infinity;
    const shouldResyncForFallback = cachedPkFileName.includes('Respaldo') && lastSyncAgeMs > 120000;

    if (
      forceRefresh ||
      !cachedSyncResult ||
      cachedLiOrderMap.size === 0 ||
      cachedPkOrders.length === 0 ||
      cachedPkMonth !== currentMonthStr ||
      shouldResyncForFallback
    ) {
      try {
        await performFolderSync();
      } catch (err: any) {
        console.warn('[pk-unassigned] Auto-sync failed:', err.message);
      }
    }
    const result = computePkUnassigned();
    return res.json(result);
  });

  app.post('/api/onedrive/pk-orders', (req, res) => {
    const { pkOrders, pkRecords, fileName, month } = req.body || {};
    if (Array.isArray(pkOrders)) {
      cachedPkOrders = pkOrders;
      cachedPkFileName = fileName || 'Manual_pk';
      cachedPkMonth = month || getElSalvadorMonthStr();
    }
    if (Array.isArray(pkRecords)) {
      const pkMap = new Map<string, { fechaImp?: string; horaImp?: string }>();
      pkRecords.forEach((rec: any) => {
        if (rec && rec.corr) {
          pkMap.set(String(rec.corr).trim(), {
            fechaImp: rec.fechaImp,
            horaImp: rec.horaImp,
          });
        }
      });
      cachedPkMap = pkMap;
    }
    pkBadgeDirty = true;
    return res.json({ success: true, count: cachedPkOrders.length });
  });

  // Fast O(1) order lookup endpoint from indexed OneDrive cache (supports Order # and PO)
  app.get('/api/onedrive/order/:orderNumber', async (req, res) => {
    const targetOrder = String(req.params.orderNumber).trim();
    if (!cachedSyncResult || cachedLiOrderMap.size === 0) {
      try {
        await performFolderSync();
      } catch (err: any) {
        console.warn('[order lookup] Auto-sync failed:', err.message);
      }
    }
    if (!cachedSyncResult) {
      return res.status(404).json({ success: false, message: 'OneDrive aún no sincronizado en servidor.' });
    }

    const cleanTarget = targetOrder.replace(/\D/g, '').slice(-9).padStart(9, '0');
    const cleanPo = targetOrder.replace(/\D/g, '').replace(/^0+/, '');

    // Check by 9-digit order number OR by PO
    let matches = cachedLiOrderMap.get(cleanTarget);
    if (!matches || matches.length === 0) {
      matches = cachedLiPoMap.get(cleanPo) || [];
    }

    const effectiveOrderNum = matches.length > 0 ? matches[0].orderNumber : cleanTarget;
    const txMatches = [
      ...(cachedTxOrderMap.get(effectiveOrderNum) || []),
      ...(cleanPo && cleanPo !== effectiveOrderNum ? (cachedTxOrderMap.get(cleanPo) || []) : []),
    ];

    if (matches.length > 0) {
      const pkInfo = resolvePkInfo(matches[0].orderNumber, matches[0].po || cleanPo);
      return res.json({
        success: true,
        orderNumber: matches[0].orderNumber,
        po: pkInfo.po || matches[0].po || cleanPo,
        fechaImp: pkInfo.fechaImp,
        horaImp: pkInfo.horaImp,
        client: matches[0].client,
        items: matches,
        transactions: txMatches,
      });
    }

    // If not found in _li, check if found in transactions from location ST with valid prefix (ITR, SO, WO)
    const validStTxs = txMatches.filter((t: any) => {
      if (!isSTLocation(t.bodega)) return false;
      const sap = String(t.sapRef || '').trim().toUpperCase();
      const txType = String(t.transactionType || '').trim().toUpperCase();
      const isTR = sap.includes('ITR') && (txType === 'PIREQ' || txType === 'REQDEL');
      const isOV = sap.includes('SO') && (txType === 'PI' || txType === 'DL');
      const isOF = sap.includes('WO') && (txType === 'PIPROD' || txType === 'TRPROD');
      return isTR || isOV || isOF;
    });

    if (validStTxs.length > 0) {
      const prodMap = new Map<string, any>();
      validStTxs.forEach((t: any) => {
        const rawCode = String(t.productCode || '').trim();
        const code = /^\d+$/.test(rawCode) && rawCode.length < 10 ? rawCode.padStart(10, '0') : rawCode;
        if (!code) return;
        const delta = typeof t.cantDelta === 'number' ? t.cantDelta : parseFloat(String(t.cantDelta).replace(',', '.')) || 0;
        const realDesc = getProductDesc(code, `PRODUCTO ${code} (${t.uom || 'UND'}) - ${t.bodega || 'ST'}`);
        if (delta < 0) {
          const qty = Math.abs(delta);
          const existing = prodMap.get(code);
          if (existing) {
            existing.requestedQty += qty;
          } else {
            prodMap.set(code, {
              orderNumber: cleanTarget,
              client: `TRASLADO BODEGA ST (${t.bodega || '600'})`,
              productCode: code,
              description: realDesc,
              requestedQty: qty,
              bodegaCode: t.bodega || '600',
            });
          }
        }
      });

      if (prodMap.size === 0) {
        validStTxs.forEach((t: any) => {
          const rawCode = String(t.productCode || '').trim();
          const code = /^\d+$/.test(rawCode) && rawCode.length < 10 ? rawCode.padStart(10, '0') : rawCode;
          if (!code) return;
          const qty = Math.abs(t.cantDelta) || t.finalQty || 1;
          const realDesc = getProductDesc(code, `PRODUCTO ${code} (${t.uom || 'UND'}) - ${t.bodega || 'ST'}`);
          const existing = prodMap.get(code);
          if (!existing) {
            prodMap.set(code, {
              orderNumber: cleanTarget,
              client: `TRASLADO BODEGA ST (${t.bodega || '600'})`,
              productCode: code,
              description: realDesc,
              requestedQty: qty,
              bodegaCode: t.bodega || '600',
            });
          }
        });
      }

      const derivedItems = Array.from(prodMap.values());
      const firstClient = `TRASLADO BODEGA ST (${validStTxs[0]?.bodega || '600'})`;

      return res.json({
        success: true,
        orderNumber: targetOrder,
        client: firstClient,
        items: derivedItems,
        transactions: validStTxs,
      });
    }

    return res.status(404).json({ success: false, message: `Orden #${targetOrder} no encontrada en _li ni en transacciones WMS de ubicación ST.` });
  });

  // Shared multi-device board state in server memory & ephemeral container tmpdir (never reads stale repo .cache)
  const boardCacheFile = path.join(os.tmpdir(), 'tablero_st_board_state.json');
  let sharedCards: any[] = [];
  let sharedAudits: any[] = [];
  let unassignedTrs: any[] = [];
  let boardClearEpoch = 1;
  let hasHydratedFromCloud = false;
  let dynamicServerUsers: any[] = [];

  const loadBoardFromDisk = () => {
    try {
      if (fs.existsSync(boardCacheFile)) {
        const raw = fs.readFileSync(boardCacheFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.cards)) sharedCards = parsed.cards;
        if (Array.isArray(parsed.audits)) sharedAudits = parsed.audits;
        if (Array.isArray(parsed.unassignedTrs)) unassignedTrs = parsed.unassignedTrs;
        if (typeof parsed.boardClearEpoch === 'number') boardClearEpoch = parsed.boardClearEpoch;
      }
    } catch (e) {
      console.warn('Could not load board cache:', e);
    }
  };

  const saveBoardToDisk = () => {
    try {
      const dir = path.dirname(boardCacheFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        boardCacheFile,
        JSON.stringify({ cards: sharedCards, audits: sharedAudits, unassignedTrs, boardClearEpoch }),
        'utf8'
      );
    } catch (e) {
      console.warn('Could not save board cache:', e);
    }
  };

  loadBoardFromDisk();

  // Dynamic board: starts with loaded cards from disk (or empty board ready for CSV upload / new cards)
  if (!sharedCards) {
    sharedCards = [];
  }

  const reconcileCardsWithOneDrive = (persist = true) => {
    if (!cachedSyncResult || !cachedSyncResult.transactions || sharedCards.length === 0) return;

    sharedCards.forEach((card: any) => {
      const cleanTarget = String(card.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');

      // Attach PO, FECHA IMP & HORA IMP from _li and _pk automatically
      const pkInfo = resolvePkInfo(cleanTarget, card.po);
      if (pkInfo.po && !card.po) {
        card.po = pkInfo.po;
      }
      if (pkInfo.fechaImp) {
        card.fechaImp = pkInfo.fechaImp;
      }
      if (pkInfo.horaImp) {
        card.horaImp = pkInfo.horaImp;
      }

      // Strict filter:
      // 1. Only transactions in location ST
      // 2. Order number matches
      // 3. SAP prefix: OV -> SO, TR -> ITR, OF -> WO
      // 4. Transaction type:
      //    OV -> PI / DL
      //    TR -> PIREQ / REQDEL
      //    OF -> PIPROD / TRPROD
      const candidates = cachedTxOrderMap.get(cleanTarget) || [];
      const orderTxs = candidates.filter((t: any) => {
        if (!isSTLocation(t.bodega)) return false;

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

      // Synchronize items with real WMS transactions:
      if (orderTxs.length > 0) {
        orderTxs.forEach((t: any) => {
          const rawCode = String(t.productCode || '').trim();
          const code = /^\d+$/.test(rawCode) && rawCode.length < 10 ? rawCode.padStart(10, '0') : rawCode;
          if (!code) return;
          const delta = typeof t.cantDelta === 'number' ? t.cantDelta : parseFloat(String(t.cantDelta).replace(',', '.')) || 0;
          const realDesc = getProductDesc(code, `PRODUCTO ${code} (${t.uom || 'UND'}) - ${t.bodega || 'ST'}`);
          if (delta < 0) {
            const qty = Math.abs(delta);
            const existingItem = card.items.find((it: any) => {
              const itCode = String(it.productCode || '').replace(/^0+/, '').toUpperCase();
              const cCode = code.replace(/^0+/, '').toUpperCase();
              return itCode === cCode;
            });
            if (existingItem) {
              existingItem.requestedQty = Math.max(existingItem.requestedQty, qty);
              if (!existingItem.description || existingItem.description.startsWith('PRODUCTO ') || existingItem.description.includes('ITEM')) {
                existingItem.description = realDesc;
              }
            } else {
              card.items.push({
                id: `item_${cleanTarget}_${code}`,
                productCode: code,
                description: realDesc,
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

        // Also update descriptions for any existing items on the card
        card.items.forEach((it: any) => {
          if (!it.description || it.description.startsWith('PRODUCTO ') || it.description.includes('ITEM')) {
            it.description = getProductDesc(it.productCode, it.description);
          }
        });

        // Remove placeholder items if real products exist
        if (card.items.length > 1) {
          card.items = card.items.filter((it: any) => !it.productCode.includes('ITEM'));
        }
      }

      // Calculate picking & dispatch progress for each item
      card.items.forEach((item: any) => {
        const itemCodeClean = String(item.productCode || '').replace(/^0+/, '').toUpperCase();
        const prodTxs = orderTxs.filter((t: any) => {
          const tCodeClean = String(t.productCode || '').replace(/^0+/, '').toUpperCase();
          return tCodeClean === itemCodeClean || t.productCode === item.productCode;
        });

        let pickedTotal = 0;
        let dispatchedTotal = 0;

        if (card.type === 'OV') {
          // OV: ONLY PI (cantDelta < 0) for picking, ONLY DL (cantDelta < 0) for dispatch
          prodTxs.forEach((t: any) => {
            if (t.transactionType === 'PI' && t.cantDelta < 0) {
              pickedTotal += Math.abs(t.cantDelta);
            }
            if (t.transactionType === 'DL' && t.cantDelta < 0) {
              dispatchedTotal += Math.abs(t.cantDelta);
            }
          });
        } else if (card.type === 'TR') {
          // TR: ONLY PIREQ (cantDelta < 0) for picking, ONLY REQDEL (cantDelta < 0) for dispatch
          prodTxs.forEach((t: any) => {
            if (t.transactionType === 'PIREQ' && t.cantDelta < 0) {
              pickedTotal += Math.abs(t.cantDelta);
            }
            if (t.transactionType === 'REQDEL' && t.cantDelta < 0) {
              dispatchedTotal += Math.abs(t.cantDelta);
            }
          });
        } else if (card.type === 'OF') {
          // OF: ONLY PIPROD (cantDelta < 0) for picking, ONLY TRPROD (cantDelta < 0) for dispatch
          prodTxs.forEach((t: any) => {
            if (t.transactionType === 'PIPROD' && t.cantDelta < 0) {
              pickedTotal += Math.abs(t.cantDelta);
            }
            if (t.transactionType === 'TRPROD' && t.cantDelta < 0) {
              dispatchedTotal += Math.abs(t.cantDelta);
            }
          });
        }

        item.pickedQty = pickedTotal;
        item.dispatchedQty = dispatchedTotal;
        item.isFinished = item.requestedQty > 0 && pickedTotal >= item.requestedQty;
        item.isDispatched = item.requestedQty > 0 && dispatchedTotal >= item.requestedQty;
      });

      // Update card pickers from employee in transactions ONLY if card has no assigned pickers
      if (orderTxs.length > 0 && (!card.assignedPickerIds || card.assignedPickerIds.length === 0)) {
        const empName = String(orderTxs[0].employeeName || '').toLowerCase();
        if (empName.includes('hugo')) {
          card.assignedPickerIds = ['picker_hugo'];
        } else if (empName.includes('miguel')) {
          card.assignedPickerIds = ['picker_miguel'];
        } else if (empName.includes('ricardo')) {
          card.assignedPickerIds = ['picker_ricardo'];
        }
      }

      // Track unique product codes & WMS picker names + milestones for TR cards
      if (card.type === 'TR') {
        const pickedUniqueCodes = new Set<string>();
        const dispatchedUniqueCodes = new Set<string>();
        const wmsPickers = new Set<string>();
        let earliestPick: string | undefined = card.wmsFirstPickAt;
        let latestDispatch: string | undefined = undefined;

        orderTxs.forEach((t: any) => {
          const txType = String(t.transactionType || '').trim().toUpperCase();
          const delta = typeof t.cantDelta === 'number' ? t.cantDelta : parseFloat(String(t.cantDelta).replace(',', '.')) || 0;
          const prodClean = String(t.productCode || '').replace(/^0+/, '').toUpperCase();
          if (delta < 0 && txType === 'PIREQ') {
            if (prodClean) pickedUniqueCodes.add(prodClean);
            if (t.employeeName) wmsPickers.add(String(t.employeeName).trim());
            if (t.dateTime && (!earliestPick || String(t.dateTime) < String(earliestPick))) {
              earliestPick = String(t.dateTime);
            }
          }
          if (delta < 0 && txType === 'REQDEL') {
            if (prodClean) dispatchedUniqueCodes.add(prodClean);
            if (t.employeeName) wmsPickers.add(String(t.employeeName).trim());
            if (t.dateTime && (!latestDispatch || String(t.dateTime) > String(latestDispatch))) {
              latestDispatch = String(t.dateTime);
            }
          }
        });

        card.pickedUniqueCount = pickedUniqueCodes.size;
        card.dispatchedUniqueCount = dispatchedUniqueCodes.size;
        card.wmsPickerNames = Array.from(wmsPickers);
        if (earliestPick) card.wmsFirstPickAt = earliestPick;

        // Status rules for manual TR cards (with unique code counting & "?" safeguard)
        if (card.isManualTr) {
          const expected = typeof card.expectedLines === 'number' && card.expectedLines > 0 ? card.expectedLines : undefined;

          if (card.manualStatusLock === 'completed') {
            card.status = 'completed';
            if (!card.completedAt) card.completedAt = latestDispatch || new Date().toISOString();
          } else if (expected !== undefined) {
            if (dispatchedUniqueCodes.size >= expected) {
              card.status = 'completed';
              if (!card.pickedCompletedAt) card.pickedCompletedAt = earliestPick || new Date().toISOString();
              if (!card.completedAt) card.completedAt = latestDispatch || new Date().toISOString();
            } else if (card.manualStatusLock === 'despacho' || pickedUniqueCodes.size >= expected) {
              card.status = 'despacho';
              if (!card.pickedCompletedAt) card.pickedCompletedAt = new Date().toISOString();
            } else {
              card.status = 'picking';
            }
          } else {
            // expectedLines is "?" (undefined): NEVER auto-advance or auto-close!
            if (card.manualStatusLock === 'despacho') {
              card.status = 'despacho';
              if (!card.pickedCompletedAt) card.pickedCompletedAt = new Date().toISOString();
            } else {
              card.status = 'picking';
            }
          }
          return;
        }
      }

      // Check card completion / status (OV, OF, legacy TR)
      const allDispatched = card.items.length > 0 && card.items.every((it: any) => it.isDispatched || (it.dispatchedQty || 0) >= it.requestedQty);
      const allPicked = card.items.length > 0 && card.items.every((it: any) => it.isFinished || (it.pickedQty || 0) >= it.requestedQty);

      if (allDispatched) {
        card.status = 'completed';
        if (!card.completedAt) card.completedAt = new Date().toISOString();
      } else if (allPicked) {
        card.status = 'despacho';
        if (!card.pickedCompletedAt) card.pickedCompletedAt = new Date().toISOString();
      } else {
        card.status = 'picking';
      }
    });

    // Deduplicate sharedCards by order number + type
    const cardMap = new Map<string, any>();
    sharedCards.forEach((c: any) => {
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
    sharedCards = Array.from(cardMap.values());

    if (persist) {
      saveBoardToDisk();
    }
  };

  app.get('/api/board/state', (_req, res) => {
    reconcileCardsWithOneDrive(false);
    return res.json({
      success: true,
      cards: sharedCards,
      audits: sharedAudits,
      unassignedTrs,
      clearEpoch: boardClearEpoch,
      hydratedFromCloud: hasHydratedFromCloud,
    });
  });

  app.post('/api/board/hydrate', (req, res) => {
    const incomingCards: any[] = Array.isArray(req.body?.cards) ? req.body.cards : [];
    const incomingTrs: any[] = Array.isArray(req.body?.unassignedTrs) ? req.body.unassignedTrs : [];
    const incomingUsers: any[] = Array.isArray(req.body?.customUsers) ? req.body.customUsers : [];

    if (incomingUsers.length > 0) {
      dynamicServerUsers = incomingUsers;
    }

    let restoredFromCloud = false;
    if (!hasHydratedFromCloud && boardClearEpoch === 1) {
      if (incomingCards.length > 0) {
        const existingCardKeys = new Set(
          sharedCards.map((c: any) => `${c.type}_${String(c.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0')}`)
        );
        incomingCards.forEach((c: any) => {
          const key = `${c.type}_${String(c.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0')}`;
          if (!existingCardKeys.has(key)) {
            sharedCards.push(c);
            existingCardKeys.add(key);
            restoredFromCloud = true;
          }
        });
      }
      if (incomingTrs.length > 0) {
        const existingTrOrders = new Set(
          unassignedTrs.map((t: any) => String(t.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0'))
        );
        incomingTrs.forEach((t: any) => {
          const ord = String(t.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
          if (!existingTrOrders.has(ord)) {
            unassignedTrs.push(t);
            existingTrOrders.add(ord);
            restoredFromCloud = true;
          }
        });
      }
    } else if (incomingCards.length > 0) {
      // Server already has live state: only append completed TR history missing from RAM
      const existingKeys = new Set(
        sharedCards.map((c: any) => `${c.type}_${String(c.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0')}`)
      );
      incomingCards.forEach((c: any) => {
        if (c.type === 'TR' && c.status === 'completed') {
          const key = `TR_${String(c.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0')}`;
          if (!existingKeys.has(key)) {
            sharedCards.push(c);
            existingKeys.add(key);
            restoredFromCloud = true;
          }
        }
      });
    }

    hasHydratedFromCloud = true;
    reconcileCardsWithOneDrive();
    pkBadgeDirty = true;
    saveBoardToDisk();

    return res.json({
      success: true,
      restoredFromCloud,
      cards: sharedCards,
      unassignedTrs,
      clearEpoch: boardClearEpoch,
    });
  });

  // Lightweight cached badge counts for navbar/subheader buttons
  app.get('/api/board/badges', (_req, res) => {
    let pkCount = cachedPkOrders.length === 0 ? 0 : (cachedPkUnassignedResult?.unassignedCount ?? 0);
    if (pkBadgeDirty && cachedSyncResult && cachedPkOrders.length > 0) {
      try {
        pkCount = computePkUnassigned().unassignedCount;
      } catch {
        pkCount = cachedPkUnassignedResult?.unassignedCount ?? 0;
      }
    } else if (cachedPkOrders.length === 0) {
      pkCount = 0;
    }
    return res.json({
      success: true,
      pkUnassignedCount: pkCount,
      trUnassignedCount: unassignedTrs.length,
      isSynced: Boolean(cachedSyncResult),
    });
  });

  app.post('/api/board/state', (req, res) => {
    const clientEpoch = typeof req.body?.clearEpoch === 'number' ? req.body.clearEpoch : 0;
    const isExplicitMutation = req.body?.source === 'mutation';

    // Reject stale localStorage pushes from before a board clear or unprompted client startups
    if (!isExplicitMutation || (clientEpoch > 0 && clientEpoch < boardClearEpoch)) {
      reconcileCardsWithOneDrive();
      return res.json({
        success: true,
        ignoredStalePush: true,
        cards: sharedCards,
        audits: sharedAudits,
        unassignedTrs,
        clearEpoch: boardClearEpoch,
      });
    }

    if (Array.isArray(req.body?.cards)) {
      if (req.body.cards.length > 0 || sharedCards.length === 0) {
        sharedCards = req.body.cards;
      }
    }
    if (Array.isArray(req.body?.audits)) {
      sharedAudits = req.body.audits;
    }
    hasHydratedFromCloud = true;
    reconcileCardsWithOneDrive();
    pkBadgeDirty = true;
    saveBoardToDisk();
    return res.json({
      success: true,
      cards: sharedCards,
      audits: sharedAudits,
      unassignedTrs,
      clearEpoch: boardClearEpoch,
    });
  });

  app.post('/api/board/clear', (_req, res) => {
    sharedCards = [];
    sharedAudits = [];
    boardClearEpoch = Date.now();
    hasHydratedFromCloud = true;
    pkBadgeDirty = true;
    saveBoardToDisk();
    return res.json({
      success: true,
      clearEpoch: boardClearEpoch,
      message: 'Tablero vaciado con éxito en el servidor.',
    });
  });

  app.delete('/api/board/card/:cardId', (req, res) => {
    const before = sharedCards.length;
    sharedCards = sharedCards.filter((c: any) => c.id !== req.params.cardId);
    if (sharedCards.length !== before) {
      pkBadgeDirty = true;
      saveBoardToDisk();
    }
    return res.json({ success: true, totalBoardCards: sharedCards.length, cards: sharedCards });
  });

  // =========================
  // Manual TR Management & Executive Summary APIs
  // =========================
  const parseExpectedLines = (val: any): number | undefined => {
    if (val === undefined || val === null || String(val).trim() === '') return undefined;
    const n = parseInt(String(val), 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };

  const normalizeWmsDateTime = (val?: any): string | undefined => {
    if (val === undefined || val === null) return undefined;
    const str = String(val).trim();
    if (!str) return undefined;
    // Detect Excel serial date number (e.g., 46368.4909837963)
    if (/^\d{5}(\.\d+)?$/.test(str)) {
      const serial = parseFloat(str);
      if (Number.isFinite(serial) && serial > 20000 && serial < 80000) {
        const utcMs = Math.round((serial - 25569) * 86400 * 1000);
        const dt = new Date(utcMs);
        if (!isNaN(dt.getTime())) {
          const yyyy = dt.getUTCFullYear();
          const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
          const dd = String(dt.getUTCDate()).padStart(2, '0');
          const hh = String(dt.getUTCHours()).padStart(2, '0');
          const min = String(dt.getUTCMinutes()).padStart(2, '0');
          const ss = String(dt.getUTCSeconds()).padStart(2, '0');
          return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
        }
      }
    }
    return str;
  };

  const getCachedWmsItrTrs = (): any[] => {
    if (cachedWmsItrTrs !== null) return cachedWmsItrTrs;
    const allTrs: any[] = [];
    cachedTxOrderMap.forEach((txs, ordKey) => {
      if (!ordKey || ordKey === '000000000') return;
      const itrTxs = (txs || []).filter((t: any) => {
        if (!isSTLocation(t.bodega)) return false;
        const sap = String(t.sapRef || '').trim().toUpperCase();
        const txType = String(t.transactionType || '').trim().toUpperCase();
        return sap.includes('ITR') && (txType === 'PIREQ' || txType === 'REQDEL');
      });
      if (itrTxs.length === 0) return;

      const pickedCodes = new Set<string>();
      const dispatchedCodes = new Set<string>();
      const pickers = new Set<string>();
      const bodegas = new Set<string>();
      let firstPickAt: string | undefined;
      let lastPickAt: string | undefined;
      let lastDispatchAt: string | undefined;

      itrTxs.forEach((t: any) => {
        const txType = String(t.transactionType || '').trim().toUpperCase();
        const delta = typeof t.cantDelta === 'number' ? t.cantDelta : parseFloat(String(t.cantDelta).replace(',', '.')) || 0;
        const prodClean = String(t.productCode || '').replace(/^0+/, '').toUpperCase();
        if (t.bodega) bodegas.add(String(t.bodega).trim());
        if (t.employeeName) pickers.add(String(t.employeeName).trim());
        const dt = normalizeWmsDateTime(t.dateTime);

        if (delta < 0 && txType === 'PIREQ') {
          if (prodClean) pickedCodes.add(prodClean);
          if (dt && (!firstPickAt || dt < firstPickAt)) firstPickAt = dt;
          if (dt && (!lastPickAt || dt > lastPickAt)) lastPickAt = dt;
        }
        if (delta < 0 && txType === 'REQDEL') {
          if (prodClean) dispatchedCodes.add(prodClean);
          if (dt && (!lastDispatchAt || dt > lastDispatchAt)) lastDispatchAt = dt;
        }
      });

      if (pickedCodes.size === 0 && dispatchedCodes.size === 0) return;

      const isDispatched = dispatchedCodes.size > 0 && dispatchedCodes.size >= pickedCodes.size;
      allTrs.push({
        orderNumber: ordKey,
        status: isDispatched ? 'despachado' : 'sin_despachar',
        pickedUniqueCount: pickedCodes.size,
        dispatchedUniqueCount: dispatchedCodes.size,
        pickerNames: Array.from(pickers),
        firstPickAt,
        lastPickAt,
        lastDispatchAt,
        bodegas: Array.from(bodegas),
      });
    });

    allTrs.sort((a, b) =>
      String(b.lastDispatchAt || b.lastPickAt || '').localeCompare(String(a.lastDispatchAt || a.lastPickAt || ''))
    );
    cachedWmsItrTrs = allTrs;
    return allTrs;
  };

  app.get('/api/tr/overview', (_req, res) => {
    try {
      reconcileCardsWithOneDrive(false);

      const knownTrNumbers = new Set<string>();
      unassignedTrs.forEach((tr: any) => {
        knownTrNumbers.add(String(tr.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0'));
      });

      const boardTrs = sharedCards
        .filter((c: any) => c.type === 'TR')
        .map((c: any) => {
          const cleanOrd = String(c.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
          knownTrNumbers.add(cleanOrd);
          return {
            ...c,
            wmsFirstPickAt: normalizeWmsDateTime(c.wmsFirstPickAt),
          };
        });

      const wmsOnlyTrs = getCachedWmsItrTrs().filter(w => !knownTrNumbers.has(w.orderNumber));

      const enProceso = boardTrs.filter((c: any) => c.status === 'picking').length;
      const sinDespachar = boardTrs.filter((c: any) => c.status === 'despacho').length;
      const despachados = boardTrs.filter((c: any) => c.status === 'completed').length;
      const wmsSinDespachar = wmsOnlyTrs.filter(w => w.status === 'sin_despachar').length;
      const wmsDespachados = wmsOnlyTrs.filter(w => w.status === 'despachado').length;

      return res.json({
        success: true,
        unassignedTrs,
        boardTrs,
        wmsOnlyTrs,
        counts: {
          sinAsignar: unassignedTrs.length,
          enProceso,
          sinDespachar,
          despachados,
          wmsOnlyTotal: wmsOnlyTrs.length,
          wmsSinDespachar,
          wmsDespachados,
        },
      });
    } catch (err: any) {
      console.error('Error in /api/tr/overview:', err);
      return res.status(500).json({
        success: false,
        message: err?.message || 'Error interno al consultar traslados.',
      });
    }
  });

  app.post('/api/tr/create', (req, res) => {
    const cleanOrd = String(req.body?.orderNumber || '').replace(/\D/g, '').slice(0, 9);
    if (cleanOrd.length !== 9) {
      return res.status(400).json({ success: false, message: 'El número de traslado debe tener exactamente 9 dígitos.' });
    }
    const note = String(req.body?.note || '').trim();
    const expectedLines = parseExpectedLines(req.body?.expectedLines);
    const createdBy = String(req.body?.createdBy || 'Master').trim();

    const dupQueue = unassignedTrs.find((t: any) => t.orderNumber === cleanOrd);
    if (dupQueue) {
      return res.status(409).json({ success: false, message: `El TR #${cleanOrd} ya está en la cola Sin asignar.` });
    }
    const dupBoard = sharedCards.find((c: any) => c.type === 'TR' && c.orderNumber === cleanOrd && c.status !== 'completed');
    if (dupBoard) {
      return res.status(409).json({ success: false, message: `El TR #${cleanOrd} ya está activo en el tablero.` });
    }

    const now = new Date().toISOString();
    const item = {
      id: `trq_${Date.now()}_${cleanOrd}`,
      orderNumber: cleanOrd,
      note: note || 'TRASLADO BODEGA ST',
      expectedLines,
      labels: ['traslado'],
      createdAt: now,
      createdBy,
      updatedAt: now,
    };
    unassignedTrs.unshift(item);
    hasHydratedFromCloud = true;
    saveBoardToDisk();
    return res.json({ success: true, item, unassignedCount: unassignedTrs.length });
  });

  app.patch('/api/tr/:id', (req, res) => {
    const target = unassignedTrs.find((t: any) => t.id === req.params.id);
    if (!target) {
      return res.status(404).json({ success: false, message: 'Traslado no encontrado en cola.' });
    }
    if (req.body?.note !== undefined) {
      target.note = String(req.body.note).trim() || 'TRASLADO BODEGA ST';
    }
    if ('expectedLines' in (req.body || {})) {
      target.expectedLines = parseExpectedLines(req.body.expectedLines);
    }
    target.updatedAt = new Date().toISOString();
    saveBoardToDisk();
    return res.json({ success: true, item: target });
  });

  app.delete('/api/tr/:id', (req, res) => {
    const idx = unassignedTrs.findIndex((t: any) => t.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ success: false, message: 'Traslado no encontrado en cola.' });
    }
    unassignedTrs.splice(idx, 1);
    saveBoardToDisk();
    return res.json({ success: true, unassignedCount: unassignedTrs.length });
  });

  app.post('/api/tr/:id/assign', (req, res) => {
    const idx = unassignedTrs.findIndex((t: any) => t.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ success: false, message: 'Traslado no encontrado en cola.' });
    }
    const pickerIds: string[] = Array.isArray(req.body?.pickerIds)
      ? req.body.pickerIds.filter((id: any) => typeof id === 'string' && id.trim())
      : [];
    if (pickerIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Debe seleccionar al menos un pickeador.' });
    }

    const [trItem] = unassignedTrs.splice(idx, 1);
    const now = new Date().toISOString();

    const newCard = {
      id: `card_${Date.now()}_${trItem.orderNumber}`,
      type: 'TR',
      orderNumber: trItem.orderNumber,
      client: trItem.note || 'TRASLADO BODEGA ST',
      note: trItem.note || 'TRASLADO BODEGA ST',
      expectedLines: trItem.expectedLines,
      pickedUniqueCount: 0,
      dispatchedUniqueCount: 0,
      wmsPickerNames: [],
      isManualTr: true,
      createdBy: trItem.createdBy,
      createdAt: trItem.createdAt,
      assignedAt: now,
      updatedAt: now,
      assignedPickerIds: pickerIds,
      labels: Array.isArray(trItem.labels) && trItem.labels.includes('traslado')
        ? trItem.labels
        : ['traslado', ...(trItem.labels || [])],
      isMulti: false,
      status: 'picking',
      items: [],
    };

    sharedCards = [...sharedCards.filter((c: any) => !(c.type === 'TR' && c.orderNumber === trItem.orderNumber)), newCard];
    hasHydratedFromCloud = true;
    reconcileCardsWithOneDrive(false);
    pkBadgeDirty = true;
    saveBoardToDisk();

    return res.json({ success: true, card: newCard, unassignedCount: unassignedTrs.length });
  });

  app.post('/api/tr/card/:cardId/update', (req, res) => {
    const card = sharedCards.find((c: any) => c.id === req.params.cardId);
    if (!card) {
      return res.status(404).json({ success: false, message: 'Tarjeta no encontrada.' });
    }
    if (req.body?.note !== undefined) {
      const cleanNote = String(req.body.note).trim() || 'TRASLADO BODEGA ST';
      card.note = cleanNote;
      if (card.type === 'TR') card.client = cleanNote;
    }
    if ('expectedLines' in (req.body || {})) {
      card.expectedLines = parseExpectedLines(req.body.expectedLines);
      card.isManualTr = true;
      // Clear manual despacho lock if user sets expectedLines explicitly and wants auto-calc
      if (card.manualStatusLock === 'despacho' && card.expectedLines) {
        delete card.manualStatusLock;
      }
    }
    card.updatedAt = new Date().toISOString();
    reconcileCardsWithOneDrive();
    saveBoardToDisk();
    return res.json({ success: true, card });
  });

  app.post('/api/tr/card/:cardId/status', (req, res) => {
    const card = sharedCards.find((c: any) => c.id === req.params.cardId);
    if (!card) {
      return res.status(404).json({ success: false, message: 'Tarjeta no encontrada.' });
    }
    const nextStatus = String(req.body?.status || '').trim();
    const now = new Date().toISOString();
    if (nextStatus === 'picking') {
      delete card.manualStatusLock;
      card.status = 'picking';
    } else if (nextStatus === 'despacho') {
      card.manualStatusLock = 'despacho';
      card.status = 'despacho';
      if (!card.pickedCompletedAt) card.pickedCompletedAt = now;
    } else if (nextStatus === 'completed') {
      card.manualStatusLock = 'completed';
      card.status = 'completed';
      if (!card.pickedCompletedAt) card.pickedCompletedAt = now;
      if (!card.completedAt) card.completedAt = now;
    } else {
      return res.status(400).json({ success: false, message: 'Estado inválido.' });
    }
    card.isManualTr = true;
    card.updatedAt = now;
    pkBadgeDirty = true;
    saveBoardToDisk();
    return res.json({ success: true, card });
  });

  // Export active board cards (strictly Numero, Tipo, Pickeador)
  app.get('/api/board/export', (req, res) => {
    const format = String(req.query.format || 'xlsx').toLowerCase();
    const combinedUsers = dynamicServerUsers.length > 0 ? dynamicServerUsers : INITIAL_USERS;
    const userMap = new Map(combinedUsers.map((u: any, idx: number) => [u.id, { name: u.name, order: idx }]));

    const rawRows: Array<{
      pickerOrder: number;
      orderIndex: number;
      Numero: string;
      Tipo: string;
      Pickeador: string;
    }> = [];

    sharedCards
      .filter((c: any) => c.status !== 'completed')
      .forEach((c: any) => {
        const pickerIds: string[] = Array.isArray(c.assignedPickerIds) && c.assignedPickerIds.length > 0
          ? c.assignedPickerIds
          : ['__unassigned__'];

        pickerIds.forEach((pid: string) => {
          const userInfo = userMap.get(pid);
          const pickerName =
            pid === '__unassigned__'
              ? 'Sin asignar'
              : userInfo?.name || pid.replace(/^picker_/, '').replace(/^user_/, '');
          rawRows.push({
            pickerOrder: userInfo?.order ?? 999,
            orderIndex: c.orderIndex ?? 0,
            Numero: String(c.orderNumber || ''),
            Tipo: String(c.type || 'OV'),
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
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="ordenes_tablero_${dateStr}.csv"`);
      return res.send(csvContent);
    }

    const ws = XLSX.utils.json_to_sheet(
      exportRows.length > 0 ? exportRows : [{ Numero: '', Tipo: '', Pickeador: '' }],
      { header: ['Numero', 'Tipo', 'Pickeador'] }
    );
    ws['!cols'] = [{ wch: 16 }, { wch: 8 }, { wch: 24 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Ordenes');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="ordenes_tablero_${dateStr}.xlsx"`);
    return res.send(buf);
  });

  // Bulk Import cards endpoint (from CSV: Numero;Tipo;Usuario)
  app.post('/api/board/bulk-import', async (req, res) => {
    try {
      const items: Array<{ orderNumber: string; type: string; username: string; note?: string; expectedLines?: number }> = req.body?.items || [];
      const clientUsers: Array<{ id: string; username?: string; name?: string }> =
        Array.isArray(req.body?.users) && req.body.users.length > 0
          ? req.body.users
          : dynamicServerUsers;
      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ success: false, message: 'No se recibieron filas válidas para importar.' });
      }

      // Ensure OneDrive _li cache is populated before validating OV/TR orders
      if (!cachedSyncResult || cachedLiOrderMap.size === 0) {
        try {
          console.log('[Bulk Import] Caché de OneDrive vacío en servidor. Sincronizando antes de importar...');
          await performFolderSync();
        } catch (syncErr: any) {
          return res.status(503).json({
            success: false,
            message: `OneDrive aún no estaba sincronizado y falló la sincronización automática: ${syncErr.message}`,
          });
        }
      }

      // Group pickers by order number (and separate unassigned TRs for the pool):
      const orderPickersMap = new Map<string, Set<string>>();
      const orderTypeMap = new Map<string, string>();
      const orderMetaMap = new Map<string, { note?: string; expectedLines?: number }>();
      const unassignedPoolTrOrders = new Set<string>();

      const stripAccents = (s: string) =>
        s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

      // User name normalizer (checks dynamic client users first, then built-ins)
      const normalizeUser = (name: string): string => {
        const clean = stripAccents(name);
        if (clean) {
          const exactDynamic = clientUsers.find(u => {
            const un = stripAccents(u.username || '');
            const nm = stripAccents(u.name || '');
            return un === clean || nm === clean;
          });
          if (exactDynamic) return exactDynamic.id;

          const partialDynamic = clientUsers.find(u => {
            const un = stripAccents(u.username || '');
            const nm = stripAccents(u.name || '');
            return (un && (clean.includes(un) || un.includes(clean))) || (nm && (clean.includes(nm) || nm.includes(clean)));
          });
          if (partialDynamic) return partialDynamic.id;
        }
        if (clean.includes('marco')) return 'picker_marco';
        if (clean.includes('hugo')) return 'picker_hugo';
        if (clean.includes('gerardo')) return 'picker_gerardo';
        if (clean.includes('miguel')) return 'picker_miguel';
        if (clean.includes('jose')) return 'picker_jose';
        if (clean.includes('ricardo')) return 'picker_ricardo';
        if (clean.includes('walter')) return 'picker_walter';
        if (clean.includes('edwin')) return 'picker_edwin';
        if (clean.includes('despacho')) return 'user_despacho';
        return 'picker_miguel';
      };

      items.forEach(row => {
        const cleanOrd = String(row.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
        if (!cleanOrd || cleanOrd === '000000000') return;
        const rawType = String(row.type || 'OV').trim().toUpperCase();
        const validCardType = rawType === 'TR' ? 'TR' : rawType === 'OF' ? 'OF' : 'OV';
        orderTypeMap.set(cleanOrd, validCardType);

        const existingMeta = orderMetaMap.get(cleanOrd) || {};
        orderMetaMap.set(cleanOrd, {
          note: row.note ? String(row.note).trim() : existingMeta.note,
          expectedLines: parseExpectedLines(row.expectedLines) ?? existingMeta.expectedLines,
        });

        const rawUser = String(row.username || '').trim();
        if (validCardType === 'TR' && !rawUser) {
          if (!orderPickersMap.has(cleanOrd)) {
            unassignedPoolTrOrders.add(cleanOrd);
          }
          return;
        }

        unassignedPoolTrOrders.delete(cleanOrd);
        const pickerId = normalizeUser(rawUser);
        if (!orderPickersMap.has(cleanOrd)) {
          orderPickersMap.set(cleanOrd, new Set());
        }
        orderPickersMap.get(cleanOrd)!.add(pickerId);
      });

      const newCards: any[] = [];
      const skippedOrders: Array<{ order: string; reason: string }> = [];
      let queuedTrCount = 0;
      const nowPoolIso = new Date().toISOString();

      unassignedPoolTrOrders.forEach(ord => {
        const dupQueue = unassignedTrs.find((t: any) => t.orderNumber === ord);
        const dupBoard = sharedCards.find((c: any) => c.type === 'TR' && c.orderNumber === ord && c.status !== 'completed');
        if (dupQueue || dupBoard) {
          skippedOrders.push({
            order: ord,
            reason: dupQueue ? 'Ya está en el pool Traslados TR (Sin asignar)' : 'Ya está activo en el tablero',
          });
          return;
        }
        const trMeta = orderMetaMap.get(ord);
        const liRows = cachedLiOrderMap.get(ord) || [];
        const customNote = trMeta?.note || (liRows[0]?.client ? liRows[0].client : 'TRASLADO BODEGA ST');
        unassignedTrs.unshift({
          id: `trq_${Date.now()}_${ord}`,
          orderNumber: ord,
          note: customNote,
          expectedLines: trMeta?.expectedLines,
          labels: ['traslado'],
          createdAt: nowPoolIso,
          createdBy: 'Carga Masiva CSV',
          updatedAt: nowPoolIso,
        });
        queuedTrCount++;
      });

      orderPickersMap.forEach((pickerSet, ord) => {
        const pickers = Array.from(pickerSet);
        const cardType = orderTypeMap.get(ord) || 'OV';
        const liRows = cachedLiOrderMap.get(ord) || [];

        let clientName = liRows[0]?.client || '';
        let cardItems: any[] = [];
        let hasNonSt = false;

        if (cardType === 'OV') {
          const stRows = liRows.filter((r: any) => isSTLocation(r.bodegaCode));
          hasNonSt = liRows.some((r: any) => !isSTLocation(r.bodegaCode));

          if (stRows.length === 0) {
            skippedOrders.push({
              order: ord,
              reason: liRows.length === 0
                ? 'No existe en el archivo _li de OneDrive'
                : 'No contiene productos en ubicación ST',
            });
            return;
          }

          clientName = clientName || 'CLIENTE ORDEN ' + ord;
          cardItems = stRows.map((r: any, idx: number) => ({
            id: `item_${ord}_${idx}`,
            productCode: String(r.productCode || '').trim(),
            description: r.description,
            requestedQty: r.requestedQty || 1,
            pickedQty: 0,
            dispatchedQty: 0,
            bodegaCode: r.bodegaCode,
            location: 'ST',
            isFinished: false,
            isDispatched: false,
          }));
        } else {
          // For TR or OF
          clientName = cardType === 'TR' ? 'TRASLADO BODEGA ST' : 'ORDEN DE FABRICACION PLANTA';
          if (liRows.length > 0) {
            clientName = liRows[0].client || clientName;
            cardItems = liRows.filter((r: any) => isSTLocation(r.bodegaCode)).map((r: any, idx: number) => ({
              id: `item_${ord}_${idx}`,
              productCode: String(r.productCode || '').trim(),
              description: r.description,
              requestedQty: r.requestedQty || 1,
              pickedQty: 0,
              dispatchedQty: 0,
              bodegaCode: r.bodegaCode,
              location: 'ST',
              isFinished: false,
              isDispatched: false,
            }));
          } else {
            // Find in transactions
            const txs = (cachedTxOrderMap.get(ord) || []).filter((t: any) => isSTLocation(t.bodega));
            if (txs.length > 0) {
              const prodMap = new Map<string, any>();
              txs.forEach((t: any) => {
                const rawCode = String(t.productCode || '').trim();
                const code = /^\d+$/.test(rawCode) && rawCode.length < 10 ? rawCode.padStart(10, '0') : rawCode;
                if (!code) return;
                const qty = Math.abs(t.cantDelta) || t.finalQty || 1;
                const desc = getProductDesc(code, `PRODUCTO ${code} (${t.uom || 'UND'}) - ${t.bodega || 'ST'}`);
                if (!prodMap.has(code)) {
                  prodMap.set(code, {
                    id: `item_${ord}_${code}`,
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
              });
              cardItems = Array.from(prodMap.values());
            } else {
              cardItems = [{
                id: `item_${ord}_0`,
                productCode: `${cardType}-ITEM-01`,
                description: `MATERIAL GENERAL ${cardType} #${ord}`,
                requestedQty: 10,
                pickedQty: 0,
                dispatchedQty: 0,
                bodegaCode: '600',
                location: 'ST',
                isFinished: false,
                isDispatched: false,
              }];
            }
          }
        }

        const labels = [cardType === 'TR' ? 'traslado' : 'ov_tag'];
        if (hasNonSt) labels.push('multi');

        const pkInfo = resolvePkInfo(ord);

        const trMeta = orderMetaMap.get(ord);
        const nowIso = new Date().toISOString();

        if (cardType === 'TR') {
          const customNote = trMeta?.note || (liRows[0]?.client ? liRows[0].client : 'TRASLADO BODEGA ST');
          newCards.push({
            id: `card_${Date.now()}_${ord}`,
            type: 'TR',
            orderNumber: ord,
            po: pkInfo.po,
            fechaImp: pkInfo.fechaImp,
            horaImp: pkInfo.horaImp,
            client: customNote,
            note: customNote,
            expectedLines: trMeta?.expectedLines,
            pickedUniqueCount: 0,
            dispatchedUniqueCount: 0,
            wmsPickerNames: [],
            isManualTr: true,
            assignedAt: nowIso,
            assignedPickerIds: pickers,
            labels,
            createdAt: nowIso,
            updatedAt: nowIso,
            isMulti: hasNonSt,
            status: 'picking',
            items: [],
          });
        } else {
          newCards.push({
            id: `card_${Date.now()}_${ord}`,
            type: cardType,
            orderNumber: ord,
            po: pkInfo.po,
            fechaImp: pkInfo.fechaImp,
            horaImp: pkInfo.horaImp,
            client: clientName,
            assignedPickerIds: pickers,
            labels,
            createdAt: nowIso,
            updatedAt: nowIso,
            isMulti: hasNonSt,
            status: 'picking',
            items: cardItems,
          });
        }
      });

      // Merge newCards with existing sharedCards (replacing duplicates if already on board)
      const newOrdersSet = new Set(newCards.map(c => c.orderNumber));
      const retainedCards = sharedCards.filter(c => !newOrdersSet.has(c.orderNumber));
      sharedCards = [...retainedCards, ...newCards];

      // Remove any queued TRs that were explicitly assigned to a picker in this same batch
      if (newOrdersSet.size > 0) {
        unassignedTrs = unassignedTrs.filter((t: any) => !newOrdersSet.has(t.orderNumber));
      }

      hasHydratedFromCloud = true;
      reconcileCardsWithOneDrive();
      saveBoardToDisk();

      return res.json({
        success: true,
        importedCount: newCards.length,
        queuedTrCount,
        skippedCount: skippedOrders.length,
        skippedOrders,
        totalBoardCards: sharedCards.length,
        unassignedCount: unassignedTrs.length,
        cards: sharedCards,
        unassignedTrs,
      });
    } catch (err: any) {
      console.error('Error in /api/board/bulk-import:', err);
      return res.status(500).json({ success: false, message: err.message || 'Error al importar tarjetas.' });
    }
  });

  // Batch transactions endpoint for active cards on the board
  app.post('/api/onedrive/batch-transactions', (req, res) => {
    const orderNumbers: string[] = req.body?.orderNumbers || [];
    if (!cachedSyncResult || !cachedSyncResult.transactions) {
      return res.json({ success: true, transactions: [] });
    }
    const cleanSet = new Set(
      orderNumbers.map(o => String(o).replace(/\D/g, '').slice(-9).padStart(9, '0'))
    );
    const matched = cachedSyncResult.transactions.filter((t: any) => {
      const cleanT = String(t.orderNumber || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
      const cleanSap = String(t.sapRef || '').replace(/\D/g, '').slice(-9).padStart(9, '0');
      return cleanSet.has(cleanT) || cleanSet.has(cleanSap) || orderNumbers.includes(t.orderNumber);
    });
    return res.json({ success: true, transactions: matched });
  });

  // API endpoint implementing resolveOneDriveFolderContext (lightweight summary, no 30MB payload)
  app.post('/api/onedrive/sync-folder', async (req, res) => {
    const folderUrl = req.body?.folderUrl;
    const isAsync = req.query?.async === '1' || req.body?.async === true;

    if (isAsync) {
      performFolderSync(folderUrl).catch(err => {
        console.warn('[Manual Sync] OneDrive background sync error:', err?.message || err);
      });
      return res.status(202).json({
        success: true,
        started: true,
        isSyncing: true,
        message: 'Sincronización con OneDrive iniciada en segundo plano.',
      });
    }

    try {
      const result = await performFolderSync(folderUrl);
      return res.json({
        success: true,
        message: result.message,
        filesFound: result.filesFound,
        liCount: result.liCount,
        trCount: (result.trCount || 0) + (result.prodCount || 0),
        prodCount: result.prodCount || 0,
        timestamp: result.timestamp,
      });
    } catch (error: any) {
      console.error('Error in resolveOneDriveFolderContext:', error.message);
      return res.status(500).json({
        success: false,
        error: error.message || 'Error al resolver la carpeta de OneDrive',
      });
    }
  });

  // Scheduled background sync loop (runs every 3 minutes during schedule, or to recover missing/fallback _pk)
  setInterval(() => {
    const currentMonthStr = getElSalvadorMonthStr();
    const needsPkRecovery =
      cachedPkOrders.length === 0 ||
      cachedPkMonth !== currentMonthStr ||
      cachedPkFileName.includes('Respaldo');

    if (!cachedSyncResult || needsPkRecovery || isWithinSyncSchedule()) {
      console.log('[Auto-Sync Schedule] Triggering background OneDrive sync...');
      performFolderSync().catch(err => {
        console.warn('[Auto-Sync Schedule] OneDrive sync deferred:', err.message);
      });
    } else {
      console.log('[Auto-Sync Schedule] Outside operational hours (Mon-Fri 08:05-17:30 / Sat 08:05-12:30). Paused.');
    }
  }, 180000); // 3 minutes

  // Initial background sync: start immediately after boot with retry on transient failure
  const runInitialSync = (attempt = 1) => {
    performFolderSync().catch(err => {
      console.warn(`Background initial OneDrive sync attempt ${attempt} deferred:`, err.message);
      if (attempt < 5 && !cachedSyncResult) {
        setTimeout(() => runInitialSync(attempt + 1), 15000);
      }
    });
  };
  setTimeout(() => runInitialSync(1), 500);

  const isProd = process.env.NODE_ENV === 'production';
  const distPath = path.resolve('dist');
  const indexHtmlPath = path.join(distPath, 'index.html');

  if (isProd) {
    // Production mode: serve pre-built dist assets
    if (!fs.existsSync(indexHtmlPath)) {
      console.log('[Server] dist/index.html no encontrada en producción. Compilando aplicación con Vite build...');
      try {
        await viteBuild();
        console.log('[Server] Compilación de producción completada con éxito.');
      } catch (buildErr: any) {
        console.error('[Server] Falló compilación de Vite:', buildErr.message);
      }
    }

    app.use(express.static(distPath, { index: false }));
    app.get('*', (_req, res, next) => {
      if (fs.existsSync(indexHtmlPath)) {
        res.sendFile(indexHtmlPath, (err) => {
          if (err) next(err);
        });
      } else {
        // Fallback if dist was deleted or not yet built
        res.sendFile(path.resolve('index.html'), (err) => {
          if (err) next(err);
        });
      }
    });
  } else {
    // Development mode: always mount Vite dev middlewares
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);

    // Transform and return index.html for any unhandled GET route
    app.get('*', async (req, res, next) => {
      try {
        const url = req.originalUrl;
        let template = fs.readFileSync(path.resolve('index.html'), 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e: any) {
        if (vite.ssrFixStacktrace) {
          vite.ssrFixStacktrace(e);
        }
        next(e);
      }
    });
  }

  app.listen(Number(port), '0.0.0.0', () => {
    console.log(`Logistics Server running on http://0.0.0.0:${port}`);
  });
}

startServer();
