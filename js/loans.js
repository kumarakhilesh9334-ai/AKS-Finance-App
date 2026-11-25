// ── LOANS ─────────────────────────────────────────────────────────────────

// ── RATE() — mirrors Excel/Sheets RATE(nper, pmt, pv)*12 ─────────────────
// nper=duration, pmt=monthlyEmi, pv=-financeAmount (device-down+applock)
function computeRATE(nper, pmt, pv) {
  if (!nper || !pmt || !pv) return 0;
  let rate = 0.01;
  for (let i = 0; i < 300; i++) {
    const pow    = Math.pow(1 + rate, nper);
    const f      = pv * pow + pmt * (pow - 1) / rate;
    const fPrime = pv * nper * Math.pow(1 + rate, nper - 1)
                 + pmt * (nper * rate * Math.pow(1 + rate, nper - 1) - (pow - 1)) / (rate * rate);
    if (!fPrime) break;
    const delta = f / fPrime;
    rate -= delta;
    if (Math.abs(delta) < 1e-12) break;
  }
  return (isNaN(rate) || !isFinite(rate) || rate < 0) ? 0 : rate;
}

// ── Page init ─────────────────────────────────────────────────────────────
function initNewLoanPage() {
  const today = new Date().toISOString().split('T')[0];
  $('f-billdate').value    = today;
  $('f-pfee').value        = 399;
  $('f-monthly-emi').value = '';
  $('f-int').value         = '';
  $('f-akshare').value     = '0';
  $('f-applock').value     = 299;
  $('calc-preview').style.display         = 'none';
  $('customer-loans-panel').style.display  = 'none';
  $('idnum-dropdown').style.display        = 'none';
  $('guarantor-dropdown').style.display    = 'none';
  $('emistart-err').style.display          = 'none';
  $('f-lockapp').selectedIndex    = 0;
  $('f-lockapp-other').value      = '';
  $('f-lockappcode').value        = '';
  updateLockAppVisibility();
}

// ── Locking App (Mobile only) ─────────────────────────────────────────────
// App lock charge and the Lock App Code belong to a locked phone and mean
// nothing for a TV or a fridge, so they follow the same Mobile-only rule the
// Locking App select already had.
function updateLockAppVisibility() {
  const isMobile = $('f-dtype').value === 'Mobile';
  const block = $('mobile-only-block');
  if (block) block.style.display = isMobile ? '' : 'none';
  $('applock-wrap').style.display       = isMobile ? '' : 'none';
  $('lockapp-wrap').style.display       = isMobile ? '' : 'none';
  $('lockappcode-wrap').style.display   = isMobile ? '' : 'none';
  $('lockapp-other-wrap').style.display =
    (isMobile && $('f-lockapp').value === 'Other') ? '' : 'none';
}

function onLockAppChange() {
  $('lockapp-other-wrap').style.display =
    ($('f-lockapp').value === 'Other') ? '' : 'none';
}

// ── Aadhaar/PAN autocomplete ──────────────────────────────────────────────
function onIdNumInput() {
  const q  = v('f-idnum').toLowerCase().replace(/\s/g, '');
  const dd = $('idnum-dropdown');
  if (q.length < 4) { dd.style.display = 'none'; return; }
  const seen = {};
  (S.sheetLoans || []).forEach(l => {
    const id = (l.aadhaarPan || '').toLowerCase().replace(/\s/g, '');
    if (id.includes(q) && !seen[id]) seen[id] = l;
  });
  const matches = Object.values(seen).slice(0, 6);
  if (!matches.length) { dd.style.display = 'none'; return; }
  dd.innerHTML = matches.map(l =>
    `<div class="idnum-option" onclick="selectCustomer('${l.aadhaarPan.replace(/'/g,"\\'")}')">
      <span style="font-weight:500">${l.customerName}</span>
      <span style="color:#888;font-size:11px;margin-left:8px">${l.aadhaarPan}</span>
    </div>`
  ).join('');
  dd.style.display = 'block';
}

