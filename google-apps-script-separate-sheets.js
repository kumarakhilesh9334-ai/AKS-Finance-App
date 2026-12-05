/**
 * AKS Finance — Google Apps Script (SEPARATE SHEETS)
 * Stock data is in a SEPARATE spreadsheet for faster load times.
 * All other data is in the main spreadsheet.
 */

const SPREADSHEET_ID   = '10mkkgm0DH6gEFfbgkEvnULEnqdMo1ZmekKWf-iqF6EM';
const DATA_SHEET       = 'Data';
const UNAPP_LOAN_SHEET = 'Unapproved_Loan';
const UNAPP_EMI_SHEET  = 'Unapproved_EMI';
const INPUT_SHEET      = 'Input';
const LOGGED_EMI_SHEET     = 'logged EMI';
const USERS_SHEET          = 'Users';
const REVISED_DATES_SHEET  = 'Revised_Dates';
const LOCK_STATUS_SHEET    = 'LockAppStatus';
const STOCK_SHEET          = 'Stock';
const CODE_TO_SIM_SHEET    = 'codeToSim';
const CUSTOMER_DETAIL_SHEET = 'customerDetail';

// Column map for Data tab (0-based, column A = 0)
const C = {
  billDate:0,loanId:1,customerName:2,phone:3,aadhaarPan:4,model:5,deviceType:6,
  mobileAmount:7,downPayment:8,processingFee:9,interest:10,emiDuration:11,
  emiStartDate:12,totalAmount:13,totalEmi:14,monthlyEmi:15,customerId:16,
  guarantor:17,maxInterestDiscount:18,rateOfInterest:19,financeAmount:20,
  appLockCharge:21,akShare:22,aksShare:23,akAmount:24,akPaidToKunal:25,
  aksAmount:26,aksPaidToKunal:27,nextEmiDate:28,lastEmiDate:29,
  remainingPrincipal:30,remainingInterest:31,totalPending:32,
  receivedPrincipal:33,receivedInterest:34,receivedTotal:35,
  numReceivedEmi:36,emiCompleted:37,lateEmis:38,latePaymentFine:39,
  earlyClosing:40,extraEmiReceived:41,recoveryCharge:42,lockingApp:43,
  lockingAppCode:44,lockRemoved:45,defaulted:46,defaultComment:47,finalRoi:48,
  emi1:49,emi2:50,emi3:51,emi4:52,emi5:53,emi6:54,emi7:55,emi8:56,
  emiDate1:57,emiDate2:58,emiDate3:59,emiDate4:60,emiDate5:61,emiDate6:62,
  emiDate7:63,emiDate8:64,emiMisc1:65,emiMisc2:66,emiMisc3:67,emiMisc4:68,
  emiMisc5:69,emiMisc6:70,emiMisc7:71,emiMisc8:72,cashflow1:73,cashflow2:74,
  cashflow3:75,cashflow4:76,cashflow5:77,cashflow6:78,cashflow7:79,cashflow8:80,
  akShareOfEmi:81,aksShareOfEmi:82,driveLink:83,downPaymentPct:84,
  revisedDateData:85,helper1:86,
  welcomeMsgText:87,emiMsgText:88,lastDateMsgText:89,thankYouMsgText:90,loanClosingMsgText:91,
  revisedDateMsg:92,
};

// ── Per-execution timing ───────────────────────────────────────────────────
// Every GET carries a `_t` object so the client can split the wall-clock time
// it observed into "script execution" vs "Google front-end + redirect hops".
// Marks are DELTAS in ms since the previous mark, so they read directly from
// the response body without doing arithmetic.
//
// tmEnd() runs when jsonResponse() is called, so `total` covers everything up
// to that point and EXCLUDES the final JSON.stringify below. Note that
// readLoansSlim/readAllLoans stringify the payload once already (the
// cache-size check, timed as `str`) and jsonResponse stringifies it a second
// time — add `str` again for the true serialization cost.
let _T = null;
function tmStart()   { _T = { t0: Date.now(), last: Date.now(), out: {} }; }
function tm(name)    { if (!_T) return; const n = Date.now(); _T.out[name] = n - _T.last; _T.last = n; }
function tmFlag(k,v) { if (_T) _T.out[k] = v; }
function tmEnd()     { if (!_T) return null; const o = _T.out; o.total = Date.now() - _T.t0; _T = null; return o; }

// ── Config-driven sheet bounds ─────────────────────────────────────────────
// Config!A = tab name, Config!B = rows in that tab, Config!C = columns in that
// tab. getLastRow()/getLastColumn() each cost a separate round-trip to Google's
// servers (~100-400 ms) no matter how small the tab is, so the small tabs read
// their bounds from Config and ask for the exact rectangle in ONE getRange().
//
// _CFG_BOUNDS is filled at most once per execution. Apps Script hands every run
// a fresh global scope, so a stale value can never leak into the next run.
//
// A missing Config entry, an unreadable Config tab, or a count that no longer
// matches the sheet all fall back to getLastRow()/getLastColumn() - the slow
// path of today. A wrong Config costs speed, never data: rows are over-read (one
// blank row, which every filter below discards) instead of truncated, and
// `minCols` stops a column count that under-counts from cutting off a column
// the mapping code actually dereferences.
let _CFG_BOUNDS = null;

function configBounds(ss) {
  if (_CFG_BOUNDS) return _CFG_BOUNDS;
  const map = {};
  try {
    const cfg = ss.getSheetByName('Config');
    if (cfg) {
      // Read from row 1 so it does not matter whether row 1 holds a header or
      // your first entry: a text header simply fails the numeric test below.
      const vals = cfg.getRange('A1:C100').getValues();
      for (let i = 0; i < vals.length; i++) {
        const name = String(vals[i][0] || '').trim();
        const n = parseInt(vals[i][1], 10);
        const c = parseInt(vals[i][2], 10);
        if (name && n > 0 && c > 0) map[name] = { rows: n, cols: c };
      }
    }
  } catch (e) { /* unreadable Config -> every tab uses the real bounds */ }
  _CFG_BOUNDS = map;
  return map;
}

// Reads data rows from `startRow` down. Three attempts:
//   1. Config rows x max(cols, minCols)  - the count is taken as-is.
//   2. (rows - 1) x same cols            - Config counted the header row too,
//                                          or the grid was trimmed to the used
//                                          range so row rows+1 does not exist.
//   3. getDataRange(), minus the rows above `startRow`
//                                          - Config is missing or simply wrong.
// `minCols` only ever applies to attempts 1 and 2, where Config is the authority
// and could under-count; on attempt 3 the sheet itself is the authority.
function readDataRows(sheet, startRow, b, minCols, p) {
  if (b && b.rows > 0 && b.cols > 0) {
    const cols = Math.max(b.cols, minCols);
    try {
      const rows = sheet.getRange(startRow, 1, b.rows, cols).getValues();
      if (p) tm(p + 'values');
      return rows;
    } catch (e1) {
      try {
        const rows = sheet.getRange(startRow, 1, b.rows - 1, cols).getValues();
        if (p) tm(p + 'values');
        return rows;
      } catch (e2) { /* Config no longer matches this sheet */ }
    }
  }
  // Old behaviour: one getDataRange() + one getValues(), then drop the header.
  // A `fallback` mark in the profile means this tab had no usable Config row.
  if (p) tm(p + 'fallback');
  const rows = sheet.getDataRange().getValues().slice(startRow - 1);
  if (p) tm(p + 'values');
  return rows;
}

// Row count for a bounded getRange() that the caller writes itself. Needed by
// the handleGet loan reads, which sit between two existing tm() marks and
// therefore cannot go through readDataRows' marked path without changing the
// _t key set timing-test asserts.
function dataRowCount(sheet, startRow, b) {
  if (b && b.rows > 0) return b.rows;
  return Math.max(sheet.getLastRow() - startRow + 1, 0);
}

