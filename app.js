'use strict';

/* ---------------- helpers ---------------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (sec) => {
  if (!isFinite(sec) || sec < 0) return '0:00';
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
};
const toast = (msg) => {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, 2200);
};
const plural = (n) => n === 0 ? 'مفيش أغاني' : n === 1 ? 'أغنية واحدة' : n === 2 ? 'أغنتين' : (n <= 10 ? `${n} أغاني` : `${n} أغنية`);

/* ---------------- IndexedDB ---------------- */
const DB_NAME = 'moodify', DB_VER = 1;
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('tracks')) {
        const t = d.createObjectStore('tracks', { keyPath: 'id' });
        t.createIndex('addedAt', 'addedAt');
      }
      if (!d.objectStoreNames.contains('playlists')) d.createObjectStore('playlists', { keyPath: 'id', autoIncrement: true });
      if (!d.objectStoreNames.contains('playlistTracks')) {
        const pt = d.createObjectStore('playlistTracks', { keyPath: 'id', autoIncrement: true });
        pt.createIndex('playlistId', 'playlistId');
      }
      if (!d.objectStoreNames.contains('favorites')) d.createObjectStore('favorites', { keyPath: 'trackId' });
      if (!d.objectStoreNames.contains('stats')) d.createObjectStore('stats', { keyPath: 'trackId' });
    };
    req.onsuccess = () => { db = req.result; resolve(db); };
    req.onerror = () => reject(req.error);
  });
}
const tx = (store, mode = 'readonly') => db.transaction(store, mode).objectStore(store);
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const dbAll = (store) => reqP(tx(store).getAll());
const dbGet = (store, key) => reqP(tx(store).get(key));
const dbPut = (store, val) => reqP(tx(store, 'readwrite').put(val));
const dbDel = (store, key) => reqP(tx(store, 'readwrite').delete(key));

/* ---------------- ID3 (MP3) metadata ---------------- */
function parseID3(buf) {
  const out = {};
  try {
    const u8 = new Uint8Array(buf);
    if (u8[0] !== 0x49 || u8[1] !== 0x44 || u8[2] !== 0x33) return out; // "ID3"
    const ver = u8[3];
    const size = (u8[6] << 21) | (u8[7] << 14) | (u8[8] << 7) | u8[9];
    let pos = 10, end = Math.min(10 + size, u8.length);
    const dec = new TextDecoder('utf-8');
    const readText = (b, enc) => {
      if (enc === 0) return new TextDecoder('iso-8859-1').decode(b).replace(/\0+$/, '');
      if (enc === 3) return dec.decode(b).replace(/\0+$/, '');
      // UTF-16 with BOM
      if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder('utf-16le').decode(b.subarray(2)).replace(/\0+$/, '');
      if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder('utf-16be').decode(b.subarray(2)).replace(/\0+$/, '');
      return new TextDecoder('utf-16le').decode(b).replace(/\0+$/, '');
    };
    while (pos + 10 <= end) {
      const id = String.fromCharCode(u8[pos], u8[pos + 1], u8[pos + 2], u8[pos + 3]);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      let fsize;
      if (ver === 4) fsize = (u8[pos + 4] << 21) | (u8[pos + 5] << 14) | (u8[pos + 6] << 7) | u8[pos + 7];
      else fsize = (u8[pos + 4] << 24) | (u8[pos + 5] << 16) | (u8[pos + 6] << 8) | u8[pos + 7];
      if (fsize <= 0 || pos + 10 + fsize > u8.length) break;
      const body = u8.subarray(pos + 10, pos + 10 + fsize);
      if (id === 'TIT2') out.title = readText(body.subarray(1), body[0]);
      else if (id === 'TPE1') out.artist = readText(body.subarray(1), body[0]);
      else if (id === 'TALB') out.album = readText(body.subarray(1), body[0]);
      else if (id === 'APIC') {
        const enc = body[0];
        let i = 1;
        while (i < body.length && body[i] !== 0) i++; // mime
        i++; // null
        i++; // picture type
        while (i < body.length && body[i] !== 0) i++; // description
        i++;
        if (i < body.length) {
          const mime = new TextDecoder('iso-8859-1').decode(body.subarray(1, i)).split('\0')[0] || 'image/jpeg';
          out.art = new Blob([body.subarray(i)], { type: mime.startsWith('image/') ? mime : 'image/jpeg' });
        }
      }
      pos += 10 + fsize;
    }
  } catch (e) { /* metadata is best effort */ }
  return out;
}

function metaFromName(name) {
  const base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const parts = base.split(/\s*[-–]\s*/);
  if (parts.length >= 2) return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim(), album: '' };
  return { artist: 'فنان غير معروف', title: base || name, album: '' };
}

const AUDIO_EXT = /\.(mp3|m4a|aac|flac|wav|ogg|oga|opus|weba|webm)$/i;

/* ---------------- state ---------------- */
const state = {
  tracks: [], view: 'home', query: '', sort: 'recent', libTab: 'songs',
  queue: [], index: -1, shuffle: false, repeat: 'off', speed: 1,
  favorites: new Set(), stats: new Map(), playlists: [],
  sleepAt: 0, artCache: new Map(), unsupported: new Set()
};
const audio = $('#audio');
let currentURL = null;

