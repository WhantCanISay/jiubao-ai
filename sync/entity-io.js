// 从 sync/apply.js 按职责拆出来的：uploadEntityChunks / uploadEntityFile / entityBodyReadUrl / gzipEntityReadUrl / fetchEntityBodyBytes / fetchOneEntityPart / fetchEntityBody / runLimited
import { BODY_READ_TIMEOUT_MS, bytesToB64, readAbortSignal, requestHeaders, syncRequestCounts, uploadWithBackoff, libraryBytesMemo } from './base.js';
import { pushAccountPack } from './sync.js';
import { gunzipBytesIfNeeded, gzipIfWorthIt, isGzipName, withGzipName } from '../src/gzip.js';
import { OFAI } from '../src/state.js';
import { getConversation, getWorkspace, isPlaceholderRecord } from '../src/persist.js';
import { entityJson, fileEntityKey } from './auto.js';
import { fileToWire } from './base.js';
import { addLog } from '../ui/log.js';
import { localEntityIndex } from './auto.js';
import { cachedJson } from './wire.js';
// 埋点用（t564 加 timeIt(...) 时漏了这行 import —— 那会让 dropStalePlaceholderFlags 直接抛错）
import { timeIt } from '../src/perf.js';
// 源文件里自己导出的名字（循环导入，只在函数体里取）

/**
 * 把压缩后的字节切成若干块上传：原名 + '.p0'、'.p1' ……
 *
 * 清单里 path 仍然记**原名**，另加 chunks 记块数 —— 这样读侧只要看 chunks
 * 就知道要不要拼接，而 path 保持"这条实体叫什么"，其它逻辑一行都不用改。
 */
export async function uploadEntityChunks(packed, limit, opts = {}) {
    const bytes = (packed.body instanceof Uint8Array) ? packed.body : new TextEncoder().encode(String(packed.body || ''));
    const total = Math.max(1, Math.ceil(bytes.length / limit));
    const retryWaits = [];
    for (let i = 0; i < total; i++) {
        const slice = bytes.subarray(i * limit, Math.min(bytes.length, (i + 1) * limit));
        await uploadWithBackoff(packed.name + '.p' + i, slice, opts);
        if (opts.retryCase && Array.isArray(opts.retryCase.waits)) retryWaits.push(...opts.retryCase.waits.splice(0));
    }
    return {
        url: packed.name, path: packed.name, name: packed.name, chunks: total,
        bytes: packed.packedBytes, rawBytes: packed.rawBytes, compressed: packed.compressed,
        retryWaits,
    };
}


export async function uploadEntityFile(name, body, opts = {}) {
    // 编码走**分块 + 让出主线程**的那条路径，而不是一次性的 bytesToB64：
    // 一次迁移要传上百个实体，其中最大的一个可能是几 MB 的附件；一次性编码几 MB
    // 就是一条几百毫秒的长任务，界面会卡住（用户要盯着进度看）。分块编码把这段切成小任务，
    // 总时间差不多，但滚动/点击都能插进来。
    // 编码只做一次，退避重试复用同一个 payload（见 uploadWithBackoff 的签名）。
    //
    // 409 退避（计划 §6.1）在 uploadWithBackoff 里：服务端说"正在同步，请稍后"时按
    // Retry-After 退避重试，次数/总时长都有上限；别的失败照旧原样抛出。
    // `opts.retryCase`：这次上传自己的退避小账本（并发时按条目分开记，见 pushAccountPack）。
    const packed = await gzipIfWorthIt(body, name, opts);
    // 诊断（只有测试台会打开 __ofaiUploadDiag）：这一次上传"进来多大 / 压完多大 / 用的什么名字"。
    if (globalThis.__ofaiUploadDiag === true) {
        try {
            console.log('[上传诊断] 进来 ' + String(body == null ? 0 : body.length) + ' 字符 → '
                + packed.rawBytes + ' 字节 → 压缩后 ' + packed.packedBytes + ' 字节，名字 ' + packed.name);
        } catch { /* 诊断不能影响上传 */ }
    }
    const limit = chunkThresholdBytes();
    if (packed.packedBytes > limit) {
        const chunked = await uploadEntityChunks(packed, limit, opts);
        if (globalThis.__ofaiSyncDebug) globalThis.__ofaiChunked = { name: chunked.name, chunks: chunked.chunks, bytes: chunked.bytes };
        return chunked;
    }
    const out = await uploadWithBackoff(packed.name, packed.body, opts);
    return {
        url: out.url,
        path: out.path,
        name: packed.name,
        bytes: packed.packedBytes,
        rawBytes: packed.rawBytes,
        compressed: packed.compressed,
        // ⚠️ 成功路径也必须把这次上传**自己的**退避账本带出来。
        retryWaits: (opts.retryCase && Array.isArray(opts.retryCase.waits)) ? opts.retryCase.waits.slice() : [],
    };
}

