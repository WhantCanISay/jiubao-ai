// scheduleSessionSave：挂完「另存为」提示卡片之后要把会话存下来（重载后按钮还在），
// 与 wait.js 那条 watch 卡一模一样的做法 —— 同一个 persist.js，不另写一套落盘。
import { citeWsPath, readWorkspaceFile, scheduleSessionSave, writeWorkspaceFile } from './persist.js';
import { OFAI, toast } from './state.js';
import { SECRET_KEY_RE, guessMime } from './util.js';
import { addLog, failToast } from '../ui/log.js';

const EXPORTS_DIR = 'exports';
const QUIET_MS = 8000;
const DRAIN_MS = 3500;
const HELPERS = ['download', 'downloadFile', 'saveAs'];

let redirectDepth = 0;
let localDepth = 0;
let bypassDepth = 0;
let drainUntil = 0;
let drainTimer = 0;
let hooks = null;
let fileLog = [];
const pending = new Set();
const blobByUrl = new Map();
const delayedRevokes = new Set();

function now() {
    return Date.now();
}

export function wantsLocalDownload(args) {
    return /^(local|browser|disk)$/i.test(String(args?.download ?? '').trim());
}

export function isBrowserDownloadAction(args) {
    return /^(browser_download|download_local|save_local)$/i.test(String(args?.action || args?.name || '').trim());
}

function shouldRedirect() {
    if (bypassDepth > 0) return false;
    if (localDepth > 0) return false;
    if (redirectDepth > 0) return true;
    return now() < drainUntil;
}

export function sanitizeExportName(name) {
    let s = String(name || 'export').replace(/\\/g, '/').split('/').pop() || '';
    try { s = decodeURIComponent(s); } catch { /* keep */ }
    s = s.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
    if (!s) s = 'export';
    return s.slice(0, 180);
}

function isSecretName(name) {
    const n = String(name || '');
    return SECRET_KEY_RE.test(n) || /^\.env/i.test(n) || /secrets?\.json$/i.test(n);
}

function toBlob(content, mime) {
    if (content instanceof Blob) return content;
    if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
        return new Blob([content], { type: mime || 'application/octet-stream' });
    }
    if (typeof content === 'string') {
        return new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    }
    if (content == null) return new Blob([], { type: mime || 'application/octet-stream' });
    return new Blob(
        [typeof content === 'object' ? JSON.stringify(content, null, 2) : String(content)],
        { type: mime || 'application/json' },
    );
}

function track(p) {
    pending.add(p);
    Promise.resolve(p).finally(() => pending.delete(p));
    return p;
}

async function refreshFiles() {
    try {
        const { refreshFileList } = await import('../ui/files.js');
        refreshFileList();
    } catch { /* 侧栏可能未开 */ }
}

async function ingest(content, fileName, mime) {
    const name = sanitizeExportName(fileName);
    if (isSecretName(name)) {
        addLog('跳过疑似密钥的导出', name);
        return null;
    }
    if (!OFAI.currentWorkspaceId) {
        toast('error', '没有当前工作区，无法写入导出');
        throw new Error('没有当前工作区');
    }
    const blob = toBlob(content, mime || (content && content.type) || guessMime(name));
    const path = EXPORTS_DIR + '/' + name;
    const rec = await writeWorkspaceFile(OFAI.currentWorkspaceId, path, blob, blob.type || guessMime(name));
    const cited = citeWsPath(rec.path);
    const item = { path: cited, name, size: rec.size || blob.size, mime: rec.mime };
    fileLog.push(item);
    toast('success', '已写入 ' + cited);
    addLog('导出已写入工作区', item);
    await refreshFiles();
    return item;
}

