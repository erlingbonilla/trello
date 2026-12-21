import * as XLSX from 'xlsx';
import { parseCsvText, parsePkRecords } from './fileParser';
import { normalizeOrderNumber, normalizeProductCode } from '../utils/productUtils';
import { LiOrderRecord, TransactionRecord, PkOrderRecord } from '../types';

export interface OneDriveFolderSyncResult {
  success: boolean;
  message: string;
  filesFound: string[];
  liCount: number;
  trCount: number;
  prodCount: number;
  liRecords: LiOrderRecord[];
  transactions: TransactionRecord[];
  pkOrders?: string[];
  pkRecords?: PkOrderRecord[];
  pkFileName?: string;
  pkMonth?: string;
  prodOk?: boolean;
  timestamp: string;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 30000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(`Tiempo de espera agotado (${Math.round(timeoutMs / 1000)}s) al conectar con OneDrive.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveOneDriveFolderContext(
  shareUrl: string = 'https://1drv.ms/f/c/a97927f4218d75aa/IgCbdjPW2zZxQaUGss9bS2uwAcCLWIYQb6IgbAJmCI0lvZw?e=LmSKmD'
): Promise<OneDriveFolderSyncResult> {
  const userAgent =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

  // 1. Follow initial redirect from 1drv.ms
  const r1 = await fetchWithTimeout(shareUrl, {
    redirect: 'manual',
    headers: { 'User-Agent': userAgent },
  }, 25000);
  const loc1 = r1.headers.get('location');
  if (!loc1) {
    throw new Error('No se pudo resolver el primer redireccionamiento de 1drv.ms.');
  }

  // 2. Request OneDrive live destination to get session FedAuth cookie and path
  const r2 = await fetchWithTimeout(loc1, {
    redirect: 'manual',
    headers: { 'User-Agent': userAgent },
  }, 25000);

  const getCookies = (res: Response): string[] => {
    if (typeof (res.headers as any).getSetCookie === 'function') {
      return (res.headers as any).getSetCookie();
    }
    const single = res.headers.get('set-cookie');
    return single ? [single] : [];
  };

  const cookiesList = getCookies(r2);
  const cookieHeader = cookiesList.map(c => c.split(';')[0]).join('; ');
  if (!cookieHeader || !cookieHeader.includes('FedAuth')) {
    throw new Error('No se pudo obtener la cookie de autenticación FedAuth de OneDrive.');
  }

  const finalLoc = r2.headers.get('location') || loc1;
  const urlObj = new URL(finalLoc);
  const spopath = urlObj.searchParams.get('spopath') || '/personal/a97927f4218d75aa/Documents/productividad';
  const cid = urlObj.searchParams.get('cid') || 'A97927F4218D75AA';

  // 3. Query SharePoint REST API to list ALL files in folder ($top=500 + __next pagination)
  const encodedPath = encodeURIComponent(spopath);
  let nextFilesApi: string | null = `https://onedrive.live.com/personal/${cid.toLowerCase()}/_api/web/GetFolderByServerRelativeUrl('${encodedPath}')/Files?$select=Name,ServerRelativeUrl,Length,TimeLastModified&$top=500`;
  const fileEntries: { Name: string; ServerRelativeUrl: string }[] = [];

  while (nextFilesApi) {
    const listRes = await fetchWithTimeout(nextFilesApi, {
      headers: {
        Cookie: cookieHeader,
        Accept: 'application/json;odata=verbose',
        'User-Agent': userAgent,
      },
    }, 25000);

    if (!listRes.ok) {
      throw new Error(`Error ${listRes.status} al consultar archivos de la carpeta en SharePoint.`);
    }

    const listJson: any = await listRes.json();
    const pageResults: { Name: string; ServerRelativeUrl: string }[] = listJson?.d?.results || [];
    fileEntries.push(...pageResults);
    nextFilesApi = listJson?.d?.__next || null;
  }

  const filesFound = fileEntries.map(f => f.Name);

  // Identify key files
  // _li file
  const liFile = fileEntries.find(f => f.Name.toLowerCase().includes('_li') && f.Name.endsWith('.csv')) ||
    fileEntries.find(f => f.Name.toLowerCase().includes('_li'));

  // _tr files: sort newest first
  const trFiles = fileEntries
    .filter(f => f.Name.toLowerCase().includes('_tr') && (f.Name.endsWith('.xlsx') || f.Name.endsWith('.csv')))
    .sort((a, b) => b.Name.localeCompare(a.Name));

  // Productividad file
  const prodFile = fileEntries.find(
    f => f.Name.toLowerCase().includes('productividad') && (f.Name.endsWith('.xlsx') || f.Name.endsWith('.csv'))
  );

  // _pk file STRICTLY for current month (El Salvador timezone, e.g. 202612_pk)
  // Closed previous months must not leak into current-month pending ST OVs
  const svNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/El_Salvador' }));
  const currentYearMonth = `${svNow.getFullYear()}${String(svNow.getMonth() + 1).padStart(2, '0')}`;
  const pkFiles = fileEntries.filter(f => f.Name.toLowerCase().includes('_pk'));
  const currentPkFile = pkFiles.find(
    f => f.Name.includes(currentYearMonth) || f.Name.startsWith(currentYearMonth)
  );

  const pkMonthMatch = currentPkFile?.Name.match(/(\d{6})/);
  const pkMonthPrefix = pkMonthMatch ? pkMonthMatch[1] : currentYearMonth;

  // Include top 2 newest _tr files AND any _tr file matching the selected _pk month
  const trFilesToLoadMap = new Map<string, { Name: string; ServerRelativeUrl: string }>();
  trFiles.slice(0, 2).forEach(f => trFilesToLoadMap.set(f.Name, f));
  const matchingMonthTr = trFiles.find(f => f.Name.startsWith(pkMonthPrefix) || f.Name.includes(pkMonthPrefix));
  if (matchingMonthTr) {
    trFilesToLoadMap.set(matchingMonthTr.Name, matchingMonthTr);
  }
  const trFilesToLoad = Array.from(trFilesToLoadMap.values());

  let liRecords: LiOrderRecord[] = [];
  const transactions: TransactionRecord[] = [];
  let pkOrders: string[] = [];
  let pkRecords: PkOrderRecord[] = [];
  let pkFileName: string = '';
  let pkMonth: string = pkMonthPrefix;

  // Helper to download file content via GetFileByServerRelativeUrl
  const downloadFile = async (serverRelUrl: string): Promise<ArrayBuffer> => {
    const encodedFileUrl = encodeURIComponent(serverRelUrl);
    const downloadApi = `https://onedrive.live.com/personal/${cid.toLowerCase()}/_api/web/GetFileByServerRelativeUrl('${encodedFileUrl}')/$value`;
    const res = await fetchWithTimeout(downloadApi, {
      headers: {
        Cookie: cookieHeader,
        'User-Agent': userAgent,
      },
    }, 60000);
    if (!res.ok) throw new Error(`Error ${res.status} al descargar ${serverRelUrl}`);
    return await res.arrayBuffer();
  };

  // 4. Download and parse _pk for current month
  if (currentPkFile) {
    try {
      pkFileName = currentPkFile.Name;
      const buffer = await downloadFile(currentPkFile.ServerRelativeUrl);
      if (currentPkFile.Name.endsWith('.csv')) {
        const text = new TextDecoder('utf-8').decode(buffer);
        pkRecords = parsePkRecords(text);
      } else {
        pkRecords = parsePkRecords(buffer);
      }
      pkOrders = pkRecords.map(r => r.corr);
    } catch (err: any) {
      console.error('Error procesando _pk file (puede estar en actualización en OneDrive):', err?.message || err);
      pkFileName = '';
      pkRecords = [];
      pkOrders = [];
    }
  }

  // 5. Download and parse _li
  const liDatesByPo = new Map<string, { shippingDate?: string; limitDate?: string }>();
  if (liFile) {
    try {
      const buffer = await downloadFile(liFile.ServerRelativeUrl);
      const text = new TextDecoder('utf-8').decode(buffer);
      const rows = parseCsvText(text);

      if (rows.length >= 2) {
        const headers = rows[0].map(h => h.trim().toLowerCase());
        const orderIdx = headers.findIndex(h => h.includes('orden') || h.includes('order'));
        const clientIdx = headers.findIndex(h => h.includes('cliente') || h.includes('customer'));
        const poIdx = headers.findIndex(h => h === 'po' || h.includes('po') || h.includes('corr'));
        const prodIdx = headers.findIndex(h => (h.includes('producto') || h.includes('item')) && !h.includes('desc'));
        const descIdx = headers.findIndex(h => h.includes('descrip') || h.includes('nombre'));
        const pedidaIdx = headers.findIndex(h => h.includes('cant. pedida') || h.includes('cant. ped') || h.includes('pedida'));
        const enviadaIdx = headers.findIndex(h => h.includes('cant. enviada') || h.includes('enviada'));
        const pendienteIdx = headers.findIndex(h => h.includes('cant. pendiente') || h.includes('pendiente'));
        const qtyIdx = pedidaIdx >= 0 ? pedidaIdx : headers.findIndex(h => h.includes('cant'));
        const bodegaIdx = headers.findIndex(h => h.includes('bodega') || h.includes('almacen'));
        const limitDateIdx = headers.findIndex(h => h.includes('limite') || h.includes('límite'));
        const shipDateIdx = headers.findIndex(h => h.includes('envio') || h.includes('envío'));

        for (let i = 1; i < rows.length; i++) {
          const row = rows[i];
          if (row.length < 3) continue;

          const rawOrder = orderIdx >= 0 ? row[orderIdx] : row[0];
          const rawClient = clientIdx >= 0 ? row[clientIdx] : row[2] || row[1] || '';
          const rawPo = poIdx >= 0 ? row[poIdx] : row[3] || '';
          const rawProd = prodIdx >= 0 ? row[prodIdx] : row[4] || row[2] || '';
          const rawDesc = descIdx >= 0 ? row[descIdx] : row[5] || row[3] || '';
          const rawBodega = bodegaIdx >= 0 ? row[bodegaIdx] : row[6] || row[5] || '600';
          const rawQty = qtyIdx >= 0 ? row[qtyIdx] : row[7] || row[4] || '1';
          const rawShippedQty = enviadaIdx >= 0 ? row[enviadaIdx] : '';
          const rawPendingQty = pendienteIdx >= 0 ? row[pendienteIdx] : '';
          const rawLimitDate = limitDateIdx >= 0 ? row[limitDateIdx] : row[7] || '';
          const rawShipDate = shipDateIdx >= 0 ? row[shipDateIdx] : row[8] || '';

          const orderNumber = normalizeOrderNumber(rawOrder);
          if (!orderNumber || orderNumber === '000000000') continue;

          const cleanPo = String(rawPo).trim().replace(/\D/g, '').replace(/^0+/, '');
          if (cleanPo && !liDatesByPo.has(cleanPo)) {
            liDatesByPo.set(cleanPo, {
              shippingDate: String(rawShipDate || '').trim() || undefined,
              limitDate: String(rawLimitDate || '').trim() || undefined,
            });
          }

          const parsedShipped = rawShippedQty !== '' && rawShippedQty !== undefined
            ? parseFloat(String(rawShippedQty).replace(',', '.'))
            : NaN;
          const parsedPending = rawPendingQty !== '' && rawPendingQty !== undefined
            ? parseFloat(String(rawPendingQty).replace(',', '.'))
            : NaN;

          liRecords.push({
            orderNumber,
            po: cleanPo || undefined,
            client: rawClient.trim(),
            productCode: normalizeProductCode(rawProd),
            description: rawDesc.trim(),
            requestedQty: parseFloat(rawQty.replace(',', '.')) || 1,
            shippedQty: !isNaN(parsedShipped) ? parsedShipped : undefined,
            pendingQty: !isNaN(parsedPending) ? parsedPending : undefined,
            bodegaCode: rawBodega.trim(),
          });
        }
      }
    } catch (err: any) {
      console.error('Error procesando _li file:', err);
    }
  }

  // Fallback: if current month _pk file is momentarily absent (e.g. mid-update in OneDrive)
  // derive current-month POs cleanly from 2026_li using previous closed month's max CORR.
  if (pkOrders.length === 0 && liRecords.length > 0) {
    try {
      const priorPkFiles = pkFiles
        .map(f => {
          const m = f.Name.match(/(\d{6})/);
          return { file: f, month: m ? m[1] : '' };
        })
        .filter(x => x.month && x.month < currentYearMonth)
        .sort((a, b) => b.month.localeCompare(a.month));

      let maxPrevCorr = 0;
      if (priorPkFiles.length > 0) {
        const latestPrior = priorPkFiles[0].file;
        const prevBuf = await downloadFile(latestPrior.ServerRelativeUrl);
        const prevText = latestPrior.Name.endsWith('.csv') ? new TextDecoder('utf-8').decode(prevBuf) : prevBuf;
        const prevRecs = parsePkRecords(prevText);
        for (const r of prevRecs) {
          const num = parseInt(String(r.corr).replace(/\D/g, ''), 10);
          if (!isNaN(num) && num > maxPrevCorr) maxPrevCorr = num;
        }
      }

      const yyyyMmPrefix = `${currentYearMonth.slice(0, 4)}-${currentYearMonth.slice(4, 6)}`;
      const fallbackPos = new Set<string>();

      for (const r of liRecords) {
        if (!r.po) continue;
        const poNum = parseInt(String(r.po).replace(/\D/g, ''), 10);
        if (maxPrevCorr > 0) {
          if (!isNaN(poNum) && poNum > maxPrevCorr) {
            fallbackPos.add(r.po);
          }
        } else {
          const dates = liDatesByPo.get(r.po);
          if (
            (dates?.shippingDate && dates.shippingDate.startsWith(yyyyMmPrefix)) ||
            (!dates?.shippingDate && dates?.limitDate && dates.limitDate >= `${yyyyMmPrefix}-01`)
          ) {
            fallbackPos.add(r.po);
          }
        }
      }

      if (fallbackPos.size > 0) {
        pkOrders = Array.from(fallbackPos);
        pkRecords = pkOrders.map(corr => ({ corr }));
        pkFileName = `${currentYearMonth}_pk (Respaldo 2026_li)`;
        pkMonth = currentYearMonth;
        console.log(`[OneDrive Sync] ${currentYearMonth}_pk no disponible; usando respaldo 2026_li (${pkOrders.length} POs del mes ${currentYearMonth}, maxPrevCorr=${maxPrevCorr}).`);
      }
    } catch (fallbackErr: any) {
      console.warn('No se pudo construir respaldo _pk desde 2026_li:', fallbackErr?.message || fallbackErr);
    }
  }

// Helper to ensure sheet['!ref'] covers all populated cell coordinates
function fixSheetRef(sheet: XLSX.WorkSheet) {
  const cellKeys = Object.keys(sheet).filter(k => !k.startsWith('!'));
  let minR = Infinity, maxR = 0, minC = Infinity, maxC = 0;
  for (const key of cellKeys) {
    const match = key.match(/^([A-Z]+)([0-9]+)$/);
    if (!match) continue;
    const colStr = match[1];
    const rowNum = parseInt(match[2], 10) - 1;
    let colNum = 0;
    for (let i = 0; i < colStr.length; i++) {
      colNum = colNum * 26 + (colStr.charCodeAt(i) - 64);
    }
    colNum -= 1;
    if (rowNum < minR) minR = rowNum;
    if (rowNum > maxR) maxR = rowNum;
    if (colNum < minC) minC = colNum;
    if (colNum > maxC) maxC = colNum;
  }
  if (minR !== Infinity) {
    sheet['!ref'] = XLSX.utils.encode_range({
      s: { r: minR, c: minC },
      e: { r: maxR, c: maxC },
    });
  }
}

  // 5. Download and parse _tr (historical transactions across current & previous month)
  for (let fileIdx = 0; fileIdx < trFilesToLoad.length; fileIdx++) {
    const trFile = trFilesToLoad[fileIdx];
    try {
      const buffer = await downloadFile(trFile.ServerRelativeUrl);
      const wb = XLSX.read(buffer, { type: 'buffer' });
      const sheetName = wb.SheetNames[0];
      const sheet = wb.Sheets[sheetName];
      fixSheetRef(sheet);
      const jsonRows: any[] = XLSX.utils.sheet_to_json(sheet, { defval: '' });

      jsonRows.forEach((row, idx) => {
        const sapRef = String(row['Referencia SAP'] || row['Ref SAP'] || '').trim();
        const productCode = normalizeProductCode(
          row['Código de Producto'] || row['Codigo de Producto'] || row['Producto #'] || row['Producto'] || ''
        );
        const rawDelta = row['Cant. Delta'] || row['Cant. delta'] || row['Delta'] || '0';
        const cantDelta = parseFloat(String(rawDelta).replace(',', '.')) || 0;
        const txType = String(row['Tipo de transacción'] || row['Tipo de transaccion'] || '').trim().toUpperCase();

        if (sapRef || productCode) {
          transactions.push({
            id: `tr_${fileIdx}_${Date.now()}_${idx}`,
            source: '_tr',
            bodega: String(row['Bodega'] || '600').trim(),
            origenUbicacion: String(row['Ubicación Origen'] || row['Ubicacion Origen'] || row['Fuente ubicación'] || '').trim(),
            ubicacion: String(row['Ubicación'] || row['Ubicacion'] || '').trim(),
            palletName: String(row['Nombre de palet'] || '').trim(),
            productCode,
            transactionType: txType,
            dateTime: String(row['Fecha / Hora'] || '').trim(),
            employeeName: String(row['Nombre del empleado'] || 'Operador').trim(),
            lisaRef: String(row['Referencia LISA'] || '').trim(),
            sapRef,
            orderNumber: normalizeOrderNumber(sapRef),
            origin: String(row['Origen'] || '').trim(),
            lotNumber: String(row['Lote #'] || row['No. de lote'] || '').trim(),
            serialNumber: String(row['# Serie'] || row['Numero de serie'] || '').trim(),
            initialQty: parseFloat(String(row['Cantidad inicial'] || row['Cant. inicial'] || '0').replace(',', '.')) || 0,
            finalQty: parseFloat(String(row['Cant. Final'] || row['Cant. final'] || '0').replace(',', '.')) || 0,
            cantDelta,
            uom: String(row['UOM'] || 'UND').trim(),
          });
        }
      });
    } catch (err: any) {
      console.error(`Error procesando _tr file (${trFile.Name}):`, err);
    }
  }

  // 6. Download and parse Productividad (current day live transactions)
  // Field equivalences from Comparativo.csv:
  // _tr:            Bodega; Ubicación Origen; Ubicación; Nombre de palet; Código de Producto; Tipo de transacción; Fecha / Hora; Nombre del empleado; Referencia LISA; Referencia SAP; Origen; Lote #; # Serie; Cantidad inicial; Cant. Final; Cant. Delta; UOM
  // Productividad:  Bodega; Fuente ubicación; Ubicación; Nombre de palet; Producto #;          Tipo de transacción; Fecha / Hora; Nombre del empleado; Referencia LISA; Referencia SAP; Origen; No. de lote; Numero de serie; Cant. inicial; Cant. final; Cant. delta; UOM
  let prodOk = false;
  if (prodFile) {
    try {
      const buffer = await downloadFile(prodFile.ServerRelativeUrl);
      const wb = XLSX.read(buffer, { type: 'buffer' });
      const sheetName = wb.SheetNames[0];
      const sheet = wb.Sheets[sheetName];
      fixSheetRef(sheet);
      const jsonRows: any[] = XLSX.utils.sheet_to_json(sheet, { defval: '' });

      jsonRows.forEach((row, idx) => {
        const sapRef = String(row['Referencia SAP'] || row['Ref SAP'] || '').trim();
        const productCode = normalizeProductCode(
          row['Producto #'] || row['Código de Producto'] || row['Codigo de Producto'] || row['Producto'] || ''
        );
        const rawDelta = row['Cant. delta'] || row['Cant. Delta'] || row['Delta'] || '0';
        const cantDelta = parseFloat(String(rawDelta).replace(',', '.')) || 0;
        const txType = String(row['Tipo de transacción'] || row['Tipo de transaccion'] || '').trim().toUpperCase();

        if (sapRef || productCode) {
          transactions.push({
            id: `prod_${Date.now()}_${idx}`,
            source: 'productividad',
            bodega: String(row['Bodega'] || '600').trim(),
            origenUbicacion: String(row['Fuente ubicación'] || row['Fuente ubicacion'] || row['Ubicación Origen'] || '').trim(),
            ubicacion: String(row['Ubicación'] || row['Ubicacion'] || '').trim(),
            palletName: String(row['Nombre de palet'] || '').trim(),
            productCode,
            transactionType: txType,
            dateTime: String(row['Fecha / Hora'] || '').trim(),
            employeeName: String(row['Nombre del empleado'] || 'Operador').trim(),
            lisaRef: String(row['Referencia LISA'] || row['Ref LISA'] || '').trim(),
            sapRef,
            orderNumber: normalizeOrderNumber(sapRef),
            origin: String(row['Origen'] || '').trim(),
            lotNumber: String(row['No. de lote'] || row['Lote #'] || '').trim(),
            serialNumber: String(row['Numero de serie'] || row['# Serie'] || '').trim(),
            initialQty: parseFloat(String(row['Cant. inicial'] || row['Cantidad inicial'] || '0').replace(',', '.')) || 0,
            finalQty: parseFloat(String(row['Cant. final'] || row['Cant. Final'] || '0').replace(',', '.')) || 0,
            cantDelta,
            uom: String(row['UOM'] || 'UND').trim(),
          });
        }
      });
      prodOk = true;
    } catch (err: any) {
      console.error('Error procesando Productividad file:', err);
    }
  }

  // Deduplicate transactions if any record appears in both _tr and Productividad
  const seenTx = new Set<string>();
  const deduplicatedTx: TransactionRecord[] = [];
  for (const tx of transactions) {
    const key = `${tx.sapRef}|${tx.lisaRef}|${tx.productCode}|${tx.transactionType}|${tx.cantDelta}|${tx.ubicacion}|${tx.dateTime}`;
    if (!seenTx.has(key)) {
      seenTx.add(key);
      deduplicatedTx.push(tx);
    }
  }

  return {
    success: true,
    message: `Sincronización completa con OneDrive exitosa. Encontrados ${filesFound.length} archivos en la carpeta.`,
    filesFound,
    liCount: liRecords.length,
    trCount: deduplicatedTx.filter(t => t.source === '_tr').length,
    prodCount: deduplicatedTx.filter(t => t.source === 'productividad').length,
    liRecords,
    transactions: deduplicatedTx,
    pkOrders,
    pkRecords,
    pkFileName,
    pkMonth,
    prodOk,
    timestamp: new Date().toISOString(),
  };
}

