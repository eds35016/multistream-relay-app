'use strict';

/* global window, document, localStorage, CSS, api, state, $, h, toast */
// The Chat & Alerts tab. Uses api, state, $, h and toast from app.js. This file loads
// before app.js and only touches them inside functions, which app.js triggers
// through chatInit() once the app has started.

const chatState = {
  platforms: [],
  sources: [], // from config
  settings: { sevenTv: true },
  statuses: [], // from the chat manager
  view: 'relay',
  addPlatform: 'twitch',
  editing: null, // the source being edited in the dialog, or null when adding
  unreadAlerts: 0,
  stick: true, // chat is scrolled to the bottom and follows new messages
};

const MAX_CHAT_LINES = 400;
const MAX_ALERTS = 150;
// Image hosts allowed for emotes (the page's Content-Security-Policy allows the same ones).
const EMOTE_HOSTS = ['static-cdn.jtvnw.net', 'cdn.7tv.app', 'files.kick.com', 'yt3.ggpht.com'];
const EMOTE_HOST_SUFFIXES = ['.tiktokcdn.com', '.tiktokcdn-us.com', '.tiktokcdn-eu.com'];

function allowedImage(url) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return false;
  try {
    const host = new URL(url).hostname;
    return EMOTE_HOSTS.includes(host) || EMOTE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

// ---- small helpers -------------------------------------------------------------

function chatPlatformInfo(id) {
  const p = chatState.platforms.find((x) => x.id === id);
  if (p) return p;
  // Platforms with alerts (through StreamElements) but no chat source, such as YouTube: use the relay preset's name and colour.
  const preset = state.presets.find((x) => x.id === id);
  if (preset) return { id, name: preset.name, color: preset.color, mark: preset.name[0] };
  return { id, name: id, color: '#8B95A7' };
}

function platformMark(p) {
  return p.mark || p.name[0];
}

function platformTag(ev) {
  const p = chatPlatformInfo(ev.platform);
  let title = `${p.name} · ${ev.channel}`;
  if (ev.via) {
    const via = chatPlatformInfo(ev.via).name;
    title = `${p.name} · via ${via}${ev.channel && ev.channel !== via ? ` (${ev.channel})` : ''}`;
  }
  const el = h('span', { class: 'logo tiny', title }, platformMark(p));
  el.style.setProperty('--brand', p.color);
  return el;
}

function clockTime(ms) {
  const d = new Date(ms);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// Twitch's palette for users who never picked a colour.
const DEFAULT_NAME_COLORS = ['#FF0000', '#0000FF', '#008000', '#B22222', '#FF7F50', '#9ACD32', '#FF4500', '#2E8B57', '#DAA520', '#D2691E', '#5F9EA0', '#1E90FF', '#FF69B4', '#8A2BE2', '#00FF7F'];
const nameColors = new Map();

/** Returns a name colour that is readable on the dark background (very dark colours are lightened). */
function nameColor(hex, name) {
  const key = `${hex}|${hex ? '' : name}`;
  if (nameColors.has(key)) return nameColors.get(key);
  let c = hex;
  if (!c) {
    let hash = 0;
    for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    c = DEFAULT_NAME_COLORS[hash % DEFAULT_NAME_COLORS.length];
  }
  const r = parseInt(c.slice(1, 3), 16) / 255;
  const g = parseInt(c.slice(3, 5), 16) / 255;
  const b = parseInt(c.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let hue = 0;
  let sat = 0;
  const light = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    sat = light > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) hue = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) hue = ((b - r) / d + 2) * 60;
    else hue = ((r - g) / d + 4) * 60;
  }
  // Blues and purples look darker than their lightness suggests, so lift them more.
  const minLight = hue >= 200 && hue <= 290 ? 0.68 : 0.58;
  const out = `hsl(${Math.round(hue)} ${Math.round(sat * 100)}% ${Math.round(Math.max(light, minLight) * 100)}%)`;
  nameColors.set(key, out);
  return out;
}

const BADGES = {
  broadcaster: ['Streamer', 'broadcaster'],
  moderator: ['Mod', 'mod'],
  vip: ['VIP', 'vip'],
  founder: ['Founder', 'sub'],
  og: ['OG', 'og'],
  subscriber: ['Sub', 'sub'],
  member: ['Member', 'sub'],
  partner: ['✓', 'partner'],
  staff: ['Staff', 'staff'],
};

