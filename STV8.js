// ==UserScript==
// @name         STV Auto-Chinese (Pro)
// @namespace    stv-auto-zh-pro
// @version      8.0
// @description  Automatic restoration of sangtacviet chapters & directory to original Chinese text. Performance edition: single-pass mark detection, guarded noise/watermark cleanup, early-exit CJK cleaning, reusable template fragment parser, adaptive lazy rendering. Catalog restored from oridata with random-space repair.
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

// -----------------------------
// 设备自适应（低端机降载）
// -----------------------------
const LOW_END =
(navigator.deviceMemory && navigator.deviceMemory <= 2) ||
(navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2);
const FIRST_SCREEN = LOW_END ? 3 : 6;
const IO_MARGIN = LOW_END ? '400px 0px' : '800px 0px';
const BATCH_FALLBACK = LOW_END ? 8 : 15;
const PARSE_TIMEOUT = 3000;

const CONTENT_ID_RE = /^(maincontent|cld-)/;
// 合并标记检测：一条正则一次扫描（t 属性非空 / id 以 ran 开头）
const MARK_RE = /<i\s[^>]*(?:\bt\s*=\s*['"][^'"]|id\s*=\s*['"]ran)/i;
const WATERMARK_RE = /Bạn đang đọc|Người mua|bản lưu trong hệ thống|Vì\s+vấn\s+đề\s+nội\s+dung|nguồn\s+này\s+không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc|không\s+hỗ\s+trợ\s+xem\s+văn\s+bản\s+gốc|Đọc trên web/i;
const BLOCK_TAGS = new Set([
'P', 'DIV', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
'UL', 'OL', 'LI', 'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TR', 'TD', 'TH',
'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'CENTER', 'FORM', 'FIELDSET'
]);
const JOIN_TAGS = new Set(['I', 'SPAN', 'B', 'EM', 'STRONG', 'A', 'FONT', 'U', 'S']);
const MO_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'IMG', 'BR', 'HR', 'INPUT', 'IFRAME']);

let suppressSet = false;
let styleInjected = false;
const states = new WeakMap();
const ric = window.requestIdleCallback
? fn => window.requestIdleCallback(fn, { timeout: 120 })
: fn => setTimeout(fn, 1);
const isIOSSafari = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

// 在 hook 之前捕获原生 innerHTML setter，供 template 解析复用
const NATIVE_INNERHTML_SET =
Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML').set;
const tpl = document.createElement('template');
const parser = new DOMParser(); // 仅异常回退使用

// -----------------------------
// 文本清理（合并空白趟 + 无 CJK 早退）
// -----------------------------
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
// 纯越南语 / 标点文本直接跳过 5 趟中文正则
if (RE_ANY_CJK.test(s)) {
s = s
.replace(RE_HAN_HAN, '$1')
.replace(RE_HAN_PUNCT, '$1')
.replace(RE_PUNCT_HAN, '$1')
.replace(RE_CJKP_WS, '$1')
.replace(RE_WS_CJKP, '$1');
}
return s.trim();
}

// 廉价预筛 + 单正则
function hasMark(html) {
return typeof html === 'string' &&
html.indexOf('<i') !== -1 &&
MARK_RE.test(html);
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
if (end === -1) { s = s.slice(0, idx); break; }
s = s.slice(0, idx) + s.slice(end + cLen);
}
return s;
}

// 命中关键词才执行对应清理，避免无谓正则扫描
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
return html.indexOf('Bạn') !== -1 ||
html.indexOf('Người mua') !== -1 ||
html.indexOf('Đọc trên web') !== -1 ||
html.indexOf('bản lưu') !== -1;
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
el.removeAttribute('id');
}
function translateOne(el) {
if (!el || el.nodeType !== 1 || el.tagName !== 'I') return;
if (el.hasAttribute('t')) translateTEl(el);
else if (/^ran/i.test(el.getAttribute('id') || '')) translateRanEl(el);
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
if (isJoinable(prev) && isJoinable(next)) drop.push(node);
}
}
for (let i = 0; i < drop.length; i++) {
const n = drop[i];
if (n.parentNode) n.remove();
}
}

// -----------------------------
// 复用 template 的惰性 fragment 解析（替代每次新建 Document）
// -----------------------------
function parseRoot(html) {
NATIVE_INNERHTML_SET.call(tpl, html);
const root = tpl.content;
if (root.childNodes.length || !html.length) return root;
// 极少数完整文档结构回退
try {
return parser.parseFromString(html, 'text/html').body;
} catch (_) {
return root;
}
}

