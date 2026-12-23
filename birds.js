// ─── Config ──────────────────────────────────────────────────────────────────

const EBIRD_BASE = 'https://api.ebird.org/v2';
const LS_KEY_APIKEY = 'birdreport_apikey';
const LS_KEY_REGION = 'birdreport_region';
const LS_KEY_HOURS  = 'birdreport_hours';

// ─── State ───────────────────────────────────────────────────────────────────

let allEnrichedObs = [];
let currentFilter  = 'new';
let currentView    = 'map';
let leafletMap     = null;
let markerLayer    = null;
let regionBounds   = null;

// ─── API ─────────────────────────────────────────────────────────────────────

async function fetchObs(apiKey, region, backDays, notable = false) {
  const endpoint = notable
    ? `${EBIRD_BASE}/data/obs/${region}/recent/notable`
    : `${EBIRD_BASE}/data/obs/${region}/recent`;

  const url = `${endpoint}?back=${backDays}&detail=full`;
  const res = await fetch(url, {
    headers: { 'X-eBirdApiToken': apiKey }
  });

  if (res.status === 403) throw new Error('Invalid API key (403). Check your eBird API key.');
  if (res.status === 404) throw new Error(`Region not found (404). Check the region code "${region}".`);
  if (!res.ok) throw new Error(`API error: ${res.status} ${res.statusText}`);

  return res.json();
}

// ─── CSV Parser ───────────────────────────────────────────────────────────────

function parseLifeList(csvText) {
  const lines = csvText.trim().split('\n');
  if (lines.length < 2) return new Set();

  const header = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));

  // eBird's MyEBirdData.csv uses "Common Name"; fall back to "Species Code" if present
  const nameIdx = header.findIndex(h => h === 'Common Name');
  const codeIdx = header.findIndex(h => h === 'Species Code');
  const idx = nameIdx !== -1 ? nameIdx : codeIdx;
  if (idx === -1) return new Set();

  const names = new Set();
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    if (cols[idx]) {
      names.add(cols[idx].trim().replace(/^"|"$/g, '').replace(/\s*\(.*?\)$/, '').toLowerCase());
    }
  }
  return names;
}

// ─── Time Helpers ─────────────────────────────────────────────────────────────

function parseObsDate(obsDt) {
  // eBird format: "2024-05-01 14:32" (local time, no TZ info)
  const d = new Date(obsDt.replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) throw new Error('Invalid date');
  return d;
}

function timeAgo(dt) {
  const diffMs = Date.now() - dt.getTime();
  const days = Math.floor(diffMs / 86_400_000);
  if (days >= 1) return `${days}d ago`;
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours >= 1) return `${hours}h ago`;
  const minutes = Math.max(0, Math.floor(diffMs / 60_000));
  return `${minutes}m ago`;
}

// ─── Enrichment ───────────────────────────────────────────────────────────────

function enrichObs(allObs, notableSet, lifeListSet, cutoff) {
  return allObs
    .filter(obs => {
      try {
        const d = parseObsDate(obs.obsDt);
        return d >= cutoff;
      } catch { return false; }
    })
    .map(obs => ({
      ...obs,
      isRare: notableSet.has(obs.speciesCode),
      isNew:  lifeListSet.size > 0 && !lifeListSet.has(obs.comName.toLowerCase().replace(/\s*\(.*?\)$/, '')),
      _date:  parseObsDate(obs.obsDt)
    }))
    .sort((a, b) => b._date - a._date);
}

// ─── Render ───────────────────────────────────────────────────────────────────

function applyFilter(obs, filter) {
  if (filter === 'rare')    return obs.filter(o => o.isRare);
  if (filter === 'new')     return obs.filter(o => o.isNew);
  return obs.filter(o => o.isRare || o.isNew);
}