/* ---------------- artwork ---------------- */
function artURL(track) {
  if (!track) return 'icons/icon-192.png';
  if (state.artCache.has(track.id)) return state.artCache.get(track.id);
  if (track.art) {
    const u = URL.createObjectURL(track.art);
    state.artCache.set(track.id, u);
    return u;
  }
  return 'icons/icon-192.png';
}

/* ---------------- storage durability ---------------- */
async function ensurePersistent() {
  try {
    if (!navigator.storage || !navigator.storage.persist) return null;
    if (await navigator.storage.persisted()) { state.persisted = true; return true; }
    const granted = await navigator.storage.persist();
    state.persisted = granted;
    return granted;
  } catch (e) { return null; }
}

const freeMB = () => {
  const s = state.storage || { usage: 0, quota: 0 };
  return Math.max(0, Math.round(((s.quota || 0) - (s.usage || 0)) / 1048576));
};

/* ---------------- import ---------------- */
async function importFiles(fileList) {
  const files = [...fileList].filter(f => AUDIO_EXT.test(f.name) || (f.type && f.type.startsWith('audio/')));
  if (!files.length) { toast('مفيش ملفات صوت في الاختيار'); return; }
  showImportProgress(0, files.length);
  if (!state.persistAsked) { state.persistAsked = true; await ensurePersistent(); }
  let added = 0, skipped = 0, unsupported = 0, quotaHit = false;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const id = `${f.name}|${f.size}|${f.lastModified}`;
    try {
      if (await dbGet('tracks', id)) { skipped++; showImportProgress(i + 1, files.length); continue; }
      const head = await f.slice(0, 512 * 1024).arrayBuffer();
      const tags = parseID3(head);
      const guess = metaFromName(f.name);
      const playable = audio.canPlayType(f.type || '') !== '';
      const track = {
        id, name: f.name, size: f.size, type: f.type || '',
        title: (tags.title || guess.title || f.name).trim(),
        artist: (tags.artist || guess.artist).trim(),
        album: (tags.album || guess.album || 'ألبوم غير معروف').trim(),
        duration: 0, addedAt: Date.now(), blob: f, art: tags.art || null,
        unsupported: !playable
      };
      if (track.unsupported) unsupported++;
      track.duration = await probeDuration(f);
      await dbPut('tracks', track);
      added++;
    } catch (e) {
      if (e && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22)) {
        quotaHit = true;
        break;
      }
      skipped++;
    }
    showImportProgress(i + 1, files.length);
  }
  await reloadTracks();
  hideDialog();
  if (quotaHit) {
    openDialog(`<h3>مساحة الموبايل مليت</h3>
      <p style="color:var(--muted);font-size:13px;line-height:1.8">
        اتضاف ${added} أغنية، وبعد كده مفيش مساحة كفاية. الأغاني اللي اتضافت قبل كده محفوظة وشغالة عادي.<br>
        امسح صور أو تطبيقات مش مستخدمة، أو ضيف مكتبة أصغر، وبعدين جرّب تاني.<br>
        فاضي دلوقتي: ${freeMB()} ميجا.
      </p>
      <div class="actions"><button class="btn-primary" id="quotaOk">تمام</button></div>`);
    const ok = $('#quotaOk'); if (ok) ok.onclick = hideDialog;
  } else {
    toast(`اتضاف ${added} أغنية` + (skipped ? ` · اتخطى ${skipped}` : '') + (unsupported ? ` · ${unsupported} صيغة غير مدعومة` : ''));
  }
  render();
}

