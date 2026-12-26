'use strict';
const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';
const ITER = 310000;
const MAX_PIN_TRY = 5;
const LOCK_AFTER = 2 * 60 * 1000;

const $ = id => document.getElementById(id);
const enc = new TextEncoder(), dec = new TextDecoder();
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} }
};

let token = null;
let rawKey = null, key = null;          // kunci utama, hanya ada di memori
let rootId = null, current = null;      // current = album yang dibuka, null = beranda
let photos = [], viewing = null, busy = false, session = 0;
const thumbUrls = new Map();
let picking = false;
const selected = new Map();   // foto -> tombolnya
let favOnly = false, query = '', dirty = false, watcher = null;

/* ---------- kripto ---------- */
const b64 = u8 => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const random = n => crypto.getRandomValues(new Uint8Array(n));

async function derive(secret, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(k, data) {
  const iv = random(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, data));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return out;
}
const open = async (k, u8) => new Uint8Array(
  await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u8.subarray(0, 12) }, k, u8.subarray(12)));
const sealJson = async obj => b64(await seal(key, enc.encode(JSON.stringify(obj))));
const openJson = async str => JSON.parse(dec.decode(await open(key, unb64(str))));
async function useRawKey(raw) {
  rawKey = raw;
  key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/* ---------- Google (login lewat Android) ---------- */
let pendingLogin = null;
function signIn(stale = '') {
  pendingLogin ||= new Promise((resolve, reject) => {
    window.onToken = (t, error) => {
      pendingLogin = null;
      if (!t) return reject(new Error('Login Google gagal: ' + error));
      token = t; resolve();
    };
    Android.signIn(stale);
  });
  return pendingLogin;
}

async function call(url, opt = {}, retry = true) {
  if (!token) await signIn();
  const used = token;
  let res;
  try {
    res = await fetch(url, { ...opt, signal: AbortSignal.timeout(180000),
      headers: { ...opt.headers, Authorization: 'Bearer ' + used } });
  } catch (e) {
    throw new Error(e.name === 'TimeoutError' ? 'Internet terlalu lambat atau terputus.' : 'Tidak bisa terhubung ke Google Drive.');
  }
  if (res.status === 401 && retry) {
    if (token === used) { token = null; await signIn(used); }
    return call(url, opt, false);
  }
  if (!res.ok) throw new Error('Google Drive error ' + res.status);
  return res;
}

async function list(q) {
  const out = [];
  let page = '';
  do {
    const p = new URLSearchParams({ q: q + ' and trashed=false', pageSize: '1000',
      fields: 'nextPageToken,files(id,name,description,createdTime,parents)', orderBy: 'createdTime desc' });
    if (page) p.set('pageToken', page);
    const j = await (await call(API + '?' + p)).json();
    out.push(...j.files);
    page = j.nextPageToken;
  } while (page);
  return out;
}

async function createFolder(name, parent, description) {
  const body = { name, mimeType: FOLDER, description };
  if (parent) body.parents = [parent];
  const res = await call(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return (await res.json()).id;
}

function send(method, url, type, body, onProgress) {
  // XHR dipakai karena fetch tidak bisa melaporkan kemajuan upload
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, url);
    x.setRequestHeader('Authorization', 'Bearer ' + token);
    if (type) x.setRequestHeader('Content-Type', type);
    // batalkan kalau 45 detik tidak ada kemajuan sama sekali
    let timer;
    const watch = () => { clearTimeout(timer); timer = setTimeout(() => x.abort(), 45000); };
    x.upload.onprogress = e => { watch(); if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
    x.onload = async () => {
      if (x.status === 401) {   // token kedaluwarsa: percobaan ulang memakai token baru
        const old = token; token = null;
        if (old) await signIn(old).catch(() => {});
      }
      x.status < 300 ? resolve(JSON.parse(x.responseText).id) : reject(new Error('Upload gagal ' + x.status));
    };
    x.onerror = () => reject(new Error('Koneksi terputus.'));
    x.onabort = () => reject(new Error('Upload macet.'));
    x.onloadend = () => clearTimeout(timer);
    watch();
    x.send(body);
  });
}

