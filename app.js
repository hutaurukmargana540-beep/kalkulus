// Kaldif - client-side app.js
// Fitur: login lokal, ambil harga dari CoinGecko, prediksi sederhana, simulator trading

// markets URL builder
function marketsUrl(vs_currency='usd', perPage=250){
  // support up to 250 coins per page
  return `https://api.coingecko.com/api/v3/coins/markets?vs_currency=${vs_currency}&order=market_cap_desc&per_page=${perPage}&page=1&price_change_percentage=24h`;
}

// App state
let state = {
  user: null,
  coins: [],
  priceHistory: {}, // coinId -> array of recent prices
  intervalId: null,
  refreshInterval: 10000,
  currency: 'usd',
  usedCache: false,
  demoApplied: false
};

// runtime options
state.persistLocal = true; // enable local persistence (users, sim data, coins)
state.demoMode = false; // if true, use non-real-time demo prices
state._memoryUsers = {};
// sync/stub configuration for future MongoDB integration
state.syncEnabled = false; // server sync disabled for public/static deployment
state.syncEndpoint = ''; // no endpoint configured by default

// default risk / signal thresholds (can be edited in UI)
state.targetProfitPct = 5; // percent
state.stopLossPct = 2; // percent
state.volatilityThresholdPct = 5; // percent absolute change day-over-day
state.safeZonePct = 3; // percent
state.cautionZonePct = 6; // percent

// --- Utilities ---
async function sha256(text){
  try{
    if(window.crypto && crypto.subtle){
      const enc = new TextEncoder();
      const data = enc.encode(text);
      const hash = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(hash)).map(b=>b.toString(16).padStart(2,'0')).join('');
    }
  }catch(e){
    console.warn('WebCrypto SHA-256 unavailable, falling back to plain marker');
  }
  // Fallback: return a plain marker so register/login can still work in non-secure contexts
  return 'PLAIN:'+text;
}

function loadUsers(){
  if(!state.persistLocal) return {};
  try{
    const ls = (typeof localStorage !== 'undefined') ? localStorage : (typeof window !== 'undefined' && window.localStorage) ? window.localStorage : null;
    if(ls){ const s = ls.getItem('kaldif_users'); return s ? JSON.parse(s) : {}; }
    // fallback to in-memory store
    return state._memoryUsers || {};
  }catch(e){ return state._memoryUsers || {}; }
}

function saveUsers(users){
  if(!state.persistLocal) return;
  try{
    const ls = (typeof localStorage !== 'undefined') ? localStorage : (typeof window !== 'undefined' && window.localStorage) ? window.localStorage : null;
    if(ls){ ls.setItem('kaldif_users', JSON.stringify(users)); console.log('DEBUG saveUsers: wrote to localStorage'); return; }
    // fallback: keep in memory on the window so tests can access it
    if(typeof window !== 'undefined'){ window._kaldif_memory_users = users; }
    state._memoryUsers = users; console.log('DEBUG saveUsers: wrote to in-memory');
  }catch(e){ console.warn('Gagal simpan users',e); if(typeof window !== 'undefined'){ window._kaldif_memory_users = users; } state._memoryUsers = users; }
}

function saveUserData(username, data){
  if(!state.persistLocal) return;
  try{
    const ls = (typeof localStorage !== 'undefined') ? localStorage : (typeof window !== 'undefined' && window.localStorage) ? window.localStorage : null;
    if(!ls) return;
    const users = loadUsers(); if(!users[username]) users[username] = {hash: null, data: data}; else users[username].data = data; saveUsers(users);
  }catch(e){ console.warn('Gagal simpan user data',e); }
}

function getUserData(username){
  if(!state.persistLocal) return null;
  try{ const users = loadUsers(); return users[username] ? users[username].data : null; }catch(e){ return null; }
}

function formatCurrency(value){
  if(value === null || value === undefined) return '—';
  if(isNaN(value)) return '—';
  if(state.currency === 'idr'){
    return new Intl.NumberFormat('id-ID', {style:'currency', currency:'IDR', maximumFractionDigits:0}).format(value);
  }
  return new Intl.NumberFormat('en-US', {style:'currency', currency:'USD', maximumFractionDigits:2}).format(value);
}

async function fetchSimplePrice(ids='bitcoin', vs_currencies='usd,idr'){
  const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=${vs_currencies}`;
  const r = await fetch(url);
  if(!r.ok) throw new Error('Gagal ambil harga sederhana');
  return await r.json();
}
async function fetchExchangeRate(from='USD', to='IDR'){
  // using exchangerate.host for free FX rates
  const url = `https://api.exchangerate.host/latest?base=${from}&symbols=${to}`;
  const r = await fetch(url);
  if(!r.ok) throw new Error('Gagal ambil FX rate');
  const j = await r.json();
  if(!j.rates || !j.rates[to]) throw new Error('FX rate tidak tersedia');
  return j.rates[to];
}

async function switchCurrency(newCur){
  if(newCur === state.currency) return;
  try{
    // determine conversion direction and fetch FX rate
    let rate = 1;
    if(state.currency === 'usd' && newCur === 'idr'){
      const r = await fetchExchangeRate('USD','IDR');
      rate = r; // multiply USD -> IDR
    } else if(state.currency === 'idr' && newCur === 'usd'){
      const r = await fetchExchangeRate('USD','IDR');
      rate = 1 / r; // multiply IDR -> USD
    }
    // convert sim balances and stored fiat values
    if(state.sim){
      state.sim.balance = state.sim.balance * rate;
      Object.keys(state.sim.portfolio||{}).forEach(k=>{
        if(state.sim.portfolio[k].fiat) state.sim.portfolio[k].fiat = state.sim.portfolio[k].fiat * rate;
      });
      (state.sim.trades||[]).forEach(t=>{ if(t.fiat) t.fiat = t.fiat * rate; });
      persistSim();
    }
    state.currency = newCur;
    const sel = document.getElementById('currency-select'); if(sel) sel.value = newCur;
    fetchAndUpdate();
  }catch(e){console.error('Gagal switch currency',e); alert('Gagal ganti currency');}
}

// --- Auth ---
async function register(){
  const u = document.getElementById('username').value.trim();
  const p = document.getElementById('password').value;
  if(!u||!p){alert('Isi username & password');return}
  const users = loadUsers();
  if(users[u]){alert('Username sudah ada');return}
  const hp = await sha256(p);
  users[u] = {hash: hp, data: {balance: parseFloat(document.getElementById('start-balance').value||10000), portfolio:{}, trades:[]}};
  saveUsers(users);
  // auto-login after register
  state.user = u; state.sim = users[u].data; showDashboard();
  alert('Terdaftar dan masuk sebagai ' + u);
}

async function login(){
  const u = document.getElementById('username').value.trim();
  const p = document.getElementById('password').value;
  if(!u||!p){alert('Isi username & password');return}
  const users = loadUsers();
  if(!users[u]){alert('User tidak ditemukan');return}
  const hp = await sha256(p);
  if(hp !== users[u].hash){alert('Password salah');return}
  state.user = u;
  // load data
  const data = users[u].data;
  if(data){
    state.sim = data;
  } else {
    state.sim = {balance: parseFloat(document.getElementById('start-balance').value||10000), portfolio:{}, trades:[]};
  }
  showDashboard();
}

