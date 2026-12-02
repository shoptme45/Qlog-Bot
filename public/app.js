'use strict';
const CAT = { messages: '#E4572E', voice: '#3B82F6', members: '#22A06B', invites: '#9B59B6', moderation: '#C0392B', roles: '#D9A21B', channels: '#1ABC9C', emojis: '#E91E63', server: '#8A8F98', webhooks: '#E67E22' };
const $ = (s, e = document) => e.querySelector(s);
const root = $('#root');
const S = { me: null, cfg: null, guildId: localStorage.getItem('guildId') || '' };
let live = null;

function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  for (const c of kids.flat(Infinity)) { if (c == null || c === false) continue; e.append(c.nodeType ? c : document.createTextNode(String(c))); }
  return e;
}
const logoImg = () => h('img', { class: 'lg-img', src: '/assets/logo.png', alt: 'Qlog' });
const pill = (t, c) => h('span', { class: 'pill ' + (c || '') }, t);
const dot = (c) => h('i', { class: 'd', style: 'background:' + c });
const toast = (m, k) => { const t = h('div', { class: 'toast ' + (k || ''), role: 'status' }, m); $('#toasts').append(t); setTimeout(() => t.remove(), 3500); };
const ago = (ts) => { const s = Math.max(1, Math.round((Date.now() - ts) / 1000)); return s < 60 ? s + 's ago' : s < 3600 ? Math.round(s / 60) + ' min ago' : s < 86400 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago'; };
const bytes = (n) => n > 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n > 1e3 ? Math.round(n / 1e3) + ' KB' : n + ' B';
const STATE = { ok: ['Delivering', 'ok'], unset: ['Not set', ''], off: ['Turned off', ''], missing: ['Channel deleted', 'warn'], noperm: ['Missing permission', 'bad'], failing: ['Last send failed', 'bad'] };
const canEdit = () => !!S.me?.access?.canEdit;
const isOwner = () => !!S.me?.access?.isOwner;
const roleLabel = (r) => r === 'owner' ? 'Server Owner' : r === 'admin' ? 'Admin Role' : 'View Only';
const guildUrl = (path) => path + (path.includes('?') ? '&' : '?') + 'guildId=' + encodeURIComponent(S.guildId);

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Dash': '1' };
  if (S.guildId) headers['X-Guild-Id'] = S.guildId;
  const r = await fetch('/api' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { showLogin(); throw new Error('auth'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const act = async (fn, okMsg) => { try { const r = await fn(); if (okMsg) toast(okMsg); return r; } catch (e) { if (e.message !== 'auth') toast(e.message, 'err'); } };

function selectServer(id) {
  if (!id) return;
  S.guildId = id;
  localStorage.setItem('guildId', id);
  S.me = null;
  S.cfg = null;
  location.hash = '#/overview';
  route();
}

function goToServerSelect() {
  if (live) { live.close(); live = null; }
  location.hash = '#/servers';
}

async function logoutNow() {
  try { await fetch('/auth/logout', { method: 'POST', headers: { 'X-Dash': '1' } }); } catch {}
  S.me = null; S.cfg = null; S.guildId = '';
  localStorage.removeItem('guildId');
  showLogin();
}

function promptPrivateKey(actionLabel) {
  return new Promise((resolve) => {
    const dlg = h('dialog', { class: 'key-dlg', 'aria-labelledby': 'seal-dlg-title' });
    const keyIn = h('input', {
      class: 'inp',
      type: 'password',
      autocomplete: 'off',
      placeholder: 'Paste your offline backup private key…',
      autofocus: true,
      style: 'width:100%',
    });
    const cancelBtn = h('button', { type: 'submit', value: 'cancel', class: 'btn g' }, 'Cancel');
    const unlockBtn = h('button', { type: 'submit', value: 'unlock', class: 'btn' }, actionLabel);
    const form = h('form', { method: 'dialog', class: 'stack' },
      h('h1', { id: 'seal-dlg-title' }, 'Unlock zero-knowledge backup'),
      h('p', { class: 'mut', style: 'margin:0' }, 'This backup is sealed with your public key. Paste your offline private key to decrypt it for this action only (never stored on the server).'),
      keyIn,
      h('div', { class: 'row wrap', style: 'justify-content:flex-end' }, cancelBtn, unlockBtn));
    dlg.append(form);
    dlg.addEventListener('close', () => {
      const rv = dlg.returnValue;
      dlg.returnValue = '';
      const val = rv === 'unlock' ? keyIn.value.trim() : '';
      keyIn.value = '';
      dlg.remove();
      resolve(val || null);
    });
    document.body.append(dlg);
    dlg.showModal();
  });
}

function showLogin() {
  root.replaceChildren(h('div', { class: 'login' }, h('div', { class: 'card login-card' },
    h('img', { class: 'login-banner', src: '/assets/banner.png', alt: 'Qlog — Private logging for your server' }),
    h('div', { class: 'login-body' },
      logoImg(),
      h('h1', { class: 'h' }, 'Qlog Dashboard'),
      h('p', { class: 'sub' }, 'Sign in with Discord to select and manage your servers.'),
      h('a', { class: 'btn', href: '/auth/login' }, 'Log in with Discord')))));
}

function readOnlyNotice() {
  if (canEdit()) return null;
  return h('div', { class: 'card banner' }, pill('View only', 'warn'), h('span', { class: 'mut' }, 'Only the server owner or a user with the configured admin role can edit settings for this server.'));
}

// ---------- landing page (select server first) ----------
async function pgLanding() {
  const data = await api('/guilds');
  const guilds = data.guilds || [];
  const search = h('input', { class: 'inp', placeholder: 'Search servers by name or Server ID…', 'aria-label': 'Search servers' });
  const grid = h('div', { class: 'grid2' });

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const list = guilds.filter((g) => !q || g.name.toLowerCase().includes(q) || g.id.includes(q));
    grid.replaceChildren(...(list.length ? list.map((g) => {
      const icon = g.icon
        ? h('img', { class: 'av-img', src: `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=64`, alt: '' })
        : h('i', { class: 'av' }, g.name[0]);
      return h('section', { class: 'card stack srv-card' },
        h('div', { class: 'bar' },
          h('div', { class: 'row' }, icon,
            h('div', {}, h('h2', { class: 'h2', style: 'margin:0' }, g.name), h('span', { class: 'mut' }, `Server ID: ${g.id}`))),
          h('button', { class: 'btn sm', onclick: () => selectServer(g.id) }, 'Open dashboard →')),
        h('div', { class: 'row wrap' },
          pill(roleLabel(g.role), g.canEdit ? 'pro' : 'warn'),
          pill(`${g.memberCount.toLocaleString()} members`),
          g.canEdit ? pill('Can edit', 'ok') : pill('Read only', '')));
    }) : [h('section', { class: 'card' }, h('p', { class: 'empty' }, guilds.length ? 'No servers match your search.' : 'No servers found yet. Invite Qlog to a server you own or administer first.'))]));
  };
  search.oninput = draw;
  draw();

  root.replaceChildren(h('div', { class: 'landing' },
    h('header', { class: 'land-top' },
      h('div', { class: 'brand-dark' }, logoImg(), h('span', {}, 'Qlog')),
      h('div', { class: 'row wrap' },
        data.user ? pill(data.user.name) : null,
        data.inviteUrl ? h('a', { class: 'btn sm', href: data.inviteUrl, target: '_blank', rel: 'noopener' }, '+ Add to server') : null,
        h('button', { type: 'button', class: 'btn g sm', onclick: logoutNow }, 'Sign out'))),
    h('main', { class: 'main' },
      h('div', { class: 'land-banner-wrap' },
        h('img', { class: 'land-banner', src: '/assets/banner.png', alt: 'Qlog — Private logging for your server' })),
      head('Select a server', `Choose which server dashboard you want to configure (${guilds.length} available).`),
      guilds.length > 1 ? search : null,
      grid)));
}

const hasNativeSwitch = typeof HTMLInputElement !== 'undefined' && 'switch' in HTMLInputElement.prototype;
const hasNativeInvoker = typeof HTMLButtonElement !== 'undefined' && 'commandForElement' in HTMLButtonElement.prototype;

if (!hasNativeInvoker) {
  if (!globalThis.CommandEvent) {
    globalThis.CommandEvent = class CommandEvent extends Event {
      constructor(type, { source, command, ...options } = {}) {
        super(type, options);
        this.source = source;
        this.command = command;
      }
    };
  }
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented) return;
    const button = event.composedPath().find((el) => el.matches?.('button[commandfor]'));
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
    const target = button.getRootNode().getElementById(button.getAttribute('commandfor'));
    const command = button.getAttribute('command');
    if (target && command) {
      target.dispatchEvent(new CommandEvent('command', { command, source: button }));
    }
  });
}

