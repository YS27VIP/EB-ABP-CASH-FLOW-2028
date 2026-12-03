/* ===== Google Sign-In + Google Sheets API (reemplaza al backend Apps Script) ===== */

const CLIENT_ID = '1047108194529-98buam3t5p1gu1vv48v8d6s3q7o9qoaj.apps.googleusercontent.com'
const SHEET_ID = '1TtrRjRqwvBbwMic-3Epgwl-KabBjY8nTtwD3iOZN5N0'
const SCOPES = 'https://www.googleapis.com/auth/spreadsheets openid email profile'

const MESES = ['ene-28', 'feb-28', 'mar-28', 'abr-28', 'may-28', 'jun-28', 'jul-28', 'ago-28', 'sep-28', 'oct-28', 'nov-28', 'dic-28']
const HEAD = ['EMPRESA', 'RUBRO', 'SBU', 'MARCA'].concat(MESES)
const HIST_HEAD = ['EMPRESA', 'AÑO', 'TIPO', 'RUBRO', 'SBU', 'MARCA', 'MES', 'MONTO', 'CLIENTE', 'PAIS']

let _token = null, _email = null, _name = null, _tokenClient = null
const _subs = []
export function onAuth(cb) { _subs.push(cb); return () => { const i = _subs.indexOf(cb); if (i >= 0) _subs.splice(i, 1) } }
function _emit() { _subs.forEach((cb) => { try { cb({ token: _token, email: _email, name: _name }) } catch { } }) }

export function isSignedIn() { return !!_token }
export function getEmail() { return _email }
export function getName() { return _name }

let _authReady = null
export function initAuth() {
  if (_authReady) return _authReady
  _authReady = new Promise((resolve) => {
    const t = setInterval(() => {
      if (window.google && window.google.accounts && window.google.accounts.oauth2) {
        clearInterval(t)
        _tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: CLIENT_ID, scope: SCOPES,
          callback: async (resp) => {
            if (resp && resp.access_token) { _token = resp.access_token; try { localStorage.setItem('abp_granted', '1') } catch { } await _fetchUser(); try { if (_email) localStorage.setItem('abp_email', _email) } catch { } _emit() }
          },
        })
        resolve()
      }
    }, 120)
  })
  return _authReady
}
// NO usamos 'hint': si hay varias sesiones de Google abiertas (una personal y una @energybrandsgroup.com),
// el hint guardado podía forzar la cuenta equivocada y mandar al bloqueo. Sin hint, se usa la cuenta por defecto del navegador.
export function signIn(forcePick) { if (!_tokenClient) return; let granted = false, savedEmail = ''; try { granted = !!localStorage.getItem('abp_granted'); savedEmail = localStorage.getItem('abp_email') || '' } catch { } const opts = { prompt: forcePick ? 'select_account' : (granted ? '' : 'consent') }; if (!forcePick && savedEmail) opts.login_hint = savedEmail; _tokenClient.requestAccessToken(opts) }
// Cambiar de cuenta: olvida la cuenta recordada y fuerza el selector (para cuando entró con la cuenta equivocada).
export function switchAccount() { try { localStorage.removeItem('abp_email'); localStorage.removeItem('abp_granted') } catch { } _token = null; _email = null; _name = null; _emit(); signIn(true) }
export function signOut() { _token = null; _email = null; _name = null; _emit() }

async function _fetchUser() {
  try {
    const r = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + _token } })
    const j = await r.json(); _email = j.email || ''; _name = j.name || (j.email ? j.email.split('@')[0] : '')
  } catch { }
}