function logout(){
  // persist current user sim data if available
  if(state.user && state.sim){ saveUserData(state.user, state.sim); }
  state.user = null;
  state.sim = null;
  if(state.intervalId) clearInterval(state.intervalId);
  const dashEl = document.getElementById('dashboard');
  const authEl = document.getElementById('auth');
  if(dashEl){ dashEl.classList.add('hidden'); dashEl.style.display = 'none'; }
  if(authEl){ authEl.classList.remove('hidden'); authEl.style.display = ''; }
  const logoutBtn = document.getElementById('btn-logout'); if(logoutBtn) logoutBtn.style.display = 'none';
  document.getElementById('user-area').innerHTML = '';
  // disable controls again
  setControlsEnabled(false);
}

// --- UI ---
function showDashboard(){
  const authEl = document.getElementById('auth');
  const dashEl = document.getElementById('dashboard');
  if(authEl){ authEl.classList.add('hidden'); authEl.style.display = 'none'; }
  if(dashEl){ dashEl.classList.remove('hidden'); dashEl.style.display = ''; }
  document.getElementById('user-area').innerHTML = state.user ? `User: ${state.user}` : `Mode: Local (no auth)`;
  const logoutBtn = document.getElementById('btn-logout'); if(logoutBtn) logoutBtn.style.display = state.user ? '' : 'none';
  document.getElementById('sim-amount').value = '';
  document.getElementById('sim-coin').innerHTML = '<option value="">Muat koin...</option>';
  // reflect sim balance in input
  const sb = document.getElementById('start-balance'); if(sb && state.sim) sb.value = state.sim.balance;
  renderPortfolio();
  // initialize a default in-memory sim if none
  if(!state.sim) state.sim = {balance: parseFloat(document.getElementById('start-balance').value||10000), portfolio:{}, trades:[]};
  // Load cached coin data immediately for faster UI (if available)
  const cached = loadPriceCache();
  if(cached && cached.coins && cached.coins.length){
    state.coins = cached.coins.map(c=>Object.assign({}, c));
    state.priceHistory = cached.priceHistory || state.priceHistory || {};
    state.lastUpdate = cached.ts ? new Date(cached.ts) : state.lastUpdate;
    state.usedCache = true;
    ensureZonesExist(); renderCoinsTable(); renderSimControls(); renderHistoricalControls();
  }
  // Then refresh live data in background
  fetchAndUpdate();
  // set interval (respect current input)
  if(state.intervalId) clearInterval(state.intervalId);
  // set refresh interval using new value + unit
  const v = parseInt(document.getElementById('refresh-interval-value').value) || 10;
  const unit = document.getElementById('refresh-interval-unit')?.value || 's';
  const mult = unit === 's' ? 1000 : (unit === 'm' ? 60*1000 : 60*60*1000);
  state.refreshInterval = v * mult;
  // initialize currency selector
  const curSel = document.getElementById('currency-select');
  if(curSel){ curSel.value = state.currency; curSel.addEventListener('change', ()=>{ const nc = curSel.value; switchCurrency(nc); }); }
  state.intervalId = setInterval(fetchAndUpdate, state.refreshInterval);
  // enable controls now that user is logged in
  setControlsEnabled(true);
  // populate historical coin selector and show first coin history
  renderHistoricalControls();
  const histSel = document.getElementById('historical-coin-select'); if(histSel && histSel.value) fetchAndShowHistorical(histSel.value, 10);
  // reflect toggles
  const demoToggle = document.getElementById('toggle-demo-mode'); if(demoToggle) demoToggle.checked = !!state.demoMode;
  // persistence disabled for public/static deployment; no UI toggle to set
  // Server sync disabled for public/static deployment; no UI to initialize
}

function setControlsEnabled(enabled){
  // Inputs and buttons that should be disabled until login
  const selectors = ['currency-select','target-profit','stop-loss','vol-threshold','safe-zone','caution-zone','btn-reset-sim','sim-coin','sim-amount','btn-buy','btn-sell','search-coin','historical-coin-select','btn-show-history'];
  selectors.forEach(id=>{ const el = document.getElementById(id); if(!el) return; el.disabled = !enabled; });
}

function renderPortfolio(){
  const div = document.getElementById('portfolio-details');
  const sim = state.sim || {balance:0,portfolio:{}};
  let html = `<p>Saldo tunai: ${formatCurrency(sim.balance)}</p>`;
  const keys = Object.keys(sim.portfolio);
  let totalPortfolio = 0;
  if(keys.length===0) html += '<p>Tidak ada aset</p>';
  else{
    html += '<ul>' + keys.map(k=>{
      const pos = sim.portfolio[k];
      const coin = state.coins.find(c=>c.id===k);
      const price = coin ? (coin.current_price||0) : 0;
      const currentVal = pos.amount * price;
      totalPortfolio += currentVal;
      return `<li>${k}: ${pos.amount.toFixed(6)} — nilai sekarang ${formatCurrency(currentVal)}</li>`
    }).join('') + '</ul>'
  }
  const totalAccount = sim.balance + totalPortfolio;
  html += `<p>Total portofolio: ${formatCurrency(totalPortfolio)}</p><p><strong>Nilai akun total: ${formatCurrency(totalAccount)}</strong></p>`;
  div.innerHTML = html;
}

// --- Fetch prices ---
async function fetchMarkets(){
  const res = await fetch(marketsUrl(state.currency, 250));
  if(!res.ok) throw new Error('Gagal ambil data');
  const data = await res.json();
  return data; // array
}