async function upload(meta, bytes, onProgress) {
  if (bytes.length <= 5 * 1024 * 1024) {
    if (!token) await signIn();
    const mark = 'brangkas' + Date.now() + Math.random().toString(36).slice(2);
    const body = new Blob([
      `--${mark}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${mark}\r\nContent-Type: application/octet-stream\r\n\r\n`, bytes, `\r\n--${mark}--`
    ]);
    return send('POST', UPLOAD + '?uploadType=multipart', 'multipart/related; boundary=' + mark, body, onProgress);
  }
  const start = await call(UPLOAD + '?uploadType=resumable', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta)
  });
  return send('PUT', start.headers.get('Location'), '', bytes, onProgress);
}
const download = async id => new Uint8Array(await (await call(`${API}/${id}?alt=media`)).arrayBuffer());
const trash = id => call(`${API}/${id}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"trashed":true}'
});

async function loadVault() {
  const roots = await list(`name='BrangkasPribadi' and mimeType='${FOLDER}'`);
  // pakai folder tertua, supaya konsisten antar perangkat
  rootId = roots.length ? roots[roots.length - 1].id : await createFolder('BrangkasPribadi');
  const found = await list(`name='vault.json' and '${rootId}' in parents`);
  if (!found.length) return null;
  return JSON.parse(dec.decode(await download(found[found.length - 1].id)));
}

/* ---------- layar masuk ---------- */
function gate({ text, inputs = [], button, submit, alt }) {
  $('app').hidden = true; $('viewer').hidden = true; $('gate').hidden = false;
  $('gateText').textContent = text;
  ['in1', 'in2'].forEach((id, i) => {
    const el = $(id), c = inputs[i];
    el.hidden = !c; el.value = ''; el.required = !!c;
    if (!c) return;
    el.type = c.type; el.placeholder = c.placeholder;
    el.inputMode = c.numeric ? 'numeric' : 'text';
  });
  $('gateBtn').textContent = button;
  $('gateForm').onsubmit = async ev => {
    ev.preventDefault();
    $('gateBtn').disabled = true;
    try { await submit($('in1').value.trim(), $('in2').value.trim()); }
    catch (e) { toast(e.message); }
    $('gateBtn').disabled = false;
  };
  $('gateAlt').hidden = !alt;
  if (alt) { $('gateAlt').textContent = alt.label; $('gateAlt').onclick = alt.action; }
}

function start() {
  if (store.get('pin')) return askPin();
  askGoogle();
}

function askGoogle() {
  gate({
    text: 'Foto dienkripsi di HP ini, lalu disimpan di Google Drive kamu.',
    button: 'Masuk dengan Google',
    submit: async () => {
      await signIn();
      const vault = await loadVault();
      vault ? askPassword(vault) : askNewPassword();
    }
  });
}

function askNewPassword() {
  gate({
    text: 'Buat kata sandi brangkas (minimal 8 karakter). Kalau lupa, foto TIDAK bisa dipulihkan.',
    inputs: [{ type: 'password', placeholder: 'Kata sandi' }, { type: 'password', placeholder: 'Ulangi kata sandi' }],
    button: 'Buat brangkas',
    submit: async (a, b) => {
      if (a.length < 8) throw new Error('Minimal 8 karakter.');
      if (a !== b) throw new Error('Kata sandi tidak sama.');
      const raw = random(32), salt = random(16);
      const vault = { v: 1, salt: b64(salt), key: b64(await seal(await derive(a, salt), raw)) };
      await upload({ name: 'vault.json', parents: [rootId] }, enc.encode(JSON.stringify(vault)));
      await useRawKey(raw);
      await enter();
    }
  });
}

function askPassword(vault) {
  gate({
    text: 'Masukkan kata sandi brangkas.',
    inputs: [{ type: 'password', placeholder: 'Kata sandi' }],
    button: 'Buka',
    submit: async pw => {
      let raw;
      try { raw = await open(await derive(pw, unb64(vault.salt)), unb64(vault.key)); }
      catch { throw new Error('Kata sandi salah.'); }
      await useRawKey(raw);
      await enter();
    }
  });
}

/* ---------- papan PIN seperti kunci layar HP ---------- */
let padState = null;
function pinPad({ title, length, onDone, alt, altLabel }) {
  padState = { value: '', length, onDone, busy: false };
  $('padTitle').textContent = title; $('padMsg').textContent = '';
  $('padAlt').textContent = altLabel; $('padAlt').onclick = () => { closePad(); alt?.(); };
  $('pad').hidden = false;
  drawDots();
}
let padTimer;
function closePad() { clearTimeout(padTimer); $('pad').hidden = true; padState = null; }
function drawDots() {
  const { value, length } = padState;
  $('dots').replaceChildren(...Array.from({ length: length || Math.max(6, value.length) }, (_, i) => {
    const dot = document.createElement('i');
    dot.classList.toggle('full', i < value.length);
    return dot;
  }));
}
function padError(message) {
  if (!padState) return;
  padState.value = ''; drawDots();
  $('padMsg').textContent = message;
  $('dots').classList.remove('shake'); void $('dots').offsetWidth; $('dots').classList.add('shake');
  navigator.vibrate?.(80);
}
function pressKey(k) {
  const state = padState;
  if (!state || state.busy) return;
  clearTimeout(padTimer);
  if (k === '⌫') state.value = state.value.slice(0, -1);
  else if (state.value.length < (state.length || 12)) state.value += k;
  drawDots();
  if (state.value.length < (state.length || 6)) return;
  // PIN lama yang panjangnya tidak tercatat diperiksa setelah jeda mengetik
  if (state.length) submitPin(state);
  else padTimer = setTimeout(() => submitPin(state), 1200);
}
async function submitPin(state) {
  if (padState !== state) return;
  state.busy = true; $('padMsg').textContent = 'Memeriksa…';
  try { await state.onDone(state.value); }
  catch (e) { padError(e.message); }
  state.busy = false;
}
['1','2','3','4','5','6','7','8','9','','0','⌫'].forEach(k => {
  const btn = document.createElement('button');
  btn.textContent = k;
  if (k === '' || k === '⌫') btn.className = 'plain';
  if (k === '') btn.style.visibility = 'hidden';
  else btn.onclick = () => pressKey(k);
  $('keys').append(btn);
});

function askPin() {
  const saved = store.get('pin');
  gate({ text: '', button: '', submit: () => {} });
  $('gate').hidden = true;
  pinPad({
    title: 'Masukkan PIN', length: saved.len, altLabel: 'Pakai kata sandi', alt: askGoogle,
    onDone: async pin => {
      const p = store.get('pin');
      let raw;
      try { raw = await open(await derive(pin, unb64(p.salt)), unb64(p.data)); }
      catch {
        p.fail = (p.fail || 0) + 1;
        if (p.fail >= MAX_PIN_TRY) {
          store.del('pin'); closePad(); askGoogle();
          return toast('PIN dihapus. Masuk pakai kata sandi.');
        }
        store.set('pin', p);
        throw new Error(`PIN salah. Sisa ${MAX_PIN_TRY - p.fail} kali.`);
      }
      p.fail = 0; p.len = pin.length; store.set('pin', p);
      await signIn();
      const vault = await loadVault();
      closePad();
      if (!vault || vault.salt !== p.vault) {   // akun/brangkas berbeda
        store.del('pin');
        return vault ? askPassword(vault) : askNewPassword();
      }
      await useRawKey(raw);
      await enter();
    }
  });
}

function setPin() {
  closeSheet();
  if (store.get('pin')) {
    if (confirm('Hapus PIN di HP ini?')) { store.del('pin'); toast('PIN dihapus.'); }
    return;
  }
  const step = first => pinPad({
    title: first ? 'Ulangi PIN' : 'Buat PIN 6 angka', length: 6, altLabel: 'Batal',
    onDone: async pin => {
      if (!first) return step(pin);
      if (pin !== first) { step(); return padError('PIN tidak sama, ulangi.'); }
      const vault = await loadVault(), salt = random(16);
      store.set('pin', { salt: b64(salt), data: b64(await seal(await derive(pin, salt), rawKey)), vault: vault.salt, len: 6, fail: 0 });
      closePad(); toast('PIN aktif.');
    }
  });
  step();
}

function lock() {
  closeSheet(); closePad(); $('choose').hidden = true; picked = [];
  session++;
  key = null; rawKey = null; current = null; photos = [];
  thumbUrls.forEach(URL.revokeObjectURL); thumbUrls.clear();
  watcher?.disconnect(); query = ''; favOnly = false; $('search').value = ''; setChips();
  $('grid').replaceChildren(); $('albums').replaceChildren();
  closeViewer();
  start();
}

/* ---------- galeri ---------- */
async function enter() {
  $('gate').hidden = true; $('app').hidden = false;
  await render();
}

async function render() {
  const mine = ++session;
  // mencari atau melihat favorit berlaku untuk semua album
  const global = favOnly || !!query;
  const parent = current?.id || rootId;
  $('title').textContent = favOnly ? 'Favorit' : query ? 'Pencarian' : current?.name || 'Brangkas';
  $('backBtn').hidden = !current || global;
  $('albumBtn').hidden = !!current;
  $('mainNav').hidden = global;
  endSelect();
  watcher?.disconnect();
  $('grid').replaceChildren(); $('albums').replaceChildren(); $('empty').hidden = true;

  const [folders, thumbs] = await Promise.all([
    global || !current ? list(`mimeType='${FOLDER}' and '${rootId}' in parents`) : [],
    list(`name contains 't_'` + (global ? '' : ` and '${parent}' in parents`))
  ]);
  if (mine !== session) return;

  const albums = new Map();
  for (const f of folders) {
    const meta = await openJson(f.description).catch(() => null);
    if (meta) albums.set(f.id, meta.name);
  }
  const items = [];
  for (const f of thumbs) {
    const meta = await openJson(f.description).catch(() => null);
    if (!meta) continue;
    const item = { thumbId: f.id, meta };
    const date = new Date(meta.date).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
    item.text = `${meta.name} ${date} ${albums.get(f.parents?.[0]) || ''}`.toLowerCase();
    items.push(item);
  }
  if (mine !== session) return;

  for (const [id, name] of albums) {
    if (favOnly || (current && !query) || !name.toLowerCase().includes(query)) continue;
    const btn = document.createElement('button');
    btn.textContent = '📁 ' + name;
    btn.onclick = () => {
      query = ''; $('search').value = '';
      current = { id, name }; history.pushState({}, ''); safe(render);
    };
    $('albums').append(btn);
  }

  photos = items.filter(i => (!favOnly || i.meta.fav) && i.text.includes(query));
  $('empty').textContent = favOnly ? 'Belum ada foto favorit.' : query ? 'Tidak ditemukan.' : 'Belum ada foto di sini.';
  $('empty').hidden = photos.length > 0 || $('albums').childElementCount > 0;

  // gambar kecil hanya diunduh saat mendekati layar, 4 sekaligus
  const queue = [], wanted = new Map();
  let running = 0;
  const pump = () => {
    while (running < 4 && queue.length && mine === session) {
      const [p, btn] = queue.shift();
      running++;
      (async () => {
        try {
          if (!thumbUrls.has(p.thumbId)) {
            const data = await open(key, await download(p.thumbId));
            if (mine !== session) return;
            thumbUrls.set(p.thumbId, URL.createObjectURL(new Blob([data])));
          }
          btn.style.backgroundImage = `url("${thumbUrls.get(p.thumbId)}")`;
        } catch { btn.textContent = '⚠'; }
      })().finally(() => { running--; pump(); });
    }
  };
  watcher = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      watcher.unobserve(e.target);
      queue.push([wanted.get(e.target), e.target]);
    }
    pump();
  }, { rootMargin: '400px' });

  for (const p of photos) {
    const btn = document.createElement('button');
    btn.setAttribute('aria-label', p.meta.name);
    btn.classList.toggle('fav', !!p.meta.fav);
    btn.onclick = () => picking ? togglePick(p, btn) : safe(() => view(p));
    btn.oncontextmenu = e => { e.preventDefault(); if (!picking) startSelect(); togglePick(p, btn); };
    wanted.set(btn, p);
    $('grid').append(btn);
    watcher.observe(btn);
  }
}

async function newAlbum() {
  const name = prompt('Nama album:')?.trim();
  if (!name) return;
  await createFolder('a_' + b64(random(9)).replace(/\W/g, ''), rootId, await sealJson({ name }));
  await render();
}

// foto cukup dibuka sekali, dipakai untuk gambar kecil dan versi hemat
const decode = file => createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);

async function makeThumb(img) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 320;
  const g = canvas.getContext('2d');
  if (img) {
    const s = Math.min(img.width, img.height);
    g.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 320, 320);
  } else {   // format yang tidak bisa dibaca (mis. HEIC): pakai gambar pengganti
    g.fillStyle = '#2a2e39'; g.fillRect(0, 0, 320, 320);
    g.fillStyle = '#aab'; g.font = '40px sans-serif'; g.textAlign = 'center'; g.fillText('FOTO', 160, 174);
  }
  const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.75));
  return new Uint8Array(await blob.arrayBuffer());
}

const limit = (promise, message) => Promise.race([promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(message)), 60000))]);

const MAX_SIDE = 2560;
const SMALL_ENOUGH = 1024 * 1024;   // di bawah 1 MB tidak perlu dikecilkan
// versi hemat: sisi terpanjang 2560 px, JPEG. Kalau tidak bisa atau tidak lebih kecil, pakai aslinya.
async function shrink(img, file) {
  if (!img || file.type === 'image/gif' || file.size < SMALL_ENOUGH) return null;
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height);
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.82));
    return blob && blob.size < file.size ? blob : null;
  } catch { return null; }
}

async function backup(files, compact) {
  busy = true; $('addBtn').disabled = true;
  const parent = current?.id || rootId;
  const have = new Set(photos.map(p => (p.meta.orig || p.meta.name) + '|' + p.meta.size));
  const k = key;
  let done = 0, skipped = 0, failed = 0, reason = '';
  const parts = files.map(() => 0);
  let finished = 0;
  const progress = (i, part) => {
    parts[i] = part;
    const percent = Math.floor(parts.reduce((n, v) => n + v, 0) / files.length * 100);
    $('progressText').textContent = `${finished} dari ${files.length} selesai · ${percent}%`;
    $('progressBar').value = percent;
  };
  const one = async (file, i) => {
    const tag = file.name + '|' + file.size;
    if (have.has(tag)) { skipped++; return; }
    have.add(tag);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const id = b64(random(12)).replace(/\W/g, '');
        const img = await limit(decode(file), 'Foto tidak bisa diproses.');
        const small = compact ? await limit(shrink(img, file), 'Foto tidak bisa dikecilkan.') : null;
        const full = await seal(k, new Uint8Array(await limit((small || file).arrayBuffer(), 'Foto tidak bisa dibaca.')));
        const thumb = await seal(k, await limit(makeThumb(img), 'Foto tidak bisa diproses.'));
        img?.close();
        const fileId = await upload({ name: 'f_' + id, parents: [parent] }, full, part => progress(i, part * 0.95));
        // size dan orig tetap milik file asli, supaya foto yang sama dikenali
        const meta = { name: small ? file.name.replace(/\.\w+$/, '') + '.jpg' : file.name, orig: file.name,
          type: small ? 'image/jpeg' : file.type, size: file.size, date: file.lastModified, fileId };
        const description = b64(await seal(k, enc.encode(JSON.stringify(meta))));
        await upload({ name: 't_' + id, parents: [parent], description }, thumb, () => {});
        done++;
        break;
      } catch (e) {
        console.error(e);
        if (attempt === 2) { failed++; reason = e.message; have.delete(tag); }
      }
    }
  };
  $('toast').hidden = true; $('progress').hidden = false;
  progress(0, 0);
  window.Android?.uploadStart?.(files.length);
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < files.length && key) {
      const i = next++;
      await one(files[i], i);
      finished++; progress(i, 1);
      window.Android?.uploadProgress?.(finished, files.length);
    }
  }));
  window.Android?.uploadEnd?.(`${done} tersimpan` + (failed ? `, ${failed} gagal` : ''));
  busy = false; $('addBtn').disabled = false; $('progress').hidden = true;
  toast(`${done} tersimpan` + (skipped ? `, ${skipped} sudah ada` : '') + (failed ? `, ${failed} gagal: ${reason}` : ''));
  if (key) await render();
}

async function view(p) {
  const mine = session;
  closeViewer();
  const shown = viewing = { ...p.meta, thumbId: p.thumbId, item: p, url: null };
  setStar();
  // tampilkan gambar kecil yang buram dulu, sambil foto asli diunduh
  const thumb = thumbUrls.get(p.thumbId);
  if (thumb) $('full').src = thumb;
  $('full').classList.add('loading');
  resetZoom(); $('enhanceBtn').classList.remove('on'); $('enhanceBtn').disabled = true;
  $('caption').textContent = 'Memuat foto asli…';
  $('downloadBtn').disabled = $('deleteBtn').disabled = $('favBtn').disabled = true;
  $('viewer').hidden = false; $('toast').hidden = true;
  history.pushState({}, '');
  try {
    const data = await open(key, await download(shown.fileId));
    if (mine !== session || viewing !== shown) return;   // sudah ditutup
    shown.url = URL.createObjectURL(new Blob([data], { type: shown.type }));
    const img = new Image();
    img.src = shown.url;
    await img.decode().catch(() => {});
    if (viewing !== shown) return;
    $('full').src = shown.url;
    $('full').classList.remove('loading');
    $('caption').textContent = `${shown.name} · ${new Date(shown.date).toLocaleDateString('id-ID')}`;
    $('downloadBtn').disabled = $('deleteBtn').disabled = $('favBtn').disabled = $('enhanceBtn').disabled = false;
  } catch (e) {
    if (viewing !== shown) return;
    history.back();
    throw e;
  }
}
function closeViewer() {
  $('viewer').hidden = true; $('full').removeAttribute('src');
  if (viewing?.url) URL.revokeObjectURL(viewing.url);
  if (viewing?.enhancedUrl) URL.revokeObjectURL(viewing.enhancedUrl);
  resetZoom();
  viewing = null;
}
function setStar() {
  const on = !!viewing?.item.meta.fav;
  $('favBtn').textContent = on ? '★' : '☆';
  $('favBtn').classList.toggle('on', on);
}
async function toggleFavorite() {
  const { item, thumbId } = viewing;
  const meta = { ...item.meta, fav: !item.meta.fav };
  $('favBtn').disabled = true;
  try {
    await call(`${API}/${thumbId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: await sealJson(meta) }) });
    item.meta = meta; dirty = true; setStar();
    if (!viewing) { dirty = false; await render(); }
  } finally { $('favBtn').disabled = false; }
}