function switchInput({ id, name, checked, disabled, describedby }) {
  const props = {
    type: 'checkbox',
    id,
    name,
    switch: true,
    checked: !!checked,
    disabled: !!disabled,
  };
  if (describedby) props['aria-describedby'] = describedby;
  if (!hasNativeSwitch) {
    props.role = 'switch';
    props.class = 'switch-ctrl';
  }
  return h('input', props);
}

const srAnnouncer = h('div', { 'aria-live': 'polite', class: 'visually-hidden' });
if (document.body) document.body.append(srAnnouncer);
let srAnnounceTimer = null;

// ---------- shell (inside a selected server) ----------
const NAV = [
  ['overview', 'Overview', 'overview'],
  ['logging/channels', 'Logging', 'logging'],
  ['logs', 'Live logs', 'logs'],
  ['voice', 'Voice', 'voice'],
  ['automations', 'Automations', 'automations'],
  ['backups', 'Backups', 'backups'],
  ['settings', 'Settings', 'settings'],
];
function shell(active, main) {
  root.replaceChildren(h('div', { class: 'app' },
    h('aside', { class: 'nav' },
      h('div', { class: 'brand' }, logoImg(), h('span', {}, 'Qlog')),
      h('div', { class: 'sw' },
        S.me.guild.icon
          ? h('img', { class: 'av-img', src: `https://cdn.discordapp.com/icons/${S.me.guild.id}/${S.me.guild.icon}.png?size=64`, alt: '' })
          : h('i', { class: 'av' }, S.me.guild.name[0]),
        h('span', { class: 'grow', style: 'min-width:0;overflow:hidden;text-overflow:ellipsis' }, S.me.guild.name, h('small', {}, roleLabel(S.me.access.role)))),
      h('button', { class: 'nav-back', onclick: goToServerSelect }, '← Select server'),
      h('nav', { class: 'nav-links', 'aria-label': 'Primary' }, NAV.map(([k, n, g]) => h('a', { href: '#/' + k, class: g === active ? 'on' : '' }, n))),
      h('div', { class: 'grow' })),
    main));
}
function tabs(active) {
  return h('nav', { class: 'tabs' }, [['channels', 'Log channels'], ['ignore', 'Ignore rules'], ['format', 'Log format'], ['retention', 'Retention']]
    .map(([k, n]) => h('a', { class: 'tab' + (k === active ? ' on' : ''), href: '#/logging/' + k }, n)));
}
const mount = (el, ...kids) => { for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c); };
const head = (title, sub, ...right) => h('div', { class: 'bar' }, h('div', {}, h('h1', { class: 'h' }, title), h('p', { class: 'sub' }, sub)), h('div', { class: 'row wrap' }, right));
const refreshCfg = async () => { S.cfg = await api('/config'); };

// ---------- overview ----------
async function pgOverview(main) {
  const [o, hl] = await Promise.all([api('/overview'), api('/health')]);
  const max = Math.max(1, ...o.spark);
  const pts = o.spark.map((v, i) => `${Math.round(i * 220 / 11)},${Math.round(58 - (v / max) * 52)}`).join(' ');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '220'); svg.setAttribute('height', '64'); svg.setAttribute('viewBox', '0 0 220 64'); svg.setAttribute('aria-hidden', 'true');
  const pl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  for (const [k, v] of Object.entries({ fill: 'none', stroke: '#fff', 'stroke-width': '2.5', 'stroke-linejoin': 'round', 'stroke-linecap': 'round', pathLength: '1', points: pts })) pl.setAttribute(k, v);
  svg.append(pl);
  const count = h('div', { class: 'big' }, o.eventsToday.toLocaleString());
  const list = h('div', {});
  const item = (r) => h('div', { class: 'li' }, h('span', {}, dot(CAT[r.category] || '#888'), r.title), h('span', { class: 'mut' }, ago(r.ts)));
  const fill = (rows) => list.replaceChildren(...(rows.length ? rows.map(item) : [h('p', { class: 'empty' }, 'Nothing logged yet. Events appear here as they happen.')]));
  let recent = o.recent; fill(recent);
  const statusPill = (s) => pill(s.detail, s.status);
  mount(main, 
    head('Overview', `Everything your bot saw in ${S.me.guild.name}, at a glance.`,
      pill(`Online · ${S.me.bot.ping} ms`, 'ok'),
      canEdit() ? h('button', { class: 'btn', onclick: () => act(async () => { const r = await api('/test', { method: 'POST', body: {} }); const bad = r.results.filter((x) => x.status !== 'delivered'); if (bad.length) toast(`${bad.length} test(s) did not deliver: ${bad[0].error}`, 'err'); else toast('Test logs sent'); }) }, 'Send test log') : null),
    readOnlyNotice(),
    h('section', { class: 'hero' },
      h('div', {}, h('span', { class: 'eb' }, 'EVENTS TODAY'), count, h('p', {}, `${o.messagesStored.toLocaleString()} messages stored`)), svg,
      h('div', { class: 'r' }, h('span', { class: 'eb' }, 'DELIVERED'), h('div', { class: 'big' }, o.deliveredPct + '%'), h('p', {}, `Content kept ${Math.round(o.retentionMs / 864e5)} days`))),
    h('div', { class: 'grid2' },
      h('section', { class: 'card' }, h('h2', { class: 'h2' }, 'Recent activity'), list),
      h('section', { class: 'card' }, h('div', { class: 'bar' }, h('h2', { class: 'h2' }, 'Logging health'), hl.failed && canEdit() ? h('button', { class: 'btn sm', onclick: () => act(async () => { const r = await api('/retry', { method: 'POST' }); toast(`Re-sent ${r.delivered} of ${r.tried}`); route(); }) }, 'Retry failed') : null),
        hl.checks.map((c) => h('div', { class: 'li' }, h('span', {}, c.label), statusPill(c))))));
  live = new EventSource(guildUrl('/api/stream'));
  live.onmessage = (m) => { const e = JSON.parse(m.data); if (e.event === 'test') return; recent = [{ id: e.id, ts: e.ts, category: e.category, title: e.title }, ...recent].slice(0, 8); fill(recent); count.textContent = (Number(count.textContent.replace(/,/g, '')) + 1).toLocaleString(); };
}

