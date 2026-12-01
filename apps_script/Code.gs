/**
 * Crypto Watch Agent: Google Apps Script web app.
 *
 * Four actions, all sent as a POST with a JSON body to  <web app URL>?key=<KEY>
 *   history   returns the agent's own recent decisions from the Agent tab (the agent's memory)
 *   save      adds one row to the Agent tab and, when alert is true, sends an email. The row has 12 cells; "Alert keys" and
 *             "Delivery" (K, L) hold the idempotency keys and the e-mail state: PENDING, SENT, UNCERTAIN or NOT_REQUIRED. The cell "Review",
 *             is the agent's short review status (at most 200 characters). It is optional: a save without a "review" field still
 *             works and leaves the cell empty. An Agent tab that has only the old 9 columns gets the header "Review" added in
 *             column J on the next call; the rows already there are not touched, and the history action reads old and new rows alike.
 *   report    emails the executive brief: the brief itself as the HTML body and the full interactive HTML page as an attachment
 *   append    adds rows to one of three extra tabs: market_data (the Kraken numbers per coin), cross_asset
 *             (correlation between coins) and scenarios (every scenario result). Only these three tab names are
 *             accepted, so a request can never create or change any other tab.
 *
 * Deploy: Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone.
 * After EVERY change: Deploy > Manage deployments > edit > Version: New version > Deploy.
 *
 * Script Properties (Project Settings > Script properties). Nothing secret is stored in this file:
 *   KEY             a long random string (at least 16 characters); the same string goes in the SHEET_URL secret
 *   SPREADSHEET_ID  the id of the Google Sheet (the part of its URL between /d/ and /edit)
 *   EMAIL_TO        optional; defaults to the account that owns this script
 *   SIGNING_KEY     required: a second random string (at least 16 characters), never part of the URL. Every request must be signed with
 *                   it (the SHEET_SIGNING_KEY secret of the workflows holds the same string); without it every request is refused
 *   USED_NONCES, REPORT_STATES   written by this script (replay protection, once-only brief); do not edit
 *
 * Every reply is JSON: {success: true, ...} or {success: false, error: "CODE"}. Replies never contain the key.
 * Run IDs: when a save or an append carries a run ID that is already in that tab's Run ID column (a GitHub "Re-run jobs"
 * keeps the same run ID), nothing is written and no email is sent, and the reply is {success: true, duplicate: true}.
 * A payload with no run ID, or with the default "local", is never treated as a duplicate.
 * Cells are written as text, so a message that starts with "=" is never run as a formula.
 */

