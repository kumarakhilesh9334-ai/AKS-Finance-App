// ── EMI ───────────────────────────────────────────────────────────────────
// All Loans: card lists, loan detail panel, EMI logging and approvals hand-off.
// Closed & Defaulted are on their own admin-only tab.

const _debounceTimers = {};
function debounced(fn, key, ms) {
  clearTimeout(_debounceTimers[key]);
  _debounceTimers[key] = setTimeout(fn, ms);
}
function onSearchInput(v) {
  clearOverviewCustomerFilter();
  debounced(() => renderAllOverview(v), 'ov-search', 250);
}
function clearOverviewSearch() {
  clearOverviewCustomerFilter();
  const inp = $('ov-search');
  if (inp) { inp.value = ''; renderAllOverview(''); inp.focus(); }
}
function onSearchScopeChange() {
  renderAllOverview($('ov-search') ? $('ov-search').value : '');
}

// Keep the scope dropdown exactly as wide as the Clear button beside it. The
// button's width comes from its own text and padding, so measure it instead of
// guessing, and re-measure whenever the viewport can change font metrics.
function syncSearchScopeWidth() {
  const sel = $('ov-search-scope');
  const btn = document.querySelector('#page-all-loans .ov-row2 .btn-clear');
  if (!sel || !btn) return;
  const w = btn.offsetWidth;
  if (w > 0) sel.style.width = w + 'px';
}
window.addEventListener('resize', syncSearchScopeWidth);
window.addEventListener('orientationchange', syncSearchScopeWidth);

// On first entry to the All Loans page put the cursor in the search box, so the
// soft keyboard is already up when the app opens. Called once per login from
// completeLogin(); later tab switches must not steal focus.
function focusLandingSearch() {
  if (S.page !== 'all-loans') return;
  const inp = $('ov-search');
  if (!inp) return;
  // A field that is still display:none cannot take focus, so wait for the page
  // to paint (rAF) before focusing.
  requestAnimationFrame(() => setTimeout(() => {
    if (S.page !== 'all-loans') return;
    try { inp.focus({ preventScroll: true }); } catch (e) { inp.focus(); }
  }, 0));
}

// Role-based starting value for the scope dropdown. Admins search every field,
// so they open on All Detail; everyone else keeps the narrower customer scope.
// Called once per login (completeLogin) so a choice made later survives tab
// switches.
function applySearchScopeDefault() {
  const el = $('ov-search-scope');
  if (!el) return;
  el.value = (S.cu && S.cu.role === 'admin') ? 'all' : 'customer';
}

// Search scope for the All Loans page. 'customer' covers only what a customer
// is identified by — loan ID, name and mobile — while 'all' opens up every
// field the page already knew how to search.
function overviewSearchScope() {
  const el = $('ov-search-scope');
  return el && el.value === 'all' ? 'all' : 'customer';
}

function overviewMatches(l, q, scope) {
  if (!q) return true;
  if (String(l.loanId || '').toLowerCase().includes(q)) return true;
  if (String(l.customerName || '').toLowerCase().includes(q)) return true;
  if (String(l.phone || '').includes(q)) return true;
  if (scope !== 'all') return false;

  const cdKey = String(l.aadhaarPan || '').toUpperCase().replace(/\s/g, '');
  const cd = (S.customerDetails && S.customerDetails[cdKey]) ? S.customerDetails[cdKey] : null;
  const custFields = cd ? [cd.yob, cd.landlord, cd.husband, cd.father, cd.colony, cd.area, cd.district, cd.pincode] : [];
  return String(l.guarantor || '').toLowerCase().includes(q) ||
    String(l.model || '').toLowerCase().includes(q) ||
    String(l.aadhaarPan || '').toLowerCase().includes(q) ||
    String((l.lockAppCode || l.lockingAppCode) || '').toLowerCase().includes(q) ||
    custFields.some(f => String(f || '').toLowerCase().includes(q));
}

// Customer banner filter. Clicking the Loan ID / customer name ribbon shows
// every card belonging to that customer, using the same grouping key as the
// Customer's Codes list (customerId, falling back to the name). It is a hidden
// exact filter rather than a plain name search so two different customers who
// happen to share a name never get mixed together. Any typing or Clear drops
// it and hands control back to the normal search box.
let _ovCustomerFilterKey = '';

function customerKeyOfLoan(l) {
  return String((l && (l.customerId || l.customerName)) || '').trim();
}

// Loan IDs look like "AKS/1024"; the part before the slash is the customer ID.
// The banner puts that in the search box so the visible text matches what the
// exact customer filter is doing, instead of a possibly shared customer name.
function customerIdOfLoan(l) {
  const loanId = String((l && l.loanId) || '').trim();
  const slash = loanId.indexOf('/');
  if (slash > 0) return loanId.slice(0, slash).trim();
  return String((l && l.customerId) || loanId).trim();
}

function clearOverviewCustomerFilter() {
  _ovCustomerFilterKey = '';
}

// One place every card list filters through, so the customer banner behaves
// like search in All, Revised, Partials, Loans and Overdue at once.
function overviewFilterAllows(l, q) {
  if (_ovCustomerFilterKey) return customerKeyOfLoan(l) === _ovCustomerFilterKey;
  return q ? overviewMatches(l, q, overviewSearchScope()) : true;
}

function overviewFilterList(source, q) {
  const list = Array.isArray(source) ? source : [];
  return list.filter(l => overviewFilterAllows(l, q));
}

// ── Full-data load, retry and preemption ─────────────────────────────────
// The app boots with slim loan rows and upgrades them to full rows via
// readAllLoans. If that call fails the client stays in slim mode, which means
// every card click pays a per-loan readLoanDetail round-trip. The machinery
// below retries readAllLoans in the background until it succeeds, while always
// letting a user-initiated card click or a write take priority over it.
let _fullLoadCtl = null;         // AbortController of the in-flight background load
let _fullLoadP = null;           // its promise
let _fullLoadRetryTimer = null;  // pending retry (delay-paced)
let _loanWriteGen = 0;           // bumped by every write; discards stale reads

// A write landed: any readAllLoans already in flight is now a pre-write
// snapshot and must not be painted over the fresh data.
function noteLoanWrite() { _loanWriteGen++; }

// Replace the card list. Returns false when an empty reply was IGNORED because
// we already hold cards — an empty array from Google is not proof that the
// sheet is empty, so it must never wipe data that is working.
function applyLoanList(loans) {
  const incoming = Array.isArray(loans) ? loans : [];
  if (!incoming.length && S.sheetLoans && S.sheetLoans.length) return false;
  S.sheetLoans = incoming;
  return true;
}

// Loads full loans + revised dates. Returns 'ok' | 'failed' | 'aborted' | 'stale'.
async function loadFullLoans(opts) {
  const signal = opts && opts.signal;
  const gen = _loanWriteGen;
  const results = await Promise.all([
    gasGet('readAllLoans', {}, { signal: signal, priority: PRIORITY.full }),
    gasGet('readRevisedDates', {}, { signal: signal, priority: PRIORITY.revDates }),
  ]);
  const fullData = results[0], revData = results[1];
  if (fullData && fullData.aborted) return 'aborted';
  if (!fullData || !fullData.ok) return 'failed';
  if (gen !== _loanWriteGen) return 'stale';
  if (revData && revData.ok) S.revisedDates = revData.dates;
  // An empty reply must not mark us "loaded" while cards are on screen —
  // treat it as failed so the retry loop stays armed instead of going quiet.
  if (!applyLoanList(fullData.loans || [])) return 'failed';
  S._fullLoaded = true;
  S._fullStamp++;   // any readLoansSlim still in flight must not overwrite this
  cacheState();
  rerenderActiveTab();
  return 'ok';
}

// Arms a paced retry. Kept short after a preemption (the user just interacted)
// and longer after a genuine failure, so a persistently failing backend is not
// hammered. Retries are otherwise unlimited.
function armFullLoadRetry(delay) {
  if (S._fullLoaded || !S.sheetsUrl) return;
  if (_fullLoadRetryTimer) return;
  _fullLoadRetryTimer = setTimeout(() => {
    _fullLoadRetryTimer = null;
    scheduleFullLoadsRetry();
  }, delay);
}

// Fire-and-forget background full-data load. Never awaited by UI code, so it
// cannot block rendering. Only one attempt runs at a time. Returns the in-flight
// promise (or null) so the boot path can await it.
// `force` re-arms the load even while full rows are already on screen — that is
// what ↻ Refresh uses, because otherwise a user who already holds full data can
// never get a fresh copy.
function scheduleFullLoadsRetry(force) {
  if (!S.sheetsUrl) return null;
  if (_fullLoadP) return _fullLoadP;
  if (_fullLoadRetryTimer) { clearTimeout(_fullLoadRetryTimer); _fullLoadRetryTimer = null; }
  if (!force && S._fullLoaded) return null;
  const genAtStart = _loanWriteGen;
  const ctl = new AbortController();
  _fullLoadCtl = ctl;
  _fullLoadP = loadFullLoans({ signal: ctl.signal })
    .catch(() => 'failed')
    .then(status => {
      // Only the current attempt may clear state — a preempted one must not
      // stomp the attempt that replaced it.
      if (_fullLoadCtl === ctl) { _fullLoadCtl = null; _fullLoadP = null; }
      // A write never re-arms a read. If one landed while this attempt was out,
      // its optimistic local update already reflects the change and the next
      // card click or boot will pick up the rest — resuming here would be a GET
      // issued by a POST, which is exactly what we removed.
      const wroteDuringLoad = _loanWriteGen !== genAtStart;
      if (status === 'failed') { if (!wroteDuringLoad) armFullLoadRetry(5000); }
      // 'stale' and 'aborted' → deliberately no resume.
      return status;
    });
  return _fullLoadP;
}

// Called before user-initiated work that must not queue behind the background
// load: a card click in slim mode. Deliberately NOT called from gasPost — a
// write must never be followed by a read (that resume is armed by the caller's
// next interaction instead).
function preemptFullLoadRetry() {
  if (_fullLoadRetryTimer) { clearTimeout(_fullLoadRetryTimer); _fullLoadRetryTimer = null; }
  if (_fullLoadCtl) { try { _fullLoadCtl.abort(); } catch(e) {} }
  _fullLoadCtl = null;
  _fullLoadP = null;
  // Unlimited retries: resume shortly after the user's action settles.
  armFullLoadRetry(800);
}

// ── Fetch loans from Sheets on login ─────────────────────────────────────
async function fetchLoansFromSheets(force) {
  if (!S.sheetsUrl) return;
  // Use cached data if available and not forced — renders instantly on tab switch
  if (!force && S.sheetLoans && S.sheetLoans.length > 0) {
    rerenderActiveTab();
    return;
  }
  const btn = $('btn-refresh-loans');
  if (btn) { btn.disabled = true; btn.textContent = '↻ Refreshing…'; }
  const statusEl = $('emi-fetch-status');
  if (statusEl) { statusEl.textContent = 'Loading loans…'; statusEl.className = 'emi-fetch-status loading'; }

  // Full rows already on screen (snapshot or cache): skip the slim pass.
  // Slim exists only to get *something* up fast — here we already hold more,
  // and painting slim over it would trade full rows for slim ones, pushing
  // every card click back onto a per-loan readLoanDetail round-trip until the
  // next full read replaced them again.
  if (S._fullLoaded && Array.isArray(S.sheetLoans) && S.sheetLoans.length) {
    S._loadingLoans = true;
    try {
      // force=true: re-arm even though full rows are held — that is this button.
      const st = await scheduleFullLoadsRetry(true);
      if (statusEl) {
        if (st === 'ok') {
          statusEl.textContent = '✓ ' + S.sheetLoans.length + ' loans loaded.';
          statusEl.className = 'emi-fetch-status ok';
        } else if (st === 'failed') {
          statusEl.textContent = '⚠ Could not refresh — showing data from the last update.';
          statusEl.className = 'emi-fetch-status warn';
        }
        // 'aborted' (a card click took over) and 'stale' (a write landed first)
        // are both normal — say nothing.
        if (st === 'ok' || st === 'failed') {
          setTimeout(() => { if ($('emi-fetch-status')) $('emi-fetch-status').textContent = ''; }, 3000);
        }
      }
    } finally {
      S._loadingLoans = false;
      if (btn) { btn.disabled = false; btn.textContent = '↻ Refresh'; }
    }
    return;
  }

  S._loadingLoans = true;
  const stampAtStart = S._fullStamp;
  try {
    // Started NOW, in parallel with the slim fetch. It used to be chained into
    // the slim fetch's `finally`, so a slim call that burned all three of its
    // retry attempts could put readAllLoans ~90 s behind it — and readAllLoans
    // is the call that makes card clicks instant.
    scheduleFullLoadsRetry();

    // Step 1: Slim fetch — card columns only, instant render
    const slimRes  = await gasGet('readLoansSlim', {}, { priority: PRIORITY.slim });
    if (!slimRes.ok) throw new Error(slimRes.error || 'Unknown error');

    // A full load landed while we were waiting. It is a strict superset of what
    // slim just brought back, so keep it rather than downgrading the screen.
    if (S._fullStamp !== stampAtStart) {
      if (statusEl) {
        statusEl.textContent = '✓ ' + S.sheetLoans.length + ' loans loaded.';
        statusEl.className = 'emi-fetch-status ok';
        setTimeout(() => { if ($('emi-fetch-status')) $('emi-fetch-status').textContent = ''; }, 3000);
      }
      return;
    }

    // applyLoanList refuses to overwrite cards we already hold with an empty
    // reply — a degraded response is not proof the sheet is empty.
    applyLoanList(slimRes.loans || []);
    S._fullLoaded  = false;
    cacheState();   // persist slim data immediately
    rerenderActiveTab();

    if (statusEl) {
      statusEl.textContent = '✓ ' + S.sheetLoans.length + ' loans loaded.';
      statusEl.className = 'emi-fetch-status ok';
      setTimeout(() => { if ($('emi-fetch-status')) $('emi-fetch-status').textContent = ''; }, 3000);
    }
  } catch (err) {
    if (statusEl) { statusEl.textContent = '⚠ Could not load: ' + err.message; statusEl.className = 'emi-fetch-status warn'; }
    // Keep whatever is already on screen. Wiping here is what caused the
    // permanent "Fetching from Sheets…" state: 1191 cards disappeared and
    // nothing ever put them back.
    if (!S.sheetLoans || !S.sheetLoans.length) rerenderActiveTab();
  } finally {
    S._loadingLoans = false;
    if (btn) { btn.disabled = false; btn.textContent = '↻ Refresh'; }
    // ALWAYS start the background full load — even when the slim fetch failed.
    // Previously this only ran on the success path, so a slim failure left no
    // retry loop running at all and the app sat stuck for good.
    // Tracked + abortable so a card click preempts it.
    scheduleFullLoadsRetry();
  }
}

// Shown only when there is genuinely nothing to render. Distinguishes the three
// real states — a request is running, the load failed with nothing running, or
// the sheet really is empty — instead of always claiming "Fetching…".
function loansEmptyMsg() {
  const busy = S._loadingLoans || _fullLoadP || _fullLoadRetryTimer;
  if (busy) return '<div class="emi-col-empty loading-skeleton"><span></span><span></span><span></span>Fetching from Sheets…</div>';
  if (!S._fullLoaded) return '<div class="emi-col-empty">Couldn\'t load loans — tap ↻ Refresh to retry.</div>';
  return '<div class="emi-col-empty">No loans</div>';
}

function rerenderActiveTab() {
  if (S.page === 'all-loans') {
    // The list scrollers persist across a re-render (only their contents are
    // rebuilt), so snapshot their offsets to avoid jumping mid-session.
    const scrollers = Array.prototype.slice.call(
      document.querySelectorAll('#page-all-loans .emi-col-body'));
    const scrolls = scrollers.map(el => el.scrollTop);
    renderAllOverview($('ov-search') ? $('ov-search').value : '');
    // Cards were rebuilt from scratch — restore the selected-card highlight.
    const sel = S.selectedEmiLoanId;
    if (sel) {
      document.querySelectorAll(`#page-all-loans .emi-card[data-loanid="${sel}"]`)
        .forEach(r => r.classList.add('selected'));
    }
    scrollers.forEach((el, i) => { if (scrolls[i]) el.scrollTop = scrolls[i]; });
  }
  if (S.page === 'my-subs')      renderMySubs();
}

// A closed, settled or defaulted loan is finished: revised dates, Mobile Jabt
// marks and recovery charges no longer apply, so none of that content is
// rendered on its cards. Settled sits between Closed and Defaulted in severity.
function isTerminalLoan(loan) {
  return !!(loan && (loan.isDefaulted || loan.isSettled
    || loan.emiCompleted || loan.status === 'Closed' || loan.status === 'Settled'));
}

function loanStatusLabel(loan) {
  if (!loan) return '—';
  if (loan.isDefaulted || loan.status === 'Defaulted') return 'Defaulted';
  if (loan.isSettled || loan.status === 'Settled') return 'Settled';
  if (loan.emiCompleted || loan.status === 'Closed') return 'Closed';
  return 'Active';
}