function simpleTransform(html) {
try {
const cleaned = stripNoise(html);
const root = parseRoot(cleaned);
root.querySelectorAll('script,style').forEach(n => n.remove());
if (hasWatermarkHint(cleaned)) removeWatermarkElements(root);
root.querySelectorAll('i[t]').forEach(translateTEl);
root.querySelectorAll('i[id^="ran"]').forEach(translateRanEl);
normalizeInline(root);
return tpl.innerHTML;
} catch (_) {
return html;
}
}

function transform(rawHtml) {
const cleaned = stripNoise(rawHtml);
const root = parseRoot(cleaned);
root.querySelectorAll('script,style').forEach(n => n.remove());
const wm = hasWatermarkHint(cleaned);
if (wm) removeWatermarkElements(root);
root.querySelectorAll('i[t]').forEach(translateTEl);
root.querySelectorAll('i[id^="ran"]').forEach(translateRanEl);
normalizeInline(root);

const blocks = [];
const buf = [];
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
// 直接遍历 live childNodes，避免 Array.from 分配
const children = root.childNodes;
for (let i = 0; i < children.length; i++) {
const child = children[i];
if (child.nodeType === 3) {
buf.push(child);
} else if (child.nodeType === 1) {
if (child.tagName === 'BR') {
flush();
} else if (BLOCK_TAGS.has(child.tagName)) {
flush();
const h = cleanText(child.outerHTML);
if (h) blocks.push(h);
} else {
buf.push(child);
}
}
}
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
if (h > 0 && len > 20) pxPerChar = pxPerChar * 0.7 + (h / len) * 0.3;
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
if (el.closest && el.closest('#inner') && el.classList && el.classList.contains('contentbox')) return true;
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
try { safeSet(container, stripNoise(rawHtml)); }
catch (_) { safeSet(container, rawHtml); }
}
}, PARSE_TIMEOUT);
ric(() => {
if (states.get(container) !== st) return;
clearTimeout(st.timer);
let parts;
try { parts = transform(rawHtml); }
catch (_) {
try { safeSet(container, stripNoise(rawHtml)); }
catch (_2) { safeSet(container, rawHtml); }
return;
}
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
if (e.isIntersecting) { queue.push(e.target); st.io.unobserve(e.target); }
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
else st.parts = null;
};
setTimeout(step, 50);
}
});
}