function probeDuration(file) {
  return new Promise((resolve) => {
    const u = URL.createObjectURL(file);
    const a = new Audio();
    const done = (v) => { URL.revokeObjectURL(u); resolve(v); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => done(0);
    setTimeout(() => done(isFinite(a.duration) ? a.duration : 0), 4000);
    a.src = u;
  });
}

function showImportProgress(done, total) {
  openDialog(`
    <h3>بستورد الملفات…</h3>
    <p style="color:var(--muted);font-size:13px">${done} من ${total}</p>
    <div style="height:8px;background:#0A1224;border-radius:99px;overflow:hidden">
      <div style="height:8px;width:${Math.round(done / Math.max(1, total) * 100)}%;background:var(--grad)"></div>
    </div>`);
}

async function pickFiles() {
  if (window.showDirectoryPicker) {
    try {
      const dir = await window.showDirectoryPicker({ mode: 'read' });
      const files = [];
      for await (const entry of dir.values()) {
        if (entry.kind === 'file') {
          const f = await entry.getFile();
          if (AUDIO_EXT.test(f.name) || (f.type || '').startsWith('audio/')) files.push(f);
        }
      }
      if (!files.length) { toast('مفيش ملفات صوت في المجلد'); return; }
      importFiles(files);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      $('#fileInput').click();
    }
  } else {
    $('#fileInput').click();
  }
}

/* ---------------- playback ---------------- */
async function playTrack(trackId, queueIds) {
  const track = state.tracks.find(t => t.id === trackId);
  if (!track) return;
  if (track.unsupported) { toast('الصيغة دي مش مدعومة في المتصفح'); return; }
  if (queueIds) { state.queue = queueIds.slice(); state.index = queueIds.indexOf(trackId); }
  else if (!state.queue.length) { state.queue = state.tracks.map(t => t.id); state.index = state.queue.indexOf(trackId); }
  else state.index = state.queue.indexOf(trackId);

  const full = await dbGet('tracks', trackId);
  if (!full) { toast('الملف مش موجود'); return; }
  if (currentURL) URL.revokeObjectURL(currentURL);
  currentURL = URL.createObjectURL(full.blob);
  audio.src = currentURL;
  audio.playbackRate = state.speed;
  try { await audio.play(); } catch (e) { toast('المتصفح رفض التشغيل — دوس زرار التشغيل'); }
  bumpStat(trackId);
  updateNowPlayingUI(track);
  updateMediaSession(track);
  saveLast(trackId, 0);
  render();
}

function bumpStat(trackId) {
  const s = state.stats.get(trackId) || { trackId, playCount: 0, lastPlayedAt: 0 };
  s.playCount++; s.lastPlayedAt = Date.now();
  state.stats.set(trackId, s);
  dbPut('stats', s);
}

function currentTrack() { return state.queue.length && state.index >= 0 ? state.tracks.find(t => t.id === state.queue[state.index]) : null; }

function togglePlay() {
  if (!state.queue.length) {
    if (state.tracks.length) playTrack(state.tracks[0].id);
    return;
  }
  if (audio.paused) {
    if (!audio.src) playTrack(currentTrack()?.id || state.queue[0]);
    else audio.play();
  } else audio.pause();
}

function nextTrack(auto = false) {
  if (!state.queue.length) return;
  if (state.repeat === 'one' && auto) { audio.currentTime = 0; audio.play(); return; }
  let i = state.index + 1;
  if (i >= state.queue.length) {
    if (state.repeat === 'all') i = 0; else { audio.pause(); return; }
  }
  if (state.shuffle) i = Math.floor(Math.random() * state.queue.length);
  playTrack(state.queue[i]);
}

function prevTrack() {
  if (!state.queue.length) return;
  if (audio.currentTime > 4) { audio.currentTime = 0; return; }
  let i = state.index - 1;
  if (i < 0) i = state.repeat === 'all' ? state.queue.length - 1 : 0;
  playTrack(state.queue[i]);
}

function saveLast(trackId, pos) {
  try {
    localStorage.setItem('moodify.last', JSON.stringify({
      trackId, pos: pos || 0, queue: state.queue, index: state.index,
      shuffle: state.shuffle, repeat: state.repeat, speed: state.speed
    }));
  } catch (e) { }
}

function updateNowPlayingUI(track) {
  if (!track) return;
  $('#mini').hidden = false;
  $('#miniTitle').textContent = track.title;
  $('#miniArtist').textContent = track.artist;
  $('#miniArt').src = artURL(track);
  $('#playerTitle').textContent = track.title;
  $('#playerArtist').textContent = track.artist;
  $('#playerAlbum').textContent = track.album;
  $('#playerArt').src = artURL(track);
  $('#btnFav').textContent = state.favorites.has(track.id) ? '♥' : '♡';
  $('#btnFav').classList.toggle('on', state.favorites.has(track.id));
}

function updateMediaSession(track) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title, artist: track.artist, album: track.album,
      artwork: [{ src: artURL(track), sizes: '512x512', type: 'image/png' }]
    });
    const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch (e) { } };
    set('play', () => audio.play());
    set('pause', () => audio.pause());
    set('previoustrack', () => prevTrack());
    set('nexttrack', () => nextTrack());
    set('seekbackward', () => { audio.currentTime = Math.max(0, audio.currentTime - 10); });
    set('seekforward', () => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10); });
  } catch (e) { }
}

/* ---------------- rendering ---------------- */
const view = $('#view');

function trackRow(t, extra = '') {
  const playing = currentTrack()?.id === t.id;
  return `<div class="row ${playing ? 'playing' : ''}" data-play="${esc(t.id)}">
    <img src="${artURL(t)}" alt="">
    <div class="meta">
      <div class="title">${esc(t.title)} ${t.unsupported ? '<span class="badge">غير مدعوم</span>' : ''}</div>
      <div class="artist">${esc(t.artist)}</div>
    </div>
    <div class="dur">${fmt(t.duration)}</div>
    ${extra}
    <button class="icon-btn" data-fav="${esc(t.id)}">${state.favorites.has(t.id) ? '♥' : '♡'}</button>
  </div>`;
}

function hCard(t) {
  return `<div class="hcard" data-play="${esc(t.id)}">
    <img src="${artURL(t)}" alt="">
    <div class="t">${esc(t.title)}</div>
    <div class="a">${esc(t.artist)}</div>
  </div>`;
}

function sortedTracks() {
  let list = state.tracks.slice();
  if (state.query) {
    const q = state.query.toLowerCase();
    list = list.filter(t => t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q) || t.album.toLowerCase().includes(q));
  }
  const by = state.sort;
  list.sort((a, b) => {
    if (by === 'title') return a.title.localeCompare(b.title, 'ar');
    if (by === 'artist') return a.artist.localeCompare(b.artist, 'ar') || a.title.localeCompare(b.title, 'ar');
    if (by === 'album') return a.album.localeCompare(b.album, 'ar');
    if (by === 'duration') return b.duration - a.duration;
    return b.addedAt - a.addedAt;
  });
  return list;
}

