// ==UserScript==
// @name         YouTube Playlist Video Length Sorter
// @namespace    https://github.com/f1amy/yt-playlist-length-sort
// @homepageURL  https://github.com/f1amy/yt-playlist-length-sort
// @version      2.4.0
// @description  Sort videos on YouTube playlist page by duration ASC or DESC
// @author       F1amy
// @downloadURL  https://raw.githubusercontent.com/f1amy/yt-playlist-length-sort/main/ytPlaylistDurationSort.user.js
// @updateURL    https://raw.githubusercontent.com/f1amy/yt-playlist-length-sort/main/ytPlaylistDurationSort.user.js
// @match        https://*.youtube.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=youtube.com
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// ==/UserScript==

(function() {
    'use strict';

    const VERSION = '2.4.0';

    // ===== CONFIG =====
    const SAVE_SENT_MS  = 3000;  // a drop that moved a video makes YouTube send a save request within this
    const SAVE_REPLY_MS = 30000; // longest wait for YouTube's answer to that request before the sort stops
    const SAVE_SLOW_MS  = 5000;  // after this long, show "YouTube is slow to save" while still waiting
    const SETTLE_MS     = 2500; // fallback when the save requests can't be watched: fixed wait after each drag
    const EXTRA_WAIT_MS = 4000; // …and if the video hasn't moved by then, keep checking this long before calling it a miss
    const LOAD_TIMEOUT_MS = 10000; // loading: give up if a page of videos takes longer than this to arrive
    const MAX_MOVES     = 5000; // safety cap
    const MAX_MISSES    = 3;    // smart-mode misses in a row before handing over to reliable mode
    const STALL_LIMIT   = 6;    // smart mode also hands over if the sorted run stops growing this many passes in a row
    // ==================

    // With @grant GM_*, the script runs in a sandbox where `window` is a wrapper, not the
    // real page Window (passing it as a MouseEvent `view` throws). unsafeWindow is the real one.
    const REAL_WIN = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || document.defaultView || window;

    const gmGet = (k, d) => { try { return typeof GM_getValue === 'function' ? GM_getValue(k, d) : d; } catch (e) { return d; } };
    const gmSet = (k, v) => { try { if (typeof GM_setValue === 'function') GM_setValue(k, v); } catch (e) { /* storage unavailable */ } };

    // Debug mode = verbose per-move console output. The run log itself is ALWAYS recorded
    // (locally, video IDs anonymised) so a surprise fallback can be inspected afterwards.
    let DEBUG = !!gmGet('debug', false);
    let running = false;
    let cancelRequested = false;
    let lastLog = null;

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    // -------- non-blocking toast --------
    function toast(msg, ms = 3500) {
        let t = document.getElementById('__ytSortToast');
        if (!t) {
            t = document.createElement('div');
            t.id = '__ytSortToast';
            t.style.cssText =
                'position:fixed;z-index:99999;left:50%;bottom:24px;transform:translateX(-50%);' +
                'background:#202020;color:#fff;padding:10px 16px;border-radius:8px;' +
                'font:14px/1.4 Roboto,Arial,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.45);' +
                'max-width:80vw;text-align:center;opacity:0;transition:opacity .2s;pointer-events:none;';
            document.body.appendChild(t);
        }
        t.textContent = msg;
        t.style.opacity = '1';
        clearTimeout(t.__hide);
        t.__hide = setTimeout(() => { t.style.opacity = '0'; }, ms);
    }

    // -------- reading the playlist --------
    // First section = the playlist (excludes "recommended"). Both the classic and the newer layout's section.
    const SEC = ':is(ytd-item-section-renderer, yt-item-section-renderer):first-of-type';
    // After a save YouTube redraws the list and keeps the rows it no longer needs as [hidden]
    // spares at the end for a while: they're not part of the playlist and must never be counted.
    const rowEls = () => [...document.querySelectorAll(`${SEC} ytd-playlist-video-renderer:not([hidden])`)];

    // Stable identity that survives YouTube re-rendering the rows after each save.
    // Duplicates (same video added twice) are harmless: identical duration, interchangeable.
    const videoId = (row) => {
        const a = row.querySelector('a#thumbnail[href*="watch"], a[href*="watch?v="], a[href*="/shorts/"]');
        if (!a) return null;
        const m = a.href.match(/[?&]v=([^&]+)/) || a.href.match(/\/shorts\/([^/?&]+)/);
        return m ? m[1] : null;
    };

    // Prefer the duration in the row's data: YouTube only draws the duration label once a row has
    // been on screen, so rows loaded from the 2nd page on have no label yet. The data can't be
    // reached from a userscript manager that isolates scripts from the page; then the label is read
    // (see renderDurations).
    const dataSeconds = (row) => {
        try {
            const d = (row.polymerController || row).data;
            const s = d && Number(d.lengthSeconds);
            return s > 0 ? s : null;
        } catch (e) { return null; }
    };

    const readSeconds = (row) => {
        const fromData = dataSeconds(row);
        if (fromData != null) return fromData;
        let txt = '';
        for (const sel of ['ytd-thumbnail-overlay-time-status-renderer #text', '.badge-shape-wiz__text', 'badge-shape div', 'ytd-thumbnail #text']) {
            const el = row.querySelector(sel);
            if (el && /\d+:\d{2}/.test(el.textContent)) { txt = el.textContent.trim(); break; }
        }
        if (!txt) { const m = row.textContent.match(/\b(?:\d+:)?\d{1,2}:\d{2}\b/); if (m) txt = m[0]; }
        if (!txt) return null; // Shorts / upcoming / live → no real duration
        return txt.split(':').reverse().reduce((a, p, i) => a + Number(p) * 60 ** i, 0);
    };

    // A video's duration never changes, but its row is rebuilt after every save in a multi-page
    // playlist (see reloadAfterSave), label not drawn again: so remember each one once read.
    const knownSecs = new Map();
    const secondsOf = (row, id) => {
        let s = readSeconds(row);
        if (s == null && id) s = knownSecs.get(id) ?? null;
        else if (s != null && id) knownSecs.set(id, s);
        return s;
    };

    // Pair every row with ITS OWN handle so indexes can never cross between two lists.
    const getEntries = () => rowEls().map(row => { const id = videoId(row); return { row, handle: row.querySelector('yt-icon#reorder'), id, secs: secondsOf(row, id) }; });

    // Rows whose duration can't be read yet: scroll each into view so YouTube draws its label.
    // Rows that never get one (Shorts / live / upcoming) are given up on after a short wait.
    async function renderDurations() {
        const missing = rowEls().filter(r => secondsOf(r, videoId(r)) == null);
        for (const row of missing) {
            if (cancelRequested) break;
            if (secondsOf(row, videoId(row)) != null) continue; // drawn while scrolling to an earlier one
            row.scrollIntoView({ block: 'center' });
            await waitUntil(() => secondsOf(row, videoId(row)) != null, 400);
        }
        document.scrollingElement.scrollTop = 0;
        await sleep(150);
        return missing.length;
    }

    // All planning, targeting and verification happens in THIS numbering (rows that have a
    // handle), so an unmovable row sitting in between can't make a good move look bad.
    const movable = () => getEntries().filter(e => e.handle);
    const movableIds = () => movable().map(e => e.id);

    // Where a video sits in a list of ids: index, -1 = gone, null = can't tell (no id / duplicate).
    const posOf = (ids, id) => {
        if (!id) return null;
        const a = ids.indexOf(id);
        if (a === -1) return -1;
        return ids.indexOf(id, a + 1) === -1 ? a : null;
    };

    // YouTube loads a playlist in pages of 100. While more pages exist, the list ends with a
    // continuation item (a spinner) that fetches the next page once it scrolls into view.
    // Keep revealing it until it's gone — a playlist that fits one page needs no waiting.
    // (yt-continuation-item-view-model is the newer layout YouTube shows on some playlists.)
    // Returns true if there was more than one page to load (see reloadAfterSave).
    const continuation = () => document.querySelector(`${SEC} :is(ytd-continuation-item-renderer, yt-continuation-item-view-model)`);
    async function loadAll(quiet = false) {
        let n = rowEls().length;
        const multiPage = !!continuation();
        while (continuation() && !cancelRequested) {
            if (!quiet) {
                console.log(`[yt-sort]   ${n} loaded…`);
                toast(`Loading videos… ${n} so far (don't touch the page)`, 2500);
            }
            continuation().scrollIntoView({ block: 'end' });
            const t0 = Date.now();
            while (continuation() && rowEls().length === n && Date.now() - t0 < LOAD_TIMEOUT_MS) await sleep(150);
            if (rowEls().length === n && continuation()) {
                console.warn(`[yt-sort] The next page of videos didn't load within ${LOAD_TIMEOUT_MS / 1000}s — sorting the ${n} loaded so far.`);
                break;
            }
            n = rowEls().length;
        }
        document.scrollingElement.scrollTop = 0;
        await sleep(150);
        return multiPage;
    }

    // Since Dec 2026 the reply to every save carries a fresh copy of the playlist's FIRST page, and
    // YouTube redraws the list from it (in one go, ~0.3 s after the reply): a playlist longer than
    // one page is cut back to 100 rows plus a continuation, the rest kept only as hidden spares.
    // Without reloading, every later drag only sees — and only sorts — the first 100 videos. So in
    // a multi-page playlist, wait for that redraw, then load the remaining pages again. If no redraw
    // shows up within REDRAW_WAIT_MS (YouTube stopped doing it), the list is used as it is.
    const REDRAW_WAIT_MS = 5000;
    const PAGE_SIZE = 100;
    async function reloadAfterSave(expectedRows) {
        for (let attempt = 0; attempt < 3 && !cancelRequested; attempt++) {
            if (!await waitUntil(() => !!continuation(), REDRAW_WAIT_MS)) return;
            await loadAll(true);
            if (rowEls().length >= expectedRows && !continuation()) return;
        }
        if (!cancelRequested) console.warn(`[yt-sort] Couldn't reload the whole playlist after a save: ${rowEls().length} of ${expectedRows} rows loaded.`);
    }

    // -------- watching YouTube's save requests --------
    // Every drop makes YouTube send one edit_playlist request; its reply (~1 s) means the move is
    // saved. Waiting for that reply instead of a fixed delay is what makes a drag fast. In a
    // playlist that fits one page the page is ready for the next drag right away; a longer one is
    // redrawn from its first page and has to be reloaded first (see reloadAfterSave).
    // If fetch can't be wrapped from here (e.g. another userscript manager's sandbox), no request
    // is ever seen and the script falls back to the fixed SETTLE_MS wait.
    const saves = { count: 0, results: [], working: null, restore: null };
    function watchSaves() {
        saves.working = null; // re-learned every run: true once a request is seen, false = use the timer
        if (saves.restore) return;
        try {
            const orig = REAL_WIN.fetch;
            if (typeof orig !== 'function') return;
            const wrapped = function (input) {
                const p = orig.apply(REAL_WIN, arguments);
                try {
                    const url = typeof input === 'string' ? input : (input && input.url) || '';
                    if (url.includes('/youtubei/v1/browse/edit_playlist')) {
                        const n = ++saves.count;
                        p.then(r => r.clone().json().then(j => r.ok && !!j && j.status === 'STATUS_SUCCEEDED'))
                         .catch(() => false)
                         .then(ok => { saves.results[n] = ok; });
                    }
                } catch (e) { /* never break YouTube's own request */ }
                return p;
            };
            REAL_WIN.fetch = wrapped;
            saves.restore = () => { if (REAL_WIN.fetch === wrapped) REAL_WIN.fetch = orig; saves.restore = null; };
        } catch (e) { /* can't wrap — the timer fallback is used */ }
    }

    // Polls `cond` until it's true (→ true) or `ms` pass / the sort is stopped (→ false).
    async function waitUntil(cond, ms) {
        const t0 = Date.now();
        while (!cond()) {
            if (Date.now() - t0 >= ms || cancelRequested) return false;
            await sleep(50);
        }
        return true;
    }

    // -------- keeping the real mouse out of a drag --------
    // YouTube's drag follows EVERY mousemove on the page, real ones included — and Chrome sends one
    // by itself whenever the page scrolls under a resting cursor. One of those during a drag moves
    // the floating row to the real pointer and the video lands in the wrong place. So while a drag
    // is in progress, real (trusted) mouse / wheel / blur events are swallowed before YouTube sees
    // them. The script's own events are untrusted and pass through.
    const REAL_INPUT = ['mousemove', 'mousedown', 'mouseup', 'click', 'pointermove', 'pointerdown', 'pointerup', 'wheel', 'blur'];
    let dragging = false;
    const swallowRealInput = (e) => {
        if (!dragging || !e.isTrusted) return;
        e.stopImmediatePropagation();
        if (e.cancelable) e.preventDefault();
    };
    const guardRealInput = (on) => {
        for (const type of REAL_INPUT) {
            if (on) REAL_WIN.addEventListener(type, swallowRealInput, { capture: true, passive: false });
            else REAL_WIN.removeEventListener(type, swallowRealInput, { capture: true });
        }
    };

    // -------- longest already-sorted subsequence --------
    // Returns a boolean[] marking the rows that are ALREADY in the wanted order
    // and therefore should NOT move (asc => longest non-decreasing by seconds,
    // desc => longest non-increasing). O(n log n) patience sorting with parent
    // links. It picks a MAXIMUM-length run, which guarantees every unmarked row
    // genuinely has to move — so the number of drags is the true minimum.
    function longestSortedKeepers(keys, order) {
        const vals = order === 'asc' ? keys : keys.map(v => -v); // reduce both cases to "non-decreasing"
        const n = vals.length;
        const keep = new Array(n).fill(false);
        if (!n) return keep;

        const tailIdx = []; // tailIdx[p] = row index of the current tail of pile p
        const tailVal = []; // its value
        const prev = new Array(n).fill(-1);

        for (let i = 0; i < n; i++) {
            const x = vals[i];
            // upper bound: first pile whose tail is STRICTLY greater than x
            let lo = 0, hi = tailVal.length;
            while (lo < hi) { const m = (lo + hi) >> 1; if (tailVal[m] > x) hi = m; else lo = m + 1; }
            prev[i] = lo > 0 ? tailIdx[lo - 1] : -1;
            tailIdx[lo] = i;
            tailVal[lo] = x;
        }

        let k = tailIdx[tailIdx.length - 1];
        while (k !== -1) { keep[k] = true; k = prev[k]; }
        return keep;
    }

    // -------- plan ONE minimal move (pure: keys in, indexes out) --------
    // Takes the first video outside the kept run and works out where it must end up:
    // right before the first kept video that has to follow it, or right after the last
    // kept video when nothing has to follow it. Inserting it there grows the kept run by
    // exactly 1, so the whole sort takes (N - initially kept) drags — the minimum.
    // Returns `f`, the index the video must END at (numbered in the CURRENT list).
    function planMove(keys, order) {
        const n = keys.length;
        const keep = longestSortedKeepers(keys, order);
        let kept = 0;
        for (const k of keep) if (k) kept++;
        if (kept === n) return { done: true, kept, n };

        const i = keep.indexOf(false);
        const kx = keys[i];
        const mustFollow = (a, b) => order === 'asc' ? a > b : a < b; // must key `a` come after key `b`?

        let nb = -1, where = 'before';
        for (let u = 0; u < n; u++) if (keep[u] && mustFollow(keys[u], kx)) { nb = u; break; }
        if (nb === -1) { nb = keep.lastIndexOf(true); where = 'after'; }

        const f = where === 'before' ? (nb > i ? nb - 1 : nb)
                                     : (nb > i ? nb : nb + 1);
        return { done: false, kept, n, i, nb, where, f, dir: f > i ? 'down' : 'up' };
    }

    // -------- drag simulation --------
    // YouTube's reorder is Closure's goog.fx.DragListGroup, driven only by mousedown /
    // mousemove / mouseup (checked in Chrome, Oct 2026):
    //   • the drag STARTS on the first mousemove more than 2 px from the press point. At that
    //     moment YouTube caches every row's position, and if the pointer is below the dragged
    //     row it adds (pointer Y − row bottom) to the floating copy of the row;
    //   • after that the copy follows the pointer 1:1 in page coordinates (scrolling included),
    //     and on every mousemove the video is moved live in front of the first other row whose
    //     bottom (measured with the dragged row taken out) is below the copy's centre;
    //   • mouseup saves wherever the video sits at that moment.
    // So: press, scroll the target into view, start the drag with a 3 px move AT THE DRAGGED
    // ROW'S CURRENT SPOT (even off-screen — that keeps the offset at 0 and caches positions
    // after the page header has collapsed from scrolling), then move onto the handle of the row
    // at index f and release. The video lands at index f, moving either up or down.
    let VIEW;
    try { new MouseEvent('t', { view: REAL_WIN }); VIEW = REAL_WIN; } catch (e) { VIEW = undefined; }
    const fire = (type, el, x, y) => {
        const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1 };
        if (VIEW) init.view = VIEW;
        el.dispatchEvent(new MouseEvent(type, init));
    };
    const cx = (el) => { const r = el.getBoundingClientRect(); return Math.floor((r.left + r.right) / 2); };
    const cy = (el) => { const r = el.getBoundingClientRect(); return Math.floor((r.top + r.bottom) / 2); };
    const vh = () => REAL_WIN.innerHeight || document.documentElement.clientHeight || 800;

    // Drags entry `x` (planned at index xi) onto the slot of entry `target` (planned at index f).
    // Records where the video was before the hover, after the hover and right after the release.
    async function dragTo(x, target, xi, f, live) {
        const h = x.handle, th = target.handle;
        const px = cx(h), py = cy(h);
        dragging = true; // swallow the real mouse until the release (see guardRealInput)
        try {
            fire('mousedown', h, px, py);

            const r = target.row.getBoundingClientRect();
            document.scrollingElement.scrollTop += (r.top + r.bottom) / 2 - vh() / 2;
            await sleep(150); // let the header collapse / expand before measuring

            // The list changed since the plan was made: let go without moving (the drag never
            // starts, nothing is saved) and let the caller plan again.
            const ids = movableIds();
            live.before = posOf(ids, x.id);
            const tAt = posOf(ids, target.id);
            if ((live.before != null && live.before !== xi) || (tAt != null && tAt !== f)) {
                fire('mouseup', h, px, py);
                live.aborted = true;
                return;
            }
            fire('mousemove', h, cx(h), cy(h) + 3);
            const tx = cx(th), ty = cy(th);
            fire('mousemove', th, tx, ty);
            live.afterHover = posOf(movableIds(), x.id);
            fire('mouseup', th, tx, ty);
            live.afterRelease = posOf(movableIds(), x.id);
        } finally {
            dragging = false;
        }
    }

    // Wait until the drag is saved. `savesBefore` = saves.count before the drag; `moved` = whether
    // the video left its slot during the drag (if it didn't, YouTube sends nothing to wait for).
    // `save` in the result: 'ok' | 'failed' (YouTube said no) | 'no-reply' (no answer within
    // SAVE_REPLY_MS) | 'timer' (requests can't be watched here) | 'none' (nothing to save).
    async function waitForSave(savesBefore, moved, xId, fromIdx) {
        const t0 = Date.now();
        const done = (save, ids = movableIds()) => ({ ids, waitedMs: Date.now() - t0, save });
        if (!moved) { await sleep(300); return done('none'); }

        if (saves.working !== false) {
            // 1) Was the save request sent? If none has ever been seen, fetch can't be watched from
            //    here: use the timer from now on.
            const sent = await waitUntil(() => saves.count > savesBefore, SAVE_SENT_MS);
            if (sent) {
                saves.working = true;
                // 2) Wait for YouTube's answer, however slow — the next drag mustn't start before it.
                const n = savesBefore + 1, answered = () => saves.results[n] !== undefined;
                if (!await waitUntil(answered, SAVE_SLOW_MS) && !cancelRequested) {
                    toast('YouTube is slow to save — waiting…', SAVE_REPLY_MS);
                    await waitUntil(answered, SAVE_REPLY_MS - SAVE_SLOW_MS);
                }
                if (!answered()) return done(cancelRequested ? 'unconfirmed' : 'no-reply');
                await listQuiet(); // YouTube may still touch the list right after the reply
                return done(saves.results[n] ? 'ok' : 'failed');
            }
            if (!saves.working && !cancelRequested) {
                saves.working = false;
                console.warn('[yt-sort] Can\'t see YouTube\'s save requests here — using a fixed wait per drag (slower).');
            }
        }
        const s = await settle(xId, fromIdx);
        return done('timer', s.ids);
    }

    // Resolves once the playlist's rows have gone `quietMs` without being added/removed/reordered
    // (or after `maxMs`, whichever comes first).
    function listQuiet(quietMs = 200, maxMs = 2000) {
        const row = rowEls()[0];
        if (!row) return sleep(quietMs);
        return new Promise(resolve => {
            let quiet = null;
            const done = () => { mo.disconnect(); clearTimeout(quiet); clearTimeout(cap); resolve(); };
            const mo = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(done, quietMs); });
            mo.observe(row.parentNode, { childList: true });
            quiet = setTimeout(done, quietMs);
            const cap = setTimeout(done, maxMs);
        });
    }

    // Timer fallback: wait for YouTube to save + re-render. If the video still hasn't moved after
    // SETTLE_MS, keep checking a little longer rather than counting a slow save as a miss.
    async function settle(xId, fromIdx) {
        const t0 = Date.now();
        await sleep(SETTLE_MS);
        let ids = movableIds();
        while (posOf(ids, xId) === fromIdx && Date.now() - t0 < SETTLE_MS + EXTRA_WAIT_MS && !cancelRequested) {
            await sleep(250);
            ids = movableIds();
        }
        return { ids, waitedMs: Date.now() - t0 };
    }

    // -------- run log --------
    function describeMove(m) {
        const r = m.result || {};
        const d = r.delta == null ? '' : ` (Δ${r.delta > 0 ? '+' : ''}${r.delta})`;
        const verdict = r.aborted ? 'aborted (list changed, re-planning)' : r.ok === true ? '✓' : r.ok === false ? `✗${d}` : '?';
        const side = m.where ? ` ${m.where} ${m.nb.label}` : '';
        return `#${m.n} ${m.mode} ${m.dir.toUpperCase()}${side} · ${m.x.label} ${m.x.i}→${m.f}` +
               ` · live ${m.live.before}→${m.live.afterHover}→${m.live.afterRelease}` +
               ` · landed ${r.idx} ${verdict} · save ${r.save} ${r.waitedMs}ms`;
    }

    function summarizeMoves(moves) {
        const groups = {};
        for (const m of moves) {
            const key = `${m.mode} ${m.dir}`;
            const g = groups[key] || (groups[key] = { moves: 0, landed: 0, missed: 0, unknown: 0, misses: {} });
            g.moves++;
            const r = m.result || {};
            if (r.ok === true) g.landed++;
            else if (r.ok === false) {
                const d = r.delta == null ? '?' : (r.delta > 0 ? '+' : '') + r.delta;
                g.misses[d] = (g.misses[d] || 0) + 1;
                g.missed++;
            } else g.unknown++;
        }
        for (const g of Object.values(groups)) {
            g.misses = Object.entries(g.misses).map(([d, c]) => `Δ${d}×${c}`).join(', ') || '—';
        }
        return groups;
    }

    // Video IDs are replaced by short labels (v1, v2, …) so the log can be shared as-is.
    function createRunLog(meta) {
        const t0 = Date.now();
        const labels = new Map();
        const label = (id) => {
            if (!id) return null;
            if (!labels.has(id)) labels.set(id, 'v' + (labels.size + 1));
            return labels.get(id);
        };
        let ytClient = null;
        try { ytClient = (REAL_WIN.ytcfg && REAL_WIN.ytcfg.get && REAL_WIN.ytcfg.get('INNERTUBE_CLIENT_VERSION')) || null; } catch (e) { /* not reachable */ }
        const log = {
            script: VERSION,
            startedAt: new Date(t0).toISOString(),
            env: {
                userAgent: navigator.userAgent,
                viewport: `${REAL_WIN.innerWidth}x${REAL_WIN.innerHeight}`,
                dpr: REAL_WIN.devicePixelRatio,
                ytClient,
            },
            ...meta,
            events: [],
            moves: [],
            outcome: null,
            summary: null,
        };
        let unsaved = 0;
        const save = () => { unsaved = 0; gmSet('lastLog', JSON.stringify(log)); };
        lastLog = log;
        return {
            label,
            ms: () => Date.now() - t0,
            event(type, data = {}) {
                log.events.push({ t: Date.now() - t0, type, ...data });
                if (DEBUG) console.log(`[yt-sort][debug] ${type}`, data);
                save();
            },
            move(m) {
                log.moves.push(m);
                if (DEBUG) console.log('[yt-sort][debug] ' + describeMove(m), m);
                if (++unsaved >= 5) save();
            },
            finish(result, extra = {}) {
                log.outcome = { result, at: Date.now() - t0, ...extra };
                log.summary = summarizeMoves(log.moves);
                save();
                const misses = log.moves.filter(m => m.result && m.result.ok === false).length;
                console.log(`[yt-sort] Run log: ${log.moves.length} drag(s), ${misses} missed landing(s). ` +
                            'Menu → "Download last sort log" to save it.');
                if (DEBUG || misses) console.table(log.summary);
            },
        };
    }

    function downloadLastLog() {
        let text = null;
        if (lastLog) text = JSON.stringify(lastLog, null, 2);
        else {
            const raw = gmGet('lastLog', null);
            if (raw) { try { text = JSON.stringify(JSON.parse(raw), null, 2); } catch (e) { text = raw; } }
        }
        if (!text) { toast('No sort log yet — run a [save] sort first.'); return; }
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `yt-sort-log-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    // -------- menu --------
    function stopSort() {
        if (!running) { toast('No sort is running.'); return; }
        cancelRequested = true;
        console.log('[yt-sort] Stopping after current move…');
        toast('Stopping after the current move…', 3000);
    }
    try { REAL_WIN.__stopSort = stopSort; REAL_WIN.__ytSortLog = () => lastLog; } catch (e) { /* console helpers unavailable */ }

    // YouTube is a single-page app: going Home → Watch Later doesn't load a new page, so a script
    // matched only on /playlist* never runs. The script therefore runs on every YouTube page and
    // shows its menu only while a playlist is open, updating it on each in-app navigation.
    const MENU = [
        ['Sort videos by length ASC [save]',  () => { exclusive(() => sortAndSave('asc')); }],
        ['Sort videos by length DESC [save]', () => { exclusive(() => sortAndSave('desc')); }],
        ['Sort videos by length ASC [temp]',  () => { exclusive(() => sortTemporary('asc')); }],
        ['Sort videos by length DESC [temp]', () => { exclusive(() => sortTemporary('desc')); }],
        ['Stop sorting', stopSort],
        ['Toggle debug logging', () => {
            DEBUG = !DEBUG;
            gmSet('debug', DEBUG);
            toast(`Debug logging ${DEBUG ? 'ON — per-move details go to the console (F12)' : 'OFF'}`);
        }],
        ['Download last sort log', downloadLastLog],
    ];
    const canUnregister = typeof GM_unregisterMenuCommand === 'function';
    const onPlaylist = () => location.pathname === '/playlist';
    let menuIds = null;
    function updateMenu() {
        if (onPlaylist() && !menuIds) {
            menuIds = MENU.map(([name, fn]) => GM_registerMenuCommand(name, fn));
        } else if (!onPlaylist() && menuIds && canUnregister) {
            menuIds.forEach(id => GM_unregisterMenuCommand(id));
            menuIds = null;
        }
    }
    updateMenu();
    document.addEventListener('yt-navigate-finish', updateMenu);
    // Leaving the playlist mid-sort: stop after the current drag instead of working on a page that's gone.
    document.addEventListener('yt-navigate-start', () => { if (running) cancelRequested = true; });

    async function exclusive(fn) {
        if (running) { toast('A sort is already running — use "Stop sorting" first.', 4000); return; }
        running = true;
        cancelRequested = false;
        try { await fn(); }
        finally { running = false; }
    }

    // -------- [temp]: reorder the page only, nothing is saved --------
    async function sortTemporary(order) {
        await loadAll();
        await renderDurations();
        const rows = rowEls();
        if (!rows.length) { console.warn('[yt-sort] No videos found. Are you on the playlist page?'); toast('No videos found — are you on a playlist page?', 5000); return; }

        const data = rows.map(el => ({ el, secs: secondsOf(el, videoId(el)) }));
        const withDur = data.filter(d => d.secs != null);
        const noDur   = data.filter(d => d.secs == null); // shorts/live/unknown go to the end
        withDur.sort((a, b) => order === 'asc' ? a.secs - b.secs : b.secs - a.secs);

        const container = rows[0].parentNode;
        [...withDur, ...noDur].forEach(d => container.appendChild(d.el)); // in-place, keeps nodes attached

        console.log(`[yt-sort] Done. Sorted ${withDur.length} videos (${order}). ${noDur.length} had no duration.`);
        toast(`Sorted ${withDur.length} videos (${order}). View-only — refresh the page to undo.`, 5000);
    }

    // -------- [save]: drag every video into place so YouTube saves the order --------
    async function sortAndSave(order) {
        const ORDER = order; // 'asc' = shortest first, 'desc' = longest first
        const rec = createRunLog({ order: ORDER, config: { SAVE_SENT_MS, SAVE_REPLY_MS, SETTLE_MS, EXTRA_WAIT_MS, MAX_MISSES, STALL_LIMIT } });

        // Sort key per row. Rows with no duration get pushed to the end in both orders.
        const keyOf = (secs) => secs == null ? (ORDER === 'asc' ? Infinity : -Infinity) : secs;

        // One drag of `X` to index `f` of `cur`, then wait for the save and check where it landed.
        async function move(n, mode, cur, X, xi, f, extra = {}) {
            const m = {
                n, mode, t: rec.ms(), rows: cur.length,
                dir: f > xi ? 'down' : 'up', f,
                x: { label: rec.label(X.id), secs: X.secs, i: xi },
                target: { label: rec.label(cur[f].id), idx: f },
                ...extra,
                live: {},
            };
            const savesBefore = saves.count;
            const rowsBefore = rowEls().length;
            await dragTo(X, cur[f], xi, f, m.live);
            if (m.live.aborted) {
                await listQuiet();
                m.result = { idx: posOf(movableIds(), X.id), ok: null, aborted: true, save: 'none' };
                return m;
            }
            let s = await waitForSave(savesBefore, m.live.afterRelease !== xi, X.id, xi);
            // (A continuation showing up here means the list WAS redrawn, whatever multiPage says.)
            if ((multiPage || continuation()) && (s.save === 'ok' || s.save === 'timer')) {
                const t0 = Date.now();
                await reloadAfterSave(rowsBefore);
                s = { ...s, ids: movableIds(), reloadMs: Date.now() - t0 };
            }
            const idx = posOf(s.ids, X.id);
            const known = idx != null && idx >= 0 && s.ids.length === cur.length;
            m.result = {
                idx, ok: known ? idx === f : null,
                delta: known ? idx - f : null,
                noEffect: m.live.afterHover === xi && idx === xi,
                save: s.save,
                rowsAfter: s.ids.length, waitedMs: s.waitedMs, reloadMs: s.reloadMs,
            };
            return m;
        }

        // YouTube refused a move, or never answered: the page and the saved playlist may now
        // disagree, so stop rather than keep planning from what the page shows. Sorting again
        // after a reload simply continues from the saved order.
        const saveProblem = (m) => m.result.save === 'failed' || m.result.save === 'no-reply';
        function stopSaveProblem(mode, moves, m) {
            const why = m.result.save === 'failed' ? 'YouTube failed to save a move'
                                                   : `YouTube didn't answer a save within ${SAVE_REPLY_MS / 1000}s`;
            console.warn(`[yt-sort] ${why}, so the sort stopped. Reload the page and sort again — it continues from the saved order.`);
            toast(`Stopped: ${why}. Reload the page and sort again.`, 10000);
            rec.finish(m.result.save === 'failed' ? 'save-failed' : 'save-no-reply', { mode, moves });
        }

        // ---- RELIABLE MODE: simple selection sort, one upward drag per position ----
        // Slower (up to ~N drags), only used if smart mode keeps missing.
        async function reliableSort() {
            console.log('[yt-sort] Finishing with the reliable step-by-step method…');
            let moves = 0, lastSig = '', stuck = 0;

            while (moves < MAX_MOVES && !cancelRequested) {
                const cur = movable();
                if (!cur.length) break;

                const desired = cur
                    .map((e, i) => ({ e, i, key: keyOf(e.secs) }))
                    .sort((a, b) => ORDER === 'asc' ? (a.key - b.key) || (a.i - b.i)
                                                    : (b.key - a.key) || (a.i - b.i));
                const p = desired.findIndex((d, s) => d.e.row !== cur[s].row);
                if (p === -1) return finishDone('reliable', moves);

                toast(`Reliable mode (${ORDER.toUpperCase()}) — ${p}/${cur.length} sorted · ${moves} drag(s) done`, 4000);

                const sig = `${desired[p].i}->${p}`;
                if (sig === lastSig && ++stuck >= 3) {
                    console.warn('[yt-sort] The same drag failed 3 times in a row, so the sort stopped here.\n' +
                                 'Menu → "Download last sort log" and share it. Possible causes: Firefox, or YouTube changed its page.');
                    toast('Stopped: one drag keeps failing. Use "Download last sort log" from the menu and share it.', 8000);
                    rec.finish('not-converging', { mode: 'reliable', moves });
                    return;
                }
                if (sig !== lastSig) stuck = 0;
                lastSig = sig;

                const m = await move(++moves, 'reliable', cur, desired[p].e, desired[p].i, p);
                rec.move(m);
                if (saveProblem(m)) return stopSaveProblem('reliable', moves, m);
            }
            reportEnd('reliable', moves);
        }

        // ---- SMART MODE: minimal number of drags ----
        // Each pass re-reads the list, recomputes the kept run and relocates one video into it —
        // see planMove.
        async function smartSort(planMoves) {
            let moves = 0, lastKept = -1, stall = 0, missRun = 0;

            while (moves < MAX_MOVES && !cancelRequested) {
                const cur = movable();
                if (!cur.length) break;
                const plan = planMove(cur.map(e => keyOf(e.secs)), ORDER);
                if (plan.done) return finishDone('smart', moves, { minimalMoves: planMoves });

                toast(`Sorting ${ORDER.toUpperCase()} — ${plan.kept}/${cur.length} in place · ${cur.length - plan.kept} to move · ${moves} drag(s) done`, 4000);

                // Safety net: every landed move grows the sorted run by 1 compared with the last pass.
                if (plan.kept > lastKept) stall = 0;
                else if (++stall >= STALL_LIMIT) return switchToReliable(`the sorted run stopped growing for ${STALL_LIMIT} passes`);
                lastKept = plan.kept;

                const NB = cur[plan.nb];
                const m = await move(++moves, 'smart', cur, cur[plan.i], plan.i, plan.f,
                                     { kept: plan.kept, where: plan.where, nb: { label: rec.label(NB.id), secs: NB.secs, idx: plan.nb } });
                rec.move(m);
                if (saveProblem(m)) return stopSaveProblem('smart', moves, m);
                if (moves % 10 === 0) console.log(`[yt-sort]   ${moves} moves…`);

                if (m.result.ok === true) missRun = 0;
                else if (m.result.ok === false && ++missRun >= MAX_MISSES) {
                    return switchToReliable(`${MAX_MISSES} drags in a row missed`);
                } // null => can't tell; the stall guard above covers us.
            }
            reportEnd('smart', moves);
        }

        async function switchToReliable(reason) {
            console.warn(`[yt-sort] Switching to the reliable step-by-step method — reason: ${reason}.`);
            toast('Switching to the reliable (slower) method to finish…', 5000);
            rec.event('fallback', { reason });
            await reliableSort();
        }

        function finishDone(mode, moves, extra = {}) {
            const n = movable().length;
            console.log(`[yt-sort] Done ✓ — ${moves} move(s) (${mode} mode). New order saved to YouTube.`);
            toast(`Done — sorted ${n} videos (${ORDER}) and saved ✓`, 5000);
            rec.finish('done', { mode, moves, ...extra });
        }

        function reportEnd(mode, moves) {
            if (cancelRequested) {
                console.log(`[yt-sort] Stopped after ${moves} move(s).`); toast(`Stopped after ${moves} move(s).`, 4000);
                rec.finish('stopped', { mode, moves });
            } else if (moves >= MAX_MOVES) {
                console.warn(`[yt-sort] Hit safety cap (${MAX_MOVES} moves).`); toast('Hit the safety move cap.', 4000);
                rec.finish('move-cap', { mode, moves });
            } else {
                rec.finish('no-rows', { mode, moves });
            }
        }

        let multiPage = false; // longer than one page: reload after each save (see reloadAfterSave)
        try {
            watchSaves();
            guardRealInput(true);
            // More than one page: either loaded just now, or already loaded before the sort started.
            multiPage = (await loadAll()) || rowEls().length > PAGE_SIZE;
            await renderDurations();

            const entries = getEntries();
            const withHandle = entries.filter(e => e.handle);
            if (!withHandle.length) {
                console.warn('[yt-sort] No "#reorder" handles found. You must be SIGNED IN and on a playlist you can edit (your own, or Watch Later). Aborting.');
                toast('Can\'t sort: no reorder handles. Are you signed in, and is this your playlist?', 6000);
                rec.finish('aborted', { reason: 'no reorder handles', rows: entries.length });
                return;
            }
            if (withHandle.length !== entries.length) {
                console.warn(`[yt-sort] ${entries.length - withHandle.length} row(s) have no drag handle (unavailable / [Deleted] / live). They can't be moved — remove them for a clean sort. Continuing with the rest.`);
            }

            const ids = withHandle.map(e => e.id);
            const planKeep  = longestSortedKeepers(withHandle.map(e => keyOf(e.secs)), ORDER);
            const planMoves = withHandle.length - planKeep.filter(Boolean).length;
            rec.event('loaded', {
                rows: entries.length,
                movable: withHandle.length,
                noDuration: withHandle.filter(e => e.secs == null).length,
                noId: ids.filter(id => !id).length,
                duplicates: ids.filter((id, k) => id && ids.indexOf(id) !== k).length,
                minimalMoves: planMoves,
                multiPage,
            });
            console.log(`[yt-sort] Sorting ${withHandle.length} videos (${ORDER}) — ${planMoves} drag move(s), the minimum. Use the "Stop sorting" menu item to cancel.`);
            toast(`Sorting ${withHandle.length} videos (${ORDER}) — ${planMoves} drag move(s). Keep this tab focused.`, 5000);

            await smartSort(planMoves);
        } catch (err) {
            console.error('[yt-sort] Crashed:', err);
            toast('Sort crashed — open the console (F12) for details.', 6000);
            rec.finish('crashed', { error: String((err && err.stack) || err) });
        } finally {
            if (saves.restore) saves.restore();
            guardRealInput(false);
        }
    }
})();
