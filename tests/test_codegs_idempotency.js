// Offline test for the run ID check in apps_script/Code.gs (fix D-10) and for the optional Review column of the Agent tab.
// Plain Node, no packages, no network.
//
// Apps Script cannot run here, so this loads Code.gs with the vm module and a small in-file mock of SpreadsheetApp,
// LockService, ContentService, MailApp, PropertiesService and Session. The real Apps Script runtime was NOT run.
//
//   node tests/test_codegs_idempotency.js
//
// Prints one JSON object {results: [{name, ok, detail}]} and exits 1 when any case fails.
// tests/test_fix_d10.py runs this file and turns every case into a unittest sub test.

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const CODE = fs.readFileSync(path.join(__dirname, '..', 'apps_script', 'Code.gs'), 'utf8');
const KEY = 'k'.repeat(24);

// ---- mock of the Apps Script services ------------------------------------------------------------------------

function makeWorld() {
  const world = { sheets: [], mails: [], events: [], lockHeld: false, lockCalls: 0, failNextSetValues: false };

  function makeSheet(name) {
    const sheet = { name: name, rows: [], maxColumns: 26 };   // rows: array of arrays, 0-based; sheet row n is rows[n - 1]
    sheet.getName = function () { return name; };
    sheet.getLastRow = function () { return sheet.rows.length; };
    sheet.getLastColumn = function () {   // the right-most column that holds anything, like Sheets
      let last = 0;
      sheet.rows.forEach(function (row) {
        row.forEach(function (value, c) { if (value !== undefined && value !== '') last = Math.max(last, c + 1); });
      });
      return last;
    };
    sheet.getMaxColumns = function () { return sheet.maxColumns; };
    sheet.insertColumnsAfter = function (after, howMany) { sheet.maxColumns += howMany; world.events.push('insertColumns:' + name + ':' + after + ',' + howMany); };
    sheet.appendRow = function (row) { sheet.rows.push(row.slice()); world.events.push('write:' + name); };
    sheet.setFrozenRows = function () {};
    sheet.getRange = function (row, col, numRows, numCols) {
      numRows = numRows || 1;
      numCols = numCols || 1;
      world.events.push('range:' + name + ':' + row + ',' + col + ',' + numRows + ',' + numCols);
      const range = { text: false };
      range.setNumberFormat = function (format) { range.text = format === '@'; return range; };
      range.setFontWeight = function () { return range; };
      range.setValue = function (value) {   // one cell; nothing else in the sheet is touched
        if (col > sheet.maxColumns) throw new Error('the column is outside the sheet');
        world.events.push('write:' + name);
        const target = sheet.rows[row - 1] || (sheet.rows[row - 1] = []);
        target[col - 1] = value;
        return range;
      };
      range.getValues = function () {
        world.events.push('read:' + name);
        const out = [];
        for (let r = 0; r < numRows; r++) {
          const line = [];
          for (let c = 0; c < numCols; c++) {
            const have = sheet.rows[row - 1 + r];
            line.push(have && have[col - 1 + c] !== undefined ? have[col - 1 + c] : '');
          }
          out.push(line);
        }
        return out;
      };
      range.setValues = function (values) {
        if (world.failNextSetValues) { world.failNextSetValues = false; throw new Error('write failed'); }
        world.events.push('write:' + name);
        values.forEach(function (line, r) {
          const target = sheet.rows[row - 1 + r] || (sheet.rows[row - 1 + r] = []);
          line.forEach(function (value, c) {
            // Google Sheets turns text that looks like a number into a number, unless the cell format is plain text.
            target[col - 1 + c] = (!range.text && typeof value === 'string' && /^\d+$/.test(value)) ? Number(value) : value;
          });
        });
        return range;
      };
      return range;
    };
    return sheet;
  }

  const spreadsheet = {
    getSheets: function () { return world.sheets; },
    getSheetByName: function (n) { return world.sheets.filter(function (s) { return s.name === n; })[0] || null; },
    insertSheet: function (n) { const s = makeSheet(n); world.sheets.push(s); return s; },
  };

  const props = { KEY: KEY, SIGNING_KEY: 's'.repeat(32), SPREADSHEET_ID: 'sheet-id', EMAIL_TO: 'owner@example.com' };

  const sandbox = {
    console: { error: function () {}, log: function () {} },
    SpreadsheetApp: { openById: function () { return spreadsheet; }, flush: function () { world.events.push('flush'); } },
    PropertiesService: { getScriptProperties: function () { return { getProperty: function (k) { return props[k] === undefined ? null : props[k]; }, setProperty: function (k, v) { props[k] = String(v); } }; } },
    ContentService: {
      MimeType: { JSON: 'JSON' },
      createTextOutput: function (text) { return { getContent: function () { return text; }, setMimeType: function () { return this; } }; },
    },
    MailApp: { sendEmail: function (message) { if (world.failNextMail) { world.failNextMail = false; throw new Error('mail failed'); } world.mails.push(message); world.events.push('mail'); } },
    Session: { getEffectiveUser: function () { return { getEmail: function () { return 'owner@example.com'; } }; } },
    Utilities: { newBlob: function () { return {}; }, Charset: { UTF_8: 'utf8' }, computeHmacSha256Signature: function (value, key) {
      return Array.from(crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(value, 'utf8').digest()).map(function (b) { return b > 127 ? b - 256 : b; }); } },
    LockService: {
      getScriptLock: function () {
        return {
          waitLock: function () {
            if (world.lockHeld) throw new Error('lock already held');
            if (world.signatureNext) {   // the first lock of a signed request protects the nonce store; the cases below watch the action's own lock
              world.signatureNext = false; world.signatureHeld = true; world.lockHeld = true; world.signatureLocks = (world.signatureLocks || 0) + 1;
              return;
            }
            if (world.whileWaiting) {   // another call finishes while this one waits for the lock
              const other = world.whileWaiting;
              world.whileWaiting = null;
              other();
            }
            world.lockHeld = true; world.lockCalls++; world.events.push('lock');
          },
          releaseLock: function () { world.lockHeld = false; if (world.signatureHeld) { world.signatureHeld = false; return; } world.events.push('unlock'); },
        };
      },
    },
  };
  world.props = props;
  const context = vm.createContext(sandbox);
  vm.runInContext(CODE, context, { filename: 'Code.gs' });
  world.postRaw = function (parameter, raw) {   // exactly these query parameters and this body
    world.signatureNext = true;
    context.__e = { parameter: parameter, postData: { contents: raw } };
    return JSON.parse(vm.runInContext('doPost(__e).getContent()', context));
  };
  world.sign = function (raw, options) {        // the query parameters agent.py adds, made with the signing key
    const o = Object.assign({ key: 's'.repeat(32), ts: Math.floor(Date.now() / 1000), nonce: crypto.randomBytes(16).toString('hex') }, options || {});
    return { ts: String(o.ts), nonce: o.nonce, sig: crypto.createHmac('sha256', o.key).update(o.ts + '.' + o.nonce + '.' + raw, 'utf8').digest('hex') };
  };
  world.postWithKey = function (key, body) {    // a properly signed request that carries this access key
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    return world.postRaw(Object.assign({ key: key }, world.sign(raw)), raw);
  };
  world.post = function (body) { return world.postWithKey(KEY, body); };
  world.sheet = function (name) { return world.sheets.filter(function (s) { return s.name === name; })[0]; };
  world.addSheet = function (name, rows, maxColumns) {   // a tab that already exists, for example one made before the Review column
    const sheet = spreadsheet.insertSheet(name);
    rows.forEach(function (row) { sheet.rows.push(row.slice()); });
    if (maxColumns) sheet.maxColumns = maxColumns;
    world.events.length = 0;
    return sheet;
  };
  world.dataRows = function (name) { const s = world.sheet(name); return s ? s.rows.length - 1 : 0; };
  return world;
}