function renderHome() {
  if (!state.tracks.length) {
    return `<div class="empty"><div class="big">♪</div><h3>مفيش أغاني لسه</h3>
      <p>اختار مجلد الأغاني أو ملفاتك مرة واحدة، وهيحفظهم على جهازك ويفضلوا موجودين بعد ما تقفل الصفحة.<br>
      الأغاني بتتنسخ جوه التطبيق، فمكتبة ١ جيجا ممكن تاخد لحد ٢ جيجا من مساحة المتصفح. ملفاتك الأصلية بتفضل زي ما هي.<br>
      فاضي على الموبايل: ${freeMB()} ميجا.</p>
      <button class="btn" id="importBtn">ضيف أغانيك</button></div>`;
  }
  const recent = [...state.tracks].filter(t => state.stats.get(t.id)?.lastPlayedAt).sort((a, b) => state.stats.get(b.id).lastPlayedAt - state.stats.get(a.id).lastPlayedAt);
  const added = [...state.tracks].sort((a, b) => b.addedAt - a.addedAt);
  const most = [...state.tracks].filter(t => state.stats.get(t.id)?.playCount).sort((a, b) => state.stats.get(b.id).playCount - state.stats.get(a.id).playCount);
  const favs = state.tracks.filter(t => state.favorites.has(t.id));
  const cont = currentTrack() || recent[0] || state.tracks[0];
  const section = (title, list) => list.length ? `<div class="section-head"><h2>${title}</h2></div>
      <div class="hrow">${list.slice(0, 20).map(hCard).join('')}</div>` : '';
  return `
    <div class="sub">${plural(state.tracks.length)} على جهازك</div>
    ${cont ? `<div class="continue" data-play="${esc(cont.id)}">
        <img src="${artURL(cont)}" alt="">
        <div style="flex:1;min-width:0">
          <div style="font-size:12px;color:var(--cyan)">أكمل الاستماع</div>
          <div class="title" style="font-size:15px;font-weight:700">${esc(cont.title)}</div>
          <div class="artist" style="font-size:12px;color:var(--muted)">${esc(cont.artist)}</div>
        </div>
        <div class="play">▶</div></div>` : ''}
    ${section('اتشغّلت قريب', recent)}
    ${section('أضيفت حديثًا', added)}
    ${section('الأكثر استماعًا', most)}
    ${section('المفضلة', favs)}
    ${state.playlists.length ? `<div class="section-head"><h2>قوائم التشغيل</h2></div>
      <div class="hrow">${state.playlists.map(p => `<div class="hcard" data-openpl="${p.id}">
        <div class="art" style="display:grid;place-items:center;font-size:34px;color:var(--cyan);background:linear-gradient(135deg,rgba(47,107,255,.25),rgba(34,211,238,.1))">${esc(p.name.slice(0, 1))}</div>
        <div class="t">${esc(p.name)}</div></div>`).join('')}</div>` : ''}
    <div class="section-head"><h2>مكتبتك</h2></div>
    <div style="padding:0 18px 8px"><button class="btn" id="importBtn2">ضيف ملفات تانية</button></div>`;
}

function renderLibrary() {
  const list = sortedTracks();
  if (!state.tracks.length) return renderHome();
  const tabs = ['songs', 'artists', 'albums'].map((k, i) => {
    const label = ['الأغاني', 'الفنانون', 'الألبومات'][i];
    return `<button class="chip ${state.libTab === k ? 'active' : ''}" data-libtab="${k}">${label}</button>`;
  }).join('');
  const sortOpts = [['recent', 'أضيف حديثًا'], ['title', 'الاسم'], ['artist', 'الفنان'], ['album', 'الألبوم'], ['duration', 'المدة']]
    .map(([k, l]) => `<option value="${k}" ${state.sort === k ? 'selected' : ''}>${l}</option>`).join('');

  let body = '';
  if (state.libTab === 'songs') body = list.map(t => trackRow(t)).join('');
  else {
    const key = state.libTab === 'artists' ? 'artist' : 'album';
    const groups = new Map();
    list.forEach(t => { const k = t[key] || '—'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); });
    body = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], 'ar')).map(([name, tracks]) => `
      <div class="row" data-group="${state.libTab}" data-name="${esc(name)}">
        <img src="${artURL(tracks[0])}" alt="">
        <div class="meta"><div class="title">${esc(name)}</div>
        <div class="artist">${plural(tracks.length)}</div></div>
        <div class="dur">▶</div>
      </div>`).join('');
  }
  return `
    <div class="toolbar">
      <label class="search">⌕<input id="searchInput" placeholder="دوّر على أغنية أو فنان أو ألبوم" value="${esc(state.query)}"></label>
    </div>
    <div class="chips">${tabs}
      <select id="sortSel" style="background:var(--surface);color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:8px 12px;font-family:inherit;font-size:12px">${sortOpts}</select>
    </div>
    ${list.length ? body : '<div class="empty"><div class="big">⌕</div><h3>مفيش نتايج</h3><p>جرّب كلمة تانية</p></div>'}`;
}

function renderPlaylists() {
  return `<div class="h1">قوائم التشغيل</div>
    <div style="padding:0 18px 12px"><button class="btn" id="newPlaylist">قائمة جديدة</button></div>
    ${state.playlists.length ? state.playlists.map(p => `
      <div class="row" data-openpl="${p.id}">
        <div class="art" style="width:50px;height:50px;border-radius:12px;display:grid;place-items:center;font-size:22px;color:var(--cyan);background:linear-gradient(135deg,rgba(47,107,255,.25),rgba(34,211,238,.1))">${esc(p.name.slice(0, 1))}</div>
        <div class="meta"><div class="title">${esc(p.name)}</div><div class="artist">قائمة تشغيل</div></div>
        <button class="icon-btn" data-delpl="${p.id}">🗑</button>
      </div>`).join('') : '<div class="empty"><div class="big">☰</div><h3>مفيش قوائم لسه</h3><p>اعمل قائمتك الأولى</p></div>'}`;
}