/* ---- Low-level Sheets API v4 ----
   Reintento automático con espera creciente ante 429 (cuota: demasiadas lecturas/escrituras por minuto)
   y errores 5xx transitorios. Esto hace que, con muchos usuarios a la vez, la operación espere y
   se complete sola en lugar de fallar. Respeta el encabezado Retry-After de Google si viene. */
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function _api(path, opts = {}, _try = 0) {
  const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID + path, {
    ...opts, headers: { Authorization: 'Bearer ' + _token, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  })
  if (r.status === 401) { signIn(); throw new Error('Sesión expirada, vuelve a intentar.') }
  if ((r.status === 429 || r.status >= 500) && _try < 6) {
    const ra = Number(r.headers.get('Retry-After'))
    const wait = ra > 0 ? ra * 1000 : Math.min(20000, 600 * Math.pow(2, _try)) + Math.floor(Math.random() * 500)
    await _sleep(wait)
    return _api(path, opts, _try + 1)
  }
  if (!r.ok) { let e = ''; try { e = (await r.json()).error?.message || '' } catch { } throw new Error('Sheets ' + r.status + ' ' + e) }
  return r.json()
}
const A1 = (t) => "'" + String(t).replace(/'/g, "''") + "'"
// ---- Caché de lecturas: evita agotar la cuota de Google (429 "Read requests per minute").
//      Reusa lo leído por unos segundos; al escribir una pestaña se invalida su caché; si una lectura falla, devuelve lo cacheado (no vacío).
const _readCache = new Map(); const READ_TTL = 12000
function _invalidate(tab) { if (tab) _readCache.delete(String(tab)) }
async function readValues(tab, force) {
  const key = String(tab), c = _readCache.get(key)
  if (!force && c && Date.now() - c.ts < READ_TTL) return c.values
  try { const j = await _api('/values/' + encodeURIComponent(A1(tab)) + '?valueRenderOption=UNFORMATTED_VALUE'); const v = j.values || []; _readCache.set(key, { ts: Date.now(), values: v }); return v }
  catch (e) { if (c) return c.values; throw e }
}
// Lee VARIAS pestañas en UNA sola petición (batchGet). Reduce drásticamente el número de lecturas
// (p. ej. el respaldo pasa de ~20 lecturas a 2), evitando el error 429 de cuota. Cachea cada resultado.
async function readValuesBatch(tabs) {
  const qs = tabs.map((t) => 'ranges=' + encodeURIComponent(A1(t))).join('&')
  const j = await _api('/values:batchGet?' + qs + '&valueRenderOption=UNFORMATTED_VALUE')
  const vr = j.valueRanges || []
  return tabs.map((t, i) => { const v = (vr[i] && vr[i].values) || []; _readCache.set(String(t), { ts: Date.now(), values: v }); return v })
}
async function writeValues(tab, a1, values, raw) { _invalidate(tab); return _api('/values/' + encodeURIComponent(A1(tab) + '!' + a1) + '?valueInputOption=' + (raw ? 'RAW' : 'USER_ENTERED'), { method: 'PUT', body: JSON.stringify({ values }) }) }
async function appendValues(tab, values, raw) { _invalidate(tab); return _api('/values/' + encodeURIComponent(A1(tab) + '!A1') + ':append?valueInputOption=' + (raw ? 'RAW' : 'USER_ENTERED') + '&insertDataOption=INSERT_ROWS', { method: 'POST', body: JSON.stringify({ values }) }) }
async function clearValues(tab) { _invalidate(tab); return _api('/values/' + encodeURIComponent(A1(tab)) + ':clear', { method: 'POST', body: '{}' }) }
async function batchUpdateValues(data) { try { (data || []).forEach((d) => { const m = /^'?([^'!]+)'?!/.exec(d.range || ''); if (m) _invalidate(m[1].replace(/''/g, "'")) }) } catch { } return _api('/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }) }) }
// Títulos de pestañas cacheados: ensureTab se llama muchas veces por operación; sin caché eran muchas lecturas.
let _titlesCache = null, _titlesAt = 0
async function sheetTitles(force) {
  if (!force && _titlesCache && Date.now() - _titlesAt < 30000) return _titlesCache
  const j = await _api('?fields=sheets.properties.title')
  _titlesCache = (j.sheets || []).map((s) => s.properties.title); _titlesAt = Date.now()
  return _titlesCache
}
async function ensureTab(title, header) {
  const titles = await sheetTitles()
  if (!titles.includes(title)) {
    await _api(':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: [{ addSheet: { properties: { title } } }] }) })
    if (_titlesCache) _titlesCache.push(title)
    if (header) await writeValues(title, 'A1', [header])
  }
}
// Lee varias pestañas de una vez (para respaldos/consolidados). Devuelve { ok, values: {tab: filas} }.
export async function gReadTabs(tabs) {
  try { const arr = await readValuesBatch(tabs); const out = {}; tabs.forEach((t, i) => { out[t] = arr[i] }); return { ok: true, values: out } }
  catch (e) { return { ok: false, values: null, error: String(e && e.message || e) } }
}

/* ---- Helpers de dominio (equivalentes al backend) ---- */
const up = (s) => String(s == null ? '' : s).trim().toUpperCase()
const k4 = (a, b, c, d) => [a, b, c, d].map(up).join('|')
const pad12 = (a) => { const o = (a || []).slice(0, 12); while (o.length < 12) o.push(0); return o }
const colLetter = (n) => { let s = ''; n++; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26) } return s }

export async function gReadTab(tab) { try { const values = await readValues(tab); return { ok: true, values } } catch (e) { return { ok: false, values: null, error: String(e && e.message || e) } } }

/* ---- Histórico EN VIVO desde el libro EBP (se actualiza solo al avanzar el EBP) ---- */
const EBP_SHEET_ID = '1OZNU8e2P8D8Dewa0rz9fGL7B-h8RJ6_7XGGuUpro8wc'
const EBP_TABS = [{ names: ['UNIDADES COSTO VENTAS', 'UNIDADES VENTA COSTO'], year: 2026 }, { names: ['VENTA REAL 2025'], year: 2025 }]
const MES_NUM = { ene: 0, feb: 1, mar: 2, abr: 3, may: 4, jun: 5, jul: 6, ago: 7, sep: 8, sept: 8, oct: 9, nov: 10, dic: 11 }
async function readValuesFrom(sheetId, tab) {
  try {
    const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + sheetId + '/values/' + encodeURIComponent(A1(tab)), { headers: { Authorization: 'Bearer ' + _token } })
    if (!r.ok) return []
    const j = await r.json(); return j.values || []
  } catch { return [] }
}
// Normaliza texto para comparar rubros del EBP: mayúsculas y SIN acentos (ej. "LOGÍSTICO" → "LOGISTICO").
function _norm(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase() }

/* ===== TUMAR PERFORMANCE: real 2026 (ventas/costo/unidades por marca + gastos por línea), en USD (÷ TIPO DE CAMBIO del mes) ===== */
const TUMAR_SHEET_ID = '1kGWUjkDN32LGrMkhCqIvj9lEOg8ghn-yqkb8CD8817I'
function _tmZ() { return Array(12).fill(0) }
function _tmNum(v) { if (typeof v === 'number') return v; const n = parseFloat(String(v || '').replace(/\./g, '').replace(',', '.').replace(/[^0-9.\-]/g, '')); return isNaN(n) ? 0 : n }
function _tmMonth(v) { if (v == null || v === '') return -1; if (typeof v === 'number') { const d = new Date(Math.round((v - 25569) * 86400000)); return isNaN(d) ? -1 : d.getUTCMonth() } const m = String(v).match(/(\d{4})-(\d{2})/); if (m) return +m[2] - 1; const d = new Date(v); return isNaN(d) ? -1 : d.getUTCMonth() }
function _tmLineOf(concepto) { const c = _norm(concepto); if (c.includes('MARKETING')) return 'marketing'; if (c.includes('LOGISTICA')) return 'logistica'; if (c.includes('REPRESENTACION')) return 'viajes'; return 'admin' }
function _hidx(rows, name) { const h = (rows[0] || []).map((x) => String(x == null ? '' : x).trim().toUpperCase()); return h.indexOf(String(name).toUpperCase()) }
async function _tmRead(tab) { try { const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + TUMAR_SHEET_ID + '/values/' + encodeURIComponent(A1(tab)) + '?valueRenderOption=UNFORMATTED_VALUE', { headers: { Authorization: 'Bearer ' + _token } }); if (!r.ok) return []; const j = await r.json(); return j.values || [] } catch { return [] } }
export async function gTumarReal() {
  const [ucv, compras, tesor] = await Promise.all([_tmRead('UNIDADES COSTO VENTAS'), _tmRead('COMPRAS'), _tmRead('TESORERIA')])
  const marcas = {}, lines = { marketing: _tmZ(), viajes: _tmZ(), logistica: _tmZ(), comisiones: _tmZ(), admin: _tmZ() }
  const mesesSet = new Set()
  // Ventas / Costo / Unidades por marca y mes (USD = ARS ÷ TC)
  if (ucv.length > 1) {
    const iMonto = _hidx(ucv, 'Monto Vendido'), iCant = _hidx(ucv, 'Cantidad Vendida'), iCosto = _hidx(ucv, 'Costo de Venta'), iMar = _hidx(ucv, 'MARCA'), iMes = _hidx(ucv, 'MES'), iTC = _hidx(ucv, 'TIPO DE CAMBIO')
    ucv.slice(1).forEach((r) => {
      const mi = _tmMonth(r[iMes]); if (mi < 0) return; const tc = _tmNum(r[iTC]) || 1; const mar = String(r[iMar] || '').trim().toUpperCase(); if (!mar || mar === 'SIN MARCA') return
      const m = marcas[mar] || (marcas[mar] = { venta: _tmZ(), costo: _tmZ(), unid: _tmZ() })
      m.venta[mi] += _tmNum(r[iMonto]) / tc; m.costo[mi] += _tmNum(r[iCosto]) / tc; m.unid[mi] += _tmNum(r[iCant]); mesesSet.add(mi)
    })
  }
  // Gastos por línea (COMPRAS + TESORERIA), en USD
  // Columna de CATEGORÍA: en COMPRAS existen 'Concepto' (específico) y 'CONCEPTO' (categoría). Hay que usar la categoría (match exacto en MAYÚSCULAS), no la primera que haga _hidx.
  const _catIdx = (rows) => { const h = (rows[0] || []).map((x) => String(x == null ? '' : x).trim()); const i = h.indexOf('CONCEPTO'); return i >= 0 ? i : _hidx(rows, 'CONCEPTO') }
  const addGastos = (rows, impName) => { if (rows.length < 2) return; const iImp = _hidx(rows, impName), iMes = _hidx(rows, 'MES'), iTC = _hidx(rows, 'TIPO DE CAMBIO'), iCon = _catIdx(rows); rows.slice(1).forEach((r) => { const mi = _tmMonth(r[iMes]); if (mi < 0) return; const tc = _tmNum(r[iTC]) || 1; const usd = _tmNum(r[iImp]) / tc; const line = _tmLineOf(r[iCon]); (lines[line] || lines.admin)[mi] += usd; mesesSet.add(mi) }) }
  addGastos(compras, 'Importe')
  addGastos(tesor, 'Debe (CTE) (renglón)')
  const totalVenta = _tmZ(), totalCosto = _tmZ(), totalUnid = _tmZ()
  Object.values(marcas).forEach((m) => { for (let i = 0; i < 12; i++) { totalVenta[i] += m.venta[i]; totalCosto[i] += m.costo[i]; totalUnid[i] += m.unid[i] } })
  const decDone = mesesSet.has(11)
  return { ok: true, marcas, lines, totalVenta, totalCosto, totalUnid, mesesConDatos: mesesSet.size, decDone }
}
/* TUMAR: clientes reales + unidades 2026 por marca y mes (de VENTAS POR CLIENTE; la marca sale del artículo en UNIDADES COSTO VENTAS). */
export async function gTumarClientes() {
  const [ucv, vpc] = await Promise.all([_tmRead('UNIDADES COSTO VENTAS'), _tmRead('VENTAS POR CLIENTE')])
  const art2m = {}
  if (ucv.length > 1) {
    const iArt = _hidx(ucv, 'Cód. Artículo'), iMar = _hidx(ucv, 'MARCA')
    ucv.slice(1).forEach((r) => { const a = String(r[iArt] == null ? '' : r[iArt]).trim(); const m = String(r[iMar] || '').trim().toUpperCase(); if (a && m) art2m[a] = m })
  }
  const clientes = {}, mesesSet = new Set() // clientes[MARCA][CLIENTE] = [12] unidades 2026
  if (vpc.length > 1) {
    const iCli = _hidx(vpc, 'Razón social'), iArt = _hidx(vpc, 'Cód. Artículo'), iQty = _hidx(vpc, 'Cantidad'), iMes = _hidx(vpc, 'MES')
    vpc.slice(1).forEach((r) => {
      const mi = _tmMonth(r[iMes]); if (mi < 0) return
      const cli = String(r[iCli] || '').trim(); if (!cli) return
      const art = String(r[iArt] == null ? '' : r[iArt]).trim(); const mar = art2m[art]; if (!mar || mar === 'SIN MARCA') return
      const qty = _tmNum(r[iQty]); const bucket = clientes[mar] || (clientes[mar] = {}); const arr = bucket[cli] || (bucket[cli] = _tmZ())
      arr[mi] += qty; mesesSet.add(mi)
    })
  }
  const clientesByMarca = {}; Object.keys(clientes).forEach((m) => { clientesByMarca[m] = Object.keys(clientes[m]).sort((a, b) => clientes[m][b].reduce((s, v) => s + v, 0) - clientes[m][a].reduce((s, v) => s + v, 0)) })
  return { ok: true, clientes, clientesByMarca, mesesConDatos: mesesSet.size, decDone: mesesSet.has(11) }
}
/* TUMAR: gasto real 2026 por concepto (de COMPRAS + TESORERIA), en USD. Clave = concepto normalizado (sin acentos, mayúsculas). */
export async function gTumarGastos() {
  const [compras, tesor] = await Promise.all([_tmRead('COMPRAS'), _tmRead('TESORERIA')])
  const ref = {}, mesesSet = new Set()
  const add = (k, v) => { const n = _norm(k); if (!n) return; ref[n] = (ref[n] || 0) + v }
  if (compras.length > 1) { const iCon = _hidx(compras, 'Concepto'), iImp = _hidx(compras, 'Importe'), iMes = _hidx(compras, 'MES'), iTC = _hidx(compras, 'TIPO DE CAMBIO'); compras.slice(1).forEach((r) => { const mi = _tmMonth(r[iMes]); if (mi < 0) return; const tc = _tmNum(r[iTC]) || 1; add(r[iCon], _tmNum(r[iImp]) / tc); mesesSet.add(mi) }) }
  if (tesor.length > 1) { const iCon = _hidx(tesor, 'Desc. cuenta'), iImp = _hidx(tesor, 'Debe (CTE) (renglón)'), iMes = _hidx(tesor, 'MES'), iTC = _hidx(tesor, 'TIPO DE CAMBIO'); tesor.slice(1).forEach((r) => { const mi = _tmMonth(r[iMes]); if (mi < 0) return; const tc = _tmNum(r[iTC]) || 1; add(r[iCon], _tmNum(r[iImp]) / tc); mesesSet.add(mi) }) }
  return { ok: true, ref, mesesConDatos: mesesSet.size, decDone: mesesSet.has(11) }
}
// Extrae el año de una celda de fecha en cualquier formato del EBP: "may-25", "ene-26", "2026-01-01", "25/5/2026", serial, etc.
function _yearOf(cell) {
  const s = String(cell || '').trim()
  const m4 = s.match(/(19|20)\d{2}/); if (m4) return parseInt(m4[0], 10)
  const m2 = s.match(/[-/](\d{2})(?!\d)/); if (m2) return 2000 + parseInt(m2[1], 10)
  return null
}
// Referencia del EBP por rubro (ej. VIAJES, MK): 2026 de su pestaña + 2025 de "OTROS 2025". Total por marca y por SBU.
const _refCache = {}
async function _ebpRef(tab2026, rubroMatch) {
  const tabList = Array.isArray(tab2026) ? tab2026 : [tab2026, 'OTROS 2025']
  const ck = tabList.join(',') + '|' + rubroMatch
  if (_refCache[ck] && Date.now() - _refCache[ck].at < 60000) return _refCache[ck].val
  const out = { marca: {}, sbu: {} }
  const add = (bucket, key, year, val) => { const o = bucket[key] || (bucket[key] = {}); o[year] = (o[year] || 0) + val }
  for (const tab of tabList) {
    let rows = []
    for (let i = 0; i < 3; i++) { try { rows = await readValuesFrom(EBP_SHEET_ID, tab) } catch { rows = [] } if (rows && rows.length) break; await new Promise((r) => setTimeout(r, 400 * (i + 1))) }
    if (!rows || !rows.length) continue
    let hr = -1
    for (let i = 0; i < Math.min(rows.length, 10); i++) { const c = rows[i].map((x) => String(x || '').trim().toUpperCase()); if (c.includes('RUBRO') && (c.includes('MARCA') || c.includes('BRAND'))) { hr = i; break } }
    if (hr < 0) continue
    const H = rows[hr].map((x) => String(x || '').trim().toUpperCase())
    const idx = (cands) => { for (const c of cands) { const k = H.indexOf(c); if (k >= 0) return k } return -1 }
    const iT = idx(['TIPO']), iR = idx(['RUBRO']), iS = idx(['SBU', 'SBU ARCH']), iM = idx(['MARCA', 'BRAND']), iF = idx(['FECHA ARREGLADA', 'FECHA', 'MES']), iV = idx(['VALOR EN DOLARES', 'DOLARES', 'VALOR'])
    for (let r = hr + 1; r < rows.length; r++) {
      const row = rows[r]
      if (_norm(row[iR]).indexOf(rubroMatch) < 0) continue
      if (String(row[iT] || '').toUpperCase() === 'TAHO') continue
      const year = _yearOf(row[iF])
      if (!year) continue
      const val = Number(String(row[iV] || '').replace(/[^0-9.\-]/g, '')) || 0
      const mar = String(row[iM] || '').trim().toUpperCase(), sbu = String(row[iS] || '').trim().toUpperCase()
      if (mar && mar !== 'ADMINISTRACION') add(out.marca, mar, year, val)
      if (sbu) add(out.sbu, sbu, year, val)
    }
  }
  _refCache[ck] = { val: out, at: Date.now() }; return out
}
export const gViajesRef = () => _ebpRef('VIAJES', 'VIAJES')
export const gMkRef = () => _ebpRef('MK', 'MK')
// ABP 2027 por marca (de los archivos "ABP 2026_2027" por marca · hoja MK y VIAJES TOTAL): mk = marketing total, vn = venta neta, vj = viajes total.
const ABP2027_REF = {
  ALTRA: { mk: 49947, vn: 550520, vj: 3641 }, FJALLRAVEN: { mk: 0, vn: 0, vj: 0 }, HOKA: { mk: 506300, vn: 6497660, vj: 4367 },
  INJINJI: { mk: 12900, vn: 76897, vj: 242 }, NORDA: { mk: 40980, vn: 309643, vj: 726 }, ARIAT: { mk: 16577, vn: 816912, vj: 0 },
  BIRKENSTOCK: { mk: 289578, vn: 3788263, vj: 1900 }, BLUNDSTONE: { mk: 7733, vn: 45584, vj: 0 }, ECCO: { mk: 0, vn: 0, vj: 0 },
  'FLOWER MOUNTAIN': { mk: 0, vn: 0, vj: 0 }, UGG: { mk: 131099, vn: 335607, vj: 0 }, COTOPAXI: { mk: 8150, vn: 109985, vj: 0 },
  FITFLOP: { mk: 0, vn: 151210, vj: 0 }, FOAMERS: { mk: 11330, vn: 143414, vj: 0 }, 'GOORIN BROS': { mk: 0, vn: 657070, vj: 0 },
  KEEN: { mk: 8600, vn: 104367, vj: 0 }, MAMMUT: { mk: 15860, vn: 217695, vj: 0 },
}
export const gABP2027Ref = () => ({ ok: true, val: ABP2027_REF })
// Logística y Comisiones: 2025 vienen de la hoja "OTROS 2025" del EBP (su pestaña 2026 puede no existir; si existe, también se incluye).
export const gLogExpRef = () => _ebpRef('LOGISTICA', 'LOGISTIC')
export const gComisRef = () => _ebpRef('COMISIONES', 'COMISION')
// Gastos administrativos por SBU: 2026 de la pestaña "GASTOS…" + 2025 de "OTROS 2025". Rubro "Gastos Administrativos" (marca vacía → solo por SBU).
export const gGAdminRef = () => _ebpRef(['GASTOS ADMINISTRATIVOS', 'GASTOS ADMIN', 'GASTOS', 'OTROS 2025'], 'GASTOS')

