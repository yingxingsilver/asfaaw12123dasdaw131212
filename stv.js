// ==UserScript==
// @name         STV Auto-Chinese (Pro)
// @namespace    stv-auto-zh-pro
// @version      8.4
// @description  Restore sangtacviet chapters & directory to original Chinese. v8.3 engine + 抓取器兼容模式：下载任务运行时自动挂起章节渲染优化并即时还原原始 DOM，任务结束后自动恢复；保留目录 \/ 兼容、宽松 JSON、阿拉伯序号规整、目录缓存改写 chaptername、自适应懒渲染与移动端优化。
// @match        *://sangtacviet.com/*
// @match        *://sangtacviet.vip/*
// @match        *://sangtacviet.app/*
// @match        *://*.sangtacviet.com/*
// @match        *://*.sangtacviet.vip/*
// @match        *://*.sangtacviet.app/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const W = window;
    const D = document;
    const VER = '8.4';

    /* ═══════════════ 单实例守卫：避免与抓取器内置引擎重复挂钩 ═══════════════ */

    let ACTIVE = true;

    const instNo = (function () {
        try {
            const n = (Number(W.__stvZhEngineCount) || 0) + 1;
            W.__stvZhEngineCount = n;
            return n;
        } catch (_) { return 1; }
    })();

    if (instNo > 1 || typeof W.__stvFixHtml === 'function') {
        // 已有引擎在跑：本实例完全让位，不挂任何钩子
        try {
            if (!W.__stvZhCompat) {
                W.__stvZhCompat = {
                    version: VER,
                    standby: true,
                    isBusy: () => false,
                    refresh: () => {},
                    setBusy: () => {},
                    release: () => {},
                    restoreRaw: () => {},
                    optimize: () => {},
                    active: () => false
                };
            }
        } catch (_) {}
        return;
    }

    /* ═══════════════ 常量 ═══════════════ */

    const LOW_END =
        (navigator.deviceMemory && navigator.deviceMemory <= 2) ||
        (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2);

    const FIRST_SCREEN = LOW_END ? 3 : 6;
    const IO_MARGIN = LOW_END ? '400px 0px' : '800px 0px';
    const BATCH_FALLBACK = LOW_END ? 8 : 15;
    const PARSE_TIMEOUT = 3000;
    const MAX_RESP = 4000000;
    const MO_BUDGET = LOW_END ? 150 : 400;

    const CONTENT_SEL = '#maincontent, [id^="cld-"]';
    const FOREIGN_UI_SEL = '#stv-dw, #stv-hud, #stv-fab, #stv-toasts, #stv-modal, #novel-worker-drawer, #novel-worker-fab, #stv-emergency-stop';

    const CONTENT_ID_RE = /^(maincontent|cld-)/;
    const MARK_RE = /<i\s[^>]*(?:\bt\s*=\s*['"][^'"]|id\s*=\s*['"]ran)/i;
    const WATERMARK_RE = /Bạn đang đọc|Người mua|bản lưu trong hệ thống|Vì\s+vấn\s+đề\s+nội\s+dung|nguồn\s+này\s+không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc|không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc|Đọc trên web/i;

    const BLOCK_TAGS = new Set([
        'P', 'DIV', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
        'UL', 'OL', 'LI', 'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TR', 'TD', 'TH',
        'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'CENTER', 'FORM', 'FIELDSET'
    ]);
    const JOIN_TAGS = new Set(['I', 'SPAN', 'B', 'EM', 'STRONG', 'A', 'FONT', 'U', 'S']);
    const MO_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'IMG', 'BR', 'HR', 'INPUT', 'IFRAME']);
    const UNIT_SEL = 'i[t],i[v]';
    const UNIT_SEL_ALL = 'i[t], i[v], i[id^="ran"]';

    const RE_WS = /[\u00a0\r\n\t]+| {2,}/g;
    const RE_ANY_CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;
    const RE_HAN_HAN = /([\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])\s+(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/g;
    const RE_HAN_PUNCT = /([\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])\s+(?=[\u3000-\u303F\uFF00-\uFFEF.,!?;:"'\]\[\()~…—–-])/g;
    const RE_PUNCT_HAN = /([\u3000-\u303F\uFF00-\uFFEF.,!?;:"'\]\[\()~…—–-])\s+(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/g;
    const RE_CJKP_WS = /([\u3000-\u303F\uFF00-\uFFEF])\s+/g;
    const RE_WS_CJKP = /\s+([\u3000-\u303F\uFF00-\uFFEF])/g;

    let suppressSet = false;
    let styleInjected = false;
    const states = new WeakMap();
    const activeRoots = new Set();

    const ric = W.requestIdleCallback
        ? fn => W.requestIdleCallback(fn, { timeout: 120 })
        : fn => setTimeout(fn, 1);

    const isIOSSafari = /iPad|iPhone|iPod/.test(navigator.userAgent) && !W.MSStream;

    const NATIVE_INNERHTML_SET = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML').set;
    const tpl = D.createElement('template');
    const parser = new DOMParser();

    /* ═══════════════ 通用工具 ═══════════════ */

    function cleanText(s) {
        if (!s) return '';
        if (typeof s !== 'string') s = String(s);
        s = s.replace(RE_WS, ' ');
        if (RE_ANY_CJK.test(s)) {
            s = s.replace(RE_HAN_HAN, '$1').replace(RE_HAN_PUNCT, '$1')
                .replace(RE_PUNCT_HAN, '$1').replace(RE_CJKP_WS, '$1').replace(RE_WS_CJKP, '$1');
        }
        return s.trim();
    }

    function hasMark(html) {
        return typeof html === 'string' && html.indexOf('<i') !== -1 && MARK_RE.test(html);
    }

    function safeSet(el, html) {
        suppressSet = true;
        try { NATIVE_INNERHTML_SET.call(el, html); } finally { suppressSet = false; }
    }

    function bookIdFromPath(p) {
        const m = /\/truyen\/[^/]+\/\d+\/(\d{3,10})/i.exec(p || '');
        return m ? m[1] : '';
    }

    function currentBookKey() {
        try { return bookIdFromPath(location.pathname) || 'misc'; } catch (_) { return 'misc'; }
    }

    function inSkipZone(el) {
        if (!el || el.nodeType !== 1) return true;
        try {
            if (el.closest && el.closest(CONTENT_SEL)) return true;
            if (el.closest && el.closest(FOREIGN_UI_SEL)) return true;
        } catch (_) {}
        return false;
    }

    function isContentContainer(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.id && CONTENT_ID_RE.test(el.id)) return true;
        if (el.closest && el.closest('#inner') && el.classList && el.classList.contains('contentbox')) return true;
        return false;
    }

    /* ═══════════════ 兼容模式：下载任务忙检测 ═══════════════ */

    const STATE_KEYS = ['STV_G1_State', 'STV_DL_STATE'];
    const FLAG_KEYS = ['STV_DL_BUSY'];
    const MIRROR_KEY = 'STV_ZH_BUSY';
    const MIRROR_TTL = 8 * 60 * 1000;
    const FORCE_TTL = 15 * 60 * 1000;
    const PROBE_GAP = 300;

    let BUSY = false;
    let forced = null;
    let forcedAt = 0;
    let lastProbe = 0;

    function readLSJson(k) {
        try {
            const v = localStorage.getItem(k);
            if (!v) return null;
            return JSON.parse(v);
        } catch (_) { return null; }
    }

    function bookMatch(k) {
        if (!k) return true;
        const cur = currentBookKey();
        if (cur === 'misc') return true;
        return String(k).split('_').pop() === cur;
    }

    function stateBusy(s) {
        if (!s || typeof s !== 'object') return null;
        if (Array.isArray(s.queue)) {
            if (!bookMatch(s.bookKey)) return false;
            return !!s.running && !s.paused && Number(s.index) < s.queue.length;
        }
        if (typeof s.total === 'number') {
            return !!s.running && Number(s.index) < s.total;
        }
        return null;
    }

    function mirrorValid() {
        const m = readLSJson(MIRROR_KEY);
        if (!m || m.v !== 1) return false;
        if (!m.at || Date.now() - m.at > MIRROR_TTL) return false;
        return bookMatch(m.bk);
    }

    function writeMirror() {
        try {
            localStorage.setItem(MIRROR_KEY, JSON.stringify({ v: 1, at: Date.now(), bk: currentBookKey() }));
        } catch (_) {}
    }

    function clearMirror() {
        try { localStorage.removeItem(MIRROR_KEY); } catch (_) {}
    }

    function probeBusy() {
        if (forced !== null) {
            if (Date.now() - forcedAt > FORCE_TTL) { forced = null; }
            else return forced;
        }

        const g = W.__stvGrabber;
        if (g && typeof g.state === 'function') {
            try {
                const s = g.state();
                if (s === null || s === undefined) return false;
                const r = stateBusy(s);
                if (r !== null) return r;
            } catch (_) {}
        }

        for (let i = 0; i < STATE_KEYS.length; i++) {
            const r = stateBusy(readLSJson(STATE_KEYS[i]));
            if (r !== null) return r;
        }

        for (let i = 0; i < FLAG_KEYS.length; i++) {
            try { if (localStorage.getItem(FLAG_KEYS[i]) === '1') return true; } catch (_) {}
        }

        return mirrorValid();
    }

    function restoreAllRaw() {
        activeRoots.forEach(el => {
            if (!el.isConnected) {
                activeRoots.delete(el);
                states.delete(el);
                return;
            }
            const st = states.get(el);
            if (!st) { activeRoots.delete(el); return; }
            if (st.io) { try { st.io.disconnect(); } catch (_) {} st.io = null; }
            if (st.timer) { clearTimeout(st.timer); st.timer = 0; }
            if (typeof st.raw === 'string') {
                try { safeSet(el, st.raw); } catch (_) {}
            }
            states.delete(el);
            activeRoots.delete(el);
        });
    }

    function applyBusy(next) {
        if (next === BUSY) return;
        BUSY = next;
        if (BUSY) {
            restoreAllRaw();
            writeMirror();
        } else {
            clearMirror();
            scheduleSweep();
        }
        try {
            W.dispatchEvent(new CustomEvent('stv-zh-busy', { detail: { busy: BUSY, version: VER } }));
        } catch (_) {}
    }

    function refreshBusy(force) {
        if (!ACTIVE) return BUSY;
        const now = Date.now();
        if (!force && now - lastProbe < PROBE_GAP) return BUSY;
        lastProbe = now;
        const next = probeBusy();
        if (next) writeMirror();
        applyBusy(next);
        return BUSY;
    }

    function busyNow() {
        if (!ACTIVE) return false;
        if (Date.now() - lastProbe >= PROBE_GAP) refreshBusy(false);
        return BUSY;
    }

    BUSY = probeBusy();
    if (BUSY) writeMirror();

    (function busyWatch() {
        const t0 = Date.now();
        let timer = 0;
        const tick = () => {
            if (!ACTIVE) return;
            refreshBusy(true);
            const fast = Date.now() - t0 < 8000;
            timer = setTimeout(tick, fast ? 250 : 1500);
        };
        timer = setTimeout(tick, 250);

        const poke = () => { if (ACTIVE) refreshBusy(true); };
        W.addEventListener('storage', poke);
        W.addEventListener('pageshow', poke);
        W.addEventListener('focus', poke);
        D.addEventListener('visibilitychange', () => {
            if (D.visibilityState === 'visible') poke();
        });
        W.addEventListener('stv-dl-busy', e => {
            forced = !!(e && e.detail);
            forcedAt = Date.now();
            refreshBusy(true);
        });
        W.addEventListener('beforeunload', () => { if (timer) clearTimeout(timer); });
    })();

    /* ═══════════════ 正文还原 ═══════════════ */

    function injectStyles() {
        if (styleInjected) return;
        styleInjected = true;
        const el = D.createElement('style');
        const cv = isIOSSafari ? '' : 'content-visibility:auto;contain-intrinsic-size:auto 1.6em;';
        el.textContent =
            '.stv-b{' + cv + 'margin:0 0 1em;line-height:1.7;word-break:break-word}' +
            '.stv-b img{max-width:100%;height:auto;display:block;margin:.5em auto}';
        (D.head || D.documentElement).appendChild(el);
    }

    function stripTags(html, open, close) {
        let s = html, idx;
        const oLen = open.length, cLen = close.length;
        while ((idx = s.indexOf(open)) !== -1) {
            const end = s.indexOf(close, idx + oLen);
            if (end === -1) { s = s.slice(0, idx); break; }
            s = s.slice(0, idx) + s.slice(end + cLen);
        }
        return s;
    }

    function stripNoise(html) {
        let s = html;
        if (s.indexOf('<script') !== -1) s = stripTags(s, '<script', '</script>');
        if (s.indexOf('<style') !== -1) s = stripTags(s, '<style', '</style>');
        if (s.indexOf('Vì') !== -1 || s.indexOf('nguồn') !== -1) {
            s = s.replace(/<p\b[^>]*>\s*Vì\s+vấn\s+đề[\s\S]{0,300}?văn\s+bản\s+gốc[^<]*<\/p>/gi, '');
            s = s.replace(/<div\b[^>]*>\s*Vì\s+vấn\s+đề[\s\S]{0,300}?văn\s+bản\s+gốc[^<]*<\/div>/gi, '');
            s = s.replace(/Vì\s+vấn\s+đề\s+nội\s+dung[\s\S]{0,300}?văn\s+bản\s+gốc\.?/gi, '');
            s = s.replace(/nguồn\s+này\s+không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc\.?/gi, '');
        }
        return s;
    }

    function hasWatermarkHint(html) {
        return html.indexOf('Bạn') !== -1 || html.indexOf('Người mua') !== -1 ||
            html.indexOf('Đọc trên web') !== -1 || html.indexOf('bản lưu') !== -1 ||
            html.indexOf('Vì') !== -1 || html.indexOf('nguồn') !== -1;
    }

    function removeWatermarkElements(root) {
        if (!root || !root.querySelectorAll) return;
        const els = root.querySelectorAll('p,div,span,center,section,font,h1,h2,h3,h4');
        for (let i = els.length - 1; i >= 0; i--) {
            const el = els[i];
            if (el.querySelector('img')) continue;
            const txt = (el.textContent || '').trim();
            if (!txt || txt.length > 300) continue;
            if (WATERMARK_RE.test(txt)) {
                const parent = el.parentElement;
                el.remove();
                if (parent && /^(P|DIV|SECTION|CENTER)$/.test(parent.tagName) &&
                    !parent.textContent.trim() && !parent.querySelector('img')) parent.remove();
            }
        }
    }

    function translateTEl(el) {
        if (!el || el.nodeType !== 1 || el.tagName !== 'I') return;
        const cls = el.getAttribute('class') || '';
        if (/^fa[rsbl]?\b/i.test(cls)) return;
        const zh = cleanText(el.getAttribute('t') || '');
        if (!zh) { el.remove(); return; }
        el.textContent = zh;
        el.removeAttribute('t'); el.removeAttribute('h');
        el.removeAttribute('v'); el.removeAttribute('p');
    }

    function translateRanEl(el) {
        if (!el || el.nodeType !== 1 || el.tagName !== 'I') return;
        if (!/^ran/i.test(el.getAttribute('id') || '')) return;
        el.textContent = cleanText(el.textContent || '');
        el.removeAttribute('id');
    }

    function translateOne(el) {
        if (!el || el.nodeType !== 1 || el.tagName !== 'I') return;
        if (el.hasAttribute('t') || el.hasAttribute('v')) translateTEl(el);
        else if (/^ran/i.test(el.getAttribute('id') || '')) translateRanEl(el);
    }

    function isJoinable(el) { return el && el.nodeType === 1 && JOIN_TAGS.has(el.tagName); }

    function normalizeInline(root) {
        if (!root) return;
        const walker = D.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
        const drop = [];
        let node;
        while ((node = walker.nextNode())) {
            const old = node.nodeValue, val = cleanText(old);
            if (val !== old) node.nodeValue = val;
            if (!val) {
                let prev = node.previousSibling;
                while (prev && prev.nodeType === 3 && !prev.nodeValue.trim()) prev = prev.previousSibling;
                let next = node.nextSibling;
                while (next && next.nodeType === 3 && !next.nodeValue.trim()) next = next.nextSibling;
                if (isJoinable(prev) && isJoinable(next)) drop.push(node);
            }
        }
        for (let i = 0; i < drop.length; i++) {
            const n = drop[i];
            if (n.parentNode) n.remove();
        }
    }

    function parseRoot(html) {
        NATIVE_INNERHTML_SET.call(tpl, html);
        const root = tpl.content;
        if (root.childNodes.length || !html.length) return root;
        try { return parser.parseFromString(html, 'text/html').body; } catch (_) { return root; }
    }

    function rootHtml(root) {
        return root === tpl.content ? tpl.innerHTML : root.innerHTML;
    }

    function simpleTransform(html) {
        try {
            const cleaned = stripNoise(html);
            const root = parseRoot(cleaned);
            root.querySelectorAll('script,style').forEach(n => n.remove());
            if (hasWatermarkHint(cleaned)) removeWatermarkElements(root);
            root.querySelectorAll(UNIT_SEL).forEach(translateTEl);
            root.querySelectorAll('i[id^="ran"]').forEach(translateRanEl);
            normalizeInline(root);
            return rootHtml(root);
        } catch (_) { return html; }
    }

    function transform(rawHtml) {
        const cleaned = stripNoise(rawHtml);
        const root = parseRoot(cleaned);
        root.querySelectorAll('script,style').forEach(n => n.remove());
        if (hasWatermarkHint(cleaned)) removeWatermarkElements(root);
        root.querySelectorAll(UNIT_SEL).forEach(translateTEl);
        root.querySelectorAll('i[id^="ran"]').forEach(translateRanEl);
        normalizeInline(root);

        const blocks = [], buf = [];

        function flush() {
            if (!buf.length) return;
            let html = '';
            for (let i = 0; i < buf.length; i++) {
                const nd = buf[i];
                html += nd.nodeType === 3 ? nd.textContent : nd.outerHTML;
            }
            buf.length = 0;
            html = cleanText(html);
            if (html) blocks.push(html);
        }

        const children = root.childNodes;
        for (let i = 0; i < children.length; i++) {
            const child = children[i];
            if (child.nodeType === 3) buf.push(child);
            else if (child.nodeType === 1) {
                if (child.tagName === 'BR') flush();
                else if (BLOCK_TAGS.has(child.tagName)) {
                    flush();
                    const h = cleanText(child.outerHTML);
                    if (h) blocks.push(h);
                } else buf.push(child);
            }
        }
        flush();
        return blocks;
    }

    let pxPerChar = 27 / 55;
    function estimatePx(html) { return Math.max(27, Math.ceil(html.length * pxPerChar)); }

    function calibrate(node) {
        if (!('ResizeObserver' in W)) return;
        const ro = new ResizeObserver(entries => {
            for (const entry of entries) {
                const h = entry.contentRect.height, len = node.textContent.length;
                if (h > 0 && len > 20) pxPerChar = pxPerChar * 0.7 + (h / len) * 0.3;
                ro.disconnect();
            }
        });
        ro.observe(node);
    }

    function lazyRender(container, rawHtml) {
        if (busyNow()) { safeSet(container, rawHtml); return; }

        injectStyles();

        const old = states.get(container);
        if (old && old.io) old.io.disconnect();
        if (old && old.timer) clearTimeout(old.timer);

        const st = { io: null, parts: null, rendered: 0, total: 0, timer: 0, raw: rawHtml };
        states.set(container, st);
        activeRoots.add(container);

        safeSet(container, '<div class="stv-b" style="color:#999;font-size:14px">Loading...</div>');

        st.timer = setTimeout(() => {
            if (states.get(container) !== st || st.rendered !== 0) return;
            try { safeSet(container, stripNoise(rawHtml)); } catch (_) { safeSet(container, rawHtml); }
        }, PARSE_TIMEOUT);

        ric(() => {
            if (states.get(container) !== st) return;
            clearTimeout(st.timer);
            st.timer = 0;

            if (busyNow()) {
                states.delete(container);
                activeRoots.delete(container);
                safeSet(container, rawHtml);
                return;
            }

            let parts;
            try { parts = transform(rawHtml); } catch (_) {
                try { safeSet(container, stripNoise(rawHtml)); } catch (_2) { safeSet(container, rawHtml); }
                return;
            }
            if (!parts.length) { safeSet(container, ''); return; }

            st.parts = parts;
            st.total = parts.length;

            const first = Math.min(parts.length, FIRST_SCREEN);
            const frag = D.createDocumentFragment();
            const pendingNodes = [];

            for (let i = 0; i < parts.length; i++) {
                const div = D.createElement('div');
                div.className = 'stv-b';
                if (i < first) {
                    safeSet(div, parts[i]);
                    st.rendered++;
                    if (i === 0) calibrate(div);
                } else {
                    div.style.minHeight = estimatePx(parts[i]) + 'px';
                    div.setAttribute('data-i', i);
                    pendingNodes.push(div);
                }
                frag.appendChild(div);
            }

            safeSet(container, '');
            container.appendChild(frag);

            if (first >= parts.length) { st.parts = null; st.raw = null; return; }

            if ('IntersectionObserver' in W) {
                let queue = [], rafId = 0;
                st.io = new IntersectionObserver(entries => {
                    for (const e of entries) {
                        if (e.isIntersecting) { queue.push(e.target); st.io.unobserve(e.target); }
                    }
                    if (!queue.length || rafId) return;
                    rafId = requestAnimationFrame(() => {
                        rafId = 0;
                        if (states.get(container) !== st) return;
                        const batch = queue; queue = [];
                        for (const node of batch) {
                            const idx = node.getAttribute('data-i');
                            if (idx == null) continue;
                            node.removeAttribute('data-i');
                            node.style.minHeight = '';
                            safeSet(node, st.parts[Number(idx)]);
                            st.rendered++;
                        }
                        if (st.rendered >= st.total) {
                            st.parts = null; st.raw = null;
                            if (st.io) { st.io.disconnect(); st.io = null; }
                        }
                    });
                }, { root: null, rootMargin: IO_MARGIN, threshold: 0 });
                for (let i = 0; i < pendingNodes.length; i++) st.io.observe(pendingNodes[i]);
            } else {
                let cur = first;
                const step = () => {
                    if (states.get(container) !== st) return;
                    const end = Math.min(cur + BATCH_FALLBACK, parts.length);
                    for (; cur < end; cur++) {
                        const nd = container.children[cur];
                        if (nd && nd.hasAttribute('data-i')) {
                            nd.removeAttribute('data-i');
                            nd.style.minHeight = '';
                            safeSet(nd, parts[cur]);
                            st.rendered++;
                        }
                    }
                    if (cur < parts.length) setTimeout(step, 50);
                    else { st.parts = null; st.raw = null; }
                };
                setTimeout(step, 50);
            }
        });
    }

    /* ═══════════════ DOM 写入钩子 ═══════════════ */

    function hookProperty(proto, prop, handler) {
        const desc = Object.getOwnPropertyDescriptor(proto, prop);
        if (!desc || !desc.set) return false;
        Object.defineProperty(proto, prop, {
            configurable: true,
            enumerable: desc.enumerable,
            get() { return desc.get.call(this); },
            set(val) { return handler.call(this, val, desc); }
        });
        return true;
    }

    function nativeSet(desc, el, val) {
        suppressSet = true;
        try { desc.set.call(el, val); } finally { suppressSet = false; }
    }

    function nativeInsert(origInsert, el, pos, val) {
        suppressSet = true;
        try { origInsert.call(el, pos, val); } finally { suppressSet = false; }
    }

    (function hookDom() {
        const proto = W.Element ? Element.prototype : HTMLElement.prototype;

        hookProperty(proto, 'innerHTML', function (val, desc) {
            if (!ACTIVE || suppressSet) return desc.set.call(this, val);
            if (typeof val === 'string' && val.length > 0 && hasMark(val)) {
                if (val.length > 200 && isContentContainer(this)) {
                    if (busyNow()) return desc.set.call(this, val);
                    try { lazyRender(this, val); return; } catch (_) {}
                } else {
                    try { nativeSet(desc, this, simpleTransform(val)); return; } catch (_) {}
                }
            }
            return desc.set.call(this, val);
        });

        hookProperty(proto, 'outerHTML', function (val, desc) {
            if (!ACTIVE || suppressSet) return desc.set.call(this, val);
            if (typeof val === 'string' && val.length > 0 && hasMark(val)) {
                if (val.length > 200 && isContentContainer(this)) {
                    if (busyNow()) return desc.set.call(this, val);
                    try { lazyRender(this, val); return; } catch (_) {}
                } else {
                    try { nativeSet(desc, this, simpleTransform(val)); return; } catch (_) {}
                }
            }
            return desc.set.call(this, val);
        });

        const origInsert = proto.insertAdjacentHTML;
        if (typeof origInsert === 'function') {
            proto.insertAdjacentHTML = function (pos, val) {
                if (ACTIVE && !suppressSet && typeof val === 'string' && hasMark(val)) {
                    if (val.length > 200 && isContentContainer(this)) {
                        if (busyNow()) return origInsert.call(this, pos, val);
                        try { lazyRender(this, val); return; } catch (_) {}
                    } else {
                        try { nativeInsert(origInsert, this, pos, simpleTransform(val)); return; } catch (_) {}
                    }
                }
                return origInsert.call(this, pos, val);
            };
        }
    })();

    /* ═══════════════ 目录响应处理 ═══════════════ */

    const CAT_URL_RE = /sajax=(?:getchapterlist|chapterlist|getchap|listchapter|listchap|catalog)|\/(?:chapterlist|catalog)|ngmar=(?:chapterlist|getchapterlist)|danh[-_]sach/i;
    const HAN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
    const SEP_ENTRY_RE = /-\s*\/\s*\/\s*-/;
    const SEP_FIELD_RE = /-\s*\/\s*-/;
    const SLASH_ESC_RE = /\\+\//g;
    const CN_NUM_RE = /^(?:第)?[0-9〇零一二三四五六七八九十百千两]+[章节卷回]/;
    const ORI_KEYS = ['oridata', 'orichapterlist', 'orilist', 'origindata', 'rawdata', 'oridata1', 'original'];
    const DATA_KEYS = ['data', 'chapterlist', 'chaplist', 'list', 'chapters'];

    const CAT_RULES = [
        [/^Chương\s+mở\s+đầu\b/gi, '序章'], [/^Chương\s+đẩy\b/gi, '推书'],
        [/C\s*h\s*ư\s*ơ\s*n\s*g\s*(\d+)\s*:/gi, '第$1章：'], [/C\s*h\s*ư\s*ơ\s*n\s*g\s*(\d+)/gi, '第$1章'],
        [/Liên\s+động\s+phiên\s+ngoại/gi, '联动番外'], [/Chuyển\s+đổi\s+phiên\s+ngoại/gi, '转换番外'],
        [/Đặc\s+biệt\s+phiên\s+ngoại/gi, '特别番外'], [/Quái\s+văn\s+thư\s+phiên\s+ngoại/gi, '怪文书番外'],
        [/Phiên\s+ngoại/gi, '番外'], [/Trì\s+hoãn\s+đổi\s+mới\s+thông\s+tri/gi, '延期更新通知'],
        [/Giấy\s+nghỉ\s+phép/gi, '请假条'], [/Thông\s+tri/gi, '通知'], [/Đổi\s+mới/gi, '更新'],
        [/Bỏ\s+phiếu/gi, '投票'], [/Thi\s+công/gi, '施工'], [/Đại\s+chương/gi, '大章'],
        [/Mã\s+nương/gi, '马娘'], [/Huấn\s+luyện\s+viên/gi, '训练员'], [/Quán\s+vỉa\s+hè/gi, '路边摊'],
        [/Hoàng\s+đế/gi, '皇帝'], [/Đế\s+vương/gi, '帝王'], [/Linh\s+bảo/gi, '灵宝'],
        [/Thỏ\s+trắng/gi, '白兔'], [/Nhà\s+ăn/gi, '食堂'], [/Đêm\s+khuya/gi, '深夜']
    ];

    function hasEscapedSlash(s) { return typeof s === 'string' && s.indexOf('\\/') !== -1; }

    function unescapeSlash(s) {
        if (typeof s !== 'string' || s.indexOf('\\') === -1) return s;
        return s.replace(SLASH_ESC_RE, '/');
    }

    function reslash(s) { return s.replace(/\//g, '\\/'); }
    function hasHan(s) { return HAN_RE.test(s); }

    function looksLikeCatalog(s) {
        if (typeof s !== 'string' || s.length < 20) return false;
        if (s.indexOf('-/-') === -1 && s.indexOf('\\/') === -1) return false;
        const u = unescapeSlash(s);
        return /-\s*\/\s*-/.test(u) && /\d{4,12}/.test(u);
    }

    function findKey(obj, names) {
        const keys = Object.keys(obj);
        for (let i = 0; i < keys.length; i++) {
            if (names.indexOf(keys[i].trim().toLowerCase()) !== -1) return keys[i];
        }
        return null;
    }

    function normalizeIndexSpace(t) {
        if (CN_NUM_RE.test(t)) return t;
        return t.replace(/^(\d{1,5}[.、．]?)\s*(?=\S)/, '$1 ');
    }

    function cleanCatalogTitle(t) {
        t = cleanText(t);
        t = t.replace(/(\d)\s+(?=\d)/g, '$1');
        t = t.replace(/^((?:第)?[0-9〇零一二三四五六七八九十百千两]+[章节卷回])(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/, '$1 ');
        t = t.replace(/^(番外[0-9]*)(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/, '$1 ');
        return normalizeIndexSpace(t);
    }

    function translateCatalogTitle(t) {
        t = cleanText(t);
        for (let i = 0; i < CAT_RULES.length; i++) t = t.replace(CAT_RULES[i][0], CAT_RULES[i][1]);
        return normalizeIndexSpace(cleanText(t));
    }

    function rebuildCatalog(s, titleFn, col) {
        const trailing = /-\s*\/\s*\/\s*-\s*$/.test(s);
        const entries = s.split(SEP_ENTRY_RE);
        const out = [];

        for (let e = 0; e < entries.length; e++) {
            const ent = entries[e].trim();
            if (!ent) continue;
            const f = ent.split(SEP_FIELD_RE);

            if (f.length === 2) {
                const id2 = f[0].replace(/\s+/g, '');
                if (/^\d{4,12}$/.test(id2)) {
                    const t2 = titleFn(f[1]);
                    if (t2) {
                        out.push(id2 + '-/-' + t2);
                        if (col) { col.m[id2] = t2; if (!col.n) col.f = id2; col.l = id2; col.n++; }
                    }
                    continue;
                }
                out.push(ent);
                continue;
            }

            if (f.length < 3) { out.push(ent); continue; }

            const head = f[0].replace(/\s+/g, ''), id = f[1].replace(/\s+/g, '');
            if (!/^\d{4,12}$/.test(id)) { out.push(ent); continue; }

            let title = f[2], flag = '';
            if (f.length > 3) {
                const fl = f.slice(3).join('-/-').replace(/\s+/g, '');
                if (/^(?:un)?vip$/i.test(fl)) flag = fl.toLowerCase();
                else title = f.slice(2).join('-/-');
            }

            title = titleFn(title);
            if (!title) continue;

            out.push(head + '-/-' + id + '-/-' + title + (flag ? '-/-' + flag : ''));
            if (col) { col.m[id] = title; if (!col.n) col.f = id; col.l = id; col.n++; }
        }

        return out.join('-//-') + (trailing ? '-//-' : '');
    }

    function fixCatalogValue(v, col) {
        const escd = hasEscapedSlash(v);
        const u = unescapeSlash(v);
        const out = hasHan(u)
            ? rebuildCatalog(u, cleanCatalogTitle, col)
            : rebuildCatalog(u, translateCatalogTitle);
        return escd ? reslash(out) : out;
    }

    function processCatalogString(text) {
        if (!text) return text;
        let s = stripNoise(text);
        if (hasMark(s)) { try { return simpleTransform(s); } catch (_) {} }
        if (looksLikeCatalog(s)) { try { return fixCatalogValue(s); } catch (_) {} }
        return s;
    }

    function processCatalogObject(obj) {
        let changed = false;

        const walk = o => {
            if (!o || typeof o !== 'object') return;

            let handledOri = '', handledData = '';
            const oriKey = findKey(o, ORI_KEYS);

            if (oriKey && typeof o[oriKey] === 'string' &&
                looksLikeCatalog(o[oriKey]) && hasHan(unescapeSlash(o[oriKey]))) {
                let fx = null;
                const col = { m: {}, n: 0, f: '', l: '' };
                try { fx = fixCatalogValue(o[oriKey], col); } catch (_) {}
                if (fx) {
                    handledOri = oriKey;
                    if (fx !== o[oriKey]) { o[oriKey] = fx; changed = true; }
                    const dataKey = findKey(o, DATA_KEYS);
                    if (dataKey) {
                        handledData = dataKey;
                        if (typeof o[dataKey] === 'string' && o[dataKey] !== fx) { o[dataKey] = fx; changed = true; }
                    } else {
                        o['data'] = fx; handledData = 'data'; changed = true;
                    }
                    if (col.n) storeCatalog(col);
                }
            }

            const keys = Object.keys(o);
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i];
                if (k === handledOri || k === handledData) continue;
                const v = o[k];
                if (typeof v === 'string') {
                    let nv;
                    if (looksLikeCatalog(v)) { try { nv = fixCatalogValue(v); } catch (_) { nv = v; } }
                    else nv = processCatalogString(v);
                    if (nv !== v) { o[k] = nv; changed = true; }
                } else if (v && typeof v === 'object') walk(v);
            }
        };

        walk(obj);
        return changed;
    }

    function parseJsonLoose(text) {
        let s = text;
        if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
        s = s.trim();
        let obj = null;
        try { obj = JSON.parse(s); } catch (_) {}
        if (typeof obj === 'string') {
            try { const o2 = JSON.parse(obj); if (o2 && typeof o2 === 'object') obj = o2; } catch (_) {}
        }
        if (obj && typeof obj === 'object') return obj;
        const a = s.indexOf('{'), b = s.lastIndexOf('}');
        if (a !== -1 && b > a) {
            try { const o3 = JSON.parse(s.slice(a, b + 1)); if (o3 && typeof o3 === 'object') return o3; } catch (_) {}
        }
        return null;
    }

    function processCatalogResponse(text) {
        if (!text) return text;
        if (text.length > MAX_RESP) return stripNoise(text);

        const escd = hasEscapedSlash(text);
        const obj = parseJsonLoose(text);

        if (obj) {
            if (!processCatalogObject(obj)) return text;
            let out = JSON.stringify(obj);
            if (escd) out = reslash(out);
            return out;
        }

        const u = unescapeSlash(text);
        if (looksLikeCatalog(u) && hasHan(u)) {
            try {
                const col = { m: {}, n: 0, f: '', l: '' };
                let out = rebuildCatalog(u, cleanCatalogTitle, col);
                if (col.n) storeCatalog(col);
                if (escd) out = reslash(out);
                return out;
            } catch (_) {}
        }

        return processCatalogString(text);
    }

    function maybeCatalogText(t) {
        if (typeof t !== 'string' || t.length <= 40 || t.length > MAX_RESP) return false;
        return t.indexOf('oridata') !== -1 || t.indexOf('-/-') !== -1 || t.indexOf('-\\/-') !== -1;
    }

    /* ═══════════════ 中文目录缓存 ═══════════════ */

    const CAT_CACHE_KEY = 'stv_zh_cat_v1';
    const CAT_CACHE_MAX_BOOKS = 10;
    const CAT_CACHE_MAX_CHAPS = 30000;
    let catCache = null, catCachePending = false, numIdx = null;

    function loadCatCache() {
        if (catCache) return catCache;
        catCache = { v: 1, books: {} };
        try {
            const raw = localStorage.getItem(CAT_CACHE_KEY);
            if (raw) { const o = JSON.parse(raw); if (o && o.v === 1 && o.books) catCache = o; }
        } catch (_) {}
        return catCache;
    }

    function storeCatalog(col) {
        try {
            const c = loadCatCache(), key = currentBookKey();
            const sig = col.n + '|' + col.f + '|' + col.l;
            const old = c.books[key];
            if (old && old.s === sig) { old.t = Date.now(); retryLastChapter(); return; }
            c.books[key] = { t: Date.now(), s: sig, c: col.m };
            numIdx = null;
            scheduleCatCacheWrite();
            retryLastChapter();
        } catch (_) {}
    }

    function scheduleCatCacheWrite() {
        if (catCachePending) return;
        catCachePending = true;
        setTimeout(() => { ric(() => { catCachePending = false; writeCatCache(); }); }, 800);
    }

    function writeCatCache() {
        const c = catCache;
        if (!c) return;
        try {
            let keys = Object.keys(c.books);
            if (keys.length > CAT_CACHE_MAX_BOOKS) {
                keys.sort((a, b) => (c.books[a].t || 0) - (c.books[b].t || 0));
                for (let i = 0; i < keys.length - CAT_CACHE_MAX_BOOKS; i++) delete c.books[keys[i]];
            }
            keys = Object.keys(c.books);
            let total = 0;
            for (let i = 0; i < keys.length; i++) total += Object.keys(c.books[keys[i]].c || {}).length;
            if (total > CAT_CACHE_MAX_CHAPS) {
                keys.sort((a, b) => (c.books[a].t || 0) - (c.books[b].t || 0));
                for (let i = 0; i < keys.length && total > CAT_CACHE_MAX_CHAPS; i++) {
                    total -= Object.keys(c.books[keys[i]].c || {}).length;
                    delete c.books[keys[i]];
                }
            }
            localStorage.setItem(CAT_CACHE_KEY, JSON.stringify(c));
        } catch (_) {
            try {
                const ks = Object.keys(c.books).sort((a, b) => (c.books[a].t || 0) - (c.books[b].t || 0));
                for (let i = 0; i < Math.ceil(ks.length / 2); i++) delete c.books[ks[i]];
                localStorage.setItem(CAT_CACHE_KEY, JSON.stringify(c));
            } catch (_2) {}
        }
    }

    function lookupZhById(id) {
        const c = loadCatCache(), k = currentBookKey(), b = c.books[k];
        if (b && b.c && b.c[id]) return b.c[id];
        for (const kk in c.books) {
            if (kk === k) continue;
            const bb = c.books[kk];
            if (bb && bb.c && bb.c[id]) return bb.c[id];
        }
        return '';
    }

    function lookupZhByNumber(n) {
        const key = currentBookKey();
        if (key === 'misc') return '';
        const c = loadCatCache(), b = c.books[key];
        if (!b || !b.c) return '';
        if (!numIdx) numIdx = {};
        let idx = numIdx[key];
        if (!idx) {
            idx = numIdx[key] = { ok: {}, dup: {} };
            for (const id in b.c) {
                const m = /^(\d{1,5})[.、．\s]/.exec(b.c[id]);
                if (!m) continue;
                const num = String(+m[1]);
                if (idx.dup[num]) continue;
                if (idx.ok[num]) { delete idx.ok[num]; idx.dup[num] = 1; }
                else idx.ok[num] = b.c[id];
            }
        }
        return idx.ok[String(n)] || '';
    }

    /* ═══════════════ 章节标题改写 ═══════════════ */

    const CHAPTER_MARK_RE = /"chaptername\s*"\s*:\s*"/i;
    const VN_ORD_RE = /(?:T\s*h\s*ứ\s*(\d+)\s*c\s*h\s*ư\s*ơ\s*n\s*g|C\s*h\s*ư\s*ơ\s*n\s*g\s*(\d+))/i;
    const ID_PARAM_RE = /(?:chapterid|chapter_id|chapid|chapter|chap|cid)\s*[=:;]\s*(\d{4,12})/gi;
    const LOOSE_ID_RE = /\d{5,12}/g;
    let lastChapter = null, titleDomTimer = 0;

    function maybeChapterText(t) {
        return typeof t === 'string' && t.length > 20 && t.length <= MAX_RESP && t.indexOf('chaptername') !== -1;
    }

    function jsonStringSpan(text, re) {
        const m = re.exec(text);
        if (!m) return null;
        const s = m.index + m[0].length;
        let i = s;
        while (i < text.length) {
            const ch = text.charCodeAt(i);
            if (ch === 92) { i += 2; continue; }
            if (ch === 34) break;
            i++;
        }
        if (i >= text.length) return null;
        return { s: s, e: i };
    }

    function spliceJsonString(text, span, val) {
        const oldInner = text.slice(span.s, span.e);
        let inner = JSON.stringify(val).slice(1, -1);
        if (/\n$/.test(oldInner)) inner += '\n';
        if (text.indexOf('\\/') !== -1) inner = inner.replace(/\//g, '\\/');
        if (inner === oldInner) return text;
        return text.slice(0, span.s) + inner + text.slice(span.e);
    }

    function pushId(v, out, seen, skip) {
        if (!v || v === skip || seen[v]) return;
        seen[v] = 1;
        out.push(v);
    }

    function resolveChapter(reqStr, head, vn) {
        const ids = [], seen = Object.create(null);
        let skip = '';
        try { skip = bookIdFromPath(location.pathname); } catch (_) {}

        let m;
        if (reqStr) { ID_PARAM_RE.lastIndex = 0; while ((m = ID_PARAM_RE.exec(reqStr))) pushId(m[1], ids, seen, skip); }
        if (head) { ID_PARAM_RE.lastIndex = 0; while ((m = ID_PARAM_RE.exec(head))) pushId(m[1], ids, seen, skip); }
        if (reqStr) { LOOSE_ID_RE.lastIndex = 0; while ((m = LOOSE_ID_RE.exec(reqStr))) pushId(m[0], ids, seen, skip); }
        try {
            LOOSE_ID_RE.lastIndex = 0;
            const p = location.pathname;
            while ((m = LOOSE_ID_RE.exec(p))) pushId(m[0], ids, seen, skip);
        } catch (_) {}

        for (let i = 0; i < ids.length; i++) {
            const t = lookupZhById(ids[i]);
            if (t) return { id: ids[i], zh: t };
        }

        if (vn) {
            const mm = VN_ORD_RE.exec(vn);
            if (mm) {
                const n = +(mm[1] || mm[2]);
                if (n > 0) {
                    const t = lookupZhByNumber(n);
                    if (t) return { id: '', zh: t };
                }
            }
        }
        return null;
    }

    function processChapterResponse(text, reqStr) {
        if (busyNow()) return text;
        if (!maybeChapterText(text)) return text;

        const span = jsonStringSpan(text, CHAPTER_MARK_RE);
        if (!span) return text;

        const inner = text.slice(span.s, span.e);
        let vn = inner;
        try { vn = JSON.parse('"' + inner + '"'); } catch (_) {}
        vn = String(vn).trim();

        const head = text.slice(0, 800);
        const hit = resolveChapter(reqStr, head, vn);
        lastChapter = { vn: vn, zh: hit ? hit.zh : '', req: reqStr || '', head: head, applied: false };
        if (!hit) return text;

        const out = spliceJsonString(text, span, hit.zh);
        if (out !== text) scheduleTitleDom();
        return out;
    }

    function retryLastChapter() {
        if (!lastChapter || lastChapter.zh) return;
        const hit = resolveChapter(lastChapter.req, lastChapter.head, lastChapter.vn);
        if (hit) { lastChapter.zh = hit.zh; lastChapter.applied = false; scheduleTitleDom(); }
    }

    function scheduleTitleDom() {
        if (titleDomTimer) return;
        titleDomTimer = setTimeout(() => { titleDomTimer = 0; applyTitleDom(); }, 120);
    }

    function applyTitleDom() {
        if (!ACTIVE || busyNow()) return;
        if (!lastChapter || !lastChapter.zh) return;
        const vn = lastChapter.vn, zh = lastChapter.zh;
        if (!vn || vn === zh) return;

        try {
            if (D.title && D.title.indexOf(vn) !== -1) D.title = D.title.split(vn).join(zh);
        } catch (_) {}

        const els = D.querySelectorAll('h1,h2,h3,[id*="chaptername"],[class*="chaptername"],[id*="chapname"],[class*="chap-name"],[class*="chapter-name"]');
        for (let i = 0; i < els.length && i < 40; i++) {
            const el = els[i];
            if (el.children.length) continue;
            if (inSkipZone(el) && !el.matches('h1,h2,h3')) continue;
            const txt = (el.textContent || '').trim();
            if (!txt || txt.length > 200 || txt === zh) continue;
            if (txt === vn) { el.textContent = zh; lastChapter.applied = true; continue; }
            if (txt.indexOf(vn) !== -1 && txt.length <= vn.length + 40) {
                el.textContent = txt.split(vn).join(zh);
                lastChapter.applied = true;
            }
        }
    }

    /* ═══════════════ 网络钩子 ═══════════════ */

    function hookXhrStv(xhr) {
        if (xhr._stvHooked) return;
        xhr._stvHooked = true;
        try {
            const proto = XMLHttpRequest.prototype;
            const dText = Object.getOwnPropertyDescriptor(proto, 'responseText');
            const dResp = Object.getOwnPropertyDescriptor(proto, 'response');
            let done = false, fixed = null, objDone = false;

            const compute = (self, raw) => {
                if (done) return fixed === null ? raw : fixed;
                done = true;
                try {
                    if (ACTIVE && self.status >= 200 && self.status < 300 && typeof raw === 'string') {
                        let f = raw;
                        if (maybeChapterText(raw)) f = processChapterResponse(raw, self._stvReq || '');
                        else if (maybeCatalogText(raw)) f = processCatalogResponse(raw);
                        if (f !== raw) fixed = f;
                    }
                } catch (_) {}
                return fixed === null ? raw : fixed;
            };

            if (dText && dText.get) {
                Object.defineProperty(xhr, 'responseText', {
                    configurable: true,
                    get() {
                        const raw = dText.get.call(this);
                        if (this.readyState !== 4) return raw;
                        return compute(this, raw);
                    }
                });
            }

            if (dResp && dResp.get) {
                Object.defineProperty(xhr, 'response', {
                    configurable: true,
                    get() {
                        const raw = dResp.get.call(this);
                        if (this.readyState !== 4) return raw;
                        if (typeof raw === 'string') return compute(this, raw);
                        if (raw && typeof raw === 'object' && !objDone) {
                            objDone = true;
                            try {
                                if (ACTIVE && this.status >= 200 && this.status < 300) {
                                    if (raw.chaptername != null) {
                                        if (!busyNow()) {
                                            const vn = String(raw.chaptername).trim();
                                            const hit = resolveChapter(this._stvReq || '', '', vn);
                                            lastChapter = { vn: vn, zh: hit ? hit.zh : '', req: this._stvReq || '', head: '', applied: false };
                                            if (hit) { raw.chaptername = hit.zh; scheduleTitleDom(); }
                                        }
                                    } else {
                                        processCatalogObject(raw);
                                    }
                                }
                            } catch (_) {}
                        }
                        return raw;
                    }
                });
            }
        } catch (_) {}
    }

    const _open = XMLHttpRequest.prototype.open;
    const _send = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (m, url) {
        try { this._stvUrl = String(url || ''); } catch (_) {}
        return _open.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function (body) {
        try {
            const u = this._stvUrl || '';
            const b = (typeof body === 'string' && body.length < 4096) ? body : '';
            const s = u + '&' + b;
            if (/sajax=readchapter/.test(s) && /prefetch=true/.test(s)) return;
            this._stvReq = s;
            hookXhrStv(this);
        } catch (_) {}
        return _send.apply(this, arguments);
    };

    if (W.fetch) {
        const _fetch = W.fetch;
        W.fetch = function (input, init) {
            let url = '';
            try { url = typeof input === 'string' ? input : (input && input.url ? input.url : ''); } catch (_) {}
            let bodyStr = '';
            try { const bd = init && init.body; bodyStr = (typeof bd === 'string' && bd.length < 4096) ? bd : ''; } catch (_) {}
            const s = url + '&' + bodyStr;

            let maybe = false;
            try {
                maybe = CAT_URL_RE.test(s) || /sajax=|ngmar=|index\.php/i.test(s);
                if (!maybe) {
                    const m = (init && init.method) || (input && input.method) || '';
                    if (/post/i.test(String(m))) maybe = true;
                }
            } catch (_) {}

            const p = _fetch.apply(this, arguments);
            if (!maybe || !ACTIVE) return p;

            return p.then(response => {
                try {
                    const ct = (response.headers.get('content-type') || '').toLowerCase();
                    if (ct && !/json|text|html/.test(ct)) return response;
                    const clone = response.clone();
                    return clone.text().then(text => {
                        let fixed = text;
                        if (maybeChapterText(text)) fixed = processChapterResponse(text, s);
                        else if (maybeCatalogText(text)) fixed = processCatalogResponse(text);
                        if (fixed !== text) {
                            return new Response(fixed, {
                                status: response.status,
                                statusText: response.statusText,
                                headers: response.headers
                            });
                        }
                        return response;
                    }).catch(() => response);
                } catch (_) { return response; }
            });
        };
    }

    /* ═══════════════ DOM 监听与兜底扫描 ═══════════════ */

    const moNodes = new Set();
    let moQueued = false;

    function processAddedNode(node) {
        if (!node || node.nodeType !== 1 || !node.isConnected) return;
        if (inSkipZone(node)) return;

        let found = false;
        if (node.matches && node.matches(UNIT_SEL_ALL)) { translateOne(node); found = true; }
        if (node.querySelectorAll) {
            const els = node.querySelectorAll(UNIT_SEL_ALL);
            if (els.length) { found = true; els.forEach(translateOne); }
        }
        if (found) normalizeInline(node);
    }

    function flushMoQueue() {
        moQueued = false;
        if (!ACTIVE) { moNodes.clear(); return; }

        let n = 0;
        const rest = [];
        for (const node of moNodes) {
            if (n++ >= MO_BUDGET) { rest.push(node); continue; }
            processAddedNode(node);
        }
        moNodes.clear();

        if (rest.length) {
            for (let i = 0; i < rest.length; i++) moNodes.add(rest[i]);
            if (!moQueued) { moQueued = true; requestAnimationFrame(flushMoQueue); }
        }
    }

    const mo = new MutationObserver(mutations => {
        if (!ACTIVE) return;
        for (const m of mutations) {
            const added = m.addedNodes;
            for (let i = 0; i < added.length; i++) {
                const node = added[i];
                if (node.nodeType !== 1) continue;
                if (node.classList && node.classList.contains('stv-b')) continue;
                if (MO_SKIP_TAGS.has(node.tagName)) continue;
                moNodes.add(node);
            }
        }
        if (!moQueued && moNodes.size) { moQueued = true; requestAnimationFrame(flushMoQueue); }
    });

    function fallbackSweep() {
        if (!ACTIVE) return;
        refreshBusy(true);

        if (!BUSY) {
            D.querySelectorAll(CONTENT_SEL).forEach(root => {
                if (states.has(root)) return;
                const html = root.innerHTML;
                if (html && html.length > 200 && hasMark(html)) lazyRender(root, html);
            });
        }

        const els = D.querySelectorAll(UNIT_SEL_ALL);
        if (els.length) {
            const parents = new Set();
            els.forEach(el => {
                if (inSkipZone(el)) return;
                const p = el.parentElement;
                translateOne(el);
                if (p) parents.add(p);
            });
            parents.forEach(p => normalizeInline(p));
        }

        applyTitleDom();
    }

    let sweepTimer = 0;
    function scheduleSweep() {
        if (sweepTimer) return;
        sweepTimer = setTimeout(() => { sweepTimer = 0; fallbackSweep(); }, 60);
    }

    function standDown() {
        ACTIVE = false;
        restoreAllRaw();
        moNodes.clear();
        try { mo.disconnect(); } catch (_) {}
        if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = 0; }
        clearMirror();
    }

    function boot() {
        if (!ACTIVE) return;
        fallbackSweep();
        if (D.body) mo.observe(D.body, { childList: true, subtree: true });
    }

    if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', boot);
    else setTimeout(boot, 0);

    W.addEventListener('load', () => { setTimeout(fallbackSweep, 120); });

    W.addEventListener('pagehide', () => { try { writeCatCache(); } catch (_) {} });

    D.addEventListener('visibilitychange', () => {
        if (D.visibilityState === 'hidden') { try { writeCatCache(); } catch (_) {} return; }
        scheduleSweep();
    });

    try {
        ['pushState', 'replaceState'].forEach(method => {
            const original = history[method];
            if (typeof original === 'function') {
                history[method] = function () {
                    const ret = original.apply(this, arguments);
                    scheduleSweep();
                    return ret;
                };
            }
        });
        W.addEventListener('popstate', scheduleSweep);
    } catch (_) {}

    // 若稍后检测到其它引擎（例如抓取器内置引擎）已接管，本实例静默让位
    setTimeout(() => { if (instNo > 1 || (Number(W.__stvZhEngineCount) || 1) > 1 && instNo > 1) standDown(); }, 0);

    /* ═══════════════ 对外桥接 ═══════════════ */

    try {
        if (typeof W.__stvFixCatalog !== 'function') W.__stvFixCatalog = processCatalogResponse;
        if (typeof W.__stvFixChapter !== 'function') W.__stvFixChapter = processChapterResponse;
        if (typeof W.__stvFixHtml !== 'function') W.__stvFixHtml = simpleTransform;
        if (typeof W.__stvCatCache !== 'function') W.__stvCatCache = loadCatCache;

        W.__stvZhCompat = {
            version: VER,
            standby: false,
            active: () => ACTIVE,
            isBusy: () => BUSY,
            refresh: () => refreshBusy(true),
            setBusy: v => {
                if (v === null || v === undefined) { forced = null; }
                else { forced = !!v; forcedAt = Date.now(); }
                refreshBusy(true);
                return BUSY;
            },
            release: () => { forced = null; refreshBusy(true); return BUSY; },
            restoreRaw: () => { restoreAllRaw(); return true; },
            optimize: () => { if (ACTIVE && !BUSY) fallbackSweep(); return !BUSY; },
            standDown: standDown
        };

        W.__stvZhEngine = { version: VER, index: instNo, at: Date.now() };
    } catch (_) {}
})();
