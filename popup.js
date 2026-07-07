// ─── Constants ────────────────────────────────────────────────────────────────
const SKINPORT_API  = 'https://api.skinport.com/v1/account/transactions';
const SHEETS_API    = 'https://sheets.googleapis.com/v4/spreadsheets';
const FRANKFURTER   = 'https://api.frankfurter.app/latest?from=EUR&to=SEK,USD';

// Column indices (0-based): J=9 is Float, F=5 Sell€, G=6 SellSEK, H=7 SellUSD, I=8 SellDate, A=0 Name
const COL = { NAME: 0, FLOAT: 9, SELL_EUR: 5, SELL_SEK: 6, SELL_USD: 7, SELL_DATE: 8 };

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─── DOM refs ─────────────────────────────────────────────────────────────────
const dot           = document.getElementById('dot');
const statusText    = document.getElementById('status-text');
const statFetched   = document.getElementById('stat-fetched');
const statMatched   = document.getElementById('stat-matched');
const statUpdated   = document.getElementById('stat-updated');
const logEl         = document.getElementById('log');
const btnSync       = document.getElementById('btn-sync');
const btnTest       = document.getElementById('btn-test');
const btnClearToken = document.getElementById('btn-clear-token');
const btnListings   = document.getElementById('btn-listings');
const btnSave       = document.getElementById('btn-save-settings');
const inputClientId = document.getElementById('sp-client-id');
const inputSecret   = document.getElementById('sp-client-secret');
const inputSheetId  = document.getElementById('sheet-id');
const inputSheetTab = document.getElementById('sheet-tab');

// ─── Logging ──────────────────────────────────────────────────────────────────
function log(msg, type = '') {
  const line = document.createElement('div');
  line.className = type;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

// ─── UI helpers ───────────────────────────────────────────────────────────────
function setStatus(state, text) {
  dot.className = 'dot ' + (state === 'ok' ? 'green' : state === 'err' ? 'red' : 'yellow');
  statusText.textContent = text;
}

function setBusy(busy) {
  btnSync.disabled = busy;
  btnTest.disabled = busy;
}

function updateStats(fetched, matched, updated) {
  if (fetched  != null) statFetched.textContent  = fetched;
  if (matched  != null) statMatched.textContent  = matched;
  if (updated  != null) statUpdated.textContent  = updated;
}

// ─── Settings ─────────────────────────────────────────────────────────────────
async function saveSettings() {
  const settings = {
    spClientId:     inputClientId.value.trim(),
    spClientSecret: inputSecret.value.trim(),
    sheetId:        inputSheetId.value.trim(),
    sheetTab:       inputSheetTab.value.trim() || 'Investment',
  };
  await chrome.storage.local.set({ settings });
  log('Settings saved.', 'ok');
}

async function loadSettings() {
  const r = await chrome.storage.local.get('settings');
  const s = r.settings || {};
  const cfg = (typeof CONFIG !== 'undefined') ? CONFIG : {};
  inputClientId.value = s.spClientId     || cfg.spClientId     || '';
  inputSecret.value   = s.spClientSecret || cfg.spClientSecret || '';
  inputSheetId.value  = s.sheetId        || cfg.sheetId        || '';
  inputSheetTab.value = s.sheetTab       || cfg.sheetTab       || 'Investment';
  return s;
}

async function getSettings() {
  const r = await chrome.storage.local.get('settings');
  return r.settings || {};
}

// ─── Google OAuth token ───────────────────────────────────────────────────────
async function getGoogleToken(interactive = true) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, token => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(token);
    });
  });
}