function renderSightingRow(obs) {
  const count = obs.howMany ? `${obs.howMany} bird${obs.howMany !== 1 ? 's' : ''}` : 'present';
  const location = obs.locationPrivate ? 'Private Location' : (obs.locName || 'Unknown location');
  const timeStr = timeAgo(obs._date);
  const checklistLink = obs.subId
    ? `<a class="checklist-link" href="https://ebird.org/checklist/${obs.subId}" target="_blank">checklist →</a>`
    : '';

  return `
    <div class="obs-sighting">
      <span class="sighting-time">${timeStr}</span>
      <span class="meta-sep">·</span>
      <span class="sighting-location">${location}</span>
      <span class="meta-sep">·</span>
      <span class="sighting-count">${count}</span>
      ${checklistLink ? `<span class="meta-sep">·</span>${checklistLink}` : ''}
    </div>`;
}

function renderSpeciesRow(sightings) {
  const rep = sightings[0];
  const badges = [];
  if (rep.isNew)  badges.push('<span class="badge badge-new">New For You</span>');
  if (rep.isRare) badges.push('<span class="badge badge-rare">Rare</span>');

  const cardClass = ['obs-card', rep.isNew ? 'card-new' : '', rep.isRare ? 'card-rare' : ''].filter(Boolean).join(' ');

  return `
    <div class="${cardClass}">
      <div class="card-badges">${badges.join('')}</div>
      <div class="card-body">
        <div class="card-name">
          <span class="common-name">${rep.comName}</span>
          <span class="sci-name">${rep.sciName}</span>
        </div>
        <div class="obs-sightings">
          ${sightings.map(renderSightingRow).join('')}
        </div>
      </div>
    </div>`;
}

function renderResults(filter) {
  const resultsEl = document.getElementById('results');
  const visible = applyFilter(allEnrichedObs, filter);

  if (visible.length === 0) {
    resultsEl.innerHTML = '<p class="empty-state">No observations match this filter.</p>';
  } else {
    // Group by species, deduplicating by checklist (subId) within each species
    const speciesMap = new Map();
    visible.forEach(obs => {
      if (!speciesMap.has(obs.speciesCode)) speciesMap.set(obs.speciesCode, new Map());
      const checklists = speciesMap.get(obs.speciesCode);
      const key = obs.subId || `${obs.lat},${obs.lng},${obs.obsDt}`;
      if (!checklists.has(key)) checklists.set(key, obs);
    });
    resultsEl.innerHTML = [...speciesMap.values()].map(m => [...m.values()]).map(renderSpeciesRow).join('');
  }

  if (currentView === 'map') renderMap(filter);
}

// ─── Map ──────────────────────────────────────────────────────────────────────

function checklistMarkerColor(birds) {
  if (birds.some(o => o.isRare)) return '#c97d10';
  if (birds.some(o => o.isNew))  return '#4a7c2f';
  return '#6b7280';
}