// -----------------------------
// DOM setter hook（廉价预筛优先）
// -----------------------------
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
(function hookAll() {
const proto = window.Element ? Element.prototype : HTMLElement.prototype;
hookProperty(proto, 'innerHTML', function (val, desc) {
if (suppressSet) return desc.set.call(this, val);
if (typeof val === 'string' && val.length > 0 && hasMark(val)) {
if (val.length > 200 && isContentContainer(this)) {
try { lazyRender(this, val); return; } catch (_) {}
} else {
try { nativeSet(desc, this, simpleTransform(val)); return; } catch (_) {}
}
}
return desc.set.call(this, val);
});
hookProperty(proto, 'outerHTML', function (val, desc) {
if (suppressSet) return desc.set.call(this, val);
if (typeof val === 'string' && val.length > 0 && hasMark(val)) {
if (val.length > 200 && isContentContainer(this)) {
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
if (!suppressSet && typeof val === 'string' && hasMark(val)) {
if (val.length > 200 && isContentContainer(this)) {
try { lazyRender(this, val); return; } catch (_) {}
} else {
try { nativeInsert(origInsert, this, pos, simpleTransform(val)); return; } catch (_) {}
}
}
return origInsert.call(this, pos, val);
};
}
})();

// -----------------------------
// 目录响应处理（oridata 原文还原 + 随机空格修复）
// -----------------------------
const CAT_URL_RE = /sajax=(?:getchapterlist|chapterlist|getchap|listchapter|listchap|catalog)|\/(?:chapterlist|catalog)|ngmar=(?:chapterlist|getchapterlist)|danh[-_]sach/i;
const HAN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const SEP_ENTRY_RE = /-\s*\/\s*\/\s*-/;
const SEP_FIELD_RE = /-\s*\/\s*-/;
const ORI_KEYS = ['oridata', 'orichapterlist', 'orilist', 'origindata', 'rawdata'];
const DATA_KEYS = ['data', 'chapterlist', 'chaplist'];
const CAT_RULES = [
[/^Chương\s+mở\s+đầu\b/gi, '序章'],
[/^Chương\s+đẩy\b/gi, '推书'],
[/C\s*h\s*ư\s*ơ\s*n\s*g\s*(\d+)\s*:/gi, '第$1章：'],
[/C\s*h\s*ư\s*ơ\s*n\s*g\s*(\d+)/gi, '第$1章'],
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
function hasHan(s) { return HAN_RE.test(s); }
function looksLikeCatalog(s) {
return typeof s === 'string' && s.length > 20 &&
/-\s*\/\s*-/.test(s) && /\d{5,12}/.test(s);
}
function findKey(obj, names) {
const keys = Object.keys(obj);
for (let i = 0; i < keys.length; i++) {
if (names.indexOf(keys[i].trim().toLowerCase()) !== -1) return keys[i];
}
return null;
}
function cleanCatalogTitle(t) {
t = cleanText(t);
t = t.replace(/(\d)\s+(?=\d)/g, '$1');
t = t.replace(/^((?:第)?[0-9〇零一二三四五六七八九十百千两]+[章节卷回])(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/, '$1 ');
t = t.replace(/^(番外[0-9]*)(?=[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/, '$1 ');
return t;
}
function translateCatalogTitle(t) {
t = cleanText(t);
for (let i = 0; i < CAT_RULES.length; i++) t = t.replace(CAT_RULES[i][0], CAT_RULES[i][1]);
return cleanText(t);
}
function rebuildCatalog(s, titleFn) {
const trailing = /-\s*\/\s*\/\s*-\s*$/.test(s);
const entries = s.split(SEP_ENTRY_RE);
const out = [];
for (let e = 0; e < entries.length; e++) {
let ent = entries[e].trim();
if (!ent) continue;
const f = ent.split(SEP_FIELD_RE);
if (f.length === 2) {
const id2 = f[0].replace(/\s+/g, '');
if (/^\d{4,12}$/.test(id2)) {
const t2 = titleFn(f[1]);
if (t2) out.push(id2 + '-/-' + t2);
continue;
}
out.push(ent); continue;
}
if (f.length < 3) { out.push(ent); continue; }
const head = f[0].replace(/\s+/g, '');
const id = f[1].replace(/\s+/g, '');
if (!/^\d{4,12}$/.test(id)) { out.push(ent); continue; }
let title = f[2];
let flag = '';
if (f.length > 3) {
const fl = f.slice(3).join('-/-').replace(/\s+/g, '');
if (/^(?:un)?vip$/i.test(fl)) flag = fl.toLowerCase();
else title = f.slice(2).join('-/-');
}
title = titleFn(title);
if (!title) continue;
out.push(head + '-/-' + id + '-/-' + title + (flag ? '-/-' + flag : ''));
}
return out.join('-//-') + (trailing ? '-//-' : '');
}
function processCatalogString(text) {
if (!text) return text;
let s = stripNoise(text);
if (hasMark(s)) {
try { return simpleTransform(s); } catch (_) {}
}
if (looksLikeCatalog(s)) {
try {
return hasHan(s)
? rebuildCatalog(s, cleanCatalogTitle)
: rebuildCatalog(s, translateCatalogTitle);
} catch (_) {}
}
return s;
}
function processCatalogObject(obj) {
let changed = false;
const walk = o => {
if (!o || typeof o !== 'object') return;
const oriKey = findKey(o, ORI_KEYS);
if (oriKey && typeof o[oriKey] === 'string' && looksLikeCatalog(o[oriKey]) && hasHan(o[oriKey])) {
let fx = null;
try { fx = rebuildCatalog(o[oriKey], cleanCatalogTitle); } catch (_) {}
if (fx) {
if (fx !== o[oriKey]) { o[oriKey] = fx; changed = true; }
const dataKey = findKey(o, DATA_KEYS);
if (dataKey) {
if (typeof o[dataKey] === 'string' && o[dataKey] !== fx) { o[dataKey] = fx; changed = true; }
} else { o['data'] = fx; changed = true; }
}
}
const keys = Object.keys(o);
for (let i = 0; i < keys.length; i++) {
const k = keys[i];
const v = o[k];
if (typeof v === 'string') {
let nv = v;
if (looksLikeCatalog(v)) {
try {
nv = hasHan(v)
? rebuildCatalog(v, cleanCatalogTitle)
: rebuildCatalog(v, translateCatalogTitle);
} catch (_) {}
} else {
nv = processCatalogString(v);
}
if (nv !== v) { o[k] = nv; changed = true; }
} else if (v && typeof v === 'object') {
walk(v);
}
}
};
walk(obj);
return changed;
}
function processCatalogResponse(text) {
if (!text) return text;
if (text.length > 2000000) return stripNoise(text);
let obj = null;
try { obj = JSON.parse(text); } catch (_) {}
if (obj && typeof obj === 'object') {
return processCatalogObject(obj) ? JSON.stringify(obj) : text;
}
return processCatalogString(text);
}
function maybeCatalogText(t) {
return typeof t === 'string' && t.length > 40 && t.length <= 2000000 &&
(t.indexOf('oridata') !== -1 || t.indexOf('-/-') !== -1);
}
function hookXhrCatalog(xhr) {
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
if (self.status >= 200 && self.status < 300 && maybeCatalogText(raw)) {
const f = processCatalogResponse(raw);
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
if (this.status >= 200 && this.status < 300) processCatalogObject(raw);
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
// 仅短字符串 body 参与匹配，避免大 POST / FormData 无谓分配
const b = (typeof body === 'string' && body.length < 4096) ? body : '';
const s = u + '&' + b;
if (/sajax=readchapter/.test(s) && /prefetch=true/.test(s)) return;
hookXhrCatalog(this);
} catch (_) {}
return _send.apply(this, arguments);
};
if (window.fetch) {
const _fetch = window.fetch;
window.fetch = function (input, init) {
let url = '';
try { url = typeof input === 'string' ? input : (input && input.url ? input.url : ''); } catch (_) {}
let bodyStr = '';
try {
const bd = init && init.body;
bodyStr = (typeof bd === 'string' && bd.length < 4096) ? bd : '';
} catch (_) {}
let maybe = false;
try {
const s = url + '&' + bodyStr;
maybe = CAT_URL_RE.test(s) || /sajax=|ngmar=|index\.php/i.test(s);
} catch (_) {}
const p = _fetch.apply(this, arguments);
if (!maybe) return p;
return p.then(response => {
try {
const ct = (response.headers.get('content-type') || '').toLowerCase();
if (ct && !/json|text|html/.test(ct)) return response;
const clone = response.clone();
return clone.text().then(text => {
if (!maybeCatalogText(text)) return response;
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
} catch (_) { return response; }
});
};
}

// -----------------------------
// DOM 监听与兜底扫描（过滤 + 防抖）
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
if (found) normalizeInline(node);
}
function flushMoQueue() {
moQueued = false;
for (const node of moNodes) processAddedNode(node);
moNodes.clear();
}
const mo = new MutationObserver(mutations => {
for (const m of mutations) {
const added = m.addedNodes;
for (let i = 0; i < added.length; i++) {
const node = added[i];
if (node.nodeType !== 1) continue;
// 跳过自身渲染产物与不可能含标记的节点
if (node.classList && node.classList.contains('stv-b')) continue;
if (MO_SKIP_TAGS.has(node.tagName)) continue;
moNodes.add(node);
}
}
if (!moQueued && moNodes.size) {
moQueued = true;
requestAnimationFrame(flushMoQueue);
}
});
function fallbackSweep() {
document.querySelectorAll('#maincontent, [id^="cld-"]').forEach(root => {
if (states.has(root)) return;
const html = root.innerHTML;
if (html && html.length > 200 && hasMark(html)) lazyRender(root, html);
});
const els = document.querySelectorAll('i[t], i[id^="ran"]');
if (!els.length) return;
const parents = new Set();
els.forEach(el => {
if (el.closest && el.closest('#maincontent, [id^="cld-"]')) return;
translateOne(el);
if (el.parentElement) parents.add(el.parentElement);
});
parents.forEach(p => normalizeInline(p));
}
function boot() {
fallbackSweep();
if (document.body) mo.observe(document.body, { childList: true, subtree: true });
}
let sweepTimer = 0;
function scheduleSweep() {
if (sweepTimer) return;
sweepTimer = setTimeout(() => { sweepTimer = 0; fallbackSweep(); }, 60);
}
if (document.readyState === 'loading') {
document.addEventListener('DOMContentLoaded', boot);
} else {
setTimeout(boot, 0);
}
window.addEventListener('load', () => { setTimeout(fallbackSweep, 120); });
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