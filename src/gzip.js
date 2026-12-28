/**
 * Gzip 工具（插件侧，无依赖）。
 *
 * 为什么需要它：账号备份的实体正文是**未压缩的 JSON**，上传时要再套一层 base64，
 * 体积先膨胀 33%。真机实测最大的一个对话正文 25.25 MB ⇒ 服务端 V8 堆里出现一条
 * 33 MB 的 base64 大字符串，而酒馆的 `/api/files/upload` 就是 `writeFileSyncAtomic(..., 'base64')`
 * —— 它必须整条留在堆里。全量重传时连续几十条这样的请求，堆就满了
 * （崩溃报告 `large_object_space` 占 3.34 GB，见 REPORT_tavern_memory_20261003.md）。
 *
 * 所以正文在**上传前**压缩：服务端契约一个字都不用改（它照样收 base64、照样写盘），
 * 但进堆的字符串小一个数量级。压缩与否**写在文件名里**（`.json` / `.json.gz`），
 * 这样别的设备读的时候知道该不该解压 —— 判据在数据自己身上，不靠调用点顺序。
 *
 * 两条实现路径：
 *   ① 浏览器原生 `CompressionStream('gzip')` —— 首选，实测可用时走它。
 *   ② 内置的**纯 JS 保底实现** —— 原生不可用时走它。它写的是合法的 gzip 流
 *      （deflate "stored" 块，不压缩体积，只加约 0.03% 开销），所以**契约永远成立**：
 *      不存在"这个环境压缩不了所以功能坏掉"的状态。
 *
 * ⚠️ 保底实现**不是压缩器**（体积不会变小），别把它当成"压缩率"的结论。
 *    它的作用是让压缩这条协议在所有环境下都能跑通、都能被测试台钉住。
 */

/** 只有正文超过这个字节数才值得压：太小的 JSON 压完更大，白折腾。 */
export const GZIP_MIN_BYTES = 256 * 1024;

/** 压缩标记。放文件名末尾，形状 `...json.gz`。 */
export const GZIP_SUFFIX = '.gz';

/** 这个环境有没有原生 gzip。判据在能力本身，不在浏览器名字或版本号上。 */
export function canGzip() {
    try {
        return typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
    } catch {
        return false;
    }
}

// ── 反向控制开关（**只有测试台会设置**，生产路径永不设置）────────────────────
// 用途：让"压缩/标记/解压"这三件事各自被拿掉一次，证明测试台断言的是它们真的在起作用，
// 而不是"碰巧内容也对"。全局名带 __ofai 前缀、判据就是"有没有被设成 true"。
function brk(name) {
    try { return globalThis[name] === true; } catch { return false; }
}

/** 文件名是不是"压缩过的正文"。**唯一判据**，所有读侧都走它。 */
export function isGzipName(name) {
    return String(name == null ? '' : name).toLowerCase().endsWith(GZIP_SUFFIX);
}

/** 给文件名打上压缩标记（幂等：已经是 `.gz` 就原样返回）。 */
export function withGzipName(name) {
    const s = String(name == null ? '' : name);
    return isGzipName(s) ? s : s + GZIP_SUFFIX;
}

/** 去掉压缩标记（幂等：没有标记就原样返回）。 */
export function withoutGzipName(name) {
    const s = String(name == null ? '' : name);
    return isGzipName(s) ? s.slice(0, -GZIP_SUFFIX.length) : s;
}

/** 字符串 → UTF-8 字节。 */
export function textToBytes(text) {
    return new TextEncoder().encode(String(text == null ? '' : text));
}

/** UTF-8 字节 → 字符串。 */
export function bytesToText(bytes) {
    return new TextDecoder().decode(bytes);
}

// ── 保底实现：gzip 信封 + deflate "stored" 块 ────────────────────────────────
// 格式依据 RFC 1952（gzip）与 RFC 1951（deflate）。
// deflate 的 stored 块：1 字节 BFINAL/BTYPE(=00) + 2 字节 LEN + 2 字节 ~LEN + 原始字节。

/** 把字节切成 <=65535 的 stored 块，拼成一条 deflate 流。 */
function deflateStored(bytes) {
    const n = bytes.length;
    const blockCount = Math.max(1, Math.ceil(n / 0xffff));
    const out = new Uint8Array(n + blockCount * 5);
    let src = 0;
    let dst = 0;
    for (let i = 0; i < blockCount; i++) {
        const len = Math.min(0xffff, n - src);
        const final = (i === blockCount - 1) ? 1 : 0;
        out[dst++] = final;              // BFINAL + BTYPE=00，且补齐到字节边界
        out[dst++] = len & 0xff;
        out[dst++] = (len >>> 8) & 0xff;
        out[dst++] = (~len) & 0xff;
        out[dst++] = ((~len) >>> 8) & 0xff;
        out.set(bytes.subarray(src, src + len), dst);
        dst += len;
        src += len;
    }
    return out;
}

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[i] = c >>> 0;
    }
    return t;
})();