/* ---------- pilih banyak ---------- */
function startSelect() {
  if (!photos.length) return toast('Tidak ada foto untuk dipilih.');
  picking = true;
  $('selectBar').hidden = false; $('mainNav').hidden = true;
  history.pushState({}, '');
  updateSelect();
}
function endSelect() {
  if (!picking) return;
  picking = false; $('selectBar').hidden = true;
  $('mainNav').hidden = favOnly || !!query;
  selected.forEach(btn => btn.classList.remove('picked'));
  selected.clear();
  $('title').textContent = favOnly ? 'Favorit' : query ? 'Pencarian' : current?.name || 'Brangkas';
}
function updateSelect() {
  $('title').textContent = `${selected.size} dipilih`;
  $('deleteSelected').disabled = !selected.size;
}
function togglePick(p, btn) {
  if (selected.delete(p)) btn.classList.remove('picked');
  else { selected.set(p, btn); btn.classList.add('picked'); }
  updateSelect();
}
function selectAll() {
  const buttons = $('grid').children;
  photos.forEach((p, i) => { selected.set(p, buttons[i]); buttons[i].classList.add('picked'); });
  updateSelect();
}
async function deleteSelected() {
  const items = [...selected.keys()];
  if (!items.length || !confirm(`Hapus ${items.length} foto? (masuk Sampah Google Drive)`)) return;
  history.back();
  let done = 0, failed = 0, next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < items.length && key) {
      const p = items[next++];
      try { await trash(p.thumbId); await trash(p.meta.fileId); done++; }
      catch (e) { console.error(e); failed++; }
      toast(`Menghapus ${done + failed} dari ${items.length}…`, true);
    }
  }));
  toast(`${done} foto dihapus` + (failed ? `, ${failed} gagal` : ''));
  if (key) await render();
}

