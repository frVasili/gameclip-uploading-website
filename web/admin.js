// Account page. Admin: server status and everyone who can sign in. Others: their own account (change name, storage).
import { api, $, esc, fmtBytes, ago, toast, copy, renderHeader, requireUser, initials, icon, blocks, ask, confirmDialog, promptDialog, menu } from './common.js';
import { deviceEncoder, encodeReport, encodeChoice, offerChoice, setEncodeChoice } from './device.js';

let me = null, people = new Map();

function secretBox(name, pw) {
  return `<div class="secret"><span class="slabel">Sign in as ${esc(name)}</span>
    <div class="sval"><code>${esc(pw)}</code><button class="small primary" data-copypw="${esc(pw)}" type="button">${icon('link')}Copy</button></div>
    <span class="snote">Shown once. Send it privately.</span></div>`;
}

const storage = (u) => (u.isAdmin || !u.quota
  ? `<span class="num">${fmtBytes(u.used)}</span>`
  : `<span class="store">${blocks(Math.min(1, u.used / u.quota), 12)}<span class="num">${esc(fmtBytes(u.used))} / ${esc(fmtBytes(u.quota))}</span></span>`);

// Everyone but the admin sees just their own account.
async function loadSelf() {
  const [st, sources, clips] = await Promise.all([api('/api/status'), api('/api/sources'), api('/api/clips')]);
  $('#selfView').hidden = false;
  $('#pwUser').value = me.name;
  const u = st.user, f = u.quota ? Math.min(1, u.used / u.quota) : 0;
  $('#meCard').innerHTML = `<div class="mehead"><span class="avatar big">${esc(initials(me.name))}</span><h2 class="mename">${esc(me.name)}</h2>
      <button type="button" data-rename="me" data-name="${esc(me.name)}">${icon('edit')}Change name</button></div>
    <div class="mestats">
      <div class="mestat"><span class="k">Storage</span>${u.quota ? `<span class="store">${blocks(f)}<span class="num">${esc(fmtBytes(u.used))} / ${esc(fmtBytes(u.quota))}</span></span>` : `<span class="num">${esc(fmtBytes(u.used))}</span>`}</div>
      <div class="mestat"><span class="k">Recordings</span><span class="num v">${sources.length}</span></div>
      <div class="mestat"><span class="k">Clips</span><span class="num v">${clips.length}</span></div></div>`;
}

async function load() {
  if (!me.admin) return loadSelf();
  const [st, data] = await Promise.all([api('/api/status'), api('/api/users')]);
  $('#adminView').hidden = false;
  const g = st.gpu || {};
  const tiles = [
    ['Free disk space', `<span class="num">${st.diskFree != null ? esc(fmtBytes(st.diskFree)) : '?'}</span>`],
    ['Encodes queued', `<span class="num">${st.queue}</span>`],
    ['GPU encoding', g.available ? `<span class="num ok" title="${esc(g.device)}${g.default ? ', on by default' : ', off by default'}">available</span>` : `<span class="num muted" title="${esc(g.error || '')}">off</span>`],
    ['Auto-delete', `<span class="num">${st.retentionDays ? `after ${st.retentionDays} days` : 'never'}</span>`],
    ['ffmpeg', `<span class="num" title="${esc(st.ffmpeg)}">${esc((String(st.ffmpeg).match(/version\s+(\S+)/) || [, st.ffmpeg])[1])}</span>`],
  ];
  $('#stats').innerHTML = tiles.map(([k, v]) => `<div class="tile"><span class="k">${k}</span><span class="v">${v}</span></div>`).join('');
  if (!$('#newQuota').value) $('#newQuota').value = data.defaultQuotaGB;
  loadInvites().catch((e) => toast(e.message, true));
  const rows = [{ ...data.admin, isAdmin: true, self: true }, ...data.users];
  people = new Map(rows.map((u) => [u.self ? 'me' : u.id, u]));
  $('#userCount').textContent = rows.length;
  renderRows(rows);
}

async function loadInvites() {
  const d = await api('/api/invites');
  if (!$('#invQuota').value) $('#invQuota').value = d.defaultQuotaGB;
  $('#inviteCount').textContent = d.invites.length;
  $('#invites').innerHTML = d.invites.map((i) => `<tr><td class="inote">${i.note ? esc(i.note) : '<span class="muted">No note</span>'}</td>
    <td class="num">${esc(fmtBytes(i.quota))}</td><td class="num nowrap">expires ${esc(new Date(i.expires).toLocaleDateString())}</td>
    <td class="r"><button class="small danger" data-revoke="${i.id}" type="button">Revoke</button></td></tr>`).join('');
}