// ---- payload helpers -----------------------------------------------------------------------------------------

function savePayload(extra) {
  return Object.assign({
    action: 'save', time: '2026-11-21T06:00:00Z', version: 'agent', run_id: '1001', alert: true,
    coins: ['BTC'], message: 'BTC moved', sources: ['Kraken'], reasoning: 'why', blocked_reason: '',
  }, extra || {});
}

const MARKET_WIDTH = 24;
function marketRow(runId, coin) {
  const row = new Array(MARKET_WIDTH).fill('');
  row[0] = '2026-11-21T06:00:00Z'; row[1] = runId; row[2] = 'agent'; row[3] = coin; row[5] = 100.5;
  return row;
}
function appendPayload(tab, rows) { return { action: 'append', tab: tab, rows: rows }; }

// ---- cases ---------------------------------------------------------------------------------------------------

const cases = [];
function test(name, fn) { cases.push({ name: name, fn: fn }); }
function eq(actual, expected, what) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(what + ': expected ' + e + ' but got ' + a);
}

// save_ (Agent tab)

test('save: the first save writes a row and sends the alert email', function () {
  const w = makeWorld();
  const r = w.post(savePayload());
  eq(r.success, true, 'success');
  eq(r.duplicate, undefined, 'duplicate flag');
  eq(r.row, 2, 'row number');
  eq(r.emailed, true, 'emailed');
  eq(w.dataRows('Agent'), 1, 'data rows');
  eq(w.mails.length, 1, 'emails sent');
});

test('save: a second save with the same run ID writes nothing and sends no email', function () {
  const w = makeWorld();
  w.post(savePayload());
  const rowsBefore = JSON.stringify(w.sheet('Agent').rows);
  const r = w.post(savePayload({ message: 'BTC moved again' }));
  eq(r, { success: true, duplicate: true }, 'reply');
  eq(w.dataRows('Agent'), 1, 'data rows');
  eq(JSON.stringify(w.sheet('Agent').rows), rowsBefore, 'sheet content');
  eq(w.mails.length, 1, 'emails sent');
});

test('save: a duplicate with alert false also writes nothing', function () {
  const w = makeWorld();
  w.post(savePayload({ alert: false }));
  const r = w.post(savePayload({ alert: false }));
  eq(r, { success: true, duplicate: true }, 'reply');
  eq(w.dataRows('Agent'), 1, 'data rows');
  eq(w.mails.length, 0, 'emails sent');
});

test('save: a different run ID writes a new row and sends its email', function () {
  const w = makeWorld();
  w.post(savePayload({ run_id: '1001' }));
  const r = w.post(savePayload({ run_id: '1002' }));
  eq(r.success, true, 'success');
  eq(r.duplicate, undefined, 'duplicate flag');
  eq(r.row, 3, 'row number');
  eq(w.dataRows('Agent'), 2, 'data rows');
  eq(w.mails.length, 2, 'emails sent');
});

test('save: a payload with no run ID always writes (field missing)', function () {
  const w = makeWorld();
  const payload = savePayload();
  delete payload.run_id;
  w.post(payload);
  const r = w.post(payload);
  eq(r.duplicate, undefined, 'duplicate flag');
  eq(w.dataRows('Agent'), 2, 'data rows');
  eq(w.mails.length, 2, 'emails sent');
  eq(w.lockCalls, 0, 'lock calls (the old path takes no lock)');
});

test('save: an empty run ID or the local default always writes', function () {
  ['', '   ', 'local'].forEach(function (id) {
    const w = makeWorld();
    w.post(savePayload({ run_id: id }));
    const r = w.post(savePayload({ run_id: id }));
    eq(r.duplicate, undefined, 'duplicate flag for ' + JSON.stringify(id));
    eq(w.dataRows('Agent'), 2, 'data rows for ' + JSON.stringify(id));
    eq(w.mails.length, 2, 'emails sent for ' + JSON.stringify(id));
  });
});