function badgeEls(badges) {
  const out = [];
  for (const b of badges || []) {
    const def = BADGES[b];
    if (!def || out.length >= 3) continue;
    if (b === 'subscriber' && badges.includes('founder')) continue;
    out.push(h('span', { class: `bdg ${def[1]}`, title: b }, def[0]));
  }
  return out;
}

/** Text with https links made clickable (they open in the default browser). */
function linkify(text) {
  const out = [];
  const re = /https:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer' }, m[0]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function isEmoteEl(x) {
  return x instanceof window.Element && (x.classList.contains('emote') || x.classList.contains('emote-stack'));
}

function partEls(parts) {
  const out = [];
  for (const p of parts || []) {
    if (p.emote && allowedImage(p.url)) {
      const srcset = allowedImage(p.url2x) ? `${p.url2x} 2x` : null;
      const title = p.provider === '7tv' ? `${p.emote} (7TV)` : p.emote;
      const img = h('img', { class: `emote${p.zeroWidth ? ' zw' : ''}`, src: p.url, srcset, alt: p.emote, title, referrerpolicy: 'no-referrer', draggable: 'false' });
      if (p.zeroWidth) {
        // A zero-width emote is drawn on top of the emote before it.
        let i = out.length - 1;
        while (i >= 0 && typeof out[i] === 'string' && !out[i].trim()) i--;
        if (i >= 0 && isEmoteEl(out[i])) {
          out.length = i + 1;
          let stack = out[i];
          if (!stack.classList.contains('emote-stack')) {
            stack = h('span', { class: 'emote-stack' }, out[i]);
            out[i] = stack;
          }
          stack.append(img);
          continue;
        }
        img.classList.remove('zw');
      }
      out.push(img);
    } else {
      out.push(...linkify(p.text || p.emote || ''));
    }
  }
  return out;
}

// ---- chat feed ---------------------------------------------------------------------

function chatLine(ev) {
  if (ev.kind === 'notice') {
    return h('div', { class: 'msg notice', 'data-source': ev.sourceId }, h('time', {}, clockTime(ev.time)), platformTag(ev), h('span', { class: 'msg-text' }, ev.text));
  }
  const classes = ['msg'];
  if (ev.first) classes.push('first');
  if (ev.highlighted) classes.push('highlighted');
  if (ev.announcement) classes.push('announcement');
  if (ev.bits) classes.push('cheer');
  if (ev.deleted) classes.push('deleted');
  const color = nameColor(ev.user.color, ev.user.name);
  const name = h('span', { class: 'msg-name' }, ev.user.name);
  name.style.color = color;
  const text = h('span', { class: `msg-text${ev.action ? ' action' : ''}` }, ...partEls(ev.parts));
  if (ev.action) text.style.color = color;
  let label = null;
  if (ev.announcement) label = 'Announcement';
  else if (ev.first) label = 'First message';
  else if (ev.highlighted) label = 'Highlighted';
  else if (ev.bits) label = `${ev.bits} bits`;
  return h(
    'div',
    { class: classes.join(' '), 'data-source': ev.sourceId, 'data-msg': ev.msgId || null, 'data-user': ev.user.id || null, 'data-login': ev.user.login || null },
    ev.reply ? h('div', { class: 'msg-reply' }, '↪ Replying to ', h('b', {}, `@${ev.reply.name}`), `: ${ev.reply.text}`) : null,
    h('time', {}, clockTime(ev.time)),
    platformTag(ev),
    label ? h('span', { class: 'msg-label' }, label) : null,
    ...badgeEls(ev.user.badges),
    name,
    ev.action ? ' ' : h('span', { class: 'msg-colon' }, ': '),
    text,
  );
}

function chatScrollEl() {
  return $('chat-scroll');
}

function nearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 40;
}

function scrollChatToBottom() {
  const el = chatScrollEl();
  el.scrollTop = el.scrollHeight;
  chatState.stick = true;
  $('chat-jump').classList.add('hidden');
}

function appendChat(events) {
  if (!events.length) return;
  const list = $('chat-list');
  const frag = document.createDocumentFragment();
  for (const ev of events) frag.append(chatLine(ev));
  list.append(frag);
  while (list.children.length > MAX_CHAT_LINES) list.firstChild.remove();
  $('chat-waiting').classList.add('hidden');
  if (chatState.view !== 'chat') return; // scrolled when the tab is shown
  if (chatState.stick) scrollChatToBottom();
  else $('chat-jump').classList.remove('hidden');
}

