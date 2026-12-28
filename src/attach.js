import { accountPromptCache, contextUsageCooperative, invalidatePromptCache, lastContextUsage } from './api.js';
import { citeWsPath, normalizeWsPath, readWorkspaceFile, scheduleSessionSave, writeWorkspaceFile } from './persist.js';
import { appendQuoteSection, buildQuoteBlock, buildQuoteSection, quoteSectionFor } from './quotes.js';
import { OFAI, toast } from './state.js';
import { iconSvg } from '../ui/icons.js';
import { $ } from '../ui/dom.js';
import { addLog, failToast, setStatusMetrics } from '../ui/log.js';
import { uid } from './util.js';
import { perfStart } from './perf.js';

const SCREENSHOT_DIR = '.ofai/screenshots';
// 任意文件（文档、表格、压缩包、代码……）落到这里；和图片分开放，方便一眼看出"这是我传上来的"。
const UPLOAD_DIR = '.ofai/uploads';
// 单个文件的上限。不是技术限制，是"别把几百兆的东西塞进酒馆的 IndexedDB"：
// 超过它只提示、不拦，仍然能传（用户自己清楚在干什么）。
const LARGE_FILE_BYTES = 64 * 1024 * 1024;
const IMAGE_UNSUPPORT_RE = /does not support image|image_url|vision|multimodal not supported|images? (are )?(not |un)supported|不支持.*(图片|图像|视觉|多模态)|unable to process (input )?image|invalid.*image|no.*vision|doesn'?t support (image|vision|multimodal)/i;

function pad2(n) {
    return String(n).padStart(2, '0');
}

export function screenshotStamp(d = new Date()) {
    return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate())
        + '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}

export function citeAttachmentPath(path) {
    return citeWsPath(path);
}

function safeBaseName(name) {
    const raw = String(name || 'image').replace(/\\/g, '/').split('/').pop() || 'image';
    const stripped = raw.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, '_').replace(/^\.+/, '') || 'image';
    return stripped.slice(0, 80);
}

function extFrom(name, mime) {
    const m = String(name || '').match(/(\.[a-zA-Z0-9]{1,8})$/);
    if (m) return m[1].toLowerCase();
    const t = String(mime || '').toLowerCase();
    if (t === 'image/jpeg' || t === 'image/jpg') return '.jpg';
    if (t === 'image/webp') return '.webp';
    if (t === 'image/gif') return '.gif';
    if (t === 'image/svg+xml') return '.svg';
    return '.png';
}

function mimeOf(file, fallback) {
    const t = String(file && file.type || '').trim();
    if (t) return t;
    return fallback || 'image/png';
}

export function isImageFile(file) {
    if (!file) return false;
    if (String(file.type || '').startsWith('image/')) return true;
    return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(String(file.name || ''));
}

export function hasPendingAttachments() {
    return Array.isArray(OFAI.pendingAttachments) && OFAI.pendingAttachments.length > 0;
}

export function snapshotPendingAttachments() {
    const list = Array.isArray(OFAI.pendingAttachments) ? OFAI.pendingAttachments.slice() : [];
    OFAI.pendingAttachments = [];
    renderPendingAttachments();
    return list;
}

export function historyHasSendableImages(history) {
    const list = history || OFAI.convHistory || [];
    return list.some((m) => Array.isArray(m?.attachments) && m.attachments.some((a) => a && a.path && !a.asPath));
}

export function isImageUnsupportedError(error) {
    const msg = String(error?.message || error || '');
    return IMAGE_UNSUPPORT_RE.test(msg);
}

export function applyImagePathFallback(history) {
    let n = 0;
    const list = history || OFAI.convHistory || [];
    list.forEach((m) => {
        (m && m.attachments || []).forEach((a) => {
            if (a && !a.asPath) {
                a.asPath = true;
                n += 1;
            }
        });
    });
    return n;
}

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result || ''));
        r.onerror = () => reject(r.error || new Error('读取图片失败'));
        r.readAsDataURL(blob);
    });
}

function loadImage(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('图片解码失败'));
        img.src = url;
    });
}

async function makeThumb(blob, max = 96) {
    const url = URL.createObjectURL(blob);
    try {
        const img = await loadImage(url);
        const scale = Math.min(1, max / Math.max(img.width || 1, img.height || 1));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round((img.width || 1) * scale));
        c.height = Math.max(1, Math.round((img.height || 1) * scale));
        const ctx = c.getContext('2d');
        if (ctx) ctx.drawImage(img, 0, 0, c.width, c.height);
        return c.toDataURL('image/jpeg', 0.72);
    } catch {
        return '';
    } finally {
        URL.revokeObjectURL(url);
    }
}

async function uniqueShotPath(wsId, basePath) {
    let p = basePath;
    let i = 0;
    while (await readWorkspaceFile(wsId, p)) {
        i += 1;
        p = basePath.replace(/(\.[^.]+)$/, '-' + i + '$1');
        if (p === basePath) p = basePath + '-' + i;
        if (i > 99) {
            p = SCREENSHOT_DIR + '/' + screenshotStamp() + '-' + uid('img') + extFrom(basePath);
            break;
        }
    }
    return p;
}

function joinTextAndPaths(text, attachments) {
    const lines = [];
    if (String(text || '').trim()) lines.push(String(text));
    (attachments || []).forEach((a) => {
        // 落盘失败（或者根本没法落盘）的文本附件：把原文直接附在消息里，
        // 否则模型只看到一个读不到的路径，等于什么都没给。
        if (a && a.inlineFallback && a.kind === 'text' && a.text) {
            lines.push('【' + String(a.name || '文本附件') + '】');
            lines.push(String(a.text));
            lines.push('【附件结束】');
            return;
        }
        const cite = citeWsPath(a && a.path);
        if (!cite) return;
        if (lines.some((l) => l.includes(cite))) return;
        // 图片和普通文件分开标：模型看见「文件路径」就知道那不是图，该去读它而不是要它的像素。
        lines.push(/^image\//i.test(String(a && a.mime || '')) && a.kind !== 'file'
            ? '【图片路径】' + cite
            : '【文件路径】' + cite);
    });
    return lines.join('\n');
}

