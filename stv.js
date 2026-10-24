// ==UserScript==
// @name         STV Auto-Chinese
// @namespace    stv-auto-zh
// @version      7.1
// @description  Automatic restoration of sangtacviet chapters to original Chinese text. Fully automatic, no buttons, high-performance lazy loading.
// @match        *://sangtacviet.com/*
// @match        *://sangtacviet.vip/*
// @match        *://sangtacviet.app/*
// @match        *://*.sangtacviet.com/*
// @match        *://*.sangtacviet.vip/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const CONTENT_ID_RE = /^(maincontent|cld-)/;
    const CHAPTER_MARK_RE = /<i\s+[^>]*\bt\s*=\s*['"][^'"]+['"]/i;
    const WATERMARK_RE = /Bạn đang đọc|Người mua|bản lưu trong hệ thống|Vì\s+vấn\s+đề\s+nội\s+dung|không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc|Đọc trên web/i;
    const BLOCK_TAGS = new Set([
        'P', 'DIV', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
        'UL', 'OL', 'LI', 'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TR', 'TD', 'TH',
        'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'CENTER', 'FORM', 'FIELDSET'
    ]);

    const FIRST_SCREEN = 6;
    const IO_MARGIN = '800px 0px';
    const BATCH_FALLBACK = 15;
    const PARSE_TIMEOUT = 3000;

    let suppressSet = false;
    let styleInjected = false;
    const states = new WeakMap();
    const parser = new DOMParser();

    const ric = window.requestIdleCallback
        ? fn => window.requestIdleCallback(fn, { timeout: 120 })
        : fn => setTimeout(fn, 1);

    const isIOSSafari = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

    function injectStyles() {
        if (styleInjected) return;
        styleInjected = true;
        const el = document.createElement('style');
        const cv = isIOSSafari ? '' : 'content-visibility:auto;contain-intrinsic-size:auto 1.6em;';
        el.textContent =
            '.stv-b{' + cv +
            'margin:0 0 1em;line-height:1.7;word-break:break-word}' +
            '.stv-b img{max-width:100%;height:auto;display:block;margin:.5em auto}';
        (document.head || document.documentElement).appendChild(el);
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
        let s = stripTags(html, '<script', '</script>');
        s = stripTags(s, '<style', '</style>');
        s = s.replace(/<p\b[^>]*>\s*Vì\s+vấn\s+đề\s+nội\s+dung[\s\S]{0,120}?<\/p>/gi, '');
        return s;
    }

    function transform(rawHtml) {
        const cleaned = stripNoise(rawHtml);
        const doc = parser.parseFromString(cleaned, 'text/html');
        const body = doc.body;

        body.querySelectorAll('script,style').forEach(n => n.remove());

        body.querySelectorAll('p,div,center,span').forEach(el => {
            if (el.querySelector('i[t],img')) return;
            const txt = (el.textContent || '').trim();
            if (!txt || txt.length > 200) return;
            if (!WATERMARK_RE.test(txt)) return;

            const parent = el.parentElement;
            el.remove();

            if (parent && parent.tagName === 'P' &&
                !parent.textContent.trim() &&
                !parent.querySelector('img')) {
                parent.remove();
            }
        });

        body.querySelectorAll('i[t]').forEach(el => {
            const cls = el.getAttribute('class') || '';
            if (/^fa[rsbl]?\b/i.test(cls)) return;

            const zh = el.getAttribute('t') || '';

            let p = el.previousSibling;
            while (p && p.nodeType === 3 && !p.nodeValue.trim()) {
                const d = p; p = p.previousSibling; d.remove();
            }
            let n = el.nextSibling;
            while (n && n.nodeType === 3 && !n.nodeValue.trim()) {
                const d = n; n = n.nextSibling; d.remove();
            }
            p = el.previousSibling;
            if (p && p.nodeType === 3) {
                const v = p.nodeValue.replace(/\s+$/, '');
                if (v !== p.nodeValue) p.nodeValue = v;
            }
            n = el.nextSibling;
            if (n && n.nodeType === 3) {
                const v = n.nodeValue.replace(/^\s+/, '');
                if (v !== n.nodeValue) n.nodeValue = v;
            }

            el.textContent = zh;
            el.removeAttribute('t');
            el.removeAttribute('h');
            el.removeAttribute('v');
            el.removeAttribute('p');
        });

        const blocks = [];
        let buf = [];

        function flush() {
            if (!buf.length) return;
            const html = buf.map(nd =>
                nd.nodeType === 3 ? nd.textContent : nd.outerHTML
            ).join('').trim();
            if (html) blocks.push(html);
            buf = [];
        }

        (function walk(node) {
            for (const child of node.childNodes) {
                if (child.nodeType === 3) {
                    buf.push(child);
                } else if (child.nodeType === 1) {
                    if (child.tagName === 'BR') {
                        flush();
                    } else if (BLOCK_TAGS.has(child.tagName)) {
                        flush();
                        const h = child.outerHTML.trim();
                        if (h) blocks.push(h);
                    } else {
                        buf.push(child);
                    }
                }
            }
        })(body);
        flush();

        return blocks;
    }

    let pxPerChar = 27 / 55;

    function estimatePx(html) {
        return Math.max(27, Math.ceil(html.length * pxPerChar));
    }

    function calibrate(node) {
        if (!('ResizeObserver' in window)) return;
        const ro = new ResizeObserver(entries => {
            for (const entry of entries) {
                const h = entry.contentRect.height;
                const len = node.textContent.length;
                if (h > 0 && len > 20) {
                    const newPx = h / len;
                    pxPerChar = pxPerChar * 0.7 + newPx * 0.3;
                }
                ro.disconnect();
            }
        });
        ro.observe(node);
    }

    function safeSet(el, html) {
        suppressSet = true;
        try { el.innerHTML = html; } finally { suppressSet = false; }
    }

    function isContentContainer(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.id && CONTENT_ID_RE.test(el.id)) return true;
        if (el.closest && el.closest('#inner') &&
            el.classList && el.classList.contains('contentbox')) return true;
        return false;
    }

    function lazyRender(container, rawHtml) {
        injectStyles();

        const old = states.get(container);
        if (old && old.io) old.io.disconnect();
        if (old && old.timer) clearTimeout(old.timer);

        const st = { io: null, parts: null, rendered: 0, total: 0, timer: 0 };
        states.set(container, st);

        safeSet(container, '<div class="stv-b" style="color:#999;font-size:14px">Loading...</div>');

        st.timer = setTimeout(() => {
            if (states.get(container) === st && st.rendered === 0) {
                safeSet(container, rawHtml);
            }
        }, PARSE_TIMEOUT);

        ric(() => {
            if (states.get(container) !== st) return;
            clearTimeout(st.timer);

            let parts;
            try { parts = transform(rawHtml); }
            catch (e) { safeSet(container, rawHtml); return; }

            if (!parts.length) { safeSet(container, ''); return; }

            st.parts = parts;
            st.total = parts.length;
            const first = Math.min(parts.length, FIRST_SCREEN);

            const frag = document.createDocumentFragment();
            const pendingNodes = [];

            for (let i = 0; i < parts.length; i++) {
                const div = document.createElement('div');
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

            if (first >= parts.length) { st.parts = null; return; }

            if ('IntersectionObserver' in window) {
                let queue = [];
                let rafId = 0;

                st.io = new IntersectionObserver(entries => {
                    for (const e of entries) {
                        if (e.isIntersecting) {
                            queue.push(e.target);
                            st.io.unobserve(e.target);
                        }
                    }
                    if (!queue.length || rafId) return;

                    rafId = requestAnimationFrame(() => {
                        rafId = 0;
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
                            st.parts = null;
                            if (st.io) { st.io.disconnect(); st.io = null; }
                        }
                    });
                }, { root: null, rootMargin: IO_MARGIN, threshold: 0 });

                for (let i = 0; i < pendingNodes.length; i++) {
                    st.io.observe(pendingNodes[i]);
                }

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
                    else st.parts = null;
                };
                setTimeout(step, 50);
            }
        });
    }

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

    (function hookAll() {
        const proto = window.Element ? Element.prototype : HTMLElement.prototype;

        hookProperty(proto, 'innerHTML', function (val, desc) {
            if (suppressSet) return desc.set.call(this, val);
            if (isContentContainer(this) &&
                typeof val === 'string' && val.length > 200 &&
                CHAPTER_MARK_RE.test(val)) {
                try { lazyRender(this, val); return; } catch (_) {}
            }
            return desc.set.call(this, val);
        });

        hookProperty(proto, 'outerHTML', function (val, desc) {
            if (suppressSet) return desc.set.call(this, val);
            if (isContentContainer(this) &&
                typeof val === 'string' && val.length > 200 &&
                CHAPTER_MARK_RE.test(val)) {
                try { lazyRender(this, val); return; } catch (_) {}
            }
            return desc.set.call(this, val);
        });

        const origInsert = proto.insertAdjacentHTML;
        if (typeof origInsert === 'function') {
            proto.insertAdjacentHTML = function (pos, val) {
                if (!suppressSet && isContentContainer(this) &&
                    typeof val === 'string' && val.length > 200 &&
                    CHAPTER_MARK_RE.test(val)) {
                    try { lazyRender(this, val); return; } catch (_) {}
                }
                return origInsert.call(this, pos, val);
            };
        }
    })();

    const _open = XMLHttpRequest.prototype.open;
    const _send = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (m, url) {
        try { this._u = String(url || ''); } catch (_) {}
        return _open.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function (body) {
        try {
            const s = (this._u || '') + '&' + (body ? String(body) : '');
            if (/sajax=readchapter/.test(s) && /prefetch=true/.test(s)) return;
        } catch (_) {}
        return _send.apply(this, arguments);
    };

    function fallbackSweep() {
        document.querySelectorAll('#maincontent, [id^="cld-"]').forEach(root => {
            if (states.has(root)) return;
            const html = root.innerHTML;
            if (html && html.length > 200 && CHAPTER_MARK_RE.test(html)) {
                lazyRender(root, html);
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', fallbackSweep);
    } else {
        setTimeout(fallbackSweep, 0);
    }

})();