function markDeleted(ev) {
  const lines = $('chat-list').querySelectorAll(`.msg[data-source="${CSS.escape(ev.sourceId)}"]`);
  for (const line of lines) {
    if (line.classList.contains('notice')) continue;
    if (ev.kind === 'delete' && line.dataset.msg !== ev.msgId) continue;
    if (ev.kind === 'clear' && (ev.userId || ev.login)) {
      const match = (ev.userId && line.dataset.user === ev.userId) || (ev.login && line.dataset.login === ev.login);
      if (!match) continue;
    }
    line.classList.add('deleted');
  }
}

// ---- alerts feed ---------------------------------------------------------------------

const ALERT_ICONS = { sub: '★', resub: '★', giftsub: '🎁', bits: '◆', kicks: '◆', gift: '✿', tip: '$', superchat: '$', reward: '◉', raid: '⚑', milestone: '✦', follow: '♥' };

function alertItem(ev, fresh) {
  const a = ev.alert;
  return h(
    'div',
    { class: `alert-item${fresh ? ' fresh' : ''}`, 'data-type': a.type },
    h('div', { class: 'alert-icon', 'aria-hidden': 'true' }, ALERT_ICONS[a.type] || '★'),
    h(
      'div',
      { class: 'alert-body' },
      h('div', { class: 'alert-title' }, platformTag(ev), h('b', {}, a.name), ` ${a.text}`),
      ev.parts && ev.parts.length ? h('div', { class: 'alert-msg' }, ...partEls(ev.parts)) : null,
    ),
    h('div', { class: 'alert-side' }, a.amount ? h('span', { class: 'alert-amount' }, a.amount) : null, h('time', {}, clockTime(ev.time))),
  );
}

function addAlerts(events, fresh) {
  if (!events.length) return;
  const list = $('alert-list');
  for (const ev of events) list.prepend(alertItem(ev, fresh));
  while (list.children.length > MAX_ALERTS) list.lastChild.remove();
  $('alert-waiting').classList.add('hidden');
  if (fresh && chatState.view !== 'chat') {
    chatState.unreadAlerts += events.length;
    renderTabBadge();
  }
}

function onChatEvents(batch) {
  const chat = [];
  const alerts = [];
  for (const ev of batch) {
    if (ev.kind === 'chat' || ev.kind === 'notice') chat.push(ev);
    else if (ev.kind === 'alert') alerts.push(ev);
    else if (ev.kind === 'delete' || ev.kind === 'clear') {
      appendChat(chat.splice(0)); // keep ordering: lines before the deletion must exist first
      markDeleted(ev);
    }
  }
  appendChat(chat);
  addAlerts(alerts, true);
}

// ---- sources: chips, dialog ---------------------------------------------------------------

function sourceStatus(st) {
  if (!st) return { tone: 'idle', label: 'Starting…' };
  switch (st.state) {
    case 'connected':
      return { tone: 'ok', label: 'Connected' };
    case 'connecting':
      return { tone: 'warn', label: 'Connecting…' };
    case 'reconnecting': {
      const left = st.retryAt ? Math.max(0, Math.ceil((st.retryAt - Date.now()) / 1000)) : 0;
      return { tone: 'warn', label: left ? `Reconnecting in ${left}s` : 'Reconnecting…' };
    }
    case 'waiting': {
      const left = st.retryAt ? Math.max(0, Math.ceil((st.retryAt - Date.now()) / 1000)) : 0;
      return { tone: 'idle', label: left ? `Not live · checking in ${left}s` : 'Not live' };
    }
    case 'error':
      return { tone: 'bad', label: 'Error' };
    case 'off':
      return { tone: 'idle', label: 'Off' };
    default:
      return { tone: 'idle', label: st.state };
  }
}

function statusFor(id) {
  return chatState.statuses.find((s) => s.id === id);
}