const SHEET_NAME = 'Agent';
const HEADERS = ['Time (UTC)', 'Version', 'Run ID', 'Alert', 'Coins', 'Message', 'Sources', 'Reasoning', 'Blocked reason', 'Review', 'Alert keys', 'Delivery'];
const MAX_REVIEW_CHARS = 200;   // the Review cell; agent.py sends at most this many
const MAX_BODY_CHARS = 20000;
const MAX_REPORT_CHARS = 600000;   // the executive brief page, sent only with action "report"
const MAX_SUMMARY_CHARS = 100000;   // the email body; Gmail clips an HTML email near 102 KB, and report.py keeps it under 90 KB
const MAX_TEXT_CHARS = 1000;
const MAX_HISTORY_ROWS = 20;
const MIN_KEY_LENGTH = 16;
const MAX_APPEND_ROWS = 60;
const NO_RUN_ID = 'local';   // what agent.py sends when GITHUB_RUN_ID is not set; it is not a real run, so it is never a duplicate
const LOCK_WAIT_MS = 30000;
const SIGNATURE_AGE_S = 600;    // how old (or how far ahead) a signed request may be
const MAX_USED_NONCES = 150;    // nonces remembered at once; a script property holds about 9 KB
const MAX_REPORT_KEYS = 60;     // how many report keys are remembered
// The extra tabs. The header row is written once, when the tab is created. Rows must have exactly this many cells.
const EXTRA_TABS = {
  market_data: ['Time (UTC)', 'Run ID', 'Version', 'Coin', 'As of (UTC day)', 'Last close (USD)', 'Daily return %',
    'Volatility 30d (daily %)', 'Distance from 30d avg %', 'Max drawdown 30d %', 'Rank: volatility', 'Rank: distance',
    'Rank: drawdown', 'Alert breaches', 'Trend', 'Change 30d %', 'Change 60d %', 'Volume vs 30d avg (x)', 'Rank: volume',
    'Context flags', 'Relative strength vs group %', 'Rank: relative strength', 'History days', 'Status'],
  cross_asset: ['Time (UTC)', 'Run ID', 'Version', 'As of (UTC day)', 'Pair', 'Correlation 30d', 'Rank', 'Flag'],
  context_data: ['Time (UTC)', 'Run ID', 'Version', 'Coin', 'Kraken mid (USD)', 'Spread %', 'Bid depth in band (USD)',
    'Ask depth in band (USD)', 'Depth band % of price', 'Funding rate % per hour', 'Funding pays', 'Open interest (USD, approx)', 'Implied vol % (annualised)',
    'Implied vol rank (1y)', 'Market volume 24h (USD)', 'Market volume vs 30d avg (x)', 'Market volume rank', 'CoinGecko price (USD)',
    'Price difference %', 'Fear and greed', 'Fear and greed label', 'Alert-rank days %', 'Alert episodes', 'Context flags', 'Status'],
  scenarios: ['Time (UTC)', 'Run ID', 'Version', 'No.', 'Scenario', 'Result', 'Expected', 'Alert', 'Coins', 'Message',
    'Sources', 'Blocked reason', 'AI calls'],
};

function doGet() {
  return reply_({ success: false, error: 'POST_REQUIRED' });
}

function doPost(e) {
  try {
    const props = PropertiesService.getScriptProperties();
    const key = String(props.getProperty('KEY') || '').trim();
    const supplied = e && e.parameter ? String(e.parameter.key || '') : '';
    if (key.length < MIN_KEY_LENGTH || supplied !== key) return reply_({ success: false, error: 'UNAUTHORIZED' });

    // Every action also needs a signature made with SIGNING_KEY. Without that property nothing is read, written or sent.
    const signingKey = String(props.getProperty('SIGNING_KEY') || '').trim();
    if (signingKey.length < MIN_KEY_LENGTH) return reply_({ success: false, error: 'SIGNING_NOT_CONFIGURED' });

    const contents = e.postData ? e.postData.contents : '';
    if (typeof contents !== 'string' || contents.length === 0 || contents.length > MAX_REPORT_CHARS) return reply_({ success: false, error: 'INVALID_REQUEST' });
    const refused = signatureError_(e.parameter, contents, signingKey, props);
    if (refused) return reply_({ success: false, error: refused });
    let request;
    try {
      request = JSON.parse(contents);
    } catch (ignored) {
      return reply_({ success: false, error: 'INVALID_REQUEST' });
    }
    if (request === null || typeof request !== 'object' || Array.isArray(request)) return reply_({ success: false, error: 'INVALID_REQUEST' });
    if (request.action !== 'report' && contents.length > MAX_BODY_CHARS) return reply_({ success: false, error: 'INVALID_REQUEST' });

    if (request.action === 'history') return reply_(history_(request, props));
    if (request.action === 'save') return reply_(save_(request, props));
    if (request.action === 'report') return reply_(report_(request, props));
    if (request.action === 'append') return reply_(append_(request, props));
    return reply_({ success: false, error: 'INVALID_ACTION' });
  } catch (err) {
    console.error('doPost failed: ' + (err && err.name ? err.name : 'Error'));   // never log the request or the key
    return reply_({ success: false, error: 'INTERNAL_ERROR' });
  }
}