// Referencia ABP del costo logístico (viene de los archivos ABP 2026_2027): % por marca (2026 y 2027) + ratio $ de muestras.
// Columnas de Config_LogRef: EMPRESA | SBU | MARCA | PCT2026 | PCT2027 | MUERATIO
const LOGREF_DEFAULT = {
  HOKA: { pct2026: 5.5, pct2027: 5.5, mue: 5 }, ALTRA: { pct2026: 6, pct2027: 6, mue: 36 }, INJINJI: { pct2026: 5, pct2027: 5, mue: 36 },
  FJALLRAVEN: { pct2026: 4, pct2027: 4, mue: 16 }, NORDA: { pct2026: 4, pct2027: 4, mue: 53 }, UGG: { pct2026: 5, pct2027: 5, mue: 8 },
  BIRKENSTOCK: { pct2026: 3.5, pct2027: 3.5, mue: 0 }, ECCO: { pct2026: 4, pct2027: 4, mue: 0 }, ARIAT: { pct2026: 5, pct2027: 5, mue: 0 },
  BLUNDSTONE: { pct2026: 5, pct2027: 5, mue: 0 }, MAMMUT: { pct2026: 5.5, pct2027: 5.5, mue: 6 }, KEEN: { pct2026: 5.5, pct2027: 5.5, mue: 0 },
  'GOORIN BROS': { pct2026: 5.5, pct2027: 5.5, mue: 0 }, COTOPAXI: { pct2026: 5.5, pct2027: 5.5, mue: 30 }, FITFLOP: { pct2026: 5.5, pct2027: 5.5, mue: 14 },
  FOAMERS: { pct2026: 5, pct2027: 5, mue: 0 },
}
export async function gLoadLogRef() {
  const out = { ...LOGREF_DEFAULT }
  try {
    const vals = await readValues('Config_LogRef')
    ;(vals || []).slice(1).forEach((r) => {
      const m = String(r[2] || '').trim().toUpperCase(); if (!m) return
      out[m] = { pct2026: Number(r[3]) || 0, pct2027: Number(r[4]) || 0, mue: Number(r[5]) || 0 }
    })
  } catch { }
  return { ok: true, val: out }
}