async function fetchAndUpdate(){
  try{
    if(state.demoMode){
      // use deterministic dummy coins and a small random walk to simulate movement
      const coins = getDummyCoins();
      state.coins = coins;
      coins.forEach(c=>{
        if(!state.priceHistory[c.id]) state.priceHistory[c.id]=[];
        const hist = state.priceHistory[c.id];
        const lastPrice = hist.length ? hist[hist.length-1] : c.current_price;
        const vol = (Math.random()-0.5) * 0.02; // +/- ~1% small moves
        const newPrice = lastPrice ? (lastPrice * (1 + vol)) : c.current_price;
        hist.push(newPrice);
        if(hist.length>50) hist.shift();
        c.current_price = newPrice;
      });
      ensureZonesExist();
      renderCoinsTable();
      renderSimControls();
      renderHistoricalControls();
      persistCoins();
      return;
    }
    const coins = await fetchMarkets();
    state.coins = coins;
    // record last successful live fetch time so UI can show recency
    state.lastUpdate = new Date();
    // lightweight verification: sample a few coins to ensure prices align with CoinGecko simple price endpoint
    (async ()=>{ try{ await verifyPricesSample(3); }catch(e){ console.warn('Price verification failed',e); } })();
    // save a cache of latest prices AND price histories for offline fallback
    try{
      const toSave = {ts: state.lastUpdate.toISOString(), coins: coins.map(c=>({id:c.id,symbol:c.symbol,name:c.name,current_price:c.current_price,price_change_percentage_24h:c.price_change_percentage_24h,image:c.image})), priceHistory: state.priceHistory };
      savePriceCache(toSave);
      state.usedCache = false;
    }catch(e){ /* ignore */ }
    // update price histories
    coins.forEach(c=>{
      if(!state.priceHistory[c.id]) state.priceHistory[c.id]=[];
      const hist = state.priceHistory[c.id];
      hist.push(c.current_price);
      if(hist.length>50) hist.shift();
    });
    // ensure we have example zones (SAFE/CAUTION/DANGER) in the list
    ensureZonesExist();
    renderCoinsTable();
    renderSimControls();
    persistCoins();
    renderHistoricalControls();
  }catch(e){
    console.error('Gagal ambil data harga dari CoinGecko:', e);
    // Try using cached prices saved from a previous successful fetch
    const cached = loadPriceCache();
    if(cached && cached.coins && cached.coins.length){
      console.warn('Menggunakan cache harga lokal karena fetch gagal');
      state.coins = cached.coins.map(c=>Object.assign({}, c));
      state.lastUpdate = new Date(cached.ts);
      state.usedCache = true;
      // update price histories from cache (append once)
      state.coins.forEach(c=>{
        if(!state.priceHistory[c.id]) state.priceHistory[c.id]=[];
        const hist = state.priceHistory[c.id];
        hist.push(c.current_price);
        if(hist.length>50) hist.shift();
      });
      ensureZonesExist();
      renderCoinsTable();
      renderSimControls();
      persistCoins();
      renderHistoricalControls();
    } else if(state.coins.length === 0){
      console.warn('Menggunakan fallback dummy data (tidak ada koneksi internet dan tidak ada cache)');
      state.coins = getDummyCoins();
      state.coins.forEach(c=>{
        if(!state.priceHistory[c.id]) state.priceHistory[c.id]=[];
        const hist = state.priceHistory[c.id];
        // simulasi volatilitas kecil
        const lastPrice = hist.length ? hist[hist.length-1] : c.current_price;
        const vol = (Math.random()-0.5)*2;
        const newPrice = lastPrice * (1 + vol/100);
        hist.push(newPrice);
        if(hist.length>50) hist.shift();
      });
      renderCoinsTable();
      renderSimControls();
      persistCoins();
      renderHistoricalControls();
    }
  }
}

// Verify a small sample of top coins by comparing current market prices to CoinGecko simple price API
async function verifyPricesSample(sampleSize=3){
  if(!state.coins || state.coins.length===0) { state.priceVerified = false; return; }
  const sample = state.coins.slice(0, sampleSize).map(c=>c.id).join(',');
  try{
    const cur = state.currency || 'usd';
    const sj = await fetchSimplePrice(sample, cur);
    let diffs = [];
    state.coins.slice(0, sampleSize).forEach(c=>{
      const cgPrice = (sj[c.id] && (sj[c.id][cur] !== undefined)) ? sj[c.id][cur] : null;
      const local = c.current_price || null;
      if(cgPrice && local){ const rel = Math.abs(local - cgPrice) / (cgPrice||1); diffs.push(rel); }
    });
    if(diffs.length===0){ state.priceVerified = false; return; }
    const avgRel = diffs.reduce((a,b)=>a+b,0)/diffs.length;
    // mark as verified if average relative diff <= 0.005 (0.5%)
    state.priceVerified = avgRel <= 0.005;
    state.priceVerificationScore = avgRel;
  }catch(e){ state.priceVerified = false; state.priceVerificationScore = null; }
}

  // Lightweight local cache helpers for price data (used only to improve UX when offline)
  function savePriceCache(obj){
    if(!state.persistLocal) return;
    try{
      const ls = (typeof localStorage !== 'undefined') ? localStorage : (typeof window !== 'undefined' && window.localStorage) ? window.localStorage : null;
      if(ls){ ls.setItem('kaldif_price_cache', JSON.stringify(obj)); return; }
      // fallback: write to window so tests can inspect
      if(typeof window !== 'undefined'){ window._kaldif_memory_cache = obj; }
      state._memoryCache = obj;
    }catch(e){ if(typeof window !== 'undefined'){ window._kaldif_memory_cache = obj; } state._memoryCache = obj; }
  }
  function loadPriceCache(){
    if(!state.persistLocal) return null;
    try{
      const ls = (typeof localStorage !== 'undefined') ? localStorage : (typeof window !== 'undefined' && window.localStorage) ? window.localStorage : null;
      if(ls){ const s = ls.getItem('kaldif_price_cache'); return s ? JSON.parse(s) : null; }
      if(typeof window !== 'undefined' && window._kaldif_memory_cache) return window._kaldif_memory_cache;
      return state._memoryCache || null;
    }catch(e){ if(typeof window !== 'undefined' && window._kaldif_memory_cache) return window._kaldif_memory_cache; return state._memoryCache || null; }
  }

  // Persist coins + priceHistory explicitly when needed
  function persistCoins(){
    if(!state.persistLocal) return;
    try{
      const cached = { ts: (new Date()).toISOString(), coins: (state.coins||[]).map(c=>({id:c.id,symbol:c.symbol,name:c.name,current_price:c.current_price,price_change_percentage_24h:c.price_change_percentage_24h,image:c.image})), priceHistory: state.priceHistory || {} };
      savePriceCache(cached);
    }catch(e){ /* ignore */ }
  }

function ensureZonesExist(){
  if(!state.coins || state.coins.length===0) return;
  const counts = {SAFE:0, CAUTION:0, DANGER:0};
  state.coins.forEach(c=>{
    const hist = state.priceHistory[c.id]||[];
    const avg = hist.length ? (hist.slice(-20).reduce((a,b)=>a+b,0)/hist.slice(-20).length) : null;
    const s = computeStatusForCoin(c, avg, 0);
    counts[s.level] = (counts[s.level]||0)+1;
  });
  // Ensure all three categories exist for clarity in the UI. If any category
  // is missing, apply non-destructive demo flags to a few coins so SAFE,
  // CAUTION and DANGER examples always appear (this does not alter live
  // market data; demo flags are transient and only used for display).
  if((counts.SAFE===0 || counts.CAUTION===0 || counts.DANGER===0)){
    ensureDemoStatuses(); state.demoApplied = true;
  } else {
    state.demoApplied = false;
  }
}

function getDummyCoins(){
  // Dummy data untuk testing tanpa internet
  return [
    {id:'bitcoin',symbol:'btc',name:'Bitcoin',current_price:43500,price_change_percentage_24h:2.5,image:'https://assets.coingecko.com/coins/images/1/large/bitcoin.png?1696501400'},
    {id:'ethereum',symbol:'eth',name:'Ethereum',current_price:2300,price_change_percentage_24h:-1.2,image:'https://assets.coingecko.com/coins/images/279/large/ethereum.png?1696501628'},
    {id:'ripple',symbol:'xrp',name:'XRP',current_price:0.52,price_change_percentage_24h:3.1,image:'https://assets.coingecko.com/coins/images/44/large/xrp.png?1696501443'},
    {id:'cardano',symbol:'ada',name:'Cardano',current_price:0.98,price_change_percentage_24h:0.8,image:'https://assets.coingecko.com/coins/images/975/large/cardano.png?1696502090'},
    {id:'solana',symbol:'sol',name:'Solana',current_price:210,price_change_percentage_24h:-2.3,image:'https://assets.coingecko.com/coins/images/4128/large/solana.png?1718769756'},
    {id:'polkadot',symbol:'dot',name:'Polkadot',current_price:8.5,price_change_percentage_24h:1.5,image:'https://assets.coingecko.com/coins/images/12171/large/polkadot.png?1696512008'},
    {id:'dogecoin',symbol:'doge',name:'Dogecoin',current_price:0.38,price_change_percentage_24h:2.0,image:'https://assets.coingecko.com/coins/images/5/large/dogecoin.png?1696501409'},
    {id:'litecoin',symbol:'ltc',name:'Litecoin',current_price:118,price_change_percentage_24h:0.5,image:'https://assets.coingecko.com/coins/images/2/large/litecoin.png?1696501400'},
  ];
}