function nativeAnchorDownload(blob, fileName, mime) {
    const file = toBlob(blob, mime);
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = sanitizeExportName(fileName);
    a.dataset.ofaiLocal = '1';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/** 已挂过「另存为…（选位置）」提示的文件名（同一份文件不重复挂）。
 *  只在"能力有、但对话框没弹成"这条路上登记；键是导出用的那个文件名（按钮存的就是这一份内容）。
 *  兜底封顶：一轮里导出几百个文件时它不该无限长 —— 满了就清空重来（提示可以再挂一次，
 *  这是比较不坏的那种错：漏挂一次按钮，用户还有原来那条下载兜着）。 */
const SAVE_AS_OFFERED = new Set();
const SAVE_AS_OFFERED_MAX = 50;

function forgetSaveAsOffer(name) {
    // 摘掉登记 ⇒ 这个文件名以后还能再挂一次提示（"按钮点了/取消了"就等于这一份的提示使命结束）。
    SAVE_AS_OFFERED.delete(String(name || ''));
}

/** 把 Blob 读成 data URL（base64 直传）。为什么要塞进卡片里：按钮的点击可能发生在**页面重载之后**
 *  （卡片跟着会话存下来了），那时手上没有原来那个 Blob 了；带着字节走，重载后点了照样能存。
 *  读不出来就返回空串 —— 那种卡片不挂按钮（挂一个点了没反应的按钮比不挂更糟）。 */
async function blobToDataUrl(blob) {
    if (!blob) return '';
    try {
        const buf = new Uint8Array(await blob.arrayBuffer());
        let bin = '';
        // 分块拼：一次 String.fromCharCode(...bytes) 在几 MB 上会把调用栈撑爆
        const CHUNK = 0x8000;
        for (let i = 0; i < buf.length; i += CHUNK) {
            bin += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
        }
        return 'data:' + (blob.type || 'application/octet-stream') + ';base64,' + btoa(bin);
    } catch {
        return '';
    }
}

function dataUrlToBlob(dataUrl, mime) {
    const s = String(dataUrl || '');
    const comma = s.indexOf(',');
    if (comma < 0) return null;
    const head = s.slice(0, comma);
    const body = s.slice(comma + 1);
    const type = mime || (/^data:([^;]*)/.exec(head) || [])[1] || 'application/octet-stream';
    try {
        if (/;base64/i.test(head)) {
            const bin = atob(body);
            const u8 = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
            return new Blob([u8], { type });
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * 挂一个**一次性**的 `另存为…（选位置）` 提示。
 *
 * 为什么需要它：AI 发起的导出（invoke action=browser_download）**没有用户手势**，Chrome 会直接
 * 以 SecurityError 拒掉 showSaveFilePicker —— 于是拿不到系统对话框，只能退回普通下载，
 * 文件落在浏览器默认下载目录里。用户点一下这个按钮，那一下**天然带手势**，同一个 picker 就能弹出来。
 *
 * 之所以走 `pushSystemCard`（侧栏会话里的那种提示卡片）而不是自造浮层：侧栏本来就有这套东西
 * （同 agent 卡片一个形状、跟着会话存、深浅两套样式），再造一套只会多一处要维护的外观。
 * 只有"有 picker 能力"这条路才会调到本函数（手机没有这个能力，压根不挂按钮 ——
 * 那边本来就该落默认位置，多一个按钮只会让人困惑）。
 */
async function addSaveAsOffer(content, name, contentType, reason, blob) {
    // 测试台的反向控制（**生产代码永不设置**）：`__ofaiNoSaveOfferBtn` 拨过去就不挂这个按钮，
    // 用来证明"挂上了按钮"那条断言真的在盯这件事。普通下载不受影响（它由调用方照旧做）。
    if (globalThis.__ofaiNoSaveOfferBtn) return null;
    const key = String(name || '');
    // 同一个文件名只挂一次：连发三次导出不该在侧栏长出三个一模一样的按钮。
    if (!key || SAVE_AS_OFFERED.has(key)) return null;
    const dataUrl = await blobToDataUrl(blob || toBlob(content, contentType || (content && content.type)));
    if (!dataUrl) return null;
    if (SAVE_AS_OFFERED.size >= SAVE_AS_OFFERED_MAX) SAVE_AS_OFFERED.clear();
    SAVE_AS_OFFERED.add(key);
    const { pushSystemCard } = await import('./state.js');
    const card = pushSystemCard(
        '「' + key + '」已经按原来的方式下载了一次（在浏览器默认的下载目录里）。'
        + '点击「另存为」选择保存位置。',
        { saveAs: { name: key, mime: (blob && blob.type) || contentType || '', dataUrl } },
    );
    addLog('「另存为」弹不出来（这次导出没有用户手势），已在侧栏挂一个一次性的按钮', 
        { name: key, error: reason || '' });
    // 卡片推进会话**不等于**用户看得见：侧栏是整体重画的（wait.js 的 watch 卡也是推完就重画一次），
    // 不重画的话这张卡要等下一次别的什么操作顺手重画才浮现 —— 那正好是"按钮挂上了却没出现"，
    // 而"挂上了"这件事测试台在数据层是量得到的（会假绿）。所以推完立刻重画一次。
    // 与 wait.js 用同一条做法：动态 import ui/conversation.js（本模块被它反向依赖，静态引会成环）。
    import('../ui/conversation.js').then((m) => m.renderConversation()).catch(() => { /* 侧栏可能没开 */ });
    // 卡片（连带里面那份字节）必须跟着会话存下来：重载之后按钮还在，点了照样能存 ——
    // 不存的话手上没有原来那个 Blob，按钮就成了摆设（而它在当前这一屏里看起来是好的）。
    scheduleSessionSave();
    return card;
}

/**
 * 点「另存为…（选位置）」之后要走的那一下。导出成模块函数是为了能单独验：
 * 产品里由 ui/conversation.js 渲染卡片时接上（见 `buildSaveAsButton`）。
 *
 * 三种结果与 `trySaveViaPicker` 一一对应：
 *  - 存好了 / 用户取消 ⇒ 这个提示的使命结束，**摘掉按钮**（取消也摘 —— 用户已经表过态）；
 *  - 又失败            ⇒ 记一条日志，**按钮留着**让他再试（比如这次点还是不够快）。
 */
export async function retrySaveAs(name, mime, dataUrl, button) {
    const btn = button || null;
    const blob = dataUrlToBlob(dataUrl, mime);
    if (!blob) {
        addLog('「另存为」按钮：这份内容读不回来了，留着按钮也没用', { name });
        if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
        forgetSaveAsOffer(name);
        return { failed: true };
    }
    let r = null;
    try {
        r = await trySaveViaPicker(blob, name, mime || blob.type);
    } catch (e) {
        addLog('「另存为」按钮：重试时出错', { name, error: String((e && e.message) || e) });
        return { failed: true };
    }
    if (r && (r.saved || r.cancelled)) {
        if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
        forgetSaveAsOffer(name);
        return r;
    }
    addLog('「另存为」按钮：这次还是没能弹出来，按钮留着可以再点一次', { name });
    return { failed: true };
}

/**
 * 卡片渲染时用：把「另存为…（选位置）」按钮挂到那张提示卡片上。
 *
 * 刻意放在本模块（而不是 ui/conversation.js）里：点击之后要走的那套（picker 重试 + 取消语义 +
 * 日志）全在这一个模块里，分发到别的模块就等于把"取消不报错"这条语义复制成两份。
 * 类名一律 ofai- 前缀，样式在 ui/styles.css 里（.ofai-saveas-btn，深浅两套），不借酒馆原生类名。
 */
export function buildSaveAsButton(offer) {
    const name = String((offer && offer.name) || '');
    const dataUrl = String((offer && offer.dataUrl) || '');
    if (!name || !dataUrl) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ofai-saveas-btn';
    btn.dataset.ofaiSaveAs = name;
    btn.textContent = '另存为…';
    btn.title = '选择保存位置';
    btn.onclick = () => {
        // 按钮**先留着**：等这次的结果出来再决定摘不摘（成功了才摘）。
        // 摘早了的话"这次还是没弹出来"时按钮就没了，用户连再试一次的机会都没有。
        btn.disabled = true;
        btn.textContent = '正在打开…';
        Promise.resolve(retrySaveAs(name, offer.mime, dataUrl, btn)).catch((e) => {
            // 这条路已经没人等它了，异常不能飘成页面级 unhandledrejection
            addLog('「另存为」按钮失败', String((e && e.message) || e));
        }).finally(() => {
            if (btn.parentNode) {
                btn.disabled = false;
                btn.textContent = '另存为…（选位置）';
            }
        });
    };
    return btn;
}

/** 能力探测：这台浏览器能不能弹**真正的系统「另存为」**（File System Access API）。
 *  为什么是"探测能力"而不是"按设备 / UA 分岔"：桌面 Chrome/Edge 有这个 API，手机基本没有，
 *  但"是不是手机"从 UA 上看不准 —— 平板、手机开的桌面模式、桌面 Firefox 都对不上号。
 *  有就用、没有就走原来的下载，判据直接落在这个 API 存不存在上，一句话说得清，
 *  也不用维护一张设备名单（那种名单迟早会跟现实脱节）。
 *  `__ofaiNoSavePicker` 是反向控制开关（**生产代码永不设置**），
 *  用来证明"真的用了 picker"这条断言确实在盯它，而不是恒真。 */
function canShowSavePicker() {
    if (globalThis.__ofaiNoSavePicker) return false;
    return typeof globalThis.showSaveFilePicker === 'function';
}

/** 走 File System Access 的「另存为」对话框。三种结果都不往上抛，由调用方分流：
 *  - 存好了          ⇒ { saved: true }
 *  - 用户自己取消    ⇒ { cancelled: true }
 *  - 这个环境用不了  ⇒ null（调用方降级到原来的下载）
 *  写入用 toBlob 归一化后的**同一份内容**（连 mime 一起给），所以这条路上写出去的字节
 *  与原来那条下载完全一致；mime 只影响 Blob.type，不影响字节。 */
async function trySaveViaPicker(content, name, contentType) {
    const blob = toBlob(content, contentType || (content && content.type));
    try {
        const handle = await globalThis.showSaveFilePicker({ suggestedName: name });
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        addLog('「另存为」已存到本地', name);
        return { saved: true };
    } catch (e) {
        const errName = String((e && e.name) || '');
        if (errName === 'AbortError' || errName === 'NotAllowedError') {
            // 用户自己按了取消（或系统判定这次不给存）：**这就是取消，不是失败**。
            // 所以既不报错也不弹错，更**不能退回再下载一次** —— 用户明明取消了却又落下一份
            // 文件，比什么都不做更糟（他要的是"别存"，不是"换个地方存"）。
            addLog('「另存为」被用户取消，没存', name);
            return { cancelled: true };
        }
        // 其余失败（没有用户手势 / 不是安全上下文 / 权限被拒 …）照实记一条日志，
        // 然后**降级到原来的下载**：至少让文件到得了手，而不是干瞪眼。
        // 实测最常见的就是这一条：invoke action=browser_download 由 AI 发起时没有用户手势，
        // Chrome 会以 SecurityError 拒绝弹窗 —— 那正是"照旧保存到默认下载目录"该出场的时候。
        addLog('「另存为」用不了，退回原来的下载',
            { name, error: errName + ' ' + String((e && e.message) || e) });
        // 还有一步：普通下载照旧发生（调用方接在返回值后面做），**另外**在侧栏挂一个
        // 一次性的「另存为…（选位置）」——用户点那一下就有手势了，对话框能弹出来。
        // 只有"有 picker 能力"才会走到这里（没有能力的机器在 ofaiSaveLocal 里就走了原来那条路）。
        await addSaveAsOffer(content, name, contentType, errName, blob);
        return null;
    }
}

/** 原来那条"存到本地"：优先交给酒馆自己的下载入口，没有就点一个带 download 的链接。
 *  单独抽成函数是因为"另存为"那条路失败时要能原样退回它 —— 一份实现，两处调用。
 *  bypassDepth 只在这一段（同步的触发过程）里抬起：它保证这几次点击不被导出拦截抓走，
 *  又不会在"等用户在对话框里挑位置"那段时间里把全局拦截一直关着。 */
function localDownloadOriginal(content, name, contentType) {
    bypassDepth++;
    try {
        const ctx = (() => {
            try {
                if (typeof globalThis.SillyTavern?.getContext === 'function') return globalThis.SillyTavern.getContext();
                if (typeof globalThis.Luker?.getContext === 'function') return globalThis.Luker.getContext();
                if (typeof globalThis.getContext === 'function') return globalThis.getContext();
            } catch { /* ignore */ }
            return null;
        })();
        const orig = ctx && typeof ctx.download === 'function' && !ctx.download.__ofaiExportWrap
            ? ctx.download
            : (ctx && ctx.download && ctx.download.__ofaiOrig);
        if (typeof orig === 'function') {
            orig.call(ctx, content, name, contentType || (content && content.type) || guessMime(name));
            // 只声明"已把内容交给酒馆的下载入口"。"有没有真的落盘"页面观测不到：
            // 无用户手势的程序化下载会被浏览器静默拦下，所以不写 ok、也不写完成时。
            return { requested: true, via: 'local', filename: name, note: '已交由酒馆发起下载。' };
        }
        nativeAnchorDownload(content, name, contentType);
        return { requested: true, via: 'local', filename: name, note: '已发起浏览器下载。' };
    } finally {
        bypassDepth = Math.max(0, bypassDepth - 1);
    }
}

/** 显式本地下载，绕过工作区拦截。脚本里可调 window.ofaiSaveLocal(blob, name)。
 *  文件名一律沿用 sanitizeExportName 算出来的那个，"另存为"这条路不另起一套命名，
 *  用户看到的建议文件名和原来那条下载的文件名是同一个。 */
export function ofaiSaveLocal(content, fileName, contentType) {
    const name = sanitizeExportName(fileName || (content && content.name) || 'download');
    if (isSecretName(name)) {
        addLog('拒绝本地下载疑似密钥文件', name);
        throw new Error('拒绝下载疑似密钥文件');
    }
    if (canShowSavePicker()) {
        // 本函数**保持同步**（脚本里就是 `ofaiSaveLocal(blob, name)` 这么写的，返回值也一直是个
        // 对象），所以对话框那条路挂在 track() 上异步跑：withExportIntercept 的"等安静"会一起等它，
        // 调用方拿到的仍然是原来那个形状的返回值。
        track(trySaveViaPicker(content, name, contentType).then((r) => {
            if (r) return r;
            // 非取消类失败：**照旧退回原来那条下载**（与没有 picker 时**同一个函数**，不复制一份），
            // 保证文件一定拿得到；"另存为"那个按钮由 trySaveViaPicker 顺手挂上（见 addSaveAsOffer）。
            return localDownloadOriginal(content, name, contentType);
        }).catch((e) => {
            // 这条路上已经没有调用方在等了，异常不能就这么飘出去（会变成页面级 unhandledrejection）
            addLog('本地下载失败', String((e && e.message) || e));
        }));
        return {
            requested: true,
            via: 'picker',
            filename: name,
            note: '已打开「另存为」对话框，等待用户保存。',
        };
    }
    // 没有 picker 能力（手机 / 不支持的浏览器）：**不挂**「另存为」按钮 —— 那台机器上本来就
    // 弹不出对话框，挂一个点了也没用的按钮只会让人困惑。照旧落默认下载目录。
    return localDownloadOriginal(content, name, contentType);
}

export function installPageHelpers() {
    globalThis.ofaiSaveLocal = ofaiSaveLocal;
}

function filenameFromDisposition(header, fallback) {
    const cd = String(header || '');
    const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(cd);
    if (star) {
        try { return sanitizeExportName(decodeURIComponent(star[1])); } catch { /* keep */ }
    }
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
    if (plain) return sanitizeExportName(plain[1]);
    return fallback;
}

function blobFromHrefSync(href) {
    const known = blobByUrl.get(href);
    if (known) return known.slice(0, known.size, known.type);
    return null;
}

async function blobFromHref(href, fallbackName) {
    const cloned = blobFromHrefSync(href);
    if (cloned) return { blob: cloned, name: fallbackName };
    if (!href) throw new Error('导出链接为空');
    const res = await fetch(href, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('读取导出内容失败 HTTP ' + res.status);
    const blob = await res.blob();
    const name = filenameFromDisposition(res.headers.get('content-disposition'), fallbackName);
    return { blob, name };
}

function anchorFileName(a) {
    const raw = (a.getAttribute && a.getAttribute('download')) || a.download || '';
    if (raw) return sanitizeExportName(raw);
    try {
        const u = new URL(a.href, location.href);
        const last = decodeURIComponent(u.pathname.split('/').pop() || '');
        return sanitizeExportName(last || 'export');
    } catch {
        return 'export';
    }
}

function shouldInterceptAnchor(a) {
    if (!(a instanceof HTMLAnchorElement)) return false;
    if (a.dataset.ofaiLocal === '1' || a.getAttribute('data-ofai-local') === '1') return false;
    return a.hasAttribute('download') || !!a.download;
}

function captureAnchor(a) {
    const name = anchorFileName(a);
    const href = a.href;
    const ready = blobFromHrefSync(href);
    if (ready) {
        track(ingest(ready, name, ready.type).catch((e) => {
            addLog('导出写入工作区失败', e.message || e);
            failToast('导出内容未能写入工作区。请重试；若持续失败，请检查工作区剩余空间', e);
        }));
        return;
    }
    track(blobFromHref(href, name).then(({ blob, name: n }) => ingest(blob, n, blob.type)).catch((e) => {
        addLog('导出写入工作区失败', e.message || e);
        failToast('导出内容未能写入工作区。请重试；若持续失败，请检查工作区剩余空间', e);
    }));
}

function wrapHelper(fn) {
    if (typeof fn !== 'function' || fn.__ofaiExportWrap) return fn;
    const wrapped = function (content, fileName, contentType) {
        if (!shouldRedirect()) return fn.apply(this, arguments);
        const name = typeof fileName === 'string'
            ? fileName
            : (fileName && fileName.name) || (content && content.name) || 'export';
        const mime = typeof contentType === 'string' ? contentType : (content && content.type);
        track(ingest(content, name, mime).catch((e) => {
            addLog('导出写入工作区失败', e.message || e);
            failToast('导出内容未能写入工作区。请重试；若持续失败，请检查工作区剩余空间', e);
        }));
    };
    wrapped.__ofaiExportWrap = true;
    wrapped.__ofaiOrig = fn;
    return wrapped;
}

function patchContextObject(ctx) {
    if (!ctx || typeof ctx !== 'object') return ctx;
    HELPERS.forEach((key) => {
        if (typeof ctx[key] === 'function' && !ctx[key].__ofaiExportWrap) {
            ctx[key] = wrapHelper(ctx[key]);
        }
    });
    return ctx;
}

function wrapHostGetter(host, key) {
    if (!host || typeof host[key] !== 'function' || host[key].__ofaiExportWrap) return null;
    const orig = host[key];
    const wrapped = function () {
        const ctx = orig.apply(this, arguments);
        return shouldRedirect() ? patchContextObject(ctx) : ctx;
    };
    wrapped.__ofaiExportWrap = true;
    try {
        host[key] = wrapped;
    } catch {
        return null;
    }
    return () => { try { host[key] = orig; } catch { /* ignore */ } };
}

function patchProtoClick(proto) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'click');
    if (!desc || typeof desc.value !== 'function') return null;
    const orig = desc.value;
    proto.click = function (...args) {
        if (shouldRedirect() && shouldInterceptAnchor(this)) {
            captureAnchor(this);
            return;
        }
        return orig.apply(this, args);
    };
    return () => { proto.click = orig; };
}

function onCaptureClick(ev) {
    if (!shouldRedirect()) return;
    const a = ev.target && ev.target.closest ? ev.target.closest('a') : null;
    if (!shouldInterceptAnchor(a)) return;
    ev.preventDefault();
    ev.stopPropagation();
    captureAnchor(a);
}

function installHooks() {
    if (hooks) return;
    const restores = [];

    const origCreate = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (obj) {
        const url = origCreate(obj);
        if (obj instanceof Blob) blobByUrl.set(url, obj);
        return url;
    };
    restores.push(() => { URL.createObjectURL = origCreate; });

    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = function (url) {
        if (shouldRedirect()) {
            delayedRevokes.add(url);
            return;
        }
        blobByUrl.delete(url);
        return origRevoke(url);
    };
    restores.push(() => {
        URL.revokeObjectURL = origRevoke;
        delayedRevokes.forEach((u) => {
            try { origRevoke(u); } catch { /* ignore */ }
            blobByUrl.delete(u);
        });
        delayedRevokes.clear();
        blobByUrl.clear();
    });

    const clickHtml = patchProtoClick(HTMLElement.prototype);
    if (clickHtml) restores.push(clickHtml);
    const clickA = patchProtoClick(HTMLAnchorElement.prototype);
    if (clickA) restores.push(clickA);

    document.addEventListener('click', onCaptureClick, true);
    restores.push(() => document.removeEventListener('click', onCaptureClick, true));

    const origDispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (event) {
        if (shouldRedirect() && event && event.type === 'click' && shouldInterceptAnchor(this)) {
            captureAnchor(this);
            if (typeof event.preventDefault === 'function') event.preventDefault();
            return false;
        }
        return origDispatch.call(this, event);
    };
    restores.push(() => { EventTarget.prototype.dispatchEvent = origDispatch; });

    ['saveAs', 'download', 'downloadFile'].forEach((key) => {
        if (typeof globalThis[key] === 'function' && !globalThis[key].__ofaiExportWrap) {
            const orig = globalThis[key];
            try {
                globalThis[key] = wrapHelper(orig);
                restores.push(() => { globalThis[key] = orig; });
            } catch { /* 不可写 */ }
        }
    });

    [
        wrapHostGetter(globalThis, 'getContext'),
        wrapHostGetter(globalThis.SillyTavern, 'getContext'),
        wrapHostGetter(globalThis.Luker, 'getContext'),
    ].forEach((fn) => { if (fn) restores.push(fn); });

    hooks = restores;
}

function removeHooks() {
    if (!hooks) return;
    const list = hooks;
    hooks = null;
    list.forEach((fn) => {
        try { fn(); } catch { /* ignore */ }
    });
}

function beginSession({ local }) {
    if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = 0;
    }
    drainUntil = 0;
    if (local) localDepth++;
    else redirectDepth++;
    installHooks();
}

function endSession({ local }) {
    if (local) localDepth = Math.max(0, localDepth - 1);
    else redirectDepth = Math.max(0, redirectDepth - 1);
    if (redirectDepth > 0 || localDepth > 0) return;
    if (!local) {
        drainUntil = now() + DRAIN_MS;
        drainTimer = setTimeout(() => {
            drainTimer = 0;
            drainUntil = 0;
            if (redirectDepth === 0 && localDepth === 0) removeHooks();
        }, DRAIN_MS + 100);
        return;
    }
    removeHooks();
}

function delay(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function waitUntilQuiet(maxMs) {
    if (maxMs <= 0) {
        await Promise.allSettled([...pending]);
        return;
    }
    const hardEnd = now() + maxMs;
    await delay(50);
    const grace = Math.min(350, Math.max(0, maxMs - 50));
    if (pending.size === 0 && grace) await delay(grace);
    let last = now();
    while (now() < hardEnd) {
        if (pending.size) {
            await Promise.allSettled([...pending]);
            last = now();
            continue;
        }
        if (now() - last >= 200) break;
        await delay(80);
    }
    await Promise.allSettled([...pending]);
}

export function attachWorkspaceExports(result, files) {
    if (!files || !files.length) return result;
    const extra = {
        workspace_exports: files.map((f) => f.path),
        export_note: '导出已写入当前工作区。用户要下到电脑时用 invoke action=browser_download，或 run_script download=local / ofaiSaveLocal。',
    };
    if (typeof result === 'string') {
        try {
            const obj = JSON.parse(result);
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                return JSON.stringify({ ...obj, ...extra }, null, 2);
            }
        } catch { /* 非 JSON */ }
        return result + '\n\n' + JSON.stringify(extra, null, 2);
    }
    if (result && typeof result === 'object') return { ...result, ...extra };
    return result;
}

export async function withExportIntercept(fn, { local = false, waitMs } = {}) {
    const mark = fileLog.length;
    beginSession({ local });
    try {
        const value = await fn();
        if (!local) await waitUntilQuiet(waitMs == null ? QUIET_MS : waitMs);
        return { value, files: fileLog.slice(mark) };
    } finally {
        endSession({ local });
    }
}

export async function invokeBrowserDownload(args) {
    const filename = sanitizeExportName(args.filename || args.name || args.fileName || '');
    const path = String(args.path || args.file || args.target || '').trim();
    if (path) {
        const rec = await readWorkspaceFile(OFAI.currentWorkspaceId, path);
        if (!rec) throw new Error('找不到文件：' + citeWsPath(path));
        let blob = rec.blob;
        if (!blob && typeof rec.text === 'string') blob = new Blob([rec.text], { type: rec.mime || 'text/plain' });
        if (!blob) throw new Error('没有可下载的数据');
        const name = filename && filename !== 'export' ? filename : (rec.path.split('/').pop() || 'download');
        ofaiSaveLocal(blob, name, rec.mime);
        return { requested: true, via: 'local', path: citeWsPath(rec.path), filename: name, note: '已读取文件并发起下载。' };
    }
    if (args.content != null) {
        const name = filename && filename !== 'export' ? filename : '';
        if (!name) throw new Error('browser_download 需要 filename');
        ofaiSaveLocal(args.content, name, args.mime || args.contentType);
        return { requested: true, via: 'local', filename: name, note: '已发起下载。' };
    }
    const url = String(args.url || args.href || '').trim();
    if (url) {
        if (SECRET_KEY_RE.test(url)) throw new Error('拒绝下载疑似密钥地址');
        const res = await fetch(url, { credentials: 'same-origin' });
        if (!res.ok) throw new Error('browser_download HTTP ' + res.status);
        const blob = await res.blob();
        const name = filename && filename !== 'export'
            ? filename
            : filenameFromDisposition(res.headers.get('content-disposition'), 'download');
        ofaiSaveLocal(blob, name, blob.type);
        return { requested: true, via: 'local', filename: name, note: '已从 URL 读取内容并发起下载。' };
    }
    throw new Error('browser_download 需要 path（工作区文件）、content+filename，或 url');
}
