// Tailwind CSS Configuration
window.tailwind = window.tailwind || {};
tailwind.config = {
  darkMode: 'class',
  theme: {
    extend: {
      colors: { brand: '#2563eb', brand2: '#0ea5e9' },
      screens: { xs: '420px' }
    }
  }
};

// Auto-register Chart.js plugins if globals present
try{ if (window['chartjs-plugin-zoom']) Chart.register(window['chartjs-plugin-zoom']); }catch{}
try{ if (window['chartjs-plugin-annotation']) Chart.register(window['chartjs-plugin-annotation']); }catch{}

// Constants & Utilities
const API_EA = 'https://environment.data.gov.uk/flood-monitoring';
const OSM_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const UKHO_STATION_ID = '0244'; // Aberdeen default
// Auto-detect dev vs prod environment
const isDev = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
const UKHO_BASE = isDev ? '/ukho' : 'https://admiraltyapi.azure-api.net/uktidalapi/api/v1';
const UKHO_KEY = ''; // Will be loaded from settings or env

const els = (sel, root=document)=>Array.from(root.querySelectorAll(sel));
const $ = (sel, root=document)=>root.querySelector(sel);

const settingsKey = 'tideSettings.v2';
const cacheKey = 'tideCache.v1'; // last successful EA readings per measure

const state = {
  stationId: null,      // full EA station URI
  stationNotation: null,// EA station code
  measureURI: null,     // EA measure URI for selected datum
  unit: 'mAOD',
  range: '7days',       // 6h/12h/24h/today/7days/latest
  useUTC: true,
  sourceMode: 'both',   // observed | predicted | both
  readings: [],         // EA readings
  predictions: [],      // predicted heights [{t: Date, v: Number}]
  events: [],           // UKHO Discovery events with full metadata
  map: null,
  marker: null,
  chart: null,
  stale: false,
  lastUpdated: null,
};

function loadSettings(){
  try{ return JSON.parse(localStorage.getItem(settingsKey)) || {}; }catch{ return {}; }
}
function saveSettings(s){ localStorage.setItem(settingsKey, JSON.stringify(s)); }
const appSettings = Object.assign({
  ukhoKey: '',
  ukhoBaseUrl: 'https://admiraltyapi.azure-api.net/uktidalapi/api/v1',
  stormKey: '',
  sourceMode: 'both',
  stationMap: {}, // { [eaNotation]: ukhoStationId }
}, loadSettings());

// Date helpers
const parseISO = s=> new Date(s);
const toISO = d => new Date(d).toISOString();
const fmtHHMM = d => new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',hour12:false,timeZone: state.useUTC? 'UTC' : undefined}).format(d);
const fmtLong = d => new Intl.DateTimeFormat(undefined,{dateStyle:'medium', timeStyle:'short', timeZone: state.useUTC? 'UTC' : undefined}).format(d);
const now = ()=> new Date();
function withinHours(from, hours){ return new Date(now().getTime() - hours*3600e3) <= from; }
function hoursBetween(a,b){ return (b - a) / 3600e3; }
function clamp(n, min, max){ return Math.max(min, Math.min(max, n)); }

// Toast (basic)
function toast(msg){
  const t=document.createElement('div'); t.role='status'; t.className='fixed bottom-3 right-3 bg-slate-900 text-white text-sm px-3 py-2 rounded-xl shadow-lg z-50'; t.textContent=msg;
  document.body.appendChild(t); setTimeout(()=>t.remove(), 3500);
}

// Theme & Settings UI
const themeBtn = $('#themeBtn');
const settingsDlg = $('#settings');
const settingsBtn = $('#settingsBtn');
const toggleUTC = $('#toggleUTC');

function applyTheme(){ document.documentElement.classList.toggle('dark', localStorage.getItem('theme')==='dark'); }
themeBtn?.addEventListener('click',()=>{ const nv = localStorage.getItem('theme')==='dark'?'light':'dark'; localStorage.setItem('theme', nv); applyTheme(); });
applyTheme();

settingsBtn?.addEventListener('click', ()=>{
  // populate fields
  $('#ukhoKey').value = appSettings.ukhoKey || '';
  $('#ukhoBaseUrl').value = appSettings.ukhoBaseUrl || '';
  $('#stormKey').value = appSettings.stormKey || '';
  els('input[name="sourceMode"]').forEach(r=> r.checked = (r.value === (appSettings.sourceMode||'both')));
  $('#mapEaId').value = state.stationNotation || '';
  $('#mapUkhoId').value = (appSettings.stationMap||{})[state.stationNotation||''] || '';
  $('#testUKHOStatus').textContent = '';
  settingsDlg.showModal();
});

$('#resetSettings').addEventListener('click', ()=>{
  localStorage.removeItem(settingsKey);
  Object.assign(appSettings, {ukhoKey:'',ukhoBaseUrl:'https://admiraltyapi.azure-api.net/uktidalapi/api/v1',stormKey:'',sourceMode:'both',stationMap:{}});
  toast('Settings cleared.');
});

settingsDlg.addEventListener('close', ()=>{
  // save
  appSettings.ukhoKey = $('#ukhoKey').value.trim();
  appSettings.ukhoBaseUrl = ($('#ukhoBaseUrl').value.trim() || 'https://admiraltyapi.azure-api.net/uktidalapi/api/v1');
  appSettings.stormKey = $('#stormKey').value.trim();
  const checked = els('input[name="sourceMode"]').find(r=>r.checked)?.value || 'both';
  appSettings.sourceMode = checked;
  saveSettings(appSettings);
  state.sourceMode = checked;
  // re-render chart layers
  renderAll();
});

$('#saveMapping').addEventListener('click', ()=>{
  const ea = $('#mapEaId').value.trim(); const ukho=$('#mapUkhoId').value.trim();
  if(!ea){ toast('No current EA station selected.'); return; }
  appSettings.stationMap = appSettings.stationMap || {}; appSettings.stationMap[ea]=ukho; saveSettings(appSettings);
  toast('Mapping saved for '+ea);
});

toggleUTC.addEventListener('click', ()=>{ 
  state.useUTC = !state.useUTC; 
  toggleUTC.setAttribute('aria-pressed', String(state.useUTC)); 
  toggleUTC.textContent = state.useUTC ? 'UTC' : 'Local'; 
  renderAll(); 
  computeNextTides(); 
  renderEventsList(); 
});

// EA API: Stations, Measures, Readings
async function getJSON(url){
  const res = await fetch(url, {cache:'no-store'});
  if(!res.ok) throw new Error('HTTP '+res.status);
  return res.json();
}

async function loadStations(){
  const data = await getJSON(`${API_EA}/id/stations?type=TideGauge&_limit=100`);
  const items = (data.items||[]).sort((a,b)=> (a.label||'').localeCompare(b.label||''));
  const sel = $('#stationSelect'); sel.innerHTML='';
  for(const s of items){
    const opt = document.createElement('option');
    opt.value = s.notation || s.stationReference || s['@id'];
    opt.textContent = s.label; opt.dataset.id = s['@id'];
    sel.appendChild(opt);
  }
  if(items.length){ await onStationChange(sel.options[0].dataset.id); }
  sel.addEventListener('change', e=> onStationChange(e.target.selectedOptions[0].dataset.id));
}

async function onStationChange(stationURI){
  state.stationId = stationURI; state.unit = $('#datumSelect').value; state.range='7days';
  const meta = await getJSON(`${API_EA}/id/stations/${encodeURIComponent(stationURI.split('/').pop())}`);
  const s = meta.items;
  state.stationNotation = s.notation || s.stationReference || s['@id'];

  // station meta UI
  $('#stationMeta').innerHTML = `<div class="font-medium">${escapeHTML(s.label)}</div>
    <div class="text-slate-500">${s.town?escapeHTML(s.town):''}${s.riverName? ' � '+escapeHTML(s.riverName):''}</div>
    <div class="text-slate-500">Lat ${Number(s.lat).toFixed(5)}, Lon ${Number(s.long).toFixed(5)}</div>`;
  $('#eaLink').href = s['@id'];
  $('#mapEaId').value = state.stationNotation || '';

  // map
  renderMap(s);

  await loadReadings();
  await loadPredictions();
  renderAll();
}