function renderCoinsTable(){
  const tbody = document.querySelector('#coins-table tbody');
  const q = document.getElementById('search-coin').value.trim().toLowerCase();
  
  // Tampilkan status koneksi
  const statusEl = document.querySelector('#price-feed .controls-inline');
  if(statusEl && !statusEl.querySelector('.connection-status')){
    const statusSpan = document.createElement('span');
    statusSpan.className = 'connection-status';
    statusEl.appendChild(statusSpan);
  }
  const connStatus = document.querySelector('.connection-status');
  if(connStatus){
    const live = state.coins.length ? true : false;
    const timeStr = state.lastUpdate ? (' · ' + state.lastUpdate.toLocaleTimeString()) : '';
    let vText = '';
    if(state.priceVerified === true) vText = ' · Verified';
    else if(state.priceVerified === false && state.priceVerificationScore !== null) vText = ' · Price mismatch';
    if(state.usedCache) { vText += ' · Cached'; }
    if(state.demoApplied) { vText += ' · Demo'; }
    connStatus.textContent = live ? ('🟢 Live' + timeStr + vText) : '🔴 Offline';
    connStatus.style.fontSize = '12px';
    connStatus.style.color = state.usedCache ? '#f59e0b' : (live ? '#10b981' : '#ef4444');
  }
  // Ensure a short coverage summary is shown (counts of SAFE/CAUTION/DANGER and BUY/HOLD/SELL)
  const summaryEl = statusEl.querySelector('.coverage-summary') || (()=>{ const s=document.createElement('span'); s.className='coverage-summary'; s.style.marginLeft='10px'; s.style.fontSize='12px'; statusEl.appendChild(s); return s; })();
  // compute counts
  const counts = {SAFE:0, CAUTION:0, DANGER:0};
  const recCounts = {BUY:0, HOLD:0, SELL:0};
  state.coins.forEach(c=>{ const hist=state.priceHistory[c.id]||[]; const avg=(hist.length?hist.slice(-20).reduce((a,b)=>a+b,0)/Math.max(1,hist.slice(-20).length):null); const s = computeStatusForCoin(c, avg, 0); counts[s.level] = (counts[s.level]||0)+1; });
  const allRecs = computeAllRecommendations(); Object.values(allRecs).forEach(r=>{ recCounts[r.action] = (recCounts[r.action]||0)+1; });
  summaryEl.textContent = `Status: SAFE ${counts.SAFE}, CAUTION ${counts.CAUTION}, DANGER ${counts.DANGER} · Recs: BUY ${recCounts.BUY}, HOLD ${recCounts.HOLD}, SELL ${recCounts.SELL}`;
  
  // precompute recommendations and enforce coverage (already computed above)
  const rows = state.coins.filter(c=>!q||c.name.toLowerCase().includes(q)||c.symbol.toLowerCase().includes(q)).map(c=>{
    // compute avg of last N prices
    const hist = state.priceHistory[c.id] || [];
    const avgN = 20;
    const lastN = hist.slice(-avgN);
    const avg = lastN.length ? (lastN.reduce((a,b)=>a+b,0)/lastN.length) : null;
    // recommendation feature removed; show status and action only
    const avgText = avg ? formatCurrency(avg) : '—';
    // compute volatility (compare latest two points)
    let volText = '—';
    let volPct = 0;
    if(hist.length >= 2){
      const last = hist[hist.length-1];
      const prev = hist[hist.length-2];
      volPct = Math.abs((last - prev) / (prev || last)) * 100;
      volText = volPct.toFixed(2) + '%';
    }
    // compute status (safe/caution/danger)
    const status = computeStatusForCoin(c, avg, volPct);
    const statusBadge = status.level === 'SAFE' ? `<span class="badge buy">SAFE</span>` : (status.level === 'CAUTION' ? `<span class="badge" style="background:linear-gradient(90deg,#f59e0b,#facc15);color:#08121a">CAUTION</span>` : `<span class="badge sell">DANGER</span>`);
    // compute recommendation (BUY/HOLD/SELL) and suggestion prices
    const rec = allRecs[c.id] || getRecommendationForCoin(c, chooseIndicatorForCoin(hist));
    const recBadge = rec.action === 'BUY' ? `<span class="badge buy">BUY</span>` : (rec.action === 'SELL' ? `<span class="badge sell">SELL</span>` : `<span class="badge" style="background:#94a3b8;color:#08121a">HOLD</span>`);

    const img = c.image ? `<img src="${c.image}" alt="${c.symbol}" class="coin-logo" loading="lazy"/>` : '';
    return `<tr class="coin-row table-row-compact"><td><div class="coin-cell">${img}<div><div style="font-weight:700">${c.name}</div><div style="font-size:12px;color:var(--muted)">${c.symbol.toUpperCase()}</div></div></div></td><td>${formatCurrency(c.current_price)}</td><td>${avgText}</td><td class="${c.price_change_percentage_24h>0?'success':'danger'}">${(c.price_change_percentage_24h||0).toFixed(2)}%</td><td>${volText}</td><td>${statusBadge}<div style="font-size:12px;color:#bcd;">${status.note||''}</div></td><td>${recBadge}<div style="font-size:12px;color:#bcd;">${rec.note||''}</div></td><td><button data-id="${c.id}" class="btn-history-now">Histori</button> <button data-id="${c.id}" class="btn-buy-now">Beli</button> <button data-id="${c.id}" class="btn-fill-sim">Isi ke Simulator</button></td></tr>`
  }).join('');
  tbody.innerHTML = rows;

  // If we don't have examples of each status (SAFE/CAUTION/DANGER) apply demo examples once (only in Demo Mode)
  if(!state.demoApplied && state.demoMode){
    const counts = {SAFE:0, CAUTION:0, DANGER:0};
    state.coins.forEach(c=>{ const s = computeStatusForCoin(c, (state.priceHistory[c.id]||[]).slice(-20).reduce((a,b)=>a+b,0)/((state.priceHistory[c.id]||[]).slice(-20).length||1), 0); counts[s.level] = (counts[s.level]||0)+1; });
    if(counts.SAFE===0 || counts.CAUTION===0 || counts.DANGER===0){ ensureDemoStatuses(); state.demoApplied = true; renderCoinsTable(); return; }
  }
  document.querySelectorAll('.btn-buy-now').forEach(b=>b.addEventListener('click',e=>{
    const id = e.target.dataset.id;
    document.getElementById('sim-coin').value = id;
  }));
  document.querySelectorAll('.btn-fill-sim').forEach(b=>b.addEventListener('click',e=>{
    const id = e.target.dataset.id;
    document.getElementById('sim-coin').value = id;
    // prefill a small test amount
    document.getElementById('sim-amount').value = Math.min(100, Math.max(10, (state.sim && state.sim.balance) ? Math.floor(state.sim.balance/10) : 100));
  }));
  document.querySelectorAll('.btn-history-now').forEach(b=>b.addEventListener('click',e=>{
    const id = e.target.dataset.id;
    const sel = document.getElementById('historical-coin-select');
    if(sel){ sel.value = id; }
    // show 10-day history
    fetchAndShowHistorical(id,10);
  }));
}

