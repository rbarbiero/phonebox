import { h, api, bridge, cfg, cfgVersion, configMark, configReadSince, localWriteStored, loadConfig, haptic, toast, t, tp, tpv, en, LOCALE, PANEL_HEADERS, PREVIEW, store } from '../main.js';
import { W } from '../registry.js';
import { every } from './helpers.js';

// ---------------------------------------------------------------- this device's apps
// The native bridge supplies launchable apps and WebViewAssetLoader serves their cached icons
// (see PhoneApps.kt), so this widget does not depend on the agent or a network connection.
// Chosen apps are saved in widget.options.selected (synced with the desktop Settings editor when connected,
// with a per-widget localStorage fallback when offline).
const ICON_BASE = '/phoneicons/';

/** Search text without case or accents: "É" finds "e", "ı" and "İ" find "i". */
export const foldName = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i');

const selectionKey = (page, w) => {
  if (PREVIEW) return null;
  const pid = page && page.id != null ? String(page.id) : '';
  const wid = w && w.id != null ? String(w.id) : (w ? `${w.x ?? 0},${w.y ?? 0}` : '');
  return `pb-phoneapps-only:${encodeURIComponent(pid)}:${encodeURIComponent(wid)}`;
};

const cleanIds = (v) => (Array.isArray(v) ? [...new Set(v.filter((id) => typeof id === 'string' && id))] : []);