// '' when the request is signed with SIGNING_KEY, fresh and not seen before; otherwise the error code. The query parameters are ts
// (seconds), nonce (32 hex characters) and sig: HMAC-SHA256 over "ts.nonce.body". A used nonce is stored in the script properties, under
// the script lock, until its time stamp is too old to be accepted anyway. The store is bounded: when it is full, requests are refused and
// nothing is dropped early.
function signatureError_(params, contents, signingKey, props) {
  const ts = String(params.ts || ''), nonce = String(params.nonce || ''), given = String(params.sig || '');
  if (!/^[0-9]{1,12}$/.test(ts) || !/^[0-9a-f]{32}$/.test(nonce)) return 'UNAUTHORIZED';
  const now = Date.now() / 1000;
  if (Math.abs(now - Number(ts)) > SIGNATURE_AGE_S) return 'UNAUTHORIZED';
  const expected = Utilities.computeHmacSha256Signature(ts + '.' + nonce + '.' + contents, signingKey, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
  let difference = expected.length ^ given.length;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  if (difference !== 0) return 'UNAUTHORIZED';
  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_WAIT_MS);
  try {
    const used = JSON.parse(props.getProperty('USED_NONCES') || '[]').filter(function (pair) { return pair[1] >= now - SIGNATURE_AGE_S; });
    if (used.some(function (pair) { return pair[0] === nonce; })) return 'UNAUTHORIZED';
    if (used.length >= MAX_USED_NONCES) return 'REPLAY_STORE_FULL';
    props.setProperty('USED_NONCES', JSON.stringify(used.concat([[nonce, Number(ts)]])));
  } finally {
    lock.releaseLock();
  }
  return '';
}

function reply_(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
}

function clean_(value) {
  return String(value === null || value === undefined ? '' : value).slice(0, MAX_TEXT_CHARS);
}

// The run ID to guard, or '' when the payload has none (empty, or the "local" default).
function runKey_(value) {
  const id = clean_(value).trim();
  return id === NO_RUN_ID ? '' : id;
}

// Runs work() with the script lock taken when there is a run ID, so two calls with the same run ID cannot both pass the check.
function withRunLock_(runId, work) {
  if (!runId) return work();
  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_WAIT_MS);
  try {
    return work();
  } finally {
    lock.releaseLock();
  }
}

// True when the tab already has this run ID. Reads only the Run ID column (the header row is skipped).
function hasRunId_(sheet, headers, runId) {
  const last = sheet.getLastRow();
  if (last < 2) return false;
  const column = headers.indexOf('Run ID') + 1;
  return sheet.getRange(2, column, last - 1, 1).getValues().some(function (r) { return String(r[0]).trim() === runId; });
}

function sheet_(props) {
  const id = String(props.getProperty('SPREADSHEET_ID') || '').trim();
  const spreadsheet = SpreadsheetApp.openById(id);
  // The tab name is matched without regard to letter case, so "agent" and "Agent" are the same tab.
  const wanted = SHEET_NAME.toLowerCase();
  let sheet = spreadsheet.getSheets().filter(function (s) { return s.getName().trim().toLowerCase() === wanted; })[0];
  if (!sheet) sheet = spreadsheet.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS);
  return sheet;
}

// Columns J to L ("Review", "Alert keys", "Delivery") were added after the first 9. This checks all three before anything is written:
// each must carry its own header, or have an empty header and no data below it. Only then are missing headers (and columns) added; existing
// rows are never changed. False, with nothing written, when one of the columns holds anything else.
function prepareColumns_(sheet) {
  const first = HEADERS.indexOf('Review') + 1;
  const present = Math.max(0, Math.min(sheet.getMaxColumns(), HEADERS.length) - first + 1);
  const found = present ? sheet.getRange(1, first, 1, present).getValues()[0] : [];
  const last = sheet.getLastRow();
  const missing = [];
  for (let column = first; column <= HEADERS.length; column++) {
    const value = found[column - first];
    const header = String(value === undefined || value === null ? '' : value).trim();
    if (header === HEADERS[column - 1]) continue;
    if (header !== '') return false;
    if (column - first < present && last > 1 &&
        sheet.getRange(2, column, last - 1, 1).getValues().some(function (r) { return String(r[0]) !== ''; })) return false;
    missing.push(column);
  }
  if (missing.length && sheet.getMaxColumns() < HEADERS.length) sheet.insertColumnsAfter(sheet.getMaxColumns(), HEADERS.length - sheet.getMaxColumns());
  missing.forEach(function (column) { sheet.getRange(1, column).setValue(HEADERS[column - 1]); });
  return true;
}