/* ---------- zoom ---------- */
const zoom = { scale: 1, x: 0, y: 0, points: new Map(), lastTap: 0, moved: false };
function applyZoom() {
  const f = $('frame');
  const maxX = (zoom.scale - 1) * f.clientWidth / 2, maxY = (zoom.scale - 1) * f.clientHeight / 2;
  zoom.x = Math.max(-maxX, Math.min(maxX, zoom.x));
  zoom.y = Math.max(-maxY, Math.min(maxY, zoom.y));
  $('full').style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`;
}
function resetZoom() { zoom.scale = 1; zoom.x = zoom.y = 0; zoom.points.clear(); $('full').style.transform = ''; }
// perbesar di sekitar titik (cx, cy), diukur dari tengah bingkai
function zoomAt(scale, cx, cy) {
  const next = Math.max(1, Math.min(6, scale)), ratio = next / zoom.scale;
  zoom.x = cx - (cx - zoom.x) * ratio;
  zoom.y = cy - (cy - zoom.y) * ratio;
  zoom.scale = next;
}
const fromCenter = e => {
  const r = $('frame').getBoundingClientRect();
  return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
};
$('frame').onpointerdown = e => {
  try { $('frame').setPointerCapture(e.pointerId); } catch {}
  zoom.points.set(e.pointerId, fromCenter(e));
  zoom.moved = zoom.points.size > 1;
};
$('frame').onpointermove = e => {
  const old = zoom.points.get(e.pointerId);
  if (!old) return;
  const now = fromCenter(e);
  if (Math.hypot(now.x - old.x, now.y - old.y) > 3) zoom.moved = true;
  const other = [...zoom.points].find(([id]) => id !== e.pointerId)?.[1];
  if (other) {   // cubit dua jari
    const before = Math.hypot(old.x - other.x, old.y - other.y);
    const after = Math.hypot(now.x - other.x, now.y - other.y);
    if (before > 0) zoomAt(zoom.scale * after / before, (now.x + other.x) / 2, (now.y + other.y) / 2);
  } else {
    zoom.x += now.x - old.x; zoom.y += now.y - old.y;
  }
  zoom.points.set(e.pointerId, now);
  applyZoom();
};
$('frame').onpointercancel = e => zoom.points.delete(e.pointerId);
$('frame').onpointerup = e => {
  zoom.points.delete(e.pointerId);
  if (zoom.moved) return;
  const t = Date.now(), p = fromCenter(e);
  if (t - zoom.lastTap < 300) {   // ketuk dua kali
    zoomAt(zoom.scale > 1 ? 1 : 2.5, p.x, p.y); applyZoom(); zoom.lastTap = 0;
  } else zoom.lastTap = t;
};

/* ---------- jernihkan ---------- */
async function enhance(url) {
  const img = await createImageBitmap(await (await fetch(url)).blob(), { imageOrientation: 'from-image' });
  const scale = Math.min(1, 3000 / Math.max(img.width, img.height));
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0, w, h); img.close();
  const image = g.getImageData(0, 0, w, h), d = image.data;
  // 1) rentangkan kontras: buang 0,5% paling gelap dan paling terang
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) hist[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++;
  const cut = w * h * 0.005;
  let low = 0, high = 255;
  for (let n = 0; low < 255 && (n += hist[low]) < cut; low++);
  for (let n = 0; high > 0 && (n += hist[high]) < cut; high--);
  if (high - low > 30) {
    const table = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) table[v] = (v - low) * 255 / (high - low);
    for (let i = 0; i < d.length; i += 4) { d[i] = table[d[i]]; d[i + 1] = table[d[i + 1]]; d[i + 2] = table[d[i + 2]]; }
  }
  // 2) pertajam
  const src = d.slice(), row = w * 4, amount = 0.6;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * row + x * 4;
      for (let k = i; k < i + 3; k++)
        d[k] = src[k] + amount * (4 * src[k] - src[k - 4] - src[k + 4] - src[k - row] - src[k + row]) / 2;
    }
  }
  g.putImageData(image, 0, 0);
  const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));
  return URL.createObjectURL(blob);
}
async function toggleEnhance() {
  const shown = viewing;
  if (!shown?.url) return;
  if (shown.enhanced) shown.enhanced = false;
  else {
    $('enhanceBtn').disabled = true; toast('Menjernihkan…', true);
    try {
      const url = shown.enhancedUrl || await enhance(shown.url);
      if (viewing !== shown) return URL.revokeObjectURL(url);
      shown.enhancedUrl = url; shown.enhanced = true; $('toast').hidden = true;
    } finally { $('enhanceBtn').disabled = false; }
  }
  $('full').src = shown.enhanced ? shown.enhancedUrl : shown.url;
  $('enhanceBtn').classList.toggle('on', shown.enhanced);
}

/* ---------- tema & filter ---------- */
const THEMES = { dark: 'Gelap', light: 'Terang', glass: 'Liquid Glass' };
function setTheme(name) {
  if (!THEMES[name]) name = 'dark';
  document.documentElement.dataset.theme = name;
  store.set('theme', name);
  window.Android?.setBars?.(name);
}
function setChips() { $('favChip').classList.toggle('on', favOnly); }
function openSheet() {
  $('pinBtn').textContent = store.get('pin') ? 'Hapus PIN' : 'Buat PIN';
  for (const b of document.querySelectorAll('[data-set]'))
    b.classList.toggle('on', b.dataset.set === document.documentElement.dataset.theme);
  $('sheet').hidden = false;
}
function closeSheet() { $('sheet').hidden = true; }

/* ---------- umum ---------- */
let toastTimer;
function toast(msg, stay) {
  clearTimeout(toastTimer);
  $('toast').textContent = msg; $('toast').hidden = false;
  if (!stay) toastTimer = setTimeout(() => $('toast').hidden = true, 3500);
}
const safe = async fn => { try { await fn(); } catch (e) { console.error(e); toast(e.message); } };

$('lockBtn').onclick = lock;
$('pinBtn').onclick = () => safe(async () => setPin());
$('albumBtn').onclick = () => safe(newAlbum);
$('addBtn').onclick = () => $('picker').click();
let picked = [];
$('picker').onchange = e => {
  picked = [...e.target.files]; e.target.value = '';
  if (!picked.length) return;
  const mb = picked.reduce((n, f) => n + f.size, 0) / 1048576;
  $('chooseTitle').textContent = `Upload ${picked.length} foto (${mb.toFixed(1)} MB)`;
  $('choose').hidden = false;
};
const startUpload = compact => {
  $('choose').hidden = true;
  const files = picked; picked = [];
  if (files.length && key) safe(() => backup(files, compact));
};
$('smallBtn').onclick = () => startUpload(true);
$('origBtn').onclick = () => startUpload(false);
$('chooseCancel').onclick = () => { $('choose').hidden = true; picked = []; };
$('backBtn').onclick = $('closeBtn').onclick = () => history.back();
window.onpopstate = () => {
  if (picking) return endSelect();
  if (viewing) {
    closeViewer();
    if (dirty) { dirty = false; safe(render); }
    return;
  }
  if (current && key) { current = null; safe(render); }
};
$('downloadBtn').onclick = () => {
  safe(async () => {
    let { name, type, url } = viewing;
    if (viewing.enhanced) {
      url = viewing.enhancedUrl; type = 'image/jpeg'; name = name.replace(/\.\w+$/, '') + '-jernih.jpg';
    }
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
    toast(Android.save(name, type || 'image/jpeg', btoa(bin)) ? 'Tersimpan di Pictures/Brangkas.' : 'Gagal menyimpan.');
  });
};
$('deleteBtn').onclick = () => safe(async () => {
  if (!confirm('Hapus foto ini? (masuk Sampah Google Drive)')) return;
  const p = viewing;
  await trash(p.thumbId); await trash(p.fileId);
  history.back();
  await render();
});

$('favBtn').onclick = () => safe(toggleFavorite);
$('enhanceBtn').onclick = () => safe(toggleEnhance);
$('selectBtn').onclick = () => picking ? history.back() : startSelect();
$('cancelSelect').onclick = () => history.back();
$('selectAll').onclick = selectAll;
$('deleteSelected').onclick = () => safe(deleteSelected);
$('settingsBtn').onclick = openSheet;
$('sheetClose').onclick = closeSheet;
$('sheet').onclick = e => { if (e.target === $('sheet')) closeSheet(); };
for (const b of document.querySelectorAll('[data-set]'))
  b.onclick = () => { setTheme(b.dataset.set); openSheet(); };
$('favChip').onclick = () => { favOnly = !favOnly; setChips(); safe(render); };
let typing;
$('search').oninput = () => {
  clearTimeout(typing);
  typing = setTimeout(() => { query = $('search').value.trim().toLowerCase(); safe(render); }, 350);
};
setTheme(store.get('theme') || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (key && !busy && Date.now() - hiddenAt > LOCK_AFTER) lock();
});

start();