async function pickMeasureURI(stationURI, unitName){
  const j = await getJSON(`${API_EA}/id/stations/${encodeURIComponent(stationURI.split('/').pop())}/measures`);
  const measures = j.items || [];
  const preferred = measures.find(m => (m.unitName===unitName) && /Mean-15_min/.test(m['@id']))
                  || measures.find(m => m.unitName===unitName)
                  || measures[0];
  return preferred ? preferred['@id'] : null;
}

async function loadReadings(){
  const unit = $('#datumSelect').value; state.unit = unit;
  const measureURI = await pickMeasureURI(state.stationId, unit);
  state.measureURI = measureURI;
  if(!measureURI){ $('#tableBody').innerHTML = rowInfo('No measure found'); return; }

  const base = `${API_EA}/id/measures/${encodeURIComponent(measureURI.split('/').pop())}/readings`;
  // Always fetch today's full set; we can subset to 6/12/24h in chart. If "latest", fetch latest only.
  const urlToday = `${base}?today&_sorted`;
  const urlLatest = `${base}?_sorted&latest`;

  let data;
  try{
    if(state.range==='latest') data = await getJSON(urlLatest); else data = await getJSON(urlToday);
    localStorage.setItem(cacheKey, JSON.stringify({measureURI, unit, data, fetched: Date.now()}));
  }catch(err){
    // Offline / EA failure: try cache
    const c = JSON.parse(localStorage.getItem(cacheKey)||'null');
    if(c && c.measureURI===measureURI){ data=c.data; toast('EA fetch failed; using last cached data.'); }
    else throw err;
  }
  const readings = (data.items||[]).map(r=>({t: parseISO(r.dateTime), v: Number(r.value)}));
  state.readings = readings;
  state.lastUpdated = readings.length? readings[readings.length-1].t : null;
  updateFreshness();
}

function updateFreshness(){
  const badge = $('#freshBadge');
  if(!state.lastUpdated){ badge.textContent='No data'; return; }
  const mins = Math.round((now()-state.lastUpdated)/60000);
  state.stale = mins>45; // warn if older than 45 minutes
  badge.textContent = `Last updated ${fmtLong(state.lastUpdated)}${state.useUTC?' (UTC)':''}`;
  badge.className = `text-xs px-2 py-1 rounded-lg ${state.stale? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-200':'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}`;
}