function selectCustomer(aadhaarPan) {
  $('idnum-dropdown').style.display = 'none';
  $('f-idnum').value = aadhaarPan;
  const all = (S.sheetLoans || []).filter(l =>
    (l.aadhaarPan || '').toLowerCase().replace(/\s/g,'') ===
    aadhaarPan.toLowerCase().replace(/\s/g,'')
  );
  if (all.length) {
    $('f-cname').value = all[0].customerName || '';
    $('f-phone').value = all[0].phone || '';
    renderCustomerLoansPanel(all);
    genLoanId();
  }
  // Populate from customerDetail if available
  const key = String(aadhaarPan || '').toUpperCase().replace(/\s/g, '');
  const cd = (S.customerDetails && S.customerDetails[key]) ? S.customerDetails[key] : null;
  if (cd) {
    if ($('f-yob')) $('f-yob').value = cd.yob || '';
    if ($('f-landlord')) $('f-landlord').value = cd.landlord || '';
    if ($('f-husband')) $('f-husband').value = cd.husband || '';
    if ($('f-father')) $('f-father').value = cd.father || '';
    if ($('f-pincode')) $('f-pincode').value = cd.pincode || '';
    if ($('f-district')) $('f-district').value = cd.district || '';
    if ($('f-area')) $('f-area').value = cd.area || '';
    if ($('f-colony')) $('f-colony').value = cd.colony || '';
  }
}

function goToLoanDetail(loanId) {
  goTo('all-loans');
  setTimeout(() => selectOverviewLoan(loanId), 200);
}

function renderCustomerLoansPanel(loans) {
  const panel = $('customer-loans-panel');
  if (!loans.length) { panel.style.display = 'none'; return; }
  const today = new Date(); today.setHours(0,0,0,0);
  const defaulted = [], settled = [], overdue = [], upcoming = [], closed = [];
  loans.forEach(l => {
    if (l.isDefaulted) { defaulted.push(l); return; }
    if (l.isSettled || l.status === 'Settled') { settled.push(l); return; }
    if (l.emiCompleted || l.status === 'Closed') { closed.push(l); return; }
    if (!l.nextEmiDate) { upcoming.push(l); return; }
    const due = new Date(l.nextEmiDate); due.setHours(0,0,0,0);
    if (due < today) overdue.push(l); else upcoming.push(l);
  });
  const colorMap = { defaulted:'#1A1A1A',settled:'#37474F',overdue:'#A32D2D',upcoming:'#0F6E56',closed:'#1565C0' };
  const bgMap    = { defaulted:'#ECECEC',settled:'#EEF1F3',overdue:'#FCEBEB',upcoming:'#E1F5EE',closed:'#E3EEFB' };
  const renderGroup = (items, type, label) => !items.length ? '' :
    `<div style="margin-bottom:6px">
      <div class="cust-group-hd" style="font-size:10px;font-weight:600;color:${colorMap[type]};text-transform:uppercase;letter-spacing:.4px;margin-bottom:3px">${label}</div>
      ${items.map(l=>`<div class="cust-loan-pill" style="border-left:3px solid ${colorMap[type]};background:${bgMap[type]};cursor:pointer" onclick="goToLoanDetail('${l.loanId.replace(/'/g,"\\'")}')">
        <span style="font-weight:500;font-size:12px">${l.loanId}</span>
        <span style="font-size:11px;color:#666;margin-left:6px">${lFmt(l.monthlyEmi)}/mo</span>
        ${l.nextEmiDate?`<span style="font-size:10px;color:${colorMap[type]};margin-left:auto">${fmtD2(l.nextEmiDate)}</span>`:''}
      </div>`).join('')}
    </div>`;
  panel.innerHTML =
    `<div style="font-size:11px;font-weight:600;color:#534AB7;margin-bottom:8px;text-transform:uppercase;letter-spacing:.4px">Existing loans</div>` +
    renderGroup(defaulted,'defaulted','⚠️ Defaulted') +
    renderGroup(settled,  'settled',  '🔘 Settled') +
    renderGroup(overdue,  'overdue',  '🔴 Overdue') +
    renderGroup(upcoming, 'upcoming', '🟢 Upcoming') +
    renderGroup(closed,   'closed',   '⚪ Closed');
  panel.style.display = 'block';
}