function chooseIndicatorForCoin(hist){
  if(!hist || hist.length===0) return 'sma';
  if(hist.length >= 30) return 'macd';
  if(hist.length >= 15) return 'rsi';
  return 'sma';
}

function computeScoreForCoin(c){
  // compute a simple score to indicate buy/sell strength
  const hist = state.priceHistory[c.id] || [];
  const current = c.current_price || (hist[hist.length-1]||0);
  // prefer SMA relation if available
  let score = 0;
  if(hist.length >= 20){
    const s = simpleSMA(hist,5); const l = simpleSMA(hist,20);
    if(s!==null && l!==null) score = (s - l) / (l || 1);
  } else if(hist.length >= 30){
    const m = computeMACD(hist);
    if(m && m.macd && m.signal){ const i = m.macd.length-1; const diff = (m.macd[i] - (m.signal[m.signal.length-1]||0)); score = diff; }
  } else {
    const r = computeRSI(hist,14);
    if(r!==null) score = (50 - r) / 100; // more negative => sell, positive => buy
  }
  return score;
}

function ensureRecommendationCoverage(recs){
  // recs: object coinId -> rec {action}
  const counts = {BUY:0, HOLD:0, SELL:0};
  Object.values(recs).forEach(r=>{ counts[r.action] = (counts[r.action]||0) + 1; });
  const missing = [];
  ['BUY','HOLD','SELL'].forEach(k=>{ if(!counts[k]) missing.push(k); });
  if(missing.length===0) return recs;
  // compute scores and pick coins to fill missing categories
  const scores = state.coins.map(c=>({id:c.id, score: computeScoreForCoin(c)}));
  scores.sort((a,b)=>b.score - a.score); // descending
  missing.forEach(m=>{
    if(m==='BUY'){
      // pick highest score coin that isn't already BUY
      const pick = scores.find(s=> recs[s.id].action !== 'BUY'); if(pick) recs[pick.id].action = 'BUY';
    } else if(m==='SELL'){
      // pick lowest score
      const pick = scores.slice().reverse().find(s=> recs[s.id].action !== 'SELL'); if(pick) recs[pick.id].action = 'SELL';
    } else if(m==='HOLD'){
      // pick coin with score nearest zero
      let best = null; let bestAbs = Infinity;
      scores.forEach(s=>{ if(recs[s.id].action !== 'HOLD'){ const a = Math.abs(s.score); if(a < bestAbs){ bestAbs = a; best = s; } } });
      if(best) recs[best.id].action = 'HOLD';
    }
  });
  return recs;
}

function computeAllRecommendations(){
  const recs = {};
  state.coins.forEach(c=>{ const ind = chooseIndicatorForCoin(state.priceHistory[c.id]||[]); recs[c.id] = getRecommendationForCoin(c, ind); });
  ensureRecommendationCoverage(recs);
  return recs;
}

function computeStatusForCoin(c, avg, volPct){
  // allow demo override
  if(c && c.demoStatus){ return {level: c.demoStatus, note: 'Demo status (contoh)', volPct}; }
  const current = c.current_price || 0;
  const volThreshold = parseFloat(document.getElementById('vol-threshold')?.value || state.volatilityThresholdPct);
  const safeZone = parseFloat(document.getElementById('safe-zone')?.value || state.safeZonePct);
  const cautionZone = parseFloat(document.getElementById('caution-zone')?.value || state.cautionZonePct);
  let level = 'SAFE';
  let note = '';
  // volatility warning
  if(volPct > volThreshold){ note += `Volatility high (${volPct.toFixed(2)}%). `; }
  // compare to average
  if(avg){
    const deviation = Math.abs(current - avg);
    const devPct = deviation / (avg || current) * 100;
    if(devPct <= safeZone) { level = 'SAFE'; note += `Dev ${deviation.toFixed(4)} (${devPct.toFixed(2)}%) within safe zone.`; }
    else if(devPct <= cautionZone) { level = 'CAUTION'; note += `Dev ${deviation.toFixed(4)} (${devPct.toFixed(2)}%) in caution zone.`; }
    else { level = 'DANGER'; note += `Dev ${deviation.toFixed(4)} (${devPct.toFixed(2)}%) in danger zone.`; }
  } else {
    note += 'No avg data.';
  }
  // also append suggested target/stop based on current price
  const tp = parseFloat(document.getElementById('target-profit')?.value || state.targetProfitPct);
  const sl = parseFloat(document.getElementById('stop-loss')?.value || state.stopLossPct);
  const targetPrice = current * (1 + tp/100);
  const stopPrice = current * (1 - sl/100);
  note += ` Target ${formatCurrency(targetPrice)}, Stop ${formatCurrency(stopPrice)}.`;
  return {level, note, volPct};
}

function getRecommendationForCoin(c, indicator){
  const hist = state.priceHistory[c.id] || [];
  const current = c.current_price || (hist[hist.length-1]||0);
  // demo override
  if(c && c.demoRec){
    const buyP = c.demoBuyPrice || null;
    const sellP = c.demoSellPrice || null;
    return {action: c.demoRec, note: 'Demo recommendation', avg: null, buyPrice: buyP, sellPrice: sellP, currentPrice: current};
  }
  const threshold = 0.01;
  const avgN = 20;
  const lastN = hist.slice(-avgN);
  const avg = lastN.length ? (lastN.reduce((a,b)=>a+b,0)/lastN.length) : null;
  let action = 'HOLD';
  let note = '';
  if(indicator === 'sma'){
    const s = simpleSMA(hist,5); const l = simpleSMA(hist,20);
    if(s!==null && l!==null){ const rel = (s-l)/l; if(rel > threshold) action='BUY'; else if(rel < -threshold) action='SELL'; note = `SMA diff ${( (s-l)/l *100 ).toFixed(2)}%` }
  } else if(indicator === 'rsi'){
    const r = computeRSI(hist,14);
    if(r!==null){ if(r<35) action='BUY'; else if(r>65) action='SELL'; note = `RSI ${r.toFixed(1)}` }
  } else if(indicator === 'macd'){
    if(hist.length>=30){ const m = computeMACD(hist); if(m){ const macd = m.macd; const sig = m.signal; const i = macd.length-1; if(i>0){ const prev = macd[i-1] - (sig[sig.length-2]||0); const curr = macd[i] - (sig[sig.length-1]||0); if(prev<=0 && curr>0) action='BUY'; else if(prev>=0 && curr<0) action='SELL'; note = `MACD crossover ${ (curr).toFixed(6) }` } } }
  }
  // suggest price levels (use target/stop from UI)
  const tp = parseFloat(document.getElementById('target-profit')?.value || state.targetProfitPct);
  const sl = parseFloat(document.getElementById('stop-loss')?.value || state.stopLossPct);
  const buyTarget = current * (1 - sl/100);
  const sellTarget = current * (1 + tp/100);
  if(action==='BUY') note += ` • Kapan beli: sekarang atau di bawah ${formatCurrency(buyTarget)}`;
  else if(action==='SELL') note += ` • Kapan jual: sekarang atau di atas ${formatCurrency(sellTarget)}`;
  if(avg) note += ` • Avg(${avgN}) ${formatCurrency(avg)}`;
  return {action, note, avg, buyPrice: buyTarget, sellPrice: sellTarget, currentPrice: current};
}