test('save: the check looks only in the Run ID column (the same text in another column is not a duplicate)', function () {
  const w = makeWorld();
  w.post(savePayload({ run_id: '1001', message: '2002', version: '2002' }));
  const r = w.post(savePayload({ run_id: '2002' }));
  eq(r.duplicate, undefined, 'duplicate flag');
  eq(w.dataRows('Agent'), 2, 'data rows');
});

test('save: the check reads one column (column 3, Run ID), not the whole sheet', function () {
  const w = makeWorld();
  w.post(savePayload({ run_id: '1001' }));
  w.post(savePayload({ run_id: '1002' }));
  w.events.length = 0;
  w.post(savePayload({ run_id: '1002' }));
  const reads = w.events.filter(function (e) { return e.indexOf('range:Agent:') === 0; });
  eq(reads, ['range:Agent:1,10,1,3', 'range:Agent:2,3,2,1', 'range:Agent:2,3,2,1', 'range:Agent:3,12,1,1'], 'ranges read: the run ID column, then one Delivery cell');
});

test('save: a bad payload is still refused and takes no lock', function () {
  const w = makeWorld();
  const r = w.post(savePayload({ alert: 'yes' }));
  eq(r, { success: false, error: 'INVALID_PAYLOAD' }, 'reply');
  eq(w.lockCalls, 0, 'lock calls');
  eq(w.dataRows('Agent'), 0, 'data rows');
});

test('save: the key check is unchanged (a wrong key writes nothing)', function () {
  const w = makeWorld();
  const r = w.postWithKey('wrong', savePayload());
  eq(r, { success: false, error: 'UNAUTHORIZED' }, 'reply');
  eq(w.sheets.length, 0, 'sheets created');
  eq(w.mails.length, 0, 'emails sent');
});

// the lock

test('save: the lock is taken before the check and released after the write and the email', function () {
  const w = makeWorld();
  w.post(savePayload());
  const order = w.events.filter(function (e) { return ['lock', 'unlock', 'mail', 'flush'].indexOf(e) >= 0 || e.indexOf('read:') === 0 || e.indexOf('write:Agent') === 0; });
  // header write happens inside sheet_() when the tab is new; the check reads the Run ID column only when rows exist
  eq(order[0], 'lock', 'first event');
  eq(order[order.length - 1], 'unlock', 'last event');
  eq(order.indexOf('mail') < order.lastIndexOf('unlock'), true, 'email is sent while the lock is held');
  eq(order.indexOf('flush') < order.lastIndexOf('unlock'), true, 'flush happens before the lock is released');
  eq(w.lockHeld, false, 'lock still held');
});

test('save: the lock is released when the write fails', function () {
  const w = makeWorld();
  w.post(savePayload({ run_id: '1001' }));
  w.failNextSetValues = true;
  const r = w.post(savePayload({ run_id: '1002' }));
  eq(r, { success: false, error: 'INTERNAL_ERROR' }, 'reply');
  eq(w.lockHeld, false, 'lock still held');
  const again = w.post(savePayload({ run_id: '1002' }));
  eq(again.success, true, 'retry succeeds');
  eq(again.duplicate, undefined, 'retry is not a duplicate, nothing was written');
  eq(w.dataRows('Agent'), 2, 'data rows');
});

test('save: two calls with the same run ID at once write one row (the check runs after the lock is won)', function () {
  // Single threaded stand-in: call B asks for the lock, and call A finishes its whole save while B waits.
  // B must then find A's row. A check done before the lock would miss it and write a second row.
  const w = makeWorld();
  w.whileWaiting = function () { w.post(savePayload({ run_id: '3003' })); };
  const r = w.post(savePayload({ run_id: '3003' }));
  eq(r, { success: true, duplicate: true }, 'reply of the call that waited');
  eq(w.dataRows('Agent'), 1, 'data rows');
  eq(w.mails.length, 1, 'emails sent');
});

// append_ (extra tabs)

test('append: the first append for a run writes all its rows', function () {
  const w = makeWorld();
  const r = w.post(appendPayload('market_data', [marketRow('1001', 'BTC'), marketRow('1001', 'ETH')]));
  eq(r, { success: true, added: 2, first_row: 2 }, 'reply');
  eq(w.dataRows('market_data'), 2, 'data rows');
});

test('append: a second append with the same run ID writes nothing', function () {
  const w = makeWorld();
  w.post(appendPayload('market_data', [marketRow('1001', 'BTC'), marketRow('1001', 'ETH')]));
  const before = JSON.stringify(w.sheet('market_data').rows);
  const r = w.post(appendPayload('market_data', [marketRow('1001', 'BTC'), marketRow('1001', 'ETH')]));
  eq(r, { success: true, duplicate: true }, 'reply');
  eq(JSON.stringify(w.sheet('market_data').rows), before, 'sheet content');
});

test('append: the duplicate check survives Sheets turning a numeric run ID into a number', function () {
  const w = makeWorld();
  w.post(appendPayload('market_data', [marketRow('29551234567', 'BTC')]));
  eq(typeof w.sheet('market_data').rows[1][1], 'number', 'the mock stored the run ID as a number, like Sheets does');
  const r = w.post(appendPayload('market_data', [marketRow('29551234567', 'BTC')]));
  eq(r, { success: true, duplicate: true }, 'reply');
  eq(w.dataRows('market_data'), 1, 'data rows');
});

test('append: a different run ID writes', function () {
  const w = makeWorld();
  w.post(appendPayload('market_data', [marketRow('1001', 'BTC')]));
  const r = w.post(appendPayload('market_data', [marketRow('1002', 'BTC')]));
  eq(r, { success: true, added: 1, first_row: 3 }, 'reply');
  eq(w.dataRows('market_data'), 2, 'data rows');
});