// ── Guarantor autocomplete (search by name, aadhaar, or customer ID) ──
function onGuarantorInput() {
  const q  = v('f-guarantor-name').toLowerCase().trim();
  const dd = $('guarantor-dropdown');
  if (q.length < 2) { dd.style.display = 'none'; return; }
  const seen = {};
  (S.sheetLoans || []).forEach(l => {
    const name   = (l.customerName || '').toLowerCase().trim();
    const aadhar = (l.aadhaarPan || '').toLowerCase().replace(/\s/g, '');
    const custId = (l.customerId || '').toLowerCase().trim();
    if (name.includes(q) || aadhar.includes(q) || custId.includes(q) || (l.phone||'').includes(q) || (l.guarantor||'').toLowerCase().includes(q)) {
      const key = l.customerId || l.customerName || l.aadhaarPan;
      if (key && !seen[key]) seen[key] = l;
    }
  });
  const matches = Object.values(seen).slice(0, 6);
  if (!matches.length) { dd.style.display = 'none'; return; }
  dd.innerHTML = matches.map(l => {
    const cid = (l.customerId || '').replace(/'/g, "\\'");
    return `<div class="idnum-option" onclick="selectGuarantor('${cid}')">
      <span style="font-weight:500">${l.customerName}</span>
      <span style="color:#888;font-size:11px;margin-left:8px">${l.aadhaarPan || ''}</span>
      <span style="color:#BA7517;font-size:10px;margin-left:6px">ID: ${l.customerId || '—'}</span>
    </div>`;
  }).join('');
  dd.style.display = 'block';
}

function selectGuarantor(customerId) {
  $('guarantor-dropdown').style.display = 'none';
  $('f-guarantor-name').value = customerId;
}

document.addEventListener('click', e => {
  if (!e.target.closest('#idnum-wrap')) {
    $('idnum-dropdown').style.display = 'none';
    $('customer-loans-panel').style.display = 'none';
  }
  if (!e.target.closest('#guarantor-wrap')) {
    $('guarantor-dropdown').style.display = 'none';
  }
});

// ── Device type → app lock default ───────────────────────────────────────
function onDeviceTypeChange() {
  $('f-applock').value = ($('f-dtype').value === 'Mobile') ? 299 : 0;
  updateLockAppVisibility();
  calcLoan();
}

// ── EMI start: snap to 5,10,15,20,25 ─────────────────────────────────────
function onEmiStartChange() {
  const val = $('f-emistart').value; if (!val) return;
  const [y, m, d] = val.split('-');
  const day = parseInt(d);
  const allowed = [5,10,15,20,25];
  if (!allowed.includes(day)) {
    $('f-emistart').value = '';
    showAlert('EMI start date must be on 5, 10, 15, 20 or 25.','e');
  } else {
    $('emistart-err').style.display = 'none';
  }
}

// ── Loan ID ───────────────────────────────────────────────────────────────
function genLoanId() {
  const name = v('f-cname').split(' ')[0];
  const id   = v('f-idnum').replace(/\s/g,'');
  if (!name || id.length < 4) { if ($('cp-loanid')) $('cp-loanid').textContent = '—'; return; }
  const last4 = id.slice(-4);
  const base  = name + last4;
  const existing =
    (S.loans||[]).filter(l => l.loanId && l.loanId.startsWith(base)).length +
    (S.pending||[]).filter(p => p.type==='loan' && p.data.loanId && p.data.loanId.startsWith(base)).length;
  const lid = base + '/' + (existing + 1);
  if ($('cp-loanid')) $('cp-loanid').textContent = lid;
  // Auto-populate customer details from customerDetail sheet
  const key = String(v('f-idnum') || '').toUpperCase().replace(/\s/g, '');
  const cd = (S.customerDetails && S.customerDetails[key]) ? S.customerDetails[key] : null;
  if (cd) {
    if ($('f-yob') && !$('f-yob').value) $('f-yob').value = cd.yob || '';
    if ($('f-landlord') && !$('f-landlord').value) $('f-landlord').value = cd.landlord || '';
    if ($('f-husband') && !$('f-husband').value) $('f-husband').value = cd.husband || '';
    if ($('f-father') && !$('f-father').value) $('f-father').value = cd.father || '';
    if ($('f-pincode') && !$('f-pincode').value) $('f-pincode').value = cd.pincode || '';
    if ($('f-district') && !$('f-district').value) $('f-district').value = cd.district || '';
    if ($('f-area') && !$('f-area').value) $('f-area').value = cd.area || '';
    if ($('f-colony') && !$('f-colony').value) $('f-colony').value = cd.colony || '';
  }
  return lid;
}

// ── Calc: user types Monthly EMI → everything auto-computes ──────────────
function calcLoan() {
  const price      = num('f-price');
  const down       = num('f-down');
  const pfee       = num('f-pfee');
  const applock    = num('f-applock');
  const tenure     = num('f-tenure');
  const monthlyEmi = num('f-monthly-emi');
  const akSel      = v('f-akshare');

  $('ak-custom-wrap').style.display = akSel === 'custom' ? 'block' : 'none';
  const akPct  = akSel==='custom'?num('f-akcustom'):(akSel==='0'?0:akSel==='100'?100:akSel==='50'?50:0);
  const aksPct = 100 - akPct;

  // Interest = EMI×duration − (device−down) − processingFee
  let interest = 0;
  if (monthlyEmi && tenure && price) {
    interest = monthlyEmi * tenure - (price - down) - pfee;
    if (interest < 0) interest = 0;
  }
  $('f-int').value = interest ? Math.round(interest) : '';

  // Finance amount for RATE = device − down + applock  (owed to shopkeeper)
  const financeAmount = price - down + applock;
  const totalAmount   = financeAmount + pfee + interest;

  // ROI = RATE(duration, monthlyEmi, −financeAmount) × 12 × 100  → annual %
  let roi = 0;
  if (tenure && monthlyEmi && financeAmount > 0) {
    const monthlyRate = computeRATE(tenure, monthlyEmi, -financeAmount);
    roi = monthlyRate * 12 * 100;
  }

  if (price || monthlyEmi) {
    $('calc-preview').style.display = 'block';
    $('cp-finance').textContent  = lFmt(financeAmount);
    $('cp-total').textContent    = lFmt(totalAmount);
    $('cp-emi').textContent      = monthlyEmi ? lFmt(monthlyEmi) : '—';
  } else {
    $('calc-preview').style.display = 'none';
  }
}

// ── Submit ────────────────────────────────────────────────────────────────
async function submitLoan() {
  if (S.cu.role !== 'admin' && !S.cu.perms.submit) { showAlert('Permission denied. You do not have submit for approval access.', 'e'); return; }
  const cname      = v('f-cname'), idnum = v('f-idnum'), phone = v('f-phone');
  const model      = v('f-model');
  const billDate   = v('f-billdate');
  const guarName   = v('f-guarantor-name');
  const guarAlt    = v('f-guar');
  const guar       = (guarName ? guarName : '') + (guarName && guarAlt ? ' | ' : '') + (guarAlt ? guarAlt : '');
  const dtype      = v('f-dtype');
  const down       = num('f-down'), pfee = num('f-pfee'), applock = num('f-applock');
  const tenure     = num('f-tenure'), price = num('f-price'), monthlyEmi = num('f-monthly-emi');
  const emiStart   = v('f-emistart'), akshare = v('f-akshare');
  if (!cname||!idnum||!phone||!billDate||!model||!dtype||!price||!tenure||!monthlyEmi) {
    showAlert('Please fill in all required fields.','e'); return;
  }
  if (akshare === 'custom' && !num('f-akcustom')) {
    showAlert('Please enter the custom AK share percentage.','e'); return;
  }
  if (!down && down !== 0) {
    showAlert('Please fill in Down payment.','e'); return;
  }
  if (!pfee && pfee !== 0) {
    showAlert('Please fill in Processing fee.','e'); return;
  }
  if (!applock && applock !== 0 && dtype === 'Mobile') {
    showAlert('Please fill in App lock charge.','e'); return;
  }
  const lockApp = v('f-lockapp');
  // Locking App is optional — "None" is a real choice — but if "Other" is
  // picked the typed name is still the only thing that identifies the locker.
  if (dtype === 'Mobile' && lockApp === 'Other' && !v('f-lockapp-other')) {
    showAlert('Please enter the Other Locker name.','e'); return;
  }
  if (!emiStart) {
    showAlert('Please select an EMI start date.','e'); return;
  }
  if (emiStart && ![5,10,15,20,25].includes(parseInt(emiStart.split('-')[2]))) {
    showAlert('EMI start date must be on 5, 10, 15, 20 or 25.','e'); return;
  }
  const bd = new Date(billDate + 'T00:00:00');
  const es = new Date(emiStart + 'T00:00:00');
  const diffDays = Math.round((es - bd) / (1000*60*60*24));
  if (diffDays < 20) {
    if (!await appConfirm('EMI starting in just ' + diffDays + ' day' + (diffDays===1?'':'s') + ' from bill date.\nPlease verify bill date and EMI start date are correct.\n\nSubmit anyway?',
      { title: 'Check EMI start date', ok: 'Submit anyway' })) return;
  } else if (diffDays > 40) {
    if (!await appConfirm('EMI starting in ' + diffDays + ' days from bill date (>40 days gap).\nPlease verify bill date and EMI start date are correct.\n\nSubmit anyway?',
      { title: 'Check EMI start date', ok: 'Submit anyway' })) return;
  }
  const last4 = idnum.replace(/\s/g,'').slice(-4);
  const base  = cname.split(' ')[0] + last4;
  const existing =
    S.loans.filter(l=>l.loanId.startsWith(base)).length +
    S.pending.filter(p=>p.type==='loan'&&p.status!=='rejected'&&p.data.loanId&&p.data.loanId.startsWith(base)).length;
  const loanId = base + '/' + (existing + 1);

  const akPct  = akshare==='custom'?num('f-akcustom'):(akshare==='0'?0:akshare==='100'?100:akshare==='50'?50:0);
  const aksPct = 100 - akPct;
  const interest     = Math.max(0, monthlyEmi*tenure - (price-down) - pfee);
  const financeAmount= price - down + applock;
  const totalAmount  = financeAmount + pfee + interest;
  const roi          = financeAmount>0 ? computeRATE(tenure,monthlyEmi,-financeAmount)*12*100 : 0;

  const d = {
    loanId, billDate, customerName:cname, phone, idNum:idnum,
    model, deviceType:dtype, price, downPayment:down,
    processingFee:pfee, appLockCharge:applock, interest:Math.round(interest),
    lockingApp: dtype === 'Mobile' ? (lockApp === 'Other' ? v('f-lockapp-other').trim() : lockApp) : '',
    lockAppCode: dtype === 'Mobile' ? v('f-lockappcode').trim() : '',
    rateOfInterest:parseFloat(roi.toFixed(2)), tenure, emiStart,
    guarantor:guar, akShare:akPct, aksShare:aksPct,
    financeAmount, totalAmount, monthlyEmi,
    akAmount:Math.round(financeAmount*akPct/100),
    aksAmount:Math.round(financeAmount*aksPct/100), emis:[],
    yob: v('f-yob'), landlord: v('f-landlord'), husband: v('f-husband'), father: v('f-father'),
    pincode: v('f-pincode'), district: v('f-district'), area: v('f-area'), colony: v('f-colony')
  };
  // Check for lock app code reuse
  if (dtype === 'Mobile' && d.lockAppCode) {
    const codeToCheck = d.lockAppCode.trim();
    if (codeToCheck) {
      const owners = [];
      // Check all existing approved loans only
      (S.sheetLoans || []).forEach(l => {
        const codes = String(l.lockingAppCode || '').split(',').map(c => c.trim()).filter(Boolean);
        codes.forEach(c => {
          // Check if code matches exactly (not already marked as sold)
          if (c.toLowerCase() === codeToCheck.toLowerCase() && !c.toLowerCase().includes('sold')) {
            const owner = l.customerName || l.loanId;
            if (owners.indexOf(owner) === -1) owners.push(owner);
          }
        });
      });
      if (owners.length) {
        const ownerStr = owners.join(', ');
        if (!await appConfirm(`Locking app code "${codeToCheck}" is currently of ${ownerStr}. Are you sure this code now belongs to the new customer (${cname})?`,
          { title: 'Confirm locker change', ok: 'Yes, reassign', danger: true })) {
          return;
        }
        d.lockCodeReassign = { code: codeToCheck, fromOwners: owners };
      }
    }
  }

  const loanItem = {id:nextPid(),type:'loan',data:d,submittedBy:S.cu.id,submittedAt:new Date().toISOString(),status:'pending',note:''};
  resetLoanForm();
  showAlert('Submitting…', 'w');
  showLoader();
  try {
    if (S.sheetsUrl) {
      // Key on the loan's content, not on nextPid() — the id is regenerated on
      // every attempt, so an id-based key could never catch a resubmit. Phone +
      // model + bill date is stable across retries of the same form.
      const r = await runAction(
        actionKey('saveLoan', d.phone || d.customerName, d.model, d.billDate),
        {action:'saveLoan', item:loanItem});
      if (r.outcome === 'blocked') {
        showAlert(r.message, 'e');
      } else if (r.outcome === 'unconfirmed') {
        showAlert("Couldn't confirm the submission — it may still have saved. Refresh the page to check.", 'w');
      } else if (r.outcome === 'done') {
        // Server confirmed — add our own submission locally, no extra round-trip.
        S.pending.push(loanItem);
        cacheState();
        refreshNav();
        showAlert('Loan submitted for approval.');
      } else {
        showAlert('Submission failed: ' + ((r.res && r.res.error) || 'Unknown error'), 'e');
      }
    }
  } finally { hideLoader(); }
}

// ── Reset ─────────────────────────────────────────────────────────────────
function resetLoanForm() {
  ['f-cname','f-phone','f-idnum','f-guarantor-name','f-guar','f-model','f-price','f-down',
   'f-tenure','f-akcustom','f-monthly-emi','f-int','f-emistart','f-yob','f-landlord','f-husband','f-father','f-pincode','f-district','f-area','f-colony']
    .forEach(id => { const el=$(id); if(el) el.value=''; });
  $('f-dtype').selectedIndex = 0;
  initNewLoanPage();
}

// ── Helpers ───────────────────────────────────────────────────────────────
function lFmt(n)   { return (n==null||n==='') ? '—' : '₹'+Number(n).toLocaleString('en-IN'); }
function fmtD2(d)  { if(!d) return '—'; const dt=new Date(d); return isNaN(dt)?String(d):dt.toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'}); }