/** CRC-32（gzip 尾部要它）。 */
export function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

/** 保底 gzip：合法可解，但不缩小体积。 */
function gzipFallback(bytes) {
    const deflated = deflateStored(bytes);
    const out = new Uint8Array(10 + deflated.length + 8);
    out[0] = 0x1f; out[1] = 0x8b; out[2] = 8; out[3] = 0;   // magic、CM=deflate、FLG=0
    out[4] = 0; out[5] = 0; out[6] = 0; out[7] = 0;         // MTIME=0（可复现：同样的输入得到同样的输出）
    out[8] = 0;                                             // XFL=0
    out[9] = 0xff;                                          // OS=unknown
    out.set(deflated, 10);
    const crc = crc32(bytes);
    const len = bytes.length >>> 0;
    out[10 + deflated.length + 0] = crc & 0xff;
    out[10 + deflated.length + 1] = (crc >>> 8) & 0xff;
    out[10 + deflated.length + 2] = (crc >>> 16) & 0xff;
    out[10 + deflated.length + 3] = (crc >>> 24) & 0xff;
    out[10 + deflated.length + 4] = len & 0xff;
    out[10 + deflated.length + 5] = (len >>> 8) & 0xff;
    out[10 + deflated.length + 6] = (len >>> 16) & 0xff;
    out[10 + deflated.length + 7] = (len >>> 24) & 0xff;
    return out;
}

/** 保底 gunzip：只认 stored 块。遇到真正压缩过的流**明确报错**，不返回半截数据。 */
function gunzipFallback(bytes) {
    const b = bytes;
    if (b.length < 18 || b[0] !== 0x1f || b[1] !== 0x8b) {
        throw new Error('输入不是 gzip 流（备用解压仅支持 gzip 封装格式）');
    }
    if (b[2] !== 8) throw new Error('压缩方法不是 deflate（CM=' + b[2] + '）');
    if (b[3] & 0x04) throw new Error('备用解压不支持带 FEXTRA 的 gzip 流');
    const chunks = [];
    let p = 10;
    let total = 0;
    for (;;) {
        if (p + 5 > b.length) throw new Error('deflate 流被截断（第 ' + p + ' 字节）');
        const head = b[p++];
        const final = head & 1;
        const type = (head >>> 1) & 3;
        if (type !== 0) {
            throw new Error('备用解压仅支持 stored 块（BTYPE=' + type + '）——'
                + '该数据流含有压缩块；当前环境支持原生 gzip，但此次使用了备用解压路径');
        }
        const len = b[p] | (b[p + 1] << 8);
        const nlen = b[p + 2] | (b[p + 3] << 8);
        p += 4;
        if (((len ^ 0xffff) & 0xffff) !== nlen) throw new Error('stored 块的 LEN/~LEN 不匹配');
        if (p + len > b.length) throw new Error('stored 块超出数据流长度');
        chunks.push(b.subarray(p, p + len));
        total += len;
        p += len;
        if (final) break;
    }
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    // 尾部 8 字节（CRC-32 + ISIZE）必须一起校验：只有长度对的流才敢交出去。
    if (p + 8 > b.length) throw new Error('gzip 尾部 8 字节缺失（流被截断）');
    const crc = (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
    const isize = (b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24)) >>> 0;
    if (isize !== (total >>> 0)) {
        throw new Error('gzip 数据不完整：预期解出 ' + isize + ' 字节，实际解出 ' + total + ' 字节');
    }
    const got = crc32(out);
    if (got !== crc) throw new Error('gzip CRC-32 校验不匹配（记录值为 ' + crc.toString(16) + '，实际值为 ' + got.toString(16) + '）');
    return out;
}

// ── 原生实现（流式，主线程只做搬运）────────────────────────────────────────

/**
 * 把字节灌进一条 TransformStream，取回结果字节。
 *
 * ⚠️ 写入侧的错误**必须一起收**：输入被截断时 `arrayBuffer()` 会 reject，
 * 而写入侧那条 promise 也会 reject —— 如果只 await 读取侧，写入侧就变成
 * **未处理的 promise 拒绝**，会直接冒到 `unhandledrejection` 上
 * （测试台实测：整个页面被这个错误打崩，而不是被 try/catch 抓住）。
 * 所以这里用 allSettled 把两边都收干净，再抛**读取侧**那个更有信息量的错误
 * （"unexpected end of file" 比写入侧的 TypeError 更能说明发生了什么）。
 */