export function userMessageContent(msg, { imageDataByPath, imageAsPath } = {}) {
    const base = withOriginNote(baseUserMessageContent(msg, { imageDataByPath, imageAsPath }), msg);
    const quotes = Array.isArray(msg?.quotes) ? msg.quotes : [];
    if (!quotes.length) return base;
    const section = buildQuoteSection(quotes);
    if (!section) return base;
    // 引用段是"另起一段接在末尾"，正文一个字都不动（要么原样是字符串，要么原样是第一个文本 part）。
    if (typeof base === 'string') return appendQuoteSection(base, section);
    const parts = Array.isArray(base) ? base.slice() : [];
    const firstText = parts.find((p) => p && p.type === 'text');
    if (firstText) firstText.text = appendQuoteSection(firstText.text, section);
    else if (parts.length) parts.push({ type: 'text', text: section });
    else return section;
    return parts;
}

/** 只在发给模型的投影里附来源，不改用户原文、不改落库内容；UI 复制仍是纯正文。 */
function withOriginNote(base, msg) {
    const o = msg && msg.origin && typeof msg.origin === 'object' ? msg.origin : null;
    const label = o ? String(o.label || '') : '';
    const devRaw = o ? String(o.deviceId || '').split('@')[0] : '';
    const dev = devRaw ? devRaw.slice(-8) : '';
    const cli = o ? String(o.clientId || '').slice(-8) : '';
    const note = label || dev || cli
        ? '\n\n【本条用户消息来源】' + (label || '未命名端') + '（' + (dev ? '设备尾号 ' + dev + '，' : '') + '窗口尾号 ' + (cli || '?') + '）'
        : '\n\n【本条用户消息来源】未记录（旧消息，或由非用户操作生成）';
    const append = (text) => String(text == null ? '' : text) + note;
    if (typeof base === 'string') return append(base);
    if (Array.isArray(base)) {
        const parts = base.slice();
        const first = parts.find((p) => p && p.type === 'text');
        if (first) first.text = append(first.text);
        else parts.push({ type: 'text', text: note.trim() });
        return parts;
    }
    return base;
}

function baseUserMessageContent(msg, { imageDataByPath, imageAsPath } = {}) {
    const text = msg?.content == null ? '' : String(msg.content);
    const atts = Array.isArray(msg?.attachments) ? msg.attachments : [];
    if (!atts.length) return text;
    const forcePath = !!imageAsPath || atts.every((a) => a && a.asPath);
    if (forcePath) return joinTextAndPaths(text, atts);
    const pathText = joinTextAndPaths(text, atts);
    const parts = [];
    if (pathText) parts.push({ type: 'text', text: pathText });
    let anyImage = false;
    const map = imageDataByPath || new Map();
    for (const a of atts) {
        if (!a || !a.path || a.asPath) continue;
        const key = normalizeWsPath(a.path);
        const dataUrl = map.get(key) || map.get(a.path);
        if (!dataUrl) continue;
        parts.push({
            type: 'image_url',
            image_url: { url: dataUrl, detail: 'auto' },
        });
        anyImage = true;
    }
    if (!anyImage) return pathText;
    if (!parts.length) return pathText;
    return parts;
}

export function userCopyText(msg) {
    const body = joinTextAndPaths(msg?.content || '', msg?.attachments || []);
    // ⚠️ 必须把**引用段**一起带上。用户正文里只有一个短指代（［引用1］），引用的原文
    // 一个字都不在正文里（见 quotes.js 顶部那三条铁律）—— 只复制正文的话，粘出去就只剩
    // 一个"［引用1］"，别人（或另一个窗口）根本不知道引的是什么。
    // 拼装**直接复用 quotes.js 那一份**：这样"复制出来的内容"和"发给模型的内容"是同一个口径，
    // 不会出现两套各写一遍、日后走偏的情况。
    const readable = quoteSectionFor(body, msg?.quotes || []);
    // 光有给人看的说明**还不够**：用户要的是"粘回酒保输入框后，那排引用芯片重新出现"。
    // 芯片要靠 OFAI.pendingQuotes 重建，而正文（和上面那段说明）里只有人话 —— 机器读不出
    // n/kind/text/cite 这些字段。所以再附一段带版本号的机器块（见 quotes.js 那节注释）。
    // 它不破坏可读性：在人话说明之后、独占一段；粘回来时会被整块摘掉，正文里只留短指代。
    const block = buildQuoteBlock(msg?.quotes || []);
    if (!block) return readable;
    return readable + '\n\n' + block;
}

/* ────────────────────── 复制：连图片一起带走 ──────────────────────
 *
 * 用户口径（对标桌面版 QQ）：消息里有图，复制之后粘到哪儿都该带着图 ——
 * 粘回本扩展的输入框是一张待发送的图，粘到 QQ / Word / 画图是图，粘到纯文本框是文字。
 *
 * 这事没法只用 `text/plain` 做到。系统剪贴板本来就是"多种口味并存"：
 *   · `text/plain` —— 记事本、输入框、任何只要文字的地方
 *   · `text/html`  —— Word、QQ、网页富文本框：图在这里是 `<img src="data:...">`
 *   · 位图（CF_DIB）—— 画图、QQ 聊天框、任何只要像素的地方
 * 浏览器往剪贴板写位图的唯一稳路是"选中一个 `<img>` 再 `execCommand('copy')`"
 * （Chromium 会同时放 HTML 和位图）。真·异步 Clipboard API 只在安全上下文有，
 * 而酒馆多半开在 `http://内网IP:端口`，那里 `navigator.clipboard` 直接是 undefined
 * （同一件事在 ui/log.js 里已经踩过一次），所以两条路都要留。
 */