function ensureDemoStatuses(){
  if(!state.coins || state.coins.length===0) return;
  // clear any existing demo flags
  state.coins.forEach(c=>{ delete c.demoStatus; delete c.demoRec; delete c.demoBuyPrice; delete c.demoSellPrice; });
  // choose three distinct coins (or fewer if not available)
  const safeCoin = state.coins[0];
  const cautionCoin = state.coins[1] || state.coins[0];
  const dangerCoin = state.coins[2] || state.coins[0];
  if(safeCoin){ safeCoin.demoStatus = 'SAFE'; safeCoin.demoRec = 'HOLD'; }
  if(cautionCoin){
    cautionCoin.demoStatus = 'CAUTION'; cautionCoin.demoRec = 'BUY';
    cautionCoin.demoBuyPrice = (cautionCoin.current_price || 0) * 0.99; cautionCoin.demoSellPrice = (cautionCoin.current_price || 0) * 1.03;
  }
  if(dangerCoin){
    dangerCoin.demoStatus = 'DANGER'; dangerCoin.demoRec = 'SELL';
    dangerCoin.demoBuyPrice = (dangerCoin.current_price || 0) * 0.95; dangerCoin.demoSellPrice = (dangerCoin.current_price || 0) * 1.02;
  }
}

function renderSimControls(){
  const sel = document.getElementById('sim-coin');
  const opts = state.coins.map(c=>`<option value="${c.id}">${c.name} (${c.symbol.toUpperCase()}) - ${formatCurrency(c.current_price)}</option>`).join('');
  sel.innerHTML = opts;
}

function renderHistoricalControls(){
  const sel = document.getElementById('historical-coin-select');
  if(!sel) return;
  const opts = state.coins.map(c=>`<option value="${c.id}">${c.name} (${c.symbol.toUpperCase()})</option>`).join('');
  sel.innerHTML = opts;
}

async function fetchHistoricalPrices(coinId, days=10){
  try{
    const url = `https://api.coingecko.com/api/v3/coins/${coinId}/market_chart?vs_currency=${state.currency}&days=${days}&interval=daily`;
    const r = await fetch(url);
    if(!r.ok) throw new Error('fetch failed');
    const j = await r.json();
    if(!j.prices) throw new Error('no prices');
    // prices: [ [timestamp, price], ... ]
    return j.prices.map(p=>({date:new Date(p[0]).toISOString().split('T')[0], price:p[1]}));
  }catch(e){
    console.warn('Gagal ambil histori dari CoinGecko, menggunakan history lokal', e);
    // fallback: use state.priceHistory to synthesize 10-day data
    const hist = (state.priceHistory[coinId]||[]).slice(-10);
    const res = [];
    for(let i=0;i<hist.length;i++){
      const daysAgo = hist.length - 1 - i;
      const d = new Date(); d.setDate(d.getDate() - daysAgo);
      res.push({date: d.toISOString().split('T')[0], price: hist[i]});
    }
    return res.length?res: null;
  }
}

async function fetchAndShowHistorical(coinId, days=10){
  const el = document.getElementById('historical-table');
  if(!el) return;
  const tbody = el.querySelector('tbody');
  tbody.innerHTML = '<tr><td colspan="2">Memuat...</td></tr>';
  const data = await fetchHistoricalPrices(coinId, days);
  if(!data || data.length===0){ tbody.innerHTML = '<tr><td colspan="2">Data historis tidak tersedia</td></tr>'; return; }
  // show most recent last -> reverse so oldest first
  const rows = data.map(d=>`<tr><td>${d.date}</td><td>${formatCurrency(d.price)}</td></tr>`).join('');
  tbody.innerHTML = rows;
}

// --- Prediction logic ---
function simpleSMA(arr, n){
  if(arr.length < n) return null;
  const last = arr.slice(-n);
  return last.reduce((a,b)=>a+b,0)/n;
}

function computeEMA(series, period){
  const k = 2/(period+1);
  let ema = null;
  const out = [];
  for(let i=0;i<series.length;i++){
    const price = series[i];
    if(ema===null){ ema = price; }
    else { ema = price * k + ema * (1-k); }
    out.push(ema);
  }
  return out;
}

function computeRSI(series, period=14){
  if(series.length < period+1) return null;
  const gains = [], losses = [];
  for(let i=1;i<series.length;i++){
    const diff = series[i]-series[i-1];
    gains.push(Math.max(0,diff));
    losses.push(Math.max(0,-diff));
  }
  // Wilder's smoothing
  let avgGain = gains.slice(0,period).reduce((a,b)=>a+b,0)/period;
  let avgLoss = losses.slice(0,period).reduce((a,b)=>a+b,0)/period;
  for(let i=period;i<gains.length;i++){
    avgGain = (avgGain*(period-1) + gains[i])/period;
    avgLoss = (avgLoss*(period-1) + losses[i])/period;
  }
  if(avgLoss===0) return 100;
  const rs = avgGain/avgLoss;
  return 100 - (100/(1+rs));
}

function computeMACD(series, fast=12, slow=26, signal=9){
  if(series.length < slow) return null;
  const emaFast = computeEMA(series, fast);
  const emaSlow = computeEMA(series, slow);
  const macdLine = emaFast.map((v,i)=> (v - (emaSlow[i]||v)));
  const signalLine = computeEMA(macdLine.slice(slow-1), signal);
  const fullSignal = Array(slow-1 + signalLine.length - signalLine.length).concat(signalLine);
  return {macd: macdLine, signal: signalLine};
}

// Prediction features removed. Rekomendasi / backtest functionality has been disabled in favor of a Historical Prices panel.

// Backtesting/prediction functionality has been removed per UI simplification.

// --- Simulator ---
function recordTrade(type, coinId, usdAmount, price){
  const t = {time: new Date().toISOString(), coin: coinId, type, usd: usdAmount, price};
  state.sim.trades.push(t);
}

function buyMarket(coinId, usdAmount){
  const coin = state.coins.find(c=>c.id===coinId);
  if(!coin){alert('Koin tidak ditemukan');return}
  if(usdAmount > state.sim.balance){alert('Saldo tidak cukup');return}
  const price = coin.current_price;
  const qty = usdAmount / price;
  // update portfolio
  if(!state.sim.portfolio[coinId]) state.sim.portfolio[coinId] = {amount:0,usd:0};
  state.sim.portfolio[coinId].amount += qty;
  state.sim.portfolio[coinId].usd += usdAmount;
  state.sim.balance -= usdAmount;
  recordTrade('BUY', coinId, usdAmount, price);
  persistSim();
  renderPortfolio();
  renderTrades();
}