function renderRows(rows) {
  $('#users').innerHTML = rows.map((u) => {
    const key = u.self ? 'me' : u.id;
    return `<tr class="${u.disabled ? 'disabled' : ''}">
      <td><span class="who"><span class="avatar">${esc(initials(u.name))}</span><b>${esc(u.name)}</b>
        ${u.isAdmin ? '<span class="badge">admin</span>' : ''}${u.disabled ? '<span class="badge error">disabled</span>' : ''}</span></td>
      <td class="hide-sm num">${u.uploads} / ${u.clips}</td>
      <td>${storage(u)}</td>
      <td class="hide-sm num">${u.self ? 'you' : u.lastLogin ? esc(ago(u.lastLogin)) : 'never'}</td>
      <td class="r"><button class="icon small" data-umenu="${esc(key)}" type="button" aria-label="Actions for ${esc(u.name)}" aria-haspopup="menu">${icon('more')}</button></td>
    </tr><tr hidden${u.id ? ` data-secret="${u.id}"` : ''}><td colspan="5"></td></tr>`;
  }).join('');
}

// ---- person actions ----
async function rename(key, name) {
  const v = await promptDialog(`Rename ${name}`, { label: 'Name' , value: name });
  if (v === null || !v.trim() || v.trim() === name) return;
  if (key === 'me') await api('/api/me', { method: 'PATCH', body: { name: v } });
  else await api(`/api/users/${key}`, { method: 'PATCH', body: { name: v } });
  toast('Name changed');
  if (key === 'me') { setTimeout(() => location.reload(), 600); return; }
  load();
}

async function personAction(fn) { try { await fn(); } catch (ex) { toast(ex.message, true); } }

function userMenu(btn, key) {
  const u = people.get(key); if (!u) return;
  const items = [{ label: 'Rename', icon: 'edit', run: () => personAction(() => rename(key, u.name)) }];
  if (!u.self) {
    items.push(
      { label: 'New password', icon: 'key', run: () => personAction(async () => {
        if (!(await confirmDialog(`New password for ${u.name}?`, 'The old one stops working and they are signed out.', { ok: 'New password', danger: true }))) return;
        const r = await api(`/api/users/${u.id}`, { method: 'PATCH', body: { resetPassword: true } });
        await load();
        const row = document.querySelector(`[data-secret="${u.id}"]`);
        row.hidden = false; row.firstElementChild.innerHTML = secretBox(r.user.name, r.password);
      }) },
      { label: 'Storage limit', icon: 'tape', run: () => personAction(async () => {
        const v = await promptDialog('Storage limit', { label: 'Storage limit (GB)', type: 'number', value: String(+(u.quota / 1e9).toFixed(2)), attrs: 'min="0" step="1"' });
        if (v === null) return;
        if (v.trim() === '' || !(Number(v) >= 0)) return toast('Enter a number of GB', true);
        await api(`/api/users/${u.id}`, { method: 'PATCH', body: { quotaGB: Number(v) } });
        load();
      }) },
      { label: u.disabled ? 'Enable' : 'Disable', icon: u.disabled ? 'check' : 'x', run: () => personAction(async () => {
        await api(`/api/users/${u.id}`, { method: 'PATCH', body: { disabled: !u.disabled } }); load();
      }) },
      '-',
      { label: 'Delete', icon: 'trash', danger: true, run: () => personAction(async () => {
        const how = await ask({ title: `Delete ${u.name}?`, body: 'Their account stops working.', actions: [
          { label: 'Cancel', value: null },
          { label: 'Delete account, keep clips', value: 'keep' },
          { label: 'Delete account and everything', value: 'delete', kind: 'danger solid' }] });
        if (!how) return;
        await api(`/api/users/${u.id}?data=${how}`, { method: 'DELETE' });
        toast(how === 'delete' ? `${u.name} and their uploads deleted` : `${u.name} deleted; their clips are now yours`);
        load();
      }) },
    );
  }
  menu(btn, items);
}

// ---- where this device's clips are encoded (kept in this browser, see device.js) ----
async function encodeDetails() {
  const text = JSON.stringify(await encodeReport(), null, 1);
  if (await ask({ title: 'Encoding on this device', body: `<pre class="report">${esc(text)}</pre>`, actions: [{ label: 'Close', value: null }, { label: 'Copy', value: true, kind: 'primary' }] })) copy(text, 'Copied');
}
async function loadEncode() {
  const enc = await deviceEncoder(), choice = enc && encodeChoice() === 'device' ? 'device' : 'server';
  $('#encodePanel').hidden = false;
  for (const b of $('#encodeSeg').children) { const on = b.dataset.encode === choice; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); if (b.dataset.encode === 'device') b.disabled = !enc; }
  $('#encodeNote').textContent = !enc ? 'This browser cannot encode video' : enc === 'software' ? 'No hardware encoder found: slower than the server' : choice === 'device' ? 'Using the hardware encoder' : 'Hardware encoder found: usually faster than the server';
}