async function renderPlaylistDetail(id) {
  const pl = state.playlists.find(p => p.id === id);
  if (!pl) return renderPlaylists();
  const items = (await dbAll('playlistTracks')).filter(x => x.playlistId === id).sort((a, b) => a.position - b.position);
  const tracks = items.map(x => state.tracks.find(t => t.id === x.trackId)).filter(Boolean);
  return `<div class="section-head"><h2>${esc(pl.name)}</h2>
      <button id="backToPlaylists" style="font-size:12px;color:var(--cyan)">رجوع</button></div>
    <div class="sub">${plural(tracks.length)}</div>
    ${tracks.length ? tracks.map((t, i) => trackRow(t, `
      <button class="icon-btn" data-up="${i}" data-plid="${id}">▲</button>
      <button class="icon-btn" data-down="${i}" data-plid="${id}">▼</button>`)).join('')
      : '<div class="empty"><div class="big">♪</div><h3>القائمة فاضية</h3><p>ضيف أغاني من المكتبة</p></div>'}
    <div style="padding:16px 18px"><button class="btn" id="addToPl" data-plid="${id}">ضيف أغاني</button></div>`;
}

function renderFavorites() {
  const favs = state.tracks.filter(t => state.favorites.has(t.id));
  return `<div class="h1">المفضلة</div>
    ${favs.length ? favs.map(t => trackRow(t)).join('')
      : '<div class="empty"><div class="big">♡</div><h3>مفيش مفضلة لسه</h3><p>دوس القلب جنب أي أغنية</p></div>'}`;
}

function renderSettings() {
  const est = state.storage || { usage: 0, quota: 0 };
  const mb = (n) => (n / 1048576).toFixed(1) + ' ميجا';
  return `<div class="h1">الإعدادات</div>
    <div class="stat-grid">
      <div class="stat"><b>${state.tracks.length}</b><span>أغنية محفوظة</span></div>
      <div class="stat"><b>${mb(est.usage)}</b><span>مساحة مستخدمة</span></div>
      <div class="stat"><b>${state.favorites.size}</b><span>في المفضلة</span></div>
      <div class="stat"><b>${state.playlists.length}</b><span>قوائم تشغيل</span></div>
    </div>
    <div class="set-row"><div class="lbl">مساحة التخزين
      <small>${mb(est.usage)} مستخدمة · ${freeMB()} ميجا فاضية<br>
      ${state.persisted === true ? 'الملفات محمية من المسح التلقائي' : state.persisted === false ? 'المتصفح ممكن يمسح الملفات لو المساحة قلّت — افتح التطبيق من وقت للتاني' : 'الحماية بتتفعّل أول ما تضيف ملفات'}</small></div></div>
    <div class="set-row"><div class="lbl">ضيف ملفات<small>الملفات بتتحفظ على جهازك ومش بتترفع لأي سيرفر. الأغاني بتتنسخ جوه التطبيق، فمكتبة ١ جيجا ممكن تاخد لحد ٢ جيجا من مساحة المتصفح — وملفاتك الأصلية بتفضل زي ما هي.</small></div>
      <button class="pill-btn" id="importBtn3">اختار</button></div>
    <div class="set-row"><div class="lbl">سرعة التشغيل الافتراضية<small>${state.speed.toFixed(2)}x</small></div>
      <input id="speedRange" type="range" min="0.5" max="2" step="0.05" value="${state.speed}" style="width:130px"></div>
    <div class="set-row"><div class="lbl">مؤقت النوم<small id="sleepLbl">${state.sleepAt ? 'شغال' : 'مقفول'}</small></div>
      <button class="pill-btn" id="sleepBtn">${state.sleepAt ? 'إلغاء' : 'اختار'}</button></div>
    <div class="set-row"><div class="lbl">مسح كل الأغاني من الجهاز<small>بيرجّع التطبيق فاضي، من غير ما يمسح ملفاتك الأصلية</small></div>
      <button class="pill-btn" id="wipeBtn" style="color:var(--danger)">مسح</button></div>
    <div class="set-row"><div class="lbl">عن MOODIFY<small>مشغّل موسيقى شخصي بيشتغل على ملفاتك المحلية بس. مفيش إعلانات، مفيش اشتراكات، مفيش حساب.</small></div></div>
    <div class="set-row"><div class="lbl">الإصدار<small id="verLbl">v1.0.0</small></div></div>
    <div class="sig">اعداد Eng. Mohamed Ahmed</div>`;
}

function render() {
  const map = { home: renderHome, library: renderLibrary, playlists: renderPlaylists, favorites: renderFavorites, settings: renderSettings };
  if (state.view === 'playlist') return;
  view.innerHTML = map[state.view]();
  $$('.tab').forEach(b => b.classList.toggle('active', b.dataset.view === state.view));
  bindViewEvents();
}