W.phoneapps = {
  needs: ['tick'],
  create(box, { o, page, w }) {
    box.classList.add('w-apps');
    const confirm = o.confirm === true; // A launcher opens on one tap unless confirmation is enabled.
    const sortLocale = LOCALE || undefined;
    // "Apps to show": names or parts of names, comma-separated. An app is shown when its name contains one of them,
    // in the order they are given, so a small launcher of chosen apps keeps the order the user wrote.
    const only = String(o.only || '').split(',').map((s) => foldName(s.trim())).filter(Boolean);
    const rank = (a) => only.findIndex((part) => foldName(a.name).includes(part));
    const byName = (x, y) => x.name.localeCompare(y.name, sortLocale, { sensitivity: 'base', numeric: true });
    const storeKey = selectionKey(page, w);
    const canSync = () => !PREVIEW && !!page?.id && !!w?.id && !String(w.id).includes(':') && cfgVersion != null;
    const readLocal = () => {
      if (!storeKey) return null;
      const v = store.get(storeKey, null);
      if (v === '*') return '*';
      const ids = cleanIds(v);
      return ids.length ? ids : null;
    };
    const writeLocal = (val) => {
      if (!storeKey) return;
      if (val == null) {
        try { localStorage.removeItem(storeKey); } catch (_) {}
      } else {
        store.set(storeKey, val);
      }
    };
    const fromConfig = cleanIds(o.selected);
    const initialSelected = Array.isArray(o.selected) ? (fromConfig.length ? fromConfig : null) : readLocal();

    // Sequential save queue to sync phone edits with the agent's config without racing on cfgVersion.
    const syncQueue = [];
    let syncing = false;
    const mirrorToCfg = (nextList, clearOnly) => {
      o.selected = nextList;
      if (clearOnly) o.only = '';
      if (PREVIEW || !page?.id || !w?.id) return;
      const saved = (cfg.pages || []).find((p) => p.id === page.id)?.widgets?.find((x) => x.id === w.id);
      if (saved) {
        saved.options = { ...(saved.options || {}), selected: nextList, ...(clearOnly ? { only: '' } : {}) };
        store.set('cfg', cfg);
      }
    };
    const flushSync = async () => {
      if (syncing || !syncQueue.length) return;
      syncing = true;
      try {
        while (syncQueue.length) {
          const item = syncQueue.shift();
          if (!canSync()) {
            writeLocal(selected);
            continue;
          }
          try {
            const mark = configMark();
            const base = '/widget/' + encodeURIComponent(page.id) + '/' + encodeURIComponent(w.id) + '/apps';
            const qs = item.op === 'clear'
              ? '?op=clear&version=' + encodeURIComponent(cfgVersion)
              : '?op=toggle&id=' + encodeURIComponent(item.id) + '&on=' + item.on + '&version=' + encodeURIComponent(cfgVersion);
            const r = await api(base + qs, 'POST', 8000);
            const nextList = Array.isArray(r?.selected) ? r.selected : (Array.isArray(selected) ? selected : []);
            writeLocal(null);
            if (!configReadSince(mark)) {
              mirrorToCfg(nextList, item.op === 'clear');
              localWriteStored(r?.version);
            } else {
              await loadConfig();
            }
          } catch (e) {
            if (e && e.status === 409) {
              syncQueue.length = 0;
              await loadConfig();
            } else {
              // Offline or older agent without /apps endpoint: keep the user's choice locally on this device.
              writeLocal(selected);
            }
          }
        }
      } finally {
        syncing = false;
      }
    };
    const persistChange = (ops) => {
      const nextList = Array.isArray(selected) ? [...selected] : [];
      const cleared = ops.some((x) => x.op === 'clear');
      mirrorToCfg(nextList, cleared);
      if (!canSync()) {
        writeLocal(selected);
        return;
      }
      for (const op of ops) syncQueue.push(op);
      flushSync();
    };

    // allApps: full list from the device (null until ready); apps: currently displayed list (filtered or all when editing)
    let allApps = null, apps = null, selected = initialSelected, editing = false;
    let picked = new Set(), editPinned = new Set(), seededFromOnly = false;
    let raw = '', q = '', busy = null, armed = null, armTimer = 0, destroyed = false, shown = '';
    // id -> { key, el, img, name, fold }: tiles are built once per app and reused, so a search, a tap or a refresh with
    // the same apps changes classes and order only and does not fetch the icons again
    const tiles = new Map();

    const titleText = h('span', 'ap-title-text', o.title || en('Apps'));
    const count = h('span', 'ap-count');
    const editBtn = h('button', 'ap-edit-btn', t('phoneapps.edit'));
    editBtn.type = 'button';
    editBtn.hidden = true;
    editBtn.setAttribute('aria-pressed', 'false');
    const head = h('div', 'w-title', titleText, count, editBtn);

    const editInfo = h('span', 'ap-edit-info');
    const resetBtn = h('button', 'ap-reset-btn', t('phoneapps.showAll'));
    resetBtn.type = 'button';
    const editBar = h('div', 'ap-editbar', editInfo, resetBtn);
    editBar.hidden = true;

    const search = h('input', 'ap-search');
    search.type = 'search';
    search.placeholder = tp('Search apps');
    search.setAttribute('aria-label', tp('Search apps'));
    search.autocomplete = 'off';
    search.spellcheck = false;
    search.hidden = o.search === false;
    search.addEventListener('input', () => {
      q = foldName(search.value.trim());
      box.classList.toggle('has-query', !!q); // a short tile keeps the search box while it filters (style.css)
      render();
    });
    const grid = h('div', 'ap-grid');
    const empty = h('div', 'empty');
    empty.hidden = true;
    box.append(head, editBar, search, grid, empty);

    // An icon is fetched when its tile first scrolls into view: a phone with hundreds of apps loads a screenful at first.
    const seen = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) { seen.unobserve(e.target); loadIcon(e.target); } }),
        { root: grid, rootMargin: '200px' })
      : null;

    // Fetched with the panel header: a widget's iframe must not probe installed apps through image load/error.
    const loadIcon = (el) => {
      const tile = el && el.pbTile;
      if (!tile || tile.icon || destroyed) return;
      tile.icon = true;
      const letter = () => { if (tile.img.parentNode) tile.img.replaceWith(h('span', 'ap-ico ap-letter', (tile.name || '?').slice(0, 1).toUpperCase())); };
      if (!tile.version) { letter(); return; } // the phone could not draw this app's icon
      fetch(`${ICON_BASE}${tile.id}.png?v=${encodeURIComponent(tile.version)}`, { headers: PANEL_HEADERS })
        .then((r) => { if (!r.ok || r.status === 204) throw new Error('App icon unavailable'); return r.blob(); }) // 204: not drawn yet
        .then((blob) => {
          if (destroyed || !tile.img.isConnected) return;
          const url = URL.createObjectURL(blob);
          const done = () => URL.revokeObjectURL(url); // the decoded picture stays on the tile
          tile.img.addEventListener('load', done, { once: true });
          tile.img.addEventListener('error', () => { done(); letter(); }, { once: true });
          tile.img.src = url;
        })
        .catch(letter);
    };

    const disarm = () => { clearTimeout(armTimer); armed = null; mark(); };

    const open = (a) => {
      haptic();
      busy = a.id;
      mark();
      let ok = false;
      try { ok = bridge.launchApp(a.id) === true; } catch (_) { ok = false; }
      if (!ok) toast(tpv('Could not open {name}', { name: a.name }), 'err');
      busy = null;
      mark();
    };

    const updateEditUI = () => {
      box.classList.toggle('is-editing', editing);
      box.classList.toggle('has-picked', editing && picked.size > 0);
      editBtn.classList.toggle('on', editing);
      editBtn.textContent = editing ? t('phoneapps.done') : t('phoneapps.edit');
      editBtn.setAttribute('aria-pressed', editing ? 'true' : 'false');
      editBar.hidden = !editing;
      search.hidden = !editing && o.search === false;
      if (editing) {
        editInfo.textContent = picked.size ? t('phoneapps.selected', { n: picked.size }) : t('phoneapps.pickHint');
        resetBtn.hidden = picked.size === 0;
      }
    };

    const computeApps = () => {
      if (!allApps) return null;
      if (editing) {
        return [...allApps].sort((x, y) => (editPinned.has(x.id) ? 0 : 1) - (editPinned.has(y.id) ? 0 : 1) || byName(x, y));
      }
      if (Array.isArray(selected) && selected.length) {
        const allow = new Set(selected);
        return allApps.filter((a) => allow.has(a.id)).sort(byName);
      }
      if (selected !== '*' && only.length) {
        return allApps.filter((a) => rank(a) >= 0).sort((x, y) => rank(x) - rank(y) || byName(x, y));
      }
      return [...allApps].sort(byName);
    };

    const setEditing = (next) => {
      if (editing === next) return;
      haptic();
      disarm();
      editing = next;
      seededFromOnly = false;
      if (editing) {
        if (Array.isArray(selected)) picked = new Set(selected);
        else if (selected !== '*' && only.length && allApps) {
          picked = new Set(allApps.filter((a) => rank(a) >= 0).map((a) => a.id));
          seededFromOnly = picked.size > 0;
        } else picked = new Set();
        editPinned = new Set(picked);
      } else {
        editPinned = new Set();
      }
      if (q) {
        q = '';
        search.value = '';
        box.classList.remove('has-query');
      }
      updateEditUI();
      apps = computeApps();
      if (apps) build();
      render();
    };

    editBtn.addEventListener('click', () => setEditing(!editing));
    resetBtn.addEventListener('click', () => {
      haptic();
      picked.clear();
      seededFromOnly = false;
      selected = only.length ? '*' : null;
      persistChange([{ op: 'clear' }]);
      updateEditUI();
      mark();
    });

    const tile = (a) => {
      const check = h('span', 'ap-check');
      check.setAttribute('aria-hidden', 'true');
      const img = h('img', 'ap-ico');
      img.alt = '';
      img.decoding = 'async';
      const name = h('span', 'ap-name', a.name);
      const el = h('button', 'ap-tile', check, img, name);
      el.type = 'button';
      el.title = a.name;
      const entry = { id: a.id, name: a.name, version: a.iconVersion == null ? '' : String(a.iconVersion), img, el, label: name,
        fold: foldName(a.name), key: JSON.stringify([a.name, a.iconVersion ?? '']), icon: false };
      el.pbTile = entry;
      el.addEventListener('click', () => {
        if (editing) {
          haptic();
          const wasOn = picked.has(a.id);
          if (wasOn) picked.delete(a.id);
          else picked.add(a.id);
          const ops = [];
          if (seededFromOnly) {
            seededFromOnly = false;
            for (const id of picked) ops.push({ op: 'toggle', id, on: true });
            if (!ops.length) ops.push({ op: 'clear' });
          } else if (!picked.size && only.length) {
            ops.push({ op: 'clear' });
          } else {
            ops.push({ op: 'toggle', id: a.id, on: !wasOn });
          }
          selected = picked.size ? [...picked] : (only.length ? '*' : null);
          persistChange(ops);
          updateEditUI();
          mark();
          return;
        }
        if (!confirm || armed === a.id) { clearTimeout(armTimer); armed = null; open(a); return; }
        haptic();
        armed = a.id;
        clearTimeout(armTimer);
        armTimer = setTimeout(disarm, 4000);
        mark();
      });
      return entry;
    };

    // Armed, busy and edit selection are shown on the tiles in place, so the focused tile keeps its focus.
    const mark = () => {
      for (const e of tiles.values()) {
        const isArmed = !editing && armed === e.id;
        const isPicked = editing && picked.has(e.id);
        e.el.classList.toggle('armed', isArmed);
        e.el.classList.toggle('busy', !editing && busy === e.id);
        e.el.classList.toggle('is-picked', isPicked);
        if (editing) e.el.setAttribute('aria-pressed', isPicked ? 'true' : 'false');
        else e.el.removeAttribute('aria-pressed');
        e.label.textContent = isArmed ? tp('Tap again to open') : e.name;
      }
    };

    const available = () => !!(bridge && bridge.phoneApps && bridge.launchApp);

    // false when the list could not be read, so every() tries again soon
    const load = () => {
      if (!available()) return true;
      try {
        const text = bridge.phoneApps();
        if (text === raw) return allApps !== null;
        raw = text;
        const list = JSON.parse(text || 'null');
        if (!Array.isArray(list)) return false; // still reading; a "phoneapps" event follows
        allApps = list.filter((a) => a && typeof a.id === 'string' && a.id)
          .map((a) => ({ id: a.id, name: String(a.name || a.id), iconVersion: a.iconVersion }));
        apps = computeApps();
        build();
        return true;
      } catch (_) {
        return false;
      }
    };

    // Reuse the tiles whose name and icon did not change; drop the others with their icons.
    const build = () => {
      const next = new Map(), added = [];
      for (const a of apps) {
        const old = tiles.get(a.id);
        const key = JSON.stringify([a.name, a.iconVersion ?? '']);
        if (old && old.key === key) { next.set(a.id, old); continue; }
        if (old && seen) seen.unobserve(old.el);
        const entry = tile(a);
        next.set(a.id, entry);
        added.push(entry.el);
      }
      for (const [id, old] of tiles) if (!next.has(id) && seen) seen.unobserve(old.el);
      tiles.clear();
      next.forEach((v, k) => tiles.set(k, v));
      if (armed && !tiles.has(armed)) { clearTimeout(armTimer); armed = null; }
      grid.replaceChildren(...[...tiles.values()].map((e) => e.el));
      // after the tiles are in the grid: without an observer an icon (or its letter) goes in at once and needs its tile
      for (const el of added) if (seen) seen.observe(el); else loadIcon(el);
      shown = '';
      mark();
    };

    const message = (text) => {
      grid.hidden = true;
      empty.hidden = false;
      empty.textContent = text;
    };

    const render = () => {
      const canEdit = available() && !PREVIEW && Array.isArray(allApps) && allApps.length > 0;
      editBtn.hidden = !canEdit;
      if (!canEdit && editing) { setEditing(false); return; }
      if (!available()) {
        count.textContent = '';
        // No bridge at all: a browser. A bridge without the two calls: an app from before this widget.
        return message(bridge ? t('phoneapps.updateApp') : t('phoneapps.needsApp'));
      }
      if (!apps) { count.textContent = ''; return message(tp('Loading…')); }
      if (!apps.length) { count.textContent = ''; return message(tp('No apps found')); }
      const selKey = Array.isArray(selected) ? selected.join(',') : selected;
      const state = JSON.stringify([raw.length, q, editing, selKey]);
      if (state === shown) return;
      shown = state;
      let n = 0;
      for (const e of tiles.values()) {
        const match = !q || e.fold.includes(q);
        e.el.hidden = !match;
        if (match) n++;
      }
      count.textContent = ` ${q ? n + '/' : ''}${apps.length}`;
      if (!n) return message(tpv('No apps match "{q}"', { q: search.value.trim() }));
      grid.hidden = false;
      empty.hidden = true;
    };

    const changed = () => { if (!destroyed && load()) render(); };
    window.addEventListener('phoneapps', changed);
    // Ask again now and then: the phone reads the list again when it is old, and when apps are installed or removed.
    const tick = every(10 * 60_000, () => { const ok = load(); render(); return ok; }, 3000);
    tick();
    render();
    return {
      update: () => { if (!destroyed) { tick(); render(); } },
      destroy: () => {
        destroyed = true;
        clearTimeout(armTimer);
        window.removeEventListener('phoneapps', changed);
        if (seen) seen.disconnect();
      },
    };
  },
};
