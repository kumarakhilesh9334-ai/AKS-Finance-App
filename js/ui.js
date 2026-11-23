// ── APP DIALOGS ─────────────────────────────────────────────────────────────
// Drop-in replacements for the native confirm()/prompt() calls. The user gets
// exactly the same two choices (OK/Cancel, or value/Cancel), but in the app's
// own modal shell. Every call site awaits the result, so the workflow after the
// dialog is byte-for-byte the same as before.
(function () {
  let pending = null;
  let previousFocus = null;

  function el(id) { return document.getElementById(id); }

  function onKey(e) {
    if (!pending) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finish(pending.cancelValue);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      finish(pending.confirmValue());
    }
  }

  function finish(value) {
    if (!pending) return;
    const resolve = pending.resolve;
    pending = null;
    document.removeEventListener('keydown', onKey, true);
    const modal = el('app-dialog');
    if (modal) modal.style.display = 'none';
    if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
    previousFocus = null;
    resolve(value);
  }

  function open(cfg) {
    const modal = el('app-dialog');
    // The markup ships with index.html; this guard only matters if a cached
    // copy of the page predates the dialog. Never fall back to a native dialog.
    if (!modal) { cfg.resolve(cfg.isPrompt ? null : false); return; }
    if (pending) finish(pending.cancelValue);

    const title = el('app-dialog-title');
    const msg   = el('app-dialog-msg');
    const input = el('app-dialog-input');
    const ok    = el('app-dialog-ok');
    const cancel = el('app-dialog-cancel');
    if (!title || !msg || !input || !ok || !cancel) {
      cfg.resolve(cfg.isPrompt ? null : false);
      return;
    }

    previousFocus = document.activeElement;
    pending = {
      resolve: cfg.resolve,
      isPrompt: !!cfg.isPrompt,
      cancelValue: cfg.isPrompt ? null : false,
      confirmValue: function () {
        return cfg.isPrompt ? input.value : true;
      }
    };

    title.textContent = cfg.title || (cfg.isPrompt ? 'Enter value' : 'Please confirm');
    // textContent preserves the \n line breaks from the old native messages
    // via CSS white-space:pre-line, without ever parsing them as HTML.
    msg.textContent = String(cfg.message == null ? '' : cfg.message);
    input.value = cfg.value == null ? '' : String(cfg.value);
    input.style.display = cfg.isPrompt ? 'block' : 'none';
    ok.textContent = cfg.ok || 'OK';
    cancel.textContent = cfg.cancel || 'Cancel';
    ok.className = 'btn ' + (cfg.danger ? 'btn-danger' : 'btn-primary');
    ok.onclick = function () { finish(pending ? pending.confirmValue() : null); };
    cancel.onclick = function () { finish(pending ? pending.cancelValue : null); };

    modal.style.display = 'flex';
    document.addEventListener('keydown', onKey, true);
    setTimeout(function () {
      const target = cfg.isPrompt ? input : ok;
      if (target && typeof target.focus === 'function') target.focus();
    }, 0);
  }

  window.appConfirm = function appConfirm(message, options) {
    const o = options || {};
    return new Promise(function (resolve) {
      open({
        message: message, title: o.title, ok: o.ok, cancel: o.cancel,
        danger: !!o.danger, isPrompt: false, resolve: resolve
      });
    });
  };

  window.appPrompt = function appPrompt(message, defaultValue, options) {
    const o = options || {};
    return new Promise(function (resolve) {
      open({
        message: message, title: o.title || 'Enter value', ok: o.ok,
        cancel: o.cancel, danger: !!o.danger, value: defaultValue,
        isPrompt: true, resolve: resolve
      });
    });
  };
})();