function bindViewEvents() {
  const imp = $('#importBtn') || $('#importBtn2') || $('#importBtn3');
  if (imp) imp.onclick = pickFiles;
  if ($('#newPlaylist')) $('#newPlaylist').onclick = createPlaylistDialog;
  if ($('#searchInput')) {
    $('#searchInput').oninput = (e) => { state.query = e.target.value; const pos = e.target.selectionStart; render(); const el = $('#searchInput'); if (el) { el.focus(); el.setSelectionRange(pos, pos); } };
  }
  if ($('#sortSel')) $('#sortSel').onchange = (e) => { state.sort = e.target.value; render(); };
  if ($('#speedRange')) $('#speedRange').oninput = (e) => { state.speed = +e.target.value; audio.playbackRate = state.speed; };
  if ($('#sleepBtn')) $('#sleepBtn').onclick = sleepDialog;
  if ($('#wipeBtn')) $('#wipeBtn').onclick = wipeDialog;
  if ($('#backToPlaylists')) $('#backToPlaylists').onclick = () => { state.view = 'playlists'; render(); };
  if ($('#addToPl')) $('#addToPl').onclick = (e) => addToPlaylistDialog(+e.currentTarget.dataset.plid);
}

view.addEventListener('click', async (e) => {
  const playEl = e.target.closest('[data-play]');
  const favEl = e.target.closest('[data-fav]');
  const libTab = e.target.closest('[data-libtab]');
  const group = e.target.closest('[data-group]');
  const openPl = e.target.closest('[data-openpl]');
  const delPl = e.target.closest('[data-delpl]');
  const up = e.target.closest('[data-up]');
  const down = e.target.closest('[data-down]');

  if (favEl) { e.stopPropagation(); await toggleFavorite(favEl.dataset.fav); return; }
  if (libTab) { state.libTab = libTab.dataset.libtab; render(); return; }
  if (delPl) { await deletePlaylist(+delPl.dataset.delpl); return; }
  if (openPl) { await openPlaylist(+openPl.dataset.openpl); return; }
  if (up || down) {
    const plId = +(up || down).dataset.plid;
    const from = +(up || down).dataset.up ?? +(up || down).dataset.down;
    await movePlaylistTrack(plId, up ? +up.dataset.up : +down.dataset.down, up ? -1 : 1);
    return;
  }
  if (group) {
    const name = group.dataset.name;
    const key = group.dataset.group === 'artists' ? 'artist' : 'album';
    const list = state.tracks.filter(t => (t[key] || '—') === name);
    if (list.length) { state.queue = list.map(t => t.id); state.index = 0; playTrack(list[0].id, state.queue); openPlayer(); }
    return;
  }
  if (playEl) {
    const id = playEl.dataset.play;
    if (state.view === 'playlist') { const t = state.tracks.find(x => x.id === id); playTrack(id, state.queue); }
    else playTrack(id, sortedTracks().map(t => t.id));
    return;
  }
});

async function openPlaylist(id) {
  state.view = 'playlist';
  view.innerHTML = await renderPlaylistDetail(id);
  bindViewEvents();
  $$('.tab').forEach(b => b.classList.remove('active'));
}

async function toggleFavorite(id) {
  if (state.favorites.has(id)) { state.favorites.delete(id); await dbDel('favorites', id); }
  else { state.favorites.add(id); await dbPut('favorites', { trackId: id, addedAt: Date.now() }); }
  render();
  const t = state.tracks.find(x => x.id === id);
  if (t && currentTrack()?.id === id) updateNowPlayingUI(t);
}

/* ---------------- playlists ---------------- */
function createPlaylistDialog() {
  openDialog(`<h3>قائمة جديدة</h3>
    <input id="plName" placeholder="اسم القائمة" autofocus>
    <div class="actions"><button class="btn-primary" id="plOk">إنشاء</button>
    <button class="btn-ghost" id="plCancel">إلغاء</button></div>`);
  $('#plCancel').onclick = hideDialog;
  $('#plOk').onclick = async () => {
    const name = $('#plName').value.trim();
    if (!name) return;
    const id = await reqP(tx('playlists', 'readwrite').add({ name, createdAt: Date.now() }));
    state.playlists.push({ id, name, createdAt: Date.now() });
    hideDialog(); render();
  };
}

async function deletePlaylist(id) {
  await dbDel('playlists', id);
  const items = (await dbAll('playlistTracks')).filter(x => x.playlistId === id);
  for (const it of items) await dbDel('playlistTracks', it.id);
  state.playlists = state.playlists.filter(p => p.id !== id);
  render(); toast('اتمسحت القائمة');
}

async function movePlaylistTrack(plId, index, dir) {
  const items = (await dbAll('playlistTracks')).filter(x => x.playlistId === plId).sort((a, b) => a.position - b.position);
  const to = index + dir;
  if (to < 0 || to >= items.length) return;
  const a = items[index], b = items[to];
  const pa = a.position;
  a.position = b.position; b.position = pa;
  await dbPut('playlistTracks', a); await dbPut('playlistTracks', b);
  view.innerHTML = await renderPlaylistDetail(plId);
  bindViewEvents();
}

function addToPlaylistDialog(plId) {
  if (!state.playlists.length) { createPlaylistDialog(); return; }
  openDialog(`<h3>ضيف أغاني للقائمة</h3>
    <div style="max-height:50vh;overflow:auto">${state.tracks.map(t => `
      <label class="row" style="cursor:pointer">
        <input type="checkbox" value="${esc(t.id)}" class="plChk">
        <div class="meta"><div class="title">${esc(t.title)}</div><div class="artist">${esc(t.artist)}</div></div>
      </label>`).join('')}</div>
    <div class="actions"><button class="btn-primary" id="addOk">ضيف</button>
    <button class="btn-ghost" id="addCancel">إلغاء</button></div>`);
  $('#addCancel').onclick = hideDialog;
  $('#addOk').onclick = async () => {
    const checked = $$('.plChk').filter(c => c.checked).map(c => c.value);
    let pos = (await dbAll('playlistTracks')).filter(x => x.playlistId === plId).length;
    for (const trackId of checked) {
      await reqP(tx('playlistTracks', 'readwrite').add({ playlistId: plId, trackId, position: pos++ }));
    }
    hideDialog(); toast(`اتضاف ${checked.length} أغنية`); openPlaylist(plId);
  };
}