/** 一条消息里能进剪贴板的图（按出现顺序去重）。 */
export function copyableImages(msg) {
    const out = [];
    const seen = new Set();
    const atts = Array.isArray(msg?.attachments) ? msg.attachments : [];
    for (const a of atts) {
        if (!a || !a.path || a.asPath) continue;
        if (!/^image\//i.test(String(a.mime || ''))) continue;
        const key = normalizeWsPath(a.path);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({ path: key, mime: a.mime || 'image/png', name: a.name || '' });
    }
    return out;
}

/** 把消息里的图读成 {dataUrl, blob}；单张读不到就跳过，绝不让一张图拖垮整次复制。 */
export async function readCopyImages(msg) {
    const list = copyableImages(msg);
    const out = [];
    for (const im of list) {
        try {
            const rec = await readWorkspaceFile(OFAI.currentWorkspaceId, im.path);
            const dataUrl = await imageRecordToDataUrl(rec);
            if (!dataUrl) continue;
            let blob = (rec && rec.blob) || null;
            if (!blob) blob = await (await fetch(dataUrl)).blob();
            out.push({ ...im, dataUrl, blob });
        } catch { /* 跳过这张 */ }
    }
    return out;
}

function escHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * 富文本口味：文字照抄，图跟在后面。
 *
 * `【图片路径】ws/...` 那几行是给模型看的（它要靠路径去读文件），人看不需要 ——
 * 图都贴出来了还留一行路径就是重影。所以 HTML 里把这几行摘掉；
 * `text/plain` 一个字都不动（粘回纯文本框时和以前完全一样）。
 */
export function buildCopyHtml(text, imgs) {
    const 图路径 = new Set((imgs || []).map((im) => String(im.path || '')));
    const lines = String(text || '').split('\n').filter((line) => {
        const m = line.match(/^【图片路径】\s*ws\/(.+)$/);
        return !(m && 图路径.has(normalizeWsPath(m[1])));
    });
    const body = escHtml(lines.join('\n')).replace(/\n/g, '<br>');
    const pics = (imgs || [])
        .map((im) => '<div><img src="' + im.dataUrl + '" alt="' + escHtml(im.name || '图片') + '"></div>')
        .join('');
    return '<div>' + body + (pics ? '<br>' + pics : '') + '</div>';
}

/** 老的纯文本复制（textarea + execCommand，内网 http 也有效）。 */
export function copyPlainText(text) {
    const s = String(text || '');
    try {
        const ta = document.createElement('textarea');
        ta.value = s;
        ta.style.cssText = 'position:fixed;left:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok !== false;
    } catch {
        try {
            navigator.clipboard.writeText(s);
            return true;
        } catch { return false; }
    }
}

/**
 * 复制"文字 + 图片"。
 *
 * @param {string} text 纯文本口味（原样）
 * @param {Array}  imgs readCopyImages() 的结果
 * @returns {Promise<{ok:boolean, flavors:string[], via:string}>}
 */
export async function copyTextAndImages(text, imgs) {
    const 文本 = String(text || '');
    const 图们 = Array.isArray(imgs) ? imgs : [];
    const 结果 = { ok: false, flavors: [], via: 'none' };
    if (!图们.length) {
        结果.ok = copyPlainText(文本);
        结果.flavors = ['text/plain'];
        结果.via = 'plain';
        return 结果;
    }
    // ① 真·异步剪贴板：安全上下文才有（localhost / https）
    if (globalThis.isSecureContext && window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
        try {
            const item = new ClipboardItem({
                'text/plain': new Blob([文本], { type: 'text/plain' }),
                'text/html': new Blob([buildCopyHtml(文本, 图们)], { type: 'text/html' }),
                'image/png': 图们[0].blob,
            });
            await navigator.clipboard.write([item]);
            结果.ok = true;
            结果.flavors = ['text/plain', 'text/html', 'image/png'];
            结果.via = 'clipboard';
            return 结果;
        } catch { /* 落到选区复制 */ }
    }
    // ② 选区复制：Chromium 会把选中的 <img> 以 HTML + 位图两种口味放进系统剪贴板
    const box = document.createElement('div');
    box.contentEditable = 'true';
    box.style.cssText = 'position:fixed;left:-99999px;top:0;opacity:0;pointer-events:none;';
    box.innerHTML = buildCopyHtml(文本, 图们);
    document.body.appendChild(box);
    const sel = window.getSelection();
    const 原范围 = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    let ok = false;
    try {
        const range = document.createRange();
        range.selectNodeContents(box);
        sel.removeAllRanges();
        sel.addRange(range);
        ok = document.execCommand('copy') !== false;
    } catch { ok = false; }
    try {
        sel.removeAllRanges();
        if (原范围) sel.addRange(原范围);
    } catch { /* 选区还原失败不影响已经复制好的内容 */ }
    box.remove();
    结果.ok = ok;
    结果.flavors = ok ? ['text/plain', 'text/html', 'image/png'] : [];
    结果.via = 'selection';
    return 结果;
}

// 数据 URL 记忆化：同一张图重复发送时不再重新读盘 + base64 编码。
// 原来每次 sendMessage 都要顺序读一遍全部历史图片，几十张时主线程会明显卡住。
const imgDataUrlCache = new Map();
const IMG_CACHE_MAX = 24;
async function imageRecordToDataUrl(rec) {
    if (typeof rec?.text === 'string' && rec.text.startsWith('data:')) return rec.text;
    if (!rec || !rec.blob) return '';
    return blobToDataUrl(rec.blob);
}

export async function collectHistoryImageData(history) {
    const __t = perfStart('collectHistoryImageData');
    const list = history || OFAI.convHistory || [];
    // 先去重出需要处理的 (key -> {path, size})，避免重复读同一个文件
    const need = new Map();
    for (const m of list) {
        if (!m || !Array.isArray(m.attachments)) continue;
        for (const a of m.attachments) {
            if (!a || a.asPath || !a.path) continue;
            const key = normalizeWsPath(a.path);
            if (need.has(key)) continue;
            need.set(key, { path: key, size: Number(a.size) || 0 });
        }
    }

    const map = new Map();
    const misses = [];
    for (const [key, info] of need) {
        const ck = key + '\u0000' + info.size;
        if (imgDataUrlCache.has(ck)) {
            map.set(key, imgDataUrlCache.get(ck));
        } else {
            misses.push({ key, ck });
        }
    }
    if (!misses.length) {
        __t.end('cached=' + map.size);
        return map;
    }

    // 未命中的并行读取，而不是顺序 await —— 顺序读是发送卡顿的主因之一
    await Promise.all(misses.map(async ({ key, ck }) => {
        try {
            const rec = await readWorkspaceFile(OFAI.currentWorkspaceId, key);
            const url = await imageRecordToDataUrl(rec);
            if (!url) return;
            map.set(key, url);
            imgDataUrlCache.set(ck, url);
            if (imgDataUrlCache.size > IMG_CACHE_MAX) {
                const first = imgDataUrlCache.keys().next().value;
                if (first !== undefined) imgDataUrlCache.delete(first);
            }
        } catch {
            /* 读取失败就退回路径模式 */
        }
    }));
    __t.end('misses=' + misses.length + ' cached=' + (map.size - misses.length));
    return map;
}

export async function backupImageToWorkspace(file, { name } = {}) {
    if (!OFAI.currentWorkspaceId) throw new Error('未选择工作区');
    if (!file) throw new Error('没有图片');
    const mime = mimeOf(file, 'image/png');
    const base = safeBaseName(name || file.name || 'image');
    const noExt = base.replace(/\.[a-zA-Z0-9]{1,8}$/, '') || 'image';
    const path = await uniqueShotPath(
        OFAI.currentWorkspaceId,
        SCREENSHOT_DIR + '/' + screenshotStamp() + '-' + noExt + extFrom(base, mime),
    );
    const blob = file instanceof Blob ? file : new Blob([file], { type: mime });
    const rec = await writeWorkspaceFile(OFAI.currentWorkspaceId, path, blob, mime);
    let thumb = '';
    try { thumb = await makeThumb(blob); } catch { /* 无缩略图仍可发送 */ }
    return {
        id: uid('att'),
        path: rec.path || path,
        mime: rec.mime || mime,
        name: noExt,
        size: rec.size || blob.size || 0,
        thumb,
        asPath: false,
    };
}

export async function addPendingImage(file, { name } = {}) {
    try {
        const att = await backupImageToWorkspace(file, { name });
        if (!Array.isArray(OFAI.pendingAttachments)) OFAI.pendingAttachments = [];
        OFAI.pendingAttachments.push(att);
        renderPendingAttachments();
        addLog('图片已备份到工作区', citeWsPath(att.path));
        try {
            const { refreshFileList } = await import('../ui/files.js');
            refreshFileList();
        } catch { /* 侧栏未开 */ }
        return att;
    } catch (e) {
        failToast('图片保存失败。重试或更换图片。', e);
        addLog('保存图片失败', e.message);
        throw e;
    }
}

/**
 * 把任意文件存进工作区，并加进待发送列表。
 *
 * 和图片的区别只有一处：图片是要**当成图发给模型**的（走 image_url 那条），
 * 文件不可能那么发 —— 模型只能拿到路径，自己去 library_read。所以这里 asPath 恒为 true，
 * 正文里留一行「【文件路径】…」。
 */
export async function addPendingFile(file, { name } = {}) {
    if (!OFAI.currentWorkspaceId) throw new Error('没有当前工作区');
    if (!file) throw new Error('没有文件');
    const base = safeBaseName(name || file.name || 'file');
    const mime = String(file.type || '') || 'application/octet-stream';
    const size = Number(file.size) || 0;
    if (size > LARGE_FILE_BYTES) {
        addLog('上传的文件较大，仍会保存', {
            name: base, 大小MB: Math.round(size / 1048576),
            提示: '酒馆将工作区保存在浏览器本地存储中。文件过大可能拖慢页面。',
        });
        toast('info', '文件较大（' + Math.round(size / 1048576) + 'MB），保存和预览可能较慢。');
    }
    const path = await uniqueShotPath(
        OFAI.currentWorkspaceId,
        UPLOAD_DIR + '/' + screenshotStamp() + '-' + base,
    );
    const blob = file instanceof Blob ? file : new Blob([file], { type: mime });
    const rec = await writeWorkspaceFile(OFAI.currentWorkspaceId, path, blob, mime);
    const att = {
        id: uid('att'),
        path: rec.path || path,
        mime: rec.mime || mime,
        name: base,
        size: rec.size || blob.size || 0,
        thumb: '',
        asPath: true,      // 文件永远只发路径，不试图塞进上下文
        kind: 'file',
    };
    if (!Array.isArray(OFAI.pendingAttachments)) OFAI.pendingAttachments = [];
    OFAI.pendingAttachments.push(att);
    renderPendingAttachments();
    addLog('文件已上传到工作区', citeWsPath(att.path));
    try {
        const { refreshFileList } = await import('../ui/files.js');
        refreshFileList();
    } catch { /* 侧栏未开 */ }
    return att;
}

/**
 * 把工作区里已有的一张图加进待发送列表（输入框里 @ 一张图时走这里）。
 * 为什么必须走附件：library_read 对二进制只返回"binary: true, 不搜像素"，
 * 模型看不到图；只有附件通道会把图真的发给模型。
 */
export async function addPendingWorkspaceImage(path) {
    const p = normalizeWsPath(path);
    if (!p) throw new Error('路径为空');
    if (!Array.isArray(OFAI.pendingAttachments)) OFAI.pendingAttachments = [];
    const dup = OFAI.pendingAttachments.find((a) => a && a.path === p);
    if (dup) return dup;                       // 同一张图不重复加
    const rec = await readWorkspaceFile(OFAI.currentWorkspaceId, p);
    if (!rec) throw new Error('工作区中找不到此文件');
    if (!rec.blob) throw new Error('此文件不是图片');
    let thumb = '';
    try { thumb = await makeThumb(rec.blob); } catch { /* 没缩略图也能发 */ }
    const att = {
        id: uid('att'),
        path: p,
        mime: rec.mime || mimeOf(rec.blob, 'image/png'),
        name: String(p).split('/').pop().replace(/\.[a-zA-Z0-9]{1,8}$/, '') || 'image',
        size: rec.size || rec.blob.size || 0,
        thumb,
        asPath: false,
    };
    OFAI.pendingAttachments.push(att);
    renderPendingAttachments();
    return att;
}

/* ── 粘贴回来的"反向还原" ────────────────────────────────────────────────
 *
 * 复制一条带图的消息时，`text/plain` 里带着 `【图片路径】ws/...` 这几行（那是给模型看的
 * 定位信息）。可浏览器在 http 内网页面上**拿不到位图**（异步剪贴板要安全上下文），
 * 所以"复制→粘回来"这条最常用的路，剪贴板里根本没有图片数据。
 *
 * 那就用文本里那几行路径把它们接回来：粘进输入框时自动把 `【图片路径】`／`【文件路径】`
 * 指向的文件重新挂成待发附件，并把这几行从正文里摘掉 —— 用户看到的效果就是
 * "复制带图的消息，粘回来还是带图"，和桌面版 QQ 一致。拿不到的路径行原样保留。
 */
// `m` 标志不能省：这段是整段正文，路径行多半不在第一行（实测：不加 m 时守卫永远判不中，
// 粘贴过来就什么都不做 —— 而且没有任何报错，最难查的那种）。
const 附件路径行 = /^(【图片路径】|【文件路径】)\s*ws\/(.+?)\s*$/m;

export async function rehydrateAttachmentsFromText(text) {
    const 原始 = String(text || '');
    const 结果 = { 图: 0, 文件: 0, 跳过: 0, 摘掉: [], 文本: 原始 };
    if (!附件路径行.test(原始.split('\n').find((l) => 附件路径行.test(l)) || '')) {
        // 一行都没有：连数组都不用建
        return 结果;
    }
    if (!Array.isArray(OFAI.pendingAttachments)) OFAI.pendingAttachments = [];
    const 留下 = [];
    for (const line of 原始.split('\n')) {
        const m = line.match(附件路径行);
        if (!m) { 留下.push(line); continue; }
        const p = normalizeWsPath(m[2]);
        let 成了 = false;
        try {
            const rec = await readWorkspaceFile(OFAI.currentWorkspaceId, p);
            if (!rec) throw new Error('工作区里没有这个文件');
            const 是图 = /^image\//i.test(String(rec.mime || '')) || isImageFile({ name: p, type: rec.mime });
            if (是图) {
                await addPendingWorkspaceImage(p);
                结果.图 += 1;
                成了 = true;
            } else {
                const 已有 = OFAI.pendingAttachments.find((a) => a && normalizeWsPath(a.path) === p);
                if (!已有) {
                    OFAI.pendingAttachments.push({
                        id: uid('att'),
                        path: p,
                        mime: rec.mime || '',
                        name: String(p).split('/').pop() || 'file',
                        size: rec.size || 0,
                        asPath: true,
                        kind: 'file',
                    });
                    renderPendingAttachments();
                }
                结果.文件 += 1;
                成了 = true;
            }
        } catch { 结果.跳过 += 1; }
        if (成了) 结果.摘掉.push(line);
        else 留下.push(line);
    }
    结果.文本 = 留下.join('\n');
    return 结果;
}

export function removePendingAttachment(id) {    OFAI.pendingAttachments = (OFAI.pendingAttachments || []).filter((a) => a && a.id !== id);    renderPendingAttachments();
}

function replaceAll(text, from, to) {
    if (!from || from === to || text == null) return text;
    const s = String(text);
    if (!s.includes(from)) return s;
    return s.split(from).join(to);
}

function rewriteString(text, fromNorm, toNorm, fromCite, toCite) {
    if (text == null || typeof text !== 'string') return text;
    let s = text;
    s = replaceAll(s, fromCite, toCite);
    s = replaceAll(s, 'files/' + fromNorm, toCite);
    s = replaceAll(s, fromNorm, toNorm);
    return s;
}

function rewriteInMessages(list, fromNorm, toNorm, fromCite, toCite) {
    let n = 0;
    (list || []).forEach((msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (typeof msg.content === 'string') {
            const next = rewriteString(msg.content, fromNorm, toNorm, fromCite, toCite);
            if (next !== msg.content) { msg.content = next; n += 1; }
        }
        if (typeof msg.payload === 'string') {
            const next = rewriteString(msg.payload, fromNorm, toNorm, fromCite, toCite);
            if (next !== msg.payload) { msg.payload = next; n += 1; }
        }
        (msg.parts || []).forEach((p) => {
            if (!p) return;
            if (typeof p.text === 'string') {
                const next = rewriteString(p.text, fromNorm, toNorm, fromCite, toCite);
                if (next !== p.text) { p.text = next; n += 1; }
            }
            if (typeof p.result === 'string') {
                const next = rewriteString(p.result, fromNorm, toNorm, fromCite, toCite);
                if (next !== p.result) { p.result = next; n += 1; }
            }
        });
        (msg.attachments || []).forEach((a) => {
            if (!a || !a.path) return;
            if (normalizeWsPath(a.path) === fromNorm) {
                a.path = toNorm;
                n += 1;
            }
        });
    });
    return n;
}

export function rewriteCitationPaths(fromPath, toPath) {
    const fromNorm = normalizeWsPath(fromPath);
    const toNorm = normalizeWsPath(toPath);
    if (!fromNorm || !toNorm || fromNorm === toNorm) return { changed: 0, fromCite: citeWsPath(fromNorm), toCite: citeWsPath(toNorm) };
    const fromCite = citeWsPath(fromNorm);
    const toCite = citeWsPath(toNorm);
    let changed = rewriteInMessages(OFAI.convHistory, fromNorm, toNorm, fromCite, toCite);
    (OFAI.workers || []).forEach((w) => {
        changed += rewriteInMessages(w && w.convHistory, fromNorm, toNorm, fromCite, toCite);
    });
    (OFAI.pendingAttachments || []).forEach((a) => {
        if (a && normalizeWsPath(a.path) === fromNorm) {
            a.path = toNorm;
            changed += 1;
        }
    });
    return { changed, fromCite, toCite };
}

export async function accountPromptAfterChange() {
    invalidatePromptCache();
    setStatusMetrics({ cacheHit: 0 });
    try {
        const { buildCoordinatorMessages } = await import('./prompt.js');
        const msgs = buildCoordinatorMessages([], { imageAsPath: true });
        // 这一步要数整份提示词：同步 tokenizer 在主线程上要好几秒，改成后台异步算。
        const usage = (await contextUsageCooperative(msgs)) || lastContextUsage() || { used: null, max: null };
        accountPromptCache(msgs);
        setStatusMetrics({
            cacheHit: 0,
            contextUsed: usage.used,
            contextMax: usage.max,
        });
    } catch { /* 侧栏未就绪时只清缓存标记 */ }
}

export async function afterWorkspacePathChange(fromPath, toPath) {
    const r = rewriteCitationPaths(fromPath, toPath);
    if (r.changed) {
        addLog('已更新引用路径', r.fromCite + ' → ' + r.toCite);
        await accountPromptAfterChange();
        scheduleSessionSave();
        renderPendingAttachments();
        try {
            const { renderConversation } = await import('../ui/conversation.js');
            renderConversation();
        } catch { /* ignore */ }
    }
    return r;
}

/** 文本附件有多少字：还没落盘时 path 是空的，字数只能从正文里数。 */
function textAttachChars(att) {
    return String((att && att.text) || '').length || Number(att && att.size) || 0;
}

/**
 * 把一段粘进来的文字挂成待发附件。
 *
 * **这一步不落盘**：用户粘完可能改主意、可能删掉、可能接着编辑，
 * 那时在工作区留下一串没人要的 .md 就是垃圾。真正写文件在 flushTextAttachmentFiles()，
 * 也就是「点发送的那一刻」—— 跟引用那条路一个规矩。
 */
export function addPendingTextAttachment(text, { name } = {}) {
    const body = String(text == null ? '' : text);
    if (!body.trim()) throw new Error('没有内容');
    if (!Array.isArray(OFAI.pendingAttachments)) OFAI.pendingAttachments = [];
    const att = {
        id: uid('att'),
        kind: 'text',
        name: name || '文本附件',
        text: body,
        size: body.length,
        mime: 'text/markdown',
        thumb: '',
        path: '',            // 发出去那一刻才填
        asPath: true,
    };
    OFAI.pendingAttachments.push(att);
    renderPendingAttachments();
    return att;
}

/**
 * 消息真的要发出去时，把还没落盘的文本附件写进工作区。
 * 落盘失败就退回内联（把原文附在消息里）—— 宁可让模型多看到点正文，也不要给一个读不到的空路径。
 */
export async function flushTextAttachmentFiles(attachments, wsId) {
    const list = Array.isArray(attachments) ? attachments : [];
    for (const att of list) {
        if (!att || att.kind !== 'text' || att.path || !att.text) continue;
        try {
            // 落到**这条轮自己的工作区**（后台轮跑着时用户可能已经切走了）
            const 目标工作区 = String(wsId || OFAI.currentWorkspaceId || '');
            if (!目标工作区) throw new Error('没有当前工作区');
            const noExt = String(att.name || '文本附件').replace(/\.[a-zA-Z0-9]{1,8}$/, '') || '文本附件';
            const path = await uniqueShotPath(
                目标工作区,
                UPLOAD_DIR + '/' + screenshotStamp() + '-' + safeBaseName(noExt) + '.md',
            );
            const blob = new Blob([String(att.text)], { type: 'text/markdown' });
            const rec = await writeWorkspaceFile(目标工作区, path, blob, 'text/markdown');
            att.path = rec.path || path;
            att.size = rec.size || blob.size || att.size;
            att.mime = rec.mime || 'text/markdown';
            delete att.inlineFallback;
            addLog('文本附件已保存到工作区', citeWsPath(att.path));
            try {
                const { refreshFileList } = await import('../ui/files.js');
                refreshFileList();
            } catch { /* 侧栏未开 */ }
        } catch (e) {
            att.inlineFallback = true;
            addLog('文本附件保存失败，已改为附在消息中', (e && e.message) || String(e));
        }
    }
    return list;
}
function paintAttachChip(att, { removable } = {}) {
    const chip = document.createElement('div');
    const isFile = att && att.kind === 'file';
    const isText = att && att.kind === 'text';
    chip.className = 'ofai-attach-chip' + ((isFile || isText) ? ' ofai-attach-chip-file' : '') + (isText ? ' ofai-attach-chip-text' : '');
    const img = document.createElement('img');
    img.className = 'ofai-attach-thumb';
    img.alt = '';
    // 文件没有缩略图可画（也不该去解码），直接不显示这张 img —— 只留路径文字。
    if (att.thumb) img.src = att.thumb;
    else img.style.display = 'none';
    const pathEl = document.createElement('span');
    pathEl.className = 'ofai-attach-path';
    // 文本附件显示字数而不是路径：还没落盘时根本没有路径，而用户此刻关心的是「粘了多少」
    pathEl.textContent = isText ? ('文本附件 · ' + textAttachChars(att).toLocaleString('zh-CN') + ' 字') : citeWsPath(att.path);
    pathEl.title = isText ? '点击编辑文本附件' : citeWsPath(att.path);
    chip.appendChild(img);
    // 文件没有缩略图，左边补一个文件形状的小标记 —— 不然一排卡片里"图片"和"文档"长得一样。
    if (isFile || isText) {
        const fi = document.createElement('span');
        fi.className = 'ofai-attach-fileicon';
        fi.innerHTML = iconSvg('file-text', 14);
        chip.appendChild(fi);
    }
    chip.appendChild(pathEl);
    if (removable) {
        const x = document.createElement('span');
        x.className = 'ofai-chip-x';
        x.textContent = '×';
        x.title = '移除';
        x.onclick = (e) => {
            e.stopPropagation();
            removePendingAttachment(att.id);
        };
        chip.appendChild(x);
    }
    chip.onclick = (e) => {
        if (e.target && e.target.classList && e.target.classList.contains('ofai-chip-x')) return;
        // 还没发出去的文本附件：点一下回到粘贴框里接着改；已经发出去的按文件预览。
        if (isText && !att.path) { openTextAttachDialog(att.id); return; }
        import('../ui/files.js').then((m) => m.previewWorkspaceFile(att.path)).catch(() => {});
    };
    // 只有图片才去读盘补缩略图；文件不读（那是白花一次解码）。
    if (!att.thumb && att.path && !isFile && !isText) {
        readWorkspaceFile(OFAI.currentWorkspaceId, att.path).then((rec) => {
            if (!rec || !rec.blob || !img.isConnected) return;
            const url = URL.createObjectURL(rec.blob);
            img.src = url;
            img.style.display = '';
        }).catch(() => {});
    }
    return chip;
}

export function renderMessageAttachments(parent, attachments, opts = {}) {
    if (!parent || !Array.isArray(attachments) || !attachments.length) return null;
    const wrap = document.createElement('div');
    wrap.className = 'ofai-msg-attachs';
    attachments.forEach((a) => {
        if (a) wrap.appendChild(paintAttachChip(a, opts));
    });
    parent.appendChild(wrap);
    return wrap;
}

export function renderPendingAttachments() {
    const host = $('ofai-attach-pending');
    if (!host) return;
    host.innerHTML = '';
    const list = OFAI.pendingAttachments || [];
    host.style.display = list.length ? 'flex' : 'none';
    list.forEach((a) => host.appendChild(paintAttachChip(a, { removable: true })));
}

export function closeAttachMenu() {
    const menu = $('ofai-attach-menu');
    const btn = $('ofai-attach-btn');
    if (menu) menu.classList.remove('open');
    if (btn) btn.classList.remove('active');
}

function toggleAttachMenu() {
    const menu = $('ofai-attach-menu');
    const btn = $('ofai-attach-btn');
    if (!menu || !btn) return;
    const open = !menu.classList.contains('open');
    menu.classList.toggle('open', open);
    btn.classList.toggle('active', open);
}

function pickFiles(accept) {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        if (accept) input.accept = accept;
        input.multiple = true;
        input.onchange = () => {
            resolve(Array.from(input.files || []));
        };
        input.click();
    });
}