// ── Revised badge helper (used by the loan cards) ───────────────────────
function revisedBadgeHtml(loan) {
  if (isTerminalLoan(loan)) return '';
  const loanId = loan.loanId;
  // Mobile Jabt takes priority — check across ALL emiNums (Jabt uses emiNum=0 sentinel)
  const jabtRecord = (S.revisedDates||[]).find(rd => rd.loanId === loanId && rd.note === 'Mobile Jabt');
  if (jabtRecord) {
    return `<div style="text-align:center;margin-bottom:2px"><span style="display:inline-block;font-size:12px;font-weight:600;color:#000;background:#fff;padding:1px 10px;border-radius:8px;border:1px solid #ddd">Mobile Jabt</span></div>`;
  }
  const nextEmiNum = (loan.numReceivedEmi || 0) + 1;
  const revDates = S.revisedDates.filter(rd => rd.loanId === loanId && rd.emiNum === nextEmiNum);
  if (!revDates.length) return '';
  // Find unreceived revised EMIs (skip those already paid)
  const unpaidRevisions = revDates.filter(rd => {
    const slot = (loan.slots || []).find(s => s.num === rd.emiNum);
    return !slot || !slot.received;
  });
  if (!unpaidRevisions.length) return '';
  const latest = unpaidRevisions[unpaidRevisions.length-1];
  const revDateStr = latest.revisedDate ? fmtDisplayDate(latest.revisedDate) : '';
  const revDt = parseSheetDate(latest.revisedDate);
  let prefix = '';
  if (revDt) {
    const t = new Date(); t.setHours(0,0,0,0);
    const diff = Math.round((revDt - t) / 86400000);
    if (diff === 0) prefix = '⚠️ ';
    else if (diff < 0) prefix = '❌ ';
  }
  const text = `${prefix}Revised: ${revDateStr}`;
  return `<div style="text-align:center;margin-bottom:2px"><span style="display:inline-block;font-size:12px;font-weight:600;color:#000;background:#fff;padding:1px 10px;border-radius:8px;border:1px solid #ddd">${text}</span></div>`;
}

// Mobile Jabt stores the resale price in Amount (column D), the Flipkart link
// in EMI_Num (column B) and the recovery charge in Recovery_Charge (column G).
// Older rows have no link and a numeric sentinel (0), so only a non-numeric
// EMI_Num is treated as the link.
function mobileJabtInfo(loanId, loan) {
  if (!loan) loan = (S.sheetLoans || []).find(l => l.loanId === loanId);
  if (isTerminalLoan(loan)) return null;
  const rec = mobileJabtRow(loanId);
  if (!rec) return null;
  const raw = rec.emiNum;
  const link = (raw != null && String(raw).trim() !== '' && isNaN(Number(raw))) ? String(raw).trim() : '';
  return { resalePrice: rec.amount || 0, link: link,
           recoveryCharge: Number(rec.recoveryCharge || 0),
           date: rec.revisedDate || '' };
}

// The latest Mobile Jabt row for a loan, ignoring the terminal-state suppression
// mobileJabtInfo() applies — a recovery charge is still history worth keeping.
function mobileJabtRow(loanId) {
  const rows = (S.revisedDates || []).filter(rd => rd.loanId === loanId && rd.note === 'Mobile Jabt');
  return rows.length ? rows[rows.length - 1] : null;
}

// Recovery charge recorded when the device was seized. The Revised_Dates Jabt
// row is authoritative and available immediately; loan.recoveryCharge is the
// Data-tab lookup the user maintains, used only as a fallback for older rows.
function recoveryChargeOf(loanId, loan) {
  const rec = mobileJabtRow(loanId);
  const fromJabt = rec ? Number(rec.recoveryCharge || 0) : 0;
  if (fromJabt > 0) return fromJabt;
  if (!loan) loan = (S.sheetLoans || []).find(l => l.loanId === loanId);
  return Number((loan && loan.recoveryCharge) || 0);
}

// The small red pill shown just below the partial-payment indicator. A terminal
// loan (closed, settled or defaulted) is finished, so its recovery charge is
// history only and is not surfaced on the card.
function recoveryChargeHtml(l) {
  if (isTerminalLoan(l)) return '';
  const amt = recoveryChargeOf(l.loanId, l);
  if (!(amt > 0)) return '';
  return `<div style="display:flex;justify-content:flex-end;margin-top:2px">
    <span style="font-size:11px;font-weight:600;color:#A32D2D;background:#fdf0ed;border:0.5px solid #e8c8c8;border-radius:6px;padding:1px 8px">Recovery: ${fmtAmt(amt)}</span>
  </div>`;
}

// Marker written into an EMI submission's Notes when a recovery charge was
// deducted. Pending submissions and approved partial receipts are the records
// that survive a reload, so this text is how a retry knows the charge has
// already been applied.
function recoveryNoteText(gross, recovery) {
  return 'Recovery ' + fmtAmt(recovery) + ' deducted from ' + fmtAmt(gross);
}

function recoveryHasMarker(notes) {
  return /Recovery\s+₹[\d,.]+\s+deducted from/i.test(String(notes || ''));
}

function recoveryAlreadyDeducted(loanId) {
  const id = String(loanId);
  const pendingHit = (S.pending || []).some(p =>
    p.type === 'emi' && p.status === 'pending'
    && String(p.data && p.data.loanId) === id
    && recoveryHasMarker(p.data && p.data.notes));
  if (pendingHit) return true;
  // A resale that nets below the standard EMI stays in Unapproved_EMI as an
  // approved partial, carrying the same marker in its Notes.
  return (S.approvedPartials || []).some(p =>
    String(p.loanId) === id && recoveryHasMarker(p.notes));
}

// Recovery charge to deduct on the next EMI submission. Zero once the loan is
// finished (nothing left to collect) or once an earlier submission already took
// it — the charge is per device, not per receipt.
function pendingRecoveryDeduction(loanId, loan) {
  if (isTerminalLoan(loan)) return 0;
  if (recoveryAlreadyDeducted(loanId)) return 0;
  return recoveryChargeOf(loanId, loan);
}

// A partial receipt is any EMI row whose reason says so, or whose amount is
// below the standard EMI. Partial rows must not block a second receipt for the
// same EMI number the way a full pending submission does.
function isPartialEmiData(d) {
  if (!d) return false;
  if (String(d.miscType || d.reason || '').toLowerCase() === 'partial payment') return true;
  const amt = Number(d.amount || 0);
  const exp = Number(d.expectedAmount || 0);
  return exp > 1 && amt < exp - 1;
}

// Approved + still-pending partial receipts for one EMI, with the money totals
// and the standard EMI (expected) they are working towards.
function partialsForEmi(loanId, emiNum) {
  const approved = (S.approvedPartials || []).filter(p =>
    String(p.loanId) === String(loanId) && Number(p.emiNum) === Number(emiNum));
  const pending = (S.pending || []).filter(p =>
    p.type === 'emi' && p.status === 'pending'
    && String(p.data.loanId) === String(loanId)
    && Number(p.data.emiNum) === Number(emiNum)
    && isPartialEmiData(p.data));
  const approvedTotal = approved.reduce((s, p) => s + Number(p.amount || 0), 0);
  const pendingTotal = pending.reduce((s, p) => s + Number(p.data.amount || 0), 0);
  const expected = approved.reduce((m, p) => Math.max(m, Number(p.expected || 0)), 0)
    || pending.reduce((m, p) => Math.max(m, Number(p.data.expectedAmount || 0)), 0);
  return {
    approved, pending,
    approvedTotal, pendingTotal,
    total: approvedTotal + pendingTotal,
    expected,
  };
}

function partialIndicator(l, subColor) {
  const pts = S.approvedPartials || [];
  const items = pts.filter(p => p.loanId === l.loanId);
  if (!items.length) return '';
  const total = items.reduce((s, p) => s + Number(p.amount || 0), 0);
  return `<span style="font-size:12px;font-weight:700;color:${subColor||'#888'};margin-left:auto;flex-shrink:0">${fmtAmt(total)} already received</span>`;
}

// ── Fetch approved partial payments ──────────────────────────────────────
async function fetchApprovedPartials() {
  if (!S.sheetsUrl) return;
  try {
    const data = await gasGet('readApprovedPartials', {}, { priority: PRIORITY.partials });
    if (data.ok && Array.isArray(data.partials)) {
      S.approvedPartials = data.partials;
      cacheState();
      rerenderActiveTab();
    }
  } catch(e) { console.warn('fetchApprovedPartials error:', e.message); }
}

function wasLateEmi(slot) {
  if (!slot || !slot.received || !slot.receivedDate || !slot.scheduledDate) return false;
  const sd = parseSheetDate(slot.scheduledDate);
  const rd = parseSheetDate(slot.receivedDate);
  return sd && rd && rd > sd;
}

// ── Formatting helpers ────────────────────────────────────────────────────
function fmtAmt(n) { return (n == null || n === '') ? '—' : '₹' + Number(n).toLocaleString('en-IN'); }

// Parses sheet date strings robustly — handles "16-May-23", "2025-03-15", Date objects, etc.
function parseSheetDate(d) {
  if (!d) return null;
  if (d instanceof Date) return isNaN(d) ? null : d;
  const s = String(d).trim();
  if (!s) return null;

  // Format: "16-May-23" or "16-May-2023" (also "05-Sept-25" from en-IN Chrome)
  const m1 = s.match(/^(\d{1,2})[\-\/](\w{3,4})[\-\/](\d{2,4})$/);
  if (m1) {
    const months = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,sept:8,oct:9,nov:10,dec:11};
    const mon = months[m1[2].toLowerCase()];
    if (mon !== undefined) {
      let yr = parseInt(m1[3]);
      if (yr < 100) yr += yr < 50 ? 2000 : 1900;
      return new Date(yr, mon, parseInt(m1[1]));
    }
  }
  // Format: ISO timestamp "2026-08-21T12:57:15.479Z" — parse the full moment.
  // Never slice UTC date parts: a date entered as 14-Aug IST is stored as
  // 2026-08-13T18:30:00Z in UTC, so slicing gives the wrong day.
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const isoDt = new Date(s);
    return isNaN(isoDt) ? null : isoDt;
  }

  // Format: "YYYY-MM-DD"
  const m2 = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m2) return new Date(parseInt(m2[1]), parseInt(m2[2])-1, parseInt(m2[3]));

  // Format: "DD/MM/YYYY"
  const m3 = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m3) return new Date(parseInt(m3[3]), parseInt(m3[2])-1, parseInt(m3[1]));

  const dt = new Date(s);
  return isNaN(dt) ? null : dt;
}

