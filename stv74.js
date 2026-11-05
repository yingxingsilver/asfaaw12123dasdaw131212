// ==UserScript==
// @name         STV Auto-Chinese (Pro)
// @namespace    stv-auto-zh-pro
// @version      7.4
// @description  Automatic restoration of sangtacviet chapters & directory to original Chinese text. Fully automatic, high-performance lazy loading. Fix spaced <i id="ran..."> Chinese text and Vietnamese source warning.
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

    const T_MARK_RE = /<i\s+[^>]*\bt\s*=\s*['"][^'"]+['"]/i;
    const RAN_MARK_RE = /<i\s+[^>]*\bid\s*=\s*['"]ran/i;

    const WATERMARK_RE = /Bạn đang đọc|Người mua|bản lưu trong hệ thống|Vì\s+vấn\s+đề\s+nội\s+dung|nguồn\s+này\s+không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc|không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc|Đọc trên web/i;

    const BLOCK_TAGS = new Set([
        'P', 'DIV', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
        'UL', 'OL', 'LI', 'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TR', 'TD', 'TH',
        'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'CENTER', 'FORM', 'FIELDSET'
    ]);

    const JOIN_TAGS = new Set([
        'I', 'SPAN', 'B', 'EM', 'STRONG', 'A', 'FONT', 'U', 'S'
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

    // 中文 / 中文标点 / 常用标点之间多余空格清理
    const RE_HAN_HAN = /([\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])\s+(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/g;
    const RE_HAN_PUNCT = /([\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])\s+(?=[\u3000-\u303F\uFF00-\uFFEF.,!?;:"'\]\[\()~…—–-])/g;
    const RE_PUNCT_HAN = /([\u3000-\u303F\uFF00-\uFFEF.,!?;:"'\]\[\()~…—–-])\s+(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/g;

    function hasMark(html) {
        return typeof html === 'string' && (T_MARK_RE.test(html) || RAN_MARK_RE.test(html));
    }

    function cleanText(s) {
        if (!s) return '';

        s = String(s)
            .replace(/\u00a0/g, ' ')
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/ {2,}/g, ' ');

        // 只清理中文相关空格，避免破坏英文单词之间空格
        s = s
            .replace(RE_HAN_HAN, '$1')
            .replace(RE_HAN_PUNCT, '$1')
            .replace(RE_PUNCT_HAN, '$1');

        // 中文标点前后空格清理
        s = s
            .replace(/([\u3000-\u303F\uFF00-\uFFEF])\s+/g, '$1')
            .replace(/\s+([\u3000-\u303F\uFF00-\uFFEF])/g, '$1');

        return s.trim();
    }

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
            if (end === -1) {
                s = s.slice(0, idx);
                break;
            }
            s = s.slice(0, idx) + s.slice(end + cLen);
        }

        return s;
    }

    function stripNoise(html) {
        let s = stripTags(html, '<script', '</script>');
        s = stripTags(s, '<style', '</style>');

        // 删除常见越南语来源提示段
        s = s.replace(/<p\b[^>]*>\s*Vì\s+vấn\s+đề[\s\S]{0,300}?văn\s+bản\s+gốc[^<]*<\/p>/gi, '');
        s = s.replace(/<div\b[^>]*>\s*Vì\s+vấn\s+đề[\s\S]{0,300}?văn\s+bản\s+gốc[^<]*<\/div>/gi, '');

        // 删除裸露文本提示
        s = s.replace(/Vì\s+vấn\s+đề\s+nội\s+dung[\s\S]{0,300}?văn\s+bản\s+gốc\.?/gi, '');
        s = s.replace(/nguồn\s+này\s+không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc\.?/gi, '');

        return s;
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

                if (
                    parent &&
                    /^(P|DIV|SECTION|CENTER)$/.test(parent.tagName) &&
                    !parent.textContent.trim() &&
                    !parent.querySelector('img')
                ) {
                    parent.remove();
                }
            }
        }
    }

    function translateTEl(el) {
        if (!el || el.nodeType !== 1 || el.tagName !== 'I') return;

        const cls = el.getAttribute('class') || '';
        if (/^fa[rsbl]?\b/i.test(cls)) return;

        const zh = el.getAttribute('t') || '';
        if (!zh) return;

        el.textContent = cleanText(zh);

        el.removeAttribute('t');
        el.removeAttribute('h');
        el.removeAttribute('v');
        el.removeAttribute('p');
    }

    function translateRanEl(el) {
        if (!el || el.nodeType !== 1 || el.tagName !== 'I') return;

        const id = el.getAttribute('id') || '';
        if (!/^ran/i.test(id)) return;

        el.textContent = cleanText(el.textContent || '');

        // 删除 id，避免大量重复 id，也方便后续不再重复处理
        el.removeAttribute('id');
    }

    function translateOne(el) {
        if (!el || el.nodeType !== 1 || el.tagName !== 'I') return;

        if (el.hasAttribute('t')) {
            translateTEl(el);
        } else if (/^ran/i.test(el.getAttribute('id') || '')) {
            translateRanEl(el);
        }
    }

    function isJoinable(el) {
        return el && el.nodeType === 1 && JOIN_TAGS.has(el.tagName);
    }

    function normalizeInline(root) {
        if (!root) return;

        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
        const drop = [];
        let node;

        while ((node = walker.nextNode())) {
            const old = node.nodeValue;
            const val = cleanText(old);

            if (val !== old) node.nodeValue = val;

            if (!val) {
                const prev = node.previousSibling;
                const next = node.nextSibling;

                // 删除两个内联元素之间的空白文本节点
                // 例如：</i> <i>、</span> <span>
                if (isJoinable(prev) && isJoinable(next)) {
                    drop.push(node);
                }
            }
        }

        for (const n of drop) {
            if (n.parentNode) n.remove();
        }
    }

    function simpleTransform(html) {
        try {
            const cleaned = stripNoise(html);
            const doc = parser.parseFromString(cleaned, 'text/html');
            const body = doc.body;

            body.querySelectorAll('script,style').forEach(n => n.remove());

            removeWatermarkElements(body);

            body.querySelectorAll('i[t]').forEach(translateTEl);
            body.querySelectorAll('i[id^="ran"]').forEach(translateRanEl);

            normalizeInline(body);

            return body.innerHTML;
        } catch (_) {
            return html;
        }
    }

    function transform(rawHtml) {
        const cleaned = stripNoise(rawHtml);
        const doc = parser.parseFromString(cleaned, 'text/html');
        const body = doc.body;

        body.querySelectorAll('script,style').forEach(n => n.remove());

        removeWatermarkElements(body);

        body.querySelectorAll('i[t]').forEach(translateTEl);
        body.querySelectorAll('i[id^="ran"]').forEach(translateRanEl);

        normalizeInline(body);

        const blocks = [];
        let buf = [];

        function flush() {
            if (!buf.length) return;

            let html = buf.map(nd =>
                nd.nodeType === 3 ? nd.textContent : nd.outerHTML
            ).join('');

            html = cleanText(html);

            if (html) blocks.push(html);
            buf = [];
        }

        (function walk(node) {
            const children = Array.from(node.childNodes);

            for (const child of children) {
                if (child.nodeType === 3) {
                    buf.push(child);
                } else if (child.nodeType === 1) {
                    if (child.tagName === 'BR') {
                        flush();
                    } else if (BLOCK_TAGS.has(child.tagName)) {
                        flush();

                        let h = child.outerHTML;
                        h = cleanText(h);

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
        try {
            el.innerHTML = html;
        } finally {
            suppressSet = false;
        }
    }

    function isContentContainer(el) {
        if (!el || el.nodeType !== 1) return false;

        if (el.id && CONTENT_ID_RE.test(el.id)) return true;

        if (
            el.closest &&
            el.closest('#inner') &&
            el.classList &&
            el.classList.contains('contentbox')
        ) {
            return true;
        }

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
                // 超时兜底：至少先去掉越南语提示，避免白屏/卡死
                try {
                    safeSet(container, stripNoise(rawHtml));
                } catch (_) {
                    safeSet(container, rawHtml);
                }
            }
        }, PARSE_TIMEOUT);

        ric(() => {
            if (states.get(container) !== st) return;

            clearTimeout(st.timer);

            let parts;
            try {
                parts = transform(rawHtml);
            } catch (_) {
                try {
                    safeSet(container, stripNoise(rawHtml));
                } catch (_2) {
                    safeSet(container, rawHtml);
                }
                return;
            }

            if (!parts.length) {
                safeSet(container, '');
                return;
            }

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

            if (first >= parts.length) {
                st.parts = null;
                return;
            }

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

                        const batch = queue;
                        queue = [];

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
                            if (st.io) {
                                st.io.disconnect();
                                st.io = null;
                            }
                        }
                    });
                }, {
                    root: null,
                    rootMargin: IO_MARGIN,
                    threshold: 0
                });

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
            get() {
                return desc.get.call(this);
            },
            set(val) {
                return handler.call(this, val, desc);
            }
        });

        return true;
    }

    function nativeSet(desc, el, val) {
        suppressSet = true;
        try {
            desc.set.call(el, val);
        } finally {
            suppressSet = false;
        }
    }

    function nativeInsert(origInsert, el, pos, val) {
        suppressSet = true;
        try {
            origInsert.call(el, pos, val);
        } finally {
            suppressSet = false;
        }
    }

    (function hookAll() {
        const proto = window.Element ? Element.prototype : HTMLElement.prototype;

        hookProperty(proto, 'innerHTML', function (val, desc) {
            if (suppressSet) return desc.set.call(this, val);

            if (hasMark(val)) {
                if (isContentContainer(this) && val.length > 200) {
                    try {
                        lazyRender(this, val);
                        return;
                    } catch (_) {}
                } else {
                    try {
                        nativeSet(desc, this, simpleTransform(val));
                        return;
                    } catch (_) {}
                }
            }

            return desc.set.call(this, val);
        });

        hookProperty(proto, 'outerHTML', function (val, desc) {
            if (suppressSet) return desc.set.call(this, val);

            if (hasMark(val)) {
                if (isContentContainer(this) && val.length > 200) {
                    try {
                        lazyRender(this, val);
                        return;
                    } catch (_) {}
                } else {
                    try {
                        nativeSet(desc, this, simpleTransform(val));
                        return;
                    } catch (_) {}
                }
            }

            return desc.set.call(this, val);
        });

        const origInsert = proto.insertAdjacentHTML;

        if (typeof origInsert === 'function') {
            proto.insertAdjacentHTML = function (pos, val) {
                if (!suppressSet && hasMark(val)) {
                    if (isContentContainer(this) && val.length > 200) {
                        try {
                            lazyRender(this, val);
                            return;
                        } catch (_) {}
                    } else {
                        try {
                            nativeInsert(origInsert, this, pos, simpleTransform(val));
                            return;
                        } catch (_) {}
                    }
                }

                return origInsert.call(this, pos, val);
            };
        }
    })();

    // -----------------------------
    // 目录响应处理
    // -----------------------------

    const CAT_URL_RE = /sajax=(?:getchapterlist|chapterlist|getchap|listchapter|catalog)|\/(?:chapterlist|catalog)|ngmar=chapterlist|danh[-_]sach/i;

    const CAT_ENTRY_RE = /([\s\S]+?)(-\/-vip-\/\/-1-\/-|-\/\/-vip-\/\/-1-\/-|-\/-unvip-\/\/-1-\/-|-\/\/-unvip-\/\/-1-\/-|-\/\/-1-\/-)(\d{6,12})(-\/-|$)/g;

    const CAT_RULES = [
        [/^Chương\s+mở\s+đầu\b/gi, '序章'],
        [/^Chương\s+đẩy\b/gi, '推书'],
        [/Chương\s+(\d+)\s*:/gi, '第$1章：'],
        [/Chương\s+(\d+)/gi, '第$1章'],

        [/Liên\s+động\s+phiên\s+ngoại/gi, '联动番外'],
        [/Chuyển\s+đổi\s+phiên\s+ngoại/gi, '转换番外'],
        [/Đặc\s+biệt\s+phiên\s+ngoại/gi, '特别番外'],
        [/Quái\s+văn\s+thư\s+phiên\s+ngoại/gi, '怪文书番外'],
        [/Phiên\s+ngoại/gi, '番外'],

        [/Trì\s+hoãn\s+đổi\s+mới\s+thông\s+tri/gi, '延期更新通知'],
        [/Giấy\s+nghỉ\s+phép/gi, '请假条'],
        [/Thông\s+tri/gi, '通知'],
        [/Đổi\s+mới/gi, '更新'],
        [/Bỏ\s+phiếu/gi, '投票'],
        [/Thi\s+công/gi, '施工'],

        [/Đại\s+chương/gi, '大章'],
        [/Mã\s+nương/gi, '马娘'],
        [/Huấn\s+luyện\s+viên/gi, '训练员'],
        [/Quán\s+vỉa\s+hè/gi, '路边摊'],
        [/Hoàng\s+đế/gi, '皇帝'],
        [/Đế\s+vương/gi, '帝王'],
        [/Linh\s+bảo/gi, '灵宝'],
        [/Thỏ\s+trắng/gi, '白兔'],
        [/Nhà\s+ăn/gi, '食堂'],
        [/Đêm\s+khuya/gi, '深夜']
    ];

    function translateCatalogTitle(t) {
        t = cleanText(t);

        for (const [re, rep] of CAT_RULES) {
            t = t.replace(re, rep);
        }

        return cleanText(t);
    }

    function normalizeCatalogRaw(text) {
        let s = text;

        // 兼容未解析 JSON 中残留的 \/ 转义
        s = s.replace(/\\\//g, '/');

        s = s.replace(CAT_ENTRY_RE, function (m, title, sep, id, tail) {
            return translateCatalogTitle(title) + sep + id + (tail || '');
        });

        return s;
    }

    function processCatalogString(text) {
        if (!text) return text;

        let s = stripNoise(text);

        // 如果目录本身是 HTML，并且包含 i[t] / i[id=ran...]
        if (hasMark(s)) {
            try {
                return simpleTransform(s);
            } catch (_) {}
        }

        // 如果是类似 response.json 的拼接目录字符串
        if (/-\/\/-|-\/-|\\\/\\\/|\\\/-/.test(s)) {
            try {
                s = normalizeCatalogRaw(s);
            } catch (_) {}
        }

        return s;
    }

    function processCatalogResponse(text) {
        if (!text) return text;

        // 超大响应保护，手机端优先流畅
        if (text.length > 2000000) {
            return stripNoise(text);
        }

        // 优先按 JSON 处理
        try {
            const obj = JSON.parse(text);

            if (obj && typeof obj === 'object') {
                let changed = false;

                const walk = (o) => {
                    for (const k in o) {
                        const v = o[k];

                        if (typeof v === 'string') {
                            const nv = processCatalogString(v);
                            if (nv !== v) {
                                o[k] = nv;
                                changed = true;
                            }
                        } else if (v && typeof v === 'object') {
                            walk(v);
                        }
                    }
                };

                walk(obj);

                return changed ? JSON.stringify(obj) : text;
            }
        } catch (_) {}

        return processCatalogString(text);
    }

    function overrideXhrResponse(xhr, text) {
        try {
            Object.defineProperty(xhr, 'responseText', {
                configurable: true,
                get() {
                    return text;
                }
            });
        } catch (_) {}

        try {
            Object.defineProperty(xhr, 'response', {
                configurable: true,
                get() {
                    return text;
                }
            });
        } catch (_) {}
    }

    function patchXhrCatalog(xhr) {
        xhr.addEventListener('readystatechange', function () {
            if (this.readyState !== 4) return;
            if (this.status < 200 || this.status >= 300) return;

            try {
                const original = this.responseText;
                if (typeof original !== 'string' || !original) return;

                const fixed = processCatalogResponse(original);
                if (fixed !== original) {
                    overrideXhrResponse(this, fixed);
                }
            } catch (_) {}
        });
    }

    const _open = XMLHttpRequest.prototype.open;
    const _send = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (m, url) {
        try {
            this._stvUrl = String(url || '');
        } catch (_) {}

        return _open.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function (body) {
        try {
            const u = this._stvUrl || '';
            const b = body ? String(body) : '';
            const s = u + '&' + b;

            // 屏蔽预取章节，减少手机端压力
            if (/sajax=readchapter/.test(s) && /prefetch=true/.test(s)) {
                return;
            }

            if (CAT_URL_RE.test(s)) {
                patchXhrCatalog(this);
            }
        } catch (_) {}

        return _send.apply(this, arguments);
    };

    if (window.fetch) {
        const _fetch = window.fetch;

        window.fetch = function (input, init) {
            let url = '';

            try {
                url = typeof input === 'string'
                    ? input
                    : (input && input.url ? input.url : '');
            } catch (_) {}

            let bodyStr = '';
            try {
                bodyStr = init && init.body ? String(init.body) : '';
            } catch (_) {}

            const p = _fetch.apply(this, arguments);

            try {
                if (!CAT_URL_RE.test(url + '&' + bodyStr)) {
                    return p;
                }
            } catch (_) {
                return p;
            }

            return p.then(response => {
                try {
                    const clone = response.clone();

                    return clone.text().then(text => {
                        const fixed = processCatalogResponse(text);

                        if (fixed !== text) {
                            return new Response(fixed, {
                                status: response.status,
                                statusText: response.statusText,
                                headers: response.headers
                            });
                        }

                        return response;
                    }).catch(() => response);
                } catch (_) {
                    return response;
                }
            });
        };
    }

    // -----------------------------
    // DOM 监听与兜底扫描
    // -----------------------------

    const moNodes = new Set();
    let moQueued = false;

    function processAddedNode(node) {
        if (!node || node.nodeType !== 1) return;
        if (!node.isConnected) return;

        if (node.closest && node.closest('#maincontent, [id^="cld-"]')) return;

        let found = false;

        if (node.matches && node.matches('i[t], i[id^="ran"]')) {
            translateOne(node);
            found = true;
        }

        if (node.querySelectorAll) {
            const els = node.querySelectorAll('i[t], i[id^="ran"]');
            if (els.length) {
                found = true;
                els.forEach(translateOne);
            }
        }

        if (found) {
            normalizeInline(node);
        }
    }

    function flushMoQueue() {
        moQueued = false;

        for (const node of moNodes) {
            processAddedNode(node);
        }

        moNodes.clear();
    }

    const mo = new MutationObserver(mutations => {
        for (const m of mutations) {
            for (const node of m.addedNodes) {
                if (node.nodeType === 1) {
                    moNodes.add(node);
                }
            }
        }

        if (!moQueued && moNodes.size) {
            moQueued = true;
            requestAnimationFrame(flushMoQueue);
        }
    });

    function fallbackSweep() {
        // 1. 章节正文容器：懒渲染
        document.querySelectorAll('#maincontent, [id^="cld-"]').forEach(root => {
            if (states.has(root)) return;

            const html = root.innerHTML;
            if (html && html.length > 200 && hasMark(html)) {
                lazyRender(root, html);
            }
        });

        // 2. 目录 / 侧边栏 / 非正文容器：直接汉化并清理空格
        const els = document.querySelectorAll('i[t], i[id^="ran"]');
        const parents = new Set();

        els.forEach(el => {
            if (el.closest && el.closest('#maincontent, [id^="cld-"]')) return;

            translateOne(el);

            if (el.parentElement) {
                parents.add(el.parentElement);
            }
        });

        parents.forEach(p => normalizeInline(p));
    }

    function boot() {
        fallbackSweep();

        if (document.body) {
            mo.observe(document.body, {
                childList: true,
                subtree: true
            });
        }
    }

    function scheduleSweep() {
        setTimeout(fallbackSweep, 0);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        setTimeout(boot, 0);
    }

    window.addEventListener('load', () => {
        setTimeout(fallbackSweep, 120);
    });

    // SPA / 历史导航兜底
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

        window.addEventListener('popstate', scheduleSweep);
    } catch (_) {}
})();