/* ---------------- dialogs ---------------- */
function openDialog(html) { $('#dialogBox').innerHTML = html; $('#dialog').hidden = false; }
function hideDialog() { $('#dialog').hidden = true; $('#dialogBox').innerHTML = ''; }
$('#dialog').addEventListener('click', (e) => { if (e.target.id === 'dialog') hideDialog(); });

function sleepDialog() {
  openDialog(`<h3>مؤقت النوم</h3>
    <div class="actions" style="flex-wrap:wrap">
      ${[15, 30, 45, 60, 90].map(m => `<button class="btn-ghost" data-sleep="${m}">${m} دقيقة</button>`).join('')}
    </div>
    <div class="actions" style="margin-top:10px"><button class="btn-danger" id="sleepOff">إلغاء المؤقت</button></div>`);
  $$('[data-sleep]').forEach(b => b.onclick = () => {
    const min = +b.dataset.sleep;
    state.sleepAt = Date.now() + min * 60000;
    hideDialog(); toast(`هيقف بعد ${min} دقيقة`); render();
  });
  $('#sleepOff').onclick = () => { state.sleepAt = 0; hideDialog(); toast('اتلغى المؤقت'); render(); };
}

function wipeDialog() {
  openDialog(`<h3>مسح كل الأغاني؟</h3>
    <p style="color:var(--muted);font-size:13px">ده بيمسح الأغاني المحفوظة جوه MOODIFY بس. ملفاتك الأصلية على الجهاز مش هتتمسح.</p>
    <div class="actions"><button class="btn-danger" id="wipeOk">امسح</button>
      <button class="btn-ghost" id="wipeNo">إلغاء</button></div>`);
  $('#wipeNo').onclick = hideDialog;
  $('#wipeOk').onclick = async () => {
    for (const store of ['tracks', 'favorites', 'stats', 'playlists', 'playlistTracks']) {
      await reqP(tx(store, 'readwrite').clear());
    }
    state.tracks = []; state.favorites.clear(); state.stats.clear(); state.playlists = []; state.queue = []; state.index = -1;
    audio.pause(); audio.removeAttribute('src');
    hideDialog(); render(); toast('اتمسح كله');
  };
}

/* ---------------- player UI ---------------- */
function openPlayer() {
  $('#player').hidden = false;
  updateNowPlayingUI(currentTrack());
  $('#btnPlay').textContent = audio.paused ? '▶' : '❚❚';
  $('#miniPlay').textContent = audio.paused ? '▶' : '❚❚';
}
$('#playerClose').onclick = () => { $('#player').hidden = true; };
$('#mini').onclick = (e) => { if (e.target.closest('button')) return; openPlayer(); };
$('#miniPlay').onclick = (e) => { e.stopPropagation(); togglePlay(); };
$('#miniNext').onclick = (e) => { e.stopPropagation(); nextTrack(); };
$('#btnPlay').onclick = togglePlay;
$('#btnNext').onclick = () => nextTrack();
$('#btnPrev').onclick = () => prevTrack();
$('#btnShuffle').onclick = () => { state.shuffle = !state.shuffle; $('#btnShuffle').classList.toggle('on', state.shuffle); toast(state.shuffle ? 'عشوائي شغال' : 'عشوائي مقفول'); };
$('#btnRepeat').onclick = () => {
  state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
  $('#btnRepeat').classList.toggle('on', state.repeat !== 'off');
  $('#btnRepeat').textContent = state.repeat === 'one' ? '⟳1' : '⟳';
  toast(state.repeat === 'off' ? 'من غير تكرار' : state.repeat === 'all' ? 'تكرار الكل' : 'تكرار الواحدة');
};
$('#btnFav').onclick = () => { const t = currentTrack(); if (t) toggleFavorite(t.id); };
$('#btnSpeed').onclick = () => {
  const speeds = [1, 1.25, 1.5, 2, 0.75, 0.5];
  state.speed = speeds[(speeds.indexOf(state.speed) + 1) % speeds.length] || 1;
  audio.playbackRate = state.speed;
  $('#btnSpeed').textContent = state.speed.toFixed(2).replace(/0$/, '') + 'x';
};
$('#btnSleep').onclick = sleepDialog;
$('#playerQueue').onclick = () => {
  const panel = $('#queuePanel');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) {
    panel.innerHTML = state.queue.map((id, i) => {
      const t = state.tracks.find(x => x.id === id);
      if (!t) return '';
      return `<div class="row ${i === state.index ? 'playing' : ''}" data-q="${i}">
        <img src="${artURL(t)}" alt=""><div class="meta"><div class="title">${esc(t.title)}</div>
        <div class="artist">${esc(t.artist)}</div></div></div>`;
    }).join('');
    $$('[data-q]').forEach(el => el.onclick = () => { playTrack(state.queue[+el.dataset.q]); panel.hidden = true; });
  }
};

