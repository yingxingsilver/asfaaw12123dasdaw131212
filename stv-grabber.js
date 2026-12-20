// ==UserScript==
// @name         STV Chapter Grabber (中文抓取下载器)
// @namespace    stv-chapter-grabber
// @version      1.1.0
// @description  sangtacviet 中文原文还原 + 章节抓取下载控制台。就绪校验：验证码/CF/加载占位（spinner、Nhấp vào để tải chương）未消失绝不落盘；自动点击加载、正文稳定性双校验、失败可重试。章节文件 schema v2 自描述，无需 manifest 即可合并。目录秒取、范围匹配、模糊搜索、逐章下载（间隔≥500ms）、断点续传、任务期自动关闭渲染优化，移动端完整适配。
// @match        *://sangtacviet.com/*
// @match        *://sangtacviet.vip/*
// @match        *://sangtacviet.app/*
// @match        *://*.sangtacviet.com/*
// @match        *://*.sangtacviet.vip/*
// @match        *://*.sangtacviet.app/*
// @run-at       document-start
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_download
// @grant        unsafeWindow
// ==/UserScript==

(function () {
    'use strict';

    const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;
    const D = document;
    const VER = '1.1.0';
    const SCHEMA = 'stv-chapter/2';

    const NS = 'STV_G1_';
    const K_JOB = NS + 'Job';
    const K_PROG = NS + 'Prog';
    const K_OPTS = NS + 'Opts';
    const K_CAT = NS + 'Cat_';
    const K_BUSY = 'STV_DL_BUSY';
    const K_MIRROR = 'STV_G1_State';

    const GAP_MIN = 500;
    const CAT_VER = 4;
    const MAX_RESP = 4000000;

    /* ═════════════ 存储 ═════════════ */

    const hasGet = typeof GM_getValue === 'function';
    const hasSet = typeof GM_setValue === 'function';

    function sGet(k, d) {
        try { if (hasGet) { const v = GM_getValue(k, null); return (v === null || v === undefined) ? d : v; } } catch (_) {}
        try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; }
    }
    function sSet(k, v) {
        try { if (hasSet) { GM_setValue(k, v); return; } } catch (_) {}
        try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {}
    }
    function sDel(k) {
        try { if (typeof GM_deleteValue === 'function') GM_deleteValue(k); } catch (_) {}
        try { localStorage.removeItem(k); } catch (_) {}
    }

    /* ═════════════ 工具 ═════════════ */

    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    function fnv1a32(s) {
        let h = 2166136261;
        for (let i = 0; i < s.length; i++) { h = (h ^ s.charCodeAt(i)) >>> 0; h = Math.imul(h, 16777619) >>> 0; }
        return h.toString(16);
    }
    function normUrl(u) { return String(u || '').split('#')[0].trim().replace(/\/+$/, '') + '/'; }
    function safeName(s, max) {
        return String(s == null ? '' : s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max || 46) || 'book';
    }
    function decodeEntities(s) {
        return String(s == null ? '' : s).replace(/&#183;/g, '·').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
    }
    function fmtDur(ms) {
        if (!isFinite(ms) || ms <= 0) return '--';
        const s = Math.round(ms / 1000), h = (s / 3600) | 0, m = ((s % 3600) / 60) | 0, ss = s % 60;
        if (h) return h + '时' + String(m).padStart(2, '0') + '分';
        if (m) return m + '分' + String(ss).padStart(2, '0') + '秒';
        return ss + '秒';
    }
    const ric = W.requestIdleCallback ? fn => W.requestIdleCallback(fn, { timeout: 150 }) : fn => setTimeout(fn, 1);

    /* ═════════════ 页面信息 ═════════════ */

    function getBookInfo() {
        let p;
        try { p = location.pathname.split('/').filter(Boolean); } catch (_) { return null; }
        if (p.length < 4 || p[0] !== 'truyen') return null;
        const base = location.origin + '/truyen/' + p[1] + '/' + p[2] + '/' + p[3];
        return {
            source: p[1], bookId: p[3], chapId: p.length >= 5 ? p[4] : '',
            key: p[1] + '_' + p[3], base: base, catalogUrl: base + '/',
            isCatalog: p.length === 4, isChapter: p.length >= 5
        };
    }
    function getBookName() {
        try { if (W.bookinfo && W.bookinfo.name) return String(W.bookinfo.name).trim(); } catch (_) {}
        const el = D.getElementById('book_name2') || D.querySelector('.book-title h1, h1');
        const t = el ? (el.textContent || '').trim() : '';
        return t || (D.title || '').replace(/[-–—|].*$/, '').trim();
    }
    function getBookAuthor() { try { return (W.bookinfo && W.bookinfo.author) ? String(W.bookinfo.author).trim() : ''; } catch (_) { return ''; } }
    function buildUrl(base, id) {
        let b = String(base || '').trim().replace(/\/+$/, '');
        const m = b.match(/^(https?:\/\/[^/]+\/truyen\/[^/]+\/\d+\/\d+)/);
        if (m) b = m[1];
        return b + '/' + id + '/';
    }
    function bookIdFromPath(p) { const m = /\/truyen\/[^/]+\/\d+\/(\d{3,10})/i.exec(p || ''); return m ? m[1] : ''; }
    function currentBookKey() { try { return bookIdFromPath(location.pathname) || 'misc'; } catch (_) { return 'misc'; } }

    /* ═════════════ 文本规整 ═════════════ */

    const RE_WS = /[\u00a0\r\n\t]+| {2,}/g;
    const RE_ANY_CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;
    const RE_HAN_HAN = /([\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])\s+(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/g;
    const RE_HAN_PUNCT = /([\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])\s+(?=[\u3000-\u303F\uFF00-\uFFEF.,!?;:"'\]\[\()~…—–-])/g;
    const RE_PUNCT_HAN = /([\u3000-\u303F\uFF00-\uFFEF.,!?;:"'\]\[\()~…—–-])\s+(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/g;
    const RE_CJKP_WS = /([\u3000-\u303F\uFF00-\uFFEF])\s+/g;
    const RE_WS_CJKP = /\s+([\u3000-\u303F\uFF00-\uFFEF])/g;

    function cleanText(s) {
        if (!s) return '';
        if (typeof s !== 'string') s = String(s);
        s = s.replace(RE_WS, ' ');
        if (RE_ANY_CJK.test(s)) {
            s = s.replace(RE_HAN_HAN, '$1').replace(RE_HAN_PUNCT, '$1').replace(RE_PUNCT_HAN, '$1')
                .replace(RE_CJKP_WS, '$1').replace(RE_WS_CJKP, '$1');
        }
        return s.trim();
    }

    const WATERMARK_RE = /Bạn đang đọc|Người mua|bản lưu trong hệ thống|Vì\s+vấn\s+đề\s+nội\s+dung|nguồn\s+này\s+không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc|không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc|Đọc trên web|ủng hộ website|chất lượng dịch cao/i;
    const LOAD_PROMPT_RE = /Nhấp\s+vào\s+để\s+tải|Nhấn\s+vào\s+để\s+tải|Bấm\s+vào\s+để\s+tải|Nhấp\s+chuột\s+để\s+tải|Đang\s+tải|Đang\s+xử\s+lý|Vui\s+lòng\s+(?:chờ|đợi)|Tải\s+(?:chương|nội\s+dung)|点击加载|加载中|正在加载|Loading\s*\.{0,3}|function\s*\(\s*\)/i;
    const SPINNER_SEL = '.spinner-border,.spinner-grow,[class*="spinner"],.fa-spinner,.fa-circle-notch,.loading,[class*="loading"]';
    const BLOCK_TAGS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TR', 'TD', 'TH', 'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'CENTER', 'FORM', 'FIELDSET']);
    const JOIN_TAGS = new Set(['I', 'SPAN', 'B', 'EM', 'STRONG', 'A', 'FONT', 'U', 'S']);
    const UNIT_SEL = 'i[t],i[v]';
    const UNIT_SEL_ALL = 'i[t], i[v], i[id^="ran"]';
    const MARK_RE = /<i\s[^>]*(?:\bt\s*=\s*['"][^'"]|id\s*=\s*['"]ran)/i;

    function hasMark(html) { return typeof html === 'string' && html.indexOf('<i') !== -1 && MARK_RE.test(html); }

    function stripTags(html, open, close) {
        let s = html, idx;
        while ((idx = s.indexOf(open)) !== -1) {
            const end = s.indexOf(close, idx + open.length);
            if (end === -1) { s = s.slice(0, idx); break; }
            s = s.slice(0, idx) + s.slice(end + close.length);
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
    function removeWatermark(root) {
        if (!root || !root.querySelectorAll) return;
        const els = root.querySelectorAll('p,div,span,center,section,font,h1,h2,h3,h4');
        for (let i = els.length - 1; i >= 0; i--) {
            const el = els[i];
            if (el.querySelector('img')) continue;
            const t = (el.textContent || '').trim();
            if (!t || t.length > 300) continue;
            if (WATERMARK_RE.test(t)) {
                const p = el.parentElement;
                el.remove();
                if (p && /^(P|DIV|SECTION|CENTER)$/.test(p.tagName) && !p.textContent.trim() && !p.querySelector('img')) p.remove();
            }
        }
    }
    function removeLoadPrompt(root) {
        const els = root.querySelectorAll('center,div,span,p,a,button');
        for (let i = els.length - 1; i >= 0; i--) {
            const el = els[i];
            if (el.querySelector('i[t],i[id^="ran"],img')) continue;
            const t = (el.textContent || '').trim();
            if (t && t.length < 90 && LOAD_PROMPT_RE.test(t)) el.remove();
        }
    }
    function translateTEl(el) {
        const cls = el.getAttribute('class') || '';
        if (/^fa[rsbl]?\b/i.test(cls)) { el.remove(); return; }
        const zh = cleanText(el.getAttribute('t') || '');
        if (!zh) { el.remove(); return; }
        el.textContent = zh;
        el.removeAttribute('t'); el.removeAttribute('h'); el.removeAttribute('v'); el.removeAttribute('p');
    }
    function translateRanEl(el) {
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
        let n;
        while ((n = walker.nextNode())) {
            const old = n.nodeValue, val = cleanText(old);
            if (val !== old) n.nodeValue = val;
            if (!val) {
                let p = n.previousSibling;
                while (p && p.nodeType === 3 && !p.nodeValue.trim()) p = p.previousSibling;
                let x = n.nextSibling;
                while (x && x.nodeType === 3 && !x.nodeValue.trim()) x = x.nextSibling;
                if (isJoinable(p) && isJoinable(x)) drop.push(n);
            }
        }
        for (let i = 0; i < drop.length; i++) if (drop[i].parentNode) drop[i].remove();
    }
    function buildText(root) {
        const w = D.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null);
        const out = [];
        let n;
        while ((n = w.nextNode())) {
            if (n.nodeType === 3) { if (n.nodeValue) out.push(n.nodeValue); }
            else if (n.tagName === 'BR') out.push('\n');
            else if (BLOCK_TAGS.has(n.tagName)) out.push('\n');
        }
        return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').trim();
    }

    /* ═════════════ 任务状态（拆分存储，逐章只写小进度） ═════════════ */

    let JOB = null, PROG = null, BUSY = false;

    function loadJob() {
        if (JOB) return JOB;
        const j = sGet(K_JOB, null);
        JOB = (j && j.v === 1 && Array.isArray(j.items) && j.items.length) ? j : null;
        return JOB;
    }
    function loadProg() {
        if (PROG) return PROG;
        const p = sGet(K_PROG, null);
        PROG = (p && p.v === 1) ? p : null;
        return PROG;
    }
    function taskActive() {
        const j = loadJob(), p = loadProg();
        return !!(j && p && p.running && !p.paused && p.index < j.items.length);
    }
    function saveProg() {
        if (PROG) { PROG.updatedAt = Date.now(); sSet(K_PROG, PROG); }
        syncBusy();
    }
    function syncBusy() {
        const b = taskActive();
        BUSY = b;
        try { localStorage.setItem(K_BUSY, b ? '1' : '0'); } catch (_) {}
        try {
            localStorage.setItem(K_MIRROR, JSON.stringify({
                v: 1, running: !!(PROG && PROG.running), paused: !!(PROG && PROG.paused),
                index: PROG ? PROG.index : 0, total: JOB ? JOB.items.length : 0,
                bookKey: JOB ? JOB.bookKey : ''
            }));
        } catch (_) {}
        try { if (W.__stvZhCompat && typeof W.__stvZhCompat.setBusy === 'function') W.__stvZhCompat.setBusy(b); } catch (_) {}
        try { W.dispatchEvent(new CustomEvent('stv-dl-busy', { detail: b })); } catch (_) {}
    }
    function active() { return !!(PROG && PROG.running && !PROG.paused && JOB && PROG.index < JOB.items.length); }

    function defaultOpts() {
        return { delay: 500, waitSec: 45, minChars: 20, retries: 1, format: 'both', autoClick: true, manifest: false, skipVip: false, prefix: '' };
    }
    function readOpts() {
        const o = sGet(K_OPTS, null), d = defaultOpts();
        if (!o || typeof o !== 'object') return d;
        return {
            delay: clamp(Number(o.delay) || 500, GAP_MIN, 8000),
            waitSec: clamp(Number(o.waitSec) || 45, 10, 240),
            minChars: clamp(Number(o.minChars) || 20, 4, 500),
            retries: clamp(Number(o.retries) || 0, 0, 3),
            format: ['both', 'text', 'html'].indexOf(o.format) >= 0 ? o.format : 'both',
            autoClick: o.autoClick !== false,
            manifest: !!o.manifest,
            skipVip: !!o.skipVip,
            prefix: String(o.prefix || '')
        };
    }
    let OPTS = readOpts();
    function writeOpts() { sSet(K_OPTS, OPTS); }

    loadJob(); loadProg(); syncBusy();

    /* ═════════════ 还原引擎（已有汉化器则完全让位，零重复挂钩） ═════════════ */

    const ENGINE_OWNED = typeof W.__stvFixHtml !== 'function';
    try { W.__stvZhEngineCount = (Number(W.__stvZhEngineCount) || 0) + 1; } catch (_) {}

    const LOW_END = (navigator.deviceMemory && navigator.deviceMemory <= 2) || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2);
    const FIRST_SCREEN = LOW_END ? 3 : 6;
    const IO_MARGIN = LOW_END ? '400px 0px' : '800px 0px';
    const BATCH_FALLBACK = LOW_END ? 8 : 15;
    const MO_BUDGET = LOW_END ? 150 : 400;
    const CONTENT_SEL = '#maincontent, [id^="cld-"]';
    const UI_SEL = '#stv-dw,#stv-hud,#stv-fab,#stv-toasts,#stv-modal,#novel-worker-drawer,#novel-worker-fab,#stv-emergency-stop';
    const CONTENT_ID_RE = /^(maincontent|cld-)/;
    const MO_SKIP = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'IMG', 'BR', 'HR', 'INPUT', 'IFRAME']);

    let suppressSet = false, styleInjected = false;
    const states = new WeakMap();
    const activeRoots = new Set();
    let NATIVE_SET = null, tpl = null, parser = null;

    if (ENGINE_OWNED) {
        NATIVE_SET = Object.getOwnPropertyDescriptor(W.Element.prototype, 'innerHTML').set;
        tpl = D.createElement('template');
        parser = new DOMParser();
    }

    function safeSet(el, html) { suppressSet = true; try { NATIVE_SET.call(el, html); } finally { suppressSet = false; } }
    function inSkipZone(el) {
        if (!el || el.nodeType !== 1) return true;
        try { return !!(el.closest && (el.closest(CONTENT_SEL) || el.closest(UI_SEL))); } catch (_) { return false; }
    }
    function isContentContainer(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.id && CONTENT_ID_RE.test(el.id)) return true;
        return !!(el.closest && el.closest('#inner') && el.classList && el.classList.contains('contentbox'));
    }
    function injectStyles() {
        if (styleInjected) return;
        styleInjected = true;
        const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) && !W.MSStream;
        const el = D.createElement('style');
        el.textContent = '.stv-b{' + (ios ? '' : 'content-visibility:auto;contain-intrinsic-size:auto 1.6em;') +
            'margin:0 0 1em;line-height:1.7;word-break:break-word}.stv-b img{max-width:100%;height:auto;display:block;margin:.5em auto}';
        (D.head || D.documentElement).appendChild(el);
    }
    function parseRoot(html) {
        NATIVE_SET.call(tpl, html);
        const r = tpl.content;
        if (r.childNodes.length || !html.length) return r;
        try { return parser.parseFromString(html, 'text/html').body; } catch (_) { return r; }
    }
    function rootHtml(r) { return r === tpl.content ? tpl.innerHTML : r.innerHTML; }
    function simpleTransform(html) {
        try {
            const c = stripNoise(html), r = parseRoot(c);
            r.querySelectorAll('script,style').forEach(n => n.remove());
            removeWatermark(r);
            r.querySelectorAll(UNIT_SEL).forEach(translateTEl);
            r.querySelectorAll('i[id^="ran"]').forEach(translateRanEl);
            normalizeInline(r);
            return rootHtml(r);
        } catch (_) { return html; }
    }
    function transform(raw) {
        const c = stripNoise(raw), r = parseRoot(c);
        r.querySelectorAll('script,style').forEach(n => n.remove());
        removeWatermark(r);
        r.querySelectorAll(UNIT_SEL).forEach(translateTEl);
        r.querySelectorAll('i[id^="ran"]').forEach(translateRanEl);
        normalizeInline(r);
        const blocks = [];
        let buf = [];
        const flush = () => {
            if (!buf.length) return;
            let h = '';
            for (let i = 0; i < buf.length; i++) h += buf[i].nodeType === 3 ? buf[i].textContent : buf[i].outerHTML;
            buf = [];
            h = cleanText(h);
            if (h) blocks.push(h);
        };
        const ch = r.childNodes;
        for (let i = 0; i < ch.length; i++) {
            const n = ch[i];
            if (n.nodeType === 3) buf.push(n);
            else if (n.nodeType === 1) {
                if (n.tagName === 'BR') flush();
                else if (BLOCK_TAGS.has(n.tagName)) { flush(); const h = cleanText(n.outerHTML); if (h) blocks.push(h); }
                else buf.push(n);
            }
        }
        flush();
        return blocks;
    }
    let pxPerChar = 27 / 55;
    function lazyRender(container, raw) {
        if (BUSY) { safeSet(container, raw); return; }
        injectStyles();
        const old = states.get(container);
        if (old) { if (old.io) old.io.disconnect(); if (old.timer) clearTimeout(old.timer); }
        const st = { io: null, parts: null, rendered: 0, total: 0, timer: 0, raw: raw };
        states.set(container, st);
        activeRoots.add(container);
        safeSet(container, '<div class="stv-b" style="color:#999;font-size:14px">Loading...</div>');
        st.timer = setTimeout(() => {
            if (states.get(container) !== st || st.rendered) return;
            try { safeSet(container, stripNoise(raw)); } catch (_) { safeSet(container, raw); }
        }, 3000);
        ric(() => {
            if (states.get(container) !== st) return;
            clearTimeout(st.timer); st.timer = 0;
            if (BUSY) { states.delete(container); activeRoots.delete(container); safeSet(container, raw); return; }
            let parts;
            try { parts = transform(raw); } catch (_) { safeSet(container, stripNoise(raw)); return; }
            if (!parts.length) { safeSet(container, ''); return; }
            st.parts = parts; st.total = parts.length;
            const first = Math.min(parts.length, FIRST_SCREEN);
            const frag = D.createDocumentFragment(), pending = [];
            for (let i = 0; i < parts.length; i++) {
                const div = D.createElement('div');
                div.className = 'stv-b';
                if (i < first) { safeSet(div, parts[i]); st.rendered++; }
                else {
                    div.style.minHeight = Math.max(27, Math.ceil(parts[i].length * pxPerChar)) + 'px';
                    div.setAttribute('data-i', i);
                    pending.push(div);
                }
                frag.appendChild(div);
            }
            safeSet(container, '');
            container.appendChild(frag);
            if (first >= parts.length) { st.parts = null; st.raw = null; return; }
            if ('IntersectionObserver' in W) {
                let q = [], raf = 0;
                st.io = new IntersectionObserver(es => {
                    for (const e of es) if (e.isIntersecting) { q.push(e.target); st.io.unobserve(e.target); }
                    if (!q.length || raf) return;
                    raf = requestAnimationFrame(() => {
                        raf = 0;
                        if (states.get(container) !== st) return;
                        const b = q; q = [];
                        for (const nd of b) {
                            const i = nd.getAttribute('data-i');
                            if (i == null) continue;
                            nd.removeAttribute('data-i'); nd.style.minHeight = '';
                            safeSet(nd, st.parts[Number(i)]); st.rendered++;
                        }
                        if (st.rendered >= st.total) { st.parts = null; st.raw = null; if (st.io) { st.io.disconnect(); st.io = null; } }
                    });
                }, { root: null, rootMargin: IO_MARGIN, threshold: 0 });
                for (const nd of pending) st.io.observe(nd);
            } else {
                let cur = first;
                const step = () => {
                    if (states.get(container) !== st) return;
                    const end = Math.min(cur + BATCH_FALLBACK, parts.length);
                    for (; cur < end; cur++) {
                        const nd = container.children[cur];
                        if (nd && nd.hasAttribute('data-i')) { nd.removeAttribute('data-i'); nd.style.minHeight = ''; safeSet(nd, parts[cur]); st.rendered++; }
                    }
                    if (cur < parts.length) setTimeout(step, 50); else { st.parts = null; st.raw = null; }
                };
                setTimeout(step, 50);
            }
        });
    }
    function restoreAllRaw() {
        activeRoots.forEach(el => {
            const st = states.get(el);
            if (!el.isConnected || !st) { activeRoots.delete(el); states.delete(el); return; }
            if (st.io) { try { st.io.disconnect(); } catch (_) {} }
            if (st.timer) clearTimeout(st.timer);
            if (typeof st.raw === 'string') { try { safeSet(el, st.raw); } catch (_) {} }
            states.delete(el); activeRoots.delete(el);
        });
    }

    /* ═════════════ 目录处理 ═════════════ */

    const HAN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
    const SEP_ENTRY = /-\s*\/\s*\/\s*-/;
    const SEP_FIELD = /-\s*\/\s*-/;
    const SLASH_ESC = /\\+\//g;
    const CN_NUM_RE = /^(?:第)?[0-9〇零一二三四五六七八九十百千两]+[章节卷回]/;
    const ORI_KEYS = ['oridata', 'orichapterlist', 'orilist', 'origindata', 'rawdata', 'original'];
    const DATA_KEYS = ['data', 'chapterlist', 'chaplist', 'list', 'chapters'];
    const CAT_URL_RE = /sajax=(?:getchapterlist|chapterlist|getchap|listchapter|listchap|catalog)|ngmar=(?:chapterlist|getchapterlist)|\/(?:chapterlist|catalog)|danh[-_]sach/i;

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

    const unesc = s => (typeof s === 'string' && s.indexOf('\\') !== -1) ? s.replace(SLASH_ESC, '/') : s;
    const reslash = s => s.replace(/\//g, '\\/');
    const hasHan = s => HAN_RE.test(s);
    function looksLikeCatalog(s) {
        if (typeof s !== 'string' || s.length < 20) return false;
        if (s.indexOf('-/-') === -1 && s.indexOf('\\/') === -1) return false;
        const u = unesc(s);
        return /-\s*\/\s*-/.test(u) && /\d{4,12}/.test(u);
    }
    function findKey(o, names) {
        const ks = Object.keys(o);
        for (let i = 0; i < ks.length; i++) if (names.indexOf(ks[i].trim().toLowerCase()) !== -1) return ks[i];
        return null;
    }
    function normIndexSpace(t) { return CN_NUM_RE.test(t) ? t : t.replace(/^(\d{1,5}[.、．]?)\s*(?=\S)/, '$1 '); }
    function cleanCatalogTitle(t) {
        t = cleanText(t).replace(/(\d)\s+(?=\d)/g, '$1');
        t = t.replace(/^((?:第)?[0-9〇零一二三四五六七八九十百千两]+[章节卷回])(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/, '$1 ');
        t = t.replace(/^(番外[0-9]*)(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/, '$1 ');
        return normIndexSpace(t);
    }
    function vnTitle(t) {
        t = cleanText(t);
        for (let i = 0; i < CAT_RULES.length; i++) t = t.replace(CAT_RULES[i][0], CAT_RULES[i][1]);
        return normIndexSpace(cleanText(t));
    }
    function rebuildCatalog(s, fn, col) {
        const trailing = /-\s*\/\s*\/\s*-\s*$/.test(s);
        const ents = s.split(SEP_ENTRY), out = [];
        for (let e = 0; e < ents.length; e++) {
            const ent = ents[e].trim();
            if (!ent) continue;
            const f = ent.split(SEP_FIELD);
            if (f.length === 2) {
                const id2 = f[0].replace(/\s+/g, '');
                if (/^\d{4,12}$/.test(id2)) {
                    const t2 = fn(f[1]);
                    if (t2) { out.push(id2 + '-/-' + t2); if (col) { col.m[id2] = t2; if (!col.n) col.f = id2; col.l = id2; col.n++; } }
                    continue;
                }
                out.push(ent); continue;
            }
            if (f.length < 3) { out.push(ent); continue; }
            const head = f[0].replace(/\s+/g, ''), id = f[1].replace(/\s+/g, '');
            if (!/^\d{4,12}$/.test(id)) { out.push(ent); continue; }
            let title = f[2], flag = '';
            if (f.length > 3) {
                const fl = f.slice(3).join('-/-').replace(/\s+/g, '');
                if (/^(?:un)?vip$/i.test(fl)) flag = fl.toLowerCase(); else title = f.slice(2).join('-/-');
            }
            title = fn(title);
            if (!title) continue;
            out.push(head + '-/-' + id + '-/-' + title + (flag ? '-/-' + flag : ''));
            if (col) { col.m[id] = title; if (!col.n) col.f = id; col.l = id; col.n++; }
        }
        return out.join('-//-') + (trailing ? '-//-' : '');
    }
    function fixCatalogValue(v, col) {
        const escd = typeof v === 'string' && v.indexOf('\\/') !== -1;
        const u = unesc(v);
        const out = hasHan(u) ? rebuildCatalog(u, cleanCatalogTitle, col) : rebuildCatalog(u, vnTitle);
        return escd ? reslash(out) : out;
    }
    function parseJsonLoose(text) {
        let s = text;
        if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
        s = s.trim();
        let o = null;
        try { o = JSON.parse(s); } catch (_) {}
        if (typeof o === 'string') { try { const p = JSON.parse(o); if (p && typeof p === 'object') o = p; } catch (_) {} }
        if (o && typeof o === 'object') return o;
        const a = s.indexOf('{'), b = s.lastIndexOf('}');
        if (a !== -1 && b > a) { try { const p = JSON.parse(s.slice(a, b + 1)); if (p && typeof p === 'object') return p; } catch (_) {} }
        return null;
    }
    function processCatalogObject(obj) {
        let changed = false;
        const walk = o => {
            if (!o || typeof o !== 'object') return;
            let hO = '', hD = '';
            const ok = findKey(o, ORI_KEYS);
            if (ok && typeof o[ok] === 'string' && looksLikeCatalog(o[ok]) && hasHan(unesc(o[ok]))) {
                const col = { m: {}, n: 0, f: '', l: '' };
                let fx = null;
                try { fx = fixCatalogValue(o[ok], col); } catch (_) {}
                if (fx) {
                    hO = ok;
                    if (fx !== o[ok]) { o[ok] = fx; changed = true; }
                    const dk = findKey(o, DATA_KEYS);
                    if (dk) { hD = dk; if (typeof o[dk] === 'string' && o[dk] !== fx) { o[dk] = fx; changed = true; } }
                    else { o.data = fx; hD = 'data'; changed = true; }
                    if (col.n) storeZhCatalog(col);
                }
            }
            const ks = Object.keys(o);
            for (let i = 0; i < ks.length; i++) {
                const k = ks[i];
                if (k === hO || k === hD) continue;
                const v = o[k];
                if (typeof v === 'string') {
                    if (looksLikeCatalog(v)) { let nv = v; try { nv = fixCatalogValue(v); } catch (_) {} if (nv !== v) { o[k] = nv; changed = true; } }
                } else if (v && typeof v === 'object') walk(v);
            }
        };
        walk(obj);
        return changed;
    }
    function processCatalogResponse(text) {
        if (!text || text.length > MAX_RESP) return text;
        const escd = text.indexOf('\\/') !== -1;
        const obj = parseJsonLoose(text);
        if (obj) {
            if (!processCatalogObject(obj)) return text;
            let out = JSON.stringify(obj);
            return escd ? reslash(out) : out;
        }
        const u = unesc(text);
        if (looksLikeCatalog(u) && hasHan(u)) {
            try {
                const col = { m: {}, n: 0, f: '', l: '' };
                let out = rebuildCatalog(u, cleanCatalogTitle, col);
                if (col.n) storeZhCatalog(col);
                return escd ? reslash(out) : out;
            } catch (_) {}
        }
        return text;
    }
    const maybeCatalog = t => typeof t === 'string' && t.length > 40 && t.length <= MAX_RESP &&
        (t.indexOf('oridata') !== -1 || t.indexOf('-/-') !== -1 || t.indexOf('-\\/-') !== -1);

    /* 中文目录缓存（供 chaptername 与标题回填） */
    const ZH_KEY = 'stv_zh_cat_v1';
    let zhCache = null, zhPending = false;
    function loadZh() {
        if (zhCache) return zhCache;
        zhCache = { v: 1, books: {} };
        try { const r = localStorage.getItem(ZH_KEY); if (r) { const o = JSON.parse(r); if (o && o.v === 1 && o.books) zhCache = o; } } catch (_) {}
        return zhCache;
    }
    function storeZhCatalog(col) {
        try {
            const c = loadZh(), k = currentBookKey(), sig = col.n + '|' + col.f + '|' + col.l;
            const old = c.books[k];
            if (old && old.s === sig) { old.t = Date.now(); return; }
            c.books[k] = { t: Date.now(), s: sig, c: col.m };
            if (!zhPending) {
                zhPending = true;
                setTimeout(() => ric(() => {
                    zhPending = false;
                    try {
                        const ks = Object.keys(c.books).sort((a, b) => (c.books[a].t || 0) - (c.books[b].t || 0));
                        while (ks.length > 10) delete c.books[ks.shift()];
                        localStorage.setItem(ZH_KEY, JSON.stringify(c));
                    } catch (_) {}
                }), 900);
            }
        } catch (_) {}
    }
    function zhById(id) {
        const c = loadZh(), k = currentBookKey(), b = c.books[k];
        if (b && b.c && b.c[id]) return b.c[id];
        for (const kk in c.books) { if (kk === k) continue; const bb = c.books[kk]; if (bb && bb.c && bb.c[id]) return bb.c[id]; }
        return '';
    }

    /* 章节标题（仅空闲时改写，任务期不动 DOM） */
    const CH_MARK = /"chaptername\s*"\s*:\s*"/i;
    const ID_PARAM = /(?:chapterid|chapter_id|chapid|chapter|chap|cid)\s*[=:;]\s*(\d{4,12})/gi;
    const LOOSE_ID = /\d{5,12}/g;
    let lastCh = null, titleTimer = 0;
    const maybeChapter = t => typeof t === 'string' && t.length > 20 && t.length <= MAX_RESP && t.indexOf('chaptername') !== -1;
    function jsonSpan(text, re) {
        const m = re.exec(text);
        if (!m) return null;
        const s = m.index + m[0].length;
        let i = s;
        while (i < text.length) { const c = text.charCodeAt(i); if (c === 92) { i += 2; continue; } if (c === 34) break; i++; }
        return i >= text.length ? null : { s: s, e: i };
    }
    function resolveChapter(req, head) {
        const ids = [], seen = Object.create(null);
        let skip = '';
        try { skip = bookIdFromPath(location.pathname); } catch (_) {}
        const push = v => { if (v && v !== skip && !seen[v]) { seen[v] = 1; ids.push(v); } };
        let m;
        if (req) { ID_PARAM.lastIndex = 0; while ((m = ID_PARAM.exec(req))) push(m[1]); }
        if (head) { ID_PARAM.lastIndex = 0; while ((m = ID_PARAM.exec(head))) push(m[1]); }
        if (req) { LOOSE_ID.lastIndex = 0; while ((m = LOOSE_ID.exec(req))) push(m[0]); }
        try { LOOSE_ID.lastIndex = 0; while ((m = LOOSE_ID.exec(location.pathname))) push(m[0]); } catch (_) {}
        for (let i = 0; i < ids.length; i++) { const t = zhById(ids[i]); if (t) return t; }
        return '';
    }
    function processChapterResponse(text, req) {
        if (BUSY || !maybeChapter(text)) return text;
        const sp = jsonSpan(text, CH_MARK);
        if (!sp) return text;
        const inner = text.slice(sp.s, sp.e);
        let vn = inner;
        try { vn = JSON.parse('"' + inner + '"'); } catch (_) {}
        vn = String(vn).trim();
        const head = text.slice(0, 800);
        const zh = resolveChapter(req, head);
        lastCh = { vn: vn, zh: zh };
        if (!zh) return text;
        let ins = JSON.stringify(zh).slice(1, -1);
        if (/\n$/.test(inner)) ins += '\n';
        if (text.indexOf('\\/') !== -1) ins = ins.replace(/\//g, '\\/');
        if (ins === inner) return text;
        scheduleTitle();
        return text.slice(0, sp.s) + ins + text.slice(sp.e);
    }
    function scheduleTitle() { if (!titleTimer) titleTimer = setTimeout(() => { titleTimer = 0; applyTitle(); }, 140); }
    function applyTitle() {
        if (BUSY || !lastCh || !lastCh.zh || !lastCh.vn || lastCh.vn === lastCh.zh) return;
        const vn = lastCh.vn, zh = lastCh.zh;
        try { if (D.title && D.title.indexOf(vn) !== -1) D.title = D.title.split(vn).join(zh); } catch (_) {}
        const els = D.querySelectorAll('h1,h2,h3,[id*="chaptername"],[class*="chaptername"],[class*="chap-name"],[class*="chapter-name"]');
        for (let i = 0; i < els.length && i < 30; i++) {
            const el = els[i];
            if (el.children.length) continue;
            const t = (el.textContent || '').trim();
            if (!t || t.length > 200 || t === zh) continue;
            if (t === vn) el.textContent = zh;
            else if (t.indexOf(vn) !== -1 && t.length <= vn.length + 40) el.textContent = t.split(vn).join(zh);
        }
    }

    /* ═════════════ 目录捕获 + 网络钩子 ═════════════ */

    const captures = new Map();
    function catReqKey(u, b) {
        const s = String(u || '') + '&' + String(b || '');
        const h = /[?&]h=([^&]+)/.exec(s), id = /[?&]bookid=([^&]+)/.exec(s);
        if (!h || !id) return '';
        try { return decodeURIComponent(h[1]) + '_' + decodeURIComponent(id[1]); } catch (_) { return h[1] + '_' + id[1]; }
    }
    function rememberCatalog(u, b, text) {
        try {
            if (!text || text.length < 20) return;
            const key = catReqKey(u, b);
            if (!key) return;
            const j = parseJsonLoose(text);
            let raw = null;
            if (j && !j.enckey) {
                const ok = findKey(j, ORI_KEYS), dk = findKey(j, DATA_KEYS);
                raw = (ok && typeof j[ok] === 'string') ? j[ok] : (dk && typeof j[dk] === 'string' ? j[dk] : null);
            } else if (looksLikeCatalog(text)) raw = text;
            if (raw) captures.set(key, { raw: unesc(raw), at: Date.now() });
        } catch (_) {}
    }
    function takeCaptured(source, bookId) {
        const r = captures.get(String(source) + '_' + String(bookId));
        return (r && Date.now() - r.at < 600000) ? r.raw : null;
    }

    (function network() {
        const proto = W.XMLHttpRequest.prototype;
        const _open = proto.open, _send = proto.send;
        const dText = Object.getOwnPropertyDescriptor(proto, 'responseText');
        const dResp = Object.getOwnPropertyDescriptor(proto, 'response');

        proto.open = function (m, u) { try { this._gU = String(u || ''); } catch (_) {} return _open.apply(this, arguments); };
        proto.send = function (body) {
            try {
                const u = this._gU || '';
                const b = (typeof body === 'string' && body.length < 4096) ? body : '';
                const s = u + '&' + b;
                if (/sajax=readchapter/.test(s) && /prefetch=true/.test(s)) return;
                this._gR = s; this._gB = b;
                if (ENGINE_OWNED && (maybeCatalog(u) || CAT_URL_RE.test(s) || /sajax=|ngmar=|index\.php/i.test(s))) {
                    if (!this._gHooked) {
                        this._gHooked = true;
                        let done = false, fixed = null;
                        const compute = (self, raw) => {
                            if (done) return fixed === null ? raw : fixed;
                            done = true;
                            try {
                                if (self.status >= 200 && self.status < 300 && typeof raw === 'string') {
                                    let f = raw;
                                    if (maybeChapter(raw)) f = processChapterResponse(raw, self._gR || '');
                                    else if (maybeCatalog(raw)) f = processCatalogResponse(raw);
                                    if (f !== raw) fixed = f;
                                    if (maybeCatalog(f)) rememberCatalog(self._gU || '', self._gB || '', f);
                                }
                            } catch (_) {}
                            return fixed === null ? raw : fixed;
                        };
                        if (dText && dText.get) Object.defineProperty(this, 'responseText', {
                            configurable: true,
                            get() { const r = dText.get.call(this); return this.readyState !== 4 ? r : compute(this, r); }
                        });
                        if (dResp && dResp.get) Object.defineProperty(this, 'response', {
                            configurable: true,
                            get() { const r = dResp.get.call(this); return (this.readyState !== 4 || typeof r !== 'string') ? r : compute(this, r); }
                        });
                    }
                } else if (CAT_URL_RE.test(s)) {
                    this.addEventListener('load', function () {
                        try { if (this.status >= 200 && this.status < 300) rememberCatalog(this._gU || '', this._gB || '', this.responseText); } catch (_) {}
                    }, { once: true });
                }
            } catch (_) {}
            return _send.apply(this, arguments);
        };

        if (W.fetch) {
            const _fetch = W.fetch;
            W.fetch = function (input, init) {
                let url = '', b = '';
                try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (_) {}
                try { const d = init && init.body; b = (typeof d === 'string' && d.length < 4096) ? d : ''; } catch (_) {}
                const s = url + '&' + b;
                const cat = CAT_URL_RE.test(s);
                const maybe = ENGINE_OWNED && (cat || /sajax=|ngmar=|index\.php/i.test(s));
                const p = _fetch.apply(this, arguments);
                if (!cat && !maybe) return p;
                return p.then(resp => {
                    try {
                        const ct = (resp.headers.get('content-type') || '').toLowerCase();
                        if (ct && !/json|text|html/.test(ct)) return resp;
                        return resp.clone().text().then(text => {
                            let f = text;
                            if (ENGINE_OWNED) {
                                if (maybeChapter(text)) f = processChapterResponse(text, s);
                                else if (maybeCatalog(text)) f = processCatalogResponse(text);
                            }
                            if (maybeCatalog(f)) rememberCatalog(url, b, f);
                            if (f !== text) return new Response(f, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
                            return resp;
                        }).catch(() => resp);
                    } catch (_) { return resp; }
                });
            };
        }
    })();

    function catalogApiUrl(source, bookId, force) {
        return location.origin + '/index.php?ngmar=chapterlist&h=' + encodeURIComponent(source) +
            '&bookid=' + encodeURIComponent(bookId) + '&sajax=getchapterlist' + (force ? '&force=true' : '');
    }
    function fetchText(url, timeout) {
        return new Promise((res, rej) => {
            let done = false;
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const t = setTimeout(() => { if (done) return; done = true; try { ctrl && ctrl.abort(); } catch (_) {} rej(new Error('请求超时')); }, timeout);
            const opt = { credentials: 'include', headers: { Accept: 'application/json, text/plain, */*' } };
            if (ctrl) opt.signal = ctrl.signal;
            fetch(url, opt).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
                .then(x => { if (done) return; done = true; clearTimeout(t); res(x); })
                .catch(e => { if (done) return; done = true; clearTimeout(t); rej(new Error((e && e.message) || '网络错误')); });
        });
    }
    async function fetchCatalogRaw(source, bookId, force) {
        if (!force) { const c = takeCaptured(source, bookId); if (c) return c; }
        const url = catalogApiUrl(source, bookId, force);
        const tries = force ? 1 : 2, tmo = force ? 90000 : 15000;
        let err = null;
        for (let i = 0; i < tries; i++) {
            try {
                const txt = await fetchText(url, tmo);
                const j = parseJsonLoose(txt);
                if (!j) throw new Error('响应不是 JSON，请刷新页面重试');
                if (j.enckey) {
                    let log = '';
                    try { log = localStorage.getItem('LOG') || ''; } catch (_) {}
                    if (log && looksLikeCatalog(log)) return unesc(log);
                    throw new Error('目录已加密，请先在页面完成人机验证');
                }
                if (j.code != null && j.code !== 1) throw new Error('站点 code=' + j.code);
                const ok = findKey(j, ORI_KEYS), dk = findKey(j, DATA_KEYS);
                const raw = (ok && typeof j[ok] === 'string') ? j[ok] : (dk && typeof j[dk] === 'string' ? j[dk] : null);
                if (raw == null) throw new Error('响应缺少 oridata/data');
                rememberCatalog(url, '', txt);
                return unesc(raw);
            } catch (e) {
                err = e;
                if (/加密/.test(String(e && e.message))) break;
                if (i < tries - 1) await sleep(700);
            }
        }
        throw err || new Error('目录抓取失败');
    }
    function parseCatalog(raw) {
        const src = unesc(String(raw || ''));
        const segs = src.split('-//-');
        const chapters = [], seen = new Set();
        const stats = { vip: 0, unvip: 0, noflag: 0, empty_title: 0, dup_id: 0, bad_seg: 0 };
        let n = 0;
        for (let i = 0; i < segs.length; i++) {
            const seg = segs[i].trim();
            if (!seg) continue;
            const tk = seg.split('-/-');
            if (tk.length < 3) { stats.bad_seg++; continue; }
            let id = null, idx = -1;
            for (let j = 0; j < tk.length; j++) { const t = tk[j].trim(); if (/^\d{4,12}$/.test(t)) { id = t; idx = j; break; } }
            if (id === null) { stats.bad_seg++; continue; }
            if (seen.has(id)) { stats.dup_id++; continue; }
            seen.add(id);
            let flag = '', hi = tk.length - 1;
            const last = tk[hi].trim().toLowerCase();
            if (last === 'vip' || last === 'unvip') { flag = last; hi--; }
            const parts = [];
            for (let j = idx + 1; j <= hi; j++) { const t = tk[j].trim(); if (t) parts.push(t); }
            let title = decodeEntities(parts.join('-/-').trim().split(/\s+/).filter(Boolean).join(' '));
            title = hasHan(title) ? cleanCatalogTitle(title) : vnTitle(title);
            if (!title) title = zhById(id);
            if (!title) { stats.empty_title++; title = '(无标题)'; }
            if (flag === 'vip') stats.vip++; else if (flag === 'unvip') stats.unvip++; else stats.noflag++;
            n++;
            chapters.push({ no: n, id: id, title: title, flag: flag });
        }
        return { chapters: chapters, stats: stats, total_segments: segs.length };
    }
    function fingerprint(list) {
        const n = list.length;
        if (!n) return '';
        const step = Math.max(1, Math.floor(n / 50)), s = [];
        for (let i = 0; i < n; i += step) s.push(String(list[i].no));
        return n + '-' + fnv1a32(n + '|' + normUrl(list[0].url) + '|' + normUrl(list[n - 1].url) + '|' + s.join(','));
    }

    /* ═════════════ 范围匹配 ═════════════ */

    const RangeMatcher = (() => {
        const MAXEXP = 100000;
        let cacheKey = '', cacheVal = null;
        const toInt = v => { const n = Number(v); if (!Number.isFinite(n)) return null; const i = Math.trunc(n); return i > 0 ? i : null; };
        function parse(text) {
            const t = (text == null ? '' : String(text)).trim();
            if (t === cacheKey) return cacheVal;
            const r = { ok: false, all: false, tokens: [], invalid: [], norm: '' };
            if (!t) { r.ok = true; r.all = true; cacheKey = t; cacheVal = r; return r; }
            if (/^(\*|all|全部|所有章节)$/i.test(t)) { r.ok = true; r.all = true; r.norm = '*'; cacheKey = t; cacheVal = r; return r; }
            const parts = t.replace(/[～~—–―]/g, '-').replace(/[到至]/g, '-').split(/[,，;；\s]+/).filter(Boolean);
            const out = [];
            for (const p of parts) {
                let m = /^(\d+)\s*-\s*(\d+)$/.exec(p);
                if (m) {
                    let a = toInt(m[1]), b = toInt(m[2]);
                    if (a && b) { if (a > b) { const x = a; a = b; b = x; } r.tokens.push({ t: 1, a: a, b: b }); out.push(a + '-' + b); continue; }
                }
                m = /^(\d+)$/.exec(p);
                if (m) { const a = toInt(m[1]); if (a) { r.tokens.push({ t: 0, a: a }); out.push(String(a)); continue; } }
                r.invalid.push(p); out.push(p);
            }
            r.norm = out.join(',');
            r.ok = r.tokens.length > 0;
            cacheKey = t; cacheVal = r;
            return r;
        }
        function match(list, text) {
            const p = parse(text);
            const byNo = new Map();
            for (const c of list) if (!byNo.has(c.chapter_no)) byNo.set(c.chapter_no, c);
            const want = new Set();
            const warn = [];
            if (p.all) { for (const k of byNo.keys()) want.add(k); }
            else for (const tk of p.tokens) {
                if (tk.t === 0) want.add(tk.a);
                else {
                    let b = tk.b;
                    if (b - tk.a + 1 > MAXEXP) { b = tk.a + MAXEXP - 1; warn.push('区间 ' + tk.a + '-' + tk.b + ' 超上限已截断'); }
                    for (let n = tk.a; n <= b; n++) want.add(n);
                }
            }
            const sel = [], miss = [];
            for (const n of want) (byNo.has(n) ? sel : miss).push(n);
            sel.sort((a, b) => a - b); miss.sort((a, b) => a - b);
            if (p.invalid.length) warn.push('无法解析：' + p.invalid.join('、'));
            if (miss.length) warn.push('目录中不存在：' + miss.slice(0, 20).join('、') + (miss.length > 20 ? ' …' : ''));
            if (!byNo.size) warn.push('目录为空');
            return {
                total: byNo.size, matched: sel.map(n => byNo.get(n)), missing: miss,
                invalid: p.invalid, warnings: warn, norm: p.norm
            };
        }
        return { match: match };
    })();

    /* ═════════════ 模糊搜索（预归一化，零重复计算） ═════════════ */

    function normalize(s) {
        return String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/đ/g, 'd').replace(/\s+/g, ' ').trim();
    }
    function isSubseq(n, h) { let i = 0; for (let j = 0; j < h.length && i < n.length; j++) if (h[j] === n[i]) i++; return i === n.length; }
    function fuzzyFilter(list, query) {
        const groups = normalize(query).split('|').map(g => g.split(' ').filter(Boolean)).filter(g => g.length);
        if (!groups.length) return list.slice();
        const hits = [];
        for (const c of list) {
            const t = c._n, tc = c._nc;
            let best = -1;
            for (const g of groups) {
                let total = 0, ok = true;
                for (const k of groups === null ? [] : g) {
                    const kc = k.replace(/ /g, '');
                    if (!kc) continue;
                    const idx = t.indexOf(k);
                    if (idx >= 0) { total += 100 - Math.min(idx, 60) + (t === k ? 50 : 0); continue; }
                    if (tc.indexOf(kc) >= 0) { total += 60; continue; }
                    if (isSubseq(kc, tc)) { total += 20; continue; }
                    ok = false; break;
                }
                if (ok && total > best) best = total;
            }
            if (best >= 0) hits.push({ c: c, s: best });
        }
        hits.sort((a, b) => (a.c.chapter_no - b.c.chapter_no) || (b.s - a.s));
        return hits.map(h => h.c);
    }

    /* ═════════════ 正文就绪校验与提取 ═════════════ */

    function contentRoot() {
        return D.querySelector('#maincontent') || D.querySelector('[id^="cld-"]') ||
            D.querySelector('#inner .contentbox') || D.querySelector('.contentbox');
    }
    function visible(el) {
        if (!el) return false;
        try { return el.getClientRects().length > 0; } catch (_) { return false; }
    }
    function captchaPresent() {
        let els;
        try { els = D.querySelectorAll('.captcha-provider,.g-recaptcha,.cf-turnstile,#turnstile-wrapper,#challenge-form,[class*="captcha"],[id*="captcha"]'); } catch (_) { return false; }
        for (let i = 0; i < els.length && i < 12; i++) {
            const el = els[i];
            if (el.closest && el.closest(UI_SEL)) continue;
            if (visible(el)) return true;
        }
        return false;
    }
    function cfPresent() {
        try {
            if (D.querySelector('#cf-challenge-running,#challenge-stage,#challenge-running')) return true;
            const t = D.title || '';
            if (t.indexOf('Just a moment') !== -1 || t.indexOf('Attention Required') !== -1) return true;
            const b = D.body ? (D.body.textContent || '').slice(0, 900) : '';
            if (b.indexOf('Checking your browser') !== -1 || b.indexOf('Verify you are human') !== -1) return true;
        } catch (_) {}
        return false;
    }
    function hasSpinner(root) { try { return !!root.querySelector(SPINNER_SEL); } catch (_) { return false; } }

    let lastClickAt = 0;
    function tryClickLoad(root) {
        if (!OPTS.autoClick) return false;
        const now = Date.now();
        if (now - lastClickAt < 2500) return false;
        const els = root.querySelectorAll('center,a,button,span,div,p');
        for (let i = 0; i < els.length && i < 40; i++) {
            const el = els[i];
            if (el.children.length > 3) continue;
            const t = (el.textContent || '').trim();
            if (!t || t.length > 70) continue;
            if (LOAD_PROMPT_RE.test(t)) { lastClickAt = now; try { el.click(); return true; } catch (_) {} }
        }
        return false;
    }

    function extractFrom(root) {
        let clone;
        try { clone = root.cloneNode(true); } catch (_) { return null; }
        const junk = clone.querySelectorAll('script,style,ins,iframe,.ad_content,[class*="ad_content"],' + SPINNER_SEL);
        for (let i = 0; i < junk.length; i++) junk[i].remove();
        removeWatermark(clone);
        removeLoadPrompt(clone);
        const units = clone.querySelectorAll(UNIT_SEL);
        const ran = clone.querySelectorAll('i[id^="ran"]');
        const unitCount = units.length + ran.length;
        for (let i = 0; i < units.length; i++) {
            const el = units[i];
            const cls = el.getAttribute('class') || '';
            if (/^fa[rsbl]?\b/i.test(cls)) { el.remove(); continue; }
            const zh = cleanText(el.getAttribute('t') || '');
            if (zh) el.replaceWith(D.createTextNode(zh)); else el.remove();
        }
        for (let i = 0; i < ran.length; i++) { ran[i].textContent = cleanText(ran[i].textContent || ''); ran[i].removeAttribute('id'); }
        normalizeInline(clone);
        const html = clone.innerHTML.trim();
        const text = buildText(clone);
        return { html: html, text: text, units: unitCount };
    }

    function isPlaceholder(p) {
        if (!p) return true;
        const t = p.text || '';
        if (t.length < OPTS.minChars) return true;
        if (p.units === 0 && LOAD_PROMPT_RE.test(t)) return true;
        if (p.units === 0 && t.length < 120) return true;
        if (WATERMARK_RE.test(t) && t.length < 200 && p.units === 0) return true;
        if (/^\s*(?:<center>|)\s*<span[^>]*spinner/i.test(p.html || '')) return true;
        return false;
    }

    async function waitContent() {
        const t0 = Date.now(), limit = OPTS.waitSec * 1000;
        let lastSig = '', stable = 0;
        while (Date.now() - t0 < limit) {
            if (!active()) return null;
            if (cfPresent()) { setNow('等待 Cloudflare 验证完成…'); lastSig = ''; stable = 0; await sleep(900); continue; }
            if (captchaPresent()) { setNow('等待人机验证完成…'); lastSig = ''; stable = 0; await sleep(700); continue; }
            const root = contentRoot();
            if (!root) { setNow('等待正文容器出现…'); await sleep(320); continue; }
            if (hasSpinner(root)) { setNow('正文加载中（spinner）…'); tryClickLoad(root); lastSig = ''; stable = 0; await sleep(340); continue; }
            let p = null;
            try { p = extractFrom(root); } catch (_) {}
            if (isPlaceholder(p)) { setNow('正文尚未就绪，继续等待…'); tryClickLoad(root); lastSig = ''; stable = 0; await sleep(340); continue; }
            const sig = p.text.length + '|' + fnv1a32(p.text.slice(0, 96) + '#' + p.text.slice(-96));
            if (sig === lastSig) { stable++; if (stable >= 2) return p; }
            else { lastSig = sig; stable = 0; }
            setNow('正文稳定性校验中…');
            await sleep(320);
        }
        return null;
    }

    /* ═════════════ 章节文件（schema v2，免 manifest 合并） ═════════════ */

    function chapterFileName(job, c) {
        return safeName(job.prefix || job.bookTitle || job.bookId, 46) + '_' + String(c.no).padStart(4, '0') + '_' + c.id + '.stv.json';
    }
    function buildChapterFile(job, prog, c, payload) {
        const now = new Date().toISOString();
        const fmt = job.opts.format;
        const primary = fmt === 'text' ? payload.text : payload.html;
        const content = {};
        if (fmt !== 'text') content.html = payload.html;
        if (fmt !== 'html') content.text = payload.text;
        const i = prog.index;
        const prev = i > 0 ? job.items[i - 1] : null;
        const next = i + 1 < job.items.length ? job.items[i + 1] : null;
        const pack = o => o ? { no: o.no, id: o.id, title: o.title || '' } : null;
        return {
            schema: SCHEMA,
            schemaVersion: 2,
            generator: 'STV Chapter Grabber',
            generatorVersion: VER,
            exportedAt: now,
            book: {
                source: job.source, bookId: job.bookId, key: job.bookKey,
                title: job.bookTitle || '', author: job.author || '',
                host: location.hostname, bookUrl: job.bookUrl || '', catalogUrl: job.catalogUrl || '',
                chapterCount: job.catalogTotal || job.items.length
            },
            chapter: {
                no: c.no, id: c.id, title: c.title || '', url: c.url,
                flag: c.flag || '', vip: c.flag === 'vip',
                index: i, total: job.items.length, fetchedAt: now,
                chars: payload.text.length, units: payload.units
            },
            merger: {
                mergeKey: job.source + ':' + job.bookId,
                order: c.no, partIndex: c.no, partTotal: job.catalogTotal || job.items.length,
                fileName: chapterFileName(job, c),
                checksum: fnv1a32(primary || ''), checksumAlgo: 'fnv1a32',
                contentFormat: fmt, encoding: 'utf-8', allowMerge: true,
                standalone: true, requiresManifest: false,
                groupBy: 'merger.mergeKey', orderBy: 'chapter.no', dedupeBy: 'chapter.id',
                titlePath: 'chapter.title', textPath: 'content.text', htmlPath: 'content.html',
                separator: '\n\n', missingPolicy: 'warn'
            },
            catalog: {
                total: job.catalogTotal || job.items.length,
                selected: job.items.length,
                fingerprint: job.fingerprint || '',
                prev: pack(prev), next: pack(next)
            },
            content: content
        };
    }
    function buildManifest(job, prog) {
        return {
            schema: 'stv-manifest/2', schemaVersion: 2,
            generator: 'STV Chapter Grabber', generatorVersion: VER,
            exportedAt: new Date().toISOString(),
            optional: true,
            note: '章节文件已自描述，可无 manifest 合并；本文件仅作索引。',
            book: {
                source: job.source, bookId: job.bookId, key: job.bookKey, title: job.bookTitle || '',
                author: job.author || '', catalogUrl: job.catalogUrl || '', bookUrl: job.bookUrl || ''
            },
            merge: {
                mergeKey: job.source + ':' + job.bookId, groupBy: 'merger.mergeKey', orderBy: 'chapter.no',
                dedupeBy: 'chapter.id', filePattern: '*.stv.json', chapterSchema: SCHEMA,
                contentFormat: job.opts.format, fingerprint: job.fingerprint || ''
            },
            stats: {
                planned: job.items.length, done: prog.done || 0, skipped: prog.skipped || 0,
                failed: prog.failed || 0, catalogTotal: job.catalogTotal || job.items.length
            },
            chapters: job.items.map(c => ({ no: c.no, id: c.id, title: c.title || '', url: c.url, flag: c.flag || '', file: chapterFileName(job, c) })),
            failures: prog.failures || []
        };
    }

    let anchorEl = null;
    function downloadText(name, text) {
        return new Promise(resolve => {
            let url = '';
            try { url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' })); }
            catch (_) { resolve(false); return; }
            let settled = false;
            const finish = ok => {
                if (settled) return;
                settled = true;
                setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 30000);
                resolve(ok);
            };
            const anchor = () => {
                try {
                    if (!anchorEl) {
                        anchorEl = D.createElement('a');
                        anchorEl.rel = 'noopener';
                        anchorEl.style.cssText = 'position:fixed;left:-9999px;top:-9999px';
                        (D.body || D.documentElement).appendChild(anchorEl);
                    }
                    anchorEl.href = url; anchorEl.download = name;
                    anchorEl.click();
                    setTimeout(() => finish(true), 800);
                } catch (_) { finish(false); }
            };
            try {
                if (typeof GM_download === 'function') {
                    let called = false;
                    GM_download({
                        url: url, name: name, saveAs: false,
                        onload: () => { called = true; finish(true); },
                        onerror: () => { if (!called) anchor(); },
                        ontimeout: () => { if (!called) anchor(); }
                    });
                    setTimeout(() => { if (!settled && !called) anchor(); }, 12000);
                    return;
                }
            } catch (_) {}
            anchor();
        });
    }
    async function exportManifest(silent) {
        const job = loadJob(), prog = loadProg();
        if (!job || !prog) { if (!silent) toast('没有可导出的任务', 'warn'); return; }
        const name = safeName(job.prefix || job.bookTitle || job.bookId, 46) + '_manifest.stv.json';
        const ok = await downloadText(name, JSON.stringify(buildManifest(job, prog)));
        if (!silent) toast(ok ? '清单已导出（可选）' : '清单导出失败', ok ? 'ok' : 'err');
    }

    /* ═════════════ 视觉 ═════════════ */

    const CSS = `
:root{--sb:#0071e3;--sa:#34c7ff;--ink:#1d1d1f;--sl:#424245;--mu:#6e6e73;--sf:#fff;--sf2:#f5f5f7;--ln:#d2d2d7;--ok:#16b777;--wa:#ffb800;--er:#ff4d4f;--vi:#7d5fff}
#stv-fab,#stv-hud,#stv-dw,#stv-scrim,#stv-toasts,#stv-modal{-webkit-tap-highlight-color:transparent;font-family:-apple-system,BlinkMacSystemFont,'Inter','Segoe UI','PingFang SC','Microsoft YaHei',sans-serif}
#stv-fab *,#stv-hud *,#stv-dw *,#stv-toasts *,#stv-modal *{box-sizing:border-box}
#stv-fab{position:fixed;right:32px;bottom:32px;z-index:2147483000;width:56px;height:56px;border-radius:50%;border:1px solid var(--ln);background:var(--sf);color:var(--ink);cursor:pointer;padding:0;display:flex;align-items:center;justify-content:center;box-shadow:0 6px 22px rgba(0,0,0,.12);transition:transform .22s cubic-bezier(.4,0,.2,1),box-shadow .22s,border-color .22s;touch-action:manipulation;user-select:none}
#stv-fab:hover{border-color:var(--sb);color:var(--sb);transform:translateY(-2px);box-shadow:0 10px 26px rgba(0,113,227,.22)}
#stv-fab:active{transform:scale(.94)}
#stv-fab .fi{width:48px;height:48px;border-radius:50%;background:var(--sf);display:flex;align-items:center;justify-content:center}
#stv-fab svg{width:24px;height:24px;display:block}
#stv-fab.busy{border-color:transparent;background:conic-gradient(var(--sb) calc(var(--p,0)*1%),#e6e6eb 0)}
#stv-fab .dot{position:absolute;top:4px;right:4px;width:11px;height:11px;border-radius:50%;background:var(--ok);border:2px solid #fff;display:none}
#stv-fab.busy .dot{display:block;animation:sp 1.6s ease-in-out infinite}
@keyframes sp{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}
#stv-scrim{position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,.34);backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px);opacity:0;pointer-events:none;transition:opacity .28s}
#stv-scrim.on{opacity:1;pointer-events:auto}
#stv-dw{position:fixed;top:0;right:0;height:100vh;width:414px;max-width:100vw;z-index:2147483002;background:var(--sf);color:var(--ink);box-shadow:-8px 0 40px rgba(0,0,0,.14);transform:translateX(103%);transition:transform .34s cubic-bezier(.4,0,.2,1);display:flex;flex-direction:column;font-size:15px;line-height:1.47;overscroll-behavior:contain}
#stv-dw.on{transform:translateX(0)}
#stv-dw .hd{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:20px 22px 16px;border-bottom:1px solid #efeff2;background:linear-gradient(180deg,#fff,#fbfbfd)}
#stv-dw .tt{display:flex;align-items:center;gap:9px;font-size:19px;font-weight:600;margin:0;letter-spacing:-.2px}
#stv-dw .tt svg{width:22px;height:22px;color:var(--sb);flex:0 0 auto}
#stv-dw .bd{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:600;background:linear-gradient(135deg,#eaf4ff,#f0f7ff);color:var(--sb);border:1px solid #cfe4fb}
#stv-dw .x{flex:0 0 auto;width:36px;height:36px;border-radius:10px;border:1px solid var(--ln);background:var(--sf2);color:var(--sl);cursor:pointer;display:flex;align-items:center;justify-content:center;transition:.18s}
#stv-dw .x:hover{border-color:var(--sb);color:var(--sb)}
#stv-dw .x svg{width:17px;height:17px}
#stv-dw .bo{flex:1 1 auto;overflow-y:auto;overflow-x:hidden;padding:20px 22px 26px;-webkit-overflow-scrolling:touch;scrollbar-width:thin;scrollbar-color:var(--ln) var(--sf2)}
#stv-dw .bo::-webkit-scrollbar{width:9px}
#stv-dw .bo::-webkit-scrollbar-track{background:var(--sf2);border-radius:9px}
#stv-dw .bo::-webkit-scrollbar-thumb{background:var(--ln);border-radius:9px;border:2px solid var(--sf2)}
#stv-dw .bo::-webkit-scrollbar-thumb:hover{background:var(--sb)}
#stv-dw .sec{margin-bottom:26px;opacity:0;transform:translateY(10px)}
#stv-dw.on .sec{animation:ri .42s cubic-bezier(.4,0,.2,1) forwards}
#stv-dw.on .sec:nth-child(1){animation-delay:.04s}#stv-dw.on .sec:nth-child(2){animation-delay:.1s}
#stv-dw.on .sec:nth-child(3){animation-delay:.16s}#stv-dw.on .sec:nth-child(4){animation-delay:.22s}
@keyframes ri{to{opacity:1;transform:translateY(0)}}
#stv-dw h2{font-size:13px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:var(--mu);margin:0 0 12px;padding-bottom:9px;border-bottom:1px solid #f0f0f3;display:flex;align-items:center;justify-content:space-between;gap:8px}
#stv-dw .chip{font-size:11px;font-weight:600;letter-spacing:0;text-transform:none;padding:2px 8px;border-radius:999px;background:var(--sf2);color:var(--mu);border:1px solid var(--ln)}
#stv-dw .card{border-radius:16px;padding:15px 16px;border:1px solid #e6e9f2;background:linear-gradient(135deg,#f3f7ff 0%,#f5f5f7 62%,#fdf5ff 100%);margin-bottom:14px}
#stv-dw .bn{font-size:16px;font-weight:600;line-height:1.35;word-break:break-word;margin:0 0 8px}
#stv-dw .meta{display:flex;flex-wrap:wrap;gap:6px}
#stv-dw .kv{font-size:11.5px;font-weight:600;padding:3px 9px;border-radius:8px;background:rgba(255,255,255,.86);border:1px solid #e2e6ef;color:var(--sl)}
#stv-dw .kv b{color:var(--sb);font-weight:700}
#stv-dw label.lb{display:block;font-size:13px;font-weight:600;color:var(--sl);margin:0 0 7px}
#stv-dw .fi2{margin-bottom:15px}
#stv-dw input[type=text],#stv-dw input[type=number],#stv-dw textarea,#stv-dw select{width:100%;background:var(--sf2);border:1px solid transparent;border-radius:12px;height:44px;padding:0 14px;font-size:15px;color:var(--ink);font-family:inherit;outline:none;transition:border-color .18s,background .18s,box-shadow .18s;appearance:none;-webkit-appearance:none}
#stv-dw textarea{height:auto;min-height:66px;padding:11px 14px;resize:vertical;line-height:1.5}
#stv-dw select{background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%236e6e73' stroke-width='2.4' stroke-linecap='round'><path d='M6 9l6 6 6-6'/></svg>");background-repeat:no-repeat;background-position:right 12px center;background-size:16px;padding-right:36px}
#stv-dw input:focus,#stv-dw textarea:focus,#stv-dw select:focus{border-color:var(--sb);background:#fff;box-shadow:0 0 0 3px rgba(0,113,227,.13)}
#stv-dw input::placeholder,#stv-dw textarea::placeholder{color:#9a9aa0}
#stv-dw .hint{font-size:12px;color:var(--mu);margin-top:6px;line-height:1.45}
#stv-dw .btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;height:44px;padding:0 18px;border-radius:12px;border:1px solid var(--ln);background:var(--sf2);color:var(--ink);font-size:14.5px;font-weight:600;font-family:inherit;cursor:pointer;transition:.18s;white-space:nowrap;touch-action:manipulation}
#stv-dw .btn:hover{border-color:var(--sb);color:var(--sb)}
#stv-dw .btn:active{transform:scale(.97)}
#stv-dw .btn svg{width:16px;height:16px;flex:0 0 auto}
#stv-dw .btn.p{background:linear-gradient(135deg,var(--sb),#0a84ff);border-color:transparent;color:#fff;box-shadow:0 4px 14px rgba(0,113,227,.26)}
#stv-dw .btn.p:hover{color:#fff;filter:brightness(1.06)}
#stv-dw .btn.w{background:#fff5e6;border-color:#ffd79a;color:#a06400}
#stv-dw .btn.d{background:#fff1f1;border-color:#ffc9ca;color:#c62b2d}
#stv-dw .btn.g{background:transparent}
#stv-dw .btn.sm{height:36px;padding:0 13px;font-size:13px;border-radius:10px}
#stv-dw .btn[disabled]{opacity:.42;pointer-events:none}
#stv-dw .row{display:flex;gap:10px;flex-wrap:wrap}
#stv-dw .row .btn{flex:1 1 auto;min-width:118px}
#stv-dw .sw{display:flex;align-items:center;gap:11px;cursor:pointer;user-select:none;padding:5px 0}
#stv-dw .sw input{position:absolute;opacity:0;width:0;height:0}
#stv-dw .sw .tr{width:46px;height:28px;border-radius:999px;background:#dcdce1;position:relative;transition:background .22s;flex:0 0 auto}
#stv-dw .sw .tr::after{content:'';position:absolute;top:3px;left:3px;width:22px;height:22px;border-radius:50%;background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.22);transition:transform .22s cubic-bezier(.4,0,.2,1)}
#stv-dw .sw input:checked+.tr{background:linear-gradient(135deg,var(--sb),var(--sa))}
#stv-dw .sw input:checked+.tr::after{transform:translateX(18px)}
#stv-dw .sw .tx{font-size:14px;color:var(--sl);font-weight:500}
#stv-dw .st{display:flex;align-items:center;gap:8px}
#stv-dw .st input{text-align:center;flex:1 1 auto;font-variant-numeric:tabular-nums;font-weight:600}
#stv-dw .st button{flex:0 0 auto;width:44px;height:44px;border-radius:12px;border:1px solid var(--ln);background:var(--sf2);color:var(--sl);font-size:20px;line-height:1;cursor:pointer;font-family:inherit;transition:.18s}
#stv-dw .st button:hover{border-color:var(--sb);color:var(--sb)}
#stv-dw .pv{background:var(--sf2);border-radius:16px;padding:15px 16px;margin-top:14px;border:1px solid #ececf0}
#stv-dw .pvs{font-size:14.5px;font-weight:600;margin:0 0 3px;line-height:1.45}
#stv-dw .pvb{font-size:12.5px;color:var(--mu);margin:0;line-height:1.5}
#stv-dw .pvw{font-size:12.5px;color:#a06400;margin:9px 0 0;line-height:1.5;word-break:break-word}
#stv-dw .pvbar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:12px}
#stv-dw .tg{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600;color:var(--sb);background:none;border:none;cursor:pointer;padding:4px 0;font-family:inherit}
#stv-dw .tg svg{width:14px;height:14px;transition:transform .22s}
#stv-dw .tg.open svg{transform:rotate(90deg)}
#stv-dw .list{list-style:none;margin:10px 0 0;padding:0;max-height:262px;overflow-y:auto;border-top:1px solid #e4e4e9;scrollbar-width:thin;scrollbar-color:var(--ln) transparent}
#stv-dw .list::-webkit-scrollbar{width:8px}
#stv-dw .list::-webkit-scrollbar-thumb{background:var(--ln);border-radius:8px}
#stv-dw .list::-webkit-scrollbar-thumb:hover{background:var(--sb)}
#stv-dw .cr{display:flex;align-items:center;gap:9px;padding:9px 4px;border-bottom:1px solid #e8e8ee;cursor:pointer;transition:background .15s}
#stv-dw .cr:hover{background:rgba(0,113,227,.05)}
#stv-dw .cr:last-child{border-bottom:none}
#stv-dw .mk{flex:0 0 auto;width:17px;height:17px;border-radius:5px;border:1.8px solid var(--sb);background:var(--sb);position:relative;transition:.16s}
#stv-dw .mk::after{content:'';position:absolute;left:4.6px;top:1.4px;width:4px;height:8px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(43deg)}
#stv-dw .cr.off .mk{background:transparent;border-color:#c4c4cc}
#stv-dw .cr.off .mk::after{display:none}
#stv-dw .cr.off .tt2{color:#a1a1a8;text-decoration:line-through}
#stv-dw .no{flex:0 0 auto;min-width:38px;font-size:12.5px;color:var(--mu);font-variant-numeric:tabular-nums;font-weight:600}
#stv-dw .tt2{flex:1 1 auto;font-size:13.5px;color:var(--sl);word-break:break-word;line-height:1.4}
#stv-dw .tag{flex:0 0 auto;font-size:10.5px;font-weight:700;padding:2px 7px;border-radius:6px}
#stv-dw .tag.v{background:#f1ecff;color:var(--vi)}
#stv-dw .tag.u{background:#e6f8f0;color:#0f8f5c}
#stv-dw .tag.n{background:#eeeef2;color:var(--mu)}
#stv-dw .more{padding:9px 4px;font-size:12.5px;color:var(--mu)}
#stv-dw .pt{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:8px}
#stv-dw .pn{font-size:24px;font-weight:700;letter-spacing:-.6px;font-variant-numeric:tabular-nums}
#stv-dw .pn small{font-size:14px;font-weight:600;color:var(--mu);margin-left:3px}
#stv-dw .pp{font-size:14px;font-weight:700;color:var(--sb);font-variant-numeric:tabular-nums}
#stv-dw .ptk{height:9px;border-radius:999px;background:#e9e9ee;overflow:hidden}
#stv-dw .pf{height:100%;width:0;border-radius:999px;background:linear-gradient(90deg,var(--sb),var(--sa));transition:width .45s cubic-bezier(.4,0,.2,1);box-shadow:0 0 10px rgba(52,199,255,.5)}
#stv-dw .pf.done{background:linear-gradient(90deg,#0f9d63,var(--ok));box-shadow:0 0 10px rgba(22,183,119,.45)}
#stv-dw .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:13px}
#stv-dw .sc{background:var(--sf2);border-radius:11px;padding:9px 6px;text-align:center;border:1px solid #ececf0}
#stv-dw .sc b{display:block;font-size:17px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.2}
#stv-dw .sc span{display:block;font-size:11px;color:var(--mu);margin-top:2px;font-weight:600}
#stv-dw .sc.o b{color:var(--ok)}#stv-dw .sc.s b{color:var(--wa)}#stv-dw .sc.e b{color:var(--er)}#stv-dw .sc.l b{color:var(--sb)}
#stv-dw .now{margin-top:12px;font-size:13px;color:var(--sl);line-height:1.5;background:var(--sf2);border-radius:11px;padding:10px 12px;border:1px solid #ececf0;word-break:break-word}
#stv-dw .now .d{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--ok);margin-right:7px;vertical-align:1px;animation:sp 1.4s ease-in-out infinite}
#stv-dw .now.idle .d{background:#c4c4cc;animation:none}
#stv-dw .fl{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
#stv-dw .fc{font-size:11.5px;font-weight:600;padding:3px 9px;border-radius:8px;background:#fff1f1;border:1px solid #ffc9ca;color:#c62b2d}
#stv-dw .ft{flex:0 0 auto;padding:14px 22px calc(14px + env(safe-area-inset-bottom));border-top:1px solid #efeff2;background:linear-gradient(180deg,#fbfbfd,#fff);display:flex;gap:10px}
#stv-dw .ft .btn{flex:1 1 auto;height:48px;font-size:15px}
#stv-dw .ft .btn.ic{flex:0 0 auto;width:48px;padding:0}
#stv-hud{position:fixed;left:32px;bottom:32px;z-index:2147483000;display:none;align-items:center;gap:11px;height:56px;padding:0 10px 0 16px;max-width:min(400px,calc(100vw - 120px));background:rgba(255,255,255,.94);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border:1px solid var(--ln);border-radius:16px;box-shadow:0 6px 22px rgba(0,0,0,.12);cursor:pointer;user-select:none}
#stv-hud.on{display:flex}
#stv-hud .hm{flex:1 1 auto;min-width:0}
#stv-hud .ht{font-size:12.5px;font-weight:700;color:var(--ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#stv-hud .ht span{color:var(--sb);font-variant-numeric:tabular-nums}
#stv-hud .hk{height:5px;border-radius:999px;background:#e9e9ee;margin-top:6px;overflow:hidden}
#stv-hud .hf{height:100%;width:0;border-radius:999px;background:linear-gradient(90deg,var(--sb),var(--sa));transition:width .4s}
#stv-hud.paused .hf{background:linear-gradient(90deg,#c9c9d0,#dedee4)}
#stv-hud .hs{flex:0 0 auto;width:38px;height:38px;border-radius:11px;border:none;background:var(--er);color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 3px 10px rgba(255,77,79,.34);transition:.18s}
#stv-hud .hs:active{transform:scale(.93)}
#stv-hud .hs svg{width:15px;height:15px}
#stv-toasts{position:fixed;top:18px;left:50%;transform:translateX(-50%);z-index:2147483010;display:flex;flex-direction:column;gap:9px;align-items:center;pointer-events:none;width:max-content;max-width:92vw}
#stv-toasts .t{display:flex;align-items:center;gap:9px;padding:12px 17px;border-radius:12px;background:#fff;border:1px solid var(--ln);box-shadow:0 6px 26px rgba(0,0,0,.13);font-size:14px;color:var(--ink);font-weight:500;max-width:92vw;animation:ti .26s cubic-bezier(.4,0,.2,1)}
#stv-toasts .t.out{animation:to .24s ease forwards}
#stv-toasts .t svg{width:17px;height:17px;flex:0 0 auto}
#stv-toasts .t.ok svg{color:var(--ok)}#stv-toasts .t.err svg{color:var(--er)}#stv-toasts .t.warn svg{color:var(--wa)}#stv-toasts .t.info svg{color:var(--sb)}
@keyframes ti{from{opacity:0;transform:translateY(-12px)}to{opacity:1;transform:translateY(0)}}
@keyframes to{to{opacity:0;transform:translateY(-10px)}}
#stv-modal{position:fixed;inset:0;z-index:2147483020;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.36);backdrop-filter:blur(2px);padding:22px}
#stv-modal.on{display:flex}
#stv-modal .bx{width:min(360px,100%);background:#fff;border-radius:18px;padding:22px;box-shadow:0 18px 50px rgba(0,0,0,.24);animation:ri .28s cubic-bezier(.4,0,.2,1) forwards;opacity:0;transform:translateY(10px)}
#stv-modal h3{margin:0 0 9px;font-size:17px;font-weight:600}
#stv-modal p{margin:0 0 18px;font-size:14px;color:var(--sl);line-height:1.55}
#stv-modal .r{display:flex;gap:10px}
#stv-modal .r .btn{flex:1 1 auto;display:inline-flex;align-items:center;justify-content:center;height:44px;border-radius:12px;border:1px solid var(--ln);background:var(--sf2);font-size:14.5px;font-weight:600;font-family:inherit;cursor:pointer}
#stv-modal .r .btn.p{background:linear-gradient(135deg,var(--sb),#0a84ff);border-color:transparent;color:#fff}
#stv-modal .r .btn.d{background:#fff1f1;border-color:#ffc9ca;color:#c62b2d}
@media (max-width:768px){
#stv-fab{right:16px;bottom:calc(16px + env(safe-area-inset-bottom));width:52px;height:52px}
#stv-fab .fi{width:44px;height:44px}#stv-fab svg{width:22px;height:22px}
#stv-hud{left:12px;right:80px;bottom:calc(16px + env(safe-area-inset-bottom));max-width:none;height:52px;padding:0 8px 0 14px}
#stv-dw{top:auto;left:0;right:0;bottom:0;width:100%;height:min(92vh,780px);border-radius:20px 20px 0 0;transform:translateY(103%);box-shadow:0 -10px 40px rgba(0,0,0,.2)}
#stv-dw.on{transform:translateY(0)}
#stv-dw .hd{padding:16px 18px 13px;border-radius:20px 20px 0 0}
#stv-dw .tt{font-size:17px}
#stv-dw .bo{padding:16px 18px 22px}
#stv-dw .ft{padding:12px 18px calc(12px + env(safe-area-inset-bottom))}
#stv-dw .list{max-height:min(38vh,300px)}
#stv-dw .row .btn{min-width:calc(50% - 5px)}
#stv-toasts{top:calc(12px + env(safe-area-inset-top))}
}
@media (max-width:360px){#stv-dw .grid{grid-template-columns:repeat(2,1fr)}}
@media (prefers-reduced-motion:reduce){#stv-dw,#stv-scrim,#stv-fab,#stv-dw .pf,#stv-hud .hf{transition:none!important}#stv-dw .sec,#stv-toasts .t,#stv-modal .bx{animation:none!important;opacity:1!important;transform:none!important}#stv-fab .dot,#stv-dw .now .d{animation:none!important}}
`;

    const I = {
        book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4.5A2.5 2.5 0 0 1 6.5 2H20v18H6.5A2.5 2.5 0 0 0 4 22z"/><path d="M8 7h8M8 11h5"/></svg>',
        down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 11l5 5 5-5"/><path d="M4 20h16"/></svg>',
        close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
        stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.4"/></svg>',
        play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.4v13.2c0 .8.9 1.3 1.6.9l10-6.6a1.1 1.1 0 0 0 0-1.8l-10-6.6c-.7-.4-1.6.1-1.6.9z"/></svg>',
        pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1.5"/><rect x="13.5" y="5" width="4" height="14" rx="1.5"/></svg>',
        refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 4v7h-7"/></svg>',
        chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
        ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12.4l2.7 2.7L16 9.8"/></svg>',
        err: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/></svg>',
        warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17.2v.1"/></svg>',
        info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.8v.1"/></svg>',
        trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V4.8h6V7"/><path d="M6.5 7l.9 13h9.2l.9-13"/></svg>',
        list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6v.1M3.5 12v.1M3.5 18v.1"/></svg>',
        retry: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 12a8.5 8.5 0 1 1 2.6 6.1"/><path d="M3.5 19v-6h6"/></svg>'
    };

    /* ═════════════ UI ═════════════ */

    let FAB = null, HUD = null, DW = null, SCRIM = null, TOASTS = null, MODAL = null, uiReady = false;
    let CAT = null, catKey = '', lastPv = null, pvOpen = true, pvTimer = 0, pvSig = '';
    const excluded = new Set();
    let nowText = '当前空闲', nowIdle = true, uiRaf = 0;

    function toast(msg, kind, ms) {
        if (!TOASTS) return;
        const k = kind || 'info';
        const el = D.createElement('div');
        el.className = 't ' + k;
        el.innerHTML = (I[k] || I.info) + '<span>' + esc(msg) + '</span>';
        TOASTS.appendChild(el);
        while (TOASTS.children.length > 3) TOASTS.removeChild(TOASTS.firstChild);
        setTimeout(() => { el.classList.add('out'); setTimeout(() => { try { el.remove(); } catch (_) {} }, 260); }, ms || 2400);
    }
    function uiConfirm(title, text, okLabel, danger) {
        return new Promise(res => {
            if (!MODAL) { res(window.confirm(text)); return; }
            MODAL.innerHTML = '<div class="bx"><h3>' + esc(title) + '</h3><p>' + esc(text) + '</p><div class="r">' +
                '<button class="btn" data-r="0">取消</button><button class="btn ' + (danger ? 'd' : 'p') + '" data-r="1">' + esc(okLabel || '确定') + '</button></div></div>';
            MODAL.classList.add('on');
            const done = v => { MODAL.classList.remove('on'); MODAL.innerHTML = ''; res(v); };
            MODAL.onclick = e => {
                const b = e.target.closest('[data-r]');
                if (b) { done(b.getAttribute('data-r') === '1'); return; }
                if (e.target === MODAL) done(false);
            };
        });
    }

    function drawerHtml() {
        return '' +
            '<div class="hd"><h1 class="tt">' + I.book + '<span>小说抓取控制台</span><span class="bd">v2 · 免 manifest</span></h1>' +
            '<button type="button" class="x" id="g-close" aria-label="收起">' + I.close + '</button></div>' +
            '<div class="bo">' +
            '<section class="sec"><h2><span>书籍目录</span><span class="chip" id="g-cs">未解析</span></h2>' +
            '<div class="card"><p class="bn" id="g-bn">读取中…</p><div class="meta" id="g-bm"></div></div>' +
            '<div class="row"><button type="button" class="btn" id="g-parse">' + I.list + '<span>解析目录</span></button>' +
            '<button type="button" class="btn" id="g-force">' + I.refresh + '<span>强制刷新</span></button></div>' +
            '<p class="hint">优先取页面已加载目录，秒级返回；强制刷新会回源重爬。</p></section>' +

            '<section class="sec"><h2><span>筛选章节</span><span class="chip" id="g-sel">0 章</span></h2>' +
            '<div class="fi2"><label class="lb" for="g-range">章节范围</label>' +
            '<textarea id="g-range" rows="2" placeholder="留空 = 全部；支持 1-14, 16, 20至21、全部"></textarea></div>' +
            '<div class="fi2"><label class="lb" for="g-search">标题模糊搜索</label>' +
            '<input type="text" id="g-search" autocomplete="off" placeholder="空格=同时包含，|=或；支持跳字与去声调">' +
            '<p class="hint">例：<b>番外 皇帝</b> ｜ <b>大结局 | 完结</b> ｜ <b>觉醒战</b> 命中「觉醒之战」。</p></div>' +
            '<label class="sw"><input type="checkbox" id="g-skipvip"><span class="tr"></span><span class="tx">跳过 VIP 章节</span></label>' +
            '<div class="pv"><p class="pvs" id="g-pvs">尚未解析目录</p><p class="pvb" id="g-pvb">解析后可实时预览匹配结果。</p>' +
            '<p class="pvw" id="g-pvw"></p><div class="pvbar">' +
            '<button type="button" class="tg open" id="g-tg">' + I.chev + '<span id="g-tgt">选中章节 (0)</span></button>' +
            '<div style="display:flex;gap:6px"><button type="button" class="btn sm g" id="g-all">全选</button>' +
            '<button type="button" class="btn sm g" id="g-none">全不选</button></div></div>' +
            '<ul class="list" id="g-list"></ul></div></section>' +

            '<section class="sec"><h2><span>抓取设置</span><span class="chip">就绪校验</span></h2>' +
            '<div class="fi2"><label class="lb" for="g-prefix">文件名前缀</label><input type="text" id="g-prefix" autocomplete="off" placeholder="书名"></div>' +
            '<div class="fi2"><label class="lb" for="g-delay">每章抓取后延迟（毫秒）</label><div class="st">' +
            '<button type="button" data-d="-100" aria-label="减少">−</button><input type="number" id="g-delay" min="500" max="8000" step="100">' +
            '<button type="button" data-d="100" aria-label="增加">+</button></div><p class="hint">最低 500ms，保护站点与自身稳定。</p></div>' +
            '<div class="fi2"><label class="lb" for="g-wait">正文等待上限（秒）</label><div class="st">' +
            '<button type="button" data-w="-5" aria-label="减少">−</button><input type="number" id="g-wait" min="10" max="240" step="5">' +
            '<button type="button" data-w="5" aria-label="增加">+</button></div><p class="hint">验证码 / CF / 加载占位未消失不会落盘，超时记为失败可重试。</p></div>' +
            '<div class="fi2"><label class="lb" for="g-min">正文最少字数</label><div class="st">' +
            '<button type="button" data-m="-4" aria-label="减少">−</button><input type="number" id="g-min" min="4" max="500" step="4">' +
            '<button type="button" data-m="4" aria-label="增加">+</button></div></div>' +
            '<div class="fi2"><label class="lb" for="g-retry">正文为空重试次数</label><div class="st">' +
            '<button type="button" data-r="-1" aria-label="减少">−</button><input type="number" id="g-retry" min="0" max="3" step="1">' +
            '<button type="button" data-r="1" aria-label="增加">+</button></div></div>' +
            '<div class="fi2"><label class="lb" for="g-fmt">文件内容格式</label><select id="g-fmt">' +
            '<option value="both">HTML + 纯文本（推荐）</option><option value="text">仅纯文本</option><option value="html">仅 HTML</option></select></div>' +
            '<label class="sw"><input type="checkbox" id="g-auto"><span class="tr"></span><span class="tx">自动点击「点击加载章节」</span></label>' +
            '<label class="sw"><input type="checkbox" id="g-man"><span class="tr"></span><span class="tx">额外导出 manifest（可选）</span></label>' +
            '<p class="hint">每章 <b>.stv.json</b> 内含 <b>schema / book / chapter / merger / catalog / content</b>，<b>无需 manifest</b> 即可按 mergeKey 分组、按 chapter.no 排序合并。</p></section>' +

            '<section class="sec"><h2><span>执行状态</span><span class="chip" id="g-run">空闲</span></h2>' +
            '<div class="pt"><div class="pn"><span id="g-cur">0</span><small>/ <span id="g-tot">0</span></small></div><div class="pp" id="g-pct">0%</div></div>' +
            '<div class="ptk"><div class="pf" id="g-fill"></div></div>' +
            '<div class="grid"><div class="sc o"><b id="g-ok">0</b><span>完成</span></div><div class="sc s"><b id="g-skip">0</b><span>跳过</span></div>' +
            '<div class="sc e"><b id="g-fail">0</b><span>失败</span></div><div class="sc l"><b id="g-left">0</b><span>剩余</span></div></div>' +
            '<div class="now idle" id="g-now"><span class="d"></span><span id="g-nowt">当前空闲</span></div>' +
            '<div class="fl" id="g-fl"></div>' +
            '<div class="row" style="margin-top:14px"><button type="button" class="btn" id="g-rf">' + I.retry + '<span>重试失败章节</span></button>' +
            '<button type="button" class="btn" id="g-em">' + I.down + '<span>导出清单</span></button></div></section>' +
            '</div>' +
            '<div class="ft"><button type="button" class="btn p" id="g-main">' + I.play + '<span id="g-maint">开始下载</span></button>' +
            '<button type="button" class="btn d ic" id="g-clear" aria-label="清除任务">' + I.trash + '</button></div>';
    }

    function ensureUI() {
        if (uiReady || !D.body) return;
        uiReady = true;
        if (!D.getElementById('stv-grabber-css')) {
            const s = D.createElement('style');
            s.id = 'stv-grabber-css';
            s.textContent = CSS;
            (D.head || D.documentElement).appendChild(s);
        }
        TOASTS = D.createElement('div'); TOASTS.id = 'stv-toasts'; D.body.appendChild(TOASTS);
        SCRIM = D.createElement('div'); SCRIM.id = 'stv-scrim'; SCRIM.addEventListener('click', () => toggleDrawer(false)); D.body.appendChild(SCRIM);
        FAB = D.createElement('button'); FAB.id = 'stv-fab'; FAB.type = 'button'; FAB.title = '小说抓取控制台';
        FAB.setAttribute('aria-label', '打开小说抓取控制台');
        FAB.innerHTML = '<span class="fi">' + I.book + '</span><span class="dot"></span>';
        FAB.addEventListener('click', () => toggleDrawer()); D.body.appendChild(FAB);
        HUD = D.createElement('div'); HUD.id = 'stv-hud';
        HUD.innerHTML = '<div class="hm"><div class="ht" id="g-ht">准备中</div><div class="hk"><div class="hf" id="g-hf"></div></div></div>' +
            '<button type="button" class="hs" id="g-hs" aria-label="暂停任务">' + I.stop + '</button>';
        HUD.addEventListener('click', e => { if (!e.target.closest('#g-hs')) toggleDrawer(true); });
        HUD.querySelector('#g-hs').addEventListener('click', e => { e.stopPropagation(); pauseTask(); });
        D.body.appendChild(HUD);
        DW = D.createElement('aside'); DW.id = 'stv-dw'; DW.setAttribute('role', 'dialog'); DW.setAttribute('aria-label', '小说抓取控制台');
        DW.innerHTML = drawerHtml(); D.body.appendChild(DW);
        MODAL = D.createElement('div'); MODAL.id = 'stv-modal'; D.body.appendChild(MODAL);
        bindUI(); syncSettings(); refreshBook(); updateUI();
    }
    const isOpen = () => !!(DW && DW.classList.contains('on'));
    function toggleDrawer(force) {
        ensureUI();
        if (!DW) return;
        const open = force === undefined ? !isOpen() : !!force;
        DW.classList.toggle('on', open);
        SCRIM.classList.toggle('on', open);
        if (open) { refreshBook(); if (!CAT) tryCachedCatalog(); computePreview(); updateUI(); if (window.innerWidth <= 768) D.body.style.overflow = 'hidden'; }
        else D.body.style.overflow = '';
    }
    const $ = id => DW.querySelector('#' + id);

    function bindUI() {
        $('g-close').addEventListener('click', () => toggleDrawer(false));
        $('g-parse').addEventListener('click', () => doParse(false));
        $('g-force').addEventListener('click', () => doParse(true));
        const sched = () => { clearTimeout(pvTimer); pvTimer = setTimeout(computePreview, 380); };
        $('g-range').addEventListener('input', sched);
        $('g-search').addEventListener('input', sched);
        $('g-skipvip').addEventListener('change', e => { OPTS.skipVip = e.target.checked; writeOpts(); computePreview(); });
        $('g-prefix').addEventListener('input', e => { OPTS.prefix = e.target.value.trim(); writeOpts(); const j = loadJob(); if (j) { j.prefix = OPTS.prefix; sSet(K_JOB, j); } });
        const bindStep = (id, attr, key, min, max) => {
            const inp = $(id);
            const set = v => { OPTS[key] = clamp(Math.round(Number(v) || 0), min, max); inp.value = OPTS[key]; writeOpts(); const j = loadJob(); if (j && j.opts && key in j.opts) { j.opts[key] = OPTS[key]; sSet(K_JOB, j); } };
            inp.addEventListener('change', e => set(e.target.value));
            DW.querySelectorAll('[' + attr + ']').forEach(b => b.addEventListener('click', () => set(Number(inp.value) + Number(b.getAttribute(attr)))));
        };
        bindStep('g-delay', 'data-d', 'delay', GAP_MIN, 8000);
        bindStep('g-wait', 'data-w', 'waitSec', 10, 240);
        bindStep('g-min', 'data-m', 'minChars', 4, 500);
        bindStep('g-retry', 'data-r', 'retries', 0, 3);
        $('g-fmt').addEventListener('change', e => { OPTS.format = e.target.value; writeOpts(); const j = loadJob(); if (j) { j.opts.format = OPTS.format; sSet(K_JOB, j); } });
        $('g-auto').addEventListener('change', e => { OPTS.autoClick = e.target.checked; writeOpts(); });
        $('g-man').addEventListener('change', e => { OPTS.manifest = e.target.checked; writeOpts(); const j = loadJob(); if (j) { j.opts.manifest = OPTS.manifest; sSet(K_JOB, j); } });
        $('g-tg').addEventListener('click', () => { pvOpen = !pvOpen; $('g-tg').classList.toggle('open', pvOpen); $('g-list').style.display = pvOpen ? '' : 'none'; });
        $('g-all').addEventListener('click', () => { excluded.clear(); pvSig = ''; computePreview(); });
        $('g-none').addEventListener('click', () => { if (lastPv) lastPv.matched.forEach(c => excluded.add(String(c.id))); pvSig = ''; computePreview(); });
        $('g-list').addEventListener('click', e => {
            const r = e.target.closest('.cr');
            if (!r) return;
            const id = r.getAttribute('data-id');
            if (!id) return;
            if (excluded.has(id)) excluded.delete(id); else excluded.add(id);
            pvSig = ''; computePreview();
        });
        $('g-main').addEventListener('click', mainAction);
        $('g-clear').addEventListener('click', clearTask);
        $('g-rf').addEventListener('click', retryFailed);
        $('g-em').addEventListener('click', () => exportManifest(false));
        D.addEventListener('keydown', e => { if (e.key === 'Escape' && isOpen()) toggleDrawer(false); });
    }
    function syncSettings() {
        if (!DW) return;
        $('g-delay').value = OPTS.delay; $('g-wait').value = OPTS.waitSec;
        $('g-min').value = OPTS.minChars; $('g-retry').value = OPTS.retries;
        $('g-fmt').value = OPTS.format; $('g-auto').checked = OPTS.autoClick;
        $('g-man').checked = OPTS.manifest; $('g-skipvip').checked = OPTS.skipVip;
        if (!$('g-prefix').value) $('g-prefix').value = OPTS.prefix || getBookName() || '';
    }
    function refreshBook() {
        if (!DW) return;
        const info = getBookInfo(), name = getBookName();
        $('g-bn').textContent = name || (info ? '未知书名' : '当前不在书籍页面');
        const bits = [];
        if (info) {
            bits.push('<span class="kv">来源 <b>' + esc(info.source) + '</b></span>');
            bits.push('<span class="kv">书号 <b>' + esc(info.bookId) + '</b></span>');
            bits.push('<span class="kv">' + (info.isChapter ? '章节页 <b>' + esc(info.chapId) + '</b>' : '目录页') + '</span>');
        }
        const a = getBookAuthor();
        if (a) bits.push('<span class="kv">作者 <b>' + esc(a) + '</b></span>');
        if (CAT) bits.push('<span class="kv">目录 <b>' + CAT.chapters.length + '</b> 章</span>');
        bits.push('<span class="kv">引擎 <b>' + (ENGINE_OWNED ? '内置' : '复用汉化器') + '</b></span>');
        $('g-bm').innerHTML = bits.join('');
        const pf = $('g-prefix');
        if (pf && !pf.value && name) pf.value = name;
    }
    function decorate(list, info) {
        return list.map(c => {
            const n = normalize(c.title || '');
            return { chapter_no: c.no, id: c.id, title: c.title, flag: c.flag || '', url: buildUrl(info.base, c.id), _n: n, _nc: n.replace(/ /g, '') };
        });
    }
    function tryCachedCatalog() {
        const info = getBookInfo();
        if (!info || (CAT && catKey === info.key)) return;
        const c = sGet(K_CAT + info.key, null);
        if (c && c.v === CAT_VER && Array.isArray(c.chapters) && c.chapters.length) {
            CAT = { key: info.key, chapters: decorate(c.chapters, info), stats: c.stats || null };
            catKey = info.key;
            $('g-cs').textContent = '缓存 ' + CAT.chapters.length + ' 章';
            pvSig = ''; computePreview();
        }
    }
    async function doParse(force) {
        ensureUI();
        const info = getBookInfo();
        if (!info) { toast('请在书籍目录页或章节页使用', 'warn'); return; }
        const btn = $(force ? 'g-force' : 'g-parse'), st = $('g-cs'), orig = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = I.refresh + '<span>' + (force ? '回源中…' : '解析中…') + '</span>';
        st.textContent = '解析中';
        try {
            const raw = await fetchCatalogRaw(info.source, info.bookId, !!force);
            const parsed = parseCatalog(raw);
            if (!parsed.chapters.length) throw new Error('未解析到章节（' + parsed.total_segments + ' 段）');
            CAT = { key: info.key, chapters: decorate(parsed.chapters, info), stats: parsed.stats };
            catKey = info.key;
            excluded.clear(); pvSig = '';
            sSet(K_CAT + info.key, { v: CAT_VER, chapters: parsed.chapters, stats: parsed.stats, at: Date.now() });
            st.textContent = CAT.chapters.length + ' 章';
            refreshBook(); computePreview();
            const s = parsed.stats;
            toast('目录解析完成：' + CAT.chapters.length + ' 章（免' + s.unvip + '/付' + s.vip + '）', 'ok', 2800);
        } catch (e) {
            st.textContent = '解析失败';
            toast('目录解析失败：' + ((e && e.message) || e), 'err', 4200);
        } finally { btn.disabled = false; btn.innerHTML = orig; }
    }
    function computePreview() {
        if (!DW) return;
        if (!CAT || !CAT.chapters.length) {
            lastPv = null;
            $('g-pvs').textContent = '尚未解析目录';
            $('g-pvb').textContent = '点击「解析目录」后即可筛选章节。';
            $('g-pvw').textContent = ''; $('g-list').innerHTML = '';
            $('g-sel').textContent = '0 章'; $('g-tgt').textContent = '选中章节 (0)';
            updateUI(); return;
        }
        const range = $('g-range').value, search = $('g-search').value.trim(), skip = $('g-skipvip').checked;
        const sig = CAT.chapters.length + '|' + range + '|' + search + '|' + skip + '|' + excluded.size;
        if (sig === pvSig && lastPv) { updateUI(); return; }
        pvSig = sig;
        const pool = skip ? CAT.chapters.filter(c => c.flag !== 'vip') : CAT.chapters;
        const m = RangeMatcher.match(pool, range);
        let matched = m.matched;
        const rc = matched.length;
        if (search && matched.length) matched = fuzzyFilter(matched, search);
        const warn = m.warnings.slice();
        if (search && rc > 0 && !matched.length) warn.push('模糊搜索「' + search + '」无命中');
        if (skip) { const rm = CAT.chapters.length - pool.length; if (rm) warn.push('已排除 ' + rm + ' 个 VIP 章节'); }
        const selected = matched.filter(c => !excluded.has(String(c.id)));
        lastPv = { matched: matched, selected: selected, total: CAT.chapters.length, rc: rc, search: search };
        $('g-pvs').textContent = '共 ' + CAT.chapters.length + ' 章 · 匹配 ' + matched.length + ' 章 · 已选 ' + selected.length + ' 章';
        let sub = '范围选中 ' + rc + ' 章';
        if (search) sub += '，搜索「' + search + '」命中 ' + matched.length + ' 章';
        const off = matched.length - selected.length;
        if (off > 0) sub += '，手动排除 ' + off + ' 章';
        $('g-pvb').textContent = sub;
        $('g-pvw').textContent = warn.length ? '提示：' + warn.join('；') : '';
        $('g-sel').textContent = selected.length + ' 章';
        $('g-tgt').textContent = '选中章节 (' + matched.length + ')';
        const shown = matched.slice(0, 200);
        let h = '';
        for (let i = 0; i < shown.length; i++) {
            const c = shown[i], off2 = excluded.has(String(c.id));
            const tag = c.flag === 'vip' ? '<span class="tag v">VIP</span>' : c.flag === 'unvip' ? '<span class="tag u">免费</span>' : '<span class="tag n">未标</span>';
            h += '<li class="cr' + (off2 ? ' off' : '') + '" data-id="' + esc(c.id) + '"><span class="mk"></span><span class="no">' + c.chapter_no + '</span><span class="tt2">' + esc(c.title || '(无标题)') + '</span>' + tag + '</li>';
        }
        if (matched.length > shown.length) h += '<li class="more">… 共 ' + matched.length + ' 章，仅显示前 ' + shown.length + ' 条（选择对全部生效）</li>';
        if (!matched.length) h = '<li class="more">没有匹配的章节，试试放宽范围或清空搜索。</li>';
        const list = $('g-list');
        list.innerHTML = h;
        list.style.display = pvOpen ? '' : 'none';
        updateUI();
    }

    function setNow(text, idle) {
        nowText = text; nowIdle = !!idle;
        if (DW) { $('g-now').classList.toggle('idle', nowIdle); $('g-nowt').textContent = text; }
        scheduleUI();
    }
    function scheduleUI() { if (!uiRaf) uiRaf = requestAnimationFrame(() => { uiRaf = 0; updateUI(); }); }

    function updateUI() {
        const job = loadJob(), prog = loadProg();
        if (HUD) {
            const show = !!(job && prog && (prog.running || prog.paused) && prog.index < job.items.length);
            HUD.classList.toggle('on', show);
            HUD.classList.toggle('paused', !!(prog && prog.paused));
            if (show) {
                const pct = Math.round(prog.index / job.items.length * 100);
                const cur = job.items[prog.index];
                HUD.querySelector('#g-ht').innerHTML = prog.paused
                    ? '已暂停 · <span>' + prog.index + '/' + job.items.length + '</span>'
                    : '第 ' + (cur ? cur.no : '-') + ' 章 · <span>' + prog.index + '/' + job.items.length + '</span>';
                HUD.querySelector('#g-hf').style.width = pct + '%';
            }
        }
        if (!DW) return;
        const total = job ? job.items.length : (lastPv ? lastPv.selected.length : 0);
        const cur = prog && job ? prog.index : 0;
        const pct = total ? Math.round(cur / total * 100) : 0;
        $('g-cur').textContent = cur; $('g-tot').textContent = total; $('g-pct').textContent = pct + '%';
        const fill = $('g-fill');
        fill.style.width = pct + '%';
        fill.classList.toggle('done', !!(job && total && cur >= total));
        $('g-ok').textContent = prog ? (prog.done || 0) : 0;
        $('g-skip').textContent = prog ? (prog.skipped || 0) : 0;
        $('g-fail').textContent = prog ? (prog.failed || 0) : 0;
        $('g-left').textContent = job ? Math.max(0, job.items.length - cur) : total;
        let label = '开始下载', icon = I.play, cls = 'btn p', chip = '空闲';
        if (!job || !prog) { const n = lastPv ? lastPv.selected.length : 0; label = n ? '开始下载 ' + n + ' 章' : '开始下载'; }
        else if (prog.running && !prog.paused) { chip = '运行中'; label = '暂停任务'; icon = I.pause; cls = 'btn w'; }
        else if (cur >= job.items.length) { chip = '已完成'; label = '重新开始'; icon = I.retry; }
        else { chip = '已暂停'; label = '继续任务'; icon = I.play; }
        $('g-run').textContent = chip;
        const mb = $('g-main');
        mb.className = cls;
        mb.innerHTML = icon + '<span id="g-maint">' + esc(label) + '</span>';
        mb.disabled = (!job || !prog) && (!lastPv || !lastPv.selected.length);
        $('g-rf').disabled = !(prog && prog.failures && prog.failures.length);
        $('g-em').disabled = !job;
        $('g-clear').disabled = !job;
        $('g-now').classList.toggle('idle', nowIdle);
        $('g-nowt').textContent = nowText;
        const fl = $('g-fl');
        if (prog && prog.failures && prog.failures.length) {
            const reason = r => r === 'not_ready' ? '未就绪' : r === 'empty' ? '空正文' : r === 'download' ? '下载失败' : '异常';
            fl.innerHTML = prog.failures.slice(-6).map(f => '<span class="fc">#' + f.no + ' ' + esc(reason(f.reason)) + '</span>').join('');
        } else fl.innerHTML = '';
        if (FAB) {
            FAB.classList.toggle('busy', !!(prog && prog.running && !prog.paused && job && cur < job.items.length));
            FAB.style.setProperty('--p', String(pct));
        }
    }

    /* ═════════════ 任务控制 ═════════════ */

    let looping = false;

    function mainAction() {
        const job = loadJob(), prog = loadProg();
        if (!job || !prog) { startTask(); return; }
        if (prog.running && !prog.paused) { pauseTask(); return; }
        if (prog.index >= job.items.length) { startTask(); return; }
        resumeTask();
    }
    async function startTask() {
        ensureUI();
        if (!CAT || !CAT.chapters.length) { await doParse(false); if (!CAT || !CAT.chapters.length) return; }
        pvSig = ''; computePreview();
        if (!lastPv || !lastPv.selected.length) { toast('没有选中的章节', 'warn'); return; }
        const info = getBookInfo();
        if (!info) { toast('当前不在书籍页面', 'warn'); return; }
        const oldJ = loadJob(), oldP = loadProg();
        if (oldJ && oldP && oldP.index < oldJ.items.length) {
            const go = await uiConfirm('覆盖现有任务', '已有任务进行到 ' + oldP.index + '/' + oldJ.items.length + ' 章，重新开始会丢弃当前进度。', '重新开始', true);
            if (!go) return;
        }
        const items = lastPv.selected.map(c => ({ no: c.chapter_no, id: c.id, title: c.title, flag: c.flag, url: c.url }));
        const prefix = ($('g-prefix').value || '').trim() || getBookName() || info.bookId;
        OPTS.prefix = prefix; writeOpts();
        JOB = {
            v: 1, bookKey: info.key, source: info.source, bookId: info.bookId,
            bookTitle: getBookName() || prefix, author: getBookAuthor(),
            bookUrl: info.base + '/', catalogUrl: info.catalogUrl, prefix: prefix,
            catalogTotal: CAT.chapters.length, fingerprint: fingerprint(items),
            items: items, startedAt: Date.now(),
            opts: { delay: OPTS.delay, waitSec: OPTS.waitSec, minChars: OPTS.minChars, retries: OPTS.retries, format: OPTS.format, autoClick: OPTS.autoClick, manifest: OPTS.manifest }
        };
        PROG = { v: 1, running: true, paused: false, index: 0, done: 0, skipped: 0, failed: 0, ms: 0, failures: [] };
        sSet(K_JOB, JOB); saveProg();
        setNow('任务已创建，前往第 ' + items[0].no + ' 章…');
        toast('开始下载 ' + items.length + ' 章，每章间隔 ' + JOB.opts.delay + 'ms', 'ok', 2600);
        toggleDrawer(false);
        await sleep(240);
        if (info.isChapter && String(info.chapId) === String(items[0].id)) W.location.reload();
        else W.location.href = items[0].url;
    }
    function pauseTask() {
        const prog = loadProg(), job = loadJob();
        if (!prog || !job) { toast('没有正在运行的任务', 'warn'); return; }
        prog.paused = true; saveProg();
        const c = job.items[prog.index];
        setNow('已暂停于第 ' + (c ? c.no : '-') + ' 章', true);
        toast('任务已暂停，可随时继续', 'warn');
    }
    function resumeTask() {
        const prog = loadProg(), job = loadJob();
        if (!prog || !job) { toast('没有可继续的任务', 'warn'); return; }
        if (prog.index >= job.items.length) { toast('任务已完成', 'ok'); return; }
        prog.paused = false; prog.running = true; saveProg();
        setNow('继续任务…');
        toast('已继续：剩余 ' + (job.items.length - prog.index) + ' 章', 'ok');
        toggleDrawer(false);
        setTimeout(runTask, 200);
    }
    async function clearTask() {
        const job = loadJob();
        if (!job) { toast('没有任务可清除', 'warn'); return; }
        const go = await uiConfirm('清除任务', '将删除队列与进度（已下载文件不受影响）。', '清除', true);
        if (!go) return;
        JOB = null; PROG = null;
        sDel(K_JOB); sDel(K_PROG);
        syncBusy();
        setNow('当前空闲', true);
        toast('任务已清除', 'ok');
    }
    async function retryFailed() {
        const job = loadJob(), prog = loadProg();
        if (!job || !prog || !prog.failures || !prog.failures.length) { toast('没有失败章节', 'warn'); return; }
        const go = await uiConfirm('重试失败章节', '将把 ' + prog.failures.length + ' 个失败章节重新排入队列。', '重试');
        if (!go) return;
        const map = new Map();
        job.items.forEach(c => map.set(String(c.id), c));
        const q = [];
        prog.failures.forEach(f => { const c = map.get(String(f.id)); if (c) q.push(c); });
        if (!q.length) { toast('失败章节已不在队列中', 'warn'); return; }
        job.items = q; job.fingerprint = fingerprint(q);
        prog.index = 0; prog.failed = 0; prog.failures = []; prog.running = true; prog.paused = false;
        sSet(K_JOB, job); saveProg();
        toast('已重排 ' + q.length + ' 章', 'ok');
        toggleDrawer(false);
        await sleep(220);
        W.location.href = q[0].url;
    }
    function finishTask() {
        const prog = loadProg(), job = loadJob();
        if (!prog || !job) return;
        prog.running = false; prog.paused = false; prog.finishedAt = Date.now();
        saveProg();
        setNow('全部完成：成功 ' + prog.done + ' · 跳过 ' + prog.skipped + ' · 失败 ' + prog.failed, true);
        toast('抓取完成：' + prog.done + '/' + job.items.length + ' 章', 'ok', 4000);
        if (job.opts.manifest) setTimeout(() => exportManifest(true), 700);
    }
    function pushFail(prog, c, reason) {
        prog.failed = (prog.failed || 0) + 1;
        prog.failures = prog.failures || [];
        if (prog.failures.length < 400) prog.failures.push({ no: c.no, id: c.id, title: c.title, url: c.url, reason: reason });
    }

    async function runTask() {
        if (looping) return;
        const job = loadJob(), prog = loadProg();
        if (!job || !prog || !prog.running || prog.paused) { updateUI(); return; }
        const info = getBookInfo();
        if (!info) { setNow('任务挂起：当前不在书籍页面', true); return; }
        if (info.key !== job.bookKey) { setNow('任务挂起：当前书籍与任务不一致', true); return; }
        if (prog.index >= job.items.length) { finishTask(); return; }
        const target = job.items[prog.index];
        if (!info.isChapter || String(info.chapId) !== String(target.id)) {
            setNow('前往第 ' + target.no + ' 章…');
            await sleep(200);
            if (active()) W.location.href = target.url;
            return;
        }
        looping = true;
        const t0 = Date.now();
        try {
            setNow('第 ' + target.no + ' 章 · 就绪校验…');
            let payload = await waitContent();
            if (!active()) return;
            const retries = clamp(Number(job.opts.retries) || 0, 0, 3);
            for (let i = 0; i < retries && !payload; i++) {
                setNow('第 ' + target.no + ' 章 · 未就绪，重试 ' + (i + 1) + '/' + retries);
                await sleep(1500);
                if (!active()) return;
                payload = await waitContent();
            }
            if (!active()) return;
            const p = loadProg();
            if (!p) return;
            if (payload && !isPlaceholder(payload)) {
                const file = buildChapterFile(job, p, target, payload);
                const name = chapterFileName(job, target);
                setNow('第 ' + target.no + ' 章 · 保存 ' + payload.text.length + ' 字…');
                const ok = await downloadText(name, JSON.stringify(file));
                if (!active()) return;
                const p2 = loadProg();
                if (!p2) return;
                if (ok) p2.done = (p2.done || 0) + 1;
                else pushFail(p2, target, 'download');
                p2.ms = (p2.ms || 0) + (Date.now() - t0);
                p2.index++;
                saveProg();
            } else {
                pushFail(p, target, 'not_ready');
                p.ms = (p.ms || 0) + (Date.now() - t0);
                p.index++;
                saveProg();
                toast('第 ' + target.no + ' 章未就绪，已记为失败（可重试）', 'warn', 2600);
            }
            const p3 = loadProg();
            if (!p3) return;
            if (p3.index >= job.items.length) { finishTask(); return; }
            const gap = clamp(Number(job.opts.delay) || 500, GAP_MIN, 8000);
            const avg = (p3.done || p3.skipped) ? Math.round(p3.ms / Math.max(1, p3.done + p3.skipped + p3.failed)) : 0;
            setNow('第 ' + target.no + ' 章完成 · 剩余 ' + (job.items.length - p3.index) + ' 章 · 预计 ' + (avg ? fmtDur(avg * (job.items.length - p3.index)) : '--'));
            await sleep(gap);
            if (!active()) { updateUI(); return; }
            const p4 = loadProg();
            if (p4 && p4.index < job.items.length) W.location.href = job.items[p4.index].url;
            else finishTask();
        } catch (e) {
            const p = loadProg();
            if (p && p.running) {
                pushFail(p, target, 'error');
                p.index++; saveProg();
                await sleep(clamp(Number(job.opts.delay) || 500, GAP_MIN, 8000));
                const p2 = loadProg();
                if (p2 && p2.running && !p2.paused && p2.index < job.items.length) W.location.href = job.items[p2.index].url;
                else if (p2 && p2.index >= job.items.length) finishTask();
            }
        } finally { looping = false; }
    }

    /* ═════════════ DOM 兜底（仅内置引擎时启用） ═════════════ */

    let mo = null;
    const moNodes = new Set();
    let moQueued = false, sweepTimer = 0;

    function processNode(node) {
        if (!node || node.nodeType !== 1 || !node.isConnected || inSkipZone(node)) return;
        let found = false;
        if (node.matches && node.matches(UNIT_SEL_ALL)) { translateOne(node); found = true; }
        if (node.querySelectorAll) {
            const els = node.querySelectorAll(UNIT_SEL_ALL);
            if (els.length) { found = true; for (let i = 0; i < els.length; i++) translateOne(els[i]); }
        }
        if (found) normalizeInline(node);
    }
    function flushMo() {
        moQueued = false;
        let n = 0;
        const rest = [];
        for (const node of moNodes) { if (n++ >= MO_BUDGET) { rest.push(node); continue; } processNode(node); }
        moNodes.clear();
        if (rest.length) { for (const r of rest) moNodes.add(r); if (!moQueued) { moQueued = true; requestAnimationFrame(flushMo); } }
    }
    function fallbackSweep() {
        if (!ENGINE_OWNED) return;
        if (!BUSY) {
            const roots = D.querySelectorAll(CONTENT_SEL);
            for (let i = 0; i < roots.length; i++) {
                const r = roots[i];
                if (states.has(r)) continue;
                const h = r.innerHTML;
                if (h && h.length > 200 && hasMark(h)) lazyRender(r, h);
            }
        }
        const els = D.querySelectorAll(UNIT_SEL_ALL);
        if (els.length) {
            const parents = new Set();
            for (let i = 0; i < els.length; i++) {
                const el = els[i];
                if (inSkipZone(el)) continue;
                const p = el.parentElement;
                translateOne(el);
                if (p) parents.add(p);
            }
            parents.forEach(p => normalizeInline(p));
        }
        applyTitle();
    }
    function scheduleSweep() { if (!ENGINE_OWNED || sweepTimer) return; sweepTimer = setTimeout(() => { sweepTimer = 0; fallbackSweep(); }, 70); }

    if (ENGINE_OWNED) {
        const proto = W.Element.prototype;
        const hook = (prop) => {
            const d = Object.getOwnPropertyDescriptor(proto, prop);
            if (!d || !d.set) return;
            Object.defineProperty(proto, prop, {
                configurable: true, enumerable: d.enumerable,
                get() { return d.get.call(this); },
                set(val) {
                    if (suppressSet) return d.set.call(this, val);
                    if (typeof val === 'string' && val.length > 0 && hasMark(val)) {
                        if (val.length > 200 && isContentContainer(this)) {
                            if (BUSY) return d.set.call(this, val);
                            try { lazyRender(this, val); return; } catch (_) {}
                        } else {
                            suppressSet = true;
                            try { d.set.call(this, simpleTransform(val)); } finally { suppressSet = false; }
                            return;
                        }
                    }
                    return d.set.call(this, val);
                }
            });
        };
        hook('innerHTML'); hook('outerHTML');
        const oi = proto.insertAdjacentHTML;
        if (typeof oi === 'function') {
            proto.insertAdjacentHTML = function (pos, val) {
                if (!suppressSet && typeof val === 'string' && hasMark(val)) {
                    if (val.length > 200 && isContentContainer(this)) {
                        if (BUSY) return oi.call(this, pos, val);
                        try { lazyRender(this, val); return; } catch (_) {}
                    } else {
                        suppressSet = true;
                        try { oi.call(this, pos, simpleTransform(val)); } finally { suppressSet = false; }
                        return;
                    }
                }
                return oi.call(this, pos, val);
            };
        }
        mo = new MutationObserver(ms => {
            for (const m of ms) {
                const a = m.addedNodes;
                for (let i = 0; i < a.length; i++) {
                    const n = a[i];
                    if (n.nodeType !== 1) continue;
                    if (n.classList && n.classList.contains('stv-b')) continue;
                    if (MO_SKIP.has(n.tagName)) continue;
                    moNodes.add(n);
                }
            }
            if (!moQueued && moNodes.size) { moQueued = true; requestAnimationFrame(flushMo); }
        });
    }

    /* ═════════════ 启动 ═════════════ */

    function boot() {
        ensureUI();
        tryCachedCatalog();
        syncBusy();
        const job = loadJob(), prog = loadProg();
        if (job && prog && prog.running && !prog.paused) {
            setNow('恢复任务：' + (prog.index + 1) + '/' + job.items.length);
            setTimeout(runTask, 400);
        } else if (job && prog && prog.paused) setNow('任务已暂停于 ' + prog.index + '/' + job.items.length, true);
        else setNow('当前空闲', true);
        updateUI();
        if (ENGINE_OWNED) {
            fallbackSweep();
            if (D.body && mo) mo.observe(D.body, { childList: true, subtree: true });
        }
    }
    if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', boot);
    else setTimeout(boot, 0);

    W.addEventListener('load', () => setTimeout(() => { if (ENGINE_OWNED) fallbackSweep(); if (active()) runTask(); }, 700));
    D.addEventListener('visibilitychange', () => {
        if (D.visibilityState === 'visible') { syncBusy(); if (active() && !looping) setTimeout(runTask, 250); }
    });
    W.addEventListener('storage', () => { JOB = null; PROG = null; loadJob(); loadProg(); syncBusy(); scheduleUI(); });
    W.addEventListener('pagehide', () => { try { if (anchorEl) anchorEl.remove(); } catch (_) {} });

    try {
        ['pushState', 'replaceState'].forEach(m => {
            const o = W.history[m];
            if (typeof o === 'function') W.history[m] = function () { const r = o.apply(this, arguments); scheduleSweep(); return r; };
        });
        W.addEventListener('popstate', scheduleSweep);
    } catch (_) {}

    try {
        if (typeof GM_registerMenuCommand === 'function') {
            GM_registerMenuCommand('打开抓取控制台', () => toggleDrawer(true));
            GM_registerMenuCommand('解析当前目录', () => { toggleDrawer(true); setTimeout(() => doParse(false), 240); });
            GM_registerMenuCommand('强制刷新目录', () => { toggleDrawer(true); setTimeout(() => doParse(true), 240); });
            GM_registerMenuCommand('暂停 / 继续任务', () => { const p = loadProg(); if (!p) { toast('没有任务', 'warn'); return; } if (p.running && !p.paused) pauseTask(); else resumeTask(); });
            GM_registerMenuCommand('重试失败章节', retryFailed);
            GM_registerMenuCommand('导出合并清单（可选）', () => exportManifest(false));
            GM_registerMenuCommand('清除任务', clearTask);
        }
    } catch (_) {}

    try {
        if (ENGINE_OWNED) {
            if (typeof W.__stvFixHtml !== 'function') W.__stvFixHtml = simpleTransform;
            if (typeof W.__stvFixCatalog !== 'function') W.__stvFixCatalog = processCatalogResponse;
            if (typeof W.__stvCatCache !== 'function') W.__stvCatCache = loadZh;
            W.__stvZhCompat = {
                version: VER, standby: false, active: () => true,
                isBusy: () => BUSY, refresh: () => { syncBusy(); return BUSY; },
                setBusy: v => { BUSY = !!v; if (BUSY) restoreAllRaw(); else scheduleSweep(); return BUSY; },
                release: () => { syncBusy(); return BUSY; },
                restoreRaw: () => { restoreAllRaw(); return true; },
                optimize: () => { if (!BUSY) fallbackSweep(); return !BUSY; }
            };
        }
        W.__stvGrabber = {
            version: VER,
            schema: SCHEMA,
            standaloneMerge: true,
            state: () => {
                const j = loadJob(), p = loadProg();
                if (!j || !p) return null;
                return { running: !!p.running, paused: !!p.paused, index: p.index, queue: j.items, bookKey: j.bookKey, total: j.items.length };
            },
            pause: pauseTask, resume: resumeTask, open: () => toggleDrawer(true)
        };
    } catch (_) {}
})();