/**
 * 取一条实体的**原始字节**。
 *
 * ⚠️ 优先按字节取，不能只 `res.text()`：带 `.gz` 标记的正文是 gzip 二进制，
 * `text()` 会把它按 UTF-8 解成乱码字符串，后面再怎么解压都是错的（乱码不可逆）。
 *
 * `arrayBuffer` 缺失时退回 `text()` + TextEncoder 重新编码 —— 这条回退**只对纯文本正文正确**，
 * 二进制正文照样会坏。留着它是为了不把"响应对象缺一个方法"直接变成"同步整个失败"：
 * 真浏览器的 `fetch` 两个方法都有，缺的是老测试台的假响应。
 */

/**
 * 取一条实体的**原始字节**。
 *
 * ⚠️ 优先按字节取，不能只 `res.text()`：带 `.gz` 标记的正文是 gzip 二进制，
 * `text()` 会把它按 UTF-8 解成乱码字符串，后面再怎么解压都是错的（乱码不可逆）。
 *
 * `arrayBuffer` 缺失时退回 `text()` + TextEncoder 重新编码 —— 这条回退**只对纯文本正文正确**，
 * 二进制正文照样会坏。留着它是为了不把"响应对象缺一个方法"直接变成"同步整个失败"：
 * 真浏览器的 `fetch` 两个方法都有，缺的是老测试台的假响应。
 */
export function entityBodyReadUrl(entity) {
    if (entity.url) {
        const pageUrl = new URL(globalThis.location.href);
        const explicit = new URL(String(entity.url), globalThis.document?.baseURI || pageUrl.href);
        if (!['http:', 'https:'].includes(explicit.protocol) || explicit.origin !== pageUrl.origin) {
            throw new Error('账号实体地址必须与当前页面同源');
        }
        return String(entity.url);
    }
    const path = String(entity.path || '');
    const manifest = String(entity.sourceManifestUrl || OFAI.settings.accountSyncManifestUrl || '');
    // 兜底必须是 user/files：上传接口回来的是 /user/files/<名字>，实体就落在那里。
    // 原来兜底写 /files/ —— 设置里清单地址为空时（全新安装、还没同步过一次）
    // 每一次实体读取都会打到不存在的路由上，报"HTTP 404"，看起来像数据没了。
    if (!manifest) return '/user/files/' + path;
    // 清单与实体由同一上传接口落在同一目录；不能读到了 /user/files/ 的清单，
    // 却把实体硬拼回 /files/。URL 解析同时处理相对目录、查询串和片段。
    const pageUrl = new URL(globalThis.location.href);
    const base = new URL(manifest, globalThis.document?.baseURI || pageUrl.href);
    const url = new URL(path, base);
    // 这里会带 requestHeaders；不让设置中的跨域地址扩大凭据发送范围。
    if (!['http:', 'https:'].includes(url.protocol) || base.origin !== pageUrl.origin || url.origin !== pageUrl.origin) {
        throw new Error('账号实体地址必须与当前页面同源');
    }
    return url.pathname + url.search;
}