// ─── Skinport fetch ───────────────────────────────────────────────────────────
async function fetchSkinportSales(clientId, clientSecret) {
  const auth  = btoa(`${clientId}:${clientSecret}`);
  let sales   = [];
  let page    = 1;
  let pages   = 1;

  while (page <= pages) {
    const params = new URLSearchParams({ page, limit: 100, order: 'desc' });
    const resp = await fetch(`${SKINPORT_API}?${params}`, {
      headers: {
        'Authorization':   `Basic ${auth}`,
        'Accept-Encoding': 'br',
      }
    });

    if (resp.status === 429) {
      log('Rate limited by Skinport — waiting 10s…', 'err');
      await sleep(10000);
      continue;
    }
    if (!resp.ok) throw new Error(`Skinport API error: HTTP ${resp.status}`);

    const json = await resp.json();
    pages = json.pagination?.pages ?? 1;

    // Filter only completed credit+item transactions (= your sales)
    const pageSales = (json.data || []).filter(
      t => t.type === 'credit' && t.sub_type === 'item' && t.status === 'complete'
    );
    // Log first transaction in detail so we can verify fee handling
    if (page === 1 && pageSales.length > 0) {
      const t = pageSales[0];
      log(`Sample tx: amount=${t.amount} fee=${t.fee} item_amount=${t.items?.[0]?.amount}`, 'info');
    }
    sales.push(...pageSales);
    log(`Page ${page}/${pages} — ${pageSales.length} sales`, 'info');
    page++;
    if (page <= pages) await sleep(800);
  }

  return sales;
}

// ─── Flatten sales to item rows ───────────────────────────────────────────────
function flattenSales(transactions) {
  const rows = [];
  for (const t of transactions) {
    const items = t.items || [];
    for (const item of items) {
      const wear = item.wear != null ? String(item.wear) : '';
      // Subtract fee to get net payout
      const grossEur = items.length > 1
        ? +((t.amount / items.length).toFixed(2))
        : t.amount ?? item.amount ?? 0;
      const feeEur = items.length > 1
        ? +((( t.fee ?? 0) / items.length).toFixed(2))
        : t.fee ?? 0;
      const netEur = +(grossEur - feeEur).toFixed(2);
      rows.push({
        name:      item.market_hash_name || '',
        float:     wear,
        sell_eur:  netEur,
        sell_date: t.created_at ? t.created_at.slice(0, 10) : '',
      });
    }
  }
  return rows;
}

// ─── Match key: name only if no float, name+float if float exists ─────────────
function matchKey(name, float) {
  if (!float || float === 'null' || float === '') return `${name}||nofloat`;
  const f = parseFloat(float).toFixed(6);
  return `${name}||${f}`;
}

// ─── Exchange rates ───────────────────────────────────────────────────────────
async function getRates() {
  try {
    const resp = await fetch(FRANKFURTER);
    const json = await resp.json();
    return { sek: json.rates.SEK, usd: json.rates.USD };
  } catch {
    log('Rate fetch failed — using fallback rates', 'err');
    return { sek: 11.0, usd: 1.08 };
  }
}