// ---------- server backups (manual + auto + database & storage + guided restore) ----------
async function pgBackups(main) {
  let [data, st] = await Promise.all([api('/server-backups'), api('/storage')]);
  const editable = canEdit(), owner = isOwner();
  const kv = (rows) => h('div', { class: 'kv' }, rows.map(([a, b]) => [h('span', {}, a), h('span', {}, b)]));

  const labelIn = h('input', { class: 'inp', placeholder: 'Optional label (e.g. before role update)', disabled: !editable, 'aria-label': 'Backup label' });
  const msgCapSel = h('select', { class: 'sel', disabled: !editable, 'aria-label': 'Messages and images per channel' },
    [['50', '50 messages + images / channel'], ['100', '100 messages + images / channel'], ['200', '200 messages + images / channel'], ['0', 'Structure only (no messages)']].map(([v, n]) => h('option', { value: v }, n)));
  msgCapSel.value = '50';
  const autoOn = h('input', { type: 'checkbox', disabled: !editable, 'aria-label': 'Automatic backups enabled' });
  autoOn.checked = data.auto.enabled;
  const intSel = h('select', { class: 'sel', disabled: !editable, 'aria-label': 'Auto backup interval' },
    [['6', 'Every 6 hours'], ['12', 'Every 12 hours'], ['24', 'Daily (24 hours)'], ['72', 'Every 3 days'], ['168', 'Weekly (7 days)']].map(([v, n]) => h('option', { value: v }, n)));
  intSel.value = String(data.auto.intervalHours);
  const keepSel = h('select', { class: 'sel', disabled: !editable, 'aria-label': 'Backups to keep' },
    [['3', 'Keep latest 3'], ['5', 'Keep latest 5'], ['7', 'Keep latest 7'], ['14', 'Keep latest 14'], ['30', 'Keep latest 30']].map(([v, n]) => h('option', { value: v }, n)));
  keepSel.value = String(data.auto.keep);

  const autoInfo = h('span', { class: 'mut' });
  const storageBody = h('div', {});
  const listEl = h('div', {});
  const restoreSlot = h('div', {});
  const resultEl = h('div', {});
  let activeRestoreId = null;

  const drawStorage = () => {
    const rows = [
      ['Messages stored', st.messages.toLocaleString()],
      ['Log entries', st.logs.toLocaleString()],
      ['Saved files (this server)', `${bytes(st.filesBytes)}${st.quotas ? ` / ${bytes(st.quotas.maxGuildAttachmentBytes)}` : ''}`],
      ['Server backups (this server)', `${bytes(st.backupsBytes || 0)}${st.quotas ? ` / ${bytes(st.quotas.maxGuildBackupBytes)}` : ''}`],
      ['Zero-knowledge sealing', (data.sealingActive || st.sealingActive) ? 'Active (host cannot decrypt)' : 'Standard ENCRYPTION_KEY'],
    ];
    if (st.isOperator) {
      rows.push(
        ['Host Database', bytes(st.dbBytes || 0)],
        ['Last DB backup', st.lastBackup ? ago(st.lastBackup) : 'Never'],
        ['DB backups kept', `${(st.backups || []).length} (newest 7)`],
      );
    }
    storageBody.replaceChildren(kv(rows));
  };

  const drawAuto = () => {
    const a = data.auto;
    autoInfo.textContent = a.enabled
      ? `Auto runs every ${a.intervalHours}h · Last: ${a.lastAutoBackup ? ago(a.lastAutoBackup) : 'Pending'}`
      : 'Automatic backups are OFF';
  };

  const showResult = (stats, label) => {
    resultEl.replaceChildren(h('section', { class: 'card banner' },
      pill('Restored', 'ok'),
      h('span', { class: 'mut' },
        `${label}: ${stats.rolesCreated} role(s) created, ${stats.rolesUpdated} updated · ${stats.categoriesCreated} categor(y/ies) · ${stats.channelsCreated} channel(s) created, ${stats.channelsUpdated} updated · ${stats.emojisCreated || 0} emoji(s) · ${stats.messagesRestored || 0} message(s), ${stats.mediaRestored || 0} image(s)/file(s)` +
        (stats.safetyBackupId ? ` · Safety backup #${stats.safetyBackupId} saved` : '') +
        (stats.skipped ? ` · ${stats.skipped} skipped (hierarchy/perms)` : ''))));
  };

  const openRestorePanel = (target) => {
    activeRestoreId = target.id || null;
    drawList();
    let mode = 'safe';
    let safety = true;
    let restoreMsgs = true;
    let restoreEmojis = true;

    const renderPanel = () => {
      const modeSel = h('select', { class: 'sel', 'aria-label': 'Restore mode', onchange: (e) => { mode = e.target.value; renderPanel(); } },
        h('option', { value: 'safe' }, 'Safe revert — update existing roles/channels/permissions & recreate missing ones'),
        h('option', { value: 'exact' }, 'Full exact revert — delete extra channels/roles & rebuild exact version (replays all text & images)'));
      modeSel.value = mode;
      const safetyBox = h('input', { type: 'checkbox', 'aria-label': 'Create pre-restore safety backup', onchange: (e) => { safety = e.target.checked; renderPanel(); } });
      safetyBox.checked = safety;
      const msgsBox = h('input', { type: 'checkbox', 'aria-label': 'Restore channel text and images', onchange: (e) => { restoreMsgs = e.target.checked; renderPanel(); } });
      msgsBox.checked = restoreMsgs;
      const emojiBox = h('input', { type: 'checkbox', 'aria-label': 'Restore custom emojis', onchange: (e) => { restoreEmojis = e.target.checked; renderPanel(); } });
      emojiBox.checked = restoreEmojis;

      const goBtn = h('button', { class: 'btn' }, `Confirm & revert server to ${target.shortTitle}`);
      const cancelBtn = h('button', { class: 'btn g', onclick: () => { activeRestoreId = null; restoreSlot.replaceChildren(); drawList(); } }, 'Cancel');
      goBtn.onclick = () => {
        const exact = mode === 'exact';
        const msg = exact
          ? `FULL EXACT REVERT of ${S.me.guild.name} to ${target.title}? Existing channels and roles not in this backup will be deleted and rebuilt.`
          : `Revert ${S.me.guild.name} to ${target.title}? Existing roles, channels, permissions, and Qlog settings will be reverted to match this version.`;
        if (!confirm(msg)) return;
        goBtn.disabled = true;
        goBtn.textContent = 'Restoring…';
        act(async () => {
          try {
            let privateKey = null;
            if (target.sealed) {
              privateKey = await promptPrivateKey('Unlock & restore');
              if (!privateKey) return;
            }
            const r = target.snapshot
              ? await api('/server-backups/restore-json', { method: 'POST', body: { snapshot: target.snapshot, clearExisting: exact, safetyBackup: safety, restoreMessages: restoreMsgs, restoreEmojis } })
              : await api(`/server-backups/${target.id}/restore`, { method: 'POST', body: { clearExisting: exact, safetyBackup: safety, restoreMessages: restoreMsgs, restoreEmojis, ...(privateKey ? { privateKey } : {}) } });
            if (r.backups) data.backups = r.backups;
            st = await api('/storage');
            activeRestoreId = null;
            restoreSlot.replaceChildren();
            drawStorage(); drawList();
            showResult(r.stats, target.title);
            toast('Server reverted to backup');
          } finally {
            goBtn.disabled = false;
            goBtn.textContent = `Confirm & revert server to ${target.shortTitle}`;
          }
        });
      };

      restoreSlot.replaceChildren(h('section', { class: 'card stack hi-card' },
        h('div', { class: 'bar' }, h('h2', { class: 'h2', style: 'margin:0' }, `Restore & revert to ${target.title}`), pill('Guided Restore Flow', 'pro')),
        h('div', { class: 'steps' },
          h('div', { class: 'step active' }, h('b', {}, '1. Selected version'), target.summary),
          h('div', { class: 'step active' }, h('b', {}, '2. Revert mode'), mode === 'safe' ? 'Safe revert (update + recreate)' : 'Full exact revert (rebuild 1:1)'),
          h('div', { class: 'step' }, h('b', {}, '3. Apply & verify'), safety ? 'Saves safety backup first' : 'No safety backup')),
        modeSel,
        h('label', { class: 'row' }, msgsBox, h('span', {}, 'Restore channel text messages & images (replays via webhook with original names/avatars)')),
        h('label', { class: 'row' }, emojiBox, h('span', {}, 'Restore missing custom emojis & server icon/banner')),
        h('label', { class: 'row' }, safetyBox, h('span', {}, 'Create a pre-restore safety backup first (so you can undo anytime)')),
        h('div', { class: 'row wrap' }, goBtn, cancelBtn)));
    };
    renderPanel();
    restoreSlot.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const fileIn = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
  fileIn.onchange = async () => {
    const file = fileIn.files?.[0];
    fileIn.value = '';
    if (!file) return;
    try {
      const snap = JSON.parse(await file.text());
      if (!snap?.server) return toast('Invalid backup JSON file', 'err');
      if (!snap?.server?.id || String(snap.server.id) !== String(S.me.guild.id)) return toast('Access denied: missing or mismatched server ID in backup JSON', 'err');
      openRestorePanel({
        title: `uploaded file (${file.name})`,
        shortTitle: file.name,
        summary: `"${snap.server.name}" · ${(snap.roles || []).filter((r) => !r.isEveryone && !r.managed).length} roles, ${(snap.channels || []).length} channels`,
        snapshot: snap,
      });
    } catch { toast('Could not parse JSON file', 'err'); }
  };

  const downloadBackup = async (b) => {
    let privateKey = null;
    if (b.sealed) {
      privateKey = await promptPrivateKey('Unlock & download');
      if (!privateKey) return;
    }
    await act(async () => {
      const r = await fetch(`/api/server-backups/${b.id}/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Dash': '1', 'X-Guild-Id': S.guildId },
        body: JSON.stringify(privateKey ? { privateKey } : {}),
      });
      if (r.status === 401) { showLogin(); return; }
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || r.statusText);
      }
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `server-backup-${S.me.guild.id}-${b.id}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  };

  const drawList = () => {
    const rows = data.backups || [];
    listEl.replaceChildren(...(rows.length ? rows.map((b) => h('div', { class: 'li' },
      h('span', {},
        pill(b.type === 'auto' ? 'Auto' : 'Manual', b.type === 'auto' ? 'pro' : 'ok'), ' ',
        b.sealed ? [pill('Sealed', 'pro'), ' '] : null,
        h('b', {}, `#${b.id}`), b.label ? ` · ${b.label}` : '',
        h('span', { class: 'mut' }, ` · ${b.role_count} roles, ${b.category_count} categories, ${b.channel_count} channels, ${b.emoji_count} emojis, ${b.message_count || 0} msgs, ${b.media_count || 0} images/files · ${bytes(b.size_bytes)} · ${ago(b.created_at)}`)),
      h('div', { class: 'row' },
        editable ? h('button', { class: 'btn sm', onclick: () => openRestorePanel({
          id: b.id,
          sealed: !!b.sealed,
          title: `Backup #${b.id}${b.label ? ` (${b.label})` : ''}`,
          shortTitle: `#${b.id}`,
          summary: `#${b.id}${b.label ? ` · ${b.label}` : ''} (${b.role_count} roles, ${b.channel_count} channels)`,
        }) }, activeRestoreId === b.id ? 'Selected' : 'Restore') : null,
        editable ? h('button', { type: 'button', class: 'btn g sm', onclick: () => downloadBackup(b) }, 'JSON') : null,
        editable ? h('button', { class: 'btn g sm', onclick: () => act(async () => {
          data = { ...data, backups: (await api(`/server-backups/${b.id}`, { method: 'DELETE' })).backups };
          if (activeRestoreId === b.id) { activeRestoreId = null; restoreSlot.replaceChildren(); }
          drawList();
        }, 'Backup deleted') }, 'Delete') : null)))
      : [h('p', { class: 'empty' }, 'No server backups saved yet. Click Back up now or wait for the next automatic snapshot.')]));
  };

  drawStorage();
  drawAuto();
  drawList();

  mount(main, 
    head('Server backups', `Full encrypted snapshots of ${S.me.guild.name} — roles, channels, permissions, emojis, icon/banner, text messages & images.`,
      editable ? h('button', { class: 'btn g', onclick: () => fileIn.click() }, 'Restore from JSON') : null,
      fileIn),
    readOnlyNotice(),
    resultEl,
    h('div', { class: 'grid2' },
      h('section', { class: 'card stack' },
        h('h2', { class: 'h2', style: 'margin:0' }, 'Manual & automatic backups'),
        h('div', { class: 'row' },
          h('div', { class: 'grow' }, labelIn),
          h('button', { class: 'btn', style: 'white-space:nowrap', disabled: !editable, onclick: () => act(async () => {
            toast('Backing up server, messages & images…');
            const r = await api('/server-backups', { method: 'POST', body: { label: labelIn.value.trim() || null, messagesPerChannel: Number(msgCapSel.value) } });
            labelIn.value = '';
            data = { backups: r.backups, auto: r.auto };
            st = await api('/storage');
            drawStorage(); drawAuto(); drawList();
          }, 'Server backup created') }, 'Back up now')),
        msgCapSel,
        h('div', { class: 'divider' }),
        h('label', { class: 'row' }, autoOn, h('span', {}, 'Enable automatic scheduled backups')),
        h('div', { class: 'grid2' }, intSel, keepSel),
        h('div', { class: 'bar' },
          autoInfo,
          h('button', { class: 'btn g sm', disabled: !editable, onclick: () => act(async () => {
            const r = await api('/server-backups/auto', { method: 'PUT', body: { enabled: autoOn.checked, intervalHours: Number(intSel.value), keep: Number(keepSel.value) } });
            data.auto = r.auto;
            drawAuto();
          }, 'Auto backup schedule saved') }, 'Save schedule'))),
      h('section', { class: 'card stack' },
        h('h2', { class: 'h2', style: 'margin:0' }, 'Database & storage'),
        storageBody)),
    restoreSlot,
    h('section', { class: 'card' },
      h('div', { class: 'bar' }, h('h2', { class: 'h2', style: 'margin:0' }, 'Saved server backups'), h('span', { class: 'mut' }, editable ? 'Click Restore on any version below to revert.' : 'Only the server owner or configured admin role can restore.')),
      listEl));
}

// ---------- logging: channels ----------
async function pgChannels(main) {
  const [hl] = await Promise.all([api('/health'), refreshCfg()]);
  const cfg = S.cfg, chans = cfg.guild.channels, editable = canEdit();
  const chanSel = (val, label, onchange) => {
    const s = h('select', { class: 'sel', 'aria-label': label, disabled: !editable, onchange: (e) => onchange(e.target.value || null) }, h('option', { value: '' }, 'Not set'), chans.map((c) => h('option', { value: c.id }, '#' + c.name)));
    s.value = val || ''; return s;
  };
  const all = chanSel('', 'Channel for all logs', () => {});
  const rows = cfg.categories.map((c) => {
    const cur = cfg.channels[c.key] || {};
    const st = h('span', {});
    const setSt = (s) => { const [t, k] = STATE[s.state] || [s.state, '']; st.replaceChildren(pill(s.detail && s.state !== 'ok' ? s.detail : t, k)); };
    setSt(hl.channels[c.key]);
    const refresh = async () => { setSt((await api('/health')).channels[c.key]); };
    const save = (patch, msg) => act(async () => { await api('/channels/' + c.key, { method: 'PUT', body: patch }); await refresh(); }, msg);
    const fmt = h('select', { class: 'sel', 'aria-label': c.name + ' format', disabled: !editable, onchange: (e) => save({ format: e.target.value || null }, 'Format saved') },
      h('option', { value: '' }, 'Default'), cfg.formats.map((f) => h('option', { value: f }, f[0].toUpperCase() + f.slice(1))));
    fmt.value = cur.format || '';
    const on = h('input', { type: 'checkbox', 'aria-label': c.name + ' on', disabled: !editable, onchange: (e) => save({ enabled: e.target.checked }) });
    on.checked = cur.enabled !== false;
    return h('div', { class: 'tr' }, h('span', {}, dot(CAT[c.key]), c.name),
      chanSel(cur.channelId, c.name + ' channel', (v) => save({ channelId: v }, 'Channel saved')), fmt, st, on,
      h('button', { class: 'btn g sm', disabled: !editable, onclick: () => act(async () => { const r = (await api('/test', { method: 'POST', body: { category: c.key } })).results[0]; if (r.status === 'delivered') toast('Test sent'); else toast(r.error || 'Not delivered', 'err'); await refresh(); }) }, 'Test'));
  });
  mount(main, 
    head('Logging', 'Choose where each log goes. Changes apply instantly.', h('button', { class: 'btn g', onclick: () => act(async () => { await api('/health'); toast('Permissions checked'); route(); }) }, 'Run permission check')),
    tabs('channels'),
    readOnlyNotice(),
    editable ? h('section', { class: 'card bar' }, h('div', {}, h('h2', { class: 'h2' }, 'Quick setup'), h('span', { class: 'mut' }, 'Send every log type to one channel, then adjust below.')),
      h('div', { class: 'row' }, all, h('button', { class: 'btn', onclick: () => all.value ? act(async () => { await api('/channels-all', { method: 'POST', body: { channelId: all.value } }); route(); }, 'All logs now go there') : toast('Pick a channel first', 'err') }, 'Apply to all'))) : null,
    h('section', { class: 'card' },
      h('div', { class: 'tr head' }, h('span', {}, 'Log type'), h('span', {}, 'Channel'), h('span', {}, 'Format'), h('span', {}, 'Status'), h('span', {}, 'On'), h('span', {})), rows));
}

// ---------- logging: ignore rules ----------
async function pgIgnore(main) {
  await refreshCfg();
  const editable = canEdit();
  let all = (await api('/ignores')).ignores;
  const cards = [];
  const mk = (type, title, desc, control, getValue, ph) => {
    const chips = h('div', { class: 'chips' }), count = h('span', { class: 'pill' });
    const draw = () => {
      const mine = all.filter((i) => i.type === type);
      count.textContent = mine.length + ' ignored';
      chips.replaceChildren(...mine.map((i) => h('span', { class: 'chip' }, i.label, editable ? h('button', { 'aria-label': 'Remove ' + i.label, onclick: () => act(async () => { all = (await api(`/ignores?type=${type}&target=${encodeURIComponent(i.target)}`, { method: 'DELETE' })).ignores; cards.forEach((f) => f()); }) }, '×') : null)));
    };
    cards.push(draw); draw();
    return h('section', { class: 'card' }, h('div', { class: 'bar' }, h('h2', { class: 'h2' }, title), count), h('p', { class: 'mut' }, desc),
      editable ? h('div', { class: 'row' }, h('div', { class: 'grow' }, control), h('button', { class: 'btn', onclick: () => { const v = getValue(); if (!v) return toast(ph, 'err'); act(async () => { all = (await api('/ignores', { method: 'POST', body: { type, target: v } })).ignores; cards.forEach((f) => f()); }); } }, 'Add')) : null, chips);
  };
  const sel = (items, ph, pfx) => h('select', { class: 'sel', 'aria-label': ph }, h('option', { value: '' }, ph), items.map((i) => h('option', { value: i.id }, pfx + i.name)));
  const chSel = sel(S.cfg.guild.channels, 'Add a channel', '#'), roleSel = sel(S.cfg.guild.roles, 'Add a role', '@');
  const memIn = h('input', { class: 'inp', placeholder: 'Name or user ID', 'aria-label': 'Add a member' }), txtIn = h('input', { class: 'inp', placeholder: 'Prefix or phrase, e.g. !play', 'aria-label': 'Add a prefix or phrase' });
  mount(main, head('Logging', 'Choose what Qlog leaves out of your logs.'), tabs('ignore'), readOnlyNotice(),
    h('div', { class: 'grid2' },
      mk('channel', 'Channels', 'Nothing from these channels is logged.', chSel, () => chSel.value, 'Pick a channel first'),
      mk('user', 'Members', 'Messages and actions by these members are skipped.', memIn, () => memIn.value.trim(), 'Type a name or ID first'),
      mk('role', 'Roles', 'Anyone with these roles is skipped.', roleSel, () => roleSel.value, 'Pick a role first'),
      mk('content', 'Message content', 'Messages that contain these are skipped.', txtIn, () => txtIn.value.trim(), 'Type a prefix or phrase first')));
}

// ---------- logging: format ----------
async function pgFormat(main) {
  await refreshCfg();
  const editable = canEdit();
  const demo = {
    qlog: h('div', { class: 'emb', style: 'border-left-color:#F08C2E' }, h('b', {}, 'Message Deleted'), h('span', {}, 'anyone up for sim night on Friday?'), h('span', {}, 'Message author: @jetstream\nChannel: #general\nDeleted by: @mara.k\nJump to context'), h('small', { class: 'mut' }, 'ID: 1428220215514103810 · [User ID] [Customise]')),
    embed: h('div', { class: 'emb' }, h('b', {}, 'Message Deleted'), h('span', {}, 'hello everyone'), h('span', {}, 'Message author: @Sam · Channel: #general')),
    compact: h('div', { class: 'emb' }, h('span', {}, '**Message Deleted** — hello everyone\nMessage author: @Sam • Channel: #general')),
    json: h('div', { class: 'emb' }, h('span', {}, '{\n  "event": "message_delete",\n  "user": "123…",\n  "description": "hello everyone"\n}')),
  };
  const desc = {
    qlog: 'Qlog stacked card with inline Jump link, ID footer, and User ID / Customise buttons.',
    embed: 'Rich cards with field columns and a jump button.',
    compact: 'One short line per event. Best for busy servers.',
    json: 'Structured data. Best for other bots and scripts.',
  };
  const btns = {};
  const pick = (f) => act(async () => { await api('/format', { method: 'PUT', body: { format: f } }); S.cfg.format = f; for (const k in btns) btns[k].classList.toggle('on', k === f); }, 'Default format saved');
  for (const f of S.cfg.formats) btns[f] = h('button', { class: 'opt' + (S.cfg.format === f ? ' on' : ''), disabled: !editable, onclick: () => pick(f) }, h('h3', {}, f[0].toUpperCase() + f.slice(1)), h('p', { class: 'mut' }, desc[f]), demo[f]);
  mount(main, head('Logging', 'Pick how logs look by default. You can override it per log type on the Log channels tab.'), tabs('format'), readOnlyNotice(), h('div', { class: 'grid2' }, Object.values(btns)));
}

// ---------- logging: retention ----------
async function pgRetention(main) {
  await refreshCfg();
  const lim = S.cfg.limits;
  const kv = (rows) => h('div', { class: 'kv' }, rows.map(([a, b]) => [h('span', {}, a), h('span', {}, b)]));
  mount(main, head('Logging', 'How long things are kept on this host.'), tabs('retention'), readOnlyNotice(),
    h('section', { class: 'card' },
      h('h2', { class: 'h2' }, 'Retention policy'),
      kv([
        ['Deleted-message content', Math.round(lim.messageRetention / 864e5) + ' days'],
        ['Searchable history', lim.searchDays + ' days'],
        ['Automations per server', String(lim.maxAutomations)],
        ['CSV export & voice mod logs', 'Enabled'],
      ]),
      h('p', { class: 'mut' }, 'Older content is removed automatically every 15 minutes. View Database & storage and manage backups on the ', h('a', { href: '#/backups', style: 'color:var(--tab)' }, 'Backups'), ' page.')));
}

// ---------- live logs ----------
async function pgLogs(main) {
  await refreshCfg();
  const f = { q: '', category: '', days: '7', status: '' };
  const list = h('div', {}), detail = h('section', { class: 'card' }, h('p', { class: 'empty' }, 'Select an entry to see the details.'));
  let rows = [], selected = null, more = h('button', { class: 'btn g sm' }, 'Load more');
  const rowEl = (r) => { const b = h('button', { class: 'li' + (r.id === selected ? ' sel' : ''), onclick: () => open(r.id) }, h('span', {}, dot(CAT[r.category] || '#888'), r.summary.split(' | ')[0]), h('span', { class: 'mut' }, r.status === 'failed' ? pill('failed', 'bad') : ago(r.ts))); return b; };
  const draw = () => list.replaceChildren(...(rows.length ? rows.map(rowEl) : [h('p', { class: 'empty' }, 'No matching logs.')]));
  const qs = (before) => '/logs?' + new URLSearchParams({ ...f, ...(before ? { before } : {}) });
  const load = async (append) => { const r = await api(qs(append && rows.length ? rows[rows.length - 1].id : '')); rows = append ? rows.concat(r.logs) : r.logs; more.hidden = r.logs.length < 40; draw(); };
  more.onclick = () => load(true);
  async function open(id) {
    selected = id; draw();
    const d = await api('/logs/' + id), p = d.payload;
    const col = CAT[d.category] || '#888';
    const emb = h('div', { class: 'emb', style: 'border-left-color:' + col }, h('b', {}, p.title), p.description ? h('span', {}, p.description) : null, (p.fields || []).map((x) => h('div', { class: 'f' }, h('span', {}, x.name), h('span', {}, x.value))));
    detail.replaceChildren(h('div', { class: 'stack' },
      h('div', { class: 'row wrap' }, pill(d.status, d.status === 'delivered' ? 'ok' : d.status === 'failed' ? 'bad' : ''), h('span', { class: 'mut' }, new Date(d.ts).toLocaleString())),
      h('h2', { class: 'h2' }, p.title), emb,
      d.error ? h('p', { class: d.status === 'failed' ? 'err' : 'mut' }, d.error) : null,
      d.edits.length ? [h('h2', { class: 'h2' }, `Edit history (${d.edits.length})`), d.edits.map((e) => h('div', { class: 'li' }, h('span', {}, e.content || '(empty)'), h('span', { class: 'mut' }, new Date(e.ts).toLocaleTimeString())))] : null,
      d.files.length ? [h('h2', { class: 'h2' }, 'Files'), d.files.map((x) => h('div', { class: 'li' }, h('span', {}, `${x.name} · ${bytes(x.size)}`), x.recovered ? h('a', { class: 'btn g sm', href: guildUrl(`/api/logs/${d.id}/files/${x.index}`) }, 'Download') : pill('not saved')))] : null,
      h('div', { class: 'row wrap' }, p.jumpUrl ? h('a', { class: 'btn', href: p.jumpUrl, target: '_blank', rel: 'noopener' }, 'Jump to message') : null,
        h('button', { class: 'btn g', onclick: () => navigator.clipboard?.writeText(String(d.id)).then(() => toast('ID copied')) }, 'Copy ID'))));
  }
  const sel = (key, opts, label) => { const s = h('select', { class: 'sel', 'aria-label': label, onchange: (e) => { f[key] = e.target.value; load(); } }, opts.map(([v, n]) => h('option', { value: v }, n))); s.value = f[key]; return s; };
  const days = [['1', 'Last 24 hours'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['365', 'Last year']];
  const search = h('input', { class: 'inp', placeholder: 'Search text', 'aria-label': 'Search text' });
  let timer; search.oninput = () => { clearTimeout(timer); timer = setTimeout(() => { f.q = search.value; load(); }, 300); };
  const liveBox = h('input', { type: 'checkbox', checked: true, 'aria-label': 'Live' });
  const exp = h('a', { class: 'btn g', href: guildUrl('/api/export') }, 'Export CSV');
  mount(main, head('Live logs', 'Search your history. New events appear as they happen.', h('label', { class: 'row mut' }, liveBox, 'Live'), exp),
    h('div', { class: 'grid2' }, search, h('div', { class: 'grid2' }, sel('category', [['', 'All events'], ...S.cfg.categories.map((c) => [c.key, c.name])], 'Event type'), sel('days', days, 'Date range'))),
    h('div', { class: 'grid2' }, h('section', { class: 'card' }, list, h('div', { class: 'row' }, more)), detail));
  await load(); if (rows[0]) open(rows[0].id);
  live = new EventSource(guildUrl('/api/stream'));
  live.onmessage = (m) => { if (!liveBox.checked || f.q || f.category) return; const e = JSON.parse(m.data); rows = [{ id: e.id, ts: e.ts, category: e.category, status: e.status, summary: e.summary }, ...rows]; draw(); };
}

// ---------- automations ----------
async function pgAuto(main) {
  await refreshCfg();
  const editable = canEdit();
  let data = await api('/automations');
  const list = h('div', {}), note = h('p', { class: 'mut' });
  const draw = () => {
    note.textContent = `${data.automations.length} of ${data.limit} automations configured for ${S.me.guild.name}.`;
    list.replaceChildren(...(data.automations.length ? data.automations.map((a) => h('div', { class: 'li' }, h('span', {}, h('b', {}, a.name), ` · on ${a.event === '*' ? 'any event' : a.event}${a.contains ? ` containing "${a.contains}"` : ''} → ${a.action}`),
      editable ? h('button', { class: 'btn g sm', onclick: () => act(async () => { data = await api('/automations/' + a.id, { method: 'DELETE' }); draw(); }, 'Removed') }, 'Remove') : null)) : [h('p', { class: 'empty' }, 'No automations yet.')]));
  };
  draw();
  const name = h('input', { class: 'inp', placeholder: 'Name', 'aria-label': 'Name', disabled: !editable }), contains = h('input', { class: 'inp', placeholder: 'Only if the log contains… (optional)', 'aria-label': 'Contains', disabled: !editable });
  const ev = h('select', { class: 'sel', 'aria-label': 'Event', disabled: !editable }, h('option', { value: '*' }, 'Any event'), S.cfg.events.map((e) => h('option', { value: e }, e)));
  const action = h('select', { class: 'sel', 'aria-label': 'Action', disabled: !editable }, h('option', { value: 'alert' }, 'Alert a channel'), h('option', { value: 'flag' }, 'Flag the log with 🚩'), h('option', { value: 'timeout' }, 'Time the user out'));
  const ch = h('select', { class: 'sel', 'aria-label': 'Alert channel', disabled: !editable }, S.cfg.guild.channels.map((c) => h('option', { value: c.id }, '#' + c.name)));
  const mins = h('input', { class: 'inp', type: 'number', min: 1, max: 40320, value: 10, 'aria-label': 'Minutes', disabled: !editable });
  const extra = h('div', {}, ch);
  action.onchange = () => extra.replaceChildren(action.value === 'alert' ? ch : action.value === 'timeout' ? mins : h('span', { class: 'mut' }, 'No extra settings.'));
  mount(main, head('Automations', 'Act automatically when a log matches.'), readOnlyNotice(),
    h('div', { class: 'grid2' },
      h('section', { class: 'card stack' }, h('h2', { class: 'h2' }, 'New automation'), name, ev, contains, action, extra,
        h('button', { class: 'btn', disabled: !editable, onclick: () => act(async () => { data = await api('/automations', { method: 'POST', body: { name: name.value.trim(), event: ev.value, contains: contains.value.trim(), action: action.value, channelId: ch.value, minutes: mins.value } }); name.value = ''; contains.value = ''; draw(); }, 'Automation created') }, 'Create automation')),
      h('section', { class: 'card' }, h('h2', { class: 'h2' }, 'Your automations'), note, list)));
}

// ---------- voice protection (silent opus frames + auto-reconnect) ----------
async function pgVoice(main) {
  let v = await api('/voice');
  const editable = canEdit();
  let busy = false;

  const statusPill = h('span', {});
  const spinner = h('progress', { class: 'loading-spinner', 'aria-label': 'Updating voice connection', hidden: true });
  const kvBox = h('div', { class: 'kv' });
  const noticeBox = h('div', {});
  const formStatus = h('span', { class: 'mut', role: 'status', 'aria-live': 'polite' });

  const chSel = h('select', { class: 'sel', id: 'vc-channel', name: 'channelId', disabled: !editable, 'aria-describedby': 'vc-channel-hint' },
    h('option', { value: '' }, v.voiceChannels.length ? 'Select a voice channel…' : 'No voice channels found'),
    v.voiceChannels.map((c) => h('option', { value: c.id }, '🔊 ' + c.name)));
  chSel.value = v.config.channelId || '';

  const silentSw = switchInput({ id: 'vc-silent', name: 'silentFrames', checked: v.config.silentFrames, disabled: !editable, describedby: 'vc-silent-hint' });
  const intervalIn = h('input', {
    class: 'inp',
    id: 'vc-interval',
    name: 'intervalSec',
    type: 'number',
    min: 5,
    max: 120,
    step: 1,
    inputmode: 'numeric',
    required: true,
    value: v.config.intervalSec,
    disabled: !editable,
    'aria-invalid': 'false',
    'aria-describedby': 'vc-interval-hint',
    'data-error': 'vc-interval-err',
  });
  const intervalErr = h('span', { class: 'field-err', id: 'vc-interval-err', hidden: true },
    h('span', { role: 'img', 'aria-label': 'Error' }, '❌'),
    ' Enter a whole number between 5 and 120 seconds.');
  const reconnectSw = switchInput({ id: 'vc-reconnect', name: 'autoReconnect', checked: v.config.autoReconnect, disabled: !editable, describedby: 'vc-reconnect-hint' });
  const deafSw = switchInput({ id: 'vc-deaf', name: 'selfDeaf', checked: v.config.selfDeaf, disabled: !editable, describedby: 'vc-deaf-hint' });

  const linkIntervalError = (shown) => {
    const ids = ['vc-interval-hint'];
    if (shown) ids.push('vc-interval-err');
    intervalIn.setAttribute('aria-describedby', ids.join(' '));
  };

  let intervalTouched = false;
  let intervalAnnounced = false;
  const validateInterval = (showError, announce = false) => {
    const raw = intervalIn.value.trim();
    const num = Number(raw);
    const msg = (!raw || !Number.isInteger(num) || num < 5 || num > 120)
      ? 'Enter a whole number between 5 and 120 seconds.'
      : '';
    intervalIn.setCustomValidity(msg);
    if (msg && showError) {
      intervalIn.classList.add('user-invalid-fallback');
      intervalIn.setAttribute('aria-invalid', 'true');
      linkIntervalError(true);
      intervalErr.hidden = false;
      if (announce && !intervalAnnounced) {
        intervalAnnounced = true;
        clearTimeout(srAnnounceTimer);
        srAnnouncer.textContent = '';
        srAnnounceTimer = setTimeout(() => {
          srAnnouncer.textContent = 'Silent frame interval (seconds): Error: ' + msg;
        }, 500);
      }
    } else if (!msg) {
      intervalIn.classList.remove('user-invalid-fallback');
      intervalIn.setAttribute('aria-invalid', 'false');
      linkIntervalError(false);
      intervalErr.hidden = true;
      intervalAnnounced = false;
      clearTimeout(srAnnounceTimer);
      srAnnouncer.textContent = '';
    }
    return !msg;
  };
  intervalIn.addEventListener('blur', () => {
    if (!intervalTouched && intervalIn.value === String(v.config.intervalSec)) return;
    intervalTouched = true;
    validateInterval(true, true);
  });
  intervalIn.addEventListener('input', () => {
    intervalTouched = true;
    if (intervalIn.getAttribute('aria-invalid') === 'true') {
      validateInterval(true, false);
    } else {
      intervalIn.setCustomValidity('');
      intervalIn.classList.remove('user-invalid-fallback');
      intervalIn.setAttribute('aria-invalid', 'false');
      linkIntervalError(false);
      intervalErr.hidden = true;
    }
  });

  const silentBadge = h('span', { class: 'pill', 'aria-hidden': 'true' });
  const reconnectBadge = h('span', { class: 'pill', 'aria-hidden': 'true' });
  const btnJoin = h('button', { type: 'button', class: 'btn', commandfor: 'voice-control-panel', command: '--voice-join' }, 'Join voice channel');
  const btnSend = h('button', { type: 'button', class: 'btn g', commandfor: 'voice-control-panel', command: '--voice-send-silent' }, 'Send silent Opus frame');
  const btnToggleSilent = h('button', { type: 'button', class: 'btn g btn-toggle', commandfor: 'voice-control-panel', command: '--voice-toggle-silent', 'aria-pressed': String(v.config.silentFrames) }, 'Silent frames', silentBadge);
  const btnToggleReconnect = h('button', { type: 'button', class: 'btn g btn-toggle', commandfor: 'voice-control-panel', command: '--voice-toggle-reconnect', 'aria-pressed': String(v.config.autoReconnect) }, 'Auto-reconnect', reconnectBadge);
  const btnLeave = h('button', { type: 'button', class: 'btn g', commandfor: 'voice-control-panel', command: '--voice-leave' }, 'Disconnect');
  const btnRefresh = h('button', { type: 'button', class: 'btn g sm', commandfor: 'voice-control-panel', command: '--voice-refresh' }, 'Refresh');
  const btnSave = h('button', { type: 'submit', class: 'btn', 'aria-disabled': !editable ? 'true' : null }, 'Save voice settings');

  const syncButtons = () => {
    const st = v.state, cfg = v.config;
    const ready = st.status === 'ready';
    const disconnected = st.status === 'disconnected';
    silentBadge.textContent = cfg.silentFrames ? 'ON' : 'OFF';
    silentBadge.className = 'pill ' + (cfg.silentFrames ? 'ok' : '');
    btnToggleSilent.setAttribute('aria-pressed', String(cfg.silentFrames));
    reconnectBadge.textContent = cfg.autoReconnect ? 'ON' : 'OFF';
    reconnectBadge.className = 'pill ' + (cfg.autoReconnect ? 'ok' : '');
    btnToggleReconnect.setAttribute('aria-pressed', String(cfg.autoReconnect));

    const setDisabled = (btn, off) => {
      if (off) btn.setAttribute('aria-disabled', 'true');
      else btn.removeAttribute('aria-disabled');
    };
    setDisabled(btnJoin, !editable || busy);
    setDisabled(btnSend, !editable || busy || !ready);
    setDisabled(btnToggleSilent, !editable || busy);
    setDisabled(btnToggleReconnect, !editable || busy);
    setDisabled(btnLeave, !editable || busy || disconnected);
    setDisabled(btnRefresh, busy);
    setDisabled(btnSave, !editable || busy);
    spinner.hidden = !busy;
  };

  const renderState = () => {
    const st = v.state, cfg = v.config;
    let label = 'Disconnected', cls = '';
    if (st.status === 'ready') { label = 'Connected'; cls = 'ok'; }
    else if (st.status === 'reconnecting') { label = `Reconnecting (attempt #${st.reconnectAttempts})`; cls = 'warn'; }
    else if (st.status === 'connecting' || st.status === 'signalling') { label = 'Connecting…'; cls = 'warn'; }
    else if (st.modDisconnected) { label = 'Stopped · Moderator disconnected'; cls = 'bad'; }

    statusPill.replaceChildren(pill(label, cls));

    const rows = [
      ['Channel', st.channelName ? `🔊 ${st.channelName}` : (st.channelId || 'Not selected')],
      ['Silent Opus frames', cfg.silentFrames ? `Enabled (every ${cfg.intervalSec}s)` : 'Disabled'],
      ['Frames sent', st.lastFrameAt ? `${st.framesSent.toLocaleString()} · last ${ago(st.lastFrameAt)}` : String(st.framesSent.toLocaleString())],
      ['Auto-reconnect', cfg.autoReconnect ? 'Enabled (skips 4014 mod kicks via Audit Log)' : 'Disabled'],
      ['Connected since', st.connectedAt && st.status === 'ready' ? ago(st.connectedAt) : '—'],
      ['Voice WS ping', st.wsPing != null ? `${Math.round(st.wsPing)} ms` : '—'],
    ];
    if (st.lastDisconnectReason) rows.push(['Last event', st.lastDisconnectReason]);
    if (st.lastError) rows.push(['Last error', st.lastError]);
    kvBox.replaceChildren(...rows.flatMap(([k, val]) => [h('span', {}, k), h('span', {}, val)]));

    if (st.modDisconnected) {
      noticeBox.replaceChildren(h('div', { class: 'card banner', role: 'status' },
        pill('4014 Audit Log Check', 'warn'),
        h('span', { class: 'mut' }, 'Auto-reconnect was skipped because Audit Logs recorded a moderator disconnecting the bot.')));
    } else {
      noticeBox.replaceChildren();
    }
    syncButtons();
  };

  const syncFormInputs = () => {
    chSel.value = v.config.channelId || '';
    silentSw.checked = v.config.silentFrames;
    intervalIn.value = String(v.config.intervalSec);
    reconnectSw.checked = v.config.autoReconnect;
    deafSw.checked = v.config.selfDeaf;
    intervalTouched = false;
    validateInterval(false, false);
  };

  const runAction = async (fn, okMsg) => {
    if (busy) return;
    busy = true;
    syncButtons();
    try {
      const next = await fn();
      if (next) { v = next; renderState(); syncFormInputs(); }
      if (okMsg) toast(okMsg);
    } catch (e) {
      if (e.message !== 'auth') toast(e.message, 'err');
    } finally {
      busy = false;
      syncButtons();
    }
  };

  const panel = h('section', { class: 'card stack', id: 'voice-control-panel' },
    h('div', { class: 'bar' },
      h('div', { class: 'row' }, h('h2', { class: 'h2', style: 'margin:0' }, 'Live voice controls'), spinner),
      h('div', { class: 'row' }, statusPill, btnRefresh)),
    kvBox,
    h('div', { class: 'voice-actions' }, btnJoin, btnSend, btnToggleSilent, btnToggleReconnect, btnLeave));

  const commandHandlers = {
    '--voice-join': () => {
      if (!editable) return toast('Only the server owner or configured admin role can control voice.', 'err');
      const channelId = chSel.value || v.config.channelId;
      if (!channelId) { chSel.focus(); return toast('Select a voice channel first', 'err'); }
      return runAction(() => api('/voice/join', { method: 'POST', body: { channelId } }), 'Connecting to voice channel');
    },
    '--voice-leave': () => {
      if (!editable || v.state.status === 'disconnected') return;
      return runAction(() => api('/voice/leave', { method: 'POST', body: {} }), 'Disconnected from voice channel');
    },
    '--voice-send-silent': () => {
      if (!editable) return toast('Only the server owner or configured admin role can send frames.', 'err');
      if (v.state.status !== 'ready') return toast('Connect to a voice channel first', 'err');
      return runAction(() => api('/voice/silent-frame', { method: 'POST', body: {} }), 'Silent Opus frame sent');
    },
    '--voice-toggle-silent': () => {
      if (!editable) return toast('Only the server owner or configured admin role can edit settings.', 'err');
      return runAction(() => api('/voice/settings', { method: 'PUT', body: { silentFrames: !v.config.silentFrames } }),
        `Silent Opus frames ${!v.config.silentFrames ? 'enabled' : 'disabled'}`);
    },
    '--voice-toggle-reconnect': () => {
      if (!editable) return toast('Only the server owner or configured admin role can edit settings.', 'err');
      return runAction(() => api('/voice/settings', { method: 'PUT', body: { autoReconnect: !v.config.autoReconnect } }),
        `Auto-reconnect ${!v.config.autoReconnect ? 'enabled' : 'disabled'}`);
    },
    '--voice-refresh': () => runAction(() => api('/voice'), 'Voice status refreshed'),
  };

  panel.addEventListener('command', (event) => {
    if (event.source?.getAttribute('aria-disabled') === 'true') return;
    const handler = commandHandlers[event.command];
    if (handler) handler();
  });

  const settingsForm = h('form', {
    class: 'card stack',
    'aria-labelledby': 'voice-settings-heading',
    novalidate: true,
    onsubmit: (e) => {
      e.preventDefault();
      if (busy) return;
      if (!editable) return toast('Only the server owner or configured admin role can save settings.', 'err');
      intervalTouched = true;
      if (!validateInterval(true, false)) {
        intervalIn.focus();
        return;
      }
      runAction(async () => {
        const res = await api('/voice/settings', {
          method: 'PUT',
          body: {
            channelId: chSel.value || null,
            silentFrames: silentSw.checked,
            intervalSec: Number(intervalIn.value),
            autoReconnect: reconnectSw.checked,
            selfDeaf: deafSw.checked,
          },
        });
        formStatus.textContent = 'Settings saved.';
        return res;
      }, 'Voice protection settings saved');
    },
  },
  h('h2', { class: 'h2', id: 'voice-settings-heading', style: 'margin:0' }, 'Voice protection settings'),
  h('fieldset', { class: 'fieldset' },
    h('legend', {}, 'Keep-alive & reconnect configuration'),
    h('div', { class: 'field' },
      h('label', { for: 'vc-channel' }, 'Default voice channel'),
      h('span', { class: 'field-hint', id: 'vc-channel-hint' }, 'Channel used by Join voice channel and automatic startup restore.'),
      chSel),
    h('div', { class: 'switch-row' },
      silentSw,
      h('div', { class: 'switch-meta' },
        h('label', { for: 'vc-silent' }, 'Send Silent Opus Frames (Beat Idle Timeout)'),
        h('span', { class: 'field-hint', id: 'vc-silent-hint' }, 'Periodically transmits a 3-byte silent Opus packet (0xF8 0xFF 0xFE) to prevent Discord auto-kicks for inactivity.'))),
    h('div', { class: 'field' },
      h('label', { for: 'vc-interval' }, 'Silent frame interval (seconds)'),
      h('span', { class: 'field-hint', id: 'vc-interval-hint' }, 'Recommended: 15–30 seconds (allowed range: 5–120 seconds).'),
      intervalIn,
      intervalErr),
    h('div', { class: 'switch-row' },
      reconnectSw,
      h('div', { class: 'switch-meta' },
        h('label', { for: 'vc-reconnect' }, 'Auto-Reconnect on Voice Server Drops'),
        h('span', { class: 'field-hint', id: 'vc-reconnect-hint' }, 'Automatically rejoins after voice server/network drops. On close code 4014, checks Audit Logs and skips reconnect if a moderator disconnected the bot.'))),
    h('div', { class: 'switch-row' },
      deafSw,
      h('div', { class: 'switch-meta' },
        h('label', { for: 'vc-deaf' }, 'Self-Deafen in voice channel'),
        h('span', { class: 'field-hint', id: 'vc-deaf-hint' }, 'Saves bandwidth and indicates the bot is not recording audio.')))),
  h('div', { class: 'bar' },
    formStatus,
    btnSave));

  renderState();
  mount(main,
    head('Voice protection', 'Keep the bot in voice with silent Opus frames and smart Audit-Log-aware auto-reconnect.'),
    readOnlyNotice(),
    noticeBox,
    h('div', { class: 'grid2' }, panel, settingsForm));

  live = new EventSource(guildUrl('/api/stream'));
  live.addEventListener('voice', (m) => {
    try {
      const next = JSON.parse(m.data);
      v = { ...v, config: next.config, state: next.state };
      renderState();
    } catch { /* ignore parse error */ }
  });
}

// ---------- settings ----------
async function pgSettings(main) {
  await refreshCfg();
  const me = S.me, cur = localStorage.getItem('theme') || 'auto';
  const btns = {};
  const setTheme = (v) => { localStorage.setItem('theme', v); applyTheme(); for (const k in btns) btns[k].classList.toggle('on', k === v); };
  for (const [k, n] of [['light', 'Light'], ['dark', 'Dark'], ['auto', 'Match system']]) btns[k] = h('button', { class: k === cur ? 'on' : '', onclick: () => setTheme(k) }, n);
  const kv = (rows) => h('div', { class: 'kv' }, rows.map(([a, b]) => [h('span', {}, a), h('span', {}, b)]));
  const up = me.bot.uptimeSec;

  const curAdminId = (S.cfg.adminRoleIds || [])[0] || '';
  const curAdminName = S.cfg.guild.roles.find((r) => r.id === curAdminId)?.name;
  const roleSel = h('select', { class: 'sel', 'aria-label': 'Admin role', disabled: !isOwner() },
    h('option', { value: '' }, 'Server owner only (no admin role)'),
    S.cfg.guild.roles.map((r) => h('option', { value: r.id }, '@' + r.name)));
  roleSel.value = curAdminId;

  mount(main, head('Settings', 'Appearance, access control, your account and server details.'),
    h('div', { class: 'grid2' },
      h('section', { class: 'card stack' }, h('h2', { class: 'h2' }, 'Appearance'), h('p', { class: 'mut' }, 'Choose light, dark, or follow your device.'), h('div', { class: 'seg' }, Object.values(btns))),
      h('section', { class: 'card stack' }, h('h2', { class: 'h2' }, 'Account'), kv([['Signed in as', me.user.name], ['Access', roleLabel(me.access.role)], ['Can edit settings', canEdit() ? 'Yes' : 'No (view only)']]), h('button', { type: 'button', class: 'btn g', onclick: logoutNow }, 'Sign out')),
      h('section', { class: 'card stack' }, h('h2', { class: 'h2' }, 'Admin role'),
        h('p', { class: 'mut' }, 'Only the server owner or members with this specific role can edit settings for this server.'),
        isOwner()
          ? h('div', { class: 'row' }, h('div', { class: 'grow' }, roleSel),
            h('button', { class: 'btn', onclick: () => act(async () => { await api('/admin-role', { method: 'PUT', body: { roleId: roleSel.value || null } }); S.me = null; await refreshCfg(); route(); }, 'Admin role saved') }, 'Save'))
          : kv([['Configured role', curAdminName ? '@' + curAdminName : (curAdminId || 'Server owner only')]])),
      h('section', { class: 'card' }, h('h2', { class: 'h2' }, 'Server'), kv([['Name', me.guild.name], ['Server ID', me.guild.id], ['Members', me.guild.memberCount.toLocaleString()]]), h('div', { style: 'margin-top:12px' }, h('button', { class: 'btn g sm', onclick: goToServerSelect }, '← Switch server'))),
      h('section', { class: 'card' }, h('h2', { class: 'h2' }, 'Bot'), kv([['Account', me.bot.tag], ['Servers', String(me.bot.serverCount)], ['Latency', me.bot.ping + ' ms'], ['Uptime', up > 3600 ? Math.round(up / 3600) + ' h' : Math.round(up / 60) + ' min'], ['Node', me.bot.node]]))));
}

// ---------- theme + router ----------
function applyTheme() {
  const p = localStorage.getItem('theme') || 'auto', r = document.documentElement;
  const next = p === 'dark' || (p === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  if (r.dataset.theme && r.dataset.theme !== next) { r.classList.add('theme-fade'); setTimeout(() => r.classList.remove('theme-fade'), 450); }
  r.dataset.theme = next;
}
if (window.matchMedia) matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

const ROUTES = {
  overview: [pgOverview, 'overview'],
  'logging/channels': [pgChannels, 'logging'],
  'logging/ignore': [pgIgnore, 'logging'],
  'logging/format': [pgFormat, 'logging'],
  'logging/retention': [pgRetention, 'logging'],
  logs: [pgLogs, 'logs'],
  voice: [pgVoice, 'voice'],
  automations: [pgAuto, 'automations'],
  backups: [pgBackups, 'backups'],
  settings: [pgSettings, 'settings'],
};
const ROUTE_TITLES = {
  overview: 'Overview',
  logging: 'Logging',
  logs: 'Live logs',
  voice: 'Voice protection',
  automations: 'Automations',
  backups: 'Backups',
  settings: 'Settings',
};
let lastRouteKey = null;
async function route() {
  if (live) { live.close(); live = null; }
  clearTimeout(srAnnounceTimer);
  srAnnouncer.textContent = '';
  const key = location.hash.replace(/^#\/?/, '');
  document.documentElement.toggleAttribute('data-enter', key !== lastRouteKey);
  lastRouteKey = key;
  if (!key || key === 'servers') {
    document.title = 'Select Server | Qlog Dashboard';
    try { await pgLanding(); }
    catch (e) { if (e.message !== 'auth') root.replaceChildren(h('main', { class: 'main' }, h('p', { class: 'err' }, 'Something went wrong: ' + e.message))); }
    return;
  }
  if (!S.guildId) { location.hash = '#/servers'; return; }
  const [fn, group] = ROUTES[key] || ROUTES.overview;
  document.title = `${ROUTE_TITLES[group] || 'Dashboard'} | Qlog Dashboard`;
  const main = h('main', { class: 'main' });
  try {
    if (!S.me || S.me.guild.id !== S.guildId) {
      try {
        S.me = await api('/me');
      } catch (e) {
        if (e.message === 'auth') throw e;
        S.guildId = ''; localStorage.removeItem('guildId'); S.me = null;
        location.hash = '#/servers';
        return;
      }
      await refreshCfg();
    }
    shell(group, main);
    await fn(main);
  } catch (e) { if (e.message !== 'auth') { if (!main.isConnected) root.replaceChildren(main); mount(main, h('p', { class: 'err' }, 'Something went wrong: ' + e.message)); } }
}
addEventListener('hashchange', route);
route();