test('append: rows with no run ID (empty or local) always write', function () {
  ['', 'local'].forEach(function (id) {
    const w = makeWorld();
    w.post(appendPayload('market_data', [marketRow(id, 'BTC')]));
    const r = w.post(appendPayload('market_data', [marketRow(id, 'BTC')]));
    eq(r.duplicate, undefined, 'duplicate flag for ' + JSON.stringify(id));
    eq(w.dataRows('market_data'), 2, 'data rows for ' + JSON.stringify(id));
    eq(w.lockCalls, 0, 'lock calls for ' + JSON.stringify(id));
  });
});

test('append: the same run ID in a different tab is not a duplicate', function () {
  const w = makeWorld();
  w.post(savePayload({ run_id: '1001' }));
  w.post(appendPayload('market_data', [marketRow('1001', 'BTC')]));
  const cross = new Array(8).fill('');
  cross[1] = '1001';
  const r = w.post(appendPayload('cross_asset', [cross]));
  eq(r.duplicate, undefined, 'duplicate flag');
  eq(w.dataRows('market_data'), 1, 'market_data rows');
  eq(w.dataRows('cross_asset'), 1, 'cross_asset rows');
  eq(w.dataRows('Agent'), 1, 'Agent rows');
});

test('append: the other extra tabs also use the Run ID column (scenarios, context_data)', function () {
  const w = makeWorld();
  [['scenarios', 13], ['context_data', 25]].forEach(function (pair) {
    const row = new Array(pair[1]).fill('');
    row[1] = '1001';
    w.post(appendPayload(pair[0], [row]));
    const r = w.post(appendPayload(pair[0], [row]));
    eq(r, { success: true, duplicate: true }, pair[0] + ' reply');
    eq(w.dataRows(pair[0]), 1, pair[0] + ' rows');
  });
});

test('append: the check reads one column (column 2, Run ID), not the whole sheet', function () {
  const w = makeWorld();
  w.post(appendPayload('market_data', [marketRow('1001', 'BTC'), marketRow('1001', 'ETH')]));
  w.events.length = 0;
  w.post(appendPayload('market_data', [marketRow('1001', 'BTC'), marketRow('1001', 'ETH')]));
  const reads = w.events.filter(function (e) { return e.indexOf('range:market_data:') === 0; });
  eq(reads, ['range:market_data:2,2,2,1'], 'ranges read');
});

test('append: a new tab is created on the first call and the check does not trip on its header row', function () {
  const w = makeWorld();
  const r = w.post(appendPayload('market_data', [marketRow('Run ID', 'BTC')]));
  eq(r.success, true, 'success');
  eq(r.duplicate, undefined, 'duplicate flag');
  eq(w.sheet('market_data').rows[0][1], 'Run ID', 'header row');
  eq(w.dataRows('market_data'), 1, 'data rows');
});

test('append: the lock is taken before the check and released after the write', function () {
  const w = makeWorld();
  w.post(appendPayload('market_data', [marketRow('1001', 'BTC')]));
  const order = w.events.filter(function (e) { return e === 'lock' || e === 'unlock' || e === 'flush' || e.indexOf('write:') === 0; });
  eq(order[0], 'lock', 'first event');
  eq(order[order.length - 1], 'unlock', 'last event');
  eq(order.indexOf('flush') < order.lastIndexOf('unlock'), true, 'flush happens before the lock is released');
  eq(w.lockHeld, false, 'lock still held');
});

test('append: two calls with the same run ID at once write one set of rows', function () {
  const w = makeWorld();
  w.whileWaiting = function () { w.post(appendPayload('market_data', [marketRow('4004', 'BTC')])); };
  const r = w.post(appendPayload('market_data', [marketRow('4004', 'BTC')]));
  eq(r, { success: true, duplicate: true }, 'reply of the call that waited');
  eq(w.dataRows('market_data'), 1, 'data rows');
});

test('append: the lock is released when the write fails, and a retry writes', function () {
  const w = makeWorld();
  w.post(appendPayload('market_data', [marketRow('1001', 'BTC')]));
  w.failNextSetValues = true;
  const r = w.post(appendPayload('market_data', [marketRow('1002', 'BTC')]));
  eq(r, { success: false, error: 'INTERNAL_ERROR' }, 'reply');
  eq(w.lockHeld, false, 'lock still held');
  const again = w.post(appendPayload('market_data', [marketRow('1002', 'BTC')]));
  eq(again.success, true, 'retry succeeds');
  eq(again.duplicate, undefined, 'retry is not a duplicate');
  eq(w.dataRows('market_data'), 2, 'data rows');
});

test('append: a bad payload is still refused and takes no lock', function () {
  const w = makeWorld();
  const r = w.post(appendPayload('market_data', [[1, 2, 3]]));
  eq(r, { success: false, error: 'INVALID_PAYLOAD' }, 'reply');
  eq(w.lockCalls, 0, 'lock calls');
  const bad = w.post(appendPayload('not_a_tab', [marketRow('1001', 'BTC')]));
  eq(bad, { success: false, error: 'INVALID_PAYLOAD' }, 'reply for an unknown tab');
});

// the optional Review column of the Agent tab

const OLD_HEADERS = ['Time (UTC)', 'Version', 'Run ID', 'Alert', 'Coins', 'Message', 'Sources', 'Reasoning', 'Blocked reason'];
function oldRow(runId, alert) {   // a row as an older Code.gs wrote it: 9 cells
  return ['2026-11-19T05:17:02Z', 'Agent loop', runId, alert ? 'TRUE' : 'FALSE', alert ? 'BTC' : '', alert ? 'BTC old alert' : '', 'Alert rules', 'old reasoning', ''];
}