function pickImageFiles() {
    return pickFiles('image/*');
}

async function ingestFiles(files, label) {
    const list = (files || []).filter(isImageFile);
    if (!list.length) {
        toast('info', '没有可用的图片');
        return;
    }
    for (const f of list) {
        await addPendingImage(f, { name: f.name || label || 'image' });
    }
}

/**
 * 「上传文件」：任意文件都收。图片照样走图片那条路（能直接给模型看），
 * 其它文件存进工作区、正文里留路径 —— 模型自己去读，不试图塞进上下文。
 */
async function ingestAnyFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    let n = 0;
    for (const f of list) {
        try {
            if (isImageFile(f)) await addPendingImage(f, { name: f.name });
            else await addPendingFile(f, { name: f.name });
            n += 1;
        } catch (e) {
            failToast('「' + (f.name || '文件') + '」保存到工作区失败。重试；若仍失败，请检查剩余存储空间。', e);
        }
    }
    if (n) toast('success', n === 1 ? '已加入 1 个文件' : '已加入 ' + n + ' 个文件');
}

function filesFromClipboard(e) {
    const out = [];
    const cd = e && e.clipboardData;
    if (!cd) return out;
    const items = cd.items || [];
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it && String(it.type || '').startsWith('image/')) {
            const f = it.getAsFile();
            if (f) out.push(f);
        }
    }
    if (!out.length && cd.files) {
        for (let i = 0; i < cd.files.length; i++) {
            if (isImageFile(cd.files[i])) out.push(cd.files[i]);
        }
    }
    return out;
}