function checklistMarkerIcon(birds) {
  const notable = birds.some(o => o.isNew || o.isRare);
  const color = checklistMarkerColor(birds);
  const size = notable ? 14 : 10;
  return L.divIcon({
    className: '',
    html: `<div style="width:${size}px;height:${size}px;background:${color};border:2px solid white;border-radius:50%;box-shadow:0 1px 4px rgba(0,0,0,0.4);"></div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2]
  });
}

function checklistPopupHtml(birds) {
  const first = birds[0];
  const location = first.locationPrivate ? 'Private Location' : (first.locName || '');
  const checklistLink = first.subId
    ? `<a href="https://ebird.org/checklist/${first.subId}" target="_blank">View checklist →</a>`
    : '';
  const birdRows = birds.map(obs => {
    const badges = [];
    if (obs.isNew)  badges.push('<span class="badge badge-new">New</span>');
    if (obs.isRare) badges.push('<span class="badge badge-rare">Rare</span>');
    const count = obs.howMany ? ` · ${obs.howMany}` : '';
    return `<div class="popup-bird-row">${badges.join(' ')} <span class="popup-name">${obs.comName}</span><span class="popup-count">${count}</span></div>`;
  }).join('');
  return `
    <div class="map-popup">
      <div class="popup-meta">${location ? location + ' · ' : ''}${timeAgo(first._date)}</div>
      <div class="popup-bird-list">${birdRows}</div>
      ${checklistLink ? `<div class="popup-link">${checklistLink}</div>` : ''}
    </div>`;
}

function initMap() {
  if (leafletMap) return;
  leafletMap = L.map('map').setView([43.07, -89.4], 10);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', {
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors © <a href="https://carto.com/attributions">CARTO</a>',
    subdomains: 'abcd',
    maxZoom: 19
  }).addTo(leafletMap);
  markerLayer = L.layerGroup().addTo(leafletMap);
}

function renderMap(filter) {
  initMap();
  markerLayer.clearLayers();

  const visible = applyFilter(allEnrichedObs, filter).filter(o => o.lat && o.lng);

  // Group by checklist (subId), falling back to location
  const checklists = {};
  visible.forEach(o => {
    const key = o.subId || `${o.lat},${o.lng}`;
    if (!checklists[key]) checklists[key] = [];
    checklists[key].push(o);
  });

  Object.values(checklists).forEach(birds => {
    const rep = birds[0];
    L.marker([rep.lat, rep.lng], { icon: checklistMarkerIcon(birds) })
      .bindPopup(checklistPopupHtml(birds), { maxWidth: 280 })
      .addTo(markerLayer);
  });

  if (regionBounds) {
    const { minY, maxY, minX, maxX } = regionBounds;
    const bounds = L.latLngBounds([[minY, minX], [maxY, maxX]]);
    visible.forEach(o => bounds.extend([o.lat, o.lng]));
    leafletMap.fitBounds(bounds, { padding: [20, 20], maxZoom: 10 });
  } else if (visible.length > 0) {
    const bounds = L.latLngBounds(visible.map(o => [o.lat, o.lng]));
    leafletMap.fitBounds(bounds, { padding: [40, 40], maxZoom: 11 });
  }

  // Invalidate size in case the container was hidden when initialized
  setTimeout(() => leafletMap.invalidateSize(), 50);
}

function setView(view) {
  currentView = view;
  const listEl = document.getElementById('results');
  const mapEl  = document.getElementById('map');
  document.querySelectorAll('.view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));

  if (view === 'map') {
    listEl.hidden = true;
    mapEl.hidden  = false;
    renderMap(currentFilter);
  } else {
    listEl.hidden = false;
    mapEl.hidden  = true;
  }
}

function renderStats(obs) {
  const rareCount = [...new Set(obs.filter(o => o.isRare).map(o => o.speciesCode))].length;
  const newCount  = [...new Set(obs.filter(o => o.isNew).map(o => o.speciesCode))].length;

  const txt = `<span class="stat-rare">${rareCount} rare</span> &nbsp;·&nbsp; <span class="stat-new">${newCount} new for you</span>`;

  document.getElementById('stats-bar').innerHTML = txt;
}

// ─── Status / Error ───────────────────────────────────────────────────────────

function showStatus(msg, type = 'info') {
  const el = document.getElementById('status');
  el.textContent = msg;
  el.className = `status-message status-${type}`;
  el.hidden = false;
}

function hideStatus() {
  document.getElementById('status').hidden = true;
}

function setLoading(loading) {
  const btn = document.getElementById('run-btn');
  btn.disabled = loading;
  btn.textContent = loading ? 'Loading…' : 'Run Report';
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function runReport() {
  const apiKey = document.getElementById('api-key').value.trim();
  const region = document.getElementById('region').value.trim();
  const hoursRaw = parseInt(document.getElementById('hours').value, 10);
  const fileInput = document.getElementById('lifelist');

  if (!apiKey) { showStatus('Please enter your eBird API key.', 'error'); return; }
  if (!region) { showStatus('Please enter a region code.', 'error'); return; }
  if (!hoursRaw || hoursRaw < 1) { showStatus('Lookback must be at least 1 hour.', 'error'); return; }

  const hours   = Math.min(hoursRaw, 720);
  const backDays = Math.min(Math.ceil(hours / 24), 30);
  const cutoff  = new Date(Date.now() - hours * 3_600_000);

  // Persist settings
  localStorage.setItem(LS_KEY_APIKEY, apiKey);
  localStorage.setItem(LS_KEY_REGION, region);
  localStorage.setItem(LS_KEY_HOURS,  hours);

  setLoading(true);
  hideStatus();
  document.getElementById('results-section').hidden = true;

  try {
    // Parse life list if provided
    let lifeListSet = new Set();
    if (fileInput.files.length > 0) {
      const csvText = await fileInput.files[0].text();
      lifeListSet = parseLifeList(csvText);
      if (lifeListSet.size === 0) {
        showStatus('Life list CSV loaded but no species codes found. Make sure it\'s the unmodified MyEBirdData.csv.', 'warn');
      }
    }

    // Parallel API calls
    const [allObs, notableObs, regionInfo] = await Promise.all([
      fetchObs(apiKey, region, backDays, false),
      fetchObs(apiKey, region, backDays, true),
      fetch(`${EBIRD_BASE}/ref/region/info/${region}`, { headers: { 'X-eBirdApiToken': apiKey } }).then(r => r.json()).catch(() => null)
    ]);

    regionBounds = regionInfo?.bounds ?? null;
    const notableSet = new Set(notableObs.map(o => o.speciesCode));

    const enrichedOnce = enrichObs(allObs, notableSet, lifeListSet, cutoff);

    // Use notableObs directly — it already has full detail and all individual sightings.
    // Per-species fetches lag behind the notable endpoint, so we'd miss recently-flagged birds.
    const notableEnriched = enrichObs(notableObs, notableSet, lifeListSet, cutoff);

    // Per-species fetches only for "new for you" species not already covered by notableObs
    const newOnlyCodes = lifeListSet.size > 0
      ? [...new Set(enrichedOnce.filter(o => o.isNew && !notableSet.has(o.speciesCode)).map(o => o.speciesCode))]
      : [];
    const newDetailResults = await Promise.all(
      newOnlyCodes.map(code =>
        fetch(`${EBIRD_BASE}/data/obs/${region}/recent/${code}?back=${backDays}&detail=full`, {
          headers: { 'X-eBirdApiToken': apiKey }
        }).then(r => r.json()).catch(() => [])
      )
    );
    const newDetailEnriched = enrichObs(newDetailResults.flat(), notableSet, lifeListSet, cutoff);

    const coveredCodes = new Set([...notableSet, ...newOnlyCodes]);
    const baseObs = enrichedOnce.filter(o => !coveredCodes.has(o.speciesCode));
    allEnrichedObs = [...notableEnriched, ...newDetailEnriched, ...baseObs].sort((a, b) => b._date - a._date);

    renderStats(allEnrichedObs);
    renderResults(currentFilter);

    document.getElementById('results-section').hidden = false;
    hideStatus();
  } catch (err) {
    showStatus(err.message, 'error');
  } finally {
    setLoading(false);
  }
}

// ─── Event Wiring ─────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  // Restore saved settings
  const savedKey    = localStorage.getItem(LS_KEY_APIKEY);
  const savedRegion = localStorage.getItem(LS_KEY_REGION);
  const savedHours  = localStorage.getItem(LS_KEY_HOURS);
  if (savedKey)    document.getElementById('api-key').value = savedKey;
  if (savedRegion) document.getElementById('region').value  = savedRegion;
  if (savedHours)  document.getElementById('hours').value   = savedHours;

  // Run button
  document.getElementById('run-btn').addEventListener('click', runReport);

  // Allow Enter key in inputs to trigger run
  document.querySelectorAll('.settings-panel input').forEach(input => {
    input.addEventListener('keydown', e => { if (e.key === 'Enter') runReport(); });
  });

  // Filter tabs
  document.querySelectorAll('.filter-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.filter-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      currentFilter = tab.dataset.filter;
      renderResults(currentFilter);
    });
  });

  // View toggle
  document.querySelectorAll('.view-btn').forEach(btn => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });

  // File name display
  document.getElementById('lifelist').addEventListener('change', e => {
    const name = e.target.files[0]?.name || 'Choose MyEBirdData.csv';
    document.getElementById('file-name').textContent = name;
  });
});