test('save: the row has 12 cells and the review text is the tenth, under the header Review', function () {
  const w = makeWorld();
  const r = w.post(savePayload({ review: 'approved' }));
  eq(r.success, true, 'success');
  eq(w.sheet('Agent').rows[0].length, 12, 'header cells');
  eq(w.sheet('Agent').rows[0][9], 'Review', 'last header');
  eq(w.sheet('Agent').rows[1].length, 12, 'row cells');
  eq(w.sheet('Agent').rows[1][9], 'approved', 'review cell');
  eq(w.sheet('Agent').rows[1][5], 'BTC moved', 'message cell is where it was');
  eq(w.mails.length, 1, 'emails sent');
});

test('save: a payload without a review field still works and leaves the Review cell empty', function () {
  const w = makeWorld();
  const r = w.post(savePayload());   // the payload of an older agent.py
  eq(r.success, true, 'success');
  eq(r.row, 2, 'row number');
  eq(w.sheet('Agent').rows[1].length, 12, 'row cells');
  eq(w.sheet('Agent').rows[1][9], '', 'review cell');
  eq(w.mails.length, 1, 'emails sent');
});

test('save: the review text is cut at 200 characters and is written as text (a number-like text stays text)', function () {
  const w = makeWorld();
  w.post(savePayload({ review: 'x'.repeat(500) }));
  eq(w.sheet('Agent').rows[1][9].length, 200, 'review length');
  const again = makeWorld();
  again.post(savePayload({ review: '12345' }));
  eq(again.sheet('Agent').rows[1][9], '12345', 'review cell is still text, as the mock turns number-like text into a number only in a non-text cell');
});

test('save: an old 9-column Agent tab gets the Review header in column J and its old rows are not touched', function () {
  const w = makeWorld();
  const old = w.addSheet('Agent', [OLD_HEADERS, oldRow('900', true), oldRow('901', false)]);
  const before = JSON.stringify(old.rows);
  const r = w.post(savePayload({ run_id: '1001', review: 'approved' }));
  eq(r.success, true, 'success');
  eq(r.row, 4, 'row number');
  eq(old.rows[0].slice(0, 9), OLD_HEADERS, 'the old header cells');
  eq(old.rows[0][9], 'Review', 'the new header cell');
  eq(JSON.stringify(old.rows.slice(1, 3)), JSON.stringify([oldRow('900', true), oldRow('901', false)]), 'the old rows');
  eq(old.rows[1].length, 9, 'an old row still has 9 cells');
  eq(old.rows[3].length, 12, 'the new row has 12 cells');
  eq(old.rows[3][9], 'approved', 'the new review cell');
  const writes = w.events.filter(function (e) { return e.indexOf('range:Agent:1,') === 0; });
  eq(writes, ['range:Agent:1,10,1,3', 'range:Agent:1,10,1,1', 'range:Agent:1,11,1,1', 'range:Agent:1,12,1,1'], 'J1:L1 checked first, then J1, K1 and L1 written');
  eq(before === JSON.stringify(old.rows), false, 'the sheet changed (sanity)');
});

test('save: the header is patched once; the next call leaves the sheet header alone', function () {
  const w = makeWorld();
  w.addSheet('Agent', [OLD_HEADERS, oldRow('900', true)]);
  w.post(savePayload({ run_id: '1001' }));
  w.events.length = 0;
  w.post(savePayload({ run_id: '1002' }));
  eq(w.events.filter(function (e) { return e.indexOf('range:Agent:1,') === 0; }), ['range:Agent:1,10,1,3'], 'only the check of J1:L1 touches the header');
});

test('save: a duplicate run ID is still ignored on an old 9-column tab (the old row is found)', function () {
  const w = makeWorld();
  const old = w.addSheet('Agent', [OLD_HEADERS, oldRow('900', true)]);
  const r = w.post(savePayload({ run_id: '900', review: 'approved' }));
  eq(r, { success: true, duplicate: true }, 'reply');
  eq(old.rows.length, 2, 'rows');
  eq(w.mails.length, 0, 'emails sent');
});

test('save: a duplicate run ID is ignored on the 10-column layout and the first review text stays', function () {
  const w = makeWorld();
  w.post(savePayload({ run_id: '1001', review: 'approved' }));
  const r = w.post(savePayload({ run_id: '1001', review: 'unconfirmed: reviewer unavailable' }));
  eq(r, { success: true, duplicate: true }, 'reply');
  eq(w.dataRows('Agent'), 1, 'data rows');
  eq(w.sheet('Agent').rows[1][9], 'approved', 'review cell');
});

test('save: an Agent tab with only 9 columns in the sheet itself gets a column added first', function () {
  const w = makeWorld();
  const old = w.addSheet('Agent', [OLD_HEADERS, oldRow('900', true)], 9);
  const r = w.post(savePayload({ run_id: '1001', review: 'approved' }));
  eq(r.success, true, 'success');
  eq(w.events.filter(function (e) { return e.indexOf('insertColumns:') === 0; }), ['insertColumns:Agent:9,3'], 'column inserted');
  eq(old.rows[0][9], 'Review', 'header');
  eq(old.rows[2][9], 'approved', 'review cell');
});

test('history: old 9-column rows and new 10-column rows are read alike', function () {
  const w = makeWorld();
  w.addSheet('Agent', [OLD_HEADERS, oldRow('900', true)]);
  w.post(savePayload({ run_id: '1001', alert: false, coins: [], message: '', review: 'code-only: no alert drafted' }));
  const r = w.post({ action: 'history', limit: 5 });
  eq(r.success, true, 'success');
  eq(r.decisions.length, 2, 'decisions');
  eq(r.decisions[0].alert, true, 'old row alert');
  eq(r.decisions[0].coins, ['BTC'], 'old row coins');
  eq(r.decisions[0].message, 'BTC old alert', 'old row message');
  eq(r.decisions[1].alert, false, 'new row alert');
  eq(Object.keys(r.decisions[1]).sort(), ['alert', 'coins', 'message', 'sources', 'time'], 'the memory stays small');
  const detail = w.post({ action: 'history', limit: 5, detail: true });
  eq(detail.decisions[0].blocked_reason, '', 'detail of an old row');
  eq(detail.decisions[1].reasoning, 'why', 'detail of a new row');
});