// ── GET ───────────────────────────────────────────────────────────────────
// The real handler, renamed out of doGet so pushSnapshot() can call it and the
// snapshot can never drift from what the API serves. `jsonResponse` is shadowed
// by an identity shim, so this returns the response OBJECT and doGet() wraps it
// for the wire. `opts.internal` is supplied ONLY by pushSnapshot() from inside
// this script — no request parameter can ever reach it — which is what lets
// internal reads skip PIN verification without opening a bypass from outside.
function handleGet(e, opts) {
  const jsonResponse = o => o;
  const internal = !!(opts && opts.internal);
  const action = (e && e.parameter && e.parameter.action) || '';

  // Open spreadsheet ONCE for all handlers
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  tm('open');

  // ── Auth check: all actions except readUsers require a signed-in session ──
  // Skipped only for in-script calls (pushSnapshot); `internal` is not
  // reachable from any request parameter. readUsers is the one exemption: the
  // sign-in screen needs the directory before any session exists.
  if (!internal && action !== 'readUsers') {
    if (!authUserFromParams_(ss, e && e.parameter)) {
      return jsonResponse({ok:false, error:'Unauthorized'});
    }
  }
  tm('auth');

  // ── Slim: card columns only (49 cols) — instant card rendering ──────
  if (action === 'readLoansSlim') {
    try {
      const cache = CacheService.getScriptCache();
      const cached = cache.get('loans_slim');
      tm('cache');
      if (cached) {
        const fromCache = JSON.parse(cached);
        tm('parse');
        tmFlag('cached', true);
        return jsonResponse({ok:true, loans: fromCache});
      }
      tmFlag('cached', false);

      const sheet = ss.getSheetByName(DATA_SHEET);
      if (!sheet) return jsonResponse({ok:true,loans:[]});
      const b   = configBounds(ss)[DATA_SHEET];
      let nRows = dataRowCount(sheet, 2, b);
      if (nRows < 1) return jsonResponse({ok:true,loans:[]});
      tm('meta');
      let raw;
      try   { raw = sheet.getRange(2, 1, nRows, 49).getValues(); }
      catch (e) { raw = sheet.getRange(2, 1, dataRowCount(sheet, 2, null), 49).getValues(); }
      tm('read');
      const loans = raw
        .filter(r => r[C.loanId] && String(r[C.loanId]).trim())
        .map(r => {
          // AU is text: blank = active, "Defaulted" = worst, "Settled" = the
          // milder terminal state (device handed to the shop). Defaulted wins
          // if a sheet ever carries both flags.
          const defaultFlag  = String(r[C.defaulted]||'').trim().toLowerCase();
          const isDefaulted  = defaultFlag === 'defaulted';
          const isSettled    = defaultFlag === 'settled';
          const emiCompleted = String(r[C.emiCompleted]||'').trim().toUpperCase() === 'YES';
          let status = 'Active';
          if (emiCompleted) status = 'Closed';
          if (isSettled)    status = 'Settled';
          if (isDefaulted)  status = 'Defaulted';
          return {
            loanId:          String(r[C.loanId]).trim(),
            customerName:    String(r[C.customerName]||'').trim(),
            monthlyEmi:      parseFloat(r[C.monthlyEmi])||0,
            nextEmiDate:     fmtDate(r[C.nextEmiDate]),
            billDate:        fmtDate(r[C.billDate]),
            model:           String(r[C.model]||'').trim(),
            lateEmis:        parseInt(r[C.lateEmis])||0,
            numReceivedEmi:  parseInt(r[C.numReceivedEmi])||0,
            emiDuration:     parseInt(r[C.emiDuration])||0,
            akShare:         parseFloat(r[C.akShare])||0,
            aksShare:        parseFloat(r[C.aksShare])||0,
            extraEmiReceived:parseFloat(r[C.extraEmiReceived])||0,
            emiStartDate:    fmtDate(r[C.emiStartDate]),
            lastEmiDate:     fmtDate(r[C.lastEmiDate]),
            phone:           (r[C.phone] instanceof Date) ? '' : String(r[C.phone]||'').trim(),
            aadhaarPan:      (r[C.aadhaarPan] instanceof Date) ? '' : String(r[C.aadhaarPan]||'').trim(),
            defaultComment:  String(r[C.defaultComment]||'').trim(),
            guarantor:       String(r[C.guarantor]||'').trim(),
            isDefaulted, isSettled, emiCompleted, status, _slim:true,
          };
        });
      tm('map');
      const loansSlimStr = JSON.stringify(loans);
      tm('str');
      // Never cache an empty result: rows surviving the filter but no loanId is
      // an anomaly, not proof the sheet is empty. Caching it (even for 15s) let
      // a degraded read get served to every client that asked next.
      if (loans.length && loansSlimStr.length <= 95000) cache.put('loans_slim', loansSlimStr, 15);
      return jsonResponse({ok:true, loans});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Full loan data for all loans (93 cols + miscType enrichment) ────
  if (action === 'readAllLoans') {
    try {
      const cache = CacheService.getScriptCache();
      const cached = cache.get('loans_full');
      tm('cache');
      if (cached) {
        const fromCache = JSON.parse(cached);
        tm('parse');
        tmFlag('cached', true);
        return jsonResponse({ok:true, loans: fromCache});
      }
      tmFlag('cached', false);

      const sheet = ss.getSheetByName(DATA_SHEET);
      if (!sheet) return jsonResponse({ok:true,loans:[]});
      const nCols = 93;
      const b   = configBounds(ss)[DATA_SHEET];
      let nRows = dataRowCount(sheet, 2, b);
      if (nRows < 1) return jsonResponse({ok:true,loans:[]});
      tm('meta');
      let raw;
      try   { raw = sheet.getRange(2, 1, nRows, nCols).getValues(); }
      catch (e) { raw = sheet.getRange(2, 1, dataRowCount(sheet, 2, null), nCols).getValues(); }
      tm('read');
      const loans = raw.filter(r => r[C.loanId] && String(r[C.loanId]).trim()).map(r => buildFullLoan(r));
      tm('build');

      // Merge lock-app-removed status from LockAppStatus tab (Data stays read-only)
      const lockMap = getCachedLockStatusMap(ss);
      if (Object.keys(lockMap).length) loans.forEach(loan => {
        if (lockMap[loan.loanId]) loan.lockRemoved = true;
      });
      tm('lock');

      // Enrich all loans with miscType from logged EMI sheet (eliminates per-card round-trip)
      try {
        const byLoan = getCachedEmiLogByLoan(ss);
        loans.forEach(loan => applyMiscTypes(loan, byLoan));
      } catch(e) { /* non-critical */ }
      tm('emi');

      const loansStr = JSON.stringify(loans);
      tm('str');
      // As with loans_slim: an empty payload is never authoritative, and this
      // one would have been served for 10 minutes.
      if (loans.length && loansStr.length <= 95000) cache.put('loans_full', loansStr, 600);
      return jsonResponse({ok:true, loans});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Full detail for one loan — on card click ────────────────────────
  if (action === 'readLoanDetail') {
    const loanId = (e.parameter && e.parameter.loanId) || '';
    try {
      const cache = CacheService.getScriptCache();
      const ck = loanDetailCacheKey(loanId);
      const hit = cache.get(ck);
      if (hit) {
        try { return jsonResponse({ ok:true, loan: JSON.parse(hit) }); } catch(e) { /* rebuild */ }
      }

      const sheet = ss.getSheetByName(DATA_SHEET);
      if (!sheet) return jsonResponse({ok:false,error:'No data'});
      const b     = configBounds(ss)[DATA_SHEET];
      const nRows = dataRowCount(sheet, 2, b);
      if (nRows < 1) return jsonResponse({ok:false,error:'No data'});
      // The full loan row needs every column; a Config count that under-counts is
      // raised to the 93 the mapping reads, and an over-count is caught below.
      const nCols = (b && b.cols > 0) ? Math.max(b.cols, 93) : sheet.getLastColumn();

      // Targeted lookup: read only the loanId column to locate the row, then read
      // that single row. Previously this read every row x every column and searched
      // in JS, which cost 4-5s per card click.
      let ids;
      try   { ids = sheet.getRange(2, C.loanId + 1, nRows, 1).getValues(); }
      catch (e) { ids = sheet.getRange(2, C.loanId + 1, dataRowCount(sheet, 2, null), 1).getValues(); }
      const want = String(loanId).trim();
      let rel = -1;
      for (let i = 0; i < ids.length; i++) {
        if (String(ids[i][0] || '').trim() === want) { rel = i; break; }
      }
      if (rel === -1) return jsonResponse({ok:false,error:'Not found'});

      let row;
      try   { row = sheet.getRange(rel + 2, 1, 1, nCols).getValues()[0]; }
      catch (e) { row = sheet.getRange(rel + 2, 1, 1, sheet.getLastColumn()).getValues()[0]; }
      const loan = buildFullLoan(row);

      // Merge lock-app-removed status from LockAppStatus tab (Data stays read-only)
      const lockMap = getCachedLockStatusMap(ss);
      if (lockMap[loanId]) loan.lockRemoved = true;

      // Enrich slots with miscType from logged EMI sheet
      try { applyMiscTypes(loan, getCachedEmiLogByLoan(ss)); } catch(e) { /* non-critical */ }

      // Enrich with revised dates for this loan
      try { loan.revisedDates = getCachedRevisedDatesFor(ss, loanId); } catch(e) { /* non-critical */ }

      cachePutIfSmall(cache, ck, loan, DETAIL_CACHE_TTL);
      return jsonResponse({ok:true, loan});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Read all revised dates (lightweight, for Log EMI tab) ──────────
  if (action === 'readRevisedDates') {
    try {
      return jsonResponse({ok:true, dates: readAllRevisedDates(ss)});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Read pending submissions ────────────────────────────────────────
  if (action === 'readPending') {
    try {
      return jsonResponse({ok:true, pending:readAllPending(ss)});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Read approved partials (for partial payments) ──────────────────
  if (action === 'readApprovedPartials') {
    try {
      const sheet = ss.getSheetByName(UNAPP_EMI_SHEET);
      tm('part.sheet');
      if (!sheet) return jsonResponse({ok:true, partials:[]});
      const b = configBounds(ss)[UNAPP_EMI_SHEET];
      tm('part.cfg');
      // 19 columns: Notes (18) carries the Mobile Jabt recovery marker, and the
      // client needs it to know the charge was already deducted from an approved
      // partial receipt.
      const rows = readDataRows(sheet, 2, b, 19, 'part.');
      // Every approved row still in Unapproved_EMI is a partial contribution:
      // full EMIs are logged and deleted, so only incomplete ones remain.
      const stdByLoan = {};
      const stdFor = (loanId) => {
        if (!Object.prototype.hasOwnProperty.call(stdByLoan, loanId)) {
          stdByLoan[loanId] = loanMonthlyEmi_(ss, loanId);
        }
        return stdByLoan[loanId];
      };
      const partials = rows
        .filter(r => String(r[1] || '').toLowerCase().trim() === 'approved')
        .map(r => {
          const amount = parseFloat(r[15])||0;
          const misc = parseFloat(r[14])||0;
          const loanId = String(r[5]||'').replace(/_\d+$/,'');
          return {
            id: String(r[0]), loanId: loanId,
            emiId: String(r[5]||'').trim(),
            customerName: r[6], emiNum: Number(r[9])||0, emiDate: fmtDate(r[10]),
            receivedDate: fmtDate(r[13]), amount: amount, misc: misc,
            // Cashflow - MISC is the EMI this receipt works towards; the loan's
            // monthly EMI wins when available (older rows may lack a usable MISC).
            expected: stdFor(loanId) || Math.max(0, amount - misc),
            miscType: String(r[16]||'').trim(),
            notes: String(r[18]||'').trim(),
          };
        });
      tm('part.filter');
      return jsonResponse({ok:true, partials});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Read customer details ───────────────────────────────────────────
  if (action === 'readCustomerDetails') {
    try {
      const cache = CacheService.getScriptCache();
      const cached = cache.get('customer_details');
      if (cached) {
        try { return jsonResponse({ok:true, customerDetails: JSON.parse(cached)}); } catch(e) {}
      }
      const sheet = ss.getSheetByName(CUSTOMER_DETAIL_SHEET);
      if (!sheet) return jsonResponse({ok:true, customerDetails:{}});
      const rows = readDataRows(sheet, 2, configBounds(ss)[CUSTOMER_DETAIL_SHEET], 8, 'custDetail.');
      const map = {};
      rows.forEach(r => {
        const key = String(r[0] || '').trim().toUpperCase().replace(/\s/g, '');
        if (!key) return;
        map[key] = {
          yob: r[1] || '',
          landlord: r[2] || '',
          husband: r[3] || '',
          father: r[4] || '',
          pincode: r[5] || '',
          district: r[6] || '',
          area: r[7] || '',
          colony: r[8] || ''
        };
      });
      const str = JSON.stringify(map);
      if (str.length <= 95000) cache.put('customer_details', str, 600);
      return jsonResponse({ok:true, customerDetails: map});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Read users ──────────────────────────────────────────────────────
  if (action === 'readUsers') {
    try {
      return jsonResponse({ok:true, users:readAllUsersPublic(ss)});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Read blocked usernames (for admin Unblock button) ────────────────
  if (action === 'readBlockedUsers') {
    const props = ScriptProperties.getProperties();
    const blocked = Object.keys(props)
      .filter(k => k.startsWith('blocked_'))
      .map(k => k.replace('blocked_', ''));
    return jsonResponse({ok:true, blocked});
  }

  // ── Read message templates (columns CJ:CN, row 1) ───────────────────
  if (action === 'readMessageTemplates') {
    try {
      const sheet = ss.getSheetByName(DATA_SHEET);
      if (!sheet) return jsonResponse({ok:false, error:'Data sheet not found'});
      const nCols = sheet.getLastColumn();
      // CJ=88, CN=92 — if sheet is narrower, return empty
      if (nCols < 88) return jsonResponse({ok:true, templates:{welcome:'',emiReminder:'',lastDate:'',thankYou:'',loanClosing:''}});
      const endCol = Math.min(nCols, 92);
      const row    = sheet.getRange(1, 88, 1, endCol - 87).getValues()[0];
      return jsonResponse({ok:true, templates:{
        welcome:     String(row[0]||''),
        emiReminder: String(row[1]||''),
        lastDate:    String(row[2]||''),
        thankYou:    String(row[3]||''),
        loanClosing: String(row[4]||''),
      }});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Read all loans for message generation (92 cols, includes CJ:CN) ─
  if (action === 'readAllLoansForMsgs') {
    try {
      const sheet = ss.getSheetByName(DATA_SHEET);
      if (!sheet) return jsonResponse({ok:true, loans:[]});
      const nCols = 93; // up to revisedDateMsg (index 92)
      const b   = configBounds(ss)[DATA_SHEET];
      let nRows = dataRowCount(sheet, 2, b);
      if (nRows < 1) return jsonResponse({ok:true, loans:[]});
      let raw;
      try   { raw = sheet.getRange(2, 1, nRows, nCols).getValues(); }
      catch (e) { raw = sheet.getRange(2, 1, dataRowCount(sheet, 2, null), nCols).getValues(); }
      const loans = raw.map(r => buildFullLoan(r));
      // Merge lock-app-removed status from LockAppStatus tab (Data stays read-only)
      const lockMap = readLockStatus(ss);
      if (Object.keys(lockMap).length) loans.forEach(loan => {
        if (lockMap[loan.loanId]) loan.lockRemoved = true;
      });
      return jsonResponse({ok:true, loans});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Read Config sheet (lastMessageSent from B3) ────────────────────
  if (action === 'readConfig') {
    try {
      const sheet = ss.getSheetByName('Config');
      if (!sheet) return jsonResponse({ok:true, lastMessageSent:''});
      const val = sheet.getRange('B3').getValue();
      const lastMessageSent = (val instanceof Date && !isNaN(val))
        ? Utilities.formatDate(val, 'IST', 'yyyy-MM-dd')
        : String(val || '');
      return jsonResponse({ok:true, lastMessageSent});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  // ── Read the Locking App Code -> SIM numbers map ───────────────────
  if (action === 'readCodeToSim') {
    try {
      return jsonResponse({ok:true, map: readCodeToSim(ss)});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  if (action === 'readStock') {
    try {
      const forceRefresh = (e && e.parameter && e.parameter.forceRefresh === '1');
      return jsonResponse({ok:true, stock: readStockPayload_(ss, forceRefresh)});
    } catch(err){ return jsonResponse({ok:false, error:err.message}); }
  }

  return jsonResponse({ok:true, message:'AKS Finance running.'});
}

// ── STOCK READ ───────────────────────────────────────────────────────────────
// One definition of how the Stock tab is read. Shared by GET readStock and by
// the three stock write actions, so a write can hand the fresh table back in the
// same response instead of making the client ask again.
function readStockPayload_(ss, forceRefresh) {
  const cache  = CacheService.getScriptCache();
  const cached = (!forceRefresh) ? cache.get('stock_data_t') : null;
  if (cached) return JSON.parse(cached);

  const sheet = ss.getSheetByName(STOCK_SHEET);
  tm('stock.sheet');
  if (!sheet) return {headers:[], rows:[]};
  const b = configBounds(ss)[STOCK_SHEET];
  tm('stock.cfg');

  // Read only through column T (20 cols) and stop at the first empty cell in
  // column A. This used to be getLastRow() + a whole-column A scan + a second
  // getRange; Config bounds make it one read, and the gap test below runs on
  // what came back, so a blank row in column A still ends the table.
  const MAX_COLS = 20;
  // A hand-added column (Specification) can push the tab past this floor, so
  // Config's column count wins whenever it is the wider of the two.
  const wantCols = Math.max(MAX_COLS, (b && b.cols > 0) ? b.cols : 0);
  let all;
  try {
    all = (b && b.rows > 0) ? sheet.getRange(1, 1, b.rows, wantCols).getValues()
                            : sheet.getRange(1, 1, sheet.getLastRow(), wantCols).getValues();
  } catch (e) {
    all = sheet.getRange(1, 1, sheet.getLastRow(), wantCols).getValues();
  }
  // Filled every column we asked for, so the tab may be wider than we know:
  // read the real width once instead of silently dropping the newest column.
  const hdr0 = all[0] || [];
  if (hdr0.length && String(hdr0[hdr0.length - 1]).trim() !== '') {
    try {
      const realCols = sheet.getLastColumn();
      if (realCols > wantCols) {
        const wide = sheet.getRange(1, 1, all.length, realCols).getValues();
        if (wide && wide.length) all = wide;
      }
    } catch (e2) { /* keep what we already have */ }
  }
  tm('stock.values');
  if (!all.length) return {headers:[], rows:[]};
  let lastDataRow = 0;
  for (let i = 0; i < all.length; i++) {
    const a = all[i][0];
    if (a === null || a === undefined || String(a).trim() === '') break;
    lastDataRow = i + 1;
  }
  if (lastDataRow < 1) return {headers:[], rows:[]};

  const headers = all[0].map(h => String(h||'').trim());
  const dateCols = {};
  headers.forEach((h,i) => {
    const lh = String(h||'').toLowerCase();
    if (lh === 'month sold') dateCols[i] = 'm';
    else if (lh === 'order date' || lh === 'delivery date' || lh === 'selling date' || lh === 'billing date' || lh === 'activation date') dateCols[i] = 'd';
  });
  const rows = all.slice(1, lastDataRow).map(r => r.map((c,i) => {
    if (c instanceof Date && !isNaN(c)) {
      return dateCols[i] === 'm' ? Utilities.formatDate(c, 'IST', 'MMM yy') : fmtDate(c);
    }
    return (typeof c === 'string') ? c.trim() : c;
  }));
  const stock = { headers, rows };
  // CacheService caps a value at 100 KB. A stock tab larger than that must not
  // turn a successful read (or write) into an error — skip the cache instead.
  try { cache.put('stock_data_t', JSON.stringify(stock), 900); } catch (e) {}
  return stock;
}

// ── STOCK WRITE HELPERS ─────────────────────────────────────────────────────
// Header lookup by one or more accepted names, case-insensitive.
function stockCol_(headers, names) {
  const want = names.map(n => String(n).trim().toLowerCase());
  for (let i = 0; i < headers.length; i++) {
    if (want.indexOf(String(headers[i]||'').trim().toLowerCase()) !== -1) return i;
  }
  return -1;
}

// The Stock tab has two payment columns. Their headers may both read
// 'Paid By' or both read 'Payment Mode'; by convention the first is Paid By
// (bank/UPI) and the second is Payment Mode (Cash/AKS Fin). Same rule the
// client applies in applyStock().
function stockPaymentCols_(headers) {
  const idxs = [];
  headers.forEach((h,i) => {
    const lh = String(h||'').trim().toLowerCase();
    if (lh === 'paid by' || lh === 'payment mode') idxs.push(i);
  });
  return {
    paidBy:      idxs.length ? idxs[0] : -1,
    paymentMode: idxs.length > 1 ? idxs[1] : (idxs.length ? idxs[0] : -1),
  };
}

function stockHeaders_(sheet) {
  const lastCol = Math.max(sheet.getLastColumn(), 1);
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0]
    .map(h => String(h || '').trim());
}

function bustStockCache_() {
  try { CacheService.getScriptCache().remove('stock_data_t'); } catch (e) {}
}

function stockMissingCols_(labels) {
  return 'Stock sheet is missing column(s): ' + labels.join(', ');
}

// Stage 1 — append a newly ordered unit.
function stockAddOrder_(ss, p) {
  const sheet = ss.getSheetByName(STOCK_SHEET);
  if (!sheet) return {ok:false, error:'Stock sheet not found'};
  const headers = stockHeaders_(sheet);
  const pay = stockPaymentCols_(headers);
  const cols = {
    'Order Date':  stockCol_(headers, ['Order Date']),
    'Device':      stockCol_(headers, ['Device']),
    'Brand':       stockCol_(headers, ['Brand']),
    'Model':       stockCol_(headers, ['Model']),
    'Specs':       stockCol_(headers, ['Specs','Specification']),
    'Cost Price':  stockCol_(headers, ['Cost Price']),
    'Marketplace': stockCol_(headers, ['Marketplace']),
    'Paid By':     pay.paidBy,
  };
  const missing = Object.keys(cols).filter(k => cols[k] < 0);
  if (missing.length) return {ok:false, error:stockMissingCols_(missing)};

  const orderDate   = requireText_('Order Date', p.orderDate);
  const device      = requireText_('Device', p.device);
  const brand       = requireText_('Brand', p.brand);
  const model       = requireText_('Model', p.model);
  const specs       = requireText_('Specification', p.specs);
  const marketplace = requireText_('Marketplace', p.marketplace);
  const paidBy      = requireText_('Paid By', p.paidBy);
  const cost        = requireNum_('Cost Price', p.costPrice, {min:0});
  const vOrderDate = requireSheetDate_('Order Date', orderDate, false);

  const row = new Array(headers.length).fill('');
  row[cols['Order Date']]  = vOrderDate;
  row[cols['Device']]      = device;
  row[cols['Brand']]       = brand;
  row[cols['Model']]       = model;
  row[cols['Specs']]       = specs;
  row[cols['Cost Price']]  = cost;
  row[cols['Marketplace']] = marketplace;
  row[cols['Paid By']]     = paidBy;
  const rowNum = sheet.getLastRow() + 1;
  sheet.getRange(rowNum, 1, 1, headers.length).setValues([row]);
  return {ok:true};
}

// Stage 2 — attach a delivery date and IMEIs to an undelivered order.
// The client sends the row's position plus the order date it displayed; both
// are checked before writing, so a row inserted/deleted in the sheet in the
// meantime cannot silently receive another unit's IMEIs.
function stockMarkDelivered_(ss, p) {
  const sheet = ss.getSheetByName(STOCK_SHEET);
  if (!sheet) return {ok:false, error:'Stock sheet not found'};
  const headers = stockHeaders_(sheet);
  const cols = {
    'Order Date':    stockCol_(headers, ['Order Date']),
    'Delivery Date': stockCol_(headers, ['Delivery Date']),
    'IMEI_1':        stockCol_(headers, ['IMEI_1']),
  };
  const missing = Object.keys(cols).filter(k => cols[k] < 0);
  if (missing.length) return {ok:false, error:stockMissingCols_(missing)};
  const imei2Col = stockCol_(headers, ['IMEI_2']);   // optional column
  const modelCol = stockCol_(headers, ['Model']);
  const specsCol = stockCol_(headers, ['Specs','Specification']);

  const rowIndex = parseInt(p.rowIndex, 10);
  if (!(rowIndex >= 0)) return {ok:false, error:'Missing stock row'};
  const rowNum = rowIndex + 2;
  if (rowNum > sheet.getLastRow()) {
    return {ok:false, error:'Stock row not found. Refresh the Stock tab and try again.'};
  }
  const row = sheet.getRange(rowNum, 1, 1, headers.length).getValues()[0];
  const orderCell = String(row[cols['Order Date']] == null ? '' : row[cols['Order Date']]).trim();
  const deliveryCell = String(row[cols['Delivery Date']] == null ? '' : row[cols['Delivery Date']]).trim();
  if (!orderCell || deliveryCell) {
    return {ok:false, error:'This row is no longer undelivered. Refresh the Stock tab and try again.'};
  }
  if (p.orderDate && String(p.orderDate).trim() !== fmtDate(row[cols['Order Date']])) {
    return {ok:false, error:'This row changed. Refresh the Stock tab and try again.'};
  }
  // Model + Specs narrow the match further, so two undelivered units sharing an
  // order date cannot be confused if rows were inserted above this one.
  if (p.model != null && modelCol >= 0 &&
      String(p.model).trim() !== String(row[modelCol] == null ? '' : row[modelCol]).trim()) {
    return {ok:false, error:'This row changed. Refresh the Stock tab and try again.'};
  }
  if (p.specs != null && specsCol >= 0 &&
      String(p.specs).trim() !== String(row[specsCol] == null ? '' : row[specsCol]).trim()) {
    return {ok:false, error:'This row changed. Refresh the Stock tab and try again.'};
  }

  const deliveryDate = requireText_('Delivery Date', p.deliveryDate);
  const imei1 = requireText_('IMEI_1', p.imei1);
  const imei2 = requireText_('IMEI_2', p.imei2, {allowBlank:true});
  const vDeliveryDate = requireSheetDate_('Delivery Date', deliveryDate, false);
  setTextFormat_(sheet, rowNum, [cols['IMEI_1'] + 1, imei2Col >= 0 ? imei2Col + 1 : -1]);

  sheet.getRange(rowNum, cols['Delivery Date'] + 1).setValue(vDeliveryDate);
  sheet.getRange(rowNum, cols['IMEI_1'] + 1).setValue(imei1);
  if (imei2Col >= 0) sheet.getRange(rowNum, imei2Col + 1).setValue(imei2);
  return {ok:true};
}

// Stage 3 — mark an available unit sold. IMEI_1 is the natural key: the
// Available view only shows units that have one, and it stays unique per unit.
function stockMarkSold_(ss, p) {
  const sheet = ss.getSheetByName(STOCK_SHEET);
  if (!sheet) return {ok:false, error:'Stock sheet not found'};
  const headers = stockHeaders_(sheet);
  const pay = stockPaymentCols_(headers);
  const cols = {
    'IMEI_1':        stockCol_(headers, ['IMEI_1']),
    'Selling Price': stockCol_(headers, ['Selling Price']),
    'Selling Date':  stockCol_(headers, ['Selling Date']),
    'Customer Name': stockCol_(headers, ['Customer Name']),
    'Payment Mode':  pay.paymentMode,
  };
  const missing = Object.keys(cols).filter(k => cols[k] < 0);
  if (missing.length) return {ok:false, error:stockMissingCols_(missing)};
  const billingCol = stockCol_(headers, ['Billing Date']);   // optional column

  // Validate every field before the first write — an invalid billing date must
  // not leave the price/date/customer columns written on their own.
  const imei1        = requireText_('IMEI_1', p.imei1);
  const sellingDate  = requireText_('Selling Date', p.sellingDate);
  const customerName = requireText_('Customer Name', p.customerName);
  const paymentMode  = requireText_('Payment Mode', p.paymentMode);
  const billingDate  = requireText_('Billing Date', p.billingDate, {allowBlank:true});
  const price = requireNum_('Selling Price', p.sellingPrice, {min:0});
  const vSellingDate = requireSheetDate_('Selling Date', sellingDate, false);
  const vBillingDate = billingDate ? requireSheetDate_('Billing Date', billingDate, false) : '';

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return {ok:false, error:'IMEI not found in available stock'};
  const imeis = sheet.getRange(2, cols['IMEI_1'] + 1, lastRow - 1, 1).getValues();
  let rowNum = 0;
  for (let i = 0; i < imeis.length; i++) {
    if (String(imeis[i][0] == null ? '' : imeis[i][0]).trim() !== imei1) continue;
    const sold = sheet.getRange(i + 2, cols['Selling Date'] + 1).getValue();
    if (String(sold == null ? '' : sold).trim() === '') { rowNum = i + 2; break; }
  }
  if (!rowNum) {
    return {ok:false, error:'IMEI not found in available stock (it may already be sold).'};
  }

  sheet.getRange(rowNum, cols['Selling Price'] + 1).setValue(price);
  sheet.getRange(rowNum, cols['Selling Date'] + 1).setValue(vSellingDate);
  sheet.getRange(rowNum, cols['Customer Name'] + 1).setValue(customerName);
  sheet.getRange(rowNum, cols['Payment Mode'] + 1).setValue(paymentMode);
  if (billingCol >= 0) sheet.getRange(rowNum, billingCol + 1).setValue(vBillingDate);
  return {ok:true};
}

// Activation date — written after the user checks the brand portal by hand
// from the Stock tab. Same IMEI_1 key and same "still available" rule as sold.
// The header used to be called 'Settled'; accept that spelling too.
function stockMarkActivation_(ss, p) {
  const sheet = ss.getSheetByName(STOCK_SHEET);
  if (!sheet) return {ok:false, error:'Stock sheet not found'};
  const headers = stockHeaders_(sheet);
  const cols = {
    'IMEI_1':          stockCol_(headers, ['IMEI_1']),
    'Selling Date':    stockCol_(headers, ['Selling Date']),
    'Activation date': stockCol_(headers, ['Activation date', 'Activation Date', 'Settled']),
  };
  const missing = Object.keys(cols).filter(k => cols[k] < 0);
  if (missing.length) return {ok:false, error:stockMissingCols_(missing)};

  const imei1 = requireText_('IMEI_1', p.imei1);
  const activationDate = requireText_('Activation Date', p.activationDate);
  const vActivationDate = requireSheetDate_('Activation Date', activationDate, false);

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return {ok:false, error:'IMEI not found in available stock'};
  const imeis = sheet.getRange(2, cols['IMEI_1'] + 1, lastRow - 1, 1).getValues();
  let rowNum = 0;
  for (let i = 0; i < imeis.length; i++) {
    if (String(imeis[i][0] == null ? '' : imeis[i][0]).trim() !== imei1) continue;
    const sold = sheet.getRange(i + 2, cols['Selling Date'] + 1).getValue();
    if (String(sold == null ? '' : sold).trim() === '') { rowNum = i + 2; break; }
  }
  if (!rowNum) {
    return {ok:false, error:'IMEI not found in available stock (it may already be sold).'};
  }

  sheet.getRange(rowNum, cols['Activation date'] + 1).setValue(vActivationDate);
  return {ok:true};
}

// ── SESSION AUTH ────────────────────────────────────────────────────────────
// A signed-in browser carries a random session token in every request instead
// of the user's PIN. The PIN itself travels exactly once, inside the body of
// the login POST — never in a URL, never in a log line, never in
// localStorage (the client strips it as soon as a token exists).
//
// A session is stored as { __sess:1, u:<user>, exp:<unix seconds> } under the
// key `session_<token>`. Sessions minted before this format exist are stored as
// the bare user object: those keep working — a device that is already signed in
// must not be signed out by this change — and are upgraded in place to the
// expiring shape by the next restoreSession, without minting a second key.
const SESSION_TOKEN_TTL = 30 * 24 * 60 * 60;   // seconds; slides forward on every restoreSession

// Token -> user. An expired session is deleted on the spot: Script Properties
// only allows 500 keys and one login creates one, so dead keys must not pile up.
function sessionUser_(token) {
  const json = ScriptProperties.getProperty('session_' + token);
  if (!json) return null;
  let parsed;
  try { parsed = JSON.parse(json); } catch (e) { return null; }
  let u = parsed;
  if (parsed && parsed.__sess === 1) {
    if (parsed.exp && parsed.exp < Math.floor(Date.now() / 1000)) {
      ScriptProperties.deleteProperty('session_' + token);
      return null;
    }
    u = parsed.u;
  }
  // A session that cannot name a user is not a session: every caller needs
  // `u.id` (snapshot token, admin check), so refuse rather than half-work.
  return (u && u.id) ? u : null;
}

// Pushes the expiry forward (and upgrades a legacy session to the expiring
// shape) under the SAME key, so one device owns one property for ever.
// Returns the user, or null if the session is gone or expired.
function refreshSession_(token) {
  const u = sessionUser_(token);
  if (u) {
    ScriptProperties.setProperty('session_' + token,
      JSON.stringify({ __sess:1, u:u, exp: Math.floor(Date.now()/1000) + SESSION_TOKEN_TTL }));
  }
  return u;
}

// The single place where a request becomes a user.
// `_token` decides on its own: a token that is present but unknown or expired
// is a refusal, never a reason to fall back to something weaker. The
// `_userId`+`_pin` route survives only for a tab that was already open when
// this version shipped — nothing we serve sends a PIN any more.
function authUserFromParams_(ss, p) {
  if (!p) return null;
  const token = String(p._token || '').trim();
  if (token) return sessionUser_(token);
  const userId = String(p._userId || '').trim();
  const pin    = String(p._pin || '').trim();
  if (userId && pin && verifyAuth(ss, userId, pin)) return { id: userId };
  return null;
}

// Nothing that leaves this script carries a PIN: login and restoreSession hand
// the client this shape of user object.
function stripPin_(u) {
  if (!u || typeof u !== 'object') return u;
  const out = {};
  Object.keys(u).forEach(k => { if (k !== 'pin') out[k] = u[k]; });
  return out;
}

// ── GET entry point ───────────────────────────────────────────────────────
// Starts the timer and formats the object handleGet() returns. Deliberately
// takes no `opts`: there is no way to pass `internal: true` in from a request,
// so PIN verification can only be skipped when pushSnapshot() calls handleGet
// directly in the same execution.
function doGet(e) {
  tmStart();
  return jsonResponse(handleGet(e));
}

// ── POST ──────────────────────────────────────────────────────────────────
function doPost(e) {
  try {
    // Support FormData (e.parameter.payload) and raw JSON body
    const raw     = (e.parameter && e.parameter.payload)
                  ? e.parameter.payload
                  : (e.postData && e.postData.contents ? e.postData.contents : '{}');
    const payload = JSON.parse(raw);
    const ss      = SpreadsheetApp.openById(SPREADSHEET_ID);

    // ── Login: skip auth (user hasn't logged in yet) ────────────────────
    if (payload.action === 'login') {
      const { username, pin } = payload;
      if (!username) return jsonResponse({ok:false, error:'Username required'});

      // Check if account is permanently blocked
      if (ScriptProperties.getProperty('blocked_' + username)) {
        return jsonResponse({ok:false, error:'Account blocked. Contact admin.'});
      }

      const users = getCachedUsers(ss);
      const user = users.find(u => u.username === username && u.pin === pin);

      if (user) {
        // Success — reset failed attempts
        ScriptProperties.deleteProperty('failed_' + username);
        // The PIN stops here: the response and the stored session are both
        // the credential-stripped copy, so neither the browser nor Script
        // Properties ever holds a user's PIN after sign-in.
        const safe = stripPin_(user);
        return jsonResponse({ok:true, user: safe, token: createSession(safe),
                             snapshotToken: mintSnapshotToken(user.id)});
      }

      // Failed attempt — block after 5
      const MAX_FAILS = 5;
      let attempts = parseInt(ScriptProperties.getProperty('failed_' + username) || '0');
      attempts++;
      ScriptProperties.setProperty('failed_' + username, String(attempts));

      if (attempts >= MAX_FAILS) {
        ScriptProperties.setProperty('blocked_' + username, 'true');
        ScriptProperties.deleteProperty('failed_' + username);
        return jsonResponse({ok:false, error:'Account blocked due to 5 failed attempts. Contact admin.'});
      }

      return jsonResponse({ok:false, error:'Invalid credentials. ' + (MAX_FAILS - attempts) + ' attempt(s) remaining.'});
    }

    // ── Unblock user (admin only) ───────────────────────────────────────
    if (payload.action === 'unblockUser') {
      const { username } = payload;
      if (!authUserFromParams_(ss, payload)) return jsonResponse({ok:false, error:'Unauthorized'});
      ScriptProperties.deleteProperty('blocked_' + username);
      ScriptProperties.deleteProperty('failed_' + username);
      return jsonResponse({ok:true});
    }

    // ── Restore session from token (no PIN re-entry) ────────────────────
    if (payload.action === 'restoreSession') {
      const { token } = payload;
      // refreshSession_ slides the expiry forward and upgrades a pre-token
      // session in place — same key, so one device never grows a second one.
      // Re-minting the snapshot token here matters: restoreSession runs on
      // every page load, so the device's snapshot access renews itself.
      const u = token ? refreshSession_(token) : null;
      if (u) {
        return jsonResponse({ok:true, user: stripPin_(u), snapshotToken: mintSnapshotToken(u.id)});
      }
      return jsonResponse({ok:false, error:'Invalid or expired session'});
    }

    // ── Verify caller identity on every mutation ───────────────────────
    const authUser = authUserFromParams_(ss, payload);
    if (!authUser) {
      return jsonResponse({ok:false, error:'Unauthorized'});
    }

    // ── Direct Stock writes (admin only) ────────────────────────────────
    // These deliberately skip the approval layer: the Stock tab is an
    // inventory log, not a loan submission. The admin role comes from the
    // Users-sheet row belonging to the authenticated identity — never from a
    // client-supplied flag.
    if (payload.action === 'addStockOrder' ||
        payload.action === 'markStockDelivered' ||
        payload.action === 'markStockSold' ||
        payload.action === 'markStockActivation') {
      const caller = getCachedUsers(ss).find(u => u.id === authUser.id);
      if (!caller || caller.role !== 'admin') return jsonResponse({ok:false, error:'Admin only'});

      let r;
      if (payload.action === 'addStockOrder')            r = stockAddOrder_(ss, payload);
      else if (payload.action === 'markStockDelivered')  r = stockMarkDelivered_(ss, payload);
      else if (payload.action === 'markStockActivation') r = stockMarkActivation_(ss, payload);
      else                                               r = stockMarkSold_(ss, payload);
      if (!r || !r.ok) return jsonResponse(r || {ok:false, error:'Stock update failed'});

      // The row is committed from here on. A follow-up read that breaks must
      // never be reported as a failed write — return ok and let the client
      // re-read the stock tab itself.
      bustStockCache_();
      let stock = null;
      try { stock = readStockPayload_(ss, true); } catch (e) { stock = null; }
      return jsonResponse(stock ? {ok:true, stock:stock} : {ok:true});
    }

    // ── Rebuild the snapshot on demand (the "Data as of" strip) ─────────
    // The client never reads the sheet to refresh. It asks here, every sheet
    // read happens inside pushSnapshot(), and the result lands on the Worker —
    // only then does the client read anything, from the Worker. Floored so a
    // burst of clicks cannot burn the daily runtime budget; a throttled caller
    // gets an immediate ok and simply picks up whatever the Worker already has.
    if (payload.action === 'pushSnapshotNow') {
      const last = parseInt(ScriptProperties.getProperty('SNAPSHOT_LAST_PUSH') || '0', 10);
      const waited = Date.now() - last;
      if (last && waited < SNAPSHOT_PUSH_FLOOR_MS) {
        return jsonResponse({ok:true, throttled:true,
                             retryAfterMs: SNAPSHOT_PUSH_FLOOR_MS - waited});
      }
      try {
        const r = pushSnapshot();
        return jsonResponse({ok:true, epoch:r.epoch, bytes:r.bytes, sources:r.sources});
      } catch (err) {
        return jsonResponse({ok:false, error:'Snapshot push failed: ' + err.message});
      }
    }

    // ── Save new loan submission ──────────────────────────────────────
    if (payload.action === 'saveLoan') {
      const p = payload.item, d = p.data;
      // Validate first — a rejected field must not leave a partial row behind.
      const vPrice     = requireNum_('Mobile amount', d.price, {min:0});
      const vDown      = requireNum_('Down payment', d.downPayment, {min:0});
      const vPfee      = requireNum_('Processing fee', d.processingFee, {min:0});
      const vInterest  = requireNum_('Interest', d.interest, {min:0});
      const vTenure    = requireInt_('EMI Duration', d.tenure, {min:1});
      const vAppLock   = requireNum_('App lock charge', d.appLockCharge, {min:0});
      const vAkShare   = requireNum_('AK Share', d.akShare, {min:0, max:100});
      const vRoi       = requireNum_('Rate of Interest', d.rateOfInterest, {min:0});
      const vBillDate  = requireSheetDate_('Bill Date', d.billDate, false);
      const vEmiStart  = requireSheetDate_('EMI Start Date', d.emiStart, false);
      const vCustomer  = requireText_('Customer Name', d.customerName, {allowBlank:true});
      const vPhone     = requireText_('Customer mobile no', d.phone, {allowBlank:true});
      const vIdNum     = requireText_('Customer AADHAR / PAN', d.idNum, {allowBlank:true});
      const vModel     = requireText_('Mobile model', d.model, {allowBlank:true});
      const vDevice    = requireText_('Device Type', d.deviceType, {allowBlank:true});
      const vGuarantor = requireText_('Guarantor/ Alternate no/ Comments', d.guarantor, {allowBlank:true});
      const vLockingApp= requireText_('Locking App', d.lockingApp, {allowBlank:true});
      const vLockCode  = requireText_('Lock App Code', d.lockAppCode, {allowBlank:true});
      const vReassign  = requireText_('LockCodeReassign', d.lockCodeReassign ? JSON.stringify(d.lockCodeReassign) : '', {allowBlank:true});
      const vYob       = requireText_('YOB', d.yob, {allowBlank:true});
      const vLandlord  = requireText_('Landlord', d.landlord, {allowBlank:true});
      const vHusband   = requireText_('Husband', d.husband, {allowBlank:true});
      const vFather    = requireText_('Father', d.father, {allowBlank:true});
      const vPincode   = requireText_('Pincode', d.pincode, {allowBlank:true});
      const vDistrict  = requireText_('District', d.district, {allowBlank:true});
      const vArea      = requireText_('Area', d.area, {allowBlank:true});
      const vColony    = requireText_('Colony', d.colony, {allowBlank:true});
      const headers = [
        'ID','Status','SubmittedBy','SubmittedAt','Note',
        'Bill Date','Customer Name','Customer mobile no','Customer AADHAR / PAN',
        'Mobile model','Device Type','Mobile amount','Down payment','Processing Fee',
        'Interest','EMI Duration','EMI Start Date',
        'Guarantor/ Alternate no/ Comments','App Lock Charge','AK Share','Rate of Interest',
        'Locking App','Lock App Code','LockCodeReassign','YOB','Landlord','Husband','Father','Pincode','District','Area','Colony'
      ];
      const sheet = ensureSheet(ss, UNAPP_LOAN_SHEET, headers);
      // Existing Unapproved_Loan sheets were created before these columns existed,
      // and ensureSheet() only writes headers when it creates a sheet — so make
      // sure columns V and W carry a header before anything reads them back.
      if (sheet.getMaxColumns() < 32) sheet.insertColumnsAfter(sheet.getMaxColumns(), 32 - sheet.getMaxColumns());
      if (!String(sheet.getRange(1, 22).getValue() || '').trim()) sheet.getRange(1, 22).setValue('Locking App');
      if (!String(sheet.getRange(1, 23).getValue() || '').trim()) sheet.getRange(1, 23).setValue('Lock App Code');
      if (!String(sheet.getRange(1, 24).getValue() || '').trim()) sheet.getRange(1, 24).setValue('LockCodeReassign');
      if (!String(sheet.getRange(1, 25).getValue() || '').trim()) sheet.getRange(1, 25).setValue('YOB');
      if (!String(sheet.getRange(1, 26).getValue() || '').trim()) sheet.getRange(1, 26).setValue('Landlord');
      if (!String(sheet.getRange(1, 27).getValue() || '').trim()) sheet.getRange(1, 27).setValue('Husband');
      if (!String(sheet.getRange(1, 28).getValue() || '').trim()) sheet.getRange(1, 28).setValue('Father');
      if (!String(sheet.getRange(1, 29).getValue() || '').trim()) sheet.getRange(1, 29).setValue('Pincode');
      if (!String(sheet.getRange(1, 30).getValue() || '').trim()) sheet.getRange(1, 30).setValue('District');
      if (!String(sheet.getRange(1, 31).getValue() || '').trim()) sheet.getRange(1, 31).setValue('Area');
      if (!String(sheet.getRange(1, 32).getValue() || '').trim()) sheet.getRange(1, 32).setValue('Colony');
      const rowNum = sheet.getLastRow() + 1;
      // Plain text BEFORE the write: every text column, not just the ones that
      // can start with 0. A YOB like 1995 or a numeric-looking lock code would
      // otherwise become a number and fail at approval time.
      setTextFormat_(sheet, rowNum, [7,8,9,10,11,18,22,23,24,25,26,27,28,29,30,31,32]);
      sheet.appendRow([
        p.id, p.status, p.submittedBy, p.submittedAt, '',
        vBillDate, vCustomer, vPhone, vIdNum,
        vModel, vDevice, vPrice, vDown, vPfee,
        vInterest, vTenure, vEmiStart,
        vGuarantor, vAppLock, vAkShare/100,
        vRoi/100, vLockingApp, vLockCode,
        vReassign,
        vYob, vLandlord, vHusband, vFather, vPincode, vDistrict, vArea, vColony
      ]);
      // Lean response — client updates its local pending list itself.
      return jsonResponse({ok:true});
    }

    // ── Save new EMI submission ───────────────────────────────────────
    if (payload.action === 'saveEmi') {
      const p = payload.item, d = p.data;
      // Columns: EMI_ID, Customer Name, Mobile Model, EMI_Start_Date, EMI_Number,
      // EMI_Date, Loan ID, Received, Received_date, MISC, Cashflow, MISC Type,
      // Payment Mode, Notes
      const headers = [
        'ID','Status','SubmittedBy','SubmittedAt','Note',
        'EMI_ID','Customer Name','Mobile Model','EMI_Start_Date','EMI_Number',
        'EMI_Date','Loan ID','Received','Received_date','MISC','Cashflow','MISC Type',
        'Payment Mode','Notes'
      ];
      const sheet = ensureSheet(ss, UNAPP_EMI_SHEET, headers);
      ensureEmiCols_(sheet);

      // Validate first — a rejected field must not leave a partial row behind.
      const vEmiNum     = requireInt_('EMI Number', d.emiNum, {min:1});
      const vAmount     = requireNum_('Amount', d.amount, {min:0});
      const vExpected   = requireNum_('Expected Amount', d.expectedAmount, {min:0});
      const vDate       = requireSheetDate_('Payment Date', d.date, false);
      const vScheduled  = requireSheetDate_('Scheduled Date', d.scheduledDate, true);
      const vLoanId     = requireText_('Loan ID', d.loanId);
      const vCustomer   = requireText_('Customer Name', d.customerName, {allowBlank:true});
      const vModel      = requireText_('Mobile Model', d.model, {allowBlank:true});
      const vReason     = requireText_('MISC Type', d.reason, {allowBlank:true});
      const vModeRaw    = requireText_('Payment Mode', d.mode, {allowBlank:true});
      const vNotes      = requireText_('Notes', d.notes, {allowBlank:true});

      // EMI_ID = LoanID_EMINumber  e.g. Roshan0070/1_5
      const emiId = vLoanId + '_' + vEmiNum;

      // Get EMI start date from master Data sheet when the client did not send one.
      let emiStartDate = '';
      const ds = ss.getSheetByName(DATA_SHEET);
      if (ds && ds.getLastRow() > 1) {
        const ids = ds.getRange(2, C.loanId+1, ds.getLastRow()-1, 1).getValues();
        for (let i=0;i<ids.length;i++){
          if (String(ids[i][0]).trim()===vLoanId){
            // Read just the one needed cell instead of the whole ~93-col row.
            emiStartDate = ds.getRange(i+2, C.emiStartDate+1).getValue();
            break;
          }
        }
      }
      const vEmiStart = requireSheetDate_('EMI Start Date', d.emiStartDate || emiStartDate, true);

      // Use frontend scheduledDate if provided, otherwise compute from the
      // validated EMI start date. All dates are written as DD-Mon-YY strings.
      let emiDateFmt = vScheduled;
      if (!emiDateFmt && vEmiStart) {
        const sd = parseFlexDate(vEmiStart);
        if (sd && !isNaN(sd)) {
          sd.setMonth(sd.getMonth() + (vEmiNum - 1));
          emiDateFmt = fmtDate(sd);
        }
      }

      const misc     = vAmount - vExpected;
      const received = d.received === undefined || d.received === null ? true : requireBool_('Received', d.received);
      const miscType = vReason;

      sheet.appendRow([
        p.id, p.status, p.submittedBy, p.submittedAt, '',
        emiId, vCustomer, vModel, vEmiStart, vEmiNum,
        emiDateFmt, vLoanId, received, vDate, misc, vAmount, miscType,
        vModeRaw || 'Cash', vNotes
      ]);
      // Lean response — client updates its local pending list itself.
      return jsonResponse({ok:true});
    }

    // ── Update (edit) a row ───────────────────────────────────────────
    if (payload.action === 'updatePending') {
      const { id, type, data:d } = payload;
      const sheetName = type === 'loan' ? UNAPP_LOAN_SHEET : UNAPP_EMI_SHEET;
      const sheet = ss.getSheetByName(sheetName);
      if (!sheet) return jsonResponse({ok:false,error:'Sheet not found'});
      if (type !== 'loan') ensureEmiCols_(sheet);
      const rows  = sheet.getDataRange().getValues();
      for (let i=1;i<rows.length;i++){
        if (String(rows[i][0])===String(id)){
          if (type==='loan'){
            // Validate before setValues so a rejected field cannot partially edit the row.
            const vPrice     = requireNum_('Mobile amount', d.price, {min:0});
            const vDown      = requireNum_('Down payment', d.downPayment, {min:0});
            const vPfee      = requireNum_('Processing fee', d.processingFee, {min:0});
            const vInterest  = requireNum_('Interest', d.interest, {min:0});
            const vTenure    = requireInt_('EMI Duration', d.tenure, {min:1});
            const vAppLock   = requireNum_('App lock charge', d.appLockCharge, {min:0});
            const vAkShare   = requireNum_('AK Share', d.akShare, {min:0, max:100});
            const vRoi       = requireNum_('Rate of Interest', d.rateOfInterest, {min:0});
            const vBillDate  = requireSheetDate_('Bill Date', d.billDate, false);
            const vEmiStart  = requireSheetDate_('EMI Start Date', d.emiStart, false);
            const vCustomer  = requireText_('Customer Name', d.customerName, {allowBlank:true});
            const vPhone     = requireText_('Customer mobile no', d.phone, {allowBlank:true});
            const vIdNum     = requireText_('Customer AADHAR / PAN', d.idNum, {allowBlank:true});
            const vModel     = requireText_('Mobile model', d.model, {allowBlank:true});
            const vDevice    = requireText_('Device Type', d.deviceType, {allowBlank:true});
            const vGuarantor = requireText_('Guarantor/ Alternate no/ Comments', d.guarantor, {allowBlank:true});
            const vLockingApp= requireText_('Locking App', d.lockingApp, {allowBlank:true});
            const vLockCode  = requireText_('Lock App Code', d.lockAppCode, {allowBlank:true});
            // Sheet: BillDate(5), CustomerName(6), Phone(7), Aadhaar(8),
            // Model(9), DeviceType(10), Price(11), DownPayment(12), ProcessingFee(13),
            // Interest(14), Tenure(15), EmiStart(16), Guarantor(17), AppLock(18), AKShare(19),
            // RateOfInterest(20), LockingApp(21), LockAppCode(22)
            setTextFormat_(sheet, i+1, [7,8,9,10,11,18,22,23]);
            sheet.getRange(i+1,6,1,18).setValues([[
              vBillDate,vCustomer,vPhone,vIdNum,
              vModel,vDevice,vPrice,vDown,vPfee,
              vInterest,vTenure,vEmiStart,
              vGuarantor,vAppLock,vAkShare/100,vRoi/100,
              vLockingApp,vLockCode
            ]]);
          } else {
            const vEmiNum   = requireInt_('EMI Number', d.emiNum, {min:1});
            const vAmount   = requireNum_('Amount', d.amount, {min:0});
            const vExpected = requireNum_('Expected Amount', d.expectedAmount, {min:0});
            const vDate     = requireSheetDate_('Payment Date', d.date, false);
            const vEmiStart = requireSheetDate_('EMI Start Date', d.emiStartDate, true);
            const vLoanId   = requireText_('Loan ID', d.loanId);
            const vCustomer = requireText_('Customer Name', d.customerName, {allowBlank:true});
            const vModel    = requireText_('Mobile Model', d.model, {allowBlank:true});
            const vMiscType = requireText_('MISC Type', d.miscType, {allowBlank:true});
            const vModeRaw  = requireText_('Payment Mode', d.mode, {allowBlank:true});
            const vNotes    = requireText_('Notes', d.notes, {allowBlank:true});
            // Sheet: EMI_ID(5), CustomerName(6), Model(7), EMI_Start_Date(8), EMI_Number(9),
            // EMI_Date(10), LoanID(11), Received(12), Received_date(13), MISC(14), Cashflow(15),
            // MISC_Type(16), PaymentMode(17), Notes(18)
            // EMI_Date / Loan ID stay as-is: they are derived, not user-editable.
            const newMisc = vAmount - vExpected;
            const received = d.received === undefined || d.received === null ? true : requireBool_('Received', d.received);
            sheet.getRange(i+1,6,1,14).setValues([[
              vLoanId+'_'+vEmiNum,vCustomer,vModel,
              vEmiStart,vEmiNum,
              rows[i][10],rows[i][11],received,
              vDate,
              newMisc,vAmount,vMiscType,
              vModeRaw,vNotes
            ]]);
          }
          // Lean response — client already holds the edited data.
          return jsonResponse({ok:true});
        }
      }
      return jsonResponse({ok:false,error:'ID not found'});
    }

    // ── Add user ────────────────────────────────────────────────────────
    if (payload.action === 'addUser') {
      const { id, username, pin, name, role, perms } = payload;
      // Validate EVERYTHING before the first write. Previously a missing perms
      // object could leave half a user row behind.
      const vId       = requireText_('ID', id);
      const vUsername = requireText_('Username', username);
      const vPin      = requireText_('PIN', pin);
      const vName     = requireText_('Name', name);
      const vRole     = requireText_('Role', role);
      if (!perms || typeof perms !== 'object') throw new Error('Permissions are required');
      const pLoan      = requireBool_('Permission loan', perms.loan, {strict:true});
      const pAllLoans  = requireBool_('Permission allLoans', perms.allLoans, {strict:true});
      const pApprovals = requireBool_('Permission approvals', perms.approvals, {strict:true});
      const pSubmit    = requireBool_('Permission submit', perms.submit, {strict:true});
      const pStock     = requireBool_('Permission stock', perms.stock, {strict:true});
      const headers = ['ID','Username','PIN','Name','Role','loan','allLoans','approvals','submit','stock'];
      const sheet = ensureSheet(ss, USERS_SHEET, headers);
      // Map each header to its column position so the sheet layout is irrelevant
      const lastCol = sheet.getLastColumn();
      const rowHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
        .map(h => String(h || '').trim().toLowerCase());
      const colNum = key => {
        const i = rowHeaders.indexOf(key.toLowerCase());
        return i >= 0 ? i + 1 : 0;
      };
      const nextRow = sheet.getLastRow() + 1;
      setTextFormat_(sheet, nextRow, [colNum('ID'), colNum('PIN')]);
      const setCell = (key, val) => {
        const c = colNum(key);
        if (c) sheet.getRange(nextRow, c).setValue(val);
      };
      setCell('ID', vId);
      setCell('Username', vUsername);
      setCell('PIN', vPin);
      setCell('Name', vName);
      setCell('Role', vRole);
      setCell('loan', pLoan ? 'TRUE' : 'FALSE');
      setCell('allLoans', pAllLoans ? 'TRUE' : 'FALSE');
      setCell('approvals', pApprovals ? 'TRUE' : 'FALSE');
      setCell('submit', pSubmit ? 'TRUE' : 'FALSE');
      setCell('stock', pStock ? 'TRUE' : 'FALSE');
      // The row is written above. Anything that fails from here must not be
      // reported as a failed write — so degrade to a lean response instead.
      try { bustUsersCache(); } catch(e) {}
      let users = null;
      try { users = readAllUsers(ss); } catch(e) { users = null; }
      return jsonResponse(users ? {ok:true, users:users} : {ok:true});
    }

    // ── Remove user ─────────────────────────────────────────────────────
    if (payload.action === 'removeUser') {
      const { id } = payload;
      const sheet = ss.getSheetByName(USERS_SHEET);
      if (!sheet) return jsonResponse({ok:false, error:'Sheet not found'});
    const vals = sheet.getDataRange().getValues();
    for (let i=vals.length-1;i>=1;i--){
      if (String(vals[i][0])===String(id)){ sheet.deleteRow(i+1); break; }
    }
    try { bustUsersCache(); } catch(e) {}
    // Deleting a user must delete their access too — otherwise a token issued
    // before the removal keeps reading for the rest of its 30-day life.
    try { revokeUserSessions_(id); } catch(e) {}
    let users = null;
    try { users = readAllUsers(ss); } catch(e) { users = null; }
    return jsonResponse(users ? {ok:true, users:users} : {ok:true});
    }

    // ── Approve (shared implementation) ───────────────────────────────
    // Used by both the single-item and bulk endpoints. Returns a plain result
    // object instead of a Response so a bulk run can keep going after one item
    // fails: {ok:true, partial?, loanId?} | {ok:false, error}.
    // Cache busting is deliberately the caller's job — bulk does it once.
    function approvePendingItem_(ss, id, type, ctx) {
      const sheetName = type==='loan' ? UNAPP_LOAN_SHEET : UNAPP_EMI_SHEET;
      const rawRow = readRowById(ss, sheetName, id);
      if (!rawRow) return {ok:false, error:'Row not found'};
      // Validate once before any copy/status/delete write. A legacy row with
      // wrong types now produces a clear error instead of poisoning the target.
      const row = type==='loan' ? normalizePendingLoanRow_(rawRow) : normalizePendingEmiRow_(rawRow);
      if (type==='loan') {
        // Update customerDetail sheet with new values
        try {
          const aadhaarPan = String(row[8] || '').trim();
          if (aadhaarPan) {
            const cdSheet = ss.getSheetByName(CUSTOMER_DETAIL_SHEET);
            if (cdSheet) {
              const cdData = cdSheet.getDataRange().getValues();
              let found = -1;
              const key = aadhaarPan.toUpperCase().replace(/\s/g, '');
              for (let i = 1; i < cdData.length; i++) {
                const k = String(cdData[i][0] || '').toUpperCase().replace(/\s/g, '');
                if (k && k === key) { found = i+1; break; }
              }
              const cdVals = [row[24]||'', row[25]||'', row[26]||'', row[27]||'',
                String(row[28]||''), row[29]||'', row[30]||'', row[31]||''];
              if (found > 0) {
                // A = AADHAR/PAN key, F = Pincode. Format BEFORE setValues.
                setTextFormat_(cdSheet, found, [1, 6]);
                cdSheet.getRange(found, 2, 1, 8).setValues([cdVals]);
              } else {
                const cdRow = cdSheet.getLastRow() + 1;
                setTextFormat_(cdSheet, cdRow, [1, 6]);
                cdSheet.appendRow([aadhaarPan, ...cdVals]);
              }
            }
          }
        } catch(e) { /* ignore */ }
        // Handle lock code reassignment if marked
        try {
          const reassignStr = String(row[23] || '').trim();
          if (reassignStr) {
            let reassign = null;
            try { reassign = JSON.parse(reassignStr); } catch(e) {}
            if (reassign && reassign.code) {
              const codeToMove = String(reassign.code).trim();
              const newOwnerName = String(row[6] || '').trim();
              // Search only in Input sheet - changes will reflect in Data sheet
              const isheet = ss.getSheetByName(INPUT_SHEET);
              if (isheet && isheet.getLastRow() > 1) {
                const data = isheet.getRange(2, 1, isheet.getLastRow()-1, isheet.getLastColumn()).getValues();
                for (let i = 0; i < data.length; i++) {
                  const lockCode = String(data[i][18] || '').trim();
                  if (lockCode) {
                    const codes = lockCode.split(',').map(c => c.trim()).filter(Boolean);
                    if (codes.some(c => c.toLowerCase() === codeToMove.toLowerCase() && !c.toLowerCase().includes('sold'))) {
                      const ownerName = String(data[i][1] || '').trim();
                      if (ownerName && ownerName.toLowerCase() !== newOwnerName.toLowerCase()) {
                        const newCodes = codes.map(c => {
                          if (c.toLowerCase() === codeToMove.toLowerCase() && !c.toLowerCase().includes('sold')) {
                            return c + ' sold';
                          }
                          return c;
                        }).join(', ');
                        isheet.getRange(i+2, 19).setValue(newCodes);
                      }
                    }
                  }
                }
              }
            }
          }
        } catch(e) { /* ignore */ }
        appendToInput(ss, row);
        deleteFromSheet(ss, sheetName, id);
      } else {
        const miscType = String(row[16] || '').toLowerCase();
        const rowStatus = String(row[1] || '').toLowerCase();
        // Only a pending row can be approved. Re-sending an already processed
        // partial (stale bulk list) must not push it into logged EMI. Checked
        // before the duplicate check so a stale row reports the real reason.
        if (rowStatus !== 'pending') return {ok:false, error:'already_processed'};
        // Check if this EMI already exists in the logged EMI sheet
        const emiId = String(row[5] || '').trim();
        if (emiId) {
          const logSheet = ss.getSheetByName(LOGGED_EMI_SHEET);
          if (logSheet && logSheet.getLastRow() > 1) {
            const logData = logSheet.getRange(2, 1, logSheet.getLastRow()-1, 1).getValues();
            if (logData.some(r => String(r[0]).trim() === emiId)) {
              return {ok:false, error:'duplicate_emi'};
            }
          }
        }

        // ── Early loan closing settlement: auto-complete all remaining EMIs ──
        if (miscType === 'early loan closing settlement') {
          const loanId = String(row[5]||'').replace(/_\d+$/, '');
          if (loanId) {
            const ds = ss.getSheetByName(DATA_SHEET);
            let loanRow = null, rowNum = 0;
            if (ds && ds.getLastRow() > 1) {
              const ids = ds.getRange(2, C.loanId+1, ds.getLastRow()-1, 1).getValues();
              for (let i=0;i<ids.length;i++) {
                if (String(ids[i][0]).trim() === loanId) {
                  loanRow = ds.getRange(i+2, 1, 1, ds.getLastColumn()).getValues()[0];
                  rowNum = i + 2;
                  break;
                }
              }
            }
            if (!loanRow) { deleteFromSheet(ss, sheetName, id); return {ok:true}; }
            // Validate the derived values too — a bad Data / unapproved cell
            // must not be silently converted into 0 by parseFloat || 0.
            const duration = requireInt_('EMI Duration', loanRow[C.emiDuration], {min:0});
            const stdEmi = requireNum_('Monthly EMI', loanRow[C.monthlyEmi], {min:0});
            const numRcv = requireInt_('Received EMIs', loanRow[C.numReceivedEmi], {min:0});
            const settlementAmt = requireNum_('Settlement Amount', row[15], {min:0});
            const receivedDate = requireSheetDate_('Received Date', row[13], true);
            const remaining = duration - numRcv;

            if (remaining > 0) {
              // Approved/pending partial receipts for the EMI being closed are
              // money already received. Fold them into the settlement total so
              // they reach the logged cashflow instead of being stranded once
              // this EMI is logged.
              const openReceipts = readOpenReceiptsForEmi_(ss, String(row[5] || '').trim(), id);
              const partialTotal = openReceipts.reduce((s, p) => s + p.amount, 0);
              // Parse EMI start date for computing per-EMI scheduled dates
              const vEmiStart = requireSheetDate_('EMI Start Date', loanRow[C.emiStartDate], true);
              const emiStart = vEmiStart ? parseFlexDate(vEmiStart) : null;

              const logSheet  = ensureSheet(ss, LOGGED_EMI_SHEET,
                ['EMI_ID','Customer Name','Mobile Model','EMI_Start_Date','EMI_Number',
                 'EMI_Date','Loan ID','Received','Received_date','MISC','Cashflow','MISC Type']);

              const newRows = [];
              for (let i = 0; i < remaining; i++) {
                const slotIdx = numRcv + i;
                const isLast  = (i === remaining - 1);
                const cash    = isLast ? settlementAmt + partialTotal : 0;

                // Compute scheduled EMI date
                let scheduledDate = '';
                if (emiStart) {
                  const d = new Date(emiStart);
                  d.setMonth(d.getMonth() + slotIdx);
                  scheduledDate = fmtDate(d);
                }

                newRows.push(buildAutoLoggedEmiRow_(
                  loanId, loanRow, slotIdx, scheduledDate, cash, stdEmi,
                  receivedDate, 'Early loan closing settlement'));
              }
              // One bulk write instead of one appendRow per EMI.
              if (newRows.length) {
                logSheet.getRange(logSheet.getLastRow() + 1, 1, newRows.length, 12).setValues(newRows);
                deleteReceiptsByIds_(ss, openReceipts);
              }
            }
          }
          deleteFromSheet(ss, sheetName, id);

        // ── Multiple EMI Payment: split one payment into N logged EMIs ──
        } else if (miscType.indexOf('multiple emi payment') === 0) {
          const count = parseInt((String(row[16] || '').match(/\((\d+)\)/) || [])[1]) || 2;
          const loanId = String(row[5] || '').replace(/_\d+$/, '');
          if (loanId) {
            const ds = ss.getSheetByName(DATA_SHEET);
            let loanRow = null;
            if (ds && ds.getLastRow() > 1) {
              const ids = ds.getRange(2, C.loanId+1, ds.getLastRow()-1, 1).getValues();
              for (let i=0;i<ids.length;i++) {
                if (String(ids[i][0]).trim() === loanId) {
                  loanRow = ds.getRange(i+2, 1, 1, ds.getLastColumn()).getValues()[0];
                  break;
                }
              }
            }
            const totalAmt = requireNum_('Amount', row[15], {min:0});
            const receivedDate = requireSheetDate_('Received Date', row[13], true);
            if (loanRow) {
              const stdEmi = requireNum_('Monthly EMI', loanRow[C.monthlyEmi], {min:0});
              const numRcv = requireInt_('Received EMIs', loanRow[C.numReceivedEmi], {min:0});
              const dur    = requireInt_('EMI Duration', loanRow[C.emiDuration], {min:0});
              const fill   = Math.max(0, Math.min(count, dur - numRcv));
              if (fill > 0) {
                // Fold approved/pending partial receipts on the starting EMI
                // into this batch. They are already-received money; leaving them
                // in Unapproved_EMI once the EMI is logged would strand them.
                const openReceipts = readOpenReceiptsForEmi_(ss, String(row[5] || '').trim(), id);
                const partialTotal = openReceipts.reduce((s, p) => s + p.amount, 0);
                const vEmiStart = requireSheetDate_('EMI Start Date', loanRow[C.emiStartDate], true);
                const emiStart = vEmiStart ? parseFlexDate(vEmiStart) : null;
                const logSheet  = ensureSheet(ss, LOGGED_EMI_SHEET,
                  ['EMI_ID','Customer Name','Mobile Model','EMI_Start_Date','EMI_Number',
                   'EMI_Date','Loan ID','Received','Received_date','MISC','Cashflow','MISC Type']);
                const newRows = [];
                for (let i = 0; i < fill; i++) {
                  const slotIdx = numRcv + i;
                  const isLast  = (i === fill - 1);
                  const cash    = isLast ? totalAmt + partialTotal : 0;
                  let scheduledDate = '';
                  if (emiStart) {
                    const d = new Date(emiStart);
                    d.setMonth(d.getMonth() + slotIdx);
                    scheduledDate = fmtDate(d);
                  }
                  newRows.push(buildAutoLoggedEmiRow_(
                    loanId, loanRow, slotIdx, scheduledDate, cash, stdEmi,
                    receivedDate, 'Extra EMI received'));
                }
                // One bulk write instead of one appendRow per EMI.
                if (newRows.length) {
                  logSheet.getRange(logSheet.getLastRow() + 1, 1, newRows.length, 12).setValues(newRows);
                  deleteReceiptsByIds_(ss, openReceipts);
                }
              }
            }
          }
          deleteFromSheet(ss, sheetName, id);
        } else {
          // ── Normal / partial payment: aggregate every receipt for this EMI ──
          // A partial row stays approved in Unapproved_EMI. Any later receipt
          // for the same EMI_ID (partial or not) is added to the sum; once the
          // sum covers the standard EMI we write exactly one logged-EMI row and
          // delete every partial row plus the row being approved.
          const emiKey = String(row[5] || '').trim();
          // Approved partials AND still-pending receipts for this EMI. The
          // approvals list shows newest first, so the receipt that completes an
          // EMI is often approved before the older partials. Counting only
          // approved rows would log the last amount alone and lose the rest.
          const openReceipts = readOpenReceiptsForEmi_(ss, emiKey, id);
          const receiptTotal = openReceipts.reduce((s, p) => s + p.amount, 0);
          const thisAmount = row[15];
          // Completeness is judged against exactly what the loan-detail Collect
          // button shows: Data monthly EMI less any Extra EMI Received already
          // held for the loan. The old code compared against the raw monthly EMI,
          // so a receipt that covered the displayed Collect amount still looked
          // short and was pushed through the force-complete branch.
          const loanKey = emiKey.replace(/_\d+$/, '');
          const fallbackExpected = partialExpected_(row)
            || openReceipts.reduce((m, p) => Math.max(m, partialExpected_(p.row)), 0);
          const basis = loanEmiBasis_(ss, loanKey,
            ctx && (ctx.emiBasis || (ctx.emiBasis = {})));
          const stdEmi = basis ? basis.std : fallbackExpected;
          const extraEmi = basis ? basis.extra : 0;
          const expected = basis ? Math.max(0, stdEmi - extraEmi) : fallbackExpected;
          const total = receiptTotal + thisAmount;
          const measurable = stdEmi > 0;
          const complete = measurable && total >= expected - 1;
          // Without a loan row / usable MISC we cannot tell whether the EMI is
          // covered. In that case never invent a MISC value: either log a lone
          // receipt as submitted (old behaviour), or keep it approved when other
          // receipts are already waiting, so nothing is lost.
          const miscTypeLower = String(miscType || '').toLowerCase().trim();
          const isExplicitPartial = miscTypeLower === 'partial payment';
          const forceCompleteReasons = ['extra emi received', 'late payment fine included', 'early loan closing settlement', 'default adjustment'];
          const isForceComplete = forceCompleteReasons.indexOf(miscTypeLower) !== -1 || miscTypeLower.indexOf('multiple emi payment') === 0;

          if (!complete && isExplicitPartial && measurable && !isForceComplete) {
            const sheet = ss.getSheetByName(UNAPP_EMI_SHEET);
            const data = sheet.getDataRange().getValues();
            for (let i=1;i<data.length;i++) {
              if (String(data[i][0]) === String(id)) {
                sheet.getRange(i+1, 2).setValue('approved');
                if (String(sheet.getRange(i+1, 17).getValue() || '').toLowerCase().trim() !== 'partial payment') {
                  sheet.getRange(i+1, 17).setValue('Partial payment');
                }
                break;
              }
            }
            return {
              ok: true,
              partial: true,
              partialTotal: total,
              remaining: measurable ? Math.max(0, expected - total) : null,
              loanId: String(row[5] || '').replace(/_\d+$/, '')
            };
          }

          if (!complete && !isExplicitPartial && isForceComplete && measurable) {
            // A reason like "Extra EMI received" says "log this receipt even if
            // the EMI still looks short". It must NOT discard earlier receipts:
            // those rows are about to be deleted, so logging only the current
            // amount would permanently lose their money from Cashflow and turn
            // MISC into (this receipt - full EMI). Aggregate every receipt
            // waiting for this EMI; if there are none, the old single-row
            // behaviour is still correct.
            if (openReceipts.length) appendAggregatedEmi_(ss, row, total, stdEmi, measurable);
            else appendToLoggedEmi(ss, row);
            deleteFromSheet(ss, sheetName, id);
            deleteReceiptsByIds_(ss, openReceipts);
            return {
              ok: true,
              loanId: String(row[5] || '').replace(/_\d+$/, '')
            };
          }

          if (!openReceipts.length && (!measurable || !isExplicitPartial)) {
            // Ordinary full EMI, or a row we cannot measure with no other
            // receipts — log it as-is rather than invent MISC.
            appendToLoggedEmi(ss, row);
            deleteFromSheet(ss, sheetName, id);
          } else {
            // Fully collected: one logged row for the whole EMI, folding in
            // every approved and pending receipt that was waiting on it.
            appendAggregatedEmi_(ss, row, total, stdEmi, measurable);
            deleteFromSheet(ss, sheetName, id);
            deleteReceiptsByIds_(ss, openReceipts);
          }
        }
      }
      return {
        ok: true,
        loanId: type==='emi' ? String(row[5] || '').replace(/_\d+$/, '') : ''
      };
    }

    // ── Approve (single) ──────────────────────────────────────────────
    if (payload.action === 'approvePending') {
      const { id, type } = payload;
      const res = approvePendingItem_(ss, id, type, { stdEmi: {} });
      if (!res.ok) return jsonResponse({ok:false, error:res.error});
      bustApproveCaches_(res.loanId);
      // Lean response — client removes the approved item locally.
      return jsonResponse({ok:true, partial:!!res.partial});
    }

    // ── Approve (bulk) ────────────────────────────────────────────────
    // Approves every item the client sends in one request. Items are
    // independent: a skip (e.g. duplicate EMI) or error is reported per item
    // and never aborts the rest of the batch.
    if (payload.action === 'approvePendingBulk') {
      const items = Array.isArray(payload.items) ? payload.items : [];
      const results = [];
      const touchedLoans = {};
      const ctx = { stdEmi: {} };
      for (let i = 0; i < items.length; i++) {
        const it = items[i] || {};
        const id = String(it.id || '');
        const type = it.type === 'loan' ? 'loan' : 'emi';
        if (!id) { results.push({id:'', type:type, ok:false, error:'Missing id'}); continue; }
        try {
          const r = approvePendingItem_(ss, id, type, ctx);
          if (r.loanId) touchedLoans[r.loanId] = true;
          results.push({
            id: id, type: type, ok: !!r.ok,
            partial: !!r.partial,
            error: r.ok ? '' : (r.error || 'Unknown error')
          });
        } catch (err) {
          results.push({id:id, type:type, ok:false, error:err.message || 'Unknown error'});
        }
      }
      try { CacheService.getScriptCache().remove('loans_slim'); } catch(e) {}
      try { CacheService.getScriptCache().remove('loans_full'); } catch(e) {}
      Object.keys(touchedLoans).forEach(lid => bustLoanDataCaches(lid));
      return jsonResponse({ok:true, results:results});
    }
    // ── Reject ────────────────────────────────────────────────────────
    if (payload.action === 'rejectPending') {
      const { id, type, note } = payload;
      const vNote = requireText_('Note', note, {allowBlank:true});
      const sheet = ss.getSheetByName(type==='loan' ? UNAPP_LOAN_SHEET : UNAPP_EMI_SHEET);
      if (!sheet) return jsonResponse({ok:false,error:'Sheet not found'});
      const rows = sheet.getDataRange().getValues();
      for (let i=1;i<rows.length;i++){
        if (String(rows[i][0])===String(id)){
          sheet.getRange(i+1,2).setValue('rejected');
          sheet.getRange(i+1,5).setValue(vNote);
          // Lean response — client marks the item rejected locally.
          return jsonResponse({ok:true});
        }
      }
      return jsonResponse({ok:false,error:'ID not found'});
    }

    // ── Deduplicate PIDs in both unapproved sheets ─────────────────────
    if (payload.action === 'dedupPids') {
      const fixed = {loan:0, emi:0};
      [UNAPP_LOAN_SHEET, UNAPP_EMI_SHEET].forEach(sheetName => {
        const sheet = ss.getSheetByName(sheetName);
        if (!sheet || sheet.getLastRow() < 2) return;
        const rows  = sheet.getDataRange().getValues();
        const seen  = {};
        for (let i=1; i<rows.length; i++) {
          const id = String(rows[i][0]||'');
          if (!id) continue;
          if (seen[id] !== undefined) {
            const newId = id + '_' + (++seen[id]);
            sheet.getRange(i+1, 1).setValue(newId);
            fixed[sheetName === UNAPP_LOAN_SHEET ? 'loan' : 'emi']++;
          } else {
            seen[id] = 0;
          }
        }
      });
      // Writes are done — a failure re-reading the pending list must not turn
      // this into a reported failure.
      let pending = null;
      try { pending = readAllPending(ss); } catch(e) { pending = null; }
      return jsonResponse(pending ? {ok:true, fixed, pending:pending} : {ok:true, fixed});
    }

    // ── Update last message sent date in Config!B3 ──────────────────
    if (payload.action === 'updateLastMessageSent') {
      const vDate = requireYmd_('Date', payload.date);
      const sheet = ss.getSheetByName('Config') || ss.insertSheet('Config');
      sheet.getRange('B3').setNumberFormat('@').setValue(vDate);
      return jsonResponse({ok:true});
    }

    // ── Set revised date ────────────────────────────────────────────
    if (payload.action === 'setRevisedDate') {
      const { loanId, emiNum, revisedDate, amount, note, recoveryCharge } = payload;
      const vLoanId = requireText_('Loan ID', loanId);
      const noteTxt = requireText_('Note', note, {allowBlank:true});
      const isJabt = noteTxt.toLowerCase() === 'mobile jabt';
      // Validate before appendRow. Mobile Jabt reuses EMI_Num for a Flipkart
      // link, so that one stays text; every other revision needs a whole number.
      const vEmiNum = isJabt ? requireText_('Flipkart Link', emiNum) : requireInt_('EMI Number', emiNum, {min:1});
      const vDate   = requireSheetDate_('Revised Date', revisedDate, false);
      const vAmount = requireNum_('Amount', amount, {min:0});
      const vRecovery = isJabt ? requireNum_('Recovery Charge', recoveryCharge, {min:0}) : 0;
      const sheet = ensureSheet(ss, REVISED_DATES_SHEET, ['LoanID','EMI_Num','Revised_Date','Amount','Note','CreatedAt','Recovery_Charge']);
      ensureRevisedCols_(sheet);
      const rowNum = sheet.getLastRow() + 1;
      if (isJabt) setTextFormat_(sheet, rowNum, [2]);
      sheet.appendRow([
        vLoanId,
        vEmiNum,
        vDate,
        vAmount,
        noteTxt,
        new Date().toISOString(),
        // Recovery charge is a Mobile Jabt concept. Every other revision writes
        // 0 so the Data-tab lookup can key on LoanID + Note="Mobile Jabt".
        vRecovery,
      ]);
      // Lean response, exactly like saveLoan/saveEmi: the row is committed, so
      // nothing that runs afterwards may decide the outcome. This used to
      // re-read the whole Revised_Dates sheet and ship it back as `dates`; any
      // failure in that window fell through to the handler-level catch below
      // and was reported as a failed write even though the row was already in
      // the sheet. The caller records its own row locally instead — a write is
      // never followed by a read.
      try { CacheService.getScriptCache().remove('loans_slim'); } catch(e) {}
      try { CacheService.getScriptCache().remove('loans_full'); } catch(e) {}
      bustLoanDataCaches(vLoanId);
      return jsonResponse({ok:true});
    }

    // ── Set lock app removed state (loan-level toggle, upsert into LockAppStatus) ──
    if (payload.action === 'setLockRemoved') {
      // Looked up by the AUTHENTICATED id, never by a client-claimed one: the
      // request proves who it is with its session, so the admin role must come
      // from the sheet row that belongs to that same identity.
      const caller = getCachedUsers(ss).find(u => u.id === authUser.id);
      if (!caller || caller.role !== 'admin') return jsonResponse({ok:false, error:'Admin only'});
      const loanId = requireText_('Loan ID', payload.loanId);

      // Verify loan exists in Data and is a Mobile device (read-only scan)
      const ds = ss.getSheetByName(DATA_SHEET);
      let deviceType = '';
      if (ds && ds.getLastRow() > 1) {
        const ids = ds.getRange(2, C.loanId+1, ds.getLastRow()-1, 1).getValues();
        for (let i=0; i<ids.length; i++) {
          if (String(ids[i][0]).trim() === loanId) {
            deviceType = String(ds.getRange(i+2, C.deviceType+1).getValue() || '').trim();
            break;
          }
        }
      }
      if (!deviceType) return jsonResponse({ok:false, error:'Loan not found'});
      if (deviceType.toLowerCase() !== 'mobile') return jsonResponse({ok:false, error:'Not a Mobile device'});

      const sheet = ensureSheet(ss, LOCK_STATUS_SHEET, ['LoanID','Removed','RemovedAt']);
      const now = new Date().toISOString();
      const removed = payload.removed === undefined ? true : requireBool_('Removed', payload.removed);
      let rowNum = 0;
      if (sheet.getLastRow() > 1) {
        const ids = sheet.getRange(2, 1, sheet.getLastRow()-1, 1).getValues();
        for (let i=0; i<ids.length; i++) {
          if (String(ids[i][0]).trim() === loanId) { rowNum = i + 2; break; }
        }
      }
      if (rowNum > 0) {
        sheet.getRange(rowNum, 2).setValue(removed);
        sheet.getRange(rowNum, 3).setValue(removed ? now : '');
      } else {
        sheet.appendRow([loanId, removed, removed ? now : '']);
      }
      try { CacheService.getScriptCache().remove('loans_slim'); } catch(e) {}
      try { CacheService.getScriptCache().remove('loans_full'); } catch(e) {}
      bustLoanDataCaches(loanId);
      return jsonResponse({ok:true});
    }

    return jsonResponse({ok:false, error:'Unknown action: '+payload.action});
  } catch(err){ return jsonResponse({ok:false, error:err.message}); }
}

// ── Shared cache invalidation for approved items ──────────────────────────
function bustApproveCaches_(loanId) {
  try { CacheService.getScriptCache().remove('loans_slim'); } catch(e) {}
  try { CacheService.getScriptCache().remove('loans_full'); } catch(e) {}
  bustLoanDataCaches(loanId || '');
}

// ── Run this from GAS editor to fix existing duplicate PIDs ───────────────
function fixDuplicatePids() {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const result = {loan:0, emi:0};
  [UNAPP_LOAN_SHEET, UNAPP_EMI_SHEET].forEach(sheetName => {
    const sheet = ss.getSheetByName(sheetName);
    if (!sheet || sheet.getLastRow() < 2) return;
    const rows  = sheet.getDataRange().getValues();
    const seen  = {};
    for (let i=1; i<rows.length; i++) {
      const id = String(rows[i][0]||'');
      if (!id) continue;
      if (seen[id] !== undefined) {
        const newId = id + '_' + (++seen[id]);
        sheet.getRange(i+1, 1).setValue(newId);
        result[sheetName === UNAPP_LOAN_SHEET ? 'loan' : 'emi']++;
      } else {
        seen[id] = 0;
      }
    }
  });
  SpreadsheetApp.getUi().alert('Fixed: ' + JSON.stringify(result));
}

// ── Read every revised date (shared by GET readRevisedDates and setRevisedDate) ──
// TOP-LEVEL helper — must live outside doGet/doPost so both handlers can call it.
function readLockStatus(ss) {
  const sheet = ss.getSheetByName(LOCK_STATUS_SHEET);
  if (!sheet) return {};
  const rows = readDataRows(sheet, 2, configBounds(ss)[LOCK_STATUS_SHEET], 2, 'lock.');
  const map = {};
  rows.forEach(r => {
    const lid = String(r[0]||'').trim();
    if (lid && boolish_(r[1])) map[lid] = true;
  });
  return map;
}

// ── Locking App Code -> the SIM numbers under it ──────────────────────────
// One row per number: col A is the code, col B one mobile number, col C the
// date that number was added.
//
// Older sheets kept every number for a code in one cell, comma separated, so
// col B is still split on commas and a missing col C is simply left blank.
// Repeating the same number keeps the most recent row's date (the sheet is
// appended to over time, so the later row is the newer one).
//
// minCols is 3, not 2: Config may still report only the two old columns, and
// the date must never be dropped just because Config is a column behind.
function readCodeToSim(ss) {
  const sheet = ss.getSheetByName(CODE_TO_SIM_SHEET);
  if (!sheet) return {};
  const rows = readDataRows(sheet, 2, configBounds(ss)[CODE_TO_SIM_SHEET], 3, 'codeToSim.');
  const map = {};
  rows.forEach(r => {
    const code = String(r[0]||'').trim();
    if (!code) return;
    if (!map[code]) map[code] = [];
    const addedOn = fmtDate(r[2]);
    String(r[1]||'').split(',').forEach(n => {
      const num = String(n).trim();
      if (!num) return;
      const at = map[code].findIndex(e => e.number === num);
      if (at === -1) map[code].push({ number: num, addedOn: addedOn });
      else if (addedOn) map[code][at].addedOn = addedOn;
    });
  });
  return map;
}

function readAllRevisedDates(ss) {
  const sheet = ss.getSheetByName(REVISED_DATES_SHEET);
  tm('rev.sheet');
  if (!sheet) return [];
  const b = configBounds(ss)[REVISED_DATES_SHEET];
  tm('rev.cfg');
  // minCols 7: Config may still report the pre-Recovery_Charge width of 6, and
  // readDataRows only ever widens a Config count, never narrows the sheet.
  const rows = readDataRows(sheet, 2, b, 7, 'rev.');
  return rows.filter(r => r[0] && String(r[0]).trim()).map(r => {
    const note = String(r[4]||'').trim();
    return {
      loanId: String(r[0]||'').trim(),
      // Mobile Jabt stores the Flipkart link in EMI_Num (column B) — preserve
      // it as text instead of coercing it to 0.
      emiNum: note.toLowerCase() === 'mobile jabt' ? String(r[1]||'').trim() : (parseInt(r[1])||0),
      revisedDate: fmtDate(r[2]),
      amount: parseFloat(r[3])||0,
      note,
      createdAt: String(r[5]||''),
      recoveryCharge: parseFloat(r[6])||0,
    };
  });
}

// ── Cached helpers for per-loan detail reads (readLoanDetail) ─────────────
// readLoanDetail runs once per card click while the client is in slim mode.
// The lock-status, logged-EMI and revised-date sheets are the same for every
// loan, so they are cached for 5 min instead of being re-read per click.
const DETAIL_CACHE_TTL = 300;

// The logged-EMI sheet is re-read by every 10-minute snapshot push, via
// buildFullLoan() -> applyMiscTypes() -> getCachedEmiLogByLoan(). A 300 s
// lifetime was therefore guaranteed to have expired before the next push
// arrived, so the full ~850 ms read ran every single time. Every write path
// already calls bustLoanDataCaches(), which removes this key outright, so a
// longer life can only ever serve data that has not been touched.
const EMI_LOG_CACHE_TTL = 900;

function loanDetailCacheKey(loanId) {
  return 'loan_dtl_' + String(loanId || '').replace(/[^A-Za-z0-9_-]/g, '_');
}

// Drops the per-loan detail cache plus every shared sheet cache it was built
// from. Called from all write paths so a mutated loan is never served stale.
function bustLoanDataCaches(loanId) {
  try { CacheService.getScriptCache().remove(loanDetailCacheKey(loanId)); } catch(e) {}
  try { CacheService.getScriptCache().remove('lock_status_map'); } catch(e) {}
  try { CacheService.getScriptCache().remove('emi_log_byloan'); } catch(e) {}
  try { CacheService.getScriptCache().remove('revised_dates_raw_v2'); } catch(e) {}
}

function cachePutIfSmall(cache, key, value, ttl) {
  try {
    const str = JSON.stringify(value);
    if (str.length <= 95000) cache.put(key, str, ttl);
  } catch(e) { /* non-critical */ }
}

// Lock-app-removed map, cached.
function getCachedLockStatusMap(ss) {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('lock_status_map');
  if (hit) { try { return JSON.parse(hit); } catch(e) { /* re-read */ } }
  const map = readLockStatus(ss);
  cachePutIfSmall(cache, 'lock_status_map', map, DETAIL_CACHE_TTL);
  return map;
}

// Logged-EMI rows grouped by base loanId (the _<n> suffix stripped), cached.
function getCachedEmiLogByLoan(ss) {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('emi_log_byloan');
  if (hit) { try { return JSON.parse(hit); } catch(e) { /* re-read */ } }
  const byLoan = {};
  try {
    const logSheet = ss.getSheetByName(LOGGED_EMI_SHEET);
    if (logSheet) {
      const logData = readDataRows(logSheet, 2, configBounds(ss)[LOGGED_EMI_SHEET], 12, 'emilog.');
      logData.forEach(r => {
        const lid = String(r[0]||'').replace(/_\d+$/, '');
        if (!byLoan[lid]) byLoan[lid] = [];
        byLoan[lid].push(r);
      });
    }
  } catch(e) { /* non-critical */ }
  cachePutIfSmall(cache, 'emi_log_byloan', byLoan, EMI_LOG_CACHE_TTL);
  return byLoan;
}

// Copies miscType from the logged-EMI rows onto the matching slots of a loan.
function applyMiscTypes(loan, byLoan) {
  const rows = byLoan && byLoan[loan.loanId];
  if (!rows || !loan.slots) return;
  rows.forEach(r => {
    const emiNum = parseInt(r[4]);
    const mt = String(r[11]||'').trim();
    if (!mt) return;
    const slot = loan.slots.find(s => s.num === emiNum);
    if (slot) slot.miscType = mt;
  });
}

// Revised dates for one loan — raw sheet cached, filtered in memory.
function getCachedRevisedDatesFor(ss, loanId) {
  const cache = CacheService.getScriptCache();
  let rows = null;
  // v2: the row gained a Recovery_Charge column. A pre-deploy cache entry would
  // otherwise be served without it for the rest of its TTL.
  const hit = cache.get('revised_dates_raw_v2');
  if (hit) { try { rows = JSON.parse(hit); } catch(e) { rows = null; } }
  if (!rows) {
    rows = [];
    try {
      const revSheet = ss.getSheetByName(REVISED_DATES_SHEET);
      if (revSheet && revSheet.getLastRow() > 1) {
        // Clamp to the sheet's real width: a tab that predates Recovery_Charge
        // may still have only 6 columns, and asking for a 7th would throw and
        // silently hide every revised date for the loan.
        const width = Math.min(7, revSheet.getMaxColumns());
        rows = revSheet.getRange(2, 1, revSheet.getLastRow()-1, width).getValues().map(r => {
          const note = String(r[4]||'').trim();
          return [
            String(r[0]||'').trim(),
            // Mobile Jabt stores the Flipkart link in column B.
            note.toLowerCase() === 'mobile jabt' ? String(r[1]||'').trim() : (parseInt(r[1])||0),
            fmtDate(r[2]),
            parseFloat(r[3])||0,
            note,
            String(r[5]||''),
            parseFloat(r[6])||0,
          ];
        });
      }
    } catch(e) { /* non-critical */ }
    cachePutIfSmall(cache, 'revised_dates_raw_v2', rows, DETAIL_CACHE_TTL);
  }
  return rows.filter(r => r[0] === String(loanId)).map(r => ({
    emiNum: r[1], revisedDate: r[2], amount: r[3], note: r[4], createdAt: r[5],
    recoveryCharge: r[6] || 0,
  }));
}

// ── Read both unapproved sheets and return combined pending list ──────────
function readAllPending(ss) {
  return [
    ...readUnapproved(ss, UNAPP_LOAN_SHEET, 'loan'),
    ...readUnapproved(ss, UNAPP_EMI_SHEET,  'emi'),
  ];
}

// ── Read unapproved sheet into pending items ───────────────────────────────
function readUnapproved(ss, sheetName, type) {
  // Per-sheet marks: getLastRow/getLastColumn are SERVER round-trips and this
  // function was making four of them for what is usually a tiny sheet. Config
  // bounds collapse all four into one getRange(); `Unapproved_Loan.cfg` shows
  // the one-off Config read and a `lastRow` mark means Config had no entry and
  // the old round-trips were used instead.
  const p = sheetName + '.';
  const sheet = ss.getSheetByName(sheetName);
  tm(p + 'sheet');
  if (!sheet) return [];
  const b = configBounds(ss)[sheetName];
  tm(p + 'cfg');
  // Unapproved_EMI predates Payment Mode / Notes. Grow it before reading so the
  // range below doesn't overshoot the sheet (that throws, then falls back to a
  // wider getDataRange). Skipped entirely once Config reports the new width.
  if (type !== 'loan' && !(b && b.cols >= 19)) ensureEmiCols_(sheet);
  const rows = readDataRows(sheet, 2, b, type === 'loan' ? 32 : 19, p);
  const out = rows
    .filter(r => r[0] && String(r[1]).toLowerCase() === 'pending')
    .map(r => {
      let data = {};
      if (type === 'loan') {
        // Cols: ID(0) Status(1) SubmittedBy(2) SubmittedAt(3) Note(4)
        // Bill Date(5) CustomerName(6) Phone(7) Aadhaar(8) Model(9)
        // DeviceType(10) Price(11) Down(12) PFee(13) Interest(14)
        // Tenure(15) EmiStart(16) Guarantor(17) AppLock(18) AKShare(19) RateOfInterest(20)
        // LockingApp(21) LockAppCode(22) LockCodeReassign(23) YOB(24)..Colony(31)
        data = {
          billDate:fmtDate(r[5]), customerName:r[6], phone:r[7], idNum:r[8],
          model:r[9], deviceType:r[10], price:r[11], downPayment:r[12],
          processingFee:r[13], interest:r[14], tenure:r[15], emiStart:fmtDate(r[16]),
          guarantor:r[17], appLockCharge:r[18], akShare:r[19]*100,
          aksShare:100-(r[19]*100),
          rateOfInterest: (parseFloat(r[20])||0) * 100,
          lockingApp: String(r[21]||'').trim(),
          lockAppCode: String(r[22]||'').trim(),
          lockCodeReassign: String(r[23]||'').trim(),
          yob: r[24], landlord: r[25], husband: r[26], father: r[27], pincode: r[28], district: r[29], area: r[30], colony: r[31],
          // Derived fields for display in approval card
          loanId: (String(r[6]).split(' ')[0] || '') + String(r[8]).slice(-4) + '/1',
          monthlyEmi: 0, financeAmount: 0, totalAmount: 0,
          akAmount: 0, aksAmount: 0,
        };
      } else {
        // Cols: ID(0) Status(1) SubmittedBy(2) SubmittedAt(3) Note(4)
        // EMI_ID(5) CustomerName(6) Model(7) EMI_Start_Date(8) EMI_Number(9)
        // EMI_Date(10) LoanID(11) Received(12) Received_date(13) MISC(14) Cashflow(15)
        // MISC_Type(16) PaymentMode(17) Notes(18)
        const cashflow = parseFloat(r[15])||0;
        const misc = parseFloat(r[14])||0;
        const emiIdRaw = String(r[5]||'');
        data = {
          loanId: emiIdRaw.replace(/_\d+$/, ''), customerName:r[6], model:r[7], emiStartDate:fmtDate(r[8]), emiNum:r[9],
          date:fmtDate(r[13]),rowNumber:r[11],received:r[12],
          scheduledDate:fmtDate(r[10]),misc:misc,miscType:r[16],
          amount:cashflow,expectedAmount:cashflow - misc,
          mode:String(r[17]||'').trim(), notes:String(r[18]||'').trim(),
        };
      }
      return { id:String(r[0]), type, status:String(r[1]),
               submittedBy:String(r[2]), submittedAt:String(r[3]),
               note:String(r[4]||''), data };
    });
  tm(p + 'map');
  return out;
}

// ── Append approved loan to Input sheet ───────────────────────────────────
// row comes from Unapproved_Loan: ID(0) Status(1) SubmittedBy(2) SubmittedAt(3) Note(4)
// Bill Date(5) CustomerName(6) Phone(7) Aadhaar(8) Model(9)
// DeviceType(10) Price(11) Down(12) PFee(13) Interest(14)
// Tenure(15) EmiStart(16) Guarantor(17) AppLock(18) AKShare(19) RateOfInterest(20)
// LockingApp(21) LockAppCode(22)  -> Input cols A..S, so S is the Lock App Code.
function appendToInput(ss, row) {
  const headers = ['Bill Date','Customer Name','Customer mobile no','Customer AADHAR / PAN',
    'Mobile model','Device Type','Mobile amount','Down payment','Processing Fee','Interest',
    'EMI Duration','EMI Start Date','Guarantor/ Alternate no/ Comments','App Lock Charge',
    'AK Share','AK paid to Kunal','AKS paid to Kunal','Locking app','Lock App Code'];
  const sheet = ensureSheet(ss, INPUT_SHEET, headers);
  const rowNum = sheet.getLastRow() + 1;
  // All text columns: B name, C mobile, D Aadhaar/PAN, E model, F device type,
  // M guarantor, R locking app, S lock code.
  // Set Plain text BEFORE appendRow; doing it afterwards is too late.
  setTextFormat_(sheet, rowNum, [2,3,4,5,6,13,18,19]);
  sheet.appendRow([
    row[5], row[6], String(row[7]||''), String(row[8]||''),
    row[9], row[10], row[11], row[12],
    row[13], row[14], row[15], row[16],
    String(row[17]||''), row[18], row[19], '', '', row[21] || '', String(row[22]||''),
  ]);
}

// ── Append approved EMI to logged EMI sheet ───────────────────────────────
// row comes from Unapproved_EMI: ID(0) Status(1) SubmittedBy(2) SubmittedAt(3) Note(4)
// EMI_ID(5) CustomerName(6) Model(7) EMI_Start_Date(8) EMI_Number(9)
// EMI_Date(10) LoanID(11) Received(12) Received_date(13) MISC(14) Cashflow(15) MISC_Type(16)
// Approved partial payments stay in Unapproved_EMI until the whole EMI is
// collected. These helpers sum every approved row for an EMI_ID so several
// receipts (2000 + 1000 + 3000) become one 6000 logged EMI row instead of one
// row per receipt.
// MISC is stored as (amount - expected), so the EMI this row is working
// towards is Cashflow - MISC. For a 2000 receipt on a 6000 EMI that is
// 2000 - (-4000) = 6000, not 2000 + (-4000) = -2000.
function partialExpected_(row) {
  return Math.max(0, (parseFloat(row[15]) || 0) - (parseFloat(row[14]) || 0));
}

// The loan's standard monthly EMI, from the Data tab. Used as the authority for
// deciding when a set of receipts covers an EMI; the amount columns on older
// partial rows are not always reliable. `cache` is an optional per-execution
// map so a bulk approval reads each loan only once.
function loanMonthlyEmi_(ss, loanId, cache) {
  const key = String(loanId || '').trim();
  if (!key) return 0;
  if (cache && Object.prototype.hasOwnProperty.call(cache, key)) return cache[key];
  let val = 0;
  try {
    const ds = ss.getSheetByName(DATA_SHEET);
    if (ds && ds.getLastRow() > 1) {
      const ids = ds.getRange(2, C.loanId + 1, ds.getLastRow() - 1, 1).getValues();
      for (let i = 0; i < ids.length; i++) {
        if (String(ids[i][0]).trim() === key) {
          const cell = ds.getRange(i + 2, C.monthlyEmi + 1, 1, 1).getValues();
          val = parseFloat(cell[0][0]) || 0;
          break;
        }
      }
    }
  } catch (e) { val = 0; }
  if (cache) cache[key] = val;
  return val;
}

// The EMI basis the agent was actually told to collect: the Data-tab monthly EMI
// less any "Extra EMI Received" already held for the loan. The loan-detail
// Collect button (js/emi.js) has always subtracted that extra amount, so using
// the raw monthly EMI here made the server demand more than the screen asked
// for. That mismatch is what pushed a receipt that fully covered the displayed
// Collect amount into the force-complete path. Returns null when the loan (or
// its monthly EMI) cannot be found, so callers can fall back to row data.
function loanEmiBasis_(ss, loanId, cache) {
  const key = String(loanId || '').trim();
  if (!key) return null;
  if (cache && Object.prototype.hasOwnProperty.call(cache, key)) return cache[key];
  let basis = null;
  try {
    const ds = ss.getSheetByName(DATA_SHEET);
    if (ds && ds.getLastRow() > 1) {
      const ids = ds.getRange(2, C.loanId + 1, ds.getLastRow() - 1, 1).getValues();
      for (let i = 0; i < ids.length; i++) {
        if (String(ids[i][0]).trim() === key) {
          const std = parseFloat(ds.getRange(i + 2, C.monthlyEmi + 1, 1, 1).getValues()[0][0]) || 0;
          const extra = parseFloat(ds.getRange(i + 2, C.extraEmiReceived + 1, 1, 1).getValues()[0][0]) || 0;
          if (std > 0) basis = { std: std, extra: extra };
          break;
        }
      }
    }
  } catch (e) { basis = null; }
  if (cache) cache[key] = basis;
  return basis;
}

// Every receipt still waiting in Unapproved_EMI for this EMI_ID, whether it has
// been approved or is still pending. Pending does not mean unpaid: the money
// was taken and the row just has not been reviewed. `exceptId` skips the row
// being approved right now so it is never counted twice.
function readOpenReceiptsForEmi_(ss, emiId, exceptId) {
  const key = String(emiId || '').trim();
  const skip = String(exceptId == null ? '' : exceptId);
  const out = [];
  const sheet = ss.getSheetByName(UNAPP_EMI_SHEET);
  if (!key || !sheet || sheet.getLastRow() < 2) return out;
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    const status = String(data[i][1] || '').toLowerCase().trim();
    if (String(data[i][5] || '').trim() !== key) continue;
    if (status !== 'approved' && status !== 'pending') continue;
    if (skip && String(data[i][0] || '') === skip) continue;
    // A pending row is only folded in when it looks like a partial receipt.
    // A separate pending full/final submission for the same EMI is left alone
    // so approving one receipt cannot silently swallow another.
    if (status === 'pending') {
      const rawAmt = Number(data[i][15]);
      const rawMisc = Number(data[i][14]);
      const rowExpected = (isFinite(rawAmt) && isFinite(rawMisc))
        ? Math.max(0, rawAmt - rawMisc) : 0;
      const typeLower = String(data[i][16] || '').toLowerCase().trim();
      const looksPartial = typeLower === 'partial payment'
        || (rowExpected > 0 && rawAmt < rowExpected - 1);
      if (!looksPartial) continue;
    }
    let amount, misc;
    try {
      const normalized = normalizePendingEmiRow_(data[i]);
      amount = normalized[15];
      misc = normalized[14];
    } catch (e) {
      // Only the money columns matter for aggregation. A legacy row with a bad
      // date/text field still counts if its amounts are usable; otherwise the
      // error is re-thrown so the admin fixes it instead of losing the money.
      amount = Number(data[i][15]);
      misc = Number(data[i][14]);
      if (!isFinite(amount) || !isFinite(misc)) throw e;
    }
    out.push({
      id: String(data[i][0] || ''),
      rowNumber: i + 1,
      status: status,
      amount: amount,
      misc: misc,
      row: data[i],
    });
  }
  return out;
}

// Removes exactly the receipts that were just folded into one logged row, so
// none of them can be approved again later. Deletion is by receipt id, not by
// "every row for this EMI": readOpenReceiptsForEmi_ deliberately skips some
// pending rows (a separate full/final submission), and those must survive.
// Bottom-up so deleting a lower row never shifts the row numbers above it.
function deleteReceiptsByIds_(ss, receipts) {
  const ids = {};
  (receipts || []).forEach(p => {
    const id = String(p && p.id != null ? p.id : '').trim();
    if (id) ids[id] = true;
  });
  if (!Object.keys(ids).length) return;
  const sheet = ss.getSheetByName(UNAPP_EMI_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return;
  const data = sheet.getDataRange().getValues();
  for (let i = data.length - 1; i >= 1; i--) {
    if (ids[String(data[i][0] || '').trim()]) sheet.deleteRow(i + 1);
  }
}

// Writes one logged-EMI row for the whole EMI. `row` supplies identity fields
// (EMI_ID, customer, model, dates); the amount columns are rebuilt from the sum
// of all receipts. MISC is ALWAYS Cashflow - the EMI's own amount, even when
// Extra EMI Received lowered what had to be collected: that extra is a separate
// credit, not part of this row's cashflow. `measured` says whether `emiAmount`
// is a real target: without one, MISC stays neutral instead of inventing a value.
function appendAggregatedEmi_(ss, row, total, emiAmount, measured) {
  const out = row.slice();
  const misc = measured ? Math.round((total - emiAmount) * 100) / 100 : 0;
  out[14] = misc;                                                             // MISC = Cashflow - EMI amount
  out[15] = total;                                                            // Cashflow
  out[16] = measured && Math.abs(misc) > 1
    ? (String(row[16] || '').trim() || 'Extra EMI received')
    : '';
  appendToLoggedEmi(ss, out);
}

function appendToLoggedEmi(ss, row) {
  const headers = ['EMI_ID','Customer Name','Mobile Model','EMI_Start_Date','EMI_Number',
    'EMI_Date','Loan ID','Received','Received_date','MISC','Cashflow','MISC Type'];
  const sheet = ensureSheet(ss, LOGGED_EMI_SHEET, headers);
  sheet.appendRow([
    row[5], row[6], row[7], row[8], row[9],
    row[10], row[11], row[12], row[13], row[14], row[15], row[16],
  ]);
}

// ── Build full loan object from row ──────────────────────────────────────
function buildFullLoan(r) {
  const dur = parseInt(r[C.emiDuration])||0;
  const emiStartRaw = r[C.emiStartDate];
  const emiStart    = (emiStartRaw instanceof Date&&!isNaN(emiStartRaw))?emiStartRaw:null;
  const eK=[C.emi1,C.emi2,C.emi3,C.emi4,C.emi5,C.emi6,C.emi7,C.emi8];
  const dK=[C.emiDate1,C.emiDate2,C.emiDate3,C.emiDate4,C.emiDate5,C.emiDate6,C.emiDate7,C.emiDate8];
  const mK=[C.emiMisc1,C.emiMisc2,C.emiMisc3,C.emiMisc4,C.emiMisc5,C.emiMisc6,C.emiMisc7,C.emiMisc8];
  const cK=[C.cashflow1,C.cashflow2,C.cashflow3,C.cashflow4,C.cashflow5,C.cashflow6,C.cashflow7,C.cashflow8];
  const slots=[];
  for(let i=0;i<Math.min(dur,8);i++){
    let sd='';
    if(emiStart){const d=new Date(emiStart);d.setMonth(d.getMonth()+i);sd=fmtDate(d);}
    slots.push({num:i+1,received:boolish_(r[eK[i]]),scheduledDate:sd,
      receivedDate:fmtDate(r[dK[i]]),misc:parseFloat(r[mK[i]])||0,cashflow:parseFloat(r[cK[i]])||0});
  }
  const defaultFlag  = String(r[C.defaulted]||'').trim().toLowerCase();
  const isDefaulted  = defaultFlag==='defaulted';
  const isSettled    = defaultFlag==='settled';
  const emiCompleted = String(r[C.emiCompleted]||'').trim().toUpperCase()==='YES';
  let status='Active'; if(emiCompleted) status='Closed'; if(isSettled) status='Settled'; if(isDefaulted) status='Defaulted';
  return {
    loanId:String(r[C.loanId]).trim(),billDate:fmtDate(r[C.billDate]),
    customerName:String(r[C.customerName]||'').trim(),phone:(r[C.phone] instanceof Date) ? '' : String(r[C.phone]||'').trim(),
    aadhaarPan:(r[C.aadhaarPan] instanceof Date) ? '' : String(r[C.aadhaarPan]||'').trim(),model:String(r[C.model]||'').trim(),
    deviceType:String(r[C.deviceType]||'').trim(),mobileAmount:parseFloat(r[C.mobileAmount])||0,
    downPayment:parseFloat(r[C.downPayment])||0,processingFee:parseFloat(r[C.processingFee])||0,
    interest:parseFloat(r[C.interest])||0,emiDuration:dur,emiStartDate:fmtDate(r[C.emiStartDate]),
    totalAmount:parseFloat(r[C.totalAmount])||0,monthlyEmi:parseFloat(r[C.monthlyEmi])||0,
    financeAmount:parseFloat(r[C.financeAmount])||0,appLockCharge:parseFloat(r[C.appLockCharge])||0,
    akShare:parseFloat(r[C.akShare])||0,aksShare:parseFloat(r[C.aksShare])||0,
    akAmount:parseFloat(r[C.akAmount])||0,aksAmount:parseFloat(r[C.aksAmount])||0,
    guarantor:String(r[C.guarantor]||'').trim(),customerId:String(r[C.customerId]||'').trim(),
    nextEmiDate:fmtDate(r[C.nextEmiDate]),lastEmiDate:fmtDate(r[C.lastEmiDate]),
    remainingPrincipal:parseFloat(r[C.remainingPrincipal])||0,
    remainingInterest:parseFloat(r[C.remainingInterest])||0,
    totalPending:parseFloat(r[C.totalPending])||0,receivedTotal:parseFloat(r[C.receivedTotal])||0,
    receivedPrincipal:parseFloat(r[C.receivedPrincipal])||0,
    receivedInterest:parseFloat(r[C.receivedInterest])||0,
    numReceivedEmi:parseInt(r[C.numReceivedEmi])||0,lateEmis:parseInt(r[C.lateEmis])||0,
    latePaymentFine:parseFloat(r[C.latePaymentFine])||0,
    extraEmiReceived:parseFloat(r[C.extraEmiReceived])||0,
    earlyClosing:parseFloat(r[C.earlyClosing])||0,recoveryCharge:parseFloat(r[C.recoveryCharge])||0,
    akPaidToKunal:parseFloat(r[C.akPaidToKunal])||0,aksPaidToKunal:parseFloat(r[C.aksPaidToKunal])||0,
    akShareOfEmi:parseFloat(r[C.akShareOfEmi])||0,aksShareOfEmi:parseFloat(r[C.aksShareOfEmi])||0,
    rateOfInterest:parseFloat(r[C.rateOfInterest])||0,finalRoi:parseFloat(r[C.finalRoi])||0,
    maxInterestDiscount:parseFloat(r[C.maxInterestDiscount])||0,totalEmi:parseInt(r[C.totalEmi])||0,
    downPaymentPct:parseFloat(r[C.downPaymentPct])||0,
    lockingApp:String(r[C.lockingApp]||'').trim(),lockingAppCode:String(r[C.lockingAppCode]||'').trim(),
    lockRemoved:r[C.lockRemoved]===true,
    driveLink:String(r[C.driveLink]||'').trim(),
    defaultComment:String(r[C.defaultComment]||'').trim(),
    revisedDateData:fmtDate(r[C.revisedDateData]),
    welcomeMsgText:String(r[C.welcomeMsgText]||'').trim(),
    emiMsgText:String(r[C.emiMsgText]||'').trim(),
    lastDateMsgText:String(r[C.lastDateMsgText]||'').trim(),
    thankYouMsgText:String(r[C.thankYouMsgText]||'').trim(),
    loanClosingMsgText:String(r[C.loanClosingMsgText]||'').trim(),
    revisedDateMsg:String(r[C.revisedDateMsg]||'').trim(),
    status,isDefaulted,isSettled,emiCompleted,slots,_slim:false,
  };
}

function ensureSheet(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1,1,1,headers.length).setValues([headers]);
    const hdr = sheet.getRange(1,1,1,headers.length);
    hdr.setFontWeight('bold');
    hdr.setBackground('#534AB7');
    hdr.setFontColor('#ffffff');
    sheet.autoResizeColumns(1,headers.length);
  }
  return sheet;
}

// Unapproved_EMI existed before Payment Mode / Notes were introduced, and
// ensureSheet() only writes headers when it creates a sheet — so grow the
// sheet and back-fill those two headers before anything reads or writes them.
function ensureEmiCols_(sheet) {
  if (sheet.getMaxColumns() < 19) sheet.insertColumnsAfter(sheet.getMaxColumns(), 19 - sheet.getMaxColumns());
  if (!String(sheet.getRange(1, 18).getValue() || '').trim()) sheet.getRange(1, 18).setValue('Payment Mode');
  if (!String(sheet.getRange(1, 19).getValue() || '').trim()) sheet.getRange(1, 19).setValue('Notes');
}

// Revised_Dates grew a 7th column (Recovery_Charge) after the sheet already
// existed in production. ensureSheet() only writes headers when it creates the
// tab, so without this an existing sheet would receive a G value with no
// header — which the Data-tab lookup formula could not key on.
function ensureRevisedCols_(sheet) {
  if (sheet.getMaxColumns() < 7) sheet.insertColumnsAfter(sheet.getMaxColumns(), 7 - sheet.getMaxColumns());
  if (!String(sheet.getRange(1, 7).getValue() || '').trim()) sheet.getRange(1, 7).setValue('Recovery_Charge');
}

function deleteFromSheet(ss, sheetName, id) {
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() < 2) return;
  const vals = sheet.getDataRange().getValues();
  // Group contiguous matching rows so each run is a single deleteRows call
  // (per-row deleteRow is very slow on large sheets).
  const runs = [];
  for (let i = vals.length - 1; i >= 1; i--) {
    if (String(vals[i][0]) === String(id)) {
      const row = i + 1;
      if (runs.length && runs[0].start === row + runs[0].len) runs[0].start = row;
      else runs.unshift({ start: row, len: 1 });
    }
  }
  runs.forEach(r => sheet.deleteRows(r.start, r.len));
}

function readRowById(ss, sheetName, id) {
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() < 2) return null;
  const nCols = sheet.getLastColumn();
  const rows  = sheet.getRange(2,1,sheet.getLastRow()-1,nCols).getValues();
  for (let i=0;i<rows.length;i++){
    if (String(rows[i][0])===String(id)) return rows[i];
  }
  return null;
}

// Convert YYYY-MM-DD string (from HTML date input) to DD-Mon-YY
function fmtDateFromYMD(str) {
  if (!str) return '';
  const m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return fmtDate(parseFlexDate(str)); // fallback
  const M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const yr = String(parseInt(m[1])).slice(-2);
  return parseInt(m[3]) + '-' + M[parseInt(m[2])-1] + '-' + yr;
}

// Parse flexible date strings (DD-Mon-YY, YYYY-MM-DD, etc.) → JS Date
function parseFlexDate(str) {
  if (!str) return null;
  const s = String(str).trim();
  // DD-Mon-YY / DD-Mon-YYYY. "Sept" is a known en-IN Chrome abbreviation.
  const m1 = s.match(/^(\d{1,2})[\-\/](\w{3,4})[\-\/](\d{2,4})$/);
  if (m1) {
    const months = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,sept:8,oct:9,nov:10,dec:11};
    const mon = months[m1[2].toLowerCase()];
    if (mon !== undefined) {
      let yr = parseInt(m1[3]); if (yr<100) yr += yr<50?2000:1900;
      return new Date(yr, mon, parseInt(m1[1]));
    }
  }
  // YYYY-MM-DD
  const m2 = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m2) return new Date(parseInt(m2[1]), parseInt(m2[2])-1, parseInt(m2[3]));
  // DD/MM/YYYY
  const m3 = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m3) {
    let yr = parseInt(m3[3]); if (yr<100) yr += yr<50?2000:1900;
    return new Date(yr, parseInt(m3[2])-1, parseInt(m3[1]));
  }
  return null;
}

function fmtDate(val) {
  if (!val) return '';
  const M=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  if (val instanceof Date && !isNaN(val))
    return val.getDate()+'-'+M[val.getMonth()]+'-'+String(val.getFullYear()).slice(-2);
  return String(val).trim();
}

// ── Type guards for sheet writes ──────────────────────────────────────────
// Every rejected value throws BEFORE appendRow/setValues, so a bad payload can
// never leave a half-written row behind. doPost's outer catch turns the Error
// into {ok:false, error:'...'} for the client.
function numOrNull_(v) {
  // Numbers must arrive as numbers. Numeric-looking text ("5000") is a wrong
  // type and is rejected, not parsed and written as a number.
  if (typeof v !== 'number' || !isFinite(v)) return null;
  return v;
}

function requireNum_(label, v, opts) {
  const o = opts || {};
  const n = numOrNull_(v);
  if (n === null) throw new Error(label + ' must be a number');
  if (o.min !== undefined && n < o.min) throw new Error(label + ' must be at least ' + o.min);
  if (o.max !== undefined && n > o.max) throw new Error(label + ' must be at most ' + o.max);
  return n;
}

function requireInt_(label, v, opts) {
  const n = requireNum_(label, v, opts);
  if (!Number.isInteger(n)) throw new Error(label + ' must be a whole number');
  return n;
}

// Text must arrive as text. Missing values are allowed only when the caller
// explicitly passes allowBlank:true; numbers/objects are rejected, notString()-ed.
function requireText_(label, v, opts) {
  const o = opts || {};
  if (v === null || v === undefined) {
    if (o.allowBlank) return '';
    throw new Error(label + ' is required');
  }
  if (typeof v !== 'string') throw new Error(label + ' must be text');
  const s = v.trim();
  if (!o.allowBlank && s === '') throw new Error(label + ' is required');
  if (o.max !== undefined && s.length > o.max) throw new Error(label + ' is too long');
  return s;
}

// Legacy pending rows can hold a numeric cell where the app now expects text
// (e.g. a 10-digit mobile stored as a number before the cell was formatted as
// Plain text). This helper is ONLY for values READ FROM a sheet: it turns a real
// number into the text a user typed. New writes still use requireText_ directly,
// so bad types are rejected there instead of being silently coerced.
function requireSheetText_(label, v, opts) {
  if (typeof v === 'number' && isFinite(v)) return requireText_(label, String(v), opts);
  return requireText_(label, v, opts);
}

// Writes require real booleans. `strict:true` rejects legacy text as well;
// without it, TRUE/true/1/FALSE/false/0 are accepted and normalized.
function requireBool_(label, v, opts) {
  const o = opts || {};
  if (typeof v === 'boolean') return v;
  if (o.strict) throw new Error(label + ' must be true or false');
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === '') return false;
  throw new Error(label + ' must be TRUE or FALSE');
}

function ymdOrNull_(v) {
  if (v instanceof Date) return isNaN(v) ? null : Utilities.formatDate(v, 'IST', 'yyyy-MM-dd');
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = parseInt(m[1], 10), mo = parseInt(m[2], 10), d = parseInt(m[3], 10);
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return s;
}

// Accepts every date shape the app can legitimately produce before a sheet
// write: YYYY-MM-DD from HTML date inputs, Date objects or DD-Mon-YY(/YYYY)
// from sheets, the Chrome en-IN "Sept" spelling, and DD/MM/YYYY from pasted
// display values. Unknown words still throw instead of becoming a blank cell.
function sheetDateOrNull_(v) {
  const ymd = ymdOrNull_(v);
  if (ymd) return fmtDateFromYMD(ymd);
  if (v instanceof Date) return null;
  const s = String(v == null ? '' : v).trim();
  const months = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,sept:8,oct:9,nov:10,dec:11};

  // DD-Mon-YY / DD-Mon-YYYY. \w{3,4} covers "Sep" and Chrome's "Sept".
  const m = s.match(/^(\d{1,2})[\-\/](\w{3,4})[\-\/](\d{2,4})$/);
  if (m) {
    const mon = months[m[2].toLowerCase()];
    if (mon === undefined) return null;
    let yr = parseInt(m[3], 10); if (yr < 100) yr += yr < 50 ? 2000 : 1900;
    const day = parseInt(m[1], 10);
    const dt = new Date(yr, mon, day);
    if (dt.getFullYear() !== yr || dt.getMonth() !== mon || dt.getDate() !== day) return null;
    return fmtDate(dt);
  }

  // DD/MM/YYYY — the numeric form shown in the detail table.
  const n = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (n) {
    let yr = parseInt(n[3], 10); if (yr < 100) yr += yr < 50 ? 2000 : 1900;
    const mon = parseInt(n[2], 10) - 1, day = parseInt(n[1], 10);
    const dt = new Date(yr, mon, day);
    if (dt.getFullYear() !== yr || dt.getMonth() !== mon || dt.getDate() !== day) return null;
    return fmtDate(dt);
  }
  return null;
}

function requireSheetDate_(label, v, allowBlank) {
  if (v === null || v === undefined || String(v).trim() === '') {
    if (allowBlank) return '';
    throw new Error(label + ' is required');
  }
  const out = sheetDateOrNull_(v);
  if (!out) throw new Error(label + ' is invalid (use YYYY-MM-DD, DD-Mon-YY, or DD/MM/YYYY)');
  return out;
}

function requireYmd_(label, v) {
  const ymd = ymdOrNull_(v);
  if (ymd) return ymd;
  // Also accept the sheet-style dates above and canonicalize them back to the
  // YYYY-MM-DD string that Config!B3 and the message log expect. Going through
  // sheetDateOrNull_ keeps calendar validation (31-Feb is still rejected).
  const sheetDate = sheetDateOrNull_(v);
  const m = String(sheetDate || '').match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (!m) throw new Error(label + ' must be a valid date');
  const months = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
  const mon = months[m[2].toLowerCase()];
  if (mon === undefined) throw new Error(label + ' must be a valid date');
  let yr = parseInt(m[3], 10); if (yr < 100) yr += yr < 50 ? 2000 : 1900;
  return yr + '-' + String(mon + 1).padStart(2, '0') + '-'
       + String(parseInt(m[1], 10)).padStart(2, '0');
}

// Old sheets contain real booleans and text 'TRUE'/'FALSE' in equal measure.
// Treat both as booleans on read; writes already produce real booleans.
function boolish_(v) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0 || v === '' || v === null || v === undefined) return false;
  const s = String(v).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

// One-based columns, applied to the target row BEFORE the value is written.
function setTextFormat_(sheet, rowNum, oneBasedCols) {
  (oneBasedCols || []).forEach(c => { if (c > 0) sheet.getRange(rowNum, c).setNumberFormat('@'); });
}

// Approval copies values out of Unapproved_* rows. Validate and normalize the
// whole row ONCE at the start of approval so a legacy row with the wrong type
// cannot be copied into Input / logged EMI / customerDetail.
function normalizePendingLoanRow_(row) {
  const out = row.slice();
  out[5]  = requireSheetDate_('Bill Date', row[5], false);
  out[6]  = requireSheetText_('Customer Name', row[6], {allowBlank:true});
  out[7]  = requireSheetText_('Customer mobile no', row[7], {allowBlank:true});
  out[8]  = requireSheetText_('Customer AADHAR / PAN', row[8], {allowBlank:true});
  out[9]  = requireSheetText_('Mobile model', row[9], {allowBlank:true});
  out[10] = requireSheetText_('Device Type', row[10], {allowBlank:true});
  out[11] = requireNum_('Mobile amount', row[11], {min:0});
  out[12] = requireNum_('Down payment', row[12], {min:0});
  out[13] = requireNum_('Processing fee', row[13], {min:0});
  out[14] = requireNum_('Interest', row[14], {min:0});
  out[15] = requireInt_('EMI Duration', row[15], {min:1});
  out[16] = requireSheetDate_('EMI Start Date', row[16], false);
  out[17] = requireSheetText_('Guarantor/ Alternate no/ Comments', row[17], {allowBlank:true});
  out[18] = requireNum_('App lock charge', row[18], {min:0});
  out[19] = requireNum_('AK Share', row[19], {min:0});
  out[20] = requireNum_('Rate of Interest', row[20], {min:0});
  out[21] = requireSheetText_('Locking App', row[21], {allowBlank:true});
  out[22] = requireSheetText_('Lock App Code', row[22], {allowBlank:true});
  out[23] = requireSheetText_('LockCodeReassign', row[23], {allowBlank:true});
  out[24] = requireSheetText_('YOB', row[24], {allowBlank:true});
  out[25] = requireSheetText_('Landlord', row[25], {allowBlank:true});
  out[26] = requireSheetText_('Husband', row[26], {allowBlank:true});
  out[27] = requireSheetText_('Father', row[27], {allowBlank:true});
  out[28] = requireSheetText_('Pincode', row[28], {allowBlank:true});
  out[29] = requireSheetText_('District', row[29], {allowBlank:true});
  out[30] = requireSheetText_('Area', row[30], {allowBlank:true});
  out[31] = requireSheetText_('Colony', row[31], {allowBlank:true});
  return out;
}

function normalizePendingEmiRow_(row) {
  const out = row.slice();
  out[5]  = requireSheetText_('EMI_ID', row[5], {allowBlank:false});
  out[6]  = requireSheetText_('Customer Name', row[6], {allowBlank:true});
  out[7]  = requireSheetText_('Mobile Model', row[7], {allowBlank:true});
  out[8]  = requireSheetDate_('EMI Start Date', row[8], true);
  out[9]  = requireInt_('EMI Number', row[9], {min:1});
  out[10] = requireSheetDate_('EMI Date', row[10], true);
  out[11] = requireSheetText_('Loan ID', row[11], {allowBlank:true});
  out[12] = row[12] === undefined || row[12] === null ? true : requireBool_('Received', row[12]);
  out[13] = requireSheetDate_('Received Date', row[13], true);
  out[14] = requireNum_('MISC', row[14]);
  out[15] = requireNum_('Cashflow', row[15], {min:0});
  out[16] = requireSheetText_('MISC Type', row[16], {allowBlank:true});
  out[17] = requireSheetText_('Payment Mode', row[17], {allowBlank:true});
  out[18] = requireSheetText_('Notes', row[18], {allowBlank:true});
  return out;
}

// One logged-EMI row generated by early closing / multiple-EMI approval.
// Every value is validated/normalized before the bulk setValues.
function buildAutoLoggedEmiRow_(loanId, loanRow, slotIdx, scheduledDate, cash, stdEmi, receivedDate, miscType) {
  return [
    requireSheetText_('Loan ID', loanRow[C.loanId]) + '_' + (slotIdx + 1),
    requireSheetText_('Customer Name', loanRow[C.customerName], {allowBlank:true}),
    requireSheetText_('Mobile Model', loanRow[C.model], {allowBlank:true}),
    requireSheetDate_('EMI Start Date', loanRow[C.emiStartDate], true),
    slotIdx + 1,
    scheduledDate,
    requireSheetText_('Loan ID', loanId),
    true,
    receivedDate,
    requireNum_('MISC', cash - stdEmi),
    requireNum_('Cashflow', cash, {min:0}),
    requireSheetText_('MISC Type', miscType, {allowBlank:true}),
  ];
}

function readAllUsers(ss) {
  // There are no built-in accounts: the Users sheet is the only source of
  // logins. A missing or empty sheet therefore returns nobody, and sign-in
  // fails until an admin row is added to the sheet.
  const sheet = ss.getSheetByName(USERS_SHEET);
  if (!sheet) return [];
  // Header + every data row in ONE read. This used to be getLastRow(),
  // getLastColumn(), a header getValues(), getLastRow() again, then a data
  // getValues() - five separate round-trips on a tab that a single push reads
  // twice (here, and again through usersFingerprint). minCols=10 is the widest
  // of the columns the mapping below looks for, so an under-counting Config
  // cannot make col() report -1 for a column that really is there.
  const all = readDataRows(sheet, 1, configBounds(ss)[USERS_SHEET], 10, 'users.');
  if (all.length < 2) return [];
  const headers = all[0].map(h => String(h || '').trim().toLowerCase());
  const col = name => {
    const i = headers.indexOf(name);
    return i === -1 ? -1 : i;
  };
  const ci = { id:col('id'), username:col('username'), pin:col('pin'), name:col('name'), role:col('role'),
    loan:col('loan'), allLoans:col('allloans'), approvals:col('approvals'), submit:col('submit'), stock:col('stock') };
  const read = (r, key, def) => ci[key] >= 0 ? String(r[ci[key]] || '').trim() : def;
  const readBool = (r, key) => read(r, key, '').toUpperCase() === 'TRUE';

  const raw = all.slice(1);
  const users = raw.filter(r => r[0] && String(r[0]).trim()).map(r => ({
    id: read(r, 'id', String(r[0]).trim()),
    username: read(r, 'username'),
    pin: read(r, 'pin'),
    name: read(r, 'name'),
    role: read(r, 'role'),
    perms: {
      loan:      readBool(r, 'loan'),
      allLoans:  readBool(r, 'allLoans'),
      approvals: readBool(r, 'approvals'),
      submit:    readBool(r, 'submit'),
      stock:     readBool(r, 'stock'),
    },
  }));
  return users;
}

// Public version — no PINs exposed (used by GET readUsers)
function readAllUsersPublic(ss) {
  return getCachedUsers(ss).map(({ pin, ...u }) => u);
}

// ── Cached user list — avoids a full Users-sheet read on EVERY request ────
// TTL 300 s. Bust with bustUsersCache() whenever users are added/removed.
// Note: edits made directly in the Users sheet take up to 5 min to be seen.
function getCachedUsers(ss) {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('users_cache');
  if (cached) {
    try { return JSON.parse(cached); } catch(e) { /* fall through */ }
  }
  const users = readAllUsers(ss);
  try {
    const str = JSON.stringify(users);
    if (str.length <= 95000) cache.put('users_cache', str, 300);
  } catch(e) {}
  return users;
}

function bustUsersCache() {
  try { CacheService.getScriptCache().remove('users_cache'); } catch(e) {}
}

function verifyAuth(ss, userId, pin) {
  const users = getCachedUsers(ss);
  return users.some(u => u.id === userId && u.pin === pin);
}

// Create a session token for a logged-in user
function createSession(user) {
  const token = Utilities.getUuid();
  ScriptProperties.setProperty('session_' + token,
    JSON.stringify({ __sess:1, u:user, exp: Math.floor(Date.now()/1000) + SESSION_TOKEN_TTL }));
  pruneSessions_();
  return token;
}

// Script Properties allows 500 keys in total and every login mints one, so
// expired sessions are swept whenever a new one is created — never on a
// request path. A session from before the expiring format is kept: it is
// upgraded (or dropped) the next time that device calls restoreSession.
function pruneSessions_() {
  let all;
  try { all = ScriptProperties.getAll(); } catch (e) { return; }
  const now = Math.floor(Date.now() / 1000);
  Object.keys(all).forEach(k => {
    if (k.indexOf('session_') !== 0) return;
    try {
      const p = JSON.parse(all[k]);
      if (p && p.__sess === 1 && p.exp && p.exp < now) ScriptProperties.deleteProperty(k);
    } catch (e) { /* unparsable — leave it for a human, never delete blind */ }
  });
}

// Drops every session belonging to one user — called when an account is
// deleted, so a removed user's device loses access on its next request instead
// of keeping a token alive until it expires. Handles both storage shapes.
function revokeUserSessions_(userId) {
  let all;
  try { all = ScriptProperties.getAll(); } catch (e) { return; }
  const want = String(userId);
  Object.keys(all).forEach(k => {
    if (k.indexOf('session_') !== 0) return;
    try {
      const p = JSON.parse(all[k]);
      const u = (p && p.__sess === 1) ? p.u : p;
      if (u && String(u.id) === want) ScriptProperties.deleteProperty(k);
    } catch (e) { /* unparsable — not a session we can attribute to anyone */ }
  });
}

// ── SNAPSHOT (Path B) ───────────────────────────────────────────────────────
// A 5-minute time-driven trigger runs pushSnapshot(), which rebuilds every read
// payload by calling handleGet() directly — literally the same code the API
// serves, so the snapshot can never drift from it — and POSTs the result to the
// Cloudflare Worker. The browser then paints in ~0.3 s instead of paying Apps
// Script's front-end (measured 2.0 s warm, 9.1 s cold) on every single load.

// 30 days. Renewed on every login and every restoreSession, so a device only
// re-enters its PIN if you change it, delete the user, or leave it alone a month.
const SNAPSHOT_TOKEN_TTL = 30 * 24 * 60 * 60;

// Floor on user-triggered pushes. The strip refresh runs pushSnapshot(), which
// costs ~15 s of the 5400 s/day Apps Script budget; without a floor, mashing
// the button — or ten people doing it at once — could spend the whole day's
// allowance in a few minutes. The 10-minute timer sits far above this and is
// never affected.
const SNAPSHOT_PUSH_FLOOR_MS = 30000;

// Add a sheet here and its payload joins the snapshot — one line, nothing else.
// `action` must be a handleGet action; `out` is the key that action returns.
const SNAPSHOT_SOURCES = [
  // No `loans_slim`: readAllLoans already reads every one of these rows across
  // all 93 columns, and the slim fallback in applySnapshot() can never fire —
  // if readAllLoans failed, pushSnapshot() throws and no snapshot is published
  // at all. Re-reading 49 of the same 93 columns cost ~4 s of every push.
  { key: 'loans',        action: 'readAllLoans',         out: 'loans' },
  { key: 'revisedDates', action: 'readRevisedDates',     out: 'dates' },
  { key: 'pending',      action: 'readPending',          out: 'pending' },
  { key: 'partials',     action: 'readApprovedPartials', out: 'partials' },
  { key: 'users',        action: 'readUsers',            out: 'users' },
  { key: 'stock',        action: 'readStock',            out: 'stock', params: { forceRefresh: '1' } },
  { key: 'config',       action: 'readConfig',           out: 'lastMessageSent' },
  { key: 'templates',    action: 'readMessageTemplates', out: 'templates' },
  // Locking App Code -> SIM numbers. Tiny (one row per code), and the Loan
  // Summary in All Loans needs it on the very first paint after a snapshot.
  { key: 'codeToSim',    action: 'readCodeToSim',         out: 'map' },
  { key: 'customerDetails', action: 'readCustomerDetails', out: 'customerDetails' },
];
// readAllLoansForMsgs is served from `loans`: buildFullLoan() already carries
// welcomeMsgText/emiMsgText/lastDateMsgText/thankYouMsgText/loanClosingMsgText/
// revisedDateMsg, so a second read would only duplicate it.

function hex2(b) {
  const n = b < 0 ? b + 256 : b;
  return (n < 16 ? '0' : '') + n.toString(16);
}
function hmacSha256Hex(secret, message) {
  return Utilities.computeHmacSha256Signature(message, secret, Utilities.Charset.UTF_8)
    .map(hex2).join('');
}

// Token: <userId>.<expiresAt>.<epoch>.<hmac>. Parsed from the right so a userId
// containing dots cannot shift the fields.
function mintSnapshotToken(userId) {
  try {
    const secret = ScriptProperties.getProperty('SNAPSHOT_SECRET');
    if (!secret || !userId) return '';
    const epoch = String(ScriptProperties.getProperty('SNAPSHOT_EPOCH') || '0');
    const exp   = Math.floor(Date.now() / 1000) + SNAPSHOT_TOKEN_TTL;
    const body  = String(userId) + '.' + exp + '.' + epoch;
    return body + '.' + hmacSha256Hex(secret, body);
  } catch (e) { return ''; }
}

// Hashes the Users sheet INCLUDING PINs, but only ever stores the digest.
// The sheet is edited directly (no Apps Script hook fires on a PIN change), so
// this is what catches it: pushSnapshot() runs every 5 minutes, compares the
// digest, and bumps the epoch — killing every outstanding token.
function usersFingerprint(ss) {
  const canonical = readAllUsers(ss).map(u => [
    u.id, u.username, u.pin, u.role,
    u.perms ? [u.perms.loan, u.perms.allLoans, u.perms.approvals,
               u.perms.submit, u.perms.stock].join(',') : ''
  ].join('\u0001')).join('\u0002');
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
                                 canonical, Utilities.Charset.UTF_8)
    .map(hex2).join('');
}

// ── pushSnapshot profiling ────────────────────────────────────────────────
// doPost never calls tmStart(), so the marks handleGet already emits (open,
// auth, read, build, str …) are no-ops during a push — that is why only the
// total was ever visible. We start and stop a timer around EACH source and key
// it by action name, so the eight sources cannot overwrite one another, and the
// inner marks come back nested under their own action.

// Byte length of a value, or null if it is not serialisable. Only called when
// the caller asked for byte counts (one extra stringify per source).
function byteLen(v) {
  try { return JSON.stringify(v).length; } catch (e) { return null; }
}

// The single call site that passes internal:true. Reads every snapshot source
// through handleGet() — i.e. exactly the code path the API itself serves — and
// records `{ ms, marks, bytes }` per action into `timings`. snapshot-test
// enforces that this appears exactly once in the file, so do not repeat the
// literal opts object in any comment.
function runSnapshotSources(timings, measureBytes) {
  const data = {};
  SNAPSHOT_SOURCES.forEach(src => {
    const t0 = Date.now();
    tmStart();
    let resp = null, failure = null;
    try {
      resp = handleGet(
        { parameter: Object.assign({ action: src.action }, src.params || {}) },
        { internal: true }
      );
    } catch (e) {
      failure = e;
    }
    const marks = tmEnd() || {};
    const ms = Date.now() - t0;
    if (failure) throw failure;
    if (!resp || resp.ok !== true) {
      throw new Error(src.action + ' failed: ' + ((resp && resp.error) || 'unknown'));
    }
    data[src.key] = resp[src.out];
    timings[src.action] = {
      ms: ms,
      marks: marks,
      bytes: measureBytes ? byteLen(resp[src.out]) : null,
    };
  });
  return data;
}

// Safe logger for the profile. Logger is the canonical Apps Script API and
// exists on every runtime (V8 and legacy); console is the fallback. Neither
// branch may ever throw — reporting must not be able to break a push, and a
// failure inside the catch block would hide the real error from the log.
function profLog(msg) {
  try { Logger.log(msg); return; } catch (e) {}
  try { console.log(msg); } catch (e2) {}
}

// Prints the action-wise breakdown. Shows up both when you run
// profilePushSnapshot() from the editor and in the Executions log for a
// trigger-driven push.
function logPushProfile(timings, opts) {
  try {
    const names = Object.keys(timings).filter(function (k) {
      return k.charAt(0) !== '_' || k === '__error';
    });
    const total = timings.__total || 0;

    const rows = names.filter(function (k) { return typeof timings[k] === 'object'; })
      .map(function (k) {
        return { k: k, ms: timings[k].ms, bytes: timings[k].bytes };
      })
      .sort(function (a, b) { return b.ms - a.ms; });

    const fixed = Object.keys(timings).filter(function (k) {
      // __total is the header, __error is text, __workerHttp is a status code
      // (already printed there), and __rawBytes/__zipBytes are sizes, not costs.
      // Only real millisecond costs belong in this section.
      return k.charAt(0) === '_' && k !== '__total' && k !== '__error' &&
             k !== '__workerHttp' && k !== '__rawBytes' && k !== '__zipBytes' &&
             typeof timings[k] === 'number';
    }).sort(function (a, b) { return timings[b] - timings[a]; });

    const pct = function (ms) {
      return total ? Math.round((ms / total) * 100) + '%' : '—';
    };
    const pad = function (s, n) { s = String(s); while (s.length < n) s += ' '; return s; };
    const kb = function (n) {
      if (n === null || n === undefined) return '';
      if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
      if (n >= 1024)    return Math.round(n / 1024) + ' KB';
      return n + ' B';
    };
    const ms = function (n) { return n.toLocaleString('en-US') + ' ms'; };

    const lines = [];
    lines.push('');
    lines.push('=== pushSnapshot profile  ' + new Date().toISOString().slice(0, 19).replace('T', ' ') +
               (opts && opts.profile ? '  [profile]' : '') + ' ===');
    lines.push(pad('total', 24) + pad(ms(total), 14) + pad('100%', 7) +
               (timings.__workerHttp !== undefined ? 'HTTP ' + timings.__workerHttp : ''));
    if (timings.__error) lines.push('FAILED: ' + timings.__error);

    rows.forEach(function (r) {
      lines.push('  ' + pad(r.k, 22) + pad(ms(r.ms), 14) + pad(pct(r.ms), 7) +
                 pad(kb(r.bytes), 9));
    });

    if (fixed.length) {
      lines.push('  -- fixed --');
      fixed.forEach(function (k) {
        lines.push('  ' + pad(k.replace(/^__/, ''), 22) + pad(ms(timings[k]), 14) +
                   pad(pct(timings[k]), 7));
      });
    }
    if (timings.__rawBytes !== undefined && timings.__zipBytes !== undefined) {
      let pl = '  payload sent ' + kb(timings.__zipBytes);
      if (timings.__rawBytes) {
        pl += ', ' + kb(timings.__rawBytes) + ' uncompressed';
        if (timings.__zipBytes < timings.__rawBytes) {
          pl += ' (' + Math.round((1 - timings.__zipBytes / timings.__rawBytes) * 100) + '% smaller)';
        }
      }
      lines.push(pl);
    }
    if (opts && opts.profile && timings.__stringify !== undefined) {
      lines.push('  (byte counts cost ' + ms(timings.__stringify) + ' extra — profile only)');
    }
    lines.push('');
    profLog(lines.join('\n'));
  } catch (e) {
    // Never let a reporting problem fail the push itself.
    profLog('pushSnapshot profile unavailable: ' + e);
  }
}

// Runs on the trigger. Throws on failure so the Apps Script error log records it.
//
// The profile is printed ONLY for an explicit profile run. The 10-minute
// trigger and pushSnapshotNow take the same code path as the original
// pushSnapshot and log nothing — timing is still collected (a handful of
// Date.now() calls) but never rendered, so the production path cannot be
// broken by a reporting problem.
function pushSnapshot(opts) {
  const timings = {};
  const t0 = Date.now();
  const profile = !!(opts && opts.profile);
  try {
    const r = pushSnapshotBody(timings, opts);
    timings.__total = Date.now() - t0;
    if (profile) logPushProfile(timings, opts);
    return r;
  } catch (e) {
    timings.__error = String((e && e.message) || e);
    timings.__total = Date.now() - t0;
    if (profile) logPushProfile(timings, opts);
    throw e;
  }
}

function pushSnapshotBody(timings, opts) {
  const measure = !!(opts && opts.profile);

  const props = ScriptProperties;
  const secret = props.getProperty('SNAPSHOT_SECRET');
  const url    = props.getProperty('SNAPSHOT_WORKER_URL');
  if (!url)    throw new Error('SNAPSHOT_WORKER_URL is not set — run configureSnapshot(url) once.');
  if (!secret) throw new Error('SNAPSHOT_SECRET is not set — run configureSnapshot(url) once.');

  // Stamped BEFORE the work starts, so a second caller arriving mid-push is
  // refused instead of paying for a duplicate 15 s rebuild.
  props.setProperty('SNAPSHOT_LAST_PUSH', String(Date.now()));

  let mark = Date.now();
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  timings.__openById = Date.now() - mark;

  mark = Date.now();
  const fp = usersFingerprint(ss);
  timings.__usersFingerprint = Date.now() - mark;

  mark = Date.now();
  let epoch = parseInt(props.getProperty('SNAPSHOT_EPOCH') || '0', 10);
  if (fp !== props.getProperty('SNAPSHOT_USERS_FP')) {
    epoch++;
    props.setProperty('SNAPSHOT_EPOCH', String(epoch));
    props.setProperty('SNAPSHOT_USERS_FP', fp);
  }
  timings.__epoch = Date.now() - mark;

  const data = runSnapshotSources(timings, measure);

  // HARD RULE: `users` must be the public projection. readAllUsers() returns
  // raw PINs — the snapshot would publish every password in the sheet.
  mark = Date.now();
  const users = data.users;
  if (Array.isArray(users) && users.some(u => u && Object.prototype.hasOwnProperty.call(u, 'pin'))) {
    throw new Error('refusing to push: snapshot users payload contains a pin');
  }
  timings.__pinScan = Date.now() - mark;

  mark = Date.now();
  const body = JSON.stringify({
    v: 1,
    generatedAt: Date.now(),
    epoch: epoch,
    usersFingerprint: fp,
    data: data,
  });
  timings.__stringify = Date.now() - mark;
  timings.__rawBytes = body.length;

  // Deflate before the upload. The body is ~4.6 MB of plain JSON, and the
  // Apps Script -> Worker hop was costing ~3 s just to move those bytes.
  // Utilities.zip() wraps the JSON in a ZIP entry (deflate method), which the
  // Worker inflates and then stores as plain JSON in KV - so the read path,
  // the token path and every client are completely untouched. If zipping is
  // unavailable for any reason we send the plain JSON instead: the Worker
  // accepts both, decided by the ZIP magic bytes rather than a flag, so an old
  // Worker and a new Apps Script (or the reverse) can never disagree.
  mark = Date.now();
  let payload = body;
  let contentType = 'application/json';
  try {
    payload = Utilities.zip([Utilities.newBlob(body, 'application/json', 'snapshot.json')]);
    contentType = 'application/zip';
  } catch (zipErr) {
    payload = body;
    contentType = 'application/json';
  }
  // An Apps Script Blob exposes no `length`, so the compressed size has to come
  // from getBytes(). The plain-JSON fallback is a string, and reports its own
  // length, which keeps the profile line honest in both cases.
  const zipBytes = (payload && typeof payload.getBytes === 'function')
    ? payload.getBytes().length
    : (payload ? String(payload).length : 0);
  timings.__zip = Date.now() - mark;
  timings.__zipBytes = zipBytes;

  mark = Date.now();
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: contentType,
    headers: { Authorization: 'Bearer ' + secret },
    payload: payload,
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  timings.__workerFetch = Date.now() - mark;
  timings.__workerHttp = code;
  if (code < 200 || code >= 300) {
    throw new Error('worker rejected push: HTTP ' + code + ' ' +
                    String(res.getContentText()).slice(0, 200));
  }
  return { ok: true, epoch: epoch, bytes: body.length, sentBytes: timings.__zipBytes,
           sources: SNAPSHOT_SOURCES.length };
}

// Run from the Apps Script editor (▶ profilePushSnapshot) to see where the
// ~15 s of a push actually goes. Does EXACTLY the same work as the 10-minute
// trigger, so the numbers are representative — the only extra cost is one
// extra JSON.stringify per source, to report payload sizes.
//
// The failure is re-thrown with a `profilePushSnapshot failed -> ` prefix so
// the Executions ROW states a real reason without you having to click into the
// log. If a failed run shows no such prefix, this function never started —
// which means the script did not compile or did not save, not that a read broke.
function profilePushSnapshot() {
  profLog('profilePushSnapshot: start');
  try {
    return pushSnapshot({ profile: true });
  } catch (e) {
    const reason = (e && e.message) ? e.message : String(e);
    // pushSnapshot() has already printed its FAILED line; this adds the stack,
    // which is what actually tells you the offending line number.
    profLog('profilePushSnapshot: ' + (e && e.stack ? e.stack : e));
    const err = new Error('profilePushSnapshot failed -> ' + reason);
    if (e && e.stack) err.stack = 'profilePushSnapshot failed -> ' + reason + '\n' + e.stack;
    throw err;
  }
}

// Run ONCE from the Apps Script editor, passing the Worker URL. Idempotent:
// it prints the secret to paste into the Worker and installs the 5-min trigger.
function configureSnapshot(workerUrl) {
  const props = ScriptProperties;
  if (workerUrl) props.setProperty('SNAPSHOT_WORKER_URL', String(workerUrl).trim());
  if (!props.getProperty('SNAPSHOT_SECRET')) {
    props.setProperty('SNAPSHOT_SECRET',
      Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''));
  }
  if (!props.getProperty('SNAPSHOT_EPOCH')) props.setProperty('SNAPSHOT_EPOCH', '0');
  createSnapshotTrigger();
  return {
    workerUrl: props.getProperty('SNAPSHOT_WORKER_URL'),
    secret:    props.getProperty('SNAPSHOT_SECRET'),  // paste into the Worker
    epoch:     props.getProperty('SNAPSHOT_EPOCH'),
  };
}

function createSnapshotTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'pushSnapshot')
    .forEach(t => ScriptApp.deleteTrigger(t));
  // everyMinutes accepts only 1, 5, 10, 15 or 30, and the trigger quota is
  // 90 minutes of execution PER DAY across all of them.
  //
  //   5 min  -> 288 runs/day. At the measured ~16 s that is 77 min, leaving
  //             only 13 min of headroom — a handful of Google's 30–60 s runs
  //             would exhaust it and pushes would stop for the rest of the day.
  //  10 min  -> 144 runs/day -> ~38 min, leaving 52 min of headroom.
  //
  // Ten minutes of staleness is invisible in practice: every page load still
  // refreshes from the Apps Script API immediately after the snapshot paints,
  // so the snapshot only decides how the screen looks during the first ~0.3 s.
  ScriptApp.newTrigger('pushSnapshot').timeBased().everyMinutes(10).create();
}

function jsonResponse(obj) {
  // Attach the per-execution timing marks. `_T` is null for doPost (no
  // tmStart), so writes are untouched.
  try { if (_T && obj && typeof obj === 'object') obj._t = tmEnd(); } catch(e) {}
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