async function streamThrough(bytes, stream) {
    const writer = stream.writable.getWriter();
    const pump = writer.write(bytes).then(() => writer.close());
    pump.catch(() => {});                       // 先挂一个兜底，绝不让它变成未处理拒绝
    const [readRes, writeRes] = await Promise.allSettled([
        new Response(stream.readable).arrayBuffer(),
        pump,
    ]);
    if (readRes.status === 'fulfilled') return new Uint8Array(readRes.value);
    const cause = readRes.reason;
    if (writeRes.status === 'rejected' && !cause) throw writeRes.reason;
    throw cause || writeRes.reason;
}

// ── 对外：压缩 / 解压 ───────────────────────────────────────────────────────

/**
 * 压缩字节。返回 { bytes, algo } —— algo ∈ 'native' | 'stored'，
 * 让调用方/测试台能如实说出**这一次**走的是哪条路（不许猜）。
 */
export async function gzipBytes(bytes, opts = {}) {
    const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    if (opts.forceFallback === true || brk('__ofaiNoCompress') || !canGzip()) {
        return { bytes: gzipFallback(src), algo: 'stored' };
    }
    const out = await streamThrough(src, new CompressionStream('gzip'));
    return { bytes: out, algo: 'native' };
}

/** 解压 gzip 字节。名字里带 `.gz` 的正文都走它。 */
export async function gunzipBytes(bytes, opts = {}) {
    const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    if (brk('__ofaiNoGunzip')) return src;                  // 反向控制：不按名字解压
    if (opts.forceFallback === true || !canGzip()) {
        return gunzipFallback(src);
    }
    let out;
    try {
        out = await streamThrough(src, new DecompressionStream('gzip'));
    } catch (e) {
        // ⚠️ 原生解压器抛出的可能是**消息为空**的 TypeError（node 实测就是这样）。
        // 直接把它往上扔，用户/日志里只会看到一句空话，等于什么都没说。这里补上人话。
        throw new Error('gzip 解压失败：数据被截断或损坏'
            + '（原始报错：' + describeError(e) + '）');
    }
    verifyGzip(src, out);
    return out;
}

/** 把一个错误说成人话：消息为空时至少给出类型名，绝不留空。 */
function describeError(e) {
    if (!e) return '无';
    const msg = String(e.message || '').trim();
    if (msg) return msg;
    const name = String(e.name || '').trim();
    if (name) return name;
    const cause = e.cause ? String(e.cause.message || e.cause.code || '').trim() : '';
    return cause || String(e);
}

/**
 * 校验 gzip 的信封：头、CRC-32、原始长度。
 *
 * ⚠️ 为什么非做不可（实测）：`DecompressionStream` 遇到**被截断**的流**不一定报错** ——
 * 只要截断点落在块边界上，它就安安静静地把半截正文交出来（测试台实测：截到 40 字节
 * 得到 90000 字节的"正文"，没有抛错）。那比崩溃更危险：用户会拿到一份**少了一半
 * 却看起来正常**的对话，而且没有任何信号。所以这里拿 gzip 尾部的 CRC-32 与 ISIZE
 * 对解出来的字节做校验，对不上就明确报错（宁可这轮同步失败重试，也不许静默丢内容）。
 *
 * 已知不支持：FEXTRA / FNAME / FCOMMENT / FHCRC（我们自己产出的流都是 FLG=0）。
 * 遇到这些标志时**跳过校验而不是误报**，因为流的合法性交给解压器判过的那部分已经成立。
 */
function verifyGzip(src, out) {
    if (src.length < 18 || src[0] !== 0x1f || src[1] !== 0x8b) {
        throw new Error('输入不是有效的 gzip 数据（前两个字节不是 1f 8b）');
    }
    const flg = src[3];
    if (flg & 0xe0) throw new Error('gzip FLG 中有保留位被置位：0x' + flg.toString(16));
    if (flg !== 0) return;      // 有可选字段时不做尾部校验（我们不会产出这种流）
    const n = src.length;
    const crc = (src[n - 8] | (src[n - 7] << 8) | (src[n - 6] << 16) | (src[n - 5] << 24)) >>> 0;
    const isize = (src[n - 4] | (src[n - 3] << 8) | (src[n - 2] << 16) | (src[n - 1] << 24)) >>> 0;
    if (isize !== (out.length >>> 0)) {
        throw new Error('gzip 内容被截断：正文应有 ' + isize + ' 字节，实际解出 ' + out.length + ' 字节');
    }
    const got = crc32(out);
    if (got !== crc) {
        throw new Error('）—— 内容损坏 ' + crc.toString(16) + '，实际 ' + got.toString(16) + '）—— 内容损坏');
    }
}