// The agent's memory: the last `limit` rows, oldest first.
function history_(request, props) {
  const limit = Math.min(Math.max(Number(request.limit) || 5, 1), MAX_HISTORY_ROWS);
  const sheet = sheet_(props);
  const ours = prepareColumns_(sheet);   // reading stays possible with foreign columns; their content is then not returned
  const last = sheet.getLastRow();
  if (last < 2) return { success: true, decisions: [] };
  const first = Math.max(2, last - limit + 1);
  const rows = sheet.getRange(first, 1, last - first + 1, Math.min(sheet.getMaxColumns(), HEADERS.length)).getValues();
  const decisions = rows.map(function (row) {
    const decision = {
      time: String(row[0]),
      alert: String(row[3]).toUpperCase() === 'TRUE',
      coins: String(row[4]).split(',').map(function (s) { return s.trim(); }).filter(Boolean),
      message: String(row[5]),
      sources: String(row[6]).split('|').map(function (s) { return s.trim(); }).filter(Boolean),
    };
    if (request.detail === true) {   // only the executive brief asks for these; the agent's memory stays small
      decision.version = String(row[1]);
      decision.run_id = String(row[2]);
      decision.reasoning = String(row[7]);
      decision.blocked_reason = String(row[8]);
      decision.review = ours ? String(row[9] || '') : '';
      decision.delivery = ours ? String(row[11] || '') : '';
    }
    return decision;
  });
  return { success: true, decisions: decisions };
}

// The Delivery states of an alert row. PENDING is written before the e-mail is asked for, so a run that stops in between leaves a row that
// says the delivery is not known. UNCERTAIN: asking for the e-mail failed, and it may or may not have gone out. Neither is ever retried by
// code: a person checks the inbox and corrects the row.
const HELD_STATES = ['PENDING', 'SENT', 'UNCERTAIN'];

// The (Alert keys, Delivery) pairs of every row. An alert row saved by an older version has neither: it was e-mailed when it was saved, so
// it counts as SENT, with one key per coin for the day before its time (the data day of a daily run).
function deliveries_(sheet) {
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, HEADERS.length).getValues().map(function (row) {
    const keys = String(row[10] || ''), state = String(row[11] || '');
    if (keys || state || String(row[3]).toUpperCase() !== 'TRUE') return [keys, state];
    const saved = new Date(String(row[0]));
    if (isNaN(saved.getTime())) return ['', ''];
    const day = new Date(saved.getTime() - 86400000).toISOString().slice(0, 10);
    return [String(row[4]).split(',').map(function (c) { return day + ':' + c.trim(); }).join(', '), 'SENT'];
  });
}

// The Delivery state of the row that holds this run ID.
function deliveryOfRun_(sheet, runId) {
  const last = sheet.getLastRow();
  const ids = sheet.getRange(2, HEADERS.indexOf('Run ID') + 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).trim() === runId) return String(sheet.getRange(i + 2, HEADERS.indexOf('Delivery') + 1, 1, 1).getValues()[0][0] || '');
  }
  return '';
}

// The state of an earlier alert that already holds every one of these keys, or '' when at least one key is new.
function heldAlert_(sheet, keys) {
  const held = {};
  deliveries_(sheet).forEach(function (pair) {
    const state = String(pair[1]);
    if (HELD_STATES.indexOf(state) < 0) return;
    String(pair[0]).split(',').forEach(function (k) {
      const key = k.trim();
      if (key && held[key] !== 'UNCERTAIN' && held[key] !== 'PENDING') held[key] = state;
    });
  });
  if (!keys.every(function (k) { return held[k]; })) return '';
  return keys.map(function (k) { return held[k]; }).filter(function (s) { return s !== 'SENT'; })[0] || 'SENT';
}

