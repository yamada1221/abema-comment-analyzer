(() => {
  'use strict';
  // ABEMA comments and user identifiers are untrusted. Spreadsheet programs
  // may execute formulas when importing cells beginning with =, +, -, or @.
  const isFormulaLike = value =>
    /^[\s\uFEFF\u200B]*[=+\-@]/u.test(value) ||
    /^[\t\r\n]/u.test(value);
  function cell(value) {
    const original = String(value ?? '');
    const safe = (isFormulaLike(original) ? "'" : '') + original;
    return '"' + safe.replace(/"/g, '""') + '"';
  }
  // One string per line, for a Blob built from parts: a long period is not copied
  // into one large string first (#34).
  function parts(rows) {
    // UTF-8 BOM helps spreadsheet software detect Japanese CSV text.
    const out = ['\uFEFF' + 'time,userId,message,pageTitle,userTags'];
    for (const values of rows) out.push('\r\n' + values.map(cell).join(','));
    return out;
  }
  function document(rows) {
    return parts(rows).join('');
  }
  globalThis.ABEMACsvExport = Object.freeze({ cell, parts, document });
})();