// Predictions: UKHO (primary) / Stormglass (fallback)
// Status helper functions
function setPredStatus(text, tone = 'neutral') {
  const el = $('#predStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('text-red-600', 'text-amber-600', 'text-emerald-600', 'text-slate-500');
  switch(tone) {
    case 'ok': el.classList.add('text-emerald-600'); break;
    case 'warn': el.classList.add('text-amber-600'); break;
    case 'error': el.classList.add('text-red-600'); break;
    default: el.classList.add('text-slate-500');
  }
}

function getErrorMessage(status) {
  switch(status) {
    case 400: return 'Bad request (400)  check Station ID / duration.';
    case 401: return 'Unauthorized (401)  check env VITE_UKHO_KEY or dev proxy.';
    case 403: return 'Forbidden (403)  quota or subscription issue.';
    case 404: return 'Not found (404)  Station ID not recognised.';
    case 429: return 'Too many requests (429)  slow down and retry.';
    case 500: return 'Server error (500)  try again shortly.';
    default: return 'Network/CORS error  use dev proxy or attach key in prod.';
  }
}

async function loadPredictions() {
  state.predictions = []; 
  state.events = []; 
  $('#nextHigh').textContent = ''; 
  $('#nextLow').textContent = '';
  
  setPredStatus('Loading UKHO tidal events&', 'neutral');
  
  // Use Aberdeen as default, or mapped station ID
  const ukhoId = (appSettings.stationMap||{})[state.stationNotation||''] || UKHO_STATION_ID;

  try {
    // Fetch UKHO Discovery TidalEvents for 7 days
    const events = await fetchUKHOTidalEvents(ukhoId, 7);
    state.events = events;
    
    setPredStatus(`Loaded ${events.length} event(s) from UKHO (Aberdeen ${UKHO_STATION_ID}).`, 'ok');
    
    // Try to fetch interval predictions (may fail on Discovery tier)
    try {
      state.predictions = await fetchUKHOPredictions(ukhoId, 2);
    } catch {
      // Ignore - Discovery tier doesn't usually provide interval predictions
    }
    
    computeNextTides();
    renderEventsList();
    
  } catch (err) {
    console.warn('UKHO Discovery error:', err);
    
    let status = null;
    if (err.message.includes('HTTP ')) {
      status = parseInt(err.message.match(/HTTP (\d+)/)?.[1]);
    }
    
    setPredStatus(getErrorMessage(status), 'error');
    
    // Try Stormglass fallback if configured
    if (appSettings.stormKey) {
      try {
        const coords = await getStationCoords(state.stationId);
        const start = new Date(); 
        const end = new Date(Date.now() + 7 * 86400e3);
        state.events = await fetchStormglassExtremes(coords.lat, coords.long, start, end);
        
        const end2 = new Date(Date.now() + 48 * 3600e3);
        state.predictions = await fetchStormglassSeaLevel(coords.lat, coords.long, now(), end2);
        
        setPredStatus('Using Stormglass fallback.', 'warn');
        computeNextTides();
        renderEventsList();
      } catch (stormErr) {
        console.warn('Stormglass fallback error:', stormErr);
        setPredStatus('UKHO and Stormglass both failed.', 'error');
      }
    }
  }
}

async function getStationCoords(stationURI){
  const meta = await getJSON(`${API_EA}/id/stations/${encodeURIComponent(stationURI.split('/').pop())}`);
  return {lat: meta.items.lat, long: meta.items.long};
}

// UKHO Discovery TidalEvents API (proper implementation)
function ukhoFetch(path) {
  const url = UKHO_BASE + path;
  const headers = { 'Accept': 'application/json' };
  
  // In dev, assume proxy handles auth; in prod, use settings key
  if (!isDev) {
    const key = appSettings.ukhoKey;
    if (key) {
      headers['Ocp-Apim-Subscription-Key'] = key;
    } else {
      // For demo purposes, allow calls without key (will get 401 error which is handled)
      console.warn('No UKHO key configured - API calls will fail with 401');
    }
  }
  
  return fetch(url, { headers, cache: 'no-store' });
}

async function fetchUKHOTidalEvents(stationId, days) {
  // Clamp days to valid range
  const duration = Math.max(1, Math.min(7, days));
  const path = `/Stations/${encodeURIComponent(stationId)}/TidalEvents?duration=${duration}`;
  
  try {
    const res = await ukhoFetch(path);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    
    const data = await res.json();
    const items = data.items || data || [];
    
    // Map to Discovery data model with proper field handling
    return items.map(item => ({
      t: item.DateTime ? parseISO(item.DateTime) : null,
      hasTime: !!item.DateTime,
      height: typeof item.Height === 'number' ? item.Height : null,
      hasHeight: typeof item.Height === 'number',
      type: /low/i.test(item.EventType || '') ? 'Low' : 'High',
      approxTime: !!item.IsApproximateTime,
      approxHeight: !!item.IsApproximateHeight,
      filtered: !!item.Filtered
    })).filter(e => e.t).sort((a, b) => a.t - b.t); // Only keep events with valid times
    
  } catch (err) {
    console.error('UKHO TidalEvents fetch error:', err);
    throw err;
  }
}

// Note: Discovery tier typically doesn't provide interval predictions
// Keep this as a fallback attempt, but expect it to fail gracefully
async function fetchUKHOPredictions(ukhoStationId, days){
  const path = `/Stations/${encodeURIComponent(ukhoStationId)}/Predictions?duration=${encodeURIComponent(days)}`;
  const res = await ukhoFetch(path);
  if (!res.ok) throw new Error('UKHO predictions HTTP ' + res.status);
  const js = await res.json();
  const items = js.Items || js.items || js || [];
  return items.map(p => ({
    t: parseISO(p.DateTime || p.dateTime || p.date), 
    v: Number(p.Height ?? p.height)
  }));
}

// Stormglass
async function fetchStormglassExtremes(lat, lon, start, end){
  const params = new URLSearchParams({lat:lat, lng:lon, start: toISO(start), end: toISO(end)});
  const res = await fetch(`https://api.stormglass.io/v2/tide/extremes/point?${params}`, {headers:{'Authorization': appSettings.stormKey}, cache:'no-store'});
  if(!res.ok) throw new Error('Stormglass extremes HTTP '+res.status);
  const js = await res.json();
  return (js.data||[]).map(e=>({t: parseISO(e.time), type: /low/i.test(e.type)? 'Low':'High', height: Number(e.height)}))
                      .sort((a,b)=>a.t-b.t);
}
async function fetchStormglassSeaLevel(lat, lon, start, end){
  const params = new URLSearchParams({lat:lat, lng:lon, start: toISO(start), end: toISO(end)});
  const res = await fetch(`https://api.stormglass.io/v2/tide/sea-level/point?${params}`, {headers:{'Authorization': appSettings.stormKey}, cache:'no-store'});
  if(!res.ok) throw new Error('Stormglass sea-level HTTP '+res.status);
  const js = await res.json();
  return (js.data||[]).map(p=>({t: parseISO(p.time), v: Number(p.sg??p.height??p.seaLevel)})).sort((a,b)=>a.t-b.t);
}

function renderEventsList() {
  const container = $('#eventsList');
  if (!container) return;
  
  if (!state.events.length) {
    container.innerHTML = '<div class="text-sm text-slate-500">No future events available.</div>';
    return;
  }
  
  // Group events by day for better organization
  const eventsByDay = {};
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  
  state.events.forEach(event => {
    if (!event.t) return;
    const dayKey = new Date(event.t);
    dayKey.setHours(0, 0, 0, 0);
    const dayStr = dayKey.toDateString();
    
    if (!eventsByDay[dayStr]) {
      eventsByDay[dayStr] = [];
    }
    eventsByDay[dayStr].push(event);
  });
  
  let html = '';
  const sortedDays = Object.keys(eventsByDay).sort();
  
  sortedDays.forEach(dayStr => {
    const dayEvents = eventsByDay[dayStr];
    const dayDate = new Date(dayStr);
    const isToday = dayDate.getTime() === today.getTime();
    const isTomorrow = (dayDate.getTime() - today.getTime()) === 86400000;
    
    let dayLabel;
    if (isToday) {
      dayLabel = 'Today';
    } else if (isTomorrow) {
      dayLabel = 'Tomorrow';
    } else {
      dayLabel = new Intl.DateTimeFormat(undefined, { 
        weekday: 'long', 
        month: 'short', 
        day: 'numeric' 
      }).format(dayDate);
    }
    
    html += `<div class="mb-3">
      <div class="text-sm font-medium text-slate-700 dark:text-slate-300 mb-2">${dayLabel}</div>
      <div class="space-y-1">`;
    
    dayEvents.forEach(event => {
      const timeStr = event.hasTime ? fmtHHMM(event.t) : 'n/a';
      const heightStr = event.hasHeight ? `${event.height.toFixed(2)} m` : 'n/a';
      const timeLabel = state.useUTC ? `${timeStr} (UTC)` : timeStr;
      
      // Build badges
      let badges = '';
      if (event.approxTime || event.approxHeight) {
        badges += '<span class="text-xs px-1 py-0.5 rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300" title="Approximate">H</span>';
      }
      if (event.filtered) {
        badges += '<span class="text-xs px-1 py-0.5 rounded bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 ml-1">Filtered</span>';
      }
      
      // Countdown for future events
      let countdown = '';
      if (event.t > now()) {
        countdown = ` " ${countdownStr(event.t)}`;
      }
      
      const chipColor = event.type === 'High' 
        ? 'bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300'
        : 'bg-rose-100 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300';
      
      html += `<div class="flex items-center justify-between py-1">
        <div class="flex items-center gap-2">
          <span class="text-xs px-2 py-1 rounded font-medium ${chipColor}">${event.type}</span>
          <span class="text-sm">${timeLabel}</span>
          <span class="text-sm text-slate-600 dark:text-slate-400">${heightStr}</span>
          ${badges}
        </div>
        <div class="text-xs text-slate-500">${countdown}</div>
      </div>`;
    });
    
    html += '</div></div>';
  });
  
  container.innerHTML = html;
}

function computeNextTides(){
  const nowT = now();
  const future = state.events.filter(e => e.t && e.t > nowT).sort((a,b) => a.t - b.t);
  const nextHigh = future.find(e => e.type === 'High');
  const nextLow = future.find(e => e.type === 'Low');
  
  const fmt = e => {
    if (!e || !e.t) return '';
    
    const timeStr = state.useUTC ? 
      `${fmtLong(e.t)} (UTC)` : 
      fmtLong(e.t);
    
    const heightStr = e.hasHeight ? `${e.height.toFixed(2)} m` : 'n/a';
    const approx = (e.approxTime || e.approxHeight) ? ' H' : '';
    const countdown = ` (${countdownStr(e.t)})`;
    
    return `${timeStr}  ${heightStr}${approx}${countdown}`;
  };
  
  $('#nextHigh').textContent = fmt(nextHigh);
  $('#nextLow').textContent = fmt(nextLow);
}

function countdownStr(t) { 
  const ms = t - now(); 
  if (ms <= 0) return 'now'; 
  const m = Math.round(ms / 60000); 
  const h = Math.floor(m / 60); 
  const mm = m % 60; 
  return `in ${h ? h + 'h ' : ''}${mm}m`; 
}

// Rendering
$('#datumSelect').addEventListener('change', async ()=>{ await loadReadings(); renderAll(); });
$('#refreshBtn').addEventListener('click', async ()=>{ await loadReadings(); await loadPredictions(); renderAll(); });
els('.rangeBtn').forEach(b=> b.addEventListener('click', async e=>{ 
  // Update active range button styling
  els('.rangeBtn').forEach(btn => {
    btn.classList.remove('bg-brand', 'text-white');
    btn.classList.add('bg-slate-200', 'dark:bg-slate-700');
  });
  e.currentTarget.classList.remove('bg-slate-200', 'dark:bg-slate-700');
  e.currentTarget.classList.add('bg-brand', 'text-white');
  
  state.range=e.currentTarget.dataset.range; 
  await loadReadings(); 
  renderAll(); 
}));

function renderAll(){
  // Update chart title based on range
  const chartTitle = $('#chartTitle');
  if (chartTitle) {
    chartTitle.textContent = state.range === '7days' ? '7-Day Unified Timeline' : 'Observed vs Predicted';
  }
  
  renderLatestCard();
  renderTable();
  renderChart();
  updateFreshness();
  computeNextTides();
  renderEventsList();
}

function renderLatestCard(){
  const unit = state.unit;
  const r = state.readings[state.readings.length-1];
  $('#latestValue').textContent = r? `${r.v.toFixed(2)} ${unit}` : '';
  $('#latestWhen').textContent = r? `${fmtLong(r.t)} ${state.useUTC?'(UTC)':''}` : '';
  // Trend + sparkline using last 10 points
  const pts = state.readings.slice(-10);
  renderSparkline(pts);
  if(pts.length>=2){
    const dv = pts[pts.length-1].v - pts[0].v;
    const dt = hoursBetween(pts[0].t, pts[pts.length-1].t) || 1/60;
    const rate = dv/dt; const dir = rate>0? 'Rising' : rate<0? 'Falling' : 'Steady';
    $('#trendText').textContent = `${dir} (${rate>=0?'+':''}${rate.toFixed(2)} m/hour)`;
  }else{
    $('#trendText').textContent = '';
  }
}

function renderSparkline(points){
  const svg = $('#sparkline'); svg.innerHTML='';
  if(points.length<2){ return; }
  const w=120, h=36, pad=3; const xs=points.map(p=>p.t.getTime()); const ys=points.map(p=>p.v);
  const xmin=Math.min(...xs), xmax=Math.max(...xs), ymin=Math.min(...ys), ymax=Math.max(...ys);
  const x = t=> pad + (w-2*pad)*( (t-xmin)/Math.max(1,(xmax-xmin)) );
  const y = v=> h-pad - (h-2*pad)*( (v-ymin)/Math.max(1e-6,(ymax-ymin)) );
  const path = ['M', x(xs[0]).toFixed(1), y(ys[0]).toFixed(1)];
  for(let i=1;i<xs.length;i++){ path.push('L', x(xs[i]).toFixed(1), y(ys[i]).toFixed(1)); }
  const d = path.join(' ');
  svg.innerHTML = `<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.6" opacity="0.9"/>`;
}

function rowInfo(txt){ return `<tr><td class='py-2 text-slate-500' colspan='3'>${escapeHTML(txt)}</td></tr>`; }

function renderTable(){
  const unit = state.unit; const tb = $('#tableBody'); tb.innerHTML='';
  if(!state.readings.length){ tb.innerHTML = rowInfo('No data'); return; }
  state.readings.slice().reverse().forEach(r=>{
    const tr = document.createElement('tr');
    const full = `${fmtLong(r.t)} ${state.useUTC?'(UTC)':''}`;
    const short = fmtHHMM(r.t);
    tr.innerHTML = `<td class="py-1 pr-2 whitespace-nowrap truncate-time"><span class='short' title='${escapeHTML(full)}'>${escapeHTML(short)}</span><span class='full'>${escapeHTML(full)}</span></td>
                    <td class="py-1 pr-2">${r.v.toFixed(2)}</td>
                    <td class="py-1">${escapeHTML(unit)}</td>`;
    tb.appendChild(tr);
  });
}

// Chart.js
function renderChart(){
  const ctx = $('#chart');
  const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const nowTime = now();

  // Determine data filtering and time range based on selected range
  let dataObs = state.readings;
  let minTime, maxTime;
  
  if(state.range==='7days'){
    // 7-day unified view: 48h past observations + 7 days future events
    const t48hAgo = new Date(nowTime.getTime() - 48*3600e3);
    dataObs = state.readings.filter(p => p.t >= t48hAgo);
    minTime = t48hAgo;
    maxTime = new Date(nowTime.getTime() + 7*24*3600e3);
  } else if(state.range==='6h'){
    const t0 = new Date(nowTime.getTime()-6*3600e3); 
    dataObs = state.readings.filter(p=>p.t>=t0);
    minTime = t0;
    maxTime = nowTime;
  } else if(state.range==='12h'){
    const t0 = new Date(nowTime.getTime()-12*3600e3); 
    dataObs = state.readings.filter(p=>p.t>=t0);
    minTime = t0;
    maxTime = nowTime;
  } else if(state.range==='24h'){
    const t0 = new Date(nowTime.getTime()-24*3600e3); 
    dataObs = state.readings.filter(p=>p.t>=t0);
    minTime = t0;
    maxTime = nowTime;
  } else {
    // 'today' and 'latest' - use auto range
    minTime = null;
    maxTime = null;
  }

  // Generate smooth tide forecast curve from UKHO events (7-day view only)
  let forecastCurve = [];
  if (state.range === '7days' && state.events.length > 0) {
    let forecastStart = nowTime;
    if (dataObs.length > 0) {
      const lastObsTime = dataObs[dataObs.length - 1].t;
      forecastStart = lastObsTime;
    }
    const forecastEnd = new Date(nowTime.getTime() + 7*24*3600e3);
    forecastCurve = generateTideCurve(state.events, forecastStart, forecastEnd, dataObs, nowTime, 15);
  }

  // UNIFIED DATASET: Combine observed and predicted data seamlessly
  let unifiedData = [];
  let observedData = [];
  let predictedData = [];

  if (state.range === '7days' && state.sourceMode === 'both' && dataObs.length > 0 && forecastCurve.length > 0) {
    // Create seamless unified timeline for 7-day view
    unifiedData = createUnifiedTimeline(dataObs, forecastCurve, nowTime);
  } else {
    // Separate datasets for other views
    observedData = dataObs.map(p=>({x:p.t, y:p.v}));
    predictedData = forecastCurve.map(p => ({x: p.t, y: p.v}));
  }

  // EA Observations as solid blue line (past/present data)
  const observed = {
    label: 'Observed (EA)',
    data: observedData,
    type: 'line',
    borderWidth: 2, 
    pointRadius: 0,
    borderColor: '#2563eb', // blue
    backgroundColor: 'transparent'
  };

  const predictedForecast = {
    label: 'Predicted (UKHO)',
    data: predictedData,
    type: 'line',
    borderWidth: 2,
    pointRadius: 0,
    borderColor: '#0ea5e9', // sky blue - distinguishable from observed
    backgroundColor: 'transparent',
    borderDash: [6, 3] // Dashed to show it's predicted
  };

  // Unified dataset for seamless 7-day view
  const unified = {
    label: 'Tide Level',
    data: unifiedData,
    type: 'line',
    borderWidth: 2,
    pointRadius: 0,
    borderColor: '#2563eb', // Start with observed color
    backgroundColor: 'transparent',
    segment: {
      borderColor: function(ctx) {
        // Use different colors for observed vs predicted segments
        const point = ctx.p1;
        const nextPoint = ctx.p0;
        if (point && point.raw && nextPoint && nextPoint.raw) {
          const currentTime = new Date(point.raw.x);
          const nextTime = new Date(nextPoint.raw.x);
          const now = new Date();
          
          // If both points are in the past, use solid observed color
          if (currentTime <= now && nextTime <= now) {
            return '#2563eb'; // solid blue for observed
          }
          // If both points are in the future, use dashed predicted color
          else if (currentTime > now && nextTime > now) {
            return '#0ea5e9'; // sky blue for predicted
          }
          // Transition segment - use gradient or transition color
          else {
            return '#2563eb'; // use observed color for transition
          }
        }
        return '#2563eb';
      },
      borderDash: function(ctx) {
        const point = ctx.p1;
        const nextPoint = ctx.p0;
        if (point && point.raw && nextPoint && nextPoint.raw) {
          const currentTime = new Date(point.raw.x);
          const nextTime = new Date(nextPoint.raw.x);
          const now = new Date();
          
          // If both points are in the future, use dashed line
          if (currentTime > now && nextTime > now) {
            return [6, 3];
          }
        }
        return []; // solid line for observed data
      }
    }
  };

  // Keep existing interval predictions as dashed line (if available)
  const predicted = {
    label: 'Predicted (Interval)',
    data: state.predictions.map(p=>({x:p.t, y:p.v})),
    type: 'line',
    borderWidth: 2, pointRadius: 0, borderDash:[6,3],
    borderColor: getCssVar('--color-predicted', '#0ea5e9')
  };

  // Residual (Obs - Pred) computed by linear interpolation of predictions at observed timestamps
  let residual = {label:'Residual (ObsPred)', data: [], yAxisID:'y1', borderColor: '#94a3b8', borderWidth:1.5, pointRadius:0, type: 'line'};
  if(state.readings.length && state.predictions.length){
    residual.data = state.readings.map(o=>({x:o.t, y: o.v - interpAt(state.predictions, o.t)})).filter(d=>Number.isFinite(d.y));
    $('#residualBadge').classList.remove('hidden');
  } else { $('#residualBadge').classList.add('hidden'); }

  const datasets = [];
  
  // Use unified dataset for 7-day view when both sources are shown
  if (state.range === '7days' && state.sourceMode === 'both' && unifiedData.length > 0) {
    datasets.push(unified);
  } else {
    // Separate datasets for other views
    if(state.sourceMode!=='predicted' && observedData.length > 0) datasets.push(observed);
    
    // Add UKHO forecast curve in 7-day view
    if(state.range === '7days' && state.sourceMode!=='observed' && predictedData.length > 0) {
      datasets.push(predictedForecast);
    }
    
    // Add interval predictions if available (non-7day views or as secondary)
    if(state.sourceMode!=='observed' && state.predictions.length && state.range !== '7days') {
      datasets.push(predicted);
    }
  }
  
  if(state.sourceMode!=='predicted' && state.sourceMode!=='observed' && residual.data.length) datasets.push(residual);

  // destroy previous
  if(state.chart){ state.chart.destroy(); state.chart=null; }

  state.chart = new Chart(ctx, {
    type: 'line', // Back to line chart for smooth integration
    data: { datasets },
    options: {
      animation: prefersReduced? false : undefined,
      responsive: true, maintainAspectRatio: false,
      interaction: { mode:'nearest', intersect:false },
      scales: {
        x: { 
          type:'time', 
          title:{display:true, text: state.useUTC? '� Time (UTC)' : '� Time (local)', font: {size: 12, weight: 'bold'}},
          min: minTime,
          max: maxTime,
          grid: {
            color: 'rgba(148, 163, 184, 0.1)', // Very subtle grid
            borderDash: [2, 2]
          },
          ticks:{ 
            color: 'rgba(100, 116, 139, 0.8)',
            font: { size: 11 },
            maxTicksLimit: state.range === '7days' ? 12 : 8,
            callback:(v)=>{ 
              try{ 
                const d=new Date(v); 
                const formatOpts = state.range === '7days' ? 
                  {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false} :
                  {hour:'2-digit',minute:'2-digit',hour12:false};
                return state.useUTC? 
                  new Intl.DateTimeFormat(undefined,{...formatOpts,timeZone:'UTC'}).format(d) : 
                  new Intl.DateTimeFormat(undefined,formatOpts).format(d);
              }catch{return '';} 
            } 
          } 
        },
        y: { 
          type:'linear', 
          title:{display:true, text: `<
 Height (${state.unit})`, font: {size: 12, weight: 'bold'}},
          grid: {
            color: 'rgba(148, 163, 184, 0.1)',
            borderDash: [1, 1]
          },
          ticks: {
            color: 'rgba(100, 116, 139, 0.8)',
            font: { size: 11 },
            callback: function(value) {
              return value.toFixed(1) + state.unit;
            }
          }
        },
        y1: { 
          type:'linear', 
          display: residual.data.length>0, 
          position:'right', 
          grid:{drawOnChartArea:false}, 
          title:{display:true, text:'=� Residual (m)', font: {size: 11}},
          ticks: {
            color: 'rgba(100, 116, 139, 0.6)',
            font: { size: 10 }
          }
        }
      },
      plugins: {
        legend: { position:'top' },
        tooltip: { 
          mode: 'index',
          intersect: false,
          backgroundColor: 'rgba(0,0,0,0.9)',
          titleColor: '#fff',
          bodyColor: '#fff',
          borderColor: 'rgba(255,255,255,0.2)',
          borderWidth: 1,
          callbacks: { 
            title:(items)=>{ 
              try{ 
                const d=new Date(items[0].parsed.x); 
                return state.useUTC? 
                  new Intl.DateTimeFormat(undefined,{dateStyle:'full', timeStyle:'short', timeZone:'UTC'}).format(d) + ' UTC' : 
                  new Intl.DateTimeFormat(undefined,{dateStyle:'full', timeStyle:'short'}).format(d);
              }catch{return '';} 
            },
            label: function(context) {
              const value = context.parsed.y;
              const time = new Date(context.parsed.x);
              const isObserved = time <= now();
              const dataType = isObserved ? 'Observed' : 'Predicted';
              const trend = getTidalTrend(time, value);
              
              return [
                `${dataType}: ${value.toFixed(2)} ${state.unit}`,
                trend ? `Tide: ${trend}` : '',
                getNextTideInfo(time)
              ].filter(Boolean);
            },
            afterLabel: function(context) {
              const time = new Date(context.parsed.x);
              const value = context.parsed.y;
              return getHeightContext(value);
            }
          }
        },
        zoom: { zoom: {wheel:{enabled:true}, pinch:{enabled:true}, drag:{enabled:true}, mode:'x'}, pan:{enabled:true, mode:'x'} },
        annotation: { 
          annotations: {
            ...buildEventAnnotations(),
            ...buildHeightIndicators(),
            ...(state.range === '7days' ? {
              nowLine: {
                type: 'line',
                xMin: nowTime,
                xMax: nowTime,
                borderColor: 'rgba(255, 165, 0, 0.8)', // Orange for better visibility
                borderWidth: 3,
                borderDash: [5, 5],
                label: {
                  display: true,
                  content: '=P NOW',
                  backgroundColor: 'rgba(255, 165, 0, 0.9)',
                  color: '#000',
                  position: 'start',
                  yAdjust: -15,
                  font: {
                    size: 12,
                    weight: 'bold'
                  },
                  padding: 6,
                  borderRadius: 4
                }
              }
            } : {})
          }
        }
      }
    }
  });

  // Reset zoom
  $('#resetZoom').onclick = ()=> {
    if (!state.chart) return;
    state.chart.options.scales.x.min = undefined;
    state.chart.options.scales.x.max = undefined;
    state.chart.update();
  };
  
  // Quick zoom to current time
  $('#quickZoomNow').onclick = ()=> {
    if (!state.chart) return;
    const nowTime = now();
    const twoHoursAgo = new Date(nowTime.getTime() - 2*3600*1000);
    const twoHoursFromNow = new Date(nowTime.getTime() + 2*3600*1000);
    state.chart.options.scales.x.min = twoHoursAgo;
    state.chart.options.scales.x.max = twoHoursFromNow;
    state.chart.update();
  };
  
  // Quick zoom to next tide event
  $('#quickZoomNext').onclick = ()=> {
    if (!state.chart || !state.events.length) return;
    const nowTime = now();
    const nextEvent = state.events.find(e => e.t && e.t > nowTime);
    if (!nextEvent) return;
    
    const eventTime = nextEvent.t;
    const threeHoursBefore = new Date(eventTime.getTime() - 3*3600*1000);
    const threeHoursAfter = new Date(eventTime.getTime() + 3*3600*1000);
    state.chart.options.scales.x.min = threeHoursBefore;
    state.chart.options.scales.x.max = threeHoursAfter;
    state.chart.update();
  };
}

function buildEventAnnotations(){
  // Mark HW/LW with vertical lines + labels (only in 7-day view for UKHO events)
  const anns = {};
  const colHigh = 'rgba(16,185,129,0.6)'; // emerald-500 with opacity
  const colLow  = 'rgba(244,63,94,0.6)';  // rose-500 with opacity
  
  // Only show UKHO event annotations in 7-day view
  if (state.range === '7days') {
    const nowTime = now();
    for(const e of (state.events || [])){
      if (!e.t || !e.hasHeight || e.t <= nowTime) continue; // Skip past events or invalid data
      
      const id = 'ev' + (+e.t);
      const heightText = `${e.height.toFixed(2)}m`;
      const approxMark = (e.approxTime || e.approxHeight) ? 'H' : '';
      const timeStr = fmtHHMM(e.t);
      const labelContent = `${e.type === 'High' ? 'H' : 'L'} ${timeStr}`;

      anns[id] = { 
        type: 'line', 
        xMin: e.t, 
        xMax: e.t, 
        borderColor: e.type === 'High' ? colHigh : colLow, 
        borderWidth: 2,
        borderDash: e.filtered ? [5, 5] : undefined,
        label: {
          display: true, 
          content: labelContent, 
          backgroundColor: e.type === 'High' ? 'rgba(16,185,129,0.9)' : 'rgba(244,63,94,0.9)', 
          color: '#fff', 
          rotation: -90,
          position: 'start',
          yAdjust: 15,
          font: {
            size: 11,
            weight: 'bold'
          },
          padding: 4,
          borderRadius: 3
        } 
      };
    }
  }
  return anns;
}

function buildHeightIndicators() {
  const anns = {};
  
  if (!state.readings.length) return anns;
  
  const values = state.readings.map(r => r.v);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  
  // Only show if there's meaningful range
  if (max - min < 0.5) return anns;
  
  // Average height line
  anns.avgLine = {
    type: 'line',
    yMin: avg,
    yMax: avg,
    borderColor: 'rgba(156, 163, 175, 0.4)', // gray-400 with opacity
    borderWidth: 1,
    borderDash: [3, 3],
    label: {
      display: true,
      content: `=� Avg: ${avg.toFixed(2)}${state.unit}`,
      backgroundColor: 'rgba(156, 163, 175, 0.8)',
      color: '#fff',
      position: 'end',
      xAdjust: -10,
      font: { size: 10 },
      padding: 3,
      borderRadius: 3
    }
  };
  
  // High water mark
  anns.highMark = {
    type: 'line',
    yMin: max,
    yMax: max,
    borderColor: 'rgba(34, 197, 94, 0.3)', // green-500 with opacity
    borderWidth: 1,
    borderDash: [2, 2],
    label: {
      display: true,
      content: ` High: ${max.toFixed(2)}${state.unit}`,
      backgroundColor: 'rgba(34, 197, 94, 0.8)',
      color: '#fff',
      position: 'end',
      xAdjust: -10,
      yAdjust: -5,
      font: { size: 10 },
      padding: 3,
      borderRadius: 3
    }
  };
  
  // Low water mark
  anns.lowMark = {
    type: 'line',
    yMin: min,
    yMax: min,
    borderColor: 'rgba(239, 68, 68, 0.3)', // red-500 with opacity
    borderWidth: 1,
    borderDash: [2, 2],
    label: {
      display: true,
      content: ` Low: ${min.toFixed(2)}${state.unit}`,
      backgroundColor: 'rgba(239, 68, 68, 0.8)',
      color: '#fff',
      position: 'end',
      xAdjust: -10,
      yAdjust: 5,
      font: { size: 10 },
      padding: 3,
      borderRadius: 3
    }
  };
  
  return anns;
}

function interpAt(series, t){
  // series sorted by t; linear interpolation
  const x = t.getTime();
  for(let i=1;i<series.length;i++){
    const a=series[i-1], b=series[i];
    const xa=a.t.getTime(), xb=b.t.getTime();
    if(x>=xa && x<=xb){ const f=(x-xa)/(xb-xa||1); return a.v + f*(b.v - a.v); }
  }
  return NaN;
}

// Calculate datum offset to align UKHO predictions with EA observations
function calculateDatumOffset(observations, events, nowTime) {
  if (!observations.length || !events.length) return 0;
  
  // Get recent observations (last 2 hours) to establish current trend
  const recentTime = new Date(nowTime.getTime() - 2*3600e3);
  const recentObs = observations.filter(o => o.t >= recentTime).sort((a, b) => a.t - b.t);
  
  if (recentObs.length < 2) return 0;
  
  // Get the most recent observation value
  const lastObsValue = recentObs[recentObs.length - 1].v;
  
  // Find the nearest UKHO event to now (within 6 hours)
  const nearEvents = events
    .filter(e => e.t && e.hasHeight && Math.abs(e.t - nowTime) <= 6*3600e3)
    .sort((a, b) => Math.abs(a.t - nowTime) - Math.abs(b.t - nowTime));
  
  if (nearEvents.length === 0) return 0;
  
  // Interpolate expected height at "now" from nearby UKHO events
  let expectedHeight;
  if (nearEvents.length === 1) {
    expectedHeight = nearEvents[0].height;
  } else {
    // Linear interpolation between nearest events
    const e1 = nearEvents[0];
    const e2 = nearEvents[1];
    const t1 = e1.t.getTime();
    const t2 = e2.t.getTime();
    const nowMs = nowTime.getTime();
    
    if (t1 === t2) {
      expectedHeight = e1.height;
    } else {
      const progress = (nowMs - t1) / (t2 - t1);
      expectedHeight = e1.height + progress * (e2.height - e1.height);
    }
  }
  
  // Calculate offset to align UKHO predictions with EA observations
  const offset = lastObsValue - expectedHeight;
  console.log(`Datum alignment: EA=${lastObsValue.toFixed(2)}m, UKHO=${expectedHeight.toFixed(2)}m, offset=${offset.toFixed(2)}m`);
  
  return offset;
}

// Generate smooth tide curve from UKHO High/Low events using sinusoidal interpolation
function generateTideCurve(events, startTime, endTime, observations, nowTime, intervalMinutes = 15) {
  if (!events.length) return [];
  
  // Calculate datum offset to align predictions with observations
  const datumOffset = calculateDatumOffset(observations, events, nowTime);
  
  // Start forecast from after the last EA observation time
  let forecastStartTime = startTime;
  if (observations.length > 0) {
    const lastObsTime = observations[observations.length - 1].t;
    // Add 1 minute to avoid overlap
    forecastStartTime = new Date(Math.max(lastObsTime.getTime() + 60000, startTime.getTime()));
    console.log(`Forecast starts after last EA observation: ${forecastStartTime.toISOString()}`);
  }
  
  // Filter and sort events with valid times and heights
  const validEvents = events
    .filter(e => e.t && e.hasHeight && e.t >= forecastStartTime && e.t <= endTime)
    .sort((a, b) => a.t - b.t);
  
  if (validEvents.length < 2) return [];
  
  const curve = [];
  const intervalMs = intervalMinutes * 60 * 1000;
  
  // IMPROVED BRIDGE STRATEGY: Add bridge point at forecast start time if we have observations
  if (observations.length > 0) {
    const lastObs = observations[observations.length - 1];
    
    // Find nearby events for interpolation at forecast start time
    const nearbyEvents = events
      .filter(e => e.t && e.hasHeight && Math.abs(e.t.getTime() - forecastStartTime.getTime()) <= 12 * 3600 * 1000)
      .sort((a, b) => Math.abs(a.t.getTime() - forecastStartTime.getTime()) - Math.abs(b.t.getTime() - forecastStartTime.getTime()));
    
    if (nearbyEvents.length >= 2) {
      // Interpolate UKHO value at forecast start time
      const e1 = nearbyEvents[0];
      const e2 = nearbyEvents[1];
      const t1 = e1.t.getTime();
      const t2 = e2.t.getTime();
      const forecastMs = forecastStartTime.getTime();
      
      let interpolatedHeight;
      if (t1 === t2) {
        interpolatedHeight = e1.height;
      } else {
        const progress = (forecastMs - t1) / (t2 - t1);
        interpolatedHeight = e1.height + progress * (e2.height - e1.height);
      }
      
      // Use the last EA observation value directly as the starting point for forecast
      // This ensures perfect continuity without relying on potentially inaccurate datum conversion
      const bridgeValue = lastObs.v;
      curve.push({ t: forecastStartTime, v: bridgeValue });
      console.log(`Bridge point: time=${forecastStartTime.toISOString()}, value=${bridgeValue.toFixed(2)}m (using last EA obs for continuity)`);
    }
  }
  
  // Generate smooth interpolation from bridge point to first event, then between subsequent events
  for (let i = -1; i < validEvents.length - 1; i++) {
    let event1, event2;
    let h1, h2;
    let t1, t2;
    
    if (i === -1) {
      // First segment: from bridge point (at last EA observation time) to first UKHO event
      if (curve.length === 0) continue; // No bridge point created
      
      const bridgePoint = curve[0]; // Bridge point we just created
      event1 = { t: bridgePoint.t, height: bridgePoint.v, type: 'Bridge' };
      event2 = validEvents[0];
      t1 = bridgePoint.t.getTime();
      t2 = event2.t.getTime();
      h1 = bridgePoint.v; // Bridge value (already in correct datum)
      h2 = event2.height + datumOffset; // Apply datum adjustment to UKHO
      console.log(`Bridge segment: t1=${bridgePoint.t.toISOString()}, h1=${h1.toFixed(2)}m -> h2=${h2.toFixed(2)}m, diff=${Math.abs(h2-h1).toFixed(2)}m`);
    } else {
      // Regular segments: between UKHO events
      event1 = validEvents[i];
      event2 = validEvents[i + 1];
      t1 = event1.t.getTime();
      t2 = event2.t.getTime();
      h1 = event1.height + datumOffset; // Apply datum adjustment
      h2 = event2.height + datumOffset; // Apply datum adjustment
      
      // Add the first event point (skip for bridge segment as it's already added)
      curve.push({ t: event1.t, v: h1 });
    }
    
    // Generate intermediate points using sinusoidal interpolation for natural tide curve
    const duration = t2 - t1;
    const steps = Math.floor(duration / intervalMs);
    
    for (let step = 1; step < steps; step++) {
      const progress = step / steps;
      const time = new Date(t1 + progress * duration);
      
      // Use sinusoidal interpolation for more natural tide curve
      // Assumes each segment is roughly half a tidal cycle
      const angle = progress * Math.PI;
      let height;
      
      if (i === -1) {
        // Bridge to first event: smooth transition from EA observation to UKHO prediction
        // Use cosine interpolation for smooth natural transition
        const cosProgress = (1 - Math.cos(progress * Math.PI)) / 2;
        height = h1 + cosProgress * (h2 - h1);
      } else if (event1.type === event2.type) {
        // Same type events - linear interpolation
        height = h1 + progress * (h2 - h1);
      } else {
        // Different types (High to Low or Low to High) - sinusoidal
        const midHeight = (h1 + h2) / 2;
        const amplitude = Math.abs(h2 - h1) / 2;
        if (event1.type === 'High') {
          height = midHeight + amplitude * Math.cos(angle);
        } else {
          height = midHeight - amplitude * Math.cos(angle);
        }
      }
      
      curve.push({ t: time, v: height });
    }
  }
  
  // Add the final event
  const lastEvent = validEvents[validEvents.length - 1];
  curve.push({ t: lastEvent.t, v: lastEvent.height + datumOffset });
  
  return curve;
}

function getCssVar(name, fallback){
  const v = getComputedStyle(document.documentElement).getPropertyValue(name); return v?.trim()||fallback;
}

// Helper functions for enhanced tooltips
function getTidalTrend(time, currentValue) {
  if (!state.events.length) return null;
  
  // Find nearest high/low events
  const nearEvents = state.events
    .filter(e => e.t && e.hasHeight && Math.abs(e.t - time) <= 6*3600*1000)
    .sort((a, b) => Math.abs(a.t - time) - Math.abs(b.t - time));
  
  if (nearEvents.length === 0) return null;
  
  const nearest = nearEvents[0];
  const timeDiff = (nearest.t - time) / (1000 * 60); // minutes
  
  if (Math.abs(timeDiff) < 30) {
    return `Near ${nearest.type.toLowerCase()} tide`;
  } else if (timeDiff > 0) {
    return `${Math.abs(timeDiff) < 60 ? Math.round(timeDiff) + 'm' : Math.round(timeDiff/60) + 'h'} to ${nearest.type.toLowerCase()}`;
  } else {
    return `${Math.abs(timeDiff) < 60 ? Math.round(Math.abs(timeDiff)) + 'm' : Math.round(Math.abs(timeDiff)/60) + 'h'} since ${nearest.type.toLowerCase()}`;
  }
}

function getNextTideInfo(time) {
  const futureEvents = state.events
    .filter(e => e.t && e.hasHeight && e.t > time)
    .sort((a, b) => a.t - b.t);
  
  if (futureEvents.length === 0) return '';
  
  const next = futureEvents[0];
  const timeDiff = (next.t - time) / (1000 * 60); // minutes
  const timeStr = timeDiff < 60 ? `${Math.round(timeDiff)}m` : `${Math.round(timeDiff/60)}h`;
  
  return `Next ${next.type.toLowerCase()}: ${timeStr} (${next.height.toFixed(2)}m)`;
}

function getHeightContext(value) {
  if (!state.readings.length) return '';
  
  const values = state.readings.map(r => r.v);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min;
  
  if (range < 0.1) return '';
  
  const percentile = ((value - min) / range * 100);
  
  if (percentile > 90) return '=� Very high for this period';
  if (percentile > 75) return ' High for this period';
  if (percentile < 10) return '=� Very low for this period';
  if (percentile < 25) return ' Low for this period';
  return '� Average for this period';
}

// Create unified timeline that seamlessly combines observed and predicted data
function createUnifiedTimeline(observations, forecastCurve, nowTime) {
  if (!observations.length || !forecastCurve.length) return [];
  
  const unifiedData = [];
  
  // Add all observed data points (past/present)
  const observedPoints = observations.map(p => ({
    x: p.t, 
    y: p.v, 
    type: 'observed'
  }));
  unifiedData.push(...observedPoints);
  
  // Find the transition point - last observation time
  const lastObsTime = observations[observations.length - 1].t;
  const lastObsValue = observations[observations.length - 1].v;
  
  // Filter forecast curve to start after last observation
  const futureForecasts = forecastCurve.filter(p => p.t > lastObsTime);
  
  if (futureForecasts.length > 0) {
    // Create seamless transition by adjusting the first forecast point
    const firstForecast = futureForecasts[0];
    
    // Calculate dynamic datum offset based on the actual transition point
    let datumAdjustment = 0;
    if (firstForecast.v !== lastObsValue) {
      // Adjust all forecast values to create smooth transition
      datumAdjustment = lastObsValue - firstForecast.v;
      console.log(`Unified timeline: adjusting forecast by ${datumAdjustment.toFixed(3)}m for seamless transition`);
    }
    
    // Add adjusted forecast points
    const adjustedForecasts = futureForecasts.map(p => ({
      x: p.t,
      y: p.v + datumAdjustment,
      type: 'predicted'
    }));
    
    unifiedData.push(...adjustedForecasts);
  }
  
  // Sort by time to ensure proper line rendering
  unifiedData.sort((a, b) => a.x - b.x);
  
  console.log(`Unified timeline created: ${observedPoints.length} observed + ${futureForecasts.length} forecast points`);
  
  return unifiedData.map(p => ({x: p.x, y: p.y})); // Return in Chart.js format
}

// Map (Leaflet)
function renderMap(meta){
  const lat = meta.lat, lon = meta.long;
  if(!state.map){
    state.map = L.map('map', {zoomControl:true, attributionControl:true});
    L.tileLayer(OSM_TILES, {maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}).addTo(state.map);
  }
  state.map.setView([lat, lon], 11);
  if(state.marker){ state.marker.remove(); }
  state.marker = L.marker([lat, lon]).addTo(state.map).bindPopup(`<a href="${meta['@id']}" target="_blank" rel="noopener">${escapeHTML(meta.label||'Station')}</a>`);
}

// CSV Export
$('#downloadCsv').addEventListener('click', ()=>{
  if(!state.readings.length){ toast('No readings to export.'); return; }
  const header = 'timestamp,value,unit\n';
  const rows = state.readings.map(r=> `${r.t.toISOString()},${r.v.toFixed(3)},${state.unit}`).join('\n');
  const blob = new Blob([header+rows], {type:'text/csv'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href=url; a.download=`ea_${state.stationNotation||'station'}_${Date.now()}.csv`; a.click(); URL.revokeObjectURL(url);
});

// Helpers
function escapeHTML(s){ return String(s??'').replace(/[&<>"']/g, c=> ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

// Utility to detect a likely CORS rejection
function isLikelyCORSError(err){
  return err && (err.name === 'TypeError' || /Failed to fetch|CORS|NetworkError/i.test(String(err)));
}

function wireUKHOTest(){
  // Run once DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _wire);
  } else {
    _wire();
  }

  function _wire(){
    const btn = document.getElementById('btnTestUKHO');
    if (!btn) return;
    const statusEl = document.getElementById('testUKHOStatus');

    btn.addEventListener('click', async () => {
      setStatus('Testing&', 'neutral');

      // Read settings from UI -> appSettings -> localStorage
      const uiKey   = (document.getElementById('ukhoKey')?.value || '').trim();
      const uiBase  = (document.getElementById('ukhoBaseUrl')?.value || '').trim();
      const uiMapId = (document.getElementById('mapUkhoId')?.value || '').trim();
      const ls      = safeParse(localStorage.getItem('tideSettings.v2')) || {};

      // Try to find current EA station notation
      const eaFromState = (typeof state !== 'undefined' && state?.stationNotation) ? state.stationNotation : '';
      const eaFromUI    = (document.getElementById('mapEaId')?.value || document.getElementById('stationSelect')?.value || '').trim();
      const currentEA   = eaFromState || eaFromUI || '';

      // Resolve values with sensible precedence
      const key  = uiKey || (typeof appSettings !== 'undefined' && appSettings.ukhoKey) || ls.ukhoKey || '';
      const base = normalizeBaseURL(uiBase || (typeof appSettings !== 'undefined' && appSettings.ukhoBaseUrl) || ls.ukhoBaseUrl || 'https://admiraltyapi.azure-api.net/uktidalapi/api/v1');
      const ukhoStationId =
        uiMapId ||
        (typeof appSettings !== 'undefined' && appSettings.stationMap && currentEA ? appSettings.stationMap[currentEA] : '') ||
        (ls.stationMap && currentEA ? ls.stationMap[currentEA] : '') ||
        '';

      if (!key){ setStatus('Please paste your UKHO key first.', 'warn'); return; }
      if (!ukhoStationId){ setStatus('Please set a UKHO Station ID in Station mapping.', 'warn'); return; }

      const path = `/Stations/${encodeURIComponent(ukhoStationId)}/TidalEvents?duration=1`;

      // 1) Try header auth (may preflight and fail on CORS)
      try {
        const data = await fetchUKHO(base, path, key, /*useQueryParam*/ false);
        const count = extractEventCount(data);
        setStatus(successMsg(count, ukhoStationId, /*viaQuery*/ false), 'ok');
        return;
      } catch (e1) {
        // 2) If likely CORS/preflight, retry with query param to avoid preflight
        if (isLikelyCORSError(e1)) {
          try {
            const data2 = await fetchUKHO(base, path, key, /*useQueryParam*/ true);
            const count2 = extractEventCount(data2);
            setStatus(successMsg(count2, ukhoStationId, /*viaQuery*/ true), 'ok');
            return;
          } catch (e2) {
            setStatus(formatErr(e2), 'error');
            return;
          }
        }
        setStatus(formatErr(e1), 'error');
      }

      // --- helpers ---
      function successMsg(n, id, viaQuery){
        const base = ` Key OK. Station ${id} returned ${n} event(s).`;
        return viaQuery ? `${base} (used query param to bypass CORS)` : base;
      }
      function extractEventCount(js){
        // UKHO payloads vary slightly; cover common shapes
        if (Array.isArray(js)) return js.length;
        if (Array.isArray(js?.items))  return js.items.length;
        if (Array.isArray(js?.events)) return js.events.length;
        return 0;
      }
      function formatErr(err){
        // If we have a Response error message in the thrown Error, keep it human
        const msg = String(err && err.message ? err.message : err || 'Unknown error');
        // map common statuses
        if (/HTTP\s+401|^\s*401\b/.test(msg) || /Auth failed.*401/.test(msg)) return 'Auth failed (401). Check the key/subscription.';
        if (/HTTP\s+403|^\s*403\b/.test(msg) || /Auth failed.*403/.test(msg)) return 'Auth failed (403). Check the key/subscription.';
        if (/HTTP\s+404|^\s*404\b/.test(msg)) return 'Station not found (404). Check your UKHO Station ID.';
        if (/timed out|timeout|AbortError/i.test(msg)) return 'Request timed out (8s).';
        if (isLikelyCORSError(err)) return 'Network/CORS error from UKHO. Try the query-param fallback or use a small proxy.';
        return `Request failed: ${msg}`;
      }
      function setStatus(text, tone){
        if (!statusEl) return;
        statusEl.textContent = text;
        statusEl.classList.remove('text-red-600','text-amber-600','text-emerald-600','opacity-70');
        switch(tone){
          case 'ok':    statusEl.classList.add('text-emerald-600'); break;
          case 'warn':  statusEl.classList.add('text-amber-600');   break;
          case 'error': statusEl.classList.add('text-red-600');     break;
          default:      statusEl.classList.add('opacity-70');
        }
      }
    });
  }

  // Fetch helper with 8s timeout, optional query-param key to avoid preflight
  async function fetchUKHO(base, path, key, useQueryParam){
    const url = new URL(base.replace(/\/$/, '') + path);
    const headers = { 'Accept': 'application/json' };
    if (useQueryParam) {
      url.searchParams.set('subscription-key', key);
    } else {
      headers['Ocp-Apim-Subscription-Key'] = key; // may trigger preflight
    }
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(), 8000);
    try{
      const res = await fetch(url.toString(), { method:'GET', headers, cache:'no-store', signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json().catch(()=> ({}));
    }catch(err){
      // Bubble up; caller decides if it's a CORS condition worth retrying
      throw err;
    }finally{
      clearTimeout(timer);
    }
  }

  function isLikelyCORSError(err){
    // Browser CORS failures surface as TypeError/NetworkError with no status
    const s = String(err && (err.message || err));
    return (err?.name === 'TypeError') || /Failed to fetch|CORS|NetworkError/i.test(s);
  }
  function normalizeBaseURL(u){
    try { return /^https?:\/\//i.test(u) ? u : 'https://' + u.replace(/^\/+/, ''); }
    catch { return 'https://admiraltyapi.azure-api.net/uktidalapi/api/v1'; }
  }
  function safeParse(s){ try{ return JSON.parse(s||''); }catch{ return null; } }
}

// Call once in your boot code (after the settings dialog exists)
wireUKHOTest();

// Init
(async function init(){
  try{
    state.sourceMode = appSettings.sourceMode || 'both';
    $('#toggleUTC').textContent = state.useUTC? 'UTC' : 'Local';
    await loadStations();
  }catch(err){
    console.error(err); toast('Failed to initialize: '+err.message);
  }
})();

// Service worker (optional, offline EA cache only)
// Note: Do NOT cache UKHO responses on Discovery tier (copyright restriction).
try{
  if('serviceWorker' in navigator){
    const swCode = `
self.addEventListener('install', event => {
  event.waitUntil(caches.open('tide-sw-v1').then(c => c.addAll(['./'])));
});
self.addEventListener('fetch', event => {
  const u = new URL(event.request.url);
  if (u.host === 'environment.data.gov.uk') {
    event.respondWith(
      caches.open('tide-sw-v1').then(async c => {
        try {
          const r = await fetch(event.request);
          c.put(event.request, r.clone());
          return r;
        } catch (e) {
          const hit = await c.match(event.request);
          if (hit) return hit;
          throw e;
        }
      })
    );
  }
});
`;
    const blob = new Blob([swCode], {type:'text/javascript'});
    const swURL = URL.createObjectURL(blob);
    navigator.serviceWorker.register(swURL).catch(()=>{});
  }
}catch{}