// Real acumulado 2026 del costo logístico de la venta (y ventas netas para el %), por marca y por SBU, desde el EBP.
let _logRef26 = null, _logRef26At = 0
export async function gLogRef2026() {
  if (_logRef26 && Date.now() - _logRef26At < 60000) return _logRef26
  const out = { marca: {}, sbu: {} }
  const ens = (b, k) => { if (!b[k]) b[k] = { log: 0, vn: 0 }; return b[k] }
  let rows = []
  for (let i = 0; i < 3; i++) { rows = await readValuesFrom(EBP_SHEET_ID, 'Evolucion SBU Data'); if (rows && rows.length) break; await new Promise((r) => setTimeout(r, 400 * (i + 1))) }
  if (rows && rows.length) {
    let hr = -1
    for (let i = 0; i < Math.min(rows.length, 10); i++) { const c = rows[i].map((x) => String(x || '').trim().toUpperCase()); if (c.includes('RUBRO') && (c.includes('MARCA') || c.includes('BRAND'))) { hr = i; break } }
    if (hr >= 0) {
      const H = rows[hr].map((x) => String(x || '').trim().toUpperCase())
      const idx = (cs) => { for (const c of cs) { const k = H.indexOf(c); if (k >= 0) return k } return -1 }
      const iT = idx(['TIPO']), iR = idx(['RUBRO']), iS = idx(['SBU']), iM = idx(['MARCA', 'BRAND']), iF = idx(['FECHA ARREGLADA', 'FECHA', 'MES']), iV = idx(['VALOR EN DOLARES', 'DOLARES', 'VALOR'])
      for (let r = hr + 1; r < rows.length; r++) {
        const row = rows[r]
        if (String(row[iT] || '').toUpperCase() === 'TAHO') continue
        const rub = _norm(row[iR])
        const isLog = rub.indexOf('COSTO LOGISTICO DE LA VENTA') >= 0
        const isVN = rub.indexOf('VENTAS NETAS') >= 0
        if (!isLog && !isVN) continue
        if (_yearOf(row[iF]) !== 2026) continue
        const val = Number(String(row[iV] || '').replace(/[^0-9.\-]/g, '')) || 0
        const mar = String(row[iM] || '').trim().toUpperCase(), sbu = String(row[iS] || '').trim().toUpperCase()
        if (mar) { const o = ens(out.marca, mar); if (isLog) o.log += val; else o.vn += val }
        if (sbu) { const o = ens(out.sbu, sbu); if (isLog) o.log += val; else o.vn += val }
      }
    }
  }
  _logRef26 = { ok: true, val: out }; _logRef26At = Date.now(); return _logRef26
}