/** 粘贴框开着的时候，只需要一个实例。 */
const TEXT_ATTACH_ID = 'ofai-text-attach';
const TEXT_ATTACH_MAX = 2 * 1024 * 1024;   // 和「文本才解码」那条线对齐：再大就不当正文送了

function closeTextAttachDialog() {
    const host = document.getElementById(TEXT_ATTACH_ID);
    if (host) host.remove();
}

/**
 * 「文本附件」：弹一个粘贴框，把这坨文字挂进待发附件；**发送那一刻才写进工作区**。
 *
 * 为什么不直接塞进输入框：输入框里的东西会当正文发出去 —— 几千字粘进去等于把对话刷满，
 * 而且下次想复用还得再粘一次。存成文件之后正文里只留一行路径，模型自己去读；
 * 文件也留在工作区里，回头还能再 @ 它。
 *
 * 为什么这么晚才落盘：粘完可能改主意、可能删掉、可能来回改好几遍，每改一次写一个文件
 * 就是攒垃圾。落盘见 flushTextAttachmentFiles()。
 *
 * 为什么参数要带 attId：带着 id 进来是「编辑已经有那一份」，就地改，不新建。
 */
export function openTextAttachDialog(attId) {
    const sidebar = $('ofai-sidebar');
    if (!sidebar) return;
    closeTextAttachDialog();

    // 带着 id 进来就是「编辑已经有那一份」，不然是「新粘一份」。
    const editing = attId ? (OFAI.pendingAttachments || []).find((a) => a && a.id === attId && a.kind === 'text') : null;

    const host = document.createElement('div');
    host.className = 'ofai-text-attach';
    host.id = TEXT_ATTACH_ID;

    const card = document.createElement('div');
    card.className = 'ofai-text-attach-card';

    const head = document.createElement('div');
    head.className = 'ofai-text-attach-head';
    const title = document.createElement('span');
    title.className = 'ofai-text-attach-title';
    title.innerHTML = iconSvg('file-text', 14);
    title.appendChild(document.createTextNode(editing ? '编辑文本附件' : '文本附件'));
    head.appendChild(title);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ofai-text-attach-x';
    x.title = '关闭';
    x.setAttribute('aria-label', '关闭');
    x.innerHTML = iconSvg('x', 14);
    x.onclick = closeTextAttachDialog;
    head.appendChild(x);

    const area = document.createElement('textarea');
    area.className = 'ofai-text-attach-area';
    area.placeholder = '粘贴长文档、聊天记录或设定稿等内容';
    if (editing) area.value = String(editing.text || '');
    area.spellcheck = false;

    const foot = document.createElement('div');
    foot.className = 'ofai-text-attach-foot';
    const meta = document.createElement('span');
    meta.className = 'ofai-text-attach-meta';
    // 先说清这一步的后果（存文件、正文只留路径），再顺手报个字数 —— 粘了一大段的人最想知道的是"到底粘进去多少"
    const metaText = () => {
        const n = String(area.value || '').length;
        return (n ? n.toLocaleString('zh-CN') + ' 字 · ' : '') + '发送时保存到工作区，消息正文只保留文件路径';
    };
    meta.textContent = metaText();
    area.addEventListener('input', () => { meta.textContent = metaText(); });
    const actions = document.createElement('span');
    actions.className = 'ofai-text-attach-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'ofai-text-attach-btn';
    cancel.textContent = '取消';
    cancel.onclick = closeTextAttachDialog;
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'ofai-text-attach-btn ofai-text-attach-ok';
    ok.textContent = editing ? '保存' : '加入';
    actions.appendChild(cancel);
    actions.appendChild(ok);
    foot.appendChild(meta);
    foot.appendChild(actions);

    const submit = async () => {
        const text = String(area.value || '');
        if (!text.trim()) { toast('info', '先输入内容'); area.focus(); return; }
        if (text.length > TEXT_ATTACH_MAX) {
            toast('info', '文本过长（' + Math.round(text.length / 1024) + 'K 字）。请拆成多份后再添加。');
            return;
        }
        ok.disabled = true;
        ok.textContent = editing ? '保存中' : '添加中';
        try {
            if (editing) {
                // 原地改：id、顺序、位置都不动，也不落盘 —— 落盘还是等发送那一刻
                editing.text = text;
                editing.size = text.length;
                delete editing.inlineFallback;
                renderPendingAttachments();
                toast('success', '已保存');
            } else {
                addPendingTextAttachment(text);
                toast('success', '已添加文本附件，发送时保存到工作区');
            }
            closeTextAttachDialog();
            const box = $('ofai-input');
            if (box) box.focus();
        } catch (e) {
            failToast('添加文本附件失败。重试。', e);
            ok.disabled = false;
            ok.textContent = editing ? '保存' : '加入';
        }
    };
    ok.onclick = submit;

    area.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    });
    // Esc 挂在这一层，不在文字域上：点过「取消」旁边那类按钮之后焦点会跑掉，
    // 挂在文字域上时 Esc 就失灵了。
    host.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); closeTextAttachDialog(); }
    });
    host.addEventListener('mousedown', (e) => {
        if (e.target === host) closeTextAttachDialog();
    });

    card.appendChild(head);
    card.appendChild(area);
    card.appendChild(foot);
    host.appendChild(card);
    sidebar.appendChild(host);
    area.focus();
}
export function mountAttachUi(inputArea, inputRow) {
    if (!inputArea || !inputRow) return;
    let pending = $('ofai-attach-pending');
    if (!pending) {
        pending = document.createElement('div');
        pending.className = 'ofai-attach-pending';
        pending.id = 'ofai-attach-pending';
        pending.style.display = 'none';
        if (inputRow && inputRow.parentNode === inputArea) inputArea.insertBefore(pending, inputRow);
        else inputArea.appendChild(pending);
    }

    const attachBtn = document.createElement('button');
    attachBtn.className = 'ofai-plus-btn ofai-attach-btn';
    attachBtn.id = 'ofai-attach-btn';
    attachBtn.type = 'button';
    attachBtn.innerHTML = iconSvg('paperclip', 16);
    attachBtn.title = '附件';
    attachBtn.setAttribute('aria-label', '附件');
    attachBtn.onclick = (e) => {
        e.stopPropagation();
        toggleAttachMenu();
    };

    const attachMenu = document.createElement('div');
    attachMenu.className = 'ofai-plus-menu ofai-attach-menu';
    attachMenu.id = 'ofai-attach-menu';
    // 只有两项。为什么删掉「粘贴图片」和「截取屏幕」：
    //   粘贴图片 = 用户自己 Ctrl+V 就行（输入框上的粘贴监听一直都在，比点菜单还快）；
    //   截取屏幕 = 系统本来就有一套顺手的方式，这里再做一个只会多一个要维护的坑。
    // 「上传文件」是新增的：文档 / 表格 / 压缩包 / 代码都能传，存进工作区，正文里留路径给模型去读。
    [
        { icon: 'image', label: '选择图片', action: async () => { closeAttachMenu(); await ingestFiles(await pickImageFiles(), '图片'); } },
        { icon: 'upload', label: '上传文件', action: async () => { closeAttachMenu(); await ingestAnyFiles(await pickFiles('')); } },
        // 「文本附件」：给「我手上已经有一大段东西」的场景用的 —— 粘进来存成文件，正文只留路径，
        // 不必让几千字在输入框里当正文发出去。
        { icon: 'file-text', label: '文本附件', action: async () => { closeAttachMenu(); openTextAttachDialog(); } },
    ].forEach((item) => {
        const mi = document.createElement('div');
        mi.className = 'ofai-plus-item';
        const icon = document.createElement('span');
        icon.className = 'icon';
        icon.innerHTML = iconSvg(item.icon, 14);
        mi.appendChild(icon);
        mi.appendChild(document.createTextNode(item.label));
        mi.onclick = (e) => {
            e.stopPropagation();
            item.action();
        };
        attachMenu.appendChild(mi);
    });

    // 📎 放在输入行最左边（原来是跟在「+」后面，加号菜单已经删掉了）
    inputRow.insertBefore(attachBtn, inputRow.firstChild);
    inputRow.appendChild(attachMenu);

    // 捕获阶段先处理附件/图片路径；普通文本留给输入框自己的纯文本粘贴。
    inputArea.addEventListener('paste', async (e) => {
        const files = filesFromClipboard(e);
        const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        if (files.length) {
            if (!text) e.preventDefault();
            ingestFiles(files, '粘贴');
            return;
        }
        /* 剪贴板里没有图片数据（http 内网页面拿不到位图），但文本带着 `【图片路径】ws/...`
         * —— 那是"复制带图消息"留下的线索。按它把文件重新挂成附件，等于把图粘回来了。 */
        if (text && 附件路径行.test(text)) {
            e.preventDefault();
            const r = await rehydrateAttachmentsFromText(text);
            const 目标 = e.target && e.target.closest ? e.target.closest('#ofai-input') : null;
            if (目标) {
                const start = Number.isFinite(目标.selectionStart) ? 目标.selectionStart : 目标.value.length;
                const end = Number.isFinite(目标.selectionEnd) ? 目标.selectionEnd : start;
                目标.value = 目标.value.slice(0, start) + r.文本 + 目标.value.slice(end);
                const 光标 = start + r.文本.length;
                try { 目标.selectionStart = 目标.selectionEnd = 光标; } catch { /* 不是输入框 */ }
                目标.dispatchEvent(new Event('input', { bubbles: true }));
            }
            const 件数 = r.图 + r.文件;
            if (件数) toast('success', '已按路径带回 ' + 件数 + ' 个附件' + (r.图 ? '（图 ' + r.图 + '）' : ''));
            else if (r.跳过) toast('error', '路径对不上本机工作区，没带回附件');
            return;
        }
        if (!files.length && !text) return;
    }, true);
    inputArea.addEventListener('dragover', (e) => {
        if (![...e.dataTransfer.types].includes('Files')) return;
        e.preventDefault();
        inputArea.classList.add('ofai-attach-drop');
    });
    inputArea.addEventListener('dragleave', () => inputArea.classList.remove('ofai-attach-drop'));
    inputArea.addEventListener('drop', (e) => {
        inputArea.classList.remove('ofai-attach-drop');
        // 拖进来的东西一律收：图片按图片走，其它按文件走。
        // 以前这里 .filter(isImageFile) 会把拖进来的 pdf/压缩包**静默丢掉** —— 没有任何提示，
        // 用户只会以为"这个功能坏了"。
        const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
        if (!files.length) return;
        e.preventDefault();
        ingestAnyFiles(files);
    });
    renderPendingAttachments();
}