function renderChips() {
  const chips = $('chat-chips');
  chips.replaceChildren(
    ...chatState.sources.map((src) => {
      const p = chatPlatformInfo(src.platform);
      const st = statusFor(src.id);
      const s = sourceStatus(src.enabled ? st : { state: 'off' });
      const logo = h('span', { class: 'logo tiny' }, platformMark(p));
      logo.style.setProperty('--brand', p.color);
      const tip = [`${p.name} · ${src.channel}`, s.label, st && st.error ? st.error : ''].filter(Boolean).join('\n');
      return h('button', { type: 'button', class: 'chip pill', 'data-tone': s.tone, title: tip, onclick: openChatDialog }, h('span', { class: 'dot' }), logo, src.channel);
    }),
  );
  const enabled = chatState.sources.filter((s) => s.enabled);
  const connected = enabled.filter((s) => (statusFor(s.id) || {}).state === 'connected').length;
  $('chat-meta').textContent = enabled.length ? `${connected} of ${enabled.length} channel${enabled.length === 1 ? '' : 's'} connected` : '';
  const none = chatState.sources.length === 0;
  $('chat-setup').classList.toggle('hidden', !none);
  $('chat-grid').classList.toggle('hidden', none);
}

function renderSourceList() {
  const list = $('chat-source-list');
  if (!chatState.sources.length) {
    list.replaceChildren(h('p', { class: 'muted source-none' }, 'No channels yet. Add one below.'));
    return;
  }
  list.replaceChildren(
    ...chatState.sources.map((src) => {
      const p = chatPlatformInfo(src.platform);
      const st = statusFor(src.id);
      const s = sourceStatus(src.enabled ? st : { state: 'off' });
      const logo = h('span', { class: 'logo small' }, platformMark(p));
      logo.style.setProperty('--brand', p.color);
      const toggle = h('input', {
        type: 'checkbox',
        'aria-label': `Show ${p.name} ${src.channel}`,
        onchange: async (e) => {
          const res = await api.setChatSourceEnabled(src.id, e.target.checked);
          if (!res.ok) toast(res.error);
        },
      });
      toggle.checked = src.enabled;
      return h(
        'div',
        { class: 'source-row' },
        logo,
        h(
          'div',
          { class: 'source-main' },
          h('div', { class: 'source-name' }, src.channel, h('span', { class: 'pill', 'data-tone': s.tone }, h('span', { class: 'dot' }), s.label)),
          h('div', { class: 'source-sub muted', title: sourceDetail(src, st) }, sourceDetail(src, st)),
        ),
        h('label', { class: 'switch', title: 'Show this source’s chat and alerts' }, toggle, h('span', { class: 'track' })),
        h('button', { type: 'button', class: 'btn small ghost', onclick: () => startEdit(src) }, 'Edit'),
        h(
          'button',
          {
            type: 'button',
            class: 'btn small ghost',
            onclick: async () => {
              const res = await api.deleteChatSource(src.id);
              if (!res.ok) toast(res.error);
            },
          },
          'Remove',
        ),
      );
    }),
  );
}

/** The second line of a source row: its error, or what it covers. */
function sourceDetail(src, st) {
  if (src.secretUnreadable) return 'The saved token can’t be read on this computer. Edit to paste it again.';
  if (st && st.error && src.enabled) return st.error;
  const p = chatPlatformInfo(src.platform);
  if (p.kind === 'alerts') {
    const covers = (src.options && src.options.covers) || [];
    return covers.length ? `Alerts for ${covers.map((id) => chatPlatformInfo(id).name).join(', ')}` : p.name;
  }
  return p.name;
}