export function gzipEntityReadUrl(url) {
    const value = String(url);
    const suffix = value.search(/[?#]/);
    return suffix < 0 ? value + '.gz' : value.slice(0, suffix) + '.gz' + value.slice(suffix);
}


export async function fetchEntityBodyBytes(entity) {
    // 分块实体：逐块取回、按顺序拼成原始字节。拼完的东西和"一次性传上去"完全一样，
    // 所以上层解压/解析一行都不用改。
    const parts0 = Number(entity && entity.chunks) || 0;
    if (parts0 > 1) {
        let path0 = String(entity.path || '');
        const bufs = [];
        /* 分块实体在服务器上的真名是 `<name>.json.gz.p0…`，而清单里记的常常是逻辑名
         * `<name>.json`（没有 `.gz`）。以前只有写着 `.gz` 的那些条目能读，别的全 404 ——
         * 现场：手机上好好的会话，换到电脑一打开就「重取失败：服务器上没有这一条」。
         * 所以先按清单名取第 0 块，404 就补一个 `.gz` 再试，取到哪个用哪个。 */
        let 首块 = null;
        try {
            首块 = await fetchOneEntityPart({ ...entity, path: path0 + '.p0', chunks: 0, __chunk: true });
        } catch (e) {
            if (!/\.gz$/i.test(path0)) {
                const 备 = path0 + '.gz';
                首块 = await fetchOneEntityPart({ ...entity, path: 备 + '.p0', chunks: 0, __chunk: true });
                path0 = 备;
                // 名字跟着改：下游是靠**文件名**决定要不要解压的（见 fetchEntityBody）
                try { if (entity && typeof entity === 'object') { entity.path = 备; entity.__ofaiPathFix = 备; } } catch { /* ignore */ }
            } else throw e;
        }
        bufs.push(首块);
        try {
            globalThis.__ofaiPullProgress = { id: String(entity && entity.id || ''), part: 1, total: parts0, bytes: 首块.length, at: Date.now() };
        } catch { /* ignore */ }
        for (let i = 1; i < parts0; i++) {
            bufs.push(await fetchOneEntityPart({ ...entity, path: path0 + '.p' + i, chunks: 0, __chunk: true }));
            // 真实进度：每拿到一块就把"第几块 / 共几块 / 已有字节"记到全局，
            // 界面读它画进度条（不是按时长瞎涨的那种安慰剂）。
            try {
                const gotBytes = bufs.reduce((x, y) => x + y.length, 0);
                globalThis.__ofaiPullProgress = { id: String(entity && entity.id || ''), part: i + 1, total: parts0, bytes: gotBytes, at: Date.now() };
            } catch { /* 进度记不上不影响下载 */ }
        }
        const total = bufs.reduce((a, b) => a + b.length, 0);
        const joined = new Uint8Array(total);
        let at = 0;
        for (const b of bufs) { joined.set(b, at); at += b.length; }
        return joined;
    }
    // ── 分块数丢了也要能读回来（实测踩过：索引条目被占位/镜像条目顶掉，`chunks` 没带过来）──
    // 这一条会话在服务器上只有 `xxx.json.gz.p0 … .pN`，基名根本不存在 → 直接读基名必然 404。
    // 所以基名 404 时**探一下 `.p0`**：有就按块读到第一个 404 为止。
    // 这是纯读侧的补救，不动索引；下一次推送会把 `chunks` 写回去。
    if (entity && entity.__chunk !== true && entity.__ofaiTriedSlices !== true) {
        const path0 = String(entity.path || '');
        if (path0) {
            const bufs = [];
            for (let i = 0; i < 512; i++) {
                let part = null;
                try {
                    part = await fetchOneEntityPart({ ...entity, path: path0 + '.p' + i, chunks: 0, __chunk: true, __ofaiTriedSlices: true });
                } catch (e) {
                    if (/HTTP 404/.test(String((e && e.message) || e))) break;
                    throw e;
                }
                bufs.push(part);
                try {
                    const gotBytes = bufs.reduce((x, y) => x + y.length, 0);
                    globalThis.__ofaiPullProgress = { id: String(entity && entity.id || ''), part: bufs.length, total: 0, bytes: gotBytes, at: Date.now() };
                } catch { /* 同上 */ }
            }
            if (bufs.length) {
                const total = bufs.reduce((a, b) => a + b.length, 0);
                const joined = new Uint8Array(total);
                let at = 0;
                for (const b of bufs) { joined.set(b, at); at += b.length; }
                // 记回"这条其实是分块的"，本次会话里再读就不用再探
                try {
                    if (typeof entity === 'object') {
                        entity.chunks = bufs.length;
                        /* 光记内存是不够的：清单一向从 syncMeta 抄 `chunks`，不落库下一轮推送又丢，
                         * 于是每次读都要重新探 `.p2/.p3`，越界必然 404（线上 7 个「坏点」的根因）。
                         * 这里**等**它落盘（几十毫秒）：不等的话紧接着的那次推送会赶在写之前读 meta，
                         * 块数又丢一拍 —— 实测第一次就是这么白跑的。 */
                        try {
                            const { stampEntityChunks } = await import('../persist/core.js');
                            await stampEntityChunks(entity.kind, entity.id, bufs.length);
                        } catch { /* 记不上不影响这次读取 */ }
                    }
                } catch { /* 冻结对象就算了 */ }
                return joined;
            }
        }
    }
    return await fetchOneEntityPart(entity);
}


export async function fetchOneEntityPart(entity) {
    const p0 = String((entity && entity.path) || '');
    const url = entityBodyReadUrl(entity);
    syncRequestCounts.entity++;
    // 宽超时：这一处读的是**实体正文**（一条会话可能几 MB），是全部读取里最需要宽预算的一处 ——
    // 慢但会成功的正常读取绝不能被误杀。超时后抛出的错误与"HTTP 4xx/5xx"走同一条路：
    // 调用方已有"这条没读到"的处理（占位记录留着，下一次再取），不会把无正文当成空正文写回去。
    let res = await fetch(url, { method: 'GET', cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(BODY_READ_TIMEOUT_MS) });
    // ── 404 回退：清单记着 `.json`，而服务器上只有 `.json.gz` ────────────────────
    // 成因见 localEntityIndex 上面那段（旧版本把 `.gz` 重算回了 `.json`）。真机实测 2 条。
    // 只补这一次 `.gz`：补上了就把"正文实际叫什么"记进修正表，下一次写清单时改正；
    // 补不上就照原样抛错（**绝不能把真正的缺失吞掉** —— 那会变成"少了东西还显示成功"）。
    if (res.status === 404 && p0 && !isGzipName(p0) && entity && entity.__chunk !== true
        && globalThis.__ofaiNoPathFixFallback !== true) {
        const p1 = withGzipName(p0);
        // 在本次实际请求的同目录补 .gz，查询串/片段保持原位，绝不退回 /files/。
        const u1 = gzipEntityReadUrl(url);
        syncRequestCounts.entity++;
        // 宽超时：同上面那一次，补 .gz 名字读的也是实体正文本身。
        const res2 = await fetch(u1, { method: 'GET', cache: 'no-store', headers: requestHeaders(), signal: readAbortSignal(BODY_READ_TIMEOUT_MS) });
        if (res2.ok) {
            res = res2;
            if (entity && typeof entity === 'object') {
                // ⚠️ 必须**当场**把 path 改掉，不能只挂一个标记留给调用方。
                // 下游 fetchEntityBody 是**按文件名**决定要不要解压的（只有 `.gz` 才解），
                // 名字不改就会把 gzip 字节按 UTF-8 解成乱码、再交给 JSON.parse
                // —— 症状是"实体不是 JSON"，看起来像数据坏了，其实是名字没跟上。
                entity.__ofaiPathFix = p1;
                entity.path = p1;
                if (entity.url) entity.url = u1;
            }
        }
    }
    if (!res.ok) throw new Error('读取实体 ' + p0 + ' 失败（HTTP ' + res.status + '）');
    if (typeof res.arrayBuffer === 'function') {
        return new Uint8Array(await res.arrayBuffer());
    }
    const text = await res.text();
    return new TextEncoder().encode(String(text == null ? '' : text));
}

/** 取一条实体的正文**文本**：带 `.gz` 标记的先解压，没有标记的按 UTF-8 读。 */

/** 取一条实体的正文**文本**：带 `.gz` 标记的先解压，没有标记的按 UTF-8 读。 */
export async function fetchEntityBody(entity) {
    const bytes = await fetchEntityBodyBytes(entity);
    const raw = await gunzipBytesIfNeeded(bytes, entity.path);
    return new TextDecoder().decode(raw);
}

/** 限并发跑一批任务，边跑边回报进度。allSettled：单个实体失败不拖累其它实体。 */

/** 限并发跑一批任务，边跑边回报进度。allSettled：单个实体失败不拖累其它实体。 */
export async function runLimited(items, limit, worker, onProgress) {
    const list = items || [];
    const results = new Array(list.length);
    let next = 0;
    let done = 0;
    const n = Math.max(1, Math.min(Number(limit) || 1, list.length || 1));
    await Promise.all(Array.from({ length: n }, async () => {
        for (;;) {
            const i = next++;
            if (i >= list.length) return;
            try {
                results[i] = { ok: true, value: await worker(list[i], i) };
            } catch (e) {
                results[i] = { ok: false, error: e };
            }
            done++;
            if (typeof onProgress === 'function') onProgress(done, list.length);
        }
    }));
    return results;
}


/**
 * 从本地数据里取一个实体的规范化正文。
 *
 * 走的是和 localEntityIndex 完全一样的实体键（workspace id / conversation id /
 * `workspaceId\u0000path`），所以这里取到的正文跟索引里那条 digest **必然对得上**。
 * 索引里找不到源记录时返回一个只带 id 的空壳而不是抛错：对端按 id 合并时会保留它自己那份，
 * 不会因为一条读失败就把整轮推送搞挂。
 */
/**
 * 上传一条实体时的正文：**现从库里取这一条**，而不是从整库快照里翻。
 *
 * 为什么不复用 `stores`：那是整库正文的克隆，上传阶段要跑几十秒，抱着它就等于让整个库常驻
 * 内存（用户库 174.8 MB 正文、最大单条 15.8 MB → 几百 MB）。现在峰值只有"正在传的那一条"。
 * 取回来之后同一轮里还会再过一次 cachedJson（键是元数据），所以重复推送不会重复 stringify。
 */

/* 从 apply.js 搬来的：分块阈值 + 实体 JSON 生成 + 占位标记整理。 */

export const ENTITY_CHUNK_BYTES = 360 * 1024;

export function chunkThresholdBytes() {
    const v = Number(globalThis.__ofaiChunkBytes);
    return (v > 0) ? v : ENTITY_CHUNK_BYTES;
}


export async function entityJsonForUpload(entity) {
    const p = await import('../src/persist.js');
    if (entity.kind === 'workspace') {
        const w = await p.getWorkspace(entity.id).catch(() => null);
        return entityJson('workspace', w || { id: entity.id });
    }
    if (entity.kind === 'conversation') {
        /* ⚠️ 读不到正文时**返回 null，绝不上传空壳**（2026-12-08 真事故）。
         * 现场：生成结束后 T0/T1 一直"服务器 0 条"，而本机记录是 3 条。查出来是这一行：
         * `getConversation` 在这个上下文里抛过一次（被 `.catch(() => null)` 吞掉），于是
         * `entityJson('conversation', { id })` 生成了一份 `session: null` 的空正文传上去，
         * 把服务器上原来那条的正文覆盖成空 —— 索引里摘要还是旧的，正文已经空了，
         * 别的设备读出来就是 0 条。空壳是**永远不能当成"这条的最新内容"**的。
         * 现在：读不到就把错误记下来并返回 null，调用方（回写/整包推送）会当成失败、
         * 保留服务器那份，而不是拿空内容覆盖它。 */
        let c = null;
        try { c = await p.getConversation(entity.id); } catch (e) {
            try { globalThis.__ofaiUploadBodyErr = String((e && (e.stack || e.message)) || e).slice(0, 400); } catch { /* ignore */ }
            return null;
        }
        if (!c) { try { globalThis.__ofaiUploadBodyErr = 'getConversation 返回空：' + String(entity.id); } catch { /* ignore */ } return null; }
        if (c.bodyMissing === true) { try { globalThis.__ofaiUploadBodyErr = '记录是占位（没有正文）：' + String(entity.id); } catch { /* ignore */ } return null; }
        return entityJson('conversation', c);
    }
    // 文件实体的 id 就是 `workspaceId\u0000path`（见 persist.fileEntityKey）
    const raw = String(entity.id);
    const cut = raw.indexOf('\u0000');
    const wsId = cut < 0 ? raw : raw.slice(0, cut);
    const path = cut < 0 ? '' : raw.slice(cut + 1);
    const rec = path ? await p.readWorkspaceFile(wsId, path).catch(() => null) : null;
    const wire = rec ? await fileToWire(rec) : { id: entity.id, path: '' };
    return entityJson('file', wire);
}


export async function entityJsonFromStoreAsync(entity, stores) {
    const src = stores || {};
    if (entity.kind === 'workspace') {
        const w = (src.workspaces || []).find((x) => x && String(x.id) === String(entity.id));
        return entityJson('workspace', w || { id: entity.id });
    }
    if (entity.kind === 'conversation') {
        const c = (src.conversations || []).find((x) => x && String(x.id) === String(entity.id));
        return entityJson('conversation', c || { id: entity.id });
    }
    const rec = (src.files || []).find((x) => x && fileEntityKey(x.workspaceId, x.path) === String(entity.id));
    // 必须过 fileToWire：文件记录在 IndexedDB 里可能是 blob，而 base64 只有 wire 形状才有。
    // 直接把 store 记录喂给 entityJson 会得到一个 base64=null 的空文件
    // —— 那等于把用户的二进制附件悄悄换成空文件（实测就是这样把二进制测挂的）。
    const wire = rec ? await fileToWire(rec) : { id: entity.id, path: '' };
    return entityJson('file', wire);
}

/**
 * 把一份 pack 合并进本机库。**行为一个字都没改**（这一轮只动索引与前置检查）。
 * 导出只是为了让测试台能直接钉住"合并之后本机是什么"这条路径 —— 从前它只能通过
 * reconcileAccount() 间接观察，一旦测试台只想验合并、不想连带动拉取，就没有入口。
 */
/**
 * 摘掉"已经取回正文、却还带着 bodyMissing 标记"的记录上的标记。
 *
 * 为什么需要它：上行侧的判据是"这条记录是不是占位"。标记一旦留下（异常路径、旧版本留下的
 * 数据、测试台手工构造），那条实体就会被**永远挡在上行之外** —— 用户的改动传不上去。
 * 所以每次推送前扫一遍：**正文真的在**（会话有 session、文件有 text/base64）就摘掉标记。
 * 反面（正文不在）绝不动：那是真占位，动它就成了失败模式 B（用空内容覆盖服务器）。
 *
 * 只改**标记本身**，正文一个字都不重写：摘完了它就不是占位记录了，
 * 于是可以走普通写口子（storePut 允许非占位记录）。
 */

/**
 * 摘掉"已经取回正文、却还带着 bodyMissing 标记"的记录上的标记。
 *
 * 为什么需要它：上行侧的判据是"这条记录是不是占位"。标记一旦留下（异常路径、旧版本留下的
 * 数据、测试台手工构造），那条实体就会被**永远挡在上行之外** —— 用户的改动传不上去。
 * 所以每次推送前扫一遍：**正文真的在**（会话有 session、文件有 text/base64）就摘掉标记。
 * 反面（正文不在）绝不动：那是真占位，动它就成了失败模式 B（用空内容覆盖服务器）。
 *
 * 只改**标记本身**，正文一个字都不重写：摘完了它就不是占位记录了，
 * 于是可以走普通写口子（storePut 允许非占位记录）。
 */
export async function dropStalePlaceholderFlags() {
    // 只查"占位表里登记过的那几条"，不再整库 dump。
    // 能带陈旧标记的记录必然在表里（表在写占位时登记、取回正文时摘掉），所以整库扫是白读；
    // 而整库 dump 在 536 MB 的库上会把渲染进程顶到 3 GB（2026-12-06 事故）—— 原来那道
    // "库大就跳过"的 96 MB 闸就是承认这一步会 OOM。现在一次只读一条正文，闸也就不需要了。
    // 清理只是纠偏：读不到某一条就跳过它，不影响正确性（下次写这条时会重新标脏）。
    const p = await import('../src/persist.js');
    const keys = new Set();
    try { (p.placeholderIds ? p.placeholderIds() : []).forEach((k) => keys.add(String(k))); } catch { /* 内存表坏了还有落盘那张 */ }
    try {
        const tbl = p.placeholderDigestTable ? p.placeholderDigestTable() : new Map();
        tbl.forEach((v, k) => keys.add(String(k)));
    } catch { /* 读不出来就只用内存表 */ }
    if (!keys.size) return 0;
    const bodyOf = (kind, rec) => {
        if (kind === 'conversation') return !!(rec && rec.session && typeof rec.session === 'object');
        if (kind === 'workspace') return !!(rec && rec.name != null && rec.name !== '');
        return !!(rec && (typeof rec.text === 'string' || typeof rec.base64 === 'string'));
    };
    // ⚠️ 必须走**裸读**（store.get / wsPath 索引）：`getConversation()` / `getWorkspace()` /
    // `peekWorkspaceFile()` 是正常读取路径，末端挂着 ensureEntityBody —— 拿占位记录的 id 去问它，
    // 它会当场把正文拉下来。那一步本来只为"看这条还带不带标记"，却顺带制造了实体 GET
    // （测试台 ⑧ 立刻抓到：本该 1 个 GET 变 2 个）。
    const readOne = async (kind, id) => {
        if (kind === 'conversation') return p.readConversationRaw_(String(id));
        if (kind === 'workspace') return p.readWorkspaceRaw_(String(id));
        return p.readWorkspaceFileRaw_(String(id));
    };
    const fix = [];
    for (const key of keys) {
        const at = key.indexOf('|');
        if (at <= 0) continue;
        const kind = key.slice(0, at);
        const id = key.slice(at + 1);
        try {
            // eslint-disable-next-line no-await-in-loop
            const rec = await readOne(kind, id);
            if (rec && isPlaceholderRecord(rec) && bodyOf(kind, rec)) fix.push([kind, rec]);
        } catch { /* 这一条读不到就不管它 */ }
    }
    if (!fix.length) return 0;
    let n = 0;
    for (const [kind, rec] of fix) {
        const clean = { ...rec };
        delete clean.bodyMissing;
        delete clean.bodyMissingMeta;
        try {
            // eslint-disable-next-line no-await-in-loop
            await hydratePlaceholderFlag(kind, clean);
            n += 1;
        } catch (e) {
            addLog('按需下载：未能清除条目的占位标记', kind + ' ' + rec.id + '：' + ((e && e.message) || e));
        }
    }
    return n;
}

/** 把一条**已经有正文**的记录写回库（摘标记用）。走普通写路径 —— 它已经不是占位记录了。 */

/** 把一条**已经有正文**的记录写回库（摘标记用）。走普通写路径 —— 它已经不是占位记录了。 */
export async function hydratePlaceholderFlag(kind, rec) {
    const p = await import('../src/persist.js');
    if (typeof p.putHydratedRecord === 'function') return p.putHydratedRecord(kind, rec);
    throw new Error('persist.putHydratedRecord 不可用');
}