function sellMarket(coinId, usdAmount){
  const coin = state.coins.find(c=>c.id===coinId);
  if(!coin){alert('Koin tidak ditemukan');return}
  const price = coin.current_price;
  const qty = usdAmount / price;
  const pos = state.sim.portfolio[coinId];
  if(!pos || pos.amount < qty){alert('Tidak cukup token untuk jual');return}
  pos.amount -= qty;
  pos.usd -= usdAmount; // approximate
  if(pos.amount <= 1e-9) delete state.sim.portfolio[coinId];
  state.sim.balance += usdAmount;
  recordTrade('SELL', coinId, usdAmount, price);
  persistSim();
  renderPortfolio();
  renderTrades();
}

function renderTrades(){
  const tbody = document.querySelector('#trades-table tbody');
  tbody.innerHTML = (state.sim.trades||[]).slice().reverse().map(t=>`<tr><td>${new Date(t.time).toLocaleString()}</td><td>${t.coin}</td><td>${t.type}</td><td>$${t.usd.toFixed(2)}</td><td>$${t.price.toFixed(4)}</td></tr>`).join('');
}

function persistSim(){
  if(!state.persistLocal) return;
  try{
    if(state.user && state.sim){ saveUserData(state.user, state.sim); return; }
    // otherwise persist globally as fallback
    if(typeof window !== 'undefined'){ window._kaldif_memory_sim = state.sim; }
  }catch(e){ if(typeof window !== 'undefined'){ window._kaldif_memory_sim = state.sim; } }
}



// --- Event wiring ---
function attachEvents(){
  // wire up register & login buttons
  const btnReg = document.getElementById('btn-register'); if(btnReg) btnReg.addEventListener('click', register);
  const btnLogin = document.getElementById('btn-login'); if(btnLogin) btnLogin.addEventListener('click', login);
  const helpBtn = document.getElementById('btn-help'); if(helpBtn) helpBtn.addEventListener('click', openHelp);
  const logoutBtn = document.getElementById('btn-logout'); if(logoutBtn) logoutBtn.addEventListener('click', ()=>{ logout(); });
  document.getElementById('search-coin').addEventListener('input',renderCoinsTable);
  // threshold inputs
  const tpInput = document.getElementById('target-profit');
  const slInput = document.getElementById('stop-loss');
  const volInput = document.getElementById('vol-threshold');
  const safeInput = document.getElementById('safe-zone');
  const cautionInput = document.getElementById('caution-zone');
  [tpInput, slInput, volInput, safeInput, cautionInput].forEach(el=>{
    if(!el) return;
    el.addEventListener('change', ()=>{
      state.targetProfitPct = parseFloat(tpInput.value) || state.targetProfitPct;
      state.stopLossPct = parseFloat(slInput.value) || state.stopLossPct;
      state.volatilityThresholdPct = parseFloat(volInput.value) || state.volatilityThresholdPct;
      state.safeZonePct = parseFloat(safeInput.value) || state.safeZonePct;
      state.cautionZonePct = parseFloat(cautionInput.value) || state.cautionZonePct;
      renderCoinsTable();
    });
  });
  // demo mode toggle (non-realtime prices)
  const demoToggle = document.getElementById('toggle-demo-mode');
  if(demoToggle){ demoToggle.checked = !!state.demoMode; demoToggle.addEventListener('change', ()=>{
    state.demoMode = !!demoToggle.checked;
    if(state.demoMode){
      // apply demo statuses and update immediately
      ensureDemoStatuses();
      fetchAndUpdate();
    } else {
      // resume live fetching
      fetchAndUpdate();
    }
  }); }
  // persistence removed for public/static deployment; no UI or actions required here.
  // Server sync removed for public/static deployment; no UI actions required.
  // allow changing refresh interval on the fly
  const refreshVal = document.getElementById('refresh-interval-value');
  const refreshUnit = document.getElementById('refresh-interval-unit');
  function applyRefreshInterval(){
    const v = parseInt(refreshVal.value) || 10;
    const unit = refreshUnit.value || 's';
    const mult = unit === 's' ? 1000 : (unit === 'm' ? 60*1000 : 60*60*1000);
    state.refreshInterval = v * mult;
    if(state.intervalId) clearInterval(state.intervalId);
    state.intervalId = setInterval(fetchAndUpdate, state.refreshInterval);
  }
  refreshVal.addEventListener('change', applyRefreshInterval);
  refreshUnit.addEventListener('change', applyRefreshInterval);
  // apply initial value from UI
  applyRefreshInterval();
  document.getElementById('btn-buy').addEventListener('click',()=>{
    const id = document.getElementById('sim-coin').value;
    const v = parseFloat(document.getElementById('sim-amount').value);
    if(!id||!v) {alert('Pilih koin dan jumlah');return}
    buyMarket(id, v);
  });
  document.getElementById('btn-sell').addEventListener('click',()=>{
    const id = document.getElementById('sim-coin').value;
    const v = parseFloat(document.getElementById('sim-amount').value);
    if(!id||!v) {alert('Pilih koin dan jumlah');return}
    sellMarket(id, v);
  });
  document.getElementById('btn-reset-sim').addEventListener('click',()=>{
    if(!state.user) return alert('Login dulu');
    const bal = parseFloat(document.getElementById('start-balance').value||10000);
    state.sim = {balance:bal, portfolio:{}, trades:[]};
    persistSim();
    renderPortfolio();
    renderTrades();
  });

  // allow changing starting balance; if logged in, update sim balance immediately
  const sb = document.getElementById('start-balance');
  if(sb){ sb.addEventListener('change', ()=>{
    const v = parseFloat(sb.value||0);
    if(state.user && state.sim){ state.sim.balance = v; persistSim(); renderPortfolio(); }
  }); }

  // demo statuses button (populate example SAFE/CAUTION/DANGER and BUY/HOLD/SELL)
  const demoBtn = document.getElementById('btn-demo-statuses');
  if(demoBtn){ demoBtn.addEventListener('click', ()=>{ ensureDemoStatuses(); renderCoinsTable(); renderHistoricalControls(); alert('Contoh status diterapkan (demo).'); }); }

  // historical panel button
  const histBtn = document.getElementById('btn-show-history');
  if(histBtn){ histBtn.addEventListener('click', ()=>{
    const sel = document.getElementById('historical-coin-select');
    const coin = sel && sel.value;
    if(!coin) return alert('Pilih koin untuk tampilkan historis');
    fetchAndShowHistorical(coin, 10);
  }); }
  const histSel = document.getElementById('historical-coin-select');
  if(histSel){ histSel.addEventListener('change', ()=>{ const coin = histSel.value; if(coin) fetchAndShowHistorical(coin,10); }); }
  // help modal close (delegated)
  const helpOverlay = document.getElementById('help-overlay');
  const helpClose = document.getElementById('help-close');
  if(helpOverlay) helpOverlay.addEventListener('click', closeHelp);
  if(helpClose) helpClose.addEventListener('click', closeHelp);
  // keyboard shortcuts: H toggles help, Esc closes
  document.addEventListener('keydown', (ev)=>{
    // removed shortcut H to open help per user request (keep Escape to close if open)
    if(ev.key === 'Escape'){ closeHelp(); }
  });
}