/* audio events */
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0, p = d ? audio.currentTime / d : 0;
  $('#tCur').textContent = fmt(audio.currentTime);
  $('#tDur').textContent = fmt(d);
  $('#miniBar').style.width = (p * 100) + '%';
  if (state.index >= 0 && state.queue[state.index]) saveLast(state.queue[state.index], audio.currentTime);
});
audio.addEventListener('play', () => { $('#miniPlay').textContent = '❚❚'; $('#btnPlay').textContent = '❚❚'; if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'; });
audio.addEventListener('pause', () => { $('#miniPlay').textContent = '▶'; $('#btnPlay').textContent = '▶'; if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; });
audio.addEventListener('ended', () => nextTrack(true));
audio.addEventListener('error', () => { toast('مش قادر يشغّل الملف ده'); });

/* waveform seek bar */
const wave = $('#wave');
function drawWave() {
  const ctx = wave.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = wave.clientWidth * dpr, h = wave.clientHeight * dpr;
  if (wave.width !== w) { wave.width = w; wave.height = h; }
  ctx.clearRect(0, 0, w, h);
  const bars = 44, gap = w / (bars * 2);
  const p = audio.duration ? audio.currentTime / audio.duration : 0;
  for (let i = 0; i < bars; i++) {
    const f = i / (bars - 1);
    const shape = 0.35 + 0.65 * Math.abs(Math.sin(f * 7 + performance.now() / 900));
    const bh = h * (0.28 + 0.72 * shape);
    const x = i * gap * 2 + gap;
    const filled = (1 - f) <= p;
    ctx.fillStyle = filled ? (f < 0.25 ? '#22D3EE' : '#2F6BFF') : 'rgba(255,255,255,.18)';
    const bw = gap * 0.9;
    ctx.beginPath();
    ctx.roundRect(x, (h - bh) / 2, bw, bh, bw / 2);
    ctx.fill();
  }
  requestAnimationFrame(drawWave);
}
drawWave();

wave.addEventListener('click', (e) => {
  if (!audio.duration) return;
  const r = wave.getBoundingClientRect();
  // RTL: the right edge is the start of the track
  const ratio = Math.min(1, Math.max(0, (r.right - e.clientX) / r.width));
  audio.currentTime = ratio * audio.duration;
});

/* ---------------- tabs ---------------- */
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('.tab');
  if (!b) return;
  state.view = b.dataset.view;
  render();
  window.scrollTo(0, 0);
});

/* ---------------- init ---------------- */
async function reloadTracks() {
  const all = await dbAll('tracks');
  state.tracks = all.sort((a, b) => b.addedAt - a.addedAt);
  const favs = await dbAll('favorites');
  state.favorites = new Set(favs.map(f => f.trackId));
  const stats = await dbAll('stats');
  state.stats = new Map(stats.map(s => [s.trackId, s]));
  state.playlists = await dbAll('playlists');
  try { state.storage = await navigator.storage.estimate(); } catch (e) { state.storage = { usage: 0, quota: 0 }; }
}

async function restoreLast() {
  try {
    const raw = localStorage.getItem('moodify.last');
    if (!raw) return;
    const s = JSON.parse(raw);
    state.queue = (s.queue || []).filter(id => state.tracks.some(t => t.id === id));
    state.index = state.queue.indexOf(s.trackId);
    state.shuffle = !!s.shuffle; state.repeat = s.repeat || 'off'; state.speed = s.speed || 1;
    $('#btnSpeed').textContent = state.speed.toFixed(2).replace(/0$/, '') + 'x';
    $('#btnShuffle').classList.toggle('on', state.shuffle);
    $('#btnRepeat').classList.toggle('on', state.repeat !== 'off');
    $('#btnRepeat').textContent = state.repeat === 'one' ? '⟳1' : '⟳';
    if (state.index < 0) return;
    const track = state.tracks.find(t => t.id === s.trackId);
    if (!track) return;
    const full = await dbGet('tracks', track.id);
    if (!full) return;
    if (currentURL) URL.revokeObjectURL(currentURL);
    currentURL = URL.createObjectURL(full.blob);
    audio.src = currentURL;
    audio.addEventListener('loadedmetadata', () => { if (s.pos) audio.currentTime = Math.min(s.pos, (audio.duration || 0) - 1); }, { once: true });
    audio.playbackRate = state.speed;
    updateNowPlayingUI(track);
    updateMediaSession(track);
  } catch (e) { }
}

async function init() {
  await openDB();
  await reloadTracks();
  render();
  await restoreLast();
  const verEl = $('#verLbl'); if (verEl) verEl.textContent = 'v1.0.0';
  setInterval(() => {
    if (state.sleepAt && Date.now() >= state.sleepAt) {
      state.sleepAt = 0; audio.pause(); toast('مؤقت النوم خلص');
      const l = $('#sleepLbl'); if (l) l.textContent = 'مقفول';
    }
  }, 5000);
}

/* ---------------- service worker / update ---------------- */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').then(reg => {
      const showUpdate = (worker) => {
        const btn = $('#updateBtn');
        btn.hidden = false;
        btn.onclick = () => { worker.postMessage({ type: 'SKIP_WAITING' }); };
      };
      if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdate(nw);
        });
      });
      navigator.serviceWorker.addEventListener('controllerchange', () => location.reload());
      reg.update();
    }).catch(() => { });
  });
}

init();