// One row per decision, and an email when there is an alert.
function save_(request, props) {
  if (typeof request.alert !== 'boolean' || !Array.isArray(request.coins) || !Array.isArray(request.sources)) {
    return { success: false, error: 'INVALID_PAYLOAD' };
  }
  const keys = request.alert && Array.isArray(request.alert_keys) ? request.alert_keys.map(function (k) { return clean_(k).trim(); }).filter(Boolean) : [];
  const row = [
    clean_(request.time), clean_(request.version), clean_(request.run_id), request.alert ? 'TRUE' : 'FALSE',
    request.coins.map(clean_).join(', '), clean_(request.message), request.sources.map(clean_).join(' | '),
    clean_(request.reasoning), clean_(request.blocked_reason), clean_(request.review).slice(0, MAX_REVIEW_CHARS),
    keys.join(', '), request.alert ? 'PENDING' : 'NOT_REQUIRED',
  ];
  const runId = runKey_(row[2]);
  // The lock makes the checks and the write one step, so two runs cannot both record and send the same alert.
  return withRunLock_(runId || (keys.length ? keys.join(',') : ''), function () {
    const sheet = sheet_(props);
    if (!prepareColumns_(sheet)) return { success: false, error: 'SCHEMA_CONFLICT' };   // columns J to L are not ours: write nothing
    if (runId && hasRunId_(sheet, HEADERS, runId)) {
      const earlier = request.alert ? deliveryOfRun_(sheet, runId) : '';
      // The state is reported only when the earlier alert is not known to have gone out.
      return earlier === 'PENDING' || earlier === 'UNCERTAIN' ? { success: true, duplicate: true, delivery: earlier } : { success: true, duplicate: true };
    }
    const held = keys.length ? heldAlert_(sheet, keys) : '';
    if (held) return { success: true, duplicate: true, same_alert: true, delivery: held };
    const rowNumber = sheet.getLastRow() + 1;
    sheet.getRange(rowNumber, 1, 1, HEADERS.length).setNumberFormat('@').setValues([row]);
    SpreadsheetApp.flush();
    if (!request.alert) return { success: true, row: rowNumber, emailed: false, delivery: 'NOT_REQUIRED' };

    const to = String(props.getProperty('EMAIL_TO') || '').trim() || Session.getEffectiveUser().getEmail();
    let delivery = 'SENT';
    try {
      MailApp.sendEmail({
        to: to,
        subject: 'Crypto watch alert: ' + row[4],
        body: row[5] + '\n\nCoins: ' + row[4] + '\nSources: ' + row[6] + '\nRun: ' + row[2] + ' (' + row[1] + ')\n\n' +
              'This project is for education only and is not financial advice.',
        name: 'Crypto Watch Agent',
      });
    } catch (err) {
      console.error('alert e-mail not confirmed: ' + (err && err.name ? err.name : 'Error'));
      delivery = 'UNCERTAIN';
    }
    try {
      sheet.getRange(rowNumber, HEADERS.indexOf('Delivery') + 1).setValue(delivery);
      SpreadsheetApp.flush();
    } catch (err) {
      console.error('delivery state not recorded: ' + (err && err.name ? err.name : 'Error'));
      delivery = 'UNCERTAIN';   // the row still says PENDING
    }
    return { success: true, row: rowNumber, emailed: delivery === 'SENT', delivery: delivery };
  });
}