let _histCache = null, _histAt = 0, _histPromise = null
async function _buildHistorico() {
  const out = [HIST_HEAD]
  // Otras empresas (TUMAR, TAHO, …): histórico importado por Excel y guardado en la hoja Historico (todo lo que NO sea ENERGY BRANDS).
  try { const tab = await readValues('Historico'); tab.slice(1).forEach((r) => { if (String(r[0] || '').trim().toUpperCase() !== 'ENERGY BRANDS') out.push(r) }) } catch { }
  let ebRows = 0
  for (const t of EBP_TABS) {
    let rows = []
    // Reintenta la lectura del EBP: un 429/red transitorio no debe dejar el histórico vacío
    for (const nm of t.names) { for (let intento = 0; intento < 3; intento++) { rows = await readValuesFrom(EBP_SHEET_ID, nm); if (rows && rows.length) break; await new Promise((r) => setTimeout(r, 500 * (intento + 1))) } if (rows && rows.length) break }
    let hr = -1
    for (let i = 0; i < Math.min(rows.length, 15); i++) { const cells = rows[i].map((x) => String(x || '').trim().toUpperCase()); if ((cells.includes('SBU') && (cells.includes('MARCA') || cells.includes('BRAND'))) || cells.join('|').indexOf('CLIENTE ARMONIZADO') >= 0 || cells.includes('BUYER')) { hr = i; break } }
    if (hr < 0) continue
    const H = rows[hr].map((x) => String(x || '').trim().toUpperCase())
    const idx = (cands, last) => { let f = -1; for (const c of cands) { for (let k = 0; k < H.length; k++) { if (H[k] === c) { if (last) f = k; else return k } } if (f >= 0 && !last) return f } return f }
    const iT = idx(['TIPO']), iR = idx(['RUBRO']), iS = idx(['SBU']), iM = idx(['MARCA', 'BRAND', 'ARCH']), iC = idx(['CLIENTE ARMONIZADO', 'BUYER', 'CLIENTE']), iV = idx(['VALOR EN DOLARES', 'DOLARES', 'VALOR']), iMes = idx(['FECHA ARREGLADA', 'MES', 'FECHA']), iP = idx(['PAIS'], true), iA = idx(['AÑO', 'ANO'])
    for (let r = hr + 1; r < rows.length; r++) {
      const row = rows[r]
      const cli = String(row[iC] || '').trim()
      const mar = String(row[iM] || '').trim()
      const tipo = up(row[iT]); if (tipo === 'TAHO') continue // EB = "SIN TAHO"; TAHO es empresa aparte
      const rub = String(row[iR] || '').trim().toUpperCase(); if (!(rub.indexOf('UNIDAD') >= 0 || rub.indexOf('COSTO') >= 0 || rub.indexOf('VENTA') >= 0)) continue
      if (!mar && !cli) continue
      const mm = String(row[iMes] || '').trim().toLowerCase().replace(' ', '-').split('-'); const mo = MES_NUM[mm[0]]; if (mo == null) continue
      const yr = (iA >= 0 && row[iA]) ? parseInt(row[iA], 10) : (mm[1] ? 2000 + parseInt(mm[1], 10) : t.year)
      const monto = Number(String(row[iV] || '').replace(/[^0-9.\-]/g, '')) || 0
      out.push(['ENERGY BRANDS', yr, String(row[iT] || ''), String(row[iR] || ''), String(row[iS] || ''), String(row[iM] || ''), yr + '-' + String(mo + 1).padStart(2, '0') + '-01', monto, cli, String(row[iP] || '')])
      ebRows++
    }
  }
  // Solo cachea si trajo datos del EBP; si vino vacío (cuota/red), NO envenena la caché y reintenta al próximo llamado
  if (ebRows > 0) { _histCache = out; _histAt = Date.now() }
  return out
}
export async function gHistorico() {
  if (_histCache && Date.now() - _histAt < 60000) return { ok: true, values: _histCache }
  // Deduplica llamadas simultáneas: todas las pantallas comparten una sola lectura del EBP
  if (!_histPromise) _histPromise = _buildHistorico().finally(() => { _histPromise = null })
  const out = await _histPromise
  return { ok: true, values: out }
}