test('history: a read patches the header of an old tab too, and writes no row', function () {
  const w = makeWorld();
  const old = w.addSheet('Agent', [OLD_HEADERS, oldRow('900', true)]);
  const r = w.post({ action: 'history', limit: 5 });
  eq(r.success, true, 'success');
  eq(old.rows[0][9], 'Review', 'header');
  eq(old.rows.length, 2, 'rows');
});

test('save: the other tabs are not changed by the Review column (append still needs its own widths)', function () {
  const w = makeWorld();
  w.post(savePayload({ run_id: '1001', review: 'approved' }));
  const r = w.post(appendPayload('market_data', [marketRow('1001', 'BTC')]));
  eq(r, { success: true, added: 1, first_row: 2 }, 'reply');
  eq(w.sheet('market_data').rows[0].length, 24, 'market_data header width');
});

// ---- delivery state and alert keys (D7) ------------------------------------------------------------------------

function keyed(runId, keys, extra) { return savePayload(Object.assign({ run_id: runId, alert_keys: keys }, extra || {})); }

test('delivery: a sent alert row records its keys and SENT', function () {
  const w = makeWorld();
  const r = w.post(keyed('1', ['2026-11-20:BTC']));
  eq(r, { success: true, row: 2, emailed: true, delivery: 'SENT' }, 'reply');
  eq(w.sheet('Agent').rows[1].slice(10), ['2026-11-20:BTC', 'SENT'], 'keys and state');
});

test('delivery: a row without an alert is NOT_REQUIRED and holds no key', function () {
  const w = makeWorld();
  const r = w.post(keyed('1', ['2026-11-20:BTC'], { alert: false }));
  eq([r.delivery, r.emailed, w.mails.length], ['NOT_REQUIRED', false, 0], 'reply');
  eq(w.sheet('Agent').rows[1].slice(10), ['', 'NOT_REQUIRED'], 'keys and state');
});

test('delivery: another run with the same alert keys writes no row and sends no e-mail', function () {
  const w = makeWorld();
  w.post(keyed('1', ['2026-11-20:BTC']));
  const r = w.post(keyed('2', ['2026-11-20:BTC']));
  eq(r, { success: true, duplicate: true, same_alert: true, delivery: 'SENT' }, 'reply');
  eq([w.dataRows('Agent'), w.mails.length], [1, 1], 'rows and mails');
});

test('delivery: two local runs (no run ID) at once send one alert', function () {
  const w = makeWorld();
  let other;
  w.whileWaiting = function () { other = w.post(keyed('local', ['2026-11-20:BTC'])); };
  const r = w.post(keyed('local', ['2026-11-20:BTC']));
  eq([other.delivery, r.duplicate, w.mails.length, w.dataRows('Agent')], ['SENT', true, 1, 1], 'one alert');
});

test('delivery: an alert that holds a new coin is still sent', function () {
  const w = makeWorld();
  w.post(keyed('1', ['2026-11-20:BTC']));
  const r = w.post(keyed('2', ['2026-11-20:BTC', '2026-11-20:ETH']));
  eq([r.delivery, w.mails.length], ['SENT', 2], 'second alert');
});

test('delivery: when asking for the e-mail fails the row says UNCERTAIN and nothing retries it', function () {
  const w = makeWorld();
  w.failNextMail = true;
  const r = w.post(keyed('1', ['2026-11-20:BTC']));
  eq(r, { success: true, row: 2, emailed: false, delivery: 'UNCERTAIN' }, 'reply');
  eq(w.sheet('Agent').rows[1][11], 'UNCERTAIN', 'state');
  eq(w.post(keyed('1', ['2026-11-20:BTC'])), { success: true, duplicate: true, delivery: 'UNCERTAIN' }, 'same run again');
  eq(w.post(keyed('2', ['2026-11-20:BTC'])).delivery, 'UNCERTAIN', 'another run');
  eq([w.mails.length, w.dataRows('Agent')], [0, 1], 'nothing sent, one row');
});

test('delivery: a row left PENDING by a stopped run is reported as PENDING and not sent again', function () {
  const w = makeWorld();
  w.post(keyed('1', ['2026-11-20:BTC']));
  w.sheet('Agent').rows[1][11] = 'PENDING';
  eq(w.post(keyed('1', ['2026-11-20:BTC'])).delivery, 'PENDING', 'same run');
  eq(w.post(keyed('2', ['2026-11-20:BTC'])).delivery, 'PENDING', 'another run');
  eq(w.mails.length, 1, 'mails');
});

test('delivery: a failed row write sends no e-mail and a retry of the run writes once', function () {
  const w = makeWorld();
  w.post(keyed('0', ['2026-11-19:XRP']));
  w.failNextSetValues = true;
  eq(w.post(keyed('1', ['2026-11-20:BTC'])), { success: false, error: 'INTERNAL_ERROR' }, 'reply');
  eq(w.mails.length, 1, 'no mail for the failed write');
  eq(w.post(keyed('1', ['2026-11-20:BTC'])).delivery, 'SENT', 'retry');
});

test('delivery: history with detail returns the review text and the delivery state', function () {
  const w = makeWorld();
  w.post(keyed('1', ['2026-11-20:BTC'], { review: 'approved' }));
  const d = w.post({ action: 'history', limit: 5, detail: true }).decisions[0];
  eq([d.review, d.delivery], ['approved', 'SENT'], 'detail');
  eq(Object.keys(w.post({ action: 'history', limit: 5 }).decisions[0]).sort(), ['alert', 'coins', 'message', 'sources', 'time'], 'the agent memory is unchanged');
});