// ─── Read sheet (all rows) ────────────────────────────────────────────────────
async function readSheet(token, sheetId, sheetTab) {
  const range  = encodeURIComponent(`${sheetTab}!A:J`);
  const url    = `${SHEETS_API}/${sheetId}/values/${range}`;
  const resp   = await fetch(url, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (!resp.ok) throw new Error(`Sheets read error: HTTP ${resp.status}`);
  const json = await resp.json();
  return json.values || [];  // array of rows (each row = array of cell values)
}

// ─── Batch update sheet ───────────────────────────────────────────────────────
async function batchUpdateSheet(token, sheetId, sheetTab, updates) {
  // amount from Skinport is in SEK — convert to EUR and USD
  const data = updates.flatMap(u => {
    const sek = u.sell_eur; // actually SEK despite the field name
    const eur = +(sek / u.rates.sek).toFixed(2);
    const usd = +(eur * u.rates.usd).toFixed(2);
    return [
      { range: `${sheetTab}!F${u.rowIndex + 1}`, values: [[ eur ]] },
      { range: `${sheetTab}!G${u.rowIndex + 1}`, values: [[ sek ]] },
      { range: `${sheetTab}!H${u.rowIndex + 1}`, values: [[ usd ]] },
      { range: `${sheetTab}!I${u.rowIndex + 1}`, values: [[ u.sell_date ]] },
    ];
  });

  const resp = await fetch(`${SHEETS_API}/${sheetId}/values:batchUpdate`, {
    method:  'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      valueInputOption: 'USER_ENTERED',
      data,
    })
  });
  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Sheets write error: ${err}`);
  }
  return await resp.json();
}

async function clearGoogleToken() {
  return new Promise(resolve => {
    chrome.identity.getAuthToken({ interactive: false }, token => {
      if (token) {
        // Revoke from Google's servers too
        fetch(`https://accounts.google.com/o/oauth2/revoke?token=${token}`);
        chrome.identity.removeCachedAuthToken({ token }, () => {
          log('Google token cleared — next sync will re-authenticate.', 'ok');
          resolve();
        });
      } else {
        log('No cached token found.', 'info');
        resolve();
      }
    });
  });
}
async function testConnection() {
  setBusy(true);
  setStatus('yellow', 'Testing…');
  try {
    const s = await getSettings();
    if (!s.spClientId || !s.spClientSecret) throw new Error('Enter Skinport credentials in Settings first');
    if (!s.sheetId) throw new Error('Enter Sheet ID in Settings first');

    // Test Skinport
    log('Testing Skinport API…', 'info');
    const auth = btoa(`${s.spClientId}:${s.spClientSecret}`);
    const resp = await fetch(`${SKINPORT_API}?page=1&limit=1`, {
      headers: { 'Authorization': `Basic ${auth}`, 'Accept-Encoding': 'br' }
    });
    if (!resp.ok) throw new Error(`Skinport: HTTP ${resp.status}`);
    log('Skinport ✓', 'ok');

    // Test Google Sheets
    log('Testing Google Sheets access…', 'info');
    const token = await getGoogleToken(true);
    const tab   = s.sheetTab || 'Investment';
    const range = encodeURIComponent(`${tab}!A1:A1`);
    const sresp = await fetch(`${SHEETS_API}/${s.sheetId}/values/${range}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!sresp.ok) {
      const errText = await sresp.text();
      throw new Error(`Sheets: HTTP ${sresp.status} — ${errText}`);
    }
    log('Google Sheets ✓', 'ok');

    setStatus('ok', 'All connections OK');
  } catch (e) {
    setStatus('err', e.message);
    log(`Error: ${e.message}`, 'err');
  }
  setBusy(false);
}

// ─── Main sync ────────────────────────────────────────────────────────────────
async function syncToSheet() {
  setBusy(true);
  updateStats(0, 0, 0);
  setStatus('yellow', 'Syncing…');

  try {
    const s = await getSettings();
    if (!s.spClientId || !s.spClientSecret) throw new Error('Enter Skinport credentials in Settings first');
    if (!s.sheetId) throw new Error('Enter Sheet ID in Settings first');
    const sheetTab = s.sheetTab || 'Investment';

    // 1. Fetch exchange rates
    log('Fetching exchange rates…', 'info');
    const rates = await getRates();
    log(`Rates: 1€ = ${rates.sek} SEK / ${rates.usd} USD`, 'info');

    // 2. Fetch Skinport sales
    log('Fetching Skinport sales…', 'info');
    const transactions = await fetchSkinportSales(s.spClientId, s.spClientSecret);
    const sales = flattenSales(transactions);
    log(`Fetched ${sales.length} completed sales`, 'ok');
    updateStats(sales.length, null, null);

    if (!sales.length) {
      setStatus('ok', 'No sales found');
      setBusy(false);
      return;
    }

    // 3. Read sheet
    log('Reading sheet…', 'info');
    const token = await getGoogleToken(true);
    const rows  = await readSheet(token, s.sheetId, sheetTab);
    log(`Sheet has ${rows.length} rows`, 'info');

    const matchMap = {};
    rows.forEach((row, i) => {
      const name  = (row[COL.NAME]  || '').toString().trim();
      const float = (row[COL.FLOAT] || '').toString().trim();
      const existing = (row[COL.SELL_EUR] || '').toString().trim();
      if (name && !existing) {
        // Only add unsynced rows
        const key = matchKey(name, float);
        if (!matchMap[key]) matchMap[key] = [];
        matchMap[key].push(i);
      }
    });

    // 5. Match sales to rows
    const updates = [];
    let matched = 0;
    let skipped = 0;

    for (const sale of sales) {
      const key   = matchKey(sale.name, sale.float);
      const queue = matchMap[key];
      if (!queue || queue.length === 0) {
        log(`No match for "${sale.name}" float:${sale.float}`, 'err');
        skipped++;
        continue;
      }
      const rowIndex = queue.shift(); // take first available unsynced row
      updates.push({ rowIndex, ...sale, rates });
      matched++;
    }

    updateStats(null, matched, null);
    log(`${matched} rows matched, ${skipped} skipped`, matched > 0 ? 'ok' : 'err');

    if (!updates.length) {
      setStatus('ok', 'Nothing new to update');
      setBusy(false);
      return;
    }

    // 6. Write to sheet
    log(`Writing ${updates.length} rows to sheet…`, 'info');
    if (updates.length > 0) log(`Sample write: €${updates[0].sell_eur} → F=${updates[0].sell_eur}, G=${+(updates[0].sell_eur * rates.sek).toFixed(2)}, H=${+(updates[0].sell_eur * rates.usd).toFixed(2)}`, 'info');
    await batchUpdateSheet(token, s.sheetId, sheetTab, updates);
    updateStats(null, null, updates.length);
    setStatus('ok', `Synced ${updates.length} rows`);
    log(`Done! ${updates.length} rows updated.`, 'ok');

  } catch (e) {
    setStatus('err', e.message);
    log(`Error: ${e.message}`, 'err');
  }

  setBusy(false);
}

// ─── Fetch my listed items ────────────────────────────────────────────────────
async function fetchListedItems() {
  setBusy(true);
  setStatus('yellow', 'Fetching listings…');
  log('Fetching your listed items…', 'info');
  try {
    const resp = await fetch('https://skinport.com/api/inventory/listed', {
      credentials: 'include',
      headers: {
        'accept':   'application/json, text/plain, */*',
        'referer':  'https://skinport.com/myitems/listed',
      }
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data.success && data.message === 'MUST_LOGIN') {
      throw new Error('Not logged in — open skinport.com and sign in first');
    }

    const items = Array.isArray(data) ? data : (data.items || data.data || []);
    if (!items.length) {
      log('No listed items found.', 'info');
      setStatus('ok', 'No active listings');
      setBusy(false);
      return;
    }

    // Log each item
    log(`─── ${items.length} active listings ───`, 'ok');
    let total = 0;
    for (const item of items) {
      const name  = item.marketHashName || item.market_hash_name || item.name || '';
      const rawPrice = item.price ?? item.salePrice ?? item.listing_price ?? 0;
      const price = +(rawPrice / 100).toFixed(2);
      const wear  = item.wear ?? item.float ?? '';
      const currency = item.currency || 'SEK';
      total += price;
      log(`${name}${wear ? ` [${parseFloat(wear).toFixed(4)}]` : ''} — ${price} ${currency}`, 'info');
    }
    log(`─── Total listed value: ${total.toFixed(2)} SEK ───`, 'ok');
    setStatus('ok', `${items.length} items listed`);
    updateStats(null, items.length, null);

  } catch (e) {
    setStatus('err', e.message);
    log(`Error: ${e.message}`, 'err');
  }
  setBusy(false);
}

// ─── Event listeners ──────────────────────────────────────────────────────────
btnSync.addEventListener('click', syncToSheet);
btnTest.addEventListener('click', testConnection);
btnClearToken.addEventListener('click', clearGoogleToken);
btnListings.addEventListener('click', fetchListedItems);
btnSave.addEventListener('click', saveSettings);

// ─── Init ─────────────────────────────────────────────────────────────────────
loadSettings();