function fmtDisplayDate(d) {
  if (!d) return '—';
  const dt = parseSheetDate(d);
  if (!dt) return String(d);
  return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

// Sheet dates must be DD-Mon-YY with a 3-letter month. en-IN in Chrome formats
// September as "Sept", which the Apps Script date guard rejects. Build the
// string from a fixed table instead of relying on a locale abbreviation.
function fmtSheetDate_(d) {
  if (!(d instanceof Date) || isNaN(d)) return '';
  const M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return String(d.getDate()).padStart(2, '0') + '-' + M[d.getMonth()] + '-'
       + String(d.getFullYear()).slice(-2);
}

// ── Lock App Code -> SIM numbers ──────────────────────────────────────────
// The codeToSim tab now holds one row per number (code | number | added date).
// A loan's own cell can carry more than one code, so codes are split here too.
function lockAppCodesOf(loan) {
  return String((loan && (loan.lockAppCode || loan.lockingAppCode)) || '')
    .split(',').map(c => c.trim()).filter(Boolean);
}

// S.codeToSim can hold two shapes: the current { code: [{number, addedOn}] }
// from Apps Script, or the older { code: ["number", ...] } still sitting in a
// cached snapshot/localStorage. Normalise both so a stale cache keeps working
// instead of making the lock-code block go blank.
function simEntriesFor(code) {
  const map = S.codeToSim || {};
  const list = map[code];
  if (!Array.isArray(list)) return [];
  const out = [];
  list.forEach(item => {
    if (typeof item === 'string') {
      const number = item.trim();
      if (number) out.push({ number: number, addedOn: '' });
      return;
    }
    if (!item) return;
    const number = String(item.number != null ? item.number : (item.n != null ? item.n : '')).trim();
    const addedOn = String(item.addedOn != null ? item.addedOn : (item.date != null ? item.date : '')).trim();
    if (number) out.push({ number: number, addedOn: addedOn });
  });
  return out;
}

function simNumbersFor(code) {
  return simEntriesFor(code).map(e => e.number);
}

// One line per code: "xxxxxxx: (9123456780, 9234567801)". A code with no
// numbers listed yet still shows, so a blank map reads as "not filled in"
// rather than as "this loan has no code".
// Every number is a link: on a phone a tap opens the messaging app with the
// number already in the To: box. The sheet text stays on screen untouched;
// only digits and "+" travel in the link, so nothing typed in the sheet can
// alter the link around it.
function smsLink(num) {
  const shown = String(num).trim();
  const dial = shown.replace(/[^0-9+]/g, '');
  if (!dial) return shown;
  return `<a class="sms-link" href="sms:${dial}">${shown}</a><button type="button" class="copy-btn" data-copy="${lockHtmlEsc(dial)}" title="Copy number" aria-label="Copy number">⧉</button>`;
}

function lockHtmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// Which loan owns a lock-app code? Customer's Codes merges the codes of every
// loan belonging to one customer, so a tap on one has to find its owning card.
// Prefer a different loan than the one already open, so tapping a code that
// also sits on the current loan still visibly moves to its own card. Falls
// back to the current/first match, and then to no link at all.
function loanIdForLockCode(code, currentLoanId, customerKey, preferOther) {
  let matches = (S.sheetLoans || []).filter(l => lockAppCodesOf(l).indexOf(code) !== -1);
  if (!matches.length) return '';
  if (customerKey) {
    const sameCustomer = matches.filter(l => customerKeyOfLoan(l) === customerKey);
    if (sameCustomer.length) matches = sameCustomer;
  }
  const target = (preferOther === false)
    ? (matches.find(l => l.loanId === currentLoanId) || matches[0])
    : (matches.find(l => l.loanId !== currentLoanId) || matches[0]);
  return target.loanId || '';
}

function lockCodeLines(codes, opts) {
  const clickable = !!(opts && opts.clickable);
  const currentLoanId = opts && opts.currentLoanId;
  const customerKey = opts && opts.customerKey;
  const preferOther = !opts || opts.preferOther !== false;
  return codes.map(code => {
    const nums = simNumbersFor(code);
    let codeHtml = lockHtmlEsc(code);
    let copyHtml = '';
    if (clickable) {
      const targetId = loanIdForLockCode(code, currentLoanId, customerKey, preferOther);
      if (targetId) {
        codeHtml = `<a href="#" class="lock-code-link" data-loanid="${lockHtmlEsc(targetId)}" title="Open loan ${lockHtmlEsc(targetId)}">${codeHtml}</a>`;
      }
      copyHtml = `<button type="button" class="copy-btn lock-code-copy" data-copy="${lockHtmlEsc(code)}" title="Copy code" aria-label="Copy code">⧉</button>`;
    }
    return copyHtml + codeHtml + ': ' + (nums.length ? '(' + nums.map(smsLink).join(', ') + ')' : '—');
  }).join('<br>');
}


// The two Loan Summary rows: this loan's own codes first, then every code
// sitting on any loan belonging to the same customer. Customers are grouped on
// customerId, falling back to the name where the sheet leaves it blank.
function lockSummaryHtml(loan) {
  const own = lockAppCodesOf(loan);
  const key = String(loan.customerId || loan.customerName || '').trim();
  const custCodes = [];
  if (key) {
    (S.sheetLoans || []).forEach(l => {
      if (String(l.customerId || l.customerName || '').trim() !== key) return;
      lockAppCodesOf(l).forEach(c => { if (custCodes.indexOf(c) === -1) custCodes.push(c); });
    });
  }
  let html = '';
  if (own.length) html += `<span class="kv-l">Lock App Code</span><span class="kv-v">${lockCodeLines(own)}</span>`;
  if (custCodes.length) html += `<span class="kv-l">Customer's Codes</span><span class="kv-v">${lockCodeLines(custCodes)}</span>`;
  return html;
}

// ── New SIM alerts ────────────────────────────────────────────────────────
// A lock-app code can pick up a new mobile number at any time (a SIM swap).
// For defaulted, settled and overdue loans that is worth seeing immediately,
// so the New SIM view reports every codeToSim row dated inside the last 100 days.
const NEW_SIM_DAYS = 100;

function newSimCutoff() {
  const cut = new Date(); cut.setHours(0, 0, 0, 0);
  cut.setDate(cut.getDate() - NEW_SIM_DAYS);
  return cut;
}

// A loan qualifies when it is Defaulted or Settled, or it is still active and
// its next EMI date is in the past. Closed loans never qualify.
function isDefaultedOrOverdue(loan) {
  if (!loan) return false;
  if (loan.isDefaulted || loan.isSettled
      || loan.status === 'Defaulted' || loan.status === 'Settled') return true;
  if (loan.emiCompleted || loan.status === 'Closed') return false;
  if (!loan.nextEmiDate) return false;
  const due = parseSheetDate(loan.nextEmiDate);
  if (!due) return false;
  due.setHours(0, 0, 0, 0);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return due < today;
}

// Column R is free text ("Guarantor / Alternate No / Comments"). Every card
// shows it as its last row when it has text, so the same note is visible on an
// active card as on an overdue or defaulted one. One line keeps the lists
// compact; the full value stays in the loan detail and in the title tooltip. A
// hairline above it separates the row from the card's main details. Plain text
// on purpose — tapping anywhere still opens the loan, the same as the rest of
// the card.
function commentRowHtml(loan, colour, maxWidth) {
  const text = String((loan && loan.guarantor) || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const safe = text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  const onDark = /#fff|white|rgba?\(\s*255\s*,\s*255\s*,\s*255/i.test(colour);
  const line = onDark ? 'rgba(255,255,255,0.28)' : 'rgba(0,0,0,0.12)';
  const cap = maxWidth ? `;max-width:${maxWidth}` : '';
  return `<div class="emi-card-comment" title="${safe}" style="margin-top:4px;padding-top:4px;border-top:1px solid ${line};font-size:11px;line-height:14px;color:${colour};overflow:hidden;text-overflow:ellipsis;white-space:nowrap${cap}">Comment: ${safe}</div>`;
}

// One entry per (loan, code, number). The added date is the only signal that a
// number is new; a row with no date is old data and is left out.
function newSimAlerts() {
  const cutoff = newSimCutoff();
  const loans = (S.sheetLoans && S.sheetLoans.length) ? S.sheetLoans : [];
  const out = [];
  const seen = {};
  loans.forEach(loan => {
    if (!isDefaultedOrOverdue(loan)) return;
    lockAppCodesOf(loan).forEach(code => {
      simEntriesFor(code).forEach(entry => {
        const added = parseSheetDate(entry.addedOn);
        if (!added) return;
        added.setHours(0, 0, 0, 0);
        if (added < cutoff) return;
        const key = loan.loanId + '\u0001' + code + '\u0001' + entry.number;
        if (seen[key]) return;
        seen[key] = 1;
        out.push({ loan: loan, code: code, number: entry.number, addedOn: entry.addedOn, added: added });
      });
    });
  });
  out.sort((a, b) => b.added - a.added || a.loan.loanId.localeCompare(b.loan.loanId));
  return out;
}

function updateNewSimCount() {
  const btn = $('ov-newsim-toggle');
  if (!btn) return;
  const n = newSimAlerts().length;
  btn.textContent = 'New SIM' + (n ? ' (' + n + ')' : '');
}

// ── Revised Date form ─────────────────────────────────────────────────────
function showRevisedDateForm() {
  if (!S.selectedEmiLoanId) return;
  const loan = (S.sheetLoans && S.sheetLoans.find(l => l.loanId === S.selectedEmiLoanId))
    || S.loans.find(l => l.loanId === S.selectedEmiLoanId);
  if (!loan) return;
  const duration = loan.emiDuration || 0;
  const nextNum = loan.numReceivedEmi + 1;
  if (nextNum > duration) return;

  // Populate EMI number dropdown with unreceived EMIs
  const sel = $('revised-emi-num');
  if (sel) {
    sel.innerHTML = '';
    for (let i = nextNum; i <= duration; i++) {
      const opt = document.createElement('option');
      opt.value = i;
      opt.textContent = 'EMI ' + i;
      if (i === nextNum) opt.selected = true;
      sel.appendChild(opt);
    }
  }
  // Prefill amount with monthly EMI
  const amtInput = $('revised-amt');
  if (amtInput) amtInput.value = loan.monthlyEmi || '';
  // Default date = today
  const dateInput = $('revised-date');
  if (dateInput) dateInput.value = new Date().toISOString().split('T')[0];
  // Clear note
  const noteInput = $('revised-note');
  if (noteInput) noteInput.value = '';
  // Show modal
  const modal = $('revised-date-modal');
  if (modal) modal.style.display = 'flex';
}

function closeRevisedDateForm() {
  const modal = $('revised-date-modal');
  if (modal) modal.style.display = 'none';
}

// setRevisedDate answers with a lean {ok:true} — the row is in the sheet, but
// the sheet is never read back to prove it, because a write is never followed
// by a read. Record what we just saved locally so the tab is correct right now,
// in the same shape readAllRevisedDates() would have returned. Pushed onto the
// end, so every "last revision wins" lookup picks it up.
function noteLocalRevisedDate(loanId, emiNum, revisedDate, amount, note, recoveryCharge) {
  if (!Array.isArray(S.revisedDates)) S.revisedDates = [];
  S.revisedDates.push({ loanId: loanId, emiNum: emiNum, revisedDate: revisedDate,
                        amount: amount || 0, note: note || '',
                        recoveryCharge: Number(recoveryCharge) || 0,
                        createdAt: new Date().toISOString() });
}

// Mirrors fmtDateFromYMD() in Apps Script, so a locally recorded row formats
// exactly like the same row read back from the sheet: '2026-08-16' -> '16-Aug-26'.
function ymdToSheetDate(str) {
  const m = String(str || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return str || '';
  const M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return parseInt(m[3], 10) + '-' + M[parseInt(m[2], 10) - 1] + '-' + String(parseInt(m[1], 10)).slice(-2);
}

// Inverse of ymdToSheetDate(): a sheet date (or Date) → the YYYY-MM-DD an
// <input type="date"> needs. Built from local parts, never UTC, so an evening
// entry in IST never lands on the previous day.
function sheetDateToYmd(d) {
  const dt = d instanceof Date ? d : parseSheetDate(d);
  if (!dt || isNaN(dt)) return '';
  return dt.getFullYear() + '-'
    + String(dt.getMonth() + 1).padStart(2, '0') + '-'
    + String(dt.getDate()).padStart(2, '0');
}

async function submitRevisedDate() {
  const loanId = S.selectedEmiLoanId;
  if (!loanId) return;
  const emiNum = parseInt($('revised-emi-num')?.value) || 0;
  const revisedDate = $('revised-date')?.value || '';
  const amount = parseFloat($('revised-amt')?.value) || 0;
  const note = $('revised-note')?.value?.trim() || '';
  if (!emiNum || !revisedDate || !amount) {
    showAlert('Please fill EMI number, revised date, and amount.', 'e');
    return;
  }
  closeRevisedDateForm();
  showLoader();
  try {
    // blockRepeat:false — re-revising the same EMI is a normal correction, not a
    // duplicate. Only an unconfirmed attempt is blocked, so a transport failure
    // can't be blindly retried into two appended rows.
    const r = await runAction(
      actionKey('setRevisedDate', loanId, emiNum),
      { action: 'setRevisedDate', loanId, emiNum, revisedDate, amount, note },
      { blockRepeat: false });
    if (r.outcome === 'blocked') {
      showAlert(r.message, 'e');
    } else if (r.outcome === 'unconfirmed') {
      showAlert("Couldn't confirm the save — it may still have gone through. Refresh the page to check.", 'w');
    } else if (r.outcome === 'done') {
      // Lean {ok:true} — record the row we just wrote locally instead of
      // reading the sheet back: no follow-up GET, no detail re-read.
      noteLocalRevisedDate(loanId, emiNum, ymdToSheetDate(revisedDate), amount, note);
      rerenderActiveTab();
      renderApprovals($('appr-search') ? $('appr-search').value : '');
      showAlert('Revised date saved.');
    } else {
      showAlert('Failed to save revised date: ' + ((r.res && r.res.error) || 'Unknown error'), 'e');
    }
  } finally { hideLoader(); }
}

async function toggleLockApp() {
  const loanId = S.selectedEmiLoanId;
  if (!loanId) return;
  const loan = (S.sheetLoans && S.sheetLoans.find(l => l.loanId === loanId))
    || (S.loans && S.loans.find(l => l.loanId === loanId));
  const currentlyRemoved = !!(loan && loan.lockRemoved);
  const target = !currentlyRemoved;
  if (!await appConfirm(target
    ? 'Mark lock app as removed for loan ' + loanId + '?'
    : 'Restore app lock for loan ' + loanId + '?',
    { title: 'Lock app', ok: target ? 'Mark removed' : 'Restore', danger: target })) return;
  showLoader();
  try {
    const res = await gasPost({ action: 'setLockRemoved', loanId, removed: target });
    if (res.ok) {
      if (loan) loan.lockRemoved = target ? true : undefined;
      rerenderActiveTab();
      showAlert(target ? 'Lock app marked as removed.' : 'Lock app restored.');
    } else {
      showWriteFailure(res, 'The lock change');
    }
  } catch (e) {
    showAlert('Failed: ' + (e.message || 'Unknown error'), 'e');
  } finally { hideLoader(); }
}

// ── OVERVIEW TAB (merged view) ────────────────────────────────────────────
const _ovViewCollapsed = { upcoming: false, overdue: false };
S.showOverviewRevised = false;
S.showOverviewPartials = false;
S.showOverviewOverdue = false;
S.showOverviewLoans = false;
S.showOverviewNewSim = false;

// Toggle pills carry their own inline colours, so one helper keeps the active
// paint identical from every entry point (button, page re-entry, all-cards).
function setOverviewToggle(btn, active, colour) {
  if (!btn) return;
  btn.style.background = active ? colour : 'none';
  btn.style.color = active ? '#fff' : colour;
}

function renderAllOverview(query) {
  try {
  updateNewSimCount();
  if (!S.showOverviewRevised && !S.showOverviewPartials && !S.showOverviewOverdue
      && !S.showOverviewLoans && !S.showOverviewNewSim) {
    const a = $('ov-allcards-toggle'); if (a) { a.style.background='#534AB7'; a.style.color='#fff'; }
    setOverviewToggle($('ov-revised-toggle'),  false, '#D4A017');
    setOverviewToggle($('ov-partials-toggle'), false, '#A32D2D');
    setOverviewToggle($('ov-overdue-toggle'),  false, '#c62828');
    setOverviewToggle($('ov-loans-toggle'),    false, '#0F6E56');
    setOverviewToggle($('ov-newsim-toggle'),   false, '#7B1FA2');
  }
  console.log('renderAllOverview called, sheetLoans length:', S.sheetLoans ? S.sheetLoans.length : 0);
  const source = (S.sheetLoans && S.sheetLoans.length) ? S.sheetLoans
    : S.loans.map(l => ({
        loanId: l.loanId, customerName: l.data.customerName,
        monthlyEmi: l.data.monthlyEmi, nextEmiDate: '',
        billDate: l.data.billDate, lastEmiDate: l.data.lastEmiDate,
        status: l.closed ? 'Closed' : 'Active',
        isDefaulted: false, isSettled: false, emiCompleted: l.closed,
        model: l.data.model, akShare: l.data.akShare / 100,
        aksShare: l.data.aksShare / 100, emiDuration: l.data.tenure,
        slots: [], numReceivedEmi: l.emis.length, lateEmis: 0, latePaymentFine: 0,
      }));

  // Extra views are full-width panels under the cards. Hide them all up front;
  // whichever flag is on shows its own panel and returns.
  ['ov-revised-view','ov-partials-view','ov-overdue-view','ov-loans-view','ov-newsim-view']
    .forEach(id => { const el = $(id); if (el) el.style.display = 'none'; });

  // Show/hide revised view
  if (S.showOverviewRevised) {
    const tc = document.querySelector('.emi-five-col');
    if (tc) tc.style.display = 'none';
    const mt = $('ov-tabs');
    if (mt) mt.style.display = 'none';
    const rv = $('ov-revised-view');
    if (rv) rv.style.display = 'block';
    const pv = $('ov-partials-view');
    if (pv) pv.style.display = 'none';
    const ov = $('ov-overdue-view');
    if (ov) ov.style.display = 'none';
    renderOverviewRevised();
    return;
  } else {
    const tc = document.querySelector('.emi-five-col');
    if (tc) tc.style.display = '';
    const mt = $('ov-tabs');
    if (mt) mt.style.display = '';
    const rv = $('ov-revised-view');
    if (rv) rv.style.display = 'none';
  }

  // Show/hide partials view
  if (S.showOverviewPartials) {
    const tc = document.querySelector('.emi-five-col');
    if (tc) tc.style.display = 'none';
    const mt = $('ov-tabs');
    if (mt) mt.style.display = 'none';
    const pv = $('ov-partials-view');
    if (pv) pv.style.display = 'block';
    const rv = $('ov-revised-view');
    if (rv) rv.style.display = 'none';
    const ov = $('ov-overdue-view');
    if (ov) ov.style.display = 'none';
    renderOverviewPartials();
    return;
  } else {
    const pv = $('ov-partials-view');
    if (pv && !S.showOverviewRevised) pv.style.display = 'none';
  }

  // Show/hide loans view
  if (S.showOverviewLoans) {
    const tc = document.querySelector('.emi-five-col');
    if (tc) tc.style.display = 'none';
    const mt = $('ov-tabs');
    if (mt) mt.style.display = 'none';
    const rv = $('ov-revised-view');
    if (rv) rv.style.display = 'none';
    const pv = $('ov-partials-view');
    if (pv) pv.style.display = 'none';
    const ov = $('ov-overdue-view');
    if (ov) ov.style.display = 'none';
    const lv = $('ov-loans-view');
    if (lv) lv.style.display = 'block';
    renderOverviewLoans();
    return;
  } else {
    const lv = $('ov-loans-view');
    if (lv) lv.style.display = 'none';
  }

  // Show/hide overdue view
  if (S.showOverviewOverdue) {
    const tc = document.querySelector('.emi-five-col');
    if (tc) tc.style.display = 'none';
    const mt = $('ov-tabs');
    if (mt) mt.style.display = 'none';
    const rv = $('ov-revised-view');
    if (rv) rv.style.display = 'none';
    const pv = $('ov-partials-view');
    if (pv) pv.style.display = 'none';
    const ov = $('ov-overdue-view');
    if (ov) ov.style.display = 'block';
    renderOverviewOverdue();
    return;
  }

  // Show/hide the new-SIM view
  if (S.showOverviewNewSim) {
    const tc = document.querySelector('.emi-five-col');
    if (tc) tc.style.display = 'none';
    const mt = $('ov-tabs');
    if (mt) mt.style.display = 'none';
    const nv = $('ov-newsim-view');
    if (nv) nv.style.display = 'block';
    renderNewSimAlerts();
    return;
  }

  const today = new Date(); today.setHours(0, 0, 0, 0);
  const q = (query || '').toLowerCase();
  const scope = overviewSearchScope();

  const filtered = overviewFilterList(source, q);

  // Buckets render in exactly this order in the All column: due today, then the
  // future, then the three overdue bands mild → severe, then the terminal three.
  const dueToday  = [];
  const notDue    = [];
  const due1to30  = [];
  const due31to90 = [];
  const due91plus = [];
  const defaulted = [];
  const settled   = [];
  const closed    = [];

  filtered.forEach(l => {
    if (l.isDefaulted || l.status === 'Defaulted') { defaulted.push(l); return; }
    if (l.isSettled || l.status === 'Settled') { settled.push(l); return; }
    if (l.emiCompleted || l.status === 'Closed') { closed.push(l); return; }
    const due = l.nextEmiDate ? parseSheetDate(l.nextEmiDate) : null;
    if (!due) { notDue.push(l); return; }
    due.setHours(0, 0, 0, 0);
    const days = Math.round((today - due) / 86400000);
    if (days < 0)        notDue.push(l);
    else if (days === 0) dueToday.push(l);
    else if (days <= 30) due1to30.push(l);
    else if (days <= 90) due31to90.push(l);
    else                 due91plus.push(l);
  });

  // Newest due date first inside each overdue band (least overdue first),
  // soonest first for not-due, newest bill/close date first for the terminal
  // buckets. loanId breaks ties so the order is stable across renders.
  const dateTs = v => { const d = parseSheetDate(v); return d ? d.getTime() : null; };
  const byDueDesc = (a, b) => {
    const da = dateTs(a.nextEmiDate), db = dateTs(b.nextEmiDate);
    if (da === null && db === null) return a.loanId.localeCompare(b.loanId);
    if (da === null) return 1;
    if (db === null) return -1;
    return db - da || a.loanId.localeCompare(b.loanId);
  };
  const byDueAsc = (a, b) => {
    const da = dateTs(a.nextEmiDate), db = dateTs(b.nextEmiDate);
    if (da === null && db === null) return a.loanId.localeCompare(b.loanId);
    if (da === null) return 1;
    if (db === null) return -1;
    return da - db || a.loanId.localeCompare(b.loanId);
  };
  const byDateDesc = field => (a, b) =>
    (dateTs(b[field]) || 0) - (dateTs(a[field]) || 0) || a.loanId.localeCompare(b.loanId);

  dueToday.sort((a, b) => a.loanId.localeCompare(b.loanId));
  notDue.sort(byDueAsc);
  due1to30.sort(byDueDesc);
  due31to90.sort(byDueDesc);
  due91plus.sort(byDueDesc);
  defaulted.sort(byDateDesc('billDate'));
  settled.sort(byDateDesc('billDate'));
  closed.sort(byDateDesc('lastEmiDate'));

  const overdue  = [...due1to30, ...due31to90, ...due91plus];
  const upcoming = [...dueToday, ...notDue];

  $('ov-all-count').textContent = filtered.length;
  $('ov-upcoming-count').textContent  = upcoming.length;
  $('ov-overdue-count').textContent   = overdue.length;
  $('ov-closed-count').textContent    = closed.length;
  $('ov-defaulted-count').textContent = defaulted.length;
  $('ov-settled-count').textContent   = settled.length;

  const noDataMsg = (!S.sheetLoans || !S.sheetLoans.length) ? loansEmptyMsg() : '';
  const allCards = [
    ...dueToday.map(l  => overviewCard(l, 'upcoming')),
    ...notDue.map(l    => overviewCard(l, 'upcoming')),
    ...due1to30.map(l  => overviewCard(l, 'overdue')),
    ...due31to90.map(l => overviewCard(l, 'overdue')),
    ...due91plus.map(l => overviewCard(l, 'overdue')),
    ...defaulted.map(l => overviewCard(l, 'defaulted')),
    ...settled.map(l   => overviewCard(l, 'settled')),
    ...closed.map(l    => overviewCard(l, 'closed')),
  ];
  $('ov-all-list').innerHTML       = allCards.length ? allCards.join('') : (noDataMsg || '<div class="emi-col-empty">No loans</div>');
  $('ov-upcoming-list').innerHTML  = upcoming.length  ? upcoming.map(l  => overviewCard(l, 'upcoming')).join('')  : (noDataMsg || '<div class="emi-col-empty">No upcoming EMIs</div>');
  $('ov-overdue-list').innerHTML   = overdue.length   ? overdue.map(l   => overviewCard(l, 'overdue')).join('')   : (noDataMsg || '<div class="emi-col-empty">All clear ✓</div>');
  $('ov-closed-list').innerHTML    = closed.length    ? closed.map(l    => overviewCard(l, 'closed')).join('')    : (noDataMsg || '<div class="emi-col-empty">No closed loans</div>');
  $('ov-defaulted-list').innerHTML = defaulted.length ? defaulted.map(l => overviewCard(l, 'defaulted')).join('') : (noDataMsg || '<div class="emi-col-empty">No defaulted loans</div>');
  $('ov-settled-list').innerHTML   = settled.length   ? settled.map(l   => overviewCard(l, 'settled')).join('')   : (noDataMsg || '<div class="emi-col-empty">No settled loans</div>');
} catch(e) { console.error('renderAllOverview error:', e); }
}

// One colour ladder for every loan card, so a loan wears the same fill in the
// All grid, the Loans view and the New SIM list. Severity runs:
// defaulted → near-black, settled → slate gray, 90+/30+/1+ days overdue → darker
// reds, due today → yellow, closed → blue. A future due date keeps plain white.
function loanCardFill(loan) {
  const plain = { bg: '', border: '', tc: '#1a1a1a', sc: '#888', label: '' };
  if (!loan) return plain;
  if (loan.isDefaulted || loan.status === 'Defaulted') return { bg: '#1A1A1A', border: '#1A1A1A', tc: '#fff', sc: 'rgba(255,255,255,0.75)', label: '⚠️ Defaulted' };
  if (loan.isSettled || loan.status === 'Settled') return { bg: '#4F5B66', border: '#4F5B66', tc: '#fff', sc: 'rgba(255,255,255,0.75)', label: '🔘 Settled' };
  if (loan.emiCompleted || loan.status === 'Closed') return { bg: '#1565C0', border: '#1565C0', tc: '#fff', sc: 'rgba(255,255,255,0.75)', label: '✓ Closed' };
  const due = loan.nextEmiDate ? parseSheetDate(loan.nextEmiDate) : null;
  if (!due) return plain;
  due.setHours(0, 0, 0, 0);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Math.round((today - due) / 86400000);
  if (days > 90) return { bg: '#5C0000', border: '#5C0000', tc: '#fff', sc: 'rgba(255,255,255,0.75)', label: '90+ days overdue' };
  if (days > 30) return { bg: '#980000', border: '#980000', tc: '#fff', sc: 'rgba(255,255,255,0.75)', label: '30+ days overdue' };
  if (days > 0)  return { bg: '#dd7e6b', border: '#dd7e6b', tc: '#fff', sc: 'rgba(255,255,255,0.75)', label: days + 'd overdue' };
  if (days === 0) return { bg: '#F5C518', border: '#F5C518', tc: '#1A1A1A', sc: 'rgba(0,0,0,0.6)', label: 'Due today' };
  return plain;
}

function overviewCard(l, type) {
  const today = new Date(); today.setHours(0,0,0,0);
  const billTxt = l.billDate ? fmtDisplayDate(l.billDate) : '';
  const lateTxt = l.lateEmis ? l.lateEmis + '/' + l.numReceivedEmi + ' late' : '';
  const fill = loanCardFill(l);
  const bg = fill.bg, border = fill.border, tc = fill.tc, sc = fill.sc;
  let overdueLabel = '';
  let rightDate = '';

  if (type === 'upcoming' || type === 'overdue') {
    // Terminal labels belong to their own columns, not this one.
    rightDate = l.nextEmiDate ? 'Due: ' + fmtDisplayDate(l.nextEmiDate) : '—';
    overdueLabel = (fill.label === '⚠️ Defaulted' || fill.label === '🔘 Settled' || fill.label === '✓ Closed') ? '' : fill.label;
  } else if (type === 'closed') {
    // Best case of the ladder: a finished loan is terminal-good → blue, the one
    // hue that stays distinct from red for every type of colour blindness.
    rightDate = '✓ Closed';
  } else if (type === 'settled') {
    // Device handed back to the shop: better than a write-off, worse than a
    // clean close → slate gray.
    rightDate = '🔘 Settled';
  } else {
    // Worst case: write-off → near-black, the darkest end of the ramp.
    rightDate = '⚠️ Defaulted';
  }

  const cardStyle = bg ? `background:${bg};border-left-color:${border};border-color:${border}` : '';
  // White pills on the dark fills; the yellow "Due today" card needs dark text.
  const pillStyle = bg ? (tc === '#fff' ? 'background:rgba(255,255,255,0.2);color:#fff' : `background:rgba(0,0,0,0.10);color:${tc}`) : '';

  return `<div class="emi-card ${type}" data-loanid="${l.loanId}" style="cursor:pointer;${cardStyle}">
    ${revisedBadgeHtml(l)}
    <div class="emi-card-top">
      <span class="emi-card-id" style="color:${tc}">${l.loanId}</span>
      <div style="text-align:right">
        <div class="emi-card-date-big" style="color:${tc}">${rightDate}</div>
      </div>
    </div>
    <div class="emi-card-name" style="display:flex;justify-content:space-between;align-items:center;color:${tc};gap:8px">
      <span>${l.customerName}</span>
      ${overdueLabel ? `<span style="font-size:10px;font-weight:600;opacity:0.85;flex-shrink:0">${overdueLabel}</span>` : ''}
    </div>
    <div class="emi-card-meta">
      <span class="emi-amt-pill" style="${pillStyle}">${billTxt ? 'Bill: '+billTxt : '—'}</span>
      <span class="emi-amt-pill" style="${pillStyle}">${fmtAmt(l.monthlyEmi)}/mo</span>
      ${l.model ? `<span class="emi-model-pill" style="${pillStyle}">${l.model}</span>` : ''}
      ${lateTxt ? `<span class="emi-late-pill" style="${pillStyle}">&#9888; ${lateTxt}</span>` : ''}
      ${partialIndicator(l, sc)}
    </div>
    ${recoveryChargeHtml(l)}
    ${commentRowHtml(l, sc)}
  </div>`;
}

// Click handler for overview cards
document.addEventListener('click', function(e) {
  const card = e.target.closest('#page-all-loans .emi-card[data-loanid]');
  if (card) {
    const loanId = card.dataset.loanid;
    selectOverviewLoan(loanId);
  }
});

// Lock-app codes inside Customer's Codes are links to the loan that owns them.
document.addEventListener('click', function(e) {
  const link = e.target.closest('#ov-detail .lock-code-link');
  if (!link) return;
  e.preventDefault();
  const loanId = link.dataset.loanid;
  if (loanId) selectOverviewLoan(loanId);
});

// Copy buttons sit beside the clickable codes and the detail ribbon. They never
// trigger the link/banner they sit on: stopPropagation keeps the click local.
function legacyCopyText(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (e) { return false; }
}

function copyWithFeedback(text, btn) {
  const value = String(text == null ? '' : text);
  if (btn && !btn.dataset.copyIcon) btn.dataset.copyIcon = btn.textContent;
  const old = btn ? (btn.dataset.copyIcon || '⧉') : '';
  const flash = (glyph) => {
    if (!btn) return;
    btn.textContent = glyph;
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = old; btn.classList.remove('copied'); }, 1200);
  };
  const ok = () => flash('✓');
  const fail = () => flash('⚠');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(value).then(ok, () => { legacyCopyText(value) ? ok() : fail(); });
  } else {
    legacyCopyText(value) ? ok() : fail();
  }
}

document.addEventListener('click', function(e) {
  const btn = e.target.closest('.copy-btn');
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  let text = btn.dataset.copy;
  if (text == null || text === '') {
    const target = btn.dataset.copyTarget ? $(btn.dataset.copyTarget) : null;
    text = target ? target.textContent : '';
  }
  copyWithFeedback(text, btn);
});

// The ribbon at the top of the detail (Loan ID + customer name) shows every
// card belonging to that customer. The search box shows the customer ID (the
// loan ID prefix before "/"), not the name, so it never looks like a name
// search when the filter is actually an exact customer match.
// Portrait hides the list behind the detail sheet, so close it there; in
// landscape the master-detail layout keeps the detail open and filters the
// left column.
function showCustomerLoans() {
  const loanId = S.selectedEmiLoanId;
  if (!loanId) return;
  const loan = (S.sheetLoans && S.sheetLoans.find(l => l.loanId === loanId))
    || (() => { const l = S.loans.find(l => l.loanId === loanId); return l ? { ...l.data } : null; })();
  if (!loan) return;
  const key = customerKeyOfLoan(loan);
  if (!key) return;
  _ovCustomerFilterKey = key;
  const inp = $('ov-search');
  if (inp) inp.value = customerIdOfLoan(loan) || key;
  toggleOverviewAllCards();
  mobSwitchOvCol('all');
  if (window.matchMedia('(orientation: portrait)').matches) closeOverviewDetail();
}

async function selectOverviewLoan(loanId) {
  showLoader();
  try {
    document.querySelectorAll('#page-all-loans .emi-card').forEach(r => r.classList.remove('selected'));
    document.querySelectorAll(`#page-all-loans .emi-card[data-loanid="${loanId}"]`).forEach(r => r.classList.add('selected'));
    S.selectedEmiLoanId = loanId;

    let loan = (S.sheetLoans && S.sheetLoans.find(l => l.loanId === loanId))
      || (() => { const l = S.loans.find(l => l.loanId === loanId); return l ? { ...l.data, status:'Active', slots:l.emis||[], numReceivedEmi: (l.emis||[]).length } : null; })();
    if (!loan) return;

    if (loan._slim) {
      // The card click takes priority over any background full-data load: abort
      // it and fetch this loan's detail first. preemptFullLoadRetry() re-arms the
      // background load ~800ms out, so it resumes on its own once clicking stops
      // — no need to schedule it here, which would churn a request per click.
      preemptFullLoadRetry();
      try {
        const data = await gasGet('readLoanDetail', { loanId }, { priority: PRIORITY.detail });
        if (data.ok && data.loan) {
          const idx = S.sheetLoans.findIndex(l => l.loanId === loanId);
          if (idx !== -1) S.sheetLoans[idx] = data.loan;
          loan = data.loan;
        }
      } catch(e) { console.warn('Could not load detail:', e.message); }
    }

    // Make the sticky ribbon wear the same colour ladder as the card that was
    // clicked: overdue/closed/defaulted/settled fills, text and secondary text.
    const head = document.querySelector('#ov-detail .ov-detail-head');
    if (head) {
      const fill = loanCardFill(loan);
      head.style.setProperty('--dh-bg',     fill.bg || '#fff');
      head.style.setProperty('--dh-border', fill.border || '#ddd');
      head.style.setProperty('--dh-text',   fill.tc || '#1a1a1a');
      head.style.setProperty('--dh-sub',    fill.sc || '#888');
      head.style.setProperty('--dh-hover',  fill.tc === '#fff' ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.08)');
      head.style.setProperty('--dh-btn-bg', fill.tc === '#fff' ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.045)');
    }

    $('ov-detail-loanid').textContent = loanId;
    $('ov-detail-sub').textContent    = loan.customerName || '';

    const collectEl = $('ov-detail-collect');
    if (collectEl) {
      const sub = $('ov-detail-collect-sub');
      const terminalCollect = loan.isSettled || loan.status === 'Settled'
        || loan.isDefaulted || loan.status === 'Defaulted';
      if (terminalCollect) {
        // Settled and defaulted are terminal. They override the regular
        // next-EMI collect calculation (and any Closed flag). The balance is
        // Data!O (totalEmi) minus the Amount column of the EMI history table —
        // i.e. the sum of each slot's cashflow. Do not use Data!N totalAmount,
        // totalPending, or receivedTotal here.
        const totalEmi   = Number(loan.totalEmi || 0);
        const received   = (loan.slots || []).reduce((s, slot) => s + (Number(slot.cashflow) || 0), 0);
        const balance    = totalEmi - received;
        $('ov-detail-collect-main').textContent = 'Collect: ' + fmtAmt(balance);
        if (sub) { sub.textContent = ''; sub.style.display = 'none'; }
        collectEl.style.display = '';
      } else if (loan.emiCompleted || loan.status === 'Closed') {
        collectEl.style.display = 'none';
      } else {
        const std        = loan.monthlyEmi || 0;
        const extraRcv   = loan.extraEmiReceived || 0;
        const nextEmiNum = (loan.numReceivedEmi || 0) + 1;
        // Only approved partials reduce the amount still to collect; pending
        // receipts are money taken but not yet confirmed, so they are not
        // subtracted here.
        const partialRcv = partialsForEmi(loanId, nextEmiNum).approvedTotal || 0;
        const expected   = Math.max(0, std - extraRcv - partialRcv);
        $('ov-detail-collect-main').textContent = 'Collect: ' + fmtAmt(expected);
        if (extraRcv !== 0 || partialRcv !== 0) {
          const parts = [std.toLocaleString('en-IN')];
          if (extraRcv !== 0) {
            parts.push((extraRcv > 0 ? '− ' : '+ ') + Math.abs(extraRcv).toLocaleString('en-IN') + ' extra');
          }
          if (partialRcv !== 0) {
            parts.push('− ' + partialRcv.toLocaleString('en-IN') + ' partial');
          }
          if (sub) { sub.textContent = '(' + parts.join(' ') + ')'; sub.style.display = ''; }
        } else if (sub) {
          sub.style.display = 'none';
        }
        collectEl.style.display = '';
      }
    }

    const detail = $('ov-detail');
    detail.style.display = 'block';
    if ($('ov-detail-ph')) $('ov-detail-ph').style.display = 'none';
    // Start every loan at the top, otherwise switching cards while scrolled
    // opens the next detail halfway down. The sticky header stays pinned.
    if (window.matchMedia('(orientation: portrait)').matches) {
      detail.scrollTop = 0;
      detail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else {
      const scroller = document.querySelector('#page-all-loans .ls-right');
      if (scroller) scroller.scrollTop = 0;
    }

    const akPct  = Math.round((loan.akShare  || 0) * 100);
    const aksPct = Math.round((loan.aksShare || 0) * 100);

    $('ov-detail-kv').innerHTML = `
      <span class="kv-l">Loan ID</span>       <span class="kv-v" style="color:#534AB7">${loan.loanId}</span>
      <span class="kv-l">Customer</span>      <span class="kv-v">${loan.customerName}${loan.phone ? ' · '+smsLink(loan.phone) : ''}</span>
      ${loan.model ? `<span class="kv-l">Model</span><span class="kv-v">${loan.model}${loan.deviceType ? ' ('+loan.deviceType+')' : ''}</span>` : ''}
      <span class="kv-l">Monthly EMI</span>   <span class="kv-v">${fmtAmt(loan.monthlyEmi)}</span>
      <span class="kv-l">Tenure</span>        <span class="kv-v">${loan.emiDuration} months</span>
      <span class="kv-l">EMIs received</span> <span class="kv-v">${loan.numReceivedEmi} of ${loan.emiDuration}</span>
      ${loan.nextEmiDate ? `<span class="kv-l">Next EMI date</span><span class="kv-v">${fmtDisplayDate(loan.nextEmiDate)}</span>` : ''}
      ${loan.totalPending   ? `<span class="kv-l">Total pending</span><span class="kv-v" style="color:#A32D2D">${fmtAmt(loan.totalPending)}</span>` : ''}
      ${loan.lateEmis       ? `<span class="kv-l">Late EMIs</span><span class="kv-v" style="color:#BA7517">${loan.lateEmis}</span>` : ''}
      ${loan.latePaymentFine? `<span class="kv-l">Late fine</span><span class="kv-v">${fmtAmt(loan.latePaymentFine)}</span>` : ''}
      <span class="kv-l">AK / AKS</span>      <span class="kv-v">${akPct}% / ${aksPct}%</span>
      ${loan.guarantor ? `<span class="kv-l">Guarantor</span><span class="kv-v">${(() => { const g = String(loan.guarantor).trim(); const m = g.match(/\b(\d{10})\b/); if (m) return g.replace(m[1], smsLink(m[1])); return g; })()}</span>` : ''}
      <span class="kv-l">Locking App</span>   <span class="kv-v">${loan.lockingApp || '—'}</span>
      ${lockSummaryHtml(loan)}
    `;

    // EMI history — tabular
    const duration = loan.emiDuration || 0;
    const slots    = loan.slots || [];
    const today2 = new Date(); today2.setHours(0,0,0,0);
    const pendingSet = new Set(
      S.pending.filter(p => p.type==='emi' && p.data.loanId===loanId && p.status==='pending')
        .map(p => Number(p.data.emiNum))
    );
    Object.keys(S._submittedEmis || {}).forEach(k => {
      if (k.startsWith(loanId + '_')) pendingSet.add(parseInt(k.split('_')[1]));
    });
    [...pendingSet].forEach(n => {
      if (loan.slots && loan.slots[n-1] && loan.slots[n-1].received) {
        delete S._submittedEmis[loanId + '_' + n];
        pendingSet.delete(n);
      }
    });
    if (duration > 0) {
      let tableHtml = '<table class="emi-table"><thead><tr><th>EMI</th><th>Status</th><th>Due Date</th><th>Rcvd Date</th><th>Amount</th><th>Misc</th><th>Reason</th></tr></thead><tbody>';
      for (let i = 0; i < duration && i < 8; i++) {
        const slot = slots[i] || { num:i+1, received:false, scheduledDate:'', receivedDate:'', misc:0, cashflow:0 };
        const scheduledTxt = slot.scheduledDate ? fmtDisplayDate(slot.scheduledDate) : '—';
        const lateEmi = wasLateEmi(slot);
        const receivedTxt  = slot.receivedDate  ? fmtDisplayDate(slot.receivedDate) + (lateEmi ? ' <span style="color:#BA7517;font-size:11px" title="Received late">⚠️ late</span>' : '') : '—';
        let statusHtml = '', rowClass = '';
        if (slot.received) {
          statusHtml = '<span class="badge b-approved">Received</span>';
          rowClass = ' rcvd' + (lateEmi ? ' late' : '');
        }
        if (pendingSet.has(i+1)) statusHtml += ' <span class="badge b-pending" style="font-size:10px">⏳ Pending</span>';
        const miscTxt = slot.misc !== 0 ? fmtAmt(slot.misc) : '—';
        const reason = slot.miscType || (pendingSet.has(i+1) ? (S.pending.find(p => p.type==='emi' && p.data.loanId===loanId && p.status==='pending' && Number(p.data.emiNum)===i+1)?.data?.reason || '—') : '—');
        tableHtml += `<tr class="emi-tr${rowClass}"><td>${i+1}</td><td>${statusHtml}</td><td>${scheduledTxt}</td><td>${receivedTxt}</td><td>${fmtAmt(slot.cashflow)}</td><td>${miscTxt}</td><td style="font-size:11px;color:#555">${reason}</td></tr>`;
      }
      tableHtml += '</tbody></table>';
      $('ov-emi-slots').innerHTML = tableHtml;
      $('ov-emi-slots-wrap').style.display = 'block';
    } else {
      $('ov-emi-slots').innerHTML = '';
      $('ov-emi-slots-wrap').style.display = 'none';
    }

    // Late fine & extra EMI
    const fineEl = $('ov-fine-extra');
    if (fineEl) {
      const fine = loan.latePaymentFine || 0;
      const extra = loan.extraEmiReceived || 0;
      fineEl.innerHTML = (fine || extra) ? `<div style="display:flex;gap:16px;flex-wrap:wrap">
        ${fine ? `<span style="color:#A32D2D;font-weight:500">Late fine: ${fmtAmt(fine)}</span>` : ''}
        ${extra ? `<span style="color:#0F6E56;font-weight:500">Extra EMI: ${fmtAmt(extra)}</span>` : ''}
      </div>` : '';
    }

    // Partial banner
    const bannerEl = $('ov-partial-banner');
    if (bannerEl) {
      const partialItems = S.approvedPartials.filter(p => p.loanId === loanId);
      if (partialItems.length) {
        let h = '<div style="font-size:12px;font-weight:500;color:#A32D2D;margin-bottom:6px">Approved Partial Payments</div>';
        partialItems.forEach(p => {
          const dateStr = p.receivedDate ? fmtDisplayDate(p.receivedDate) : '—';
          h += `<div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;margin:6px 0;background:#fff5f5;border-radius:8px;border:0.5px solid #e8c8c8">
            <div>
              <div style="font-size:13px;font-weight:500">EMI ${p.emiNum} · ${fmtAmt(p.amount)} received</div>
              <div style="font-size:11px;color:#888">Received on: ${dateStr}</div>
            </div>
          </div>`;
        });
        bannerEl.innerHTML = h;
      } else {
        bannerEl.innerHTML = '';
      }
    }

    // Recovery charge — directly below the partial-payment banner, so the two
    // money already taken off the customer read together.
    const recBannerEl = $('ov-recovery-banner');
    if (recBannerEl) {
      const recAmt = isTerminalLoan(loan) ? 0 : recoveryChargeOf(loanId, loan);
      recBannerEl.innerHTML = recAmt > 0 ? `<div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;margin:6px 0;background:#fdf0ed;border-radius:8px;border:0.5px solid #e8c8c8">
        <div style="font-size:13px;font-weight:500;color:#A32D2D">Recovery Charge</div>
        <div style="font-size:13px;font-weight:700;color:#A32D2D">${fmtAmt(recAmt)}</div>
      </div>` : '';
    }

    // Revised stats
    const statsEl = $('ov-revised-stats');
    const btnWrap = $('ov-revised-btn-wrap');
    if (statsEl) {
      const customerPrefix = loan.loanId.split('/')[0];
      const dates = S.revisedDates || [];
      const emiCount = dates.filter(d => d.loanId === loanId && d.emiNum === loan.numReceivedEmi + 1).length;
      const loanCount = dates.filter(d => d.loanId === loanId).length;
      const customerCount = dates.filter(d => d.loanId.split('/')[0] === customerPrefix).length;
      if (loanCount > 0) {
        statsEl.innerHTML = `<div style="display:flex;gap:12px;flex-wrap:wrap;padding:6px 0">
          <span style="color:#399C9C;font-weight:500">Revised Date Revisions:</span>
          <span>This EMI: <strong>${emiCount}</strong></span>
          <span>This Loan: <strong>${loanCount}</strong></span>
          <span>This Customer: <strong>${customerCount}</strong></span>
        </div>`;
      } else {
        statsEl.innerHTML = '';
      }
    }
    if (btnWrap) {
      const canRemoveLock = S.cu.role === 'admin' && String(loan.deviceType||'').trim().toLowerCase() === 'mobile';
      const lockBtn = $('ov-lock-remove-btn');
      if (lockBtn) {
        lockBtn.style.display = canRemoveLock ? '' : 'none';
        if (canRemoveLock) {
          const alreadyRemoved = loan.lockRemoved === true;
          lockBtn.textContent = alreadyRemoved ? 'Restore App Lock' : 'Remove Lock App';
          lockBtn.style.background = alreadyRemoved ? '#A32D2D' : '#399C9C';
          lockBtn.style.color = '#fff';
          lockBtn.style.border = 'none';
        }
      }
      const revBtn = $('ov-revised-date-btn');
      if (revBtn) revBtn.style.display = (loan.numReceivedEmi < duration) ? '' : 'none';
      btnWrap.style.display = (loan.numReceivedEmi < duration || canRemoveLock) ? '' : 'none';
      btnWrap.dataset.monthlyEmi = loan.monthlyEmi || '';
      btnWrap.dataset.duration = duration;
    }

    const nextNum = loan.numReceivedEmi + 1;
    const emiFormWrap = $('ov-emi-form-wrap');

    if (nextNum > duration) {
      $('ov-next-label').textContent = 'All EMIs collected!';
      if (emiFormWrap) emiFormWrap.style.display = 'none';
    } else {
      if (emiFormWrap) emiFormWrap.style.display = '';
      $('ov-next-label').textContent = `Recording: EMI ${nextNum} of ${duration} · Standard EMI: ${fmtAmt(loan.monthlyEmi)}`;

      // Prefill
      const stdEmi = loan.monthlyEmi || 0;
      const ledger = partialsForEmi(loanId, nextNum);
      const remaining = Math.max(0, stdEmi - ledger.total);
      if (ledger.total > 0) {
        $('ov-next-label').textContent +=
          ' | Partial received: ' + fmtAmt(ledger.total) + ' | Remaining: ' + fmtAmt(remaining);
      }
      // Always prefill the standard monthly EMI. The agent overwrites it with
      // the amount actually received; a partial receipt is entered as e.g. 4000.
      $('ov-emi-amt').value  = stdEmi || '';
      $('ov-emi-date').value = new Date().toISOString().split('T')[0];
      $('ov-emi-notes').value  = '';
      // A hint left over from the previously selected loan must not linger.
      const recHint = $('ov-emi-recovery-hint');
      if (recHint) { recHint.style.display = 'none'; recHint.textContent = ''; }
      // Leave the reason blank; typing an amount that differs from the standard
      // EMI opens the reason box via checkOverviewEmiDiff().
      $('ov-emi-reason').value = '';
      $('ov-emi-reason-wrap').style.display = 'none';
      $('ov-emi-diff-warn').style.display   = 'none';
      checkOverviewEmiReason();

      const subBtn = $('ov-emi-submit-btn');
      // A partial receipt stays approvable as another partial. Only a full
      // pending submission, or receipts that already cover the EMI, block it.
      const nonPartialPending = (S.pending || []).some(p =>
        p.type === 'emi' && p.status === 'pending'
        && String(p.data.loanId) === String(loanId)
        && Number(p.data.emiNum) === nextNum
        && !isPartialEmiData(p.data));
      const localFullSubmit = !!(S._submittedEmis && S._submittedEmis[loanId + '_' + nextNum]);
      const alreadyCovered = stdEmi > 0 && ledger.total >= stdEmi - 1 && ledger.total > 0;
      const blockNext = nonPartialPending || localFullSubmit || alreadyCovered;
      if (blockNext) {
        subBtn.disabled = true;
        subBtn.style.opacity = '0.5';
        subBtn.style.cursor = 'not-allowed';
        $('ov-next-label').textContent = '⚠ EMI ' + nextNum + ' already pending approval.';
      } else {
        subBtn.disabled = false;
        subBtn.style.opacity = '';
        subBtn.style.cursor = '';
      }
    }

    // Revised date next field
    const revWrap = $('ov-emi-revised-next-wrap');
    const revDt   = $('ov-emi-next-revised-date');
    if (revWrap && revDt) {
      const hasRevForCurrEmi = (S.revisedDates||[]).some(d => d.loanId === loanId && d.emiNum === nextNum);
      if (hasRevForCurrEmi && nextNum < duration) {
        revWrap.style.display = 'block';
        const loanRevs = (S.revisedDates||[]).filter(d => d.loanId === loanId && d.revisedDate);
        let latest = loanRevs.length ? parseSheetDate(loanRevs[loanRevs.length-1].revisedDate) : null;
        if (!latest) {
          const loanRevsAll = (S.revisedDates||[]).filter(d => d.loanId === loanId);
          if (loanRevsAll.length) latest = parseSheetDate(loanRevsAll[loanRevsAll.length-1].revisedDate);
        }
        if (latest) {
          const next = new Date(latest);
          next.setMonth(next.getMonth() + 1);
          revDt.value = next.getFullYear() + '-' + String(next.getMonth()+1).padStart(2,'0') + '-' + String(next.getDate()).padStart(2,'0');
        } else {
          revDt.value = '';
        }
      } else {
        revWrap.style.display = 'none';
        revDt.value = '';
      }
    }
    // Loan Details — full 87 columns (same as All Loans tab)
    const Df = (v) => (v === 'Invalid Date') ? '—' : (v || '—');
    const Mf = (v) => (v == null || v === '') ? '—' : '₹' + Number(v).toLocaleString('en-IN');
    const Dtf = (v) => v ? fmtDisplayDate(v) : '—';
    const Pctf = (v) => v != null && v !== '' ? v + '%' : '—';
    const Boolf = (v) => v === true ? 'Yes' : v === false ? 'No' : '—';

    const fullRows = [
      ['Bill Date',                    Dtf(loan.billDate)],
      ['Loan ID',                      Df(loan.loanId)],
      ['Customer Name',                Df(loan.customerName)],
      ['Customer Mobile No',           loan.phone ? smsLink(loan.phone) : '—',],
      ['Customer AADHAR / PAN',        Df(loan.aadhaarPan)],
      ['Mobile Model',                 Df(loan.model)],
      ['Device Type',                  Df(loan.deviceType)],
      ['Mobile Amount',                Mf(loan.mobileAmount)],
      ['Down Payment',                 Mf(loan.downPayment)],
      ['Processing Fee',               Mf(loan.processingFee)],
      ['Interest',                     Mf(loan.interest)],
      ['EMI Duration',                 loan.emiDuration ? loan.emiDuration + ' months' : '—'],
      ['EMI Start Date',               Dtf(loan.emiStartDate)],
      ['Total Amount',                 Mf(loan.totalAmount)],
      ['Total EMI',                    Df(loan.totalEmi)],
      ['Monthly EMI',                  Mf(loan.monthlyEmi)],
      ['Customer ID',                  Df(loan.customerId)],
      ['Guarantor / Alternate No',     (() => { const g = String(loan.guarantor||'').trim(); if (!g) return '—'; const m = g.match(/\b(\d{10})\b/); if (m) return g.replace(m[1], smsLink(m[1])); return g; })(),],
      ['Max Interest Discount',        Mf(loan.maxInterestDiscount)],
      ['Rate of Interest',             Pctf(loan.rateOfInterest)],
      ['Finance Amount',               Mf(loan.financeAmount)],
      ['App Lock Charge',              Mf(loan.appLockCharge)],
      ['AK Share',                     akPct + '%'],
      ['AKS Share',                    aksPct + '%'],
      ['AK Amount',                    Mf(loan.akAmount)],
      ['AK Paid to Kunal',             Mf(loan.akPaidToKunal)],
      ['AKS Amount',                   Mf(loan.aksAmount)],
      ['AKS Paid to Kunal',            Mf(loan.aksPaidToKunal)],
      ['Next EMI Date',                Dtf(loan.nextEmiDate)],
      ['Last EMI Date',                Dtf(loan.lastEmiDate)],
      ['Remaining Principal',          Mf(loan.remainingPrincipal)],
      ['Remaining Interest',           Mf(loan.remainingInterest)],
      ['Total Pending',                Mf(loan.totalPending)],
      ['Received Principal',           Mf(loan.receivedPrincipal)],
      ['Received Interest',            Mf(loan.receivedInterest)],
      ['Received Total',               Mf(loan.receivedTotal)],
      ['Number of Received EMI',       Df(loan.numReceivedEmi)],
      ['EMI Completed',                Boolf(loan.emiCompleted)],
      ['Late EMIs',                    Df(loan.lateEmis)],
      ['Late Payment Fine',            Mf(loan.latePaymentFine)],
      ['Early Loan Closing Settlement',Mf(loan.earlyClosing)],
      ['Extra EMI Received',           Mf(loan.extraEmiReceived)],
      ['Recovery Charge',              Mf(recoveryChargeOf(loan.loanId, loan))],
      ['Lock App Removed',             Boolf(loan.lockRemoved)],
      ['Loan Status',                  loanStatusLabel(loan)],
      ['Status Comment',               Df(loan.defaultComment)],
      ['Final ROI',                    Pctf(loan.finalRoi)],
      ['AK Share of EMI',              Mf(loan.akShareOfEmi)],
      ['AKS Share of EMI',             Mf(loan.aksShareOfEmi)],
      ['Drive Link',                   loan.driveLink ? '<a href="'+loan.driveLink+'" target="_blank" style="color:#534AB7">Open ↗</a>' : '—'],
      ['Down Payment %',               Df(loan.downPaymentPct)],
    ];

    const HIDDEN_LABELS = new Set([
      'Rate of Interest', 'App Lock Charge', 'AK Share', 'AKS Share',
      'AK Amount', 'AK Paid to Kunal', 'AKS Amount', 'AKS Paid to Kunal',
      'Remaining Principal', 'Remaining Interest', 'Received Principal', 'Received Interest',
      'Late Payment Fine', 'Early Loan Closing Settlement', 'Extra EMI Received',
      'Recovery Charge',
      'Status Comment', 'Final ROI', 'AK Share of EMI', 'AKS Share of EMI',
      'Drive Link', 'Down Payment %',
    ]);

    let custDetailHtml = '';
    const cdKey = String(loan.aadhaarPan || '').toUpperCase().replace(/\s/g, '');
    let cdRows = [];
    const cd = (S.customerDetails && S.customerDetails[cdKey]) ? S.customerDetails[cdKey] : null;
    cdRows.push(['Customer AADHAR / PAN', Df(loan.aadhaarPan)]);
    cdRows.push(['Customer Name', Df(loan.customerName)]);
    cdRows.push(['YOB', Df(cd ? cd.yob : '')]);
    cdRows.push(['Landlord', Df(cd ? cd.landlord : '')]);
    cdRows.push(['Husband', Df(cd ? cd.husband : '')]);
    cdRows.push(['Father', Df(cd ? cd.father : '')]);
    cdRows.push(['Colony', Df(cd ? cd.colony : '')]);
    cdRows.push(['Area', Df(cd ? cd.area : '')]);
    cdRows.push(['District', Df(cd ? cd.district : '')]);
    cdRows.push(['Pincode', Df(cd ? cd.pincode : '')]);
      if (cdRows.length) {
        custDetailHtml = `<div class="divider"></div>
          <div style="font-size:12px;font-weight:500;color:#534AB7;margin-bottom:8px">Customer Detail</div>
          <div class="kv" style="font-size:12px">` +
          cdRows.map(r => `<span class="kv-l">${r[0]}</span><span class="kv-v">${r[1]}</span>`).join('') +
          `</div>`;
      }
    const mainCustomerKey = String(loan.customerId || loan.customerName || '').trim();
    const mainRows = [
      ['Bill Date', Dtf(loan.billDate)],
      ['Maximum Interest Discount Amount', Mf(loan.maxInterestDiscount)],
      ['Total Pending Amount', Mf(loan.totalPending)],
      ['Down Payment %', loan.downPaymentPct != null && loan.downPaymentPct !== '' ? Math.round(Number(loan.downPaymentPct) * 100) + '%' : '—'],
      ['Customer Mobile No', loan.phone ? smsLink(loan.phone) : '—'],
      ['Guarantor / Alternate No / Comments', (() => { const g = String(loan.guarantor||'').trim(); if (!g) return '—'; const m = g.match(/\b(\d{10})\b/); if (m) return g.replace(m[1], smsLink(m[1])); return g; })()],
      ['Locking App', Df(loan.lockingApp)],
      ['Lock App Code', (lockAppCodesOf(loan).length ? lockCodeLines(lockAppCodesOf(loan), { clickable: true, currentLoanId: loan.loanId, customerKey: mainCustomerKey, preferOther: false }) : '—')],
      ['Customer\'s Codes', (() => {
        const key = mainCustomerKey;
        const custCodes = [];
        if (key) (S.sheetLoans || []).forEach(l => {
          if (String(l.customerId || l.customerName || '').trim() !== key) return;
          lockAppCodesOf(l).forEach(c => { if (custCodes.indexOf(c) === -1) custCodes.push(c); });
        });
        return custCodes.length ? lockCodeLines(custCodes, { clickable: true, currentLoanId: loan.loanId, customerKey: key }) : '—';
      })()],
      ['Lock App Removed', Boolf(loan.lockRemoved)],
      ['Loan Status', loanStatusLabel(loan)],
      ['Status Comment', Df(loan.defaultComment)],
      ['Drive Link', (() => {
        let link = loan.driveLink;
        if (!link) {
          const key = String(loan.customerId || loan.customerName || '').trim();
          if (key) {
            const found = (S.sheetLoans || []).find(l => String(l.customerId || l.customerName || '').trim() === key && l.driveLink);
            if (found) link = found.driveLink;
          }
        }
        return link ? '<a href="'+link+'" target="_blank" style="color:#534AB7">Open ↗</a>' : '—';
      })()],
    ];
    const loanRows = [
      ['Bill Date', Dtf(loan.billDate)],
      ['Loan ID', Df(loan.loanId)],
      // Shown for every loan, not just Mobile Jabt ones — ₹0 when none was
      // recorded, so the row is always present in the Loan Detail section.
      ['Recovery Charge', Mf(recoveryChargeOf(loan.loanId, loan))],
      ['Mobile Model', Df(loan.model)],
      ['Device Type', Df(loan.deviceType)],
      ['Mobile Amount', Mf(loan.mobileAmount)],
      ['Down Payment', Mf(loan.downPayment)],
      ['Processing Fee', Mf(loan.processingFee)],
      ['Interest', Mf(loan.interest)],
      ['EMI Duration', loan.emiDuration ? loan.emiDuration + ' months' : '—'],
      ['EMI Start Date', Dtf(loan.emiStartDate)],
      ['Total Amount', Mf(loan.totalAmount)],
      ['Total EMI', Mf(loan.totalEmi)],
      ['Monthly EMI', Mf(loan.monthlyEmi)],
      ['Finance Amount', Mf(loan.financeAmount)],
      ['App Lock Charge', Mf(loan.appLockCharge)],
      ['AK Share', akPct + '%'],
      ['AKS Share', aksPct + '%'],
    ];
    const jabt = mobileJabtInfo(loan.loanId, loan);
    let jabtHtml = '';
    if (jabt) {
      // Copy payload for the share/WhatsApp step: Bill date, product link and
      // resale price, one field per line, in the exact order the user asked for.
      const MON = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
      const bd = parseSheetDate(loan.billDate);
      const billDate = bd
        ? String(bd.getDate()).padStart(2, '0') + '-' + MON[bd.getMonth()] + '-' + bd.getFullYear()
        : (loan.billDate ? String(loan.billDate) : '—');
      const resale = (jabt.resalePrice == null || jabt.resalePrice === '')
        ? '—' : '₹ ' + Number(jabt.resalePrice).toLocaleString('en-IN');
      const copyText = 'Bill date: ' + billDate + '\n'
        + 'Product link: ' + (jabt.link || '—') + '\n'
        + 'Resale price: ' + resale;
      jabtHtml = `
      <div class="divider"></div>
      <div style="display:flex;align-items:center;gap:4px;margin-bottom:8px;text-align:left">
        <span style="font-size:12px;font-weight:500;color:#534AB7">Mobile Jabt Detail</span>
        <button type="button" class="copy-btn" data-copy="${lockHtmlEsc(copyText).replace(/\n/g, '&#10;')}" title="Copy Mobile Jabt detail" aria-label="Copy Mobile Jabt detail">⧉</button>
      </div>
      <div class="kv" style="font-size:12px;text-align:left">
        <span class="kv-l">Date</span><span class="kv-v">${Df(jabt.date)}</span>
        <span class="kv-l">Resale Price</span><span class="kv-v">${Mf(jabt.resalePrice)}</span>
        <span class="kv-l">Recovery Charge</span><span class="kv-v">${Mf(recoveryChargeOf(loan.loanId, loan))}</span>
        <span class="kv-l">Flipkart Link</span><span class="kv-v">${jabt.link ? '<a href="'+jabt.link.replace(/"/g,'&quot;')+'" target="_blank" style="color:#534AB7;word-break:break-all">'+jabt.link+'</a>' : '—'}</span>
      </div>`;
    }
    const newSections = `
      <div class="divider"></div>
      <div style="font-size:12px;font-weight:500;color:#534AB7;margin-bottom:8px;text-align:left">Main Detail</div>
      <div class="kv" style="font-size:12px;text-align:left">${mainRows.map(([l,v])=>`<span class="kv-l">${l}</span><span class="kv-v">${v}</span>`).join('')}</div>
      <div class="divider"></div>
      <div style="font-size:12px;font-weight:500;color:#534AB7;margin-bottom:8px;text-align:left">Customer Detail</div>
      <div class="kv" style="font-size:12px;text-align:left">${cdRows.map(([l,v])=>`<span class="kv-l">${l}</span><span class="kv-v">${v}</span>`).join('')}</div>
      <div class="divider"></div>
      <div style="font-size:12px;font-weight:500;color:#534AB7;margin-bottom:8px;text-align:left">Loan Detail</div>
      <div class="kv" style="font-size:12px;text-align:left">${loanRows.map(([l,v])=>`<span class="kv-l">${l}</span><span class="kv-v">${v}</span>`).join('')}</div>
      ${jabtHtml}
    `;
    const oldExtra = $('ov-detail-extra');
    if (oldExtra) oldExtra.remove();
    const extra = document.createElement('div');
    extra.id = 'ov-detail-extra';
    extra.innerHTML = newSections;
    $('ov-detail-full').parentElement.appendChild(extra);

    $('ov-detail-full').innerHTML = fullRows
      .filter(([label]) => !HIDDEN_LABELS.has(label))
      .map(([label, val]) => `<span class="kv-l">${label}</span><span class="kv-v">${val}</span>`
    ).join('') + custDetailHtml;
  } finally { hideLoader(); }
}

function closeOverviewDetail() {
  $('ov-detail').style.display = 'none';
  if ($('ov-detail-ph')) $('ov-detail-ph').style.display = '';
  S.selectedEmiLoanId = null;
  document.querySelectorAll('#page-all-loans .emi-card').forEach(r => r.classList.remove('selected'));
  if ($('ov-emi-received')) $('ov-emi-received').value = 'true';
}

function toggleOverviewAllCards() {
  S.showOverviewRevised = false;
  S.showOverviewPartials = false;
  S.showOverviewOverdue = false;
  S.showOverviewLoans = false;
  S.showOverviewNewSim = false;
  $('ov-allcards-toggle').style.background = '#534AB7';
  $('ov-allcards-toggle').style.color = '#fff';
  setOverviewToggle($('ov-revised-toggle'),  false, '#D4A017');
  setOverviewToggle($('ov-partials-toggle'), false, '#A32D2D');
  setOverviewToggle($('ov-overdue-toggle'),  false, '#c62828');
  setOverviewToggle($('ov-loans-toggle'),    false, '#0F6E56');
  setOverviewToggle($('ov-newsim-toggle'),   false, '#7B1FA2');
  renderAllOverview($('ov-search') ? $('ov-search').value : '');
}

function toggleOverviewRevised() {
  S.showOverviewRevised = !S.showOverviewRevised;
  S.showOverviewPartials = false;
  S.showOverviewOverdue = false;
  S.showOverviewLoans = false;
  S.showOverviewNewSim = false;
  const active = S.showOverviewRevised;
  const abtn = $('ov-allcards-toggle');
  if (abtn) { abtn.style.background = active ? 'none' : '#534AB7'; abtn.style.color = active ? '#534AB7' : '#fff'; }
  setOverviewToggle($('ov-revised-toggle'),  active, '#D4A017');
  setOverviewToggle($('ov-partials-toggle'), false, '#A32D2D');
  setOverviewToggle($('ov-overdue-toggle'),  false, '#c62828');
  setOverviewToggle($('ov-loans-toggle'),    false, '#0F6E56');
  setOverviewToggle($('ov-newsim-toggle'),   false, '#7B1FA2');
  renderAllOverview($('ov-search') ? $('ov-search').value : '');
}

function toggleOverviewPartials() {
  S.showOverviewPartials = !S.showOverviewPartials;
  S.showOverviewRevised = false;
  S.showOverviewOverdue = false;
  S.showOverviewLoans = false;
  S.showOverviewNewSim = false;
  const active = S.showOverviewPartials;
  const abtn = $('ov-allcards-toggle');
  if (abtn) { abtn.style.background = active ? 'none' : '#534AB7'; abtn.style.color = active ? '#534AB7' : '#fff'; }
  setOverviewToggle($('ov-revised-toggle'),  false, '#D4A017');
  setOverviewToggle($('ov-partials-toggle'), active, '#A32D2D');
  setOverviewToggle($('ov-overdue-toggle'),  false, '#c62828');
  setOverviewToggle($('ov-loans-toggle'),    false, '#0F6E56');
  setOverviewToggle($('ov-newsim-toggle'),   false, '#7B1FA2');
  renderAllOverview($('ov-search') ? $('ov-search').value : '');
}

function toggleOverviewOverdue() {
  S.showOverviewOverdue = !S.showOverviewOverdue;
  S.showOverviewRevised = false;
  S.showOverviewPartials = false;
  S.showOverviewLoans = false;
  S.showOverviewNewSim = false;
  const active = S.showOverviewOverdue;
  const abtn = $('ov-allcards-toggle');
  if (abtn) { abtn.style.background = active ? 'none' : '#534AB7'; abtn.style.color = active ? '#534AB7' : '#fff'; }
  setOverviewToggle($('ov-revised-toggle'),  false, '#D4A017');
  setOverviewToggle($('ov-partials-toggle'), false, '#A32D2D');
  setOverviewToggle($('ov-overdue-toggle'),  active, '#c62828');
  setOverviewToggle($('ov-loans-toggle'),    false, '#0F6E56');
  setOverviewToggle($('ov-newsim-toggle'),   false, '#7B1FA2');
  renderAllOverview($('ov-search') ? $('ov-search').value : '');
}

function toggleOverviewLoans() {
  S.showOverviewLoans = !S.showOverviewLoans;
  S.showOverviewRevised = false;
  S.showOverviewPartials = false;
  S.showOverviewOverdue = false;
  S.showOverviewNewSim = false;
  const active = S.showOverviewLoans;
  const abtn = $('ov-allcards-toggle');
  if (abtn) { abtn.style.background = active ? 'none' : '#534AB7'; abtn.style.color = active ? '#534AB7' : '#fff'; }
  setOverviewToggle($('ov-revised-toggle'),  false, '#D4A017');
  setOverviewToggle($('ov-partials-toggle'), false, '#A32D2D');
  setOverviewToggle($('ov-overdue-toggle'),  false, '#c62828');
  setOverviewToggle($('ov-loans-toggle'),    active, '#0F6E56');
  setOverviewToggle($('ov-newsim-toggle'),   false, '#7B1FA2');
  renderAllOverview($('ov-search') ? $('ov-search').value : '');
}

function toggleOverviewNewSim() {
  S.showOverviewNewSim = !S.showOverviewNewSim;
  S.showOverviewRevised = false;
  S.showOverviewPartials = false;
  S.showOverviewOverdue = false;
  S.showOverviewLoans = false;
  const active = S.showOverviewNewSim;
  const abtn = $('ov-allcards-toggle');
  if (abtn) { abtn.style.background = active ? 'none' : '#534AB7'; abtn.style.color = active ? '#534AB7' : '#fff'; }
  setOverviewToggle($('ov-revised-toggle'),  false, '#D4A017');
  setOverviewToggle($('ov-partials-toggle'), false, '#A32D2D');
  setOverviewToggle($('ov-overdue-toggle'),  false, '#c62828');
  setOverviewToggle($('ov-loans-toggle'),    false, '#0F6E56');
  setOverviewToggle($('ov-newsim-toggle'),   active, '#7B1FA2');
  renderAllOverview($('ov-search') ? $('ov-search').value : '');
}

function renderOverviewLoans() {
  const el = $('ov-loans-view');
  if (!el) return;
  const source = (S.sheetLoans && S.sheetLoans.length) ? S.sheetLoans : [];
  const q = ($('ov-search') ? $('ov-search').value : '').toLowerCase();
  let loans = overviewFilterList(source, q);
  loans = [...loans]; // copy
  loans.sort((a, b) => {
    const da = a.billDate ? new Date(a.billDate) : new Date(0);
    const db = b.billDate ? new Date(b.billDate) : new Date(0);
    return db - da || (a.customerName||'').localeCompare(b.customerName||'');
  });
  if (!loans.length) {
    el.innerHTML = '<div class="emi-col-empty">No loans</div>';
    return;
  }
  let cardHtml = '';
  for (let i = 0; i < loans.length; i++) {
    const l = loans[i];
    const sameDate = i > 0 && l.billDate === loans[i-1].billDate;
    const amtTxt = l.monthlyEmi ? fmtAmt(l.monthlyEmi) : '—';
    const cardIndent = sameDate ? 'margin-left:16px' : '';
    const rightShift = sameDate ? 'margin-left:-16px;' : '';
    // Use the same status ladder as the All grid / New SIM cards so a loan ID
    // wears its current status colour here too (closed, defaulted, overdue...).
    const fill = loanCardFill(l);
    const onDark = fill.tc === '#fff';
    const sub = onDark ? 'rgba(255,255,255,0.75)' : 'rgba(0,0,0,0.6)';
    const pillStyle = fill.bg
      ? (onDark ? 'background:rgba(255,255,255,0.2);color:#fff' : `background:rgba(0,0,0,0.10);color:${fill.tc}`)
      : 'background:#fff;color:#0F6E56';
    const edge = fill.border || '#ddd';
    cardHtml += `<div class="emi-card" data-loanid="${l.loanId}" style="cursor:pointer;background:${fill.bg};border:1px solid ${edge};border-left:3px solid ${edge};margin-bottom:4px;padding:8px 10px;${cardIndent}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;height:14px">
        <span style="font-size:11px;font-weight:500;color:${fill.tc};flex:0 0 auto;white-space:nowrap;line-height:14px">${l.billDate ? fmtDisplayDate(l.billDate) : '—'}</span>
        <div style="display:flex;flex:1;align-items:center;gap:8px;${rightShift}">
          <span style="flex:0 0 172px;line-height:14px;text-align:center"><span style="font-size:10px;font-weight:600;${pillStyle};padding:0 6px;border-radius:8px;white-space:nowrap">${amtTxt}/mo</span></span>
          <span style="font-weight:500;font-size:12px;color:${fill.tc};flex:0 0 auto;line-height:14px">${l.customerName}</span>
          <span style="font-size:11px;color:${sub};text-align:right;flex:1 1 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:14px">${l.model || ''}</span>
        </div>
      </div>
      ${commentRowHtml(l, sub, '420px')}
    </div>`;
  }
  el.innerHTML = `<div style="font-size:12px;color:#888;margin-bottom:0.5rem">${loans.length} loan(s) sorted by bill date ▼</div>
    <div style="overflow-x:auto;overflow-y:hidden"><div style="min-width:max-content">${cardHtml}</div></div>`;
}

// Full-width list of new-number alerts. Each card carries data-loanid, so the
// existing #page-all-loans card click handler opens the same detail panel a
// normal loan card opens. Clicking anywhere on the alert is enough.
function renderNewSimAlerts() {
  const el = $('ov-newsim-view');
  if (!el) return;
  if (!S._fullLoaded) {
    el.innerHTML = '<div class="emi-col-empty" style="color:#534AB7">Loading loan details…</div>';
    return;
  }
  const q = ($('ov-search') ? $('ov-search').value : '').toLowerCase();
  let alerts = newSimAlerts();
  if (q) alerts = alerts.filter(a =>
    a.loan.loanId.toLowerCase().includes(q) ||
    (a.loan.customerName || '').toLowerCase().includes(q) ||
    a.code.toLowerCase().includes(q) ||
    a.number.includes(q));

  if (!alerts.length) {
    el.innerHTML = '<div class="emi-col-empty">No new mobile numbers on defaulted, settled or overdue loans in the last '
      + NEW_SIM_DAYS + ' days.</div>';
    return;
  }

  // Card fill comes from the All-grid ladder, so an alert looks exactly like the
  // same loan's card in the normal columns. The card only carries what the view
  // does not already say: the loan, the new number, and when it was added.
  // "NEW SIM", the customer name (the loan ID already starts with it), the app
  // code, and the overdue/defaulted/settled label are all redundant here — the header
  // names the view, and the fill colour already carries the status.
  const cards = alerts.map(a => {
    const model = a.loan.model || '';
    const fill  = loanCardFill(a.loan);
    const onDark = fill.tc === '#fff';
    const sub   = onDark ? 'rgba(255,255,255,0.75)' : 'rgba(0,0,0,0.6)';
    return `<div class="emi-card new-sim" data-loanid="${a.loan.loanId}" style="cursor:pointer;background:${fill.bg};color:${fill.tc};border-left:3px solid rgba(255,255,255,0.3);border:1px solid ${fill.border};margin-bottom:4px;padding:7px 10px">
      ${revisedBadgeHtml(a.loan)}
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
        <span style="font-size:12px;font-weight:700;color:${fill.tc};white-space:nowrap;line-height:16px">${a.loan.loanId}</span>
        <span style="font-size:11px;color:${sub};white-space:nowrap;line-height:16px">Added: ${fmtDisplayDate(a.addedOn)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:8px;margin-top:3px">
        <span style="font-size:13px;font-weight:600;color:${fill.tc};white-space:nowrap;line-height:16px">${a.number}</span>
        ${model ? `<span style="font-size:11px;color:${sub};white-space:nowrap">${model}</span>` : ''}
      </div>
      ${commentRowHtml(a.loan, sub)}
    </div>`;
  }).join('');

  el.innerHTML = `<div style="font-size:12px;color:#888;margin-bottom:0.5rem">${alerts.length} new number(s) on defaulted/settled/overdue loans in the last ${NEW_SIM_DAYS} days — click one to open that loan.</div>
    <div style="overflow-x:auto;overflow-y:hidden"><div style="min-width:max-content">${cards}</div></div>`;
}

function checkOverviewEmiDiff() {
  const loanId = S.selectedEmiLoanId; if (!loanId) return;
  let loan = (S.sheetLoans && S.sheetLoans.find(l => l.loanId === loanId)) || S.loans.find(l => l.loanId === loanId);
  if (!loan) return;
  const stdEmi  = loan.monthlyEmi || loan?.data?.monthlyEmi || 0;
  const raw     = $('ov-emi-amt') ? $('ov-emi-amt').value : '';
  if (raw === '') return;
  const got     = parseFloat(raw) || 0;
  // The amount actually logged is what is left after a Mobile Jabt recovery
  // charge, so the "differs from standard EMI" rule must compare that figure —
  // otherwise a resale settlement that nets out exactly to the EMI would still
  // demand a reason.
  const recovery = pendingRecoveryDeduction(loanId, loan);
  const net  = Math.max(0, got - recovery);
  const diff = net - stdEmi;
  const hintEl = $('ov-emi-recovery-hint');
  if (hintEl) {
    if (recovery > 0) {
      hintEl.style.display = 'block';
      hintEl.textContent = 'Recovery charge ' + fmtAmt(recovery) + ' will be deducted: ' +
        fmtAmt(got) + ' → ' + fmtAmt(net) + ' logged as EMI ' + ((loan.numReceivedEmi || 0) + 1) + '.';
    } else {
      hintEl.style.display = 'none';
      hintEl.textContent = '';
    }
  }
  if (Math.abs(diff) > 1) {
    $('ov-emi-reason-wrap').style.display = 'block';
    $('ov-emi-diff-warn').style.display   = 'block';
    $('ov-emi-diff-msg').textContent = `Differs from standard EMI ${fmtAmt(stdEmi)} by ${diff > 0 ? '+' : '−'}${fmtAmt(Math.abs(diff))}. Please select a reason.`;
    checkOverviewEmiReason();
  } else {
    $('ov-emi-reason-wrap').style.display = 'none';
    $('ov-emi-diff-warn').style.display   = 'none';
    const mw = $('ov-emi-multi-wrap'); if (mw) mw.style.display = 'none';
  }
}

function checkOverviewEmiReason() {
  const isMulti = ($('ov-emi-reason') ? $('ov-emi-reason').value : '') === 'Multiple EMI Payment';
  const wrap = $('ov-emi-multi-wrap');
  if (!wrap) return;
  wrap.style.display = isMulti ? 'block' : 'none';
  if (isMulti) {
    const loanId = S.selectedEmiLoanId;
    let loan = null;
    if (loanId) loan = (S.sheetLoans && S.sheetLoans.find(l => l.loanId === loanId)) || S.loans.find(l => l.loanId === loanId);
    const remaining = loan ? (loan.emiDuration || 0) - (loan.numReceivedEmi || 0) : 0;
    const hint = $('ov-emi-multi-hint');
    if (hint) hint.textContent = 'EMIs remaining for this loan: ' + Math.max(0, remaining) + '. Minimum 2.';
  }
}

async function submitOverviewEmi() {
  if (S.cu.role !== 'admin' && !S.cu.perms.submit) { showAlert('Permission denied. You do not have submit for approval access.', 'e'); return; }
  const loanId = S.selectedEmiLoanId;
  if (!loanId) { showAlert('Please select a loan first.', 'e'); return; }
  let loan = S.sheetLoans && S.sheetLoans.find(l => l.loanId === loanId);
  if (!loan) loan = (() => { const l = S.loans.find(l => l.loanId === loanId); return l ? { ...l.data, status:'Active', slots:l.emis||[], numReceivedEmi: (l.emis||[]).length } : null; })();
  if (!loan) { showAlert('Loan data not found.', 'e'); return; }
  const nextNum = (loan.numReceivedEmi || 0) + 1;
  if (nextNum > (loan.emiDuration || 0)) { showAlert('All EMIs already collected for this loan.', 'e'); return; }
  const amtRaw = $('ov-emi-amt') ? $('ov-emi-amt').value : '';
  let amt      = parseFloat(amtRaw);
  const date = $('ov-emi-date') ? $('ov-emi-date').value : '';
  if (amtRaw === '' || isNaN(amt) || !date) { showAlert('Please enter amount and payment date.', 'e'); return; }

  // Mobile Jabt resale: the recovery charge is money already paid out when the
  // device was collected, so it comes off the proceeds before the receipt is
  // logged. Confirm the arithmetic here — everything downstream (reason check,
  // partial logic, the saved row) then sees only the net amount.
  const recovery = pendingRecoveryDeduction(loanId, loan);
  const grossAmt = amt;
  if (recovery > 0) {
    if (amt <= recovery) {
      showAlert('The amount entered (' + fmtAmt(amt) + ') must be greater than the recovery charge (' + fmtAmt(recovery) + ').', 'e');
      return;
    }
    amt = Math.round((grossAmt - recovery) * 100) / 100;
    if (!await appConfirm('Mobile Jabt resale — recovery charge\n\n' +
        'Amount entered: ' + fmtAmt(grossAmt) + '\n' +
        'Recovery charge: −' + fmtAmt(recovery) + '\n' +
        'EMI to be logged: ' + fmtAmt(amt) + '\n\nContinue?',
        { title: 'Confirm recovery charge', ok: 'Continue' })) return;
  }

  // Warn if scheduled date is far in the future
  if (loan.emiStartDate) {
    const parts = String(loan.emiStartDate).match(/(\d{1,2})[\-\/](\w{3})[\-\/](\d{2,4})/);
    if (parts) {
      const months = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
      const sd = new Date(parseInt(parts[3])<100?2000+parseInt(parts[3]):parseInt(parts[3]), months[parts[2].toLowerCase()], parseInt(parts[1]));
      sd.setMonth(sd.getMonth() + (nextNum - 1));
      const td = new Date(); td.setHours(0,0,0,0);
      const diff = Math.round((sd - td) / (1000*60*60*24));
      if (diff > 10) {
        if (!await appConfirm('Scheduled date for EMI ' + nextNum + ' is ' + diff + ' days from now. Are you sure?',
          { title: 'Check scheduled date', ok: 'Continue' })) return;
      }
    }
  }

  const extraRcv = loan.extraEmiReceived || 0;
  const stdEmi   = loan.monthlyEmi || 0;
  const expected = Math.max(0, stdEmi - extraRcv);
  let reason = $('ov-emi-reason') ? $('ov-emi-reason').value : '';
  let multiCount = 0;
  if (reason === 'Multiple EMI Payment') {
    multiCount = parseInt(($('ov-emi-multi-count')||{}).value) || 0;
    const remaining = (loan.emiDuration || 0) - (loan.numReceivedEmi || 0);
    if (multiCount < 2) { showAlert('Please enter how many EMIs this amount covers (minimum 2).', 'e'); return; }
    if (multiCount > remaining) { showAlert('This loan has only ' + remaining + ' EMI(s) remaining.', 'e'); return; }
    if (Math.abs(amt - stdEmi * multiCount) > 1) {
      if (!await appConfirm(fmtAmt(amt) + ' will be split as ' + fmtAmt(stdEmi) + ' per EMI across ' + multiCount + ' EMIs. Continue?',
        { title: 'Confirm EMI split', ok: 'Continue' })) return;
    }
    reason = 'Multiple EMI Payment (' + multiCount + ')';
  } else if (Math.abs(amt - stdEmi) > 1 && !reason) {
    showAlert('Please select a reason for the amount difference.', 'e'); return;
  }

  // Soft guard: a partial receipt may already be approved for this EMI. If this
  // entry would take the total past the standard EMI, confirm before the
  // server aggregates it into an overpayment.
  const alreadyApproved = partialsForEmi(loanId, nextNum).approvedTotal || 0;
  if (multiCount === 0 && stdEmi > 0 && alreadyApproved > 0
      && alreadyApproved + amt > stdEmi + 1) {
    const total = alreadyApproved + amt;
    if (!await appConfirm(fmtAmt(alreadyApproved) + ' is already received for EMI ' + nextNum +
        '. Adding ' + fmtAmt(amt) + ' would total ' + fmtAmt(total) +
        ' against a standard EMI of ' + fmtAmt(stdEmi) + '. Continue?',
        { title: 'Check for overpayment', ok: 'Continue' })) return;
  }
  const numReceived = loan.numReceivedEmi || 0;
  const emiNum       = numReceived + 1;
  const emiStartDate = loan.emiStartDate || '';
  let scheduledDate  = '';
  if (emiStartDate) {
    const parts = String(emiStartDate).match(/(\d{1,2})[\-\/](\w{3})[\-\/](\d{2,4})/);
    if (parts) {
      const months = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
      const mon = months[parts[2].toLowerCase()];
      let yr = parseInt(parts[3]); if (yr<100) yr += yr<50?2000:1900;
      const sd = new Date(yr, mon, parseInt(parts[1]));
      sd.setMonth(sd.getMonth() + (emiNum - 1));
      scheduledDate = fmtSheetDate_(sd);
    }
  }
  // A receipt that leaves the EMI short of its standard amount is a partial:
  // it must not mark the EMI as fully submitted, otherwise the next receipt
  // for the same EMI would be blocked.
  const ledgerForEmi = partialsForEmi(loanId, emiNum);
  const isPartialSubmit = multiCount === 0 && stdEmi > 0
    && (ledgerForEmi.total + amt) < stdEmi - 1;

  const receivedVal = $('ov-emi-received') ? $('ov-emi-received').value !== 'false' : true;
  const d = {
    loanId,
    customerName:   loan.customerName || '',
    model:          loan.model || '',
    emiNum,
    amount:         amt, expectedAmount: stdEmi, misc: amt - stdEmi,
    date, scheduledDate, emiStartDate,
    received: receivedVal,
    mode: $('ov-emi-mode') ? $('ov-emi-mode').value : 'Cash',
    reason: reason,
    miscType: reason,
    notes: (() => {
      const base = $('ov-emi-notes') ? String($('ov-emi-notes').value || '').trim() : '';
      if (!(recovery > 0)) return base;
      const note = recoveryNoteText(grossAmt, recovery);
      return base ? base + ' | ' + note : note;
    })(),
    akShare:  Math.round((loan.akShare  || 0) * 100),
    aksShare: Math.round((loan.aksShare || 0) * 100),
  };
  const emiItem = { id: nextPid(), type: 'emi', data: d, submittedBy: S.cu.id, submittedAt: new Date().toISOString(), status: 'pending', note: '' };
  showAlert('Submitting…', 'w');
  showLoader();
  try {
    if (S.sheetsUrl) {
      // Include amount + date so a second partial receipt for the same EMI is
      // allowed, while an identical double-click is still blocked.
      const r = await runAction(
        actionKey('saveEmi', loanId, emiNum, amt, date),
        {action:'saveEmi', item:emiItem});
      if (r.outcome === 'blocked') {
        showAlert(r.message, 'e');
      } else if (r.outcome === 'unconfirmed') {
        showAlert("Couldn't confirm the submission — it may still have saved. Refresh the page to check.", 'w');
      } else if (r.outcome === 'done') {
        // Partial receipts deliberately do NOT mark the EMI as submitted — a
        // second partial can be added until the total reaches the standard EMI.
        if (!isPartialSubmit) {
          S._submittedEmis[loanId + '_' + emiNum] = true;
          if (multiCount > 0) {
            for (let i = 1; i < multiCount; i++) S._submittedEmis[loanId + '_' + (emiNum + i)] = true;
          }
        }
        // Server confirmed — add our own submission locally, no extra round-trip.
        S.pending.push(emiItem);
        cacheState();
        refreshNav();
        rerenderActiveTab();
        showAlert(recovery > 0
          ? 'EMI payment submitted for approval: ' + fmtAmt(amt) + ' logged (recovery charge ' + fmtAmt(recovery) + ' deducted from ' + fmtAmt(grossAmt) + ').'
          : 'EMI payment submitted for approval.');
        // Revised date syncs quietly in the background (recorded locally on success).
        const revDt = $('ov-emi-next-revised-date');
        const revVal = revDt ? revDt.value : '';
        if (revVal && emiNum < (loan.emiDuration || 0)) {
          const nextNum2 = emiNum + 1;
          const nextAmt = loan.monthlyEmi || 0;
          runAction(actionKey('setRevisedDate', loanId, nextNum2),
            { action: 'setRevisedDate', loanId, emiNum: nextNum2, revisedDate: revVal, amount: nextAmt || 0, note: '' })
            .then(revRes => {
              if (revRes.outcome === 'done') {
                noteLocalRevisedDate(loanId, nextNum2, ymdToSheetDate(revVal), nextAmt || 0, '');
                rerenderActiveTab();
              }
            })
            .catch(() => {});
        }
      } else {
        showAlert('Submission failed: ' + ((r.res && r.res.error) || 'Unknown error'), 'e');
      }
      // The panel closes only on success. On blocked/unconfirmed/failed it stays
      // up with Submit for approval enabled, so the user can correct and retry
      // instead of finding the form (and the button) gone.
      if (r.outcome === 'done') closeOverviewDetail();
    }
  } finally { hideLoader(); }
}

function clearOverviewRevisedDateField() {
  const dt = $('ov-emi-next-revised-date');
  if (dt) dt.value = '';
}

window.__ovToggle = function(label) {
  _ovViewCollapsed[label] = !_ovViewCollapsed[label];
  renderOverviewRevised();
};

function renderOverviewRevised() {
  const el = $('ov-revised-view');
  if (!el) return;
  const q = (($('ov-search') ? $('ov-search').value : '') || '').toLowerCase();
  const source = (S.sheetLoans && S.sheetLoans.length) ? S.sheetLoans : [];
  const filtered = overviewFilterList(source, q);
  const today = new Date(); today.setHours(0,0,0,0);
  const hasRevDates = filtered.filter(l => {
    // Revised dates (including Mobile Jabt) are irrelevant once a loan is
    // closed or defaulted — leave it out of this filter entirely.
    if (isTerminalLoan(l)) return false;
    const revs = S.revisedDates.filter(rd => rd.loanId === l.loanId);
    return revs.some(rd => {
      if (rd.note === 'Mobile Jabt') return true;
      const slot = (l.slots || []).find(s => s.num === rd.emiNum);
      return !slot || !slot.received;
    });
  });
  const upcoming = [], overdue = [], mobileJabt = [];
  hasRevDates.forEach(l => {
    const hasJabt = S.revisedDates.some(rd => rd.loanId === l.loanId && rd.note === 'Mobile Jabt');
    if (hasJabt) { mobileJabt.push(l); return; }
    const dates = S.revisedDates.filter(rd => rd.loanId === l.loanId && rd.revisedDate);
    const latest = dates.length ? parseSheetDate(dates[dates.length-1].revisedDate) : null;
    if (!latest) { upcoming.push(l); return; }
    if (latest >= today) upcoming.push(l); else overdue.push(l);
  });
  // Resolution is the bottom-most appended row (last in sheet order), not the max date.
  const getLastRev = (lid) => { const d = S.revisedDates.filter(rd => rd.loanId === lid && rd.revisedDate); return d.length ? parseSheetDate(d[d.length-1].revisedDate) : null; };
  overdue.sort((a, b) => { const da = getLastRev(a.loanId), db = getLastRev(b.loanId); if (!da && !db) return 0; if (!da) return 1; if (!db) return -1; return db - da; });
  upcoming.sort((a, b) => {
    const da = getLastRev(a.loanId), db = getLastRev(b.loanId);
    if (da && db && da - db !== 0) return da - db;
    if (!da && db) return -1; if (da && !db) return 1;
    const aa = a.nextEmiDate ? parseSheetDate(a.nextEmiDate) : null, bb = b.nextEmiDate ? parseSheetDate(b.nextEmiDate) : null;
    if (aa && bb && bb - aa !== 0) return bb - aa;
    if (!aa && bb) return 1; if (aa && !bb) return -1;
    return (a.customerName||'').localeCompare(b.customerName||'');
  });
  function sectionHtml(label, key, color, bg, icon, items) {
    const collapsed = _ovViewCollapsed[key];
    return `<div class="card" style="margin-bottom:0.5rem;padding:0;overflow:hidden">
      <div onclick="window.__ovToggle('${key}')" style="display:flex;align-items:center;gap:8px;padding:10px 12px;cursor:pointer;background:${bg};user-select:none">
        <span style="font-size:14px">${collapsed ? '\u25B6' : '\u25BC'}</span>
        <span style="font-size:12px;font-weight:600;color:${color}">${icon} ${label}</span>
        <span style="font-size:11px;color:#888;margin-left:auto">${items.length}</span>
      </div>
      ${collapsed ? '' : `<div style="padding:6px">${items.map(l => overviewCard(l, label==='Revised (Overdue)'?'overdue':'upcoming')).join('')}</div>`}
    </div>`;
  }
  el.innerHTML = `<div style="font-size:12px;color:#888;margin-bottom:0.5rem">${hasRevDates.length} loan(s) with revised dates</div>`
    + sectionHtml('Revised (Overdue)', 'overdue', '#c62828', '#ffebee', '\uD83D\uDD34', overdue)
    + sectionHtml('Revised (Scheduled)', 'scheduled', '#2e7d32', '#e8f5e9', '\uD83D\uDFE2', upcoming)
    + (mobileJabt.length ? sectionHtml('Mobile Jabt', 'mobile-jabt', '#000', '#f5f5f5', '\uD83D\uDCF1', mobileJabt) : '');
}

function renderOverviewPartials() {
  const el = $('ov-partials-view');
  if (!el) return;
  const q = (($('ov-search') ? $('ov-search').value : '') || '').toLowerCase();
  const pts = S.approvedPartials || [];
  const partialLoanIds = new Set(pts.map(p => p.loanId));
  const source = (S.sheetLoans && S.sheetLoans.length) ? S.sheetLoans : [];
  let loans = source.filter(l => partialLoanIds.has(l.loanId));
  loans = overviewFilterList(loans, q);
  if (!loans.length) {
    el.innerHTML = '<div class="emi-col-empty">No loans with partial payments</div>';
    return;
  }
  el.innerHTML = `<div style="font-size:12px;color:#888;margin-bottom:0.5rem">${loans.length} loan(s) with partial payments</div>
    <div style="display:flex;flex-direction:column;gap:6px">${loans.map(l => overviewCard(l, l.isDefaulted ? 'defaulted' : (l.isSettled||l.status==='Settled') ? 'settled' : (l.emiCompleted||l.status==='Closed') ? 'closed' : 'upcoming')).join('')}</div>`;
}

const _ovOverdueCollapsed = {};
window.__ovOverdueToggle = function(key) {
  _ovOverdueCollapsed[key] = !_ovOverdueCollapsed[key];
  renderOverviewOverdue();
};

// Loan IDs are "<customer prefix>/<n>". Count the IDs each customer has across
// every loan (not just the overdue/search subset), so the tag beside a name can
// show how many of that customer's IDs came before this one and how many there
// are in total. IDs without a numeric suffix fall back to their sheet order.
function customerLoanIdCounts(loans) {
  const groups = new Map();
  (loans || []).forEach(l => {
    const id = String(l.loanId || '');
    const slash = id.indexOf('/');
    const key = (slash > -1 ? id.slice(0, slash) : String(l.customerName || id)).toUpperCase();
    if (!key) return;
    if (!groups.has(key)) groups.set(key, new Map());
    const suffix = slash > -1 ? parseInt(id.slice(slash + 1), 10) : NaN;
    if (!groups.get(key).has(id)) groups.get(key).set(id, Number.isFinite(suffix) ? suffix : NaN);
  });
  const stats = new Map();
  groups.forEach(byId => {
    const entries = [...byId.entries()].sort((a, b) => {
      const an = Number.isFinite(a[1]), bn = Number.isFinite(b[1]);
      if (an && bn && a[1] !== b[1]) return a[1] - b[1];
      return a[0].localeCompare(b[0]);
    });
    entries.forEach(([id, num], idx) => {
      const before = Number.isFinite(num)
        ? entries.filter(e => Number.isFinite(e[1]) && e[1] < num).length
        : idx;
      stats.set(id, { before: before, total: entries.length });
    });
  });
  return stats;
}

function renderOverviewOverdue() {
  const el = $('ov-overdue-view');
  if (!el) return;
  const source = (S.sheetLoans && S.sheetLoans.length) ? S.sheetLoans : [];
  const q = ($('ov-search') ? $('ov-search').value : '').toLowerCase();
  const hasSearchOrCustomerFilter = !!(_ovCustomerFilterKey || q);
  const loanCounts = customerLoanIdCounts(source);
  // Fixed column widths shared by every card: the badge text and customer name
  // both move left when these shrink, while their columns stay aligned across
  // all indentation levels.
  const revBadgeWidth = 130;
  const idTagWidth = 42;
  const today = new Date(); today.setHours(0,0,0,0);
  const overdue = source.filter(l => {
    if (!overviewFilterAllows(l, q)) return false;
    if (l.isDefaulted || l.isSettled || l.status === 'Defaulted' || l.status === 'Settled'
        || l.emiCompleted || l.status === 'Closed') return false;
    if (!l.nextEmiDate) return false;
    const due = new Date(l.nextEmiDate); due.setHours(0,0,0,0);
    return due < today;
  });
  if (!overdue.length) {
    el.innerHTML = hasSearchOrCustomerFilter
      ? '<div class="emi-col-empty">No overdue loans match your search</div>'
      : '<div class="emi-col-empty">All clear ✓</div>';
    return;
  }
  const less30 = [], over30 = [], over90 = [];
  overdue.forEach(l => {
    const due = new Date(l.nextEmiDate); due.setHours(0,0,0,0);
    const days = Math.round((today - due) / 86400000);
    if (days > 90) over90.push(l);
    else if (days > 30) over30.push(l);
    else less30.push(l);
  });
  const sortSection = arr => arr.sort((a, b) => {
    const da = new Date(a.nextEmiDate||0), db = new Date(b.nextEmiDate||0);
    if (db - da) return db - da;
    // Newest due date first, then Locking App alphabetically. Customer and
    // loan ID are only tie-breakers inside the same date + app group.
    return String(a.lockingApp||'').trim().localeCompare(String(b.lockingApp||'').trim())
      || (a.customerName||'').localeCompare(b.customerName||'')
      || String(a.loanId||'').localeCompare(String(b.loanId||''));
  });
  sortSection(less30); sortSection(over30); sortSection(over90);

  function sectionHtml(label, key, color, bg, icon, items) {
    const collapsed = _ovOverdueCollapsed[key];
    // Two-level grouping: due date first, Locking App within it. The due date
    // itself is printed only on the first card of each date group.
    let cardHtml = '';
    for (let i = 0; i < items.length; i++) {
      const l = items[i];
      const prev = i > 0 ? items[i-1] : null;
      const sameDate = !!prev && l.nextEmiDate === prev.nextEmiDate;
      const sameLock = sameDate && String(l.lockingApp||'').trim().toLowerCase() === String(prev.lockingApp||'').trim().toLowerCase();
      // First loan of a due-date group sits at 0, first loan of a Locking App
      // group at 16px, and any further loans of that group at 32px.
      const indentPx = !sameDate ? 0 : sameLock ? 32 : 16;
      const nextEmi = (l.numReceivedEmi || 0) + 1;
      const jabtRecord = (S.revisedDates||[]).find(rd => rd.loanId === l.loanId && rd.note === 'Mobile Jabt');
      let revBadge;
      if (jabtRecord) {
        revBadge = `<span style="flex:0 0 ${revBadgeWidth}px;margin-left:-6px;line-height:14px;text-align:center"><span style="font-size:10px;font-weight:600;color:${color};background:#fff;padding:0 6px;border-radius:8px;white-space:nowrap">Mobile Jabt</span></span>`;
      } else {
        const revDates = (S.revisedDates||[]).filter(rd => rd.loanId === l.loanId && rd.emiNum === nextEmi && rd.revisedDate);
        const revDateStr = revDates.length ? fmtDisplayDate(revDates[revDates.length-1].revisedDate) : '';
        const revPassed = revDates.length && parseSheetDate(revDates[revDates.length-1].revisedDate) < today;
        revBadge = revDateStr
          ? `<span style="flex:0 0 ${revBadgeWidth}px;margin-left:-6px;line-height:14px;text-align:center"><span style="font-size:10px;font-weight:600;color:${color};background:#fff;padding:0 6px;border-radius:8px;white-space:nowrap">${revPassed ? '❌ ' : ''}Rev: ${revDateStr}</span></span>`
          : `<span style="flex:0 0 ${revBadgeWidth}px;margin-left:-6px;line-height:14px"></span>`;
      }
      const cardIndent = indentPx ? `margin-left:${indentPx}px` : '';
      const rightShift = indentPx ? `margin-left:-${indentPx}px;` : '';
      // Fixed-width date / count slots keep Revised Date and customer name in
      // the same column on every card, whatever the indentation or digit count.
      const idStats = loanCounts.get(l.loanId) || { before: 0, total: 0 };
      const idTag = `<span style="font-size:11px;font-weight:600;color:rgba(255,255,255,0.85);flex:0 0 ${idTagWidth}px;text-align:right;line-height:14px;white-space:nowrap;margin-left:-4px;margin-right:-4px">(${idStats.before},${idStats.total})</span>`;
      // One 12px line: customer name | bill date | Locking App | device name.
      // Customer name and Locking App are bold; bill date and device name are
      // not. `  |  ` is a flex gap either side of the pipe. An empty value
      // takes its separator with it, so no dangling pipes are left behind.
      const cell = (t, weight, colour) => `<span style="font-size:12px;font-weight:${weight};color:${colour};flex:0 0 auto;line-height:14px;white-space:nowrap">${t}</span>`;
      const pipe = '<span style="font-size:12px;color:rgba(255,255,255,0.4);flex:0 0 auto;line-height:14px">|</span>';
      const lockTxt = String(l.lockingApp || '').trim();
      const lead = [];
      if (l.billDate) lead.push(cell(fmtDisplayDate(l.billDate), 400, 'rgba(255,255,255,0.75)'));
      if (lockTxt)    lead.push(cell(lockTxt, 700, '#fff'));
      const leadHtml = lead.join(pipe);
      const modelTxt = l.model || '';
      const sepAfterName   = (leadHtml && l.customerName) ? pipe : '';
      const sepBeforeModel = (leadHtml && modelTxt) ? pipe : '';
      cardHtml += `<div class="emi-card overdue" data-loanid="${l.loanId}" style="cursor:pointer;background:${color};border-left:3px solid rgba(255,255,255,0.3);border:1px solid ${color};margin-bottom:4px;padding:8px 10px;${cardIndent}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:4px;height:14px">
          <span style="font-size:11px;font-weight:500;color:#fff;flex:0 0 68px;white-space:nowrap;line-height:14px">${sameDate ? '' : (l.nextEmiDate ? fmtDisplayDate(l.nextEmiDate) : '—')}</span>
          <div style="display:flex;flex:1;align-items:center;gap:8px;${rightShift}">
            ${revBadge}
            ${idTag}
            <span style="font-weight:700;font-size:12px;color:#fff;flex:0 0 auto;line-height:14px">${l.customerName}</span>${sepAfterName}${leadHtml}${sepBeforeModel}
            <span style="font-size:12px;font-weight:400;color:rgba(255,255,255,0.75);text-align:left;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:14px">${modelTxt}</span>
          </div>
        </div>
        ${commentRowHtml(l, 'rgba(255,255,255,0.75)')}
      </div>`;
    }
    return `<div class="card" style="margin-bottom:0.5rem;padding:0;overflow-x:auto;overflow-y:hidden">
      <div onclick="window.__ovOverdueToggle('${key}')" style="display:flex;align-items:center;gap:8px;padding:10px 12px;cursor:pointer;background:${bg};user-select:none">
        <span style="font-size:14px">${collapsed ? '\u25B6' : '\u25BC'}</span>
        <span style="font-size:12px;font-weight:600;color:${color}">${icon} ${label}</span>
        <span style="font-size:11px;color:#888;margin-left:auto">${items.length}</span>
      </div>
      ${collapsed ? '' : `<div style="padding:6px;min-width:max-content">${cardHtml}</div>`}
    </div>`;
  }
  el.innerHTML = `<div style="font-size:12px;color:#888;margin-bottom:0.5rem">${overdue.length} overdue loan(s)</div>`
    + sectionHtml('Less than 30 days', 'less30', '#dd7e6b', '#fdf0ed', '\uD83D\uDD34', less30)
    + sectionHtml('30+ days', 'over30', '#980000', '#fcebeb', '\uD83D\uDD34', over30)
    + sectionHtml('90+ days', 'over90', '#5C0000', '#f0f0f0', '\uD83D\uDD34', over90);
}

function openMobileJabtForm() {
  const loanId = S.selectedEmiLoanId;
  if (!loanId) return;
  const existing = mobileJabtInfo(loanId);
  const dateEl  = $('jabt-date');
  const priceEl = $('jabt-resale-price');
  const linkEl  = $('jabt-flipkart-link');
  const recEl   = $('jabt-recovery-charge');
  // Re-marking keeps the date already on the Jabt row; a fresh mark defaults
  // to today.
  const prevRow = mobileJabtRow(loanId);
  if (dateEl) dateEl.value = (prevRow && sheetDateToYmd(prevRow.revisedDate)) || sheetDateToYmd(new Date());
  if (priceEl) priceEl.value = existing && existing.resalePrice ? existing.resalePrice : '';
  if (linkEl)  linkEl.value  = existing ? existing.link : '';
  // Default 0 — the field is explicit so a blank is never ambiguous.
  if (recEl) recEl.value = recoveryChargeOf(loanId) || 0;
  const modal = $('mobile-jabt-modal');
  if (modal) modal.style.display = 'flex';
  setTimeout(() => { if (priceEl) priceEl.focus(); }, 0);
}

function closeMobileJabtForm() {
  const modal = $('mobile-jabt-modal');
  if (modal) modal.style.display = 'none';
}

async function submitMobileJabt() {
  const loanId = S.selectedEmiLoanId;
  if (!loanId) return;
  const dateEl  = $('jabt-date');
  const priceEl = $('jabt-resale-price');
  const linkEl  = $('jabt-flipkart-link');
  const recEl   = $('jabt-recovery-charge');
  const date = dateEl ? String(dateEl.value || '').trim() : '';
  const priceRaw = priceEl ? String(priceEl.value || '').trim() : '';
  const resalePrice = parseFloat(priceRaw);
  const recRaw = recEl ? String(recEl.value || '').trim() : '';
  const recoveryCharge = recRaw === '' ? 0 : parseFloat(recRaw);
  let flipkartLink = linkEl ? String(linkEl.value || '').trim() : '';
  if (!date) {
    showAlert('Select the date.', 'e');
    if (dateEl) dateEl.focus();
    return;
  }
  if (priceRaw === '' || isNaN(resalePrice) || resalePrice < 0) {
    showAlert('Enter the resale price.', 'e');
    if (priceEl) priceEl.focus();
    return;
  }
  if (isNaN(recoveryCharge) || recoveryCharge < 0) {
    showAlert('Recovery charge must be 0 or more.', 'e');
    if (recEl) recEl.focus();
    return;
  }
  if (recoveryCharge > resalePrice && !await appConfirm(
      'Recovery charge ' + fmtAmt(recoveryCharge) + ' is higher than the resale price ' +
      fmtAmt(resalePrice) + '. The net EMI will be lower than the recovery charge. Continue?',
      { title: 'Check recovery charge', ok: 'Continue' })) return;
  if (!flipkartLink) {
    showAlert('Enter the Flipkart link.', 'e');
    if (linkEl) linkEl.focus();
    return;
  }
  if (!/^https?:\/\//i.test(flipkartLink)) flipkartLink = 'https://' + flipkartLink;
  if (!await appConfirm('Confirm marking this loan as Mobile Jabt (device seized, no further action)?',
    { title: 'Mobile Jabt', ok: 'Mark as Mobile Jabt', danger: true })) return;
  closeMobileJabtForm();
  closeRevisedDateForm();
  showLoader();
  try {
    // Revised_Date (column C) carries the date, EMI_Num (column B) the Flipkart
    // link, Amount (column D) the resale price and Recovery_Charge (column G)
    // the amount paid to the customer when the device was collected.
    const res = await gasPost({ action: 'setRevisedDate', loanId, emiNum: flipkartLink, revisedDate: date, amount: resalePrice, note: 'Mobile Jabt', recoveryCharge: recoveryCharge });
    if (res.ok) {
      // Lean {ok:true} — record it locally instead of reading the sheet back:
      // no follow-up GET, and no detail re-read either (a write is never
      // followed by a read).
      noteLocalRevisedDate(loanId, flipkartLink, ymdToSheetDate(date), resalePrice, 'Mobile Jabt', recoveryCharge);
      rerenderActiveTab();
      renderApprovals($('appr-search') ? $('appr-search').value : '');
      showAlert('Loan marked as Mobile Jabt.' + (recoveryCharge > 0 ? ' Recovery charge ' + fmtAmt(recoveryCharge) + ' saved.' : ''));
    } else {
      showWriteFailure(res, 'The Mobile Jabt mark');
    }
  } finally { hideLoader(); }
}


