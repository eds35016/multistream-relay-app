'use strict';

/* global window, document */

const api = window.relay;
const $ = (id) => document.getElementById(id);

const state = {
  config: null,
  status: null,
  presets: [],
  showIngestKey: false,
  editingId: null,
  platform: 'custom',
};

// ---- helpers ------------------------------------------------------------------

/** Tiny DOM builder: h('div', { class: 'x', onclick }, child, 'text'). Text is never parsed as HTML. */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function formatDuration(ms) {
  if (!ms || ms < 0) return '0:00';
  const s = Math.floor(ms / 1000);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

function formatBitrate(kbps) {
  if (!kbps) return '0 kbps';
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(2)} Mbps` : `${Math.round(kbps)} kbps`;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function presetFor(id) {
  return state.presets.find((p) => p.id === id) || state.presets.find((p) => p.id === 'custom');
}

function logoFor(preset, small) {
  const el = h('span', { class: 'logo' }, preset.id === 'custom' ? '⇢' : preset.name[0]);
  el.style.setProperty('--brand', preset.color);
  if (small) el.classList.add('small');
  return el;
}

let toastTimer = null;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

async function copy(text, what) {
  await api.copy(text);
  toast(`${what} copied`);
}

// ---- top bar --------------------------------------------------------------------

function renderTop() {
  const s = state.status;
  if (!s) return;
  const ing = s.ingest;
  const targets = Object.values(s.targets);
  const live = targets.filter((t) => t.state === 'live').length;
  const enabled = state.config.destinations.filter((d) => d.enabled).length;
  const box = $('top-status');
  let tone = 'idle';
  let text = 'Starting…';
  switch (ing.status) {
    case 'listening':
      text = 'Waiting for encoder';
      break;
    case 'live':
      tone = live < enabled ? 'warn' : 'live';
      text = enabled ? `LIVE · ${live} of ${enabled} destination${enabled === 1 ? '' : 's'}` : 'Receiving · no destinations enabled';
      break;
    case 'reconnecting': {
      tone = 'warn';
      const left = ing.graceEndsAt ? Math.max(0, Math.ceil((ing.graceEndsAt - Date.now()) / 1000)) : 0;
      text = `Encoder dropped · holding for ${left}s`;
      break;
    }
    case 'error':
      tone = 'bad';
      text = 'Input error';
      break;
    default:
      break;
  }
  box.dataset.tone = tone;
  $('top-status-text').textContent = text;
  $('total-out').textContent = s.totalOutKbps ? `Upload ${formatBitrate(s.totalOutKbps)}` : '';
}

// ---- ingest -----------------------------------------------------------------------

function renderIngest() {
  const s = state.status;
  const cfg = state.config;
  if (!s || !cfg) return;
  const ing = s.ingest;
  const remote = cfg.ingest.bindAddress !== '127.0.0.1';

  const access = $('ingest-access');
  access.textContent = remote ? `Remote access on · port ${cfg.ingest.port}${ing.secure ? ' · RTMPS' : ''}` : 'This computer only';
  access.classList.toggle('remote', remote);

  // Server URLs (copy buttons).
  const urls = $('ingest-urls');
  const sig = JSON.stringify(ing.urls);
  if (urls.dataset.sig !== sig) {
    urls.dataset.sig = sig;
    urls.replaceChildren(
      ...ing.urls.map((u) =>
        h(
          'div',
          { class: 'url-row' },
          ing.urls.length > 1 ? h('span', { class: 'tag' }, u.label) : null,
          h('code', { class: 'mono' }, u.url),
          u.url.includes('<') ? null : h('button', { class: 'btn small', type: 'button', onclick: () => copy(u.url, 'Server URL') }, 'Copy'),
        ),
      ),
    );
  }

  const key = cfg.ingest.streamKey || '';
  $('ingest-key').textContent = key ? (state.showIngestKey ? key : '•'.repeat(Math.min(28, key.length))) : '(none — any key is accepted)';
  $('btn-key-show').textContent = state.showIngestKey ? 'Hide' : 'Show';
  $('btn-key-show').classList.toggle('hidden', !key);
  $('btn-key-copy').classList.toggle('hidden', !key);

  const hint = $('ingest-hint');
  hint.replaceChildren();
  if (remote) {
    hint.append(
      'Other computers can stream here. For internet access, forward ',
      h('strong', {}, `TCP ${cfg.ingest.port}`),
      ' on your router to this computer and use your public IP or a dynamic-DNS name. Keep the stream key secret; repeated wrong keys block that address for 15 minutes.',
    );
    if (!ing.secure) hint.append(' Plain RTMP is unencrypted. Use RTMPS (in Settings) if you have a certificate.');
  } else {
    hint.append('In OBS: ', h('strong', {}, 'Settings → Stream → Service: Custom…'), ', then paste the server and stream key above.');
  }

  const err = $('ingest-error');
  err.classList.toggle('hidden', ing.status !== 'error');
  err.textContent = ing.error || '';

  renderIngestStats(ing);
}

function tile(label, value) {
  return h('div', { class: 'tile' }, h('div', { class: 'label' }, label), h('div', { class: 'value', title: String(value) }, value));
}

function renderIngestStats(ing) {
  const box = $('ingest-stats');
  if (ing.status !== 'live') {
    const waiting =
      ing.status === 'reconnecting'
        ? h(
            'div',
            { class: 'waiting-box' },
            h('strong', {}, 'Encoder disconnected.'),
            ' Destinations stay connected while it reconnects. If it does not come back in time, the broadcasts end.',
          )
        : h(
            'div',
            { class: 'waiting-box' },
            h('strong', {}, 'Waiting for your encoder.'),
            h(
              'ol',
              {},
              h('li', {}, 'In OBS, set Service to Custom and paste the server URL and stream key.'),
              h('li', {}, 'Use CBR with a 2 s keyframe interval and a bitrate every platform accepts (6000 kbps is a safe choice).'),
              h('li', {}, 'Click Start Streaming. Every enabled destination goes live.'),
            ),
          );
    box.replaceChildren(waiting);
    return;
  }
  const res = ing.width && ing.height ? `${ing.width}×${ing.height}` : '—';
  const audio = [ing.audioCodec, ing.audioSampleRate ? `${Math.round(ing.audioSampleRate / 100) / 10} kHz` : null].filter(Boolean).join(' · ');
  box.replaceChildren(
    tile('Uptime', formatDuration(Date.now() - ing.since)),
    tile('Bitrate in', formatBitrate(ing.bitrateKbps)),
    tile('Frame rate', ing.fps ? `${ing.fps.toFixed(ing.fps % 1 ? 1 : 0)} fps` : '—'),
    tile('Resolution', res),
    tile('Video', ing.videoCodec || '—'),
    tile('Audio', audio || '—'),
    tile('Encoder', ing.encoder || '—'),
    tile('From', ing.remoteAddress || '—'),
  );
}

// ---- destinations --------------------------------------------------------------------

const cards = new Map(); // id -> { root, refs }

function destStatus(dest, t, ingestStatus) {
  if (!dest.enabled) return { tone: 'idle', label: 'Off' };
  if (dest.keyUnreadable) return { tone: 'bad', label: 'Re-enter stream key' };
  if (!t) return { tone: 'idle', label: 'Standby' };
  switch (t.state) {
    case 'live':
      return t.congested ? { tone: 'warn', label: 'Live · upload struggling' } : { tone: 'ok', label: 'Live' };
    case 'connecting':
      return { tone: 'warn', label: 'Connecting…' };
    case 'retrying': {
      const left = t.nextRetryAt ? Math.max(0, Math.ceil((t.nextRetryAt - Date.now()) / 1000)) : 0;
      return { tone: 'warn', label: `Retrying in ${left}s` };
    }
    case 'error':
      return { tone: 'bad', label: 'Error' };
    default:
      return { tone: 'idle', label: ingestStatus === 'live' ? 'Starting…' : 'Standby' };
  }
}

function buildCard(dest) {
  const refs = {};
  const toggle = h('input', {
    type: 'checkbox',
    'aria-label': 'Enabled',
    onchange: async (e) => {
      const res = await api.setDestinationEnabled(dest.id, e.target.checked);
      if (!res.ok) toast(res.error);
    },
  });
  refs.toggle = toggle;
  refs.logoSlot = h('span');
  refs.name = h('span', { class: 'dest-name' });
  refs.pill = h('span', { class: 'pill' }, h('span', { class: 'dot' }), (refs.pillText = h('span')));
  refs.url = h('div', { class: 'dest-url' });
  refs.stats = h('div', { class: 'dest-stats' });
  refs.error = h('div', { class: 'dest-error' });
  const root = h(
    'div',
    { class: 'dest' },
    refs.logoSlot,
    h('div', { class: 'dest-main' }, h('div', { class: 'dest-title' }, refs.name, refs.pill), refs.url, refs.stats, refs.error),
    h(
      'div',
      { class: 'dest-actions' },
      h('label', { class: 'switch', title: 'Send stream to this destination' }, toggle, h('span', { class: 'track' })),
      h('button', { class: 'btn small ghost', type: 'button', onclick: () => openDestDialog(dest.id) }, 'Edit'),
      h('button', { class: 'btn small ghost', type: 'button', onclick: () => confirmDelete(dest.id) }, 'Delete'),
    ),
  );
  return { root, refs, platform: null };
}

function stat(label, value) {
  return h('span', {}, `${label} `, h('b', {}, value));
}

function renderDestinations() {
  const cfg = state.config;
  if (!cfg) return;
  const list = $('dest-list');
  const s = state.status || { targets: {}, ingest: {} };
  const seen = new Set();
  cfg.destinations.forEach((dest, i) => {
    seen.add(dest.id);
    let card = cards.get(dest.id);
    if (!card) {
      card = buildCard(dest);
      cards.set(dest.id, card);
    }
    if (list.children[i] !== card.root) list.insertBefore(card.root, list.children[i] || null);
    const preset = presetFor(dest.platform);
    const { refs, root } = card;
    if (card.platform !== preset.id) {
      card.platform = preset.id;
      refs.logoSlot.replaceChildren(logoFor(preset));
      root.style.setProperty('--brand', preset.color);
    }
    refs.name.textContent = dest.name;
    refs.url.textContent = `${preset.name} · ${dest.serverUrl}`;
    refs.toggle.checked = dest.enabled;
    root.classList.toggle('disabled', !dest.enabled);

    const t = s.targets[dest.id];
    const st = destStatus(dest, t, s.ingest.status);
    refs.pill.dataset.tone = st.tone;
    refs.pillText.textContent = st.label;

    const stats = [];
    if (t && t.state === 'live') {
      stats.push(stat('Up', formatDuration(Date.now() - t.liveSince)));
      stats.push(stat('Out', formatBitrate(t.bitrateKbps)));
      if (t.backlogBytes > 64 * 1024) stats.push(stat('Queued', formatBytes(t.backlogBytes)));
      if (t.dropped) stats.push(stat('Dropped', `${t.dropped} frames`));
    }
    refs.stats.replaceChildren(...stats);
    refs.stats.classList.toggle('hidden', stats.length === 0);

    let errText = '';
    if (dest.keyUnreadable) errText = 'The saved stream key could not be decrypted on this computer. Edit the destination and paste it again.';
    else if (t && (t.state === 'retrying' || t.state === 'error') && t.lastError) errText = t.lastError;
    refs.error.textContent = errText;
    refs.error.classList.toggle('hidden', !errText);
  });
  for (const [id, card] of cards) {
    if (!seen.has(id)) {
      card.root.remove();
      cards.delete(id);
    }
  }
  const n = cfg.destinations.length;
  $('dest-empty').classList.toggle('hidden', n > 0);
  const enabled = cfg.destinations.filter((d) => d.enabled).length;
  $('dest-summary').textContent = n ? `${enabled} of ${n} enabled` : '';
}

// ---- destination dialog --------------------------------------------------------------

function selectPlatform(id, { fillUrl }) {
  state.platform = id;
  const preset = presetFor(id);
  for (const b of $('platform-picker').children) b.setAttribute('aria-pressed', String(b.dataset.id === id));
  const name = $('dest-name');
  const names = state.presets.map((p) => p.name);
  if (!name.value || names.includes(name.value)) name.value = preset.id === 'custom' ? '' : preset.name;
  const url = $('dest-url');
  if (fillUrl) url.value = preset.servers[0] ? preset.servers[0].url : '';
  $('server-suggestions').replaceChildren(
    ...preset.servers.map((s) =>
      h(
        'button',
        {
          type: 'button',
          title: s.url,
          onclick: () => {
            url.value = s.url;
          },
        },
        s.label,
      ),
    ),
  );
  $('dest-help').textContent = preset.keyHelp || '';
}

function openDestDialog(id) {
  const dest = id ? state.config.destinations.find((d) => d.id === id) : null;
  state.editingId = dest ? dest.id : null;
  $('dest-title').textContent = dest ? `Edit ${dest.name}` : 'Add destination';
  $('dest-error').textContent = '';
  const picker = $('platform-picker');
  picker.replaceChildren(
    ...state.presets.map((p) => {
      const b = h('button', { type: 'button', class: 'platform', 'data-id': p.id, onclick: () => selectPlatform(p.id, { fillUrl: true }) }, logoFor(p, true), p.name);
      b.style.setProperty('--brand', p.color);
      return b;
    }),
  );
  $('dest-name').value = dest ? dest.name : '';
  $('dest-url').value = dest ? dest.serverUrl : '';
  const key = $('dest-key');
  key.value = '';
  key.type = 'password';
  key.placeholder = dest && dest.hasKey ? 'Saved (leave empty to keep it)' : 'Paste your stream key';
  $('dest-key-toggle').textContent = 'Show';
  $('dest-enabled').checked = dest ? dest.enabled : true;
  selectPlatform(dest ? dest.platform : 'twitch', { fillUrl: !dest });
  $('dest-dialog').showModal();
  (dest ? $('dest-name') : $('dest-key')).focus();
}

async function toggleDestKey() {
  const key = $('dest-key');
  if (key.type === 'password') {
    if (!key.value && state.editingId) key.value = await api.revealStreamKey(state.editingId);
    key.type = 'text';
    $('dest-key-toggle').textContent = 'Hide';
  } else {
    key.type = 'password';
    $('dest-key-toggle').textContent = 'Show';
  }
}

async function saveDest(e) {
  e.preventDefault();
  const btn = $('dest-save');
  btn.disabled = true;
  const res = await api.saveDestination({
    id: state.editingId || undefined,
    platform: state.platform,
    name: $('dest-name').value,
    serverUrl: $('dest-url').value,
    streamKey: $('dest-key').value,
    enabled: $('dest-enabled').checked,
  });
  btn.disabled = false;
  if (!res.ok) {
    $('dest-error').textContent = res.error;
    return;
  }
  $('dest-dialog').close();
  toast('Destination saved');
}

let pendingDelete = null;
function confirmDelete(id) {
  const dest = state.config.destinations.find((d) => d.id === id);
  if (!dest) return;
  pendingDelete = id;
  $('confirm-title').textContent = `Delete ${dest.name}?`;
  $('confirm-text').textContent = 'Its server URL and stream key will be removed from this computer. If it is live, that broadcast ends.';
  $('confirm-dialog').showModal();
}

// ---- settings dialog -------------------------------------------------------------------

function syncTlsFields() {
  $('tls-fields').classList.toggle('off', !$('set-tls').checked);
}

function openSettings() {
  const ing = state.config.ingest;
  const access = ing.bindAddress === '127.0.0.1' ? 'local' : 'remote';
  for (const r of document.querySelectorAll('input[name="access"]')) r.checked = r.value === access;
  $('set-port').value = ing.port;
  $('set-grace').value = ing.reconnectGraceSec;
  $('set-key').value = ing.streamKey || '';
  $('set-tls').checked = !!ing.tlsEnabled;
  $('set-cert').value = ing.tlsCertFile || '';
  $('set-certkey').value = ing.tlsKeyFile || '';
  $('settings-error').textContent = '';
  $('settings-storage').textContent = state.config.keysEncrypted
    ? 'Stream keys are stored encrypted with your operating system’s credential store.'
    : 'Warning: no OS credential store is available, so stream keys are stored unencrypted in the data folder.';
  syncTlsFields();
  $('settings-dialog').showModal();
}

function randomKey() {
  const bytes = new Uint8Array(24);
  window.crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return `relay_${window.btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

async function saveSettings(e) {
  e.preventDefault();
  const access = (document.querySelector('input[name="access"]:checked') || {}).value || 'local';
  const res = await api.saveSettings({
    access,
    port: Number($('set-port').value),
    reconnectGraceSec: Number($('set-grace').value),
    streamKey: $('set-key').value,
    tlsEnabled: $('set-tls').checked,
    tlsCertFile: $('set-cert').value,
    tlsKeyFile: $('set-certkey').value,
  });
  if (!res.ok) {
    $('settings-error').textContent = res.error;
    return;
  }
  $('settings-dialog').close();
  toast('Settings saved');
}

async function browse(inputId, title) {
  const file = await api.pickFile(title);
  if (file) $(inputId).value = file;
}

// ---- log ----------------------------------------------------------------------------------

const MAX_LOG = 500;
function appendLog(entry) {
  const log = $('log');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
  const time = new Date(entry.time).toLocaleTimeString();
  log.append(h('div', { class: `log-line ${entry.level}` }, h('time', {}, time), h('span', {}, entry.message)));
  while (log.children.length > MAX_LOG) log.firstChild.remove();
  if (atBottom) log.scrollTop = log.scrollHeight;
  $('log-count').textContent = `${log.children.length} event${log.children.length === 1 ? '' : 's'}`;
  if (entry.level === 'error') $('log-details').open = true;
}

// ---- wiring -------------------------------------------------------------------------------

function renderAll() {
  renderTop();
  renderIngest();
  renderDestinations();
}

function wire() {
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-add').addEventListener('click', () => openDestDialog(null));
  $('btn-add-empty').addEventListener('click', () => openDestDialog(null));
  $('btn-key-show').addEventListener('click', () => {
    state.showIngestKey = !state.showIngestKey;
    renderIngest();
  });
  $('btn-key-copy').addEventListener('click', () => copy(state.config.ingest.streamKey, 'Stream key'));

  $('dest-form').addEventListener('submit', saveDest);
  $('dest-cancel').addEventListener('click', () => $('dest-dialog').close());
  $('dest-key-toggle').addEventListener('click', toggleDestKey);

  $('settings-form').addEventListener('submit', saveSettings);
  $('settings-cancel').addEventListener('click', () => $('settings-dialog').close());
  $('set-key-gen').addEventListener('click', () => {
    $('set-key').value = randomKey();
  });
  $('set-tls').addEventListener('change', syncTlsFields);
  $('set-cert-browse').addEventListener('click', () => browse('set-cert', 'Choose TLS certificate'));
  $('set-certkey-browse').addEventListener('click', () => browse('set-certkey', 'Choose TLS private key'));
  $('open-data').addEventListener('click', () => api.openDataFolder());

  $('confirm-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('confirm-dialog').close();
    if (!pendingDelete) return;
    const res = await api.deleteDestination(pendingDelete);
    pendingDelete = null;
    if (!res.ok) toast(res.error);
  });
  $('confirm-cancel').addEventListener('click', () => $('confirm-dialog').close());

  api.onStatus((s) => {
    state.status = s;
    renderAll();
  });
  api.onConfig((c) => {
    state.config = c;
    renderAll();
  });
  api.onLog(appendLog);
}

async function main() {
  wire();
  const init = await api.init();
  state.config = init.config;
  state.status = init.status;
  state.presets = init.presets;
  document.body.dataset.platform = init.platform;
  init.logs.forEach(appendLog);
  renderAll();
}

main();