// The executive brief: the brief itself as the email body and the full interactive page as an attachment.
function report_(request, props) {
  const page = request.html;
  const summary = request.summary_html;
  if (typeof page !== 'string' || page.length === 0 || page.length > MAX_REPORT_CHARS ||
      typeof summary !== 'string' || summary.length === 0 || summary.length > MAX_SUMMARY_CHARS) {
    return { success: false, error: 'INVALID_PAYLOAD' };
  }
  const send = function () {
    const to = String(props.getProperty('EMAIL_TO') || '').trim() || Session.getEffectiveUser().getEmail();
    MailApp.sendEmail({
      to: to,
      subject: clean_(request.subject) || 'Crypto watch executive brief',
      body: 'Open this email in an HTML-capable mail program, and open the attached HTML file in a browser for the charts. ' +
            'This project is for education only and is not financial advice.',
      htmlBody: summary,
      attachments: [Utilities.newBlob(page, 'text/html', 'crypto-watch-executive-brief.html')],
      name: 'Crypto Watch Agent',
    });
  };
  const key = clean_(request.report_key).slice(0, 100);
  if (!key) {
    send();
    return { success: true, emailed: true };
  }
  // With a report key the brief is sent at most once: the state is stored before the e-mail is asked for.
  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_WAIT_MS);
  try {
    const stored = JSON.parse(props.getProperty('REPORT_STATES') || '[]');
    const found = stored.filter(function (pair) { return pair[0] === key; })[0];
    if (found) return { success: true, duplicate: true, delivery: found[1] };
    const states = stored.concat([[key, 'PENDING']]).slice(-MAX_REPORT_KEYS);
    props.setProperty('REPORT_STATES', JSON.stringify(states));
    let delivery = 'SENT';
    try {
      send();
    } catch (err) {
      console.error('report e-mail not confirmed: ' + (err && err.name ? err.name : 'Error'));
      delivery = 'UNCERTAIN';
    }
    states[states.length - 1][1] = delivery;
    props.setProperty('REPORT_STATES', JSON.stringify(states));
    return { success: true, emailed: delivery === 'SENT', delivery: delivery };
  } finally {
    lock.releaseLock();
  }
}

// A cell: finite numbers stay numbers (so the Sheet can chart them), everything else is text. Text that starts with
// = + - or @ gets a leading apostrophe, so it is never run as a formula.
function cell_(value) {
  if (typeof value === 'number' && isFinite(value)) return value;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  const text = clean_(value);
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}

// Rows for one of the extra tabs. Only the tab names in EXTRA_TABS are accepted.
function append_(request, props) {
  const headers = Object.prototype.hasOwnProperty.call(EXTRA_TABS, request.tab) ? EXTRA_TABS[request.tab] : null;
  if (!headers || !Array.isArray(request.rows) || request.rows.length === 0 || request.rows.length > MAX_APPEND_ROWS) {
    return { success: false, error: 'INVALID_PAYLOAD' };
  }
  const rows = [];
  for (let i = 0; i < request.rows.length; i++) {
    const row = request.rows[i];
    if (!Array.isArray(row) || row.length !== headers.length) return { success: false, error: 'INVALID_PAYLOAD' };
    rows.push(row.map(cell_));
  }
  // All rows of one request come from one run, so the first row's Run ID stands for the request.
  const runId = runKey_(rows[0][headers.indexOf('Run ID')]);
  return withRunLock_(runId, function () {
    const spreadsheet = SpreadsheetApp.openById(String(props.getProperty('SPREADSHEET_ID') || '').trim());
    let sheet = spreadsheet.getSheetByName(request.tab);
    if (!sheet) {
      sheet = spreadsheet.insertSheet(request.tab);
      sheet.appendRow(headers);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    }
    if (runId && hasRunId_(sheet, headers, runId)) return { success: true, duplicate: true };
    const first = sheet.getLastRow() + 1;
    sheet.getRange(first, 1, rows.length, headers.length).setValues(rows);
    SpreadsheetApp.flush();
    return { success: true, added: rows.length, first_row: first };
  });
}

// Run this ONCE from the editor (Run > authorizeOnce) to grant the Sheet and email permissions.
function authorizeOnce() {
  const props = PropertiesService.getScriptProperties();
  sheet_(props);
  MailApp.getRemainingDailyQuota();
  console.log('Authorized. Sheet reachable: ' + SHEET_NAME);
}