/**
 * 正文压缩门：超过阈值就压，并给出**应该用的文件名**与**要上传的字节**。
 *
 * ⚠️ 返回的是**原始字节**，不是 base64 串 —— 上传路径自己会做分块 base64 编码
 * （它还要定期让出主线程）。这里如果先编一次，那边就编第二次，成了双重编码。
 *
 * 返回 { body, name, compressed, rawBytes, packedBytes, algo }：
 *   body —— 要上传的字节（压缩时是 gzip 字节，没压时是 UTF-8 字节）
 *   name —— 应该用的文件名（压缩时带 `.gz` 标记）
 */
export async function gzipIfWorthIt(text, name, opts = {}) {
    const body = String(text == null ? '' : text);
    const bytes = textToBytes(body);
    const min = Number.isFinite(opts.minBytes) ? Number(opts.minBytes) : GZIP_MIN_BYTES;
    // 反向控制 `__ofaiNoGzipSuffix`：压了但**名字不带标记** —— 用来证明"标记"这一环
    // 真的在被依赖（拿掉它，对端就会把 gzip 字节当 JSON 解）。
    const mark = (n) => (brk('__ofaiNoGzipSuffix') ? String(n) : withGzipName(n));
    // 反向控制 `__ofaiForceGzipSuffix`：没压却**硬加标记** —— 用来证明"名字是唯一判据"
    // （加了标记就会有人去解压一个明文，必须失败而不是悄悄放过）。
    const forceMark = (n) => (brk('__ofaiForceGzipSuffix') ? withGzipName(n) : String(n));
    if (bytes.length < min) {
        return { body: bytes, name: forceMark(name), compressed: false, rawBytes: bytes.length, packedBytes: bytes.length, algo: 'none' };
    }
    const { bytes: packed, algo } = await gzipBytes(bytes, opts);
    // 压完更大就**不压**：宁可如实用原文，也不要为了"标记成压缩"而让上传变大。
    if (packed.length >= bytes.length) {
        return { body: bytes, name: forceMark(name), compressed: false, rawBytes: bytes.length, packedBytes: bytes.length, algo: 'none' };
    }
    return {
        body: packed,
        name: mark(name),
        compressed: true,
        rawBytes: bytes.length,
        packedBytes: packed.length,
        algo,
    };
}

/**
 * 正文解压门：按**文件名**决定要不要解压。
 *
 * `text` 是服务端返回的**原始响应文本**：压缩过的文件是二进制，`res.text()` 会把它
 * 按 UTF-8 解成乱码字符串 —— 所以这里必须按**字节**取回，不能拿字符串去 atob。
 * 调用方用 fetchEntityBodyBytes() 拿到字节后传进来。
 */
export async function gunzipBytesIfNeeded(bytes, name, opts = {}) {
    const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    if (!isGzipName(name)) {
        /* 名字说"没压"，字节却带着 gzip 魔数 1f 8b —— 说明名字没跟上（现场：
         * 清单里记的是 `.json`，服务器上的真名是 `.json.gz.p0…`，拼回来的字节是整段 gzip）。
         * 只按名字判就会把它当 JSON 解 → `body-not-json`，界面上就是"这条打不开"。
         * 名字仍然是首选判据，魔数只做兜底：明文不会带这两个字节。 */
        if (src.length > 2 && src[0] === 0x1f && src[1] === 0x8b) return gunzipBytes(src, opts);
        return src;
    }
    return gunzipBytes(src, opts);
}

/** 正文解压门的字符串便捷入口（输入已经是**字节**时用 gunzipBytesIfNeeded）。 */
export async function gunzipIfNeeded(text, name, opts = {}) {
    if (!isGzipName(name)) return String(text == null ? '' : text);
    const packed = b64ToBytes(String(text == null ? '' : text));
    return bytesToText(await gunzipBytes(packed, opts));
}

// base64（分块，避免 String.fromCharCode.apply 在几十 MB 上爆栈）
function b64FromBytes(bytes) {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
        parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
}

function b64ToBytes(s) {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

/** 字节 → base64（供上传路径复用）。 */
export function bytesToB64(bytes) {
    return b64FromBytes(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []));
}