// ---- signed requests (forged and replayed POSTs) ----------------------------------------------------------------

const DENIED = { success: false, error: 'UNAUTHORIZED' };
const NOT_CONFIGURED = { success: false, error: 'SIGNING_NOT_CONFIGURED' };
function everyAction() {
  return [savePayload(), { action: 'history', limit: 5 }, { action: 'report', subject: 's', summary_html: 'x', html: 'y' },
    { action: 'append', tab: 'market_data', rows: [marketRow('1001', 'BTC')] }];
}
function untouched(w) { eq([w.mails.length, w.sheets.length], [0, 0], 'nothing sent, read or written'); }
function send(w, params, raw) { return w.postRaw(Object.assign({ key: KEY }, params), raw); }

test('signing: a correctly signed save, history and report are accepted', function () {
  const w = makeWorld();
  eq(w.post(savePayload()).delivery, 'SENT', 'save');
  eq(w.post({ action: 'history', limit: 5 }).decisions.length, 1, 'history');
  eq(w.post({ action: 'report', subject: 's', summary_html: 'x', html: 'y' }).success, true, 'report');
});

test('signing: an unsigned request is refused for every action, with the right access key', function () {
  const w = makeWorld();
  everyAction().forEach(function (body) { eq(send(w, {}, JSON.stringify(body)), DENIED, body.action); });
  untouched(w);
});

test('signing: without a signing key in the properties every action is refused, signed or not', function () {
  [undefined, '', '   ', 'x'.repeat(15)].forEach(function (value) {
    const w = makeWorld();
    w.props.SIGNING_KEY = value;
    everyAction().forEach(function (body) {
      const raw = JSON.stringify(body);
      eq(send(w, {}, raw), NOT_CONFIGURED, 'unsigned ' + body.action);
      eq(send(w, w.sign(raw, { key: value || 'k' }), raw), NOT_CONFIGURED, 'signed ' + body.action);
    });
    untouched(w);
  });
});

test('signing: the access key is checked first, so a stranger learns nothing about the configuration', function () {
  const w = makeWorld();
  w.props.SIGNING_KEY = '';
  eq(w.postRaw({ key: 'wrong' }, JSON.stringify(savePayload())), DENIED, 'reply');
});

test('signing: a wrong signing key, a changed body, a stale or future time and bad parameters are refused', function () {
  const w = makeWorld();
  const raw = JSON.stringify(savePayload());
  const now = Math.floor(Date.now() / 1000);
  const good = w.sign(raw);
  [[w.sign(raw, { key: 'x'.repeat(32) }), raw, 'wrong key'], [good, raw.replace('BTC moved', 'BUY NOW'), 'changed body'],
    [w.sign(raw, { ts: now - 601 }), raw, 'stale'], [w.sign(raw, { ts: now + 700 }), raw, 'future'],
    [w.sign(raw, { nonce: 'abc' }), raw, 'short nonce'], [{ ts: good.ts, nonce: good.nonce }, raw, 'no signature']]
    .forEach(function (c) { eq(send(w, c[0], c[1]), DENIED, c[2]); });
  untouched(w);
});

test('signing: a request is accepted once, also after many others', function () {
  const w = makeWorld();
  const raw = JSON.stringify({ action: 'history', limit: 5 });
  const once = w.sign(raw);
  eq(send(w, once, raw).success, true, 'first use');
  eq(send(w, once, raw), DENIED, 'replay');
  for (let i = 0; i < 40; i++) w.post({ action: 'history', limit: 1 });
  eq(send(w, once, raw), DENIED, 'replay later');
});

test('signing: every signed request stores its nonce under the script lock', function () {
  const w = makeWorld();
  w.post({ action: 'history', limit: 1 });
  w.post({ action: 'history', limit: 1 });
  eq([w.signatureLocks, JSON.parse(w.props.USED_NONCES).length, w.lockHeld], [2, 2, false], 'locks, nonces, released');
});

test('signing: a full nonce store refuses new requests and forgets nothing early', function () {
  const w = makeWorld();
  const raw = JSON.stringify({ action: 'history', limit: 1 });
  const first = w.sign(raw);
  send(w, first, raw);
  for (let i = 1; i < 150; i++) w.post({ action: 'history', limit: 1 });
  eq(w.post({ action: 'history', limit: 1 }), { success: false, error: 'REPLAY_STORE_FULL' }, 'full');
  eq(send(w, first, raw), DENIED, 'the oldest is still remembered');
  eq(w.props.USED_NONCES.length < 9000, true, 'fits in a script property');
});

test('signing: nonces too old to be accepted are removed from the store', function () {
  const w = makeWorld();
  const now = Math.floor(Date.now() / 1000);
  const expired = 'a'.repeat(32), recent = 'b'.repeat(32);
  const raw = JSON.stringify({ action: 'history', limit: 1 });
  // Each new nonce is fixed and begins like a stored one: only the whole nonce tells them apart.
  [expired.slice(0, 31) + '1', recent.slice(0, 31) + '1'].forEach(function (added) {
    w.props.USED_NONCES = JSON.stringify([[expired, now - 700], [recent, now - 10]]);
    eq(send(w, w.sign(raw, { nonce: added, ts: now }), raw).success, true, 'a request with a new nonce is accepted');
    eq(JSON.parse(w.props.USED_NONCES), [[recent, now - 10], [added, now]], 'only the expired nonce is removed, the new one is kept');
  });
});

test('signing: the size limit still applies to a signed request', function () {
  eq(makeWorld().post(savePayload({ reasoning: 'x'.repeat(25000) })), { success: false, error: 'INVALID_REQUEST' }, 'reply');
});