/* ABP 2027 (plan) desde la hoja PLAN del EBP: suma Venta/Costo/Unidades por marca (solo EB = "SIN TAHO"). */
let _planCache = null, _planAt = 0
export async function gPlan2027() {
  if (_planCache && Date.now() - _planAt < 300000) return _planCache
  const rows = await readValuesFrom(EBP_SHEET_ID, 'PLAN')
  const out = {}
  let hr = -1
  for (let i = 0; i < Math.min(rows.length, 15); i++) { const c = rows[i].map((x) => String(x || '').trim().toUpperCase()); if (c.includes('SBU') && c.includes('MARCA')) { hr = i; break } }
  if (hr >= 0) {
    const H = rows[hr].map((x) => String(x || '').trim().toUpperCase())
    const idx = (cands) => { for (const c of cands) { const k = H.indexOf(c); if (k >= 0) return k } return -1 }
    const iT = idx(['TIPO']), iR = idx(['RUBRO']), iM = idx(['MARCA', 'BRAND', 'ARCH']), iV = idx(['VALOR EN DOLARES', 'VALOR'])
    for (let r = hr + 1; r < rows.length; r++) {
      const row = rows[r]; if (up(row[iT]) === 'TAHO') continue
      const mar = String(row[iM] || '').trim(); if (!mar) continue
      const rub = up(row[iR]); const monto = Number(String(row[iV] || '').replace(/[^0-9.\-]/g, '')) || 0
      const o = out[up(mar)] || (out[up(mar)] = { venta: 0, costo: 0, unidades: 0 })
      if (rub.indexOf('VENTA') >= 0) o.venta += monto; else if (rub.indexOf('COSTO') >= 0) o.costo += monto; else if (rub.indexOf('UNIDAD') >= 0) o.unidades += monto
    }
  }
  _planCache = { ok: true, map: out }; _planAt = Date.now(); return _planCache
}

/* Administradores: quién ve Gerencia y Combinaciones. yalik siempre es admin. */
export async function gLoadAdmins() {
  const v = await readValues('Config_Admins')
  return v.slice(1).map((r) => String(r[0] || '').trim().toLowerCase()).filter(Boolean)
}
export async function gSaveAdmins(emails) {
  await ensureTab('Config_Admins', ['EMAIL'])
  await clearValues('Config_Admins')
  const out = [['EMAIL'], ...emails.filter(Boolean).map((e) => [String(e).trim().toLowerCase()])]
  await writeValues('Config_Admins', 'A1', out)
  return { ok: true }
}

/* Marcas personalizadas (además de las predefinidas) */
export async function gLoadMarcas() {
  const v = await readValues('Config_Marcas')
  return v.slice(1).map((r) => String(r[0] || '').trim()).filter(Boolean)
}
export async function gSaveMarcas(list) {
  await ensureTab('Config_Marcas', ['MARCA'])
  await clearValues('Config_Marcas')
  await writeValues('Config_Marcas', 'A1', [['MARCA'], ...list.filter(Boolean).map((m) => [String(m).trim()])])
  return { ok: true }
}

export async function gLoadConfig() {
  const [emps, comb] = await Promise.all([readValues('Config_Empresas'), readValues('Config_Combinaciones')])
  const empresas = emps.slice(1).map((r) => r[0]).filter(Boolean)
  const combos = {}
  comb.slice(1).forEach((r) => { const em = r[0], sbu = r[1], m = r[2]; if (!em || !sbu || !m) return; (combos[em] = combos[em] || {}); (combos[em][sbu] = combos[em][sbu] || []).push(m) })
  return { ok: true, empresas, combos }
}

export async function gSaveConfig(empresa, combos) {
  await ensureTab('Config_Empresas', ['EMPRESA'])
  await ensureTab('Config_Combinaciones', ['EMPRESA', 'SBU', 'MARCA'])
  const emps = (await readValues('Config_Empresas')).slice(1).map((r) => r[0])
  if (empresa && emps.indexOf(empresa) < 0) await appendValues('Config_Empresas', [[empresa]])
  const all = await readValues('Config_Combinaciones')
  const header = all[0] || ['EMPRESA', 'SBU', 'MARCA']
  const kept = all.slice(1).filter((r) => String(r[0]) !== empresa)
  const added = []
  Object.keys(combos || {}).forEach((sbu) => (combos[sbu] || []).forEach((m) => added.push([empresa, sbu, m])))
  const out = [header, ...kept, ...added]
  await clearValues('Config_Combinaciones')
  await writeValues('Config_Combinaciones', 'A1', out)
  return { ok: true }
}

export async function gLoadAvatars() {
  try { const rows = await readValues('Cap_Avatares'); const map = {}; rows.slice(1).forEach((r) => { const em = String(r[0] || '').trim().toLowerCase(); if (em) map[em] = { avatar: r[1] || '', nombre: r[2] || '' } }); return map } catch { return {} }
}
export async function gSaveAvatar(email, avatar, nombre) {
  if (!email) return { ok: false }
  await ensureTab('Cap_Avatares', ['EMAIL', 'AVATAR', 'NOMBRE'])
  const all = await readValues('Cap_Avatares'); const header = all[0] || ['EMAIL', 'AVATAR', 'NOMBRE']
  const em = String(email).trim().toLowerCase()
  const kept = all.slice(1).filter((r) => String(r[0] || '').trim().toLowerCase() !== em)
  await clearValues('Cap_Avatares'); await writeValues('Cap_Avatares', 'A1', [header, ...kept, [email, avatar || '', nombre || '']])
  return { ok: true }
}

export async function gDeleteEmpresa(empresa) {
  // Quita la empresa de la configuración (lista + combinaciones) Y purga todas sus filas
  // capturadas en las hojas Cap_* para que no queden datos huérfanos bajo un nombre viejo.
  const em = String(empresa).trim().toUpperCase()
  const purgar = async (tab, headerDefault) => {
    try {
      const vals = await readValues(tab)
      if (!vals || !vals.length) return
      const header = vals[0] || headerDefault
      const kept = vals.slice(1).filter((r) => String(r[0] || '').trim().toUpperCase() !== em)
      if (kept.length !== vals.length - 1) { await clearValues(tab); await writeValues(tab, 'A1', [header, ...kept]) }
    } catch { }
  }
  await purgar('Config_Empresas', ['EMPRESA'])
  await purgar('Config_Combinaciones', ['EMPRESA', 'SBU', 'MARCA'])
  // Datos capturados (col 0 = empresa): se eliminan todas sus filas.
  for (const tab of ['Cap_Ventas', 'Cap_Producto', 'Cap_Categorias', 'Cap_Marketing', 'Cap_Logistica', 'Cap_Director', 'Cap_Estado', 'Cap_Colaboradores']) {
    await purgar(tab)
  }
  return { ok: true }
}