// Help modal functions
function openHelp(){
  const modal = document.getElementById('help-modal');
  if(!modal) return;
  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden','false');
  // populate detailed help content (enhance or replace static markup)
  const body = modal.querySelector('.help-body');
  if(body){
    body.innerHTML = `
      <section>
        <h3>Apa itu Kaldif Crypto Simulator?</h3>
        <p>Kaldif adalah aplikasi edukasi untuk memantau harga kripto, mengambil data pasar langsung dari CoinGecko, dan melakukan simulasi trading berbasis sinyal sederhana.</p>
      </section>
      <section>
        <h3>Cara Penggunaan (Ringkas)</h3>
        <ol>
          <li><strong>Periksa feed harga</strong> — aplikasi mengambil data langsung dari CoinGecko; tanda "Live" dan cap waktu menunjukkan pembaruan terakhir.</li>
          <li><strong>Atur ambang</strong> pada panel kontrol (safe / caution / target/stop) sesuai preferensi Anda.</li>
          <li><strong>Periksa Status & Rekomendasi</strong> pada tabel; aplikasi memastikan bahwa setidaknya satu koin berstatus SAFE, CAUTION, dan DANGER, dan juga menampilkan rekomendasi BUY, HOLD, dan SELL bila diperlukan.</li>
        </ol>
      </section>
      <section>
        <h3>Formulasi & Aturan Utama</h3>
        <p>Berikut penjelasan rumus yang digunakan (ringkas, dengan contoh):</p>
        <ul>
          <li><strong>Rata-rata sederhana (SMA)</strong>
            <br/>Definisi: $SMA_n = \dfrac{P_{t-n+1} + \dots + P_t}{n}$
            <br/>Contoh: untuk n=5, jika harga terakhir = [10, 12, 11, 13, 12], maka $SMA_5 = (10+12+11+13+12)/5 = 11.6$.
          </li>
          <li><strong>Deviasi relatif terhadap SMA</strong>
            <br/>Rumus: $\mathrm{devPct} = \dfrac{|P - SMA|}{SMA} \times 100\%$ — mengukur seberapa jauh harga saat ini dari rata-rata relatif terhadap ukuran rata-rata.
            <br/>Contoh: jika P=12 dan SMA=11.6 → devPct = |12-11.6|/11.6 * 100% ≈ 3.45%.
          </li>
          <li><strong>Penentuan Zona SAFE/CAUTION/DANGER</strong>
            <br/>- SAFE: $\mathrm{devPct} \le \text{safeZone}\%$ (default 3%)
            <br/>- CAUTION: $\text{safeZone}\% < \mathrm{devPct} \le \text{cautionZone}\%$ (default 6%)
            <br/>- DANGER: $\mathrm{devPct} > \text{cautionZone}\%$
          </li>
          <li><strong>SMA crossover (sinyal sederhana)</strong>
            <br/>Hitung SMA singkat & panjang (mis. SMA_5 dan SMA_20). Jika
            $\dfrac{SMA_{short}-SMA_{long}}{SMA_{long}} > T$ → sinyal <strong>BUY</strong>.
            Jika nilai di bawah -T → sinyal <strong>SELL</strong>.
            <br/>(T adalah threshold kecil, mis. 1% pada kode.)
          </li>
          <li><strong>RSI (Relative Strength Index, Ringkas)</strong>
            <br/>- Hitung perubahan harian, pisahkan gain dan loss.
            <br/>- Rata-rata gain & loss menggunakan Wilder smoothing (periode default 14).
            <br/>- $RS = \dfrac{avgGain}{avgLoss}$, $RSI = 100 - \dfrac{100}{1+RS}$.
            <br/>Interpretasi: RSI ≤ 30 (oversold → BUY), RSI ≥ 70 (overbought → SELL).
          </li>
          <li><strong>MACD (Ringkas)</strong>
            <br/>- MACD line = EMA_fast(12) − EMA_slow(26).
            <br/>- Signal line = EMA of MACD line (periode 9).
            <br/>- Crossover MACD → signal (prev ≤0 and curr >0) = BUY; sebaliknya = SELL.
          </li>
          <li><strong>Volatilitas & Threshold</strong>
            <br/>Volatilitas dihitung sederhana sebagai perubahan relatif antara dua harga terakhir (%). Jika melebihi ambang volatilitas yang dapat diatur, aplikasi menandai peringatan volatilitas pada catatan status.
          </li>
          <li><strong>Target & Stop</strong>
            <br/>Target = $P \times (1 + \text{targetProfit}\%)$, Stop = $P \times (1 - \text{stopLoss}\%)$ — nilai tersaji di catatan status untuk membantu simulasi exit.
          </li>
        </ul>
        <p>Catatan: implementasi di aplikasi menggunakan versi ringkas dari indikator ini untuk edukasi. Jika Anda ingin hasil analisis yang lebih serius, gunakan library analisis teknikal atau kerangka backtesting yang lengkap.</p>
      </section>
      <section>
        <h3>Catatan Teknis</h3>
        <ul>
          <li>Harga diambil langsung dari CoinGecko (endpoint pasar). Jika koneksi internet bermasalah, aplikasi akan mencoba menggunakan <strong>cache harga</strong> yang tersimpan di browser agar tabel harga tetap tampil.</li>
          <li>Untuk keterbacaan, aplikasi menambahkan contoh non-destruktif (flag demo) jika salah satu kategori SAFE/CAUTION/DANGER tidak muncul — ini hanya untuk tampilan dan tidak mengubah data pasar yang diterima dari CoinGecko.</li>
          <li>Aplikasi juga memastikan bahwa setidaknya satu rekomendasi dari <strong>BUY</strong>, <strong>HOLD</strong>, dan <strong>SELL</strong> selalu disediakan (logika pelengkap memilih koin berdasar skor jika data nyata tidak menghasilkan semua kategori).</li>
        </ul>
    `;
  }
}

function closeHelp(){
  const modal = document.getElementById('help-modal');
  if(!modal) return;
  modal.classList.add('hidden');
  modal.setAttribute('aria-hidden','true');
}

// --- Init ---
function init(){
  attachEvents();
  // Require login first: show auth UI, hide dashboard
  const dash = document.getElementById('dashboard'); if(dash){ dash.classList.add('hidden'); dash.style.display = 'none'; }
  const authEl = document.getElementById('auth'); if(authEl){ authEl.classList.remove('hidden'); authEl.style.display = ''; }
  setControlsEnabled(false);
  // Initialize sim state (will be replaced on login)
  if(!state.sim) state.sim = {balance: parseFloat(document.getElementById('start-balance').value||10000), portfolio:{}, trades:[]};
  const logoutBtn = document.getElementById('btn-logout'); if(logoutBtn) logoutBtn.style.display = 'none';
  // Show small explainer of math features in help area
  const expl = document.getElementById('prediction-explainer');
  expl && (expl.innerHTML = '<p>Kami menggunakan pertidaksamaan dan nilai mutlak untuk menentukan apakah perbedaan antara rata-rata harga singkat dan panjang cukup besar untuk memberi sinyal beli/jual.</p>');
}

init();