// ---- older rows, foreign columns, the brief --------------------------------------------------------------------

test('older rows: an alert sent by an older version is not e-mailed again by a new run', function () {
  const w = makeWorld();
  w.addSheet('Agent', [OLD_HEADERS, ['2026-11-21T05:17:00Z', 'agent', '900', 'TRUE', 'BTC', 'm', 's', 'r', '']]);
  const r = w.post(keyed('901', ['2026-11-20:BTC']));
  eq(r, { success: true, duplicate: true, same_alert: true, delivery: 'SENT' }, 'reply');
  eq(w.mails.length, 0, 'mails');
  eq(w.post(keyed('902', ['2026-11-21:BTC'])).delivery, 'SENT', 'the next data day is a new alert');
});

const NINE = OLD_HEADERS;
function conflicted(headers, rows) {
  const w = makeWorld();
  const tab = w.addSheet('Agent', [headers].concat(rows));
  const before = JSON.stringify(tab.rows);
  const saved = w.post(keyed('1', ['2026-11-20:BTC']));
  const history = w.post({ action: 'history', limit: 5, detail: true });
  return { w: w, tab: tab, before: before, saved: saved, history: history };
}

test('schema: anything else in column J, K or L stops the save before any cell is written', function () {
  const old = ['2026-11-19T05:17:00Z', 'agent', '900', 'FALSE', '', '', 's', 'r', ''];
  [[NINE.concat(['My notes']), [old], 'a foreign header in J'],
    [NINE.concat(['Review', 'Mine']), [old], 'a foreign header in K'],
    [NINE.concat(['Review', 'Alert keys', 'Mine']), [old], 'a foreign header in L'],
    [NINE, [old.concat(['', 'note'])], 'data under an empty K header'],
    [NINE, [old.concat(['', '', 'note'])], 'data under an empty L header'],
    [NINE, [old.concat(['note'])], 'data under an empty J header'],
    [NINE.concat(['Review', '', 'Delivery']), [old.concat(['approved', 7])], 'a number under an empty K header']
  ].forEach(function (c) {
    const r = conflicted(c[0], c[1]);
    eq(r.saved, { success: false, error: 'SCHEMA_CONFLICT' }, c[2]);
    eq([JSON.stringify(r.tab.rows) === r.before, r.w.mails.length], [true, 0], c[2] + ': not one cell changed');
    eq([r.history.success, r.history.decisions[0].review, r.history.decisions[0].delivery], [true, '', ''], c[2] + ': foreign cells not returned');
  });
});

test('schema: history of a tab with fewer columns than the script has still reads, writing nothing foreign', function () {
  const w = makeWorld();
  const tab = w.addSheet('Agent', [NINE.concat(['Review', 'Mine']), ['t', 'agent', '900', 'TRUE', 'BTC', 'm', 's', 'r', '', 'approved', 'x']], 11);
  const r = w.post({ action: 'history', limit: 5, detail: true });
  eq([r.success, r.decisions[0].coins, tab.rows[0].length], [true, ['BTC'], 11], 'read only');
});

test('schema: old 9 and 10 column tabs gain only the missing headers and keep every old row', function () {
  [[NINE, ''], [NINE.concat(['Review']), 'approved']].forEach(function (c) {
    const w = makeWorld();
    const row = ['2026-11-19T05:17:00Z', 'agent', '900', 'FALSE', '', '', 's', 'r', ''].concat(c[1] ? [c[1]] : []);
    const tab = w.addSheet('Agent', [c[0], row]);
    const before = JSON.stringify(tab.rows[1]);
    eq(w.post(keyed('1', ['2026-11-20:BTC'])).delivery, 'SENT', 'saved');
    eq(tab.rows[0].slice(9), ['Review', 'Alert keys', 'Delivery'], 'headers');
    eq(JSON.stringify(tab.rows[1]), before, 'the old row is unchanged');
  });
});

function brief(key) { const b = { action: 'report', subject: 's', summary_html: '<p>x</p>', html: '<p>y</p>' }; if (key) b.report_key = key; return b; }

test('brief: the same report key is e-mailed once, also on a workflow re-run', function () {
  const w = makeWorld();
  eq(w.post(brief('77:decided')), { success: true, emailed: true, delivery: 'SENT' }, 'first');
  eq(w.post(brief('77:decided')), { success: true, duplicate: true, delivery: 'SENT' }, 'second');
  eq(w.post(brief('78:decided')).delivery, 'SENT', 'another run');
  eq(w.mails.length, 2, 'mails');
});

test('brief: a failed e-mail request is UNCERTAIN and is not retried', function () {
  const w = makeWorld();
  w.failNextMail = true;
  eq(w.post(brief('77:decided')), { success: true, emailed: false, delivery: 'UNCERTAIN' }, 'first');
  eq(w.post(brief('77:decided')), { success: true, duplicate: true, delivery: 'UNCERTAIN' }, 'second');
  eq(w.mails.length, 0, 'mails');
});

test('brief: without a report key it is sent each time, and only the latest keys are kept', function () {
  const w = makeWorld();
  w.post(brief());
  w.post(brief());
  eq(w.mails.length, 2, 'no key');
  for (let i = 0; i < 70; i++) w.post(brief(i + ':decided'));
  eq(JSON.parse(w.props.REPORT_STATES).length, 60, 'remembered keys');
});

// ---- run ------------------------------------------------------------------------------------------------------

const results = cases.map(function (c) {
  try {
    c.fn();
    return { name: c.name, ok: true, detail: '' };
  } catch (err) {
    return { name: c.name, ok: false, detail: String(err && err.message ? err.message : err) };
  }
});
process.stdout.write(JSON.stringify({ results: results }));
process.exit(results.every(function (r) { return r.ok; }) ? 0 : 1);