// ---- iPhone shortcut: share a video from Photos straight into your library (POST /api/drop with your key) ----
let phoneKey = null;
async function loadPhone(fresh = null) {
  const d = fresh || await api('/api/me/upload-key');
  phoneKey = d.key;
  $('#phonePanel').hidden = false;
  if (fresh) {
    const field = (v, what) => `<div class="sval"><code>${esc(v)}</code><button class="small primary" data-copypw="${esc(v)}" data-what="${what}" type="button">${icon('link')}Copy</button></div>`;
    $('#phoneBody').innerHTML = `<div class="secret"><ol class="steps">
      <li>In <b>Shortcuts</b>, make a new shortcut. In its <b>Details</b>, turn on <b>Show in Share Sheet</b>.</li>
      <li>Add <b>Get Contents of URL</b> with this address:${field(d.url, 'Address copied')}</li>
      <li>Tap <b>›</b> on it. Method <b>POST</b>. Add a header named <b>Authorization</b> with this value:${field(`Bearer ${d.key}`, 'Key copied')}</li>
      <li>Request Body <b>File</b>, and pick <b>Shortcut Input</b>.</li>
      <li>Add <b>Show Notification</b> with <b>Contents of URL</b>. Name the shortcut, e.g. Clips.</li>
      <li>In Photos, share a video and pick the shortcut.</li></ol>
      <span class="snote">The key is shown once. Keep it to yourself: it uploads to your account.</span></div>`;
    return;
  }
  $('#phoneBody').innerHTML = d.key
    ? `<div class="keyrow"><span class="badge ready">on</span><span class="num">set up ${esc(ago(d.key.created))}${d.key.lastUsed ? `, last used ${esc(ago(d.key.lastUsed))}` : ''}</span>
        <span class="grow"></span><button type="button" data-phone="new">${icon('key')}New key</button><button type="button" class="danger" data-phone="off">Turn off</button></div>`
    : `<button class="primary" type="button" data-phone="new">${icon('key')}Set up</button>`;
}
async function phoneAction(what) {
  if (what === 'off') {
    if (!(await confirmDialog('Turn off the iPhone shortcut?', 'Its key stops working.', { ok: 'Turn off', danger: true }))) return;
    await api('/api/me/upload-key', { method: 'DELETE' });
    return loadPhone();
  }
  if (phoneKey && !(await confirmDialog('Make a new key?', 'Shortcuts with the old key stop working.', { ok: 'New key', danger: true }))) return;
  loadPhone(await api('/api/me/upload-key', { method: 'POST' }));
}

$('#addForm').onsubmit = async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]'); btn.disabled = true;
  try {
    const r = await api('/api/users', { method: 'POST', body: { name: $('#newName').value, quotaGB: $('#newQuota').value, password: $('#newPw').value || undefined } });
    $('#newResult').innerHTML = secretBox(r.user.name, r.password);
    $('#newName').value = ''; $('#newPw').value = '';
    load();
  } catch (ex) { toast(ex.message, true); }
  btn.disabled = false;
};

$('#inviteForm').onsubmit = async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]'); btn.disabled = true;
  try {
    const r = await api('/api/invites', { method: 'POST', body: { quotaGB: $('#invQuota').value, note: $('#invNote').value } });
    $('#inviteResult').innerHTML = `<div class="secret"><span class="slabel">Invite link</span>
      <div class="sval"><code>${esc(r.url)}</code><button class="small primary" data-copypw="${esc(r.url)}" data-what="Link copied" type="button">${icon('link')}Copy</button></div>
      <span class="snote">Shown once. Send it privately.</span></div>`;
    $('#invNote').value = '';
    loadInvites();
  } catch (ex) { toast(ex.message, true); }
  btn.disabled = false;
};

$('#pwForm').onsubmit = async (e) => {
  e.preventDefault();
  if ($('#newPw1').value !== $('#newPw2').value) return toast('The two new passwords are different', true);
  const btn = e.target.querySelector('button[type=submit]'); btn.disabled = true;
  try {
    await api('/api/me/password', { method: 'POST', body: { current: $('#curPw').value, password: $('#newPw1').value } });
    e.target.reset(); $('#pwUser').value = me.name;
    toast('Password changed');
  } catch (ex) { toast(ex.message, true); }
  btn.disabled = false;
};

document.addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const d = b.dataset;
  try {
    if (d.copypw) return copy(d.copypw, d.what || 'Password copied');
    if (d.umenu) return userMenu(b, d.umenu);
    if (b.id === 'encodeDetails') return await encodeDetails();
    if (d.encode) { setEncodeChoice(d.encode); return await loadEncode(); }
    if (d.phone) return await phoneAction(d.phone);
    if (d.rename) return await rename(d.rename, d.name);
    if (d.revoke) {
      if (!(await confirmDialog('Revoke this invite link?', 'It stops working.', { ok: 'Revoke', danger: true }))) return;
      await api(`/api/invites/${d.revoke}`, { method: 'DELETE' });
      loadInvites();
    }
  } catch (ex) { toast(ex.message, true); }
});

window.clipsDebug = encodeReport;
(async () => {
  const { user, siteName } = await requireUser();
  me = user;
  renderHeader(user, siteName, { page: 'admin' });
  load().catch((e) => toast(e.message, true));
  loadEncode().catch((e) => toast(e.message, true));
  loadPhone().catch((e) => toast(e.message, true));
  offerChoice().then((v) => v && loadEncode(), console.warn);
})();