export async function gSaveRows(tab, empresa, usuario, rol, rows) {
  await ensureTab(tab, HEAD)
  const values = await readValues(tab)
  const idx = {}
  for (let r = 1; r < values.length; r++) idx[k4(values[r][0], values[r][1], values[r][2], values[r][3])] = r
  const data = [], appends = []
  rows.forEach((row) => {
    const key = k4(empresa, row.rubro, row.sbu, row.marca), meses = pad12(row.meses || [])
    if (idx[key] !== undefined) { const r = idx[key] + 1; data.push({ range: A1(tab) + '!E' + r + ':P' + r, values: [meses] }) }
    else appends.push([empresa, row.rubro, row.sbu, row.marca, ...meses])
  })
  if (data.length) await batchUpdateValues(data)
  if (appends.length) await appendValues(tab, appends)
  await registrar(usuario, rol, tab, empresa, rows.length + ' fila(s)')
  return { ok: true, filas: rows.length }
}

// Normaliza un nombre de cliente para cruzar entre fuentes (Monday ↔ EBP): sin acentos, mayúsculas,
// sin puntuación ni sufijos legales (S.A., SAS, C.A., INC, CORP, SRL, DE CV, NV, BV…).
export function normCliente(s) {
  let x = String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
  x = x.replace(/[.,"'’`]/g, ' ')
  x = x.replace(/\b(SOCIEDAD ANONIMA|S\s*A\s*S|S\s*A|C\s*A|LTDA|LTD|INC|CORP|CORPORATION|SRL|S\s*DE\s*R\s*L|SA DE CV|DE CV|NV|BV|S\s*R\s*L)\b/g, ' ')
  return x.replace(/\s+/g, ' ').trim()
}
// Mapa de armonización de clientes desde el EBP (hoja "BASE DE DATOS CLIENTE Y PAIS"):
// { map: {CLIENTE_NORMALIZADO: 'CLIENTE ARMONIZADO'}, pais: {CLIENTE_NORMALIZADO: 'PAIS'} }.
let _armCache = null, _armAt = 0
export async function gClientesArmonizados() {
  if (_armCache && Date.now() - _armAt < 300000) return _armCache
  const out = { ok: true, map: {}, pais: {}, armSet: {} }
  try {
    let rows = []
    for (let i = 0; i < 3; i++) { rows = await readValuesFrom(EBP_SHEET_ID, 'BASE DE DATOS CLIENTE Y PAIS'); if (rows && rows.length) break; await new Promise((r) => setTimeout(r, 400 * (i + 1))) }
    rows.slice(1).forEach((r) => {
      const cli = String(r[0] || '').trim(), arm = String(r[1] || '').trim(), pa = String(r[2] || '').trim()
      if (!cli || !arm) return
      const k = normCliente(cli); if (k) { out.map[k] = arm; if (pa) out.pais[k] = pa }
      const ka = normCliente(arm); if (ka) { if (!out.map[ka]) out.map[ka] = arm; if (pa && !out.pais[ka]) out.pais[ka] = pa; out.armSet[ka] = arm }
    })
  } catch { }
  _armCache = out; _armAt = Date.now(); return out
}

// Diccionario de nombre CORRECTO (armonizado) desde la pestaña Base_Clientes del ABP: { map: {NOMBRE_NORMALIZADO: 'CORRECTO'} }.
let _corrCache = null, _corrAt = 0
export async function gBaseCorrecto() {
  if (_corrCache && Date.now() - _corrAt < 300000) return _corrCache
  const out = { ok: true, map: {} }
  try {
    const j = await gReadTab('Base_Clientes')
    const rows = (j && j.ok && j.values) ? j.values.slice(1) : []
    rows.forEach((r) => { const nom = String(r[0] || '').trim(), cor = String(r[1] || '').trim(); if (!nom || !cor) return; const k = normCliente(nom); if (k && !out.map[k]) out.map[k] = cor })
  } catch { }
  _corrCache = out; _corrAt = Date.now(); return out
}

export async function gSaveHistorico(values) {
  await ensureTab('Historico', HIST_HEAD)
  const W = HIST_HEAD.length
  const hasHeader = up((values[0] || [])[0]).indexOf('EMPRESA') >= 0
  const incoming = (hasHeader ? values.slice(1) : values).map((r) => {
    const o = []; let vacia = true
    for (let i = 0; i < W; i++) { const v = (r && r[i] != null) ? r[i] : ''; if (v !== '') vacia = false; o.push(v) }
    return vacia ? null : o
  }).filter(Boolean)
  const nuevas = {}; incoming.forEach((r) => { nuevas[up(r[0])] = true })
  const cur = await readValues('Historico')
  const kept = cur.slice(1).filter((r) => { const em = up(r[0]); return em && !nuevas[em] })
  const out = [HIST_HEAD, ...kept, ...incoming]
  await clearValues('Historico')
  await writeValues('Historico', 'A1', out)
  return { ok: true, filas: incoming.length, total: out.length - 1 }
}

/* ===== Base de clientes: se lee DIRECTO de la hoja "BASE CLIENTES SF" de este mismo
   Sheet (columnas CLIENTE · CLIENTE ARMONIZADO · PAIS). Sin dependencia del EBP.
   El desplegable usa el CLIENTE ARMONIZADO (así concuerda con histórico y captura). */
function _idxCliente(H) {
  let k = H.findIndex((c) => c.indexOf('CLIENTE ARMONIZADO') >= 0)
  if (k < 0) k = H.findIndex((c) => c.indexOf('CLIENTE') >= 0)
  return k < 0 ? 0 : k
}
/* Una hoja de clientes POR EMPRESA (aislada). Energy Brands conserva "BASE CLIENTES SF";
   las demás usan "BASE CLIENTES <EMPRESA>" (ej. BASE CLIENTES TUMAR, BASE CLIENTES TAHO). */
const CLIENTES_TAB = { 'ENERGY BRANDS': 'BASE CLIENTES SF' }
const CLI_HEAD = ['CLIENTE', 'CLIENTE ARMONIZADO', 'PAIS']
function clientesTab(empresa) { const e = String(empresa || '').trim().toUpperCase(); return CLIENTES_TAB[e] || ('BASE CLIENTES ' + e) }
export async function gLoadClientes(empresa) {
  const tab = clientesTab(empresa)
  let v
  try { v = await readValues(tab) } catch { return { ok: true, clientes: [], tab } }
  if (!v || v.length < 2) return { ok: true, clientes: [], tab }
  const H = (v[0] || []).map((x) => String(x || '').trim().toUpperCase())
  const iC = _idxCliente(H)
  const set = new Set()
  for (let r = 1; r < v.length; r++) { const n = String((v[r] || [])[iC] || '').trim(); if (n) set.add(n) }
  return { ok: true, clientes: [...set].sort((a, b) => a.localeCompare(b)), tab }
}
export async function gAddCliente(empresa, nombre) {
  const n = String(nombre || '').trim(); if (!n) return { ok: false }
  const tab = clientesTab(empresa)
  await ensureTab(tab, CLI_HEAD)
  const v = await readValues(tab)
  const H = (v[0] || []).map((x) => String(x || '').trim().toUpperCase())
  const iC = _idxCliente(H)
  const exists = v.slice(1).some((r) => up(r[iC]) === up(n))
  // Se agrega en CLIENTE y en CLIENTE ARMONIZADO (mismo nombre); PAIS vacío
  if (!exists) await appendValues(tab, [[n, n, '']])
  return { ok: true, added: exists ? 0 : 1 }
}

/* ===== Estado del modelo (clave/valor JSON) por empresa =====
   Guarda en la hoja Cap_Estado todo lo que antes vivía solo en localStorage:
   % por cliente-categoría, inventario, precios por temporada, comisiones,
   gastos administrativos, costos logísticos, cash flow, crecimientos, etc.
   Cada fila = EMPRESA · CLAVE (nombre del store) · VALOR (JSON en texto). */
export async function gLoadEstado(empresa) {
  await ensureTab('Cap_Estado', ['EMPRESA', 'CLAVE', 'VALOR'])
  const v = await readValues('Cap_Estado')
  const map = {}
  for (let r = 1; r < v.length; r++) { const row = v[r]; if (up(row[0]) !== up(empresa)) continue; const clave = String(row[1] || ''); if (clave) map[clave] = String(row[2] == null ? '' : row[2]) }
  return { ok: true, map }
}
/* Espejo para Energy Brands / TUMAR: lo que TAHO planea comprarles (de las compras por proveedor que captura TAHO en Producto). */
export async function gTahoCompras() {
  const est = await gLoadEstado('TAHO')
  let temp = {}; try { temp = JSON.parse((est.map || {})['temp'] || '{}') } catch { }
  let prod = []; try { prod = await readValues('Cap_Producto') } catch { }
  const pnum = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isNaN(n) ? 0 : n }
  const auc = {} // MARCA -> [12] AUC de TAHO
  for (let r = 1; r < prod.length; r++) { const row = prod[r]; if (!row) continue; if (up(row[0]) !== 'TAHO' || up(row[1]) !== 'AUC') continue; const mar = up(row[3]); auc[mar] = Array.from({ length: 12 }, (_, m) => pnum(row[4 + m])) }
  const out = { EB: { unid: _tmZ(), usd: _tmZ(), marcas: {} }, TU: { unid: _tmZ(), usd: _tmZ(), marcas: {} } }
  const add = (prov, marca, m, u) => { const o = out[prov]; if (!o) return; const a = (auc[up(marca)] || [])[m] || 0; o.unid[m] += u; o.usd[m] += u * a; const mm = o.marcas[marca] || (o.marcas[marca] = { unid: _tmZ(), usd: _tmZ() }); mm.unid[m] += u; mm.usd[m] += u * a }
  Object.keys(temp).forEach((k) => {
    let mt = k.match(/^CPP\|([^|]+)\|(EB|TU)\|(SS28|FW28|SS29)\|(\d+)$/)
    if (mt) { add(mt[2], mt[1], +mt[4], pnum(temp[k])); return }
    mt = k.match(/^CP2027P\|([^|]+)\|(EB|TU)\|([ND])$/) // compras de fin de 2027 → llegan en enero
    if (mt) add(mt[2], mt[1], 0, pnum(temp[k]))
  })
  return { ok: true, ...out }
}
export async function gSaveEstado(empresa, clave, valor) {
  await ensureTab('Cap_Estado', ['EMPRESA', 'CLAVE', 'VALOR'])
  const valStr = typeof valor === 'string' ? valor : JSON.stringify(valor)
  const v = await readValues('Cap_Estado')
  let row = -1
  for (let r = 1; r < v.length; r++) { if (up(v[r][0]) === up(empresa) && String(v[r][1] || '') === String(clave)) { row = r; break } }
  if (row >= 0) await writeValues('Cap_Estado', 'A' + (row + 1) + ':C' + (row + 1), [[empresa, clave, valStr]], true)
  else await appendValues('Cap_Estado', [[empresa, clave, valStr]], true)
  return { ok: true }
}

// Bitácora de Kai: registra cada pregunta del usuario (fecha, quién, empresa, rol, pregunta, si se resolvió) en la pestaña Kai_Log.
export async function gLogKai(email, nombre, empresa, rol, pregunta, resuelta) {
  try {
    if (!_token) return
    await ensureTab('Kai_Log', ['FECHA', 'EMAIL', 'NOMBRE', 'EMPRESA', 'ROL', 'PREGUNTA', 'RESUELTA'])
    await appendValues('Kai_Log', [[new Date().toISOString().slice(0, 19).replace('T', ' '), email || '', nombre || '', empresa || '', rol || '', pregunta || '', resuelta ? 'Sí' : 'No']], true)
  } catch { }
}

// Respaldo de reportes: escribe (reemplazando) una matriz de filas en una pestaña del Sheet.
export async function gWriteReport(tab, aoa) {
  await ensureTab(tab, (aoa && aoa[0]) || ['Reporte'])
  await clearValues(tab)
  await writeValues(tab, 'A1', aoa && aoa.length ? aoa : [['(sin datos)']], true)
  return { ok: true, filas: (aoa || []).length }
}

/* Bitácora y Colaboradores usan gSaveRows con esquema genérico (ya definido en la app). */
async function registrar(usuario, rol, tab, empresa, detalle) {
  try {
    await ensureTab('Registro', ['Fecha/Hora', 'Usuario', 'Empresa', 'Rol', 'Pestaña', 'Detalle'])
    await appendValues('Registro', [[new Date().toISOString(), usuario || '', empresa || '', rol, tab, detalle]])
  } catch { }
}