/** The channel name typed in the form, reduced to what a link needs. */
function typedChannel() {
  const el = $('chat-f-channel');
  const raw = el ? el.value.trim() : '';
  return raw
    .replace(/^(?:https?:\/\/)?(?:www\.)?[a-z.]+\.(?:com|tv)\/@?/i, '')
    .replace(/^@/, '')
    .split(/[/?#\s]/)[0]
    .toLowerCase();
}

function updateFieldLinks() {
  const channel = typedChannel();
  for (const a of $('chat-fields').querySelectorAll('a[data-template]')) {
    const needsChannel = a.dataset.template.includes('{channel}');
    const ok = !needsChannel || /^[a-z0-9_.-]{1,40}$/.test(channel);
    a.classList.toggle('disabled', !ok);
    if (ok) a.setAttribute('href', a.dataset.template.replace('{channel}', encodeURIComponent(channel)));
    else a.removeAttribute('href');
    a.title = ok ? '' : 'Type the channel name first';
  }
}

function fieldEl(f, src) {
  const id = `chat-f-${f.key}`;
  const hints = [];
  if (f.help) hints.push(f.help);
  const saved = src && (f.secret ? src.hasSecret : f.key === 'info');
  if (saved && f.keepHint) hints.push(f.keepHint);
  const link = f.link ? h('a', { class: 'field-link', target: '_blank', rel: 'noopener noreferrer', 'data-template': f.link.url }, `${f.link.label} ↗`) : null;
  const extra = hints.length || link ? h('p', { class: 'hint field-help' }, hints.join(' '), link ? ' ' : null, link) : null;

  if (f.type === 'checks') {
    const selected = src ? (src.options && src.options[f.key]) || [] : f.default || [];
    const boxes = (f.options || []).map((o) => {
      const cb = h('input', { type: 'checkbox', value: o.value });
      cb.checked = selected.includes(o.value);
      return h('label', { class: 'check' }, cb, o.label);
    });
    return h('div', { class: 'field', role: 'group', 'aria-label': f.label }, h('span', {}, f.label), h('div', { class: 'checks', id }, ...boxes), extra);
  }
  let input;
  if (f.type === 'textarea') {
    input = h('textarea', { id, rows: '3', class: 'mono', spellcheck: 'false', autocomplete: 'off', placeholder: f.placeholder || '' });
  } else {
    input = h('input', { id, type: f.type === 'password' ? 'password' : 'text', autocomplete: 'off', spellcheck: 'false', placeholder: f.placeholder || '' });
    if (f.type === 'password') input.classList.add('mono');
  }
  if (src && f.key === 'channel') input.value = src.channel;
  if (f.key === 'channel') input.addEventListener('input', updateFieldLinks);
  return h('div', { class: 'field' }, h('label', { for: id, class: 'field-label' }, f.label), input, extra);
}

function renderChatForm() {
  const src = chatState.editing;
  const p = chatPlatformInfo(chatState.addPlatform);
  for (const b of $('chat-platform-picker').children) b.setAttribute('aria-pressed', String(b.dataset.id === p.id));
  $('chat-platform-picker').classList.toggle('hidden', !!src);
  $('chat-legend').textContent = src ? `Edit ${p.name}${src.channel !== p.name ? ` · ${src.channel}` : ''}` : 'Add a source';
  $('chat-add').textContent = src ? 'Save' : 'Add';
  $('chat-cancel-edit').classList.toggle('hidden', !src);
  $('chat-help').textContent = p.help || '';
  $('chat-fields').replaceChildren(...(p.fields || []).map((f) => fieldEl(f, src)));
  $('chat-error').textContent = '';
  updateFieldLinks();
}

function focusFirstField() {
  const first = $('chat-fields').querySelector('input:not([type="checkbox"]), textarea');
  if (first) first.focus();
}

function selectChatPlatform(id) {
  chatState.addPlatform = id;
  chatState.editing = null;
  renderChatForm();
}

function startEdit(src) {
  chatState.editing = src;
  chatState.addPlatform = src.platform;
  renderChatForm();
  focusFirstField();
}

function stopEdit() {
  chatState.editing = null;
  renderChatForm();
}

function openChatDialog() {
  chatState.editing = null;
  $('chat-platform-picker').replaceChildren(
    ...chatState.platforms.map((p) => {
      const logo = h('span', { class: 'logo small' }, platformMark(p));
      const b = h('button', { type: 'button', class: 'platform', 'data-id': p.id, title: p.name, onclick: () => selectChatPlatform(p.id) }, logo, h('span', { class: 'platform-name' }, p.name));
      b.style.setProperty('--brand', p.color);
      return b;
    }),
  );
  if (!chatState.platforms.some((p) => p.id === chatState.addPlatform)) chatState.addPlatform = (chatState.platforms[0] || {}).id;
  renderChatForm();
  $('chat-7tv').checked = chatState.settings.sevenTv !== false;
  renderSourceList();
  $('chat-dialog').showModal();
  focusFirstField();
}

function collectChatInput() {
  const p = chatPlatformInfo(chatState.addPlatform);
  const input = { platform: p.id };
  if (chatState.editing) input.id = chatState.editing.id;
  for (const f of p.fields || []) {
    const el = $(`chat-f-${f.key}`);
    if (!el) continue;
    input[f.key] = f.type === 'checks' ? [...el.querySelectorAll('input:checked')].map((x) => x.value) : el.value;
  }
  return input;
}

async function addChatSource(e) {
  e.preventDefault();
  const btn = $('chat-add');
  const editing = !!chatState.editing;
  btn.disabled = true;
  const res = await api.saveChatSource(collectChatInput());
  btn.disabled = false;
  if (!res.ok) {
    $('chat-error').textContent = res.error;
    return;
  }
  chatState.editing = null;
  renderChatForm();
  toast(editing ? 'Saved' : 'Added');
}

// ---- tabs ------------------------------------------------------------------------------------

function renderTabBadge() {
  const badge = $('tab-chat-badge');
  badge.textContent = chatState.unreadAlerts > 99 ? '99+' : String(chatState.unreadAlerts);
  badge.classList.toggle('hidden', chatState.unreadAlerts === 0);
}

function showView(view) {
  chatState.view = view === 'chat' ? 'chat' : 'relay';
  const chat = chatState.view === 'chat';
  $('tab-relay').setAttribute('aria-selected', String(!chat));
  $('tab-chat').setAttribute('aria-selected', String(chat));
  $('view-relay').classList.toggle('hidden', chat);
  $('view-chat').classList.toggle('hidden', !chat);
  try {
    localStorage.setItem('view', chatState.view);
  } catch {
    // ignore
  }
  if (chat) {
    chatState.unreadAlerts = 0;
    renderTabBadge();
    if (chatState.stick) scrollChatToBottom();
  }
}

// ---- wiring ------------------------------------------------------------------------------------

function chatInit(init) {
  chatState.platforms = init.chatPlatforms || [];
  chatState.sources = init.config.chatSources || [];
  chatState.settings = init.config.chatSettings || { sevenTv: true };
  const snap = init.chat || { statuses: [], chat: [], alerts: [] };
  chatState.statuses = snap.statuses;

  $('tab-relay').addEventListener('click', () => showView('relay'));
  $('tab-chat').addEventListener('click', () => showView('chat'));
  $('btn-chat-sources').addEventListener('click', openChatDialog);
  $('btn-chat-setup').addEventListener('click', openChatDialog);
  $('chat-form').addEventListener('submit', addChatSource);
  $('chat-close').addEventListener('click', () => $('chat-dialog').close());
  $('chat-cancel-edit').addEventListener('click', stopEdit);
  $('chat-jump').addEventListener('click', scrollChatToBottom);
  $('btn-chat-clear').addEventListener('click', () => {
    $('chat-list').replaceChildren();
    $('alert-list').replaceChildren();
    $('chat-waiting').classList.remove('hidden');
    $('alert-waiting').classList.remove('hidden');
    scrollChatToBottom();
  });
  chatScrollEl().addEventListener('scroll', () => {
    if (chatState.view !== 'chat') return;
    chatState.stick = nearBottom(chatScrollEl());
    if (chatState.stick) $('chat-jump').classList.add('hidden');
  });

  api.onChatEvents(onChatEvents);
  api.onChatStatus((statuses) => {
    chatState.statuses = statuses;
    renderChips();
    if ($('chat-dialog').open) renderSourceList();
  });
  $('chat-7tv').addEventListener('change', async (e) => {
    const res = await api.saveChatSettings({ sevenTv: e.target.checked });
    if (!res.ok) toast(res.error);
    else toast(e.target.checked ? '7TV emotes on (for new messages)' : '7TV emotes off (for new messages)');
  });
  api.onConfig((c) => {
    chatState.sources = c.chatSources || [];
    chatState.settings = c.chatSettings || chatState.settings;
    if (chatState.editing) {
      // Keep editing the fresh copy; stop if it was removed.
      const fresh = chatState.sources.find((x) => x.id === chatState.editing.id);
      if (fresh) chatState.editing = fresh;
      else if ($('chat-dialog').open) stopEdit();
      else chatState.editing = null;
    }
    renderChips();
    if ($('chat-dialog').open) renderSourceList();
  });
  // Keep "Reconnecting in Ns" counting down.
  setInterval(() => {
    if (chatState.statuses.some((s) => s.state === 'reconnecting' || s.state === 'waiting')) {
      renderChips();
      if ($('chat-dialog').open) renderSourceList();
    }
  }, 1000);

  appendChat(snap.chat);
  addAlerts(snap.alerts, false);
  for (const ev of snap.chat) if (ev.deleted) markDeleted({ kind: 'delete', sourceId: ev.sourceId, msgId: ev.msgId });
  renderChips();
  let saved = 'relay';
  try {
    saved = localStorage.getItem('view') || 'relay';
  } catch {
    // ignore
  }
  showView(saved);
}

window.chatInit = chatInit;
