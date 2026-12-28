/**
 * media-tools.js — 工作区媒体原语（v2.5.77，对齐 MCP filesystem read_media_file 的 raw-first 做法）。
 *
 * 主流文件工具只读取原字节和 MIME；不替模型选内容、缩图、重采样或写缓存。本模块照此：
 *   readImageForModel      默认 source：原始字节→data URL；只有显式 format 才 Canvas 转码。
 *   readVideoFrameForModel 取调用者指定的一秒这一帧，只在显式 output_path 时写工作区。
 *   listenAudioForModel    原始 MP3/WAV 在无需切段/转码时直接透传；显式要求时才转 PCM16 WAV。
 * 数值约束只保留语义/规范：max_edge 为正整数，quality 按 Canvas 规范 [0,1]。不设自造的像素上限。
 * 必要的协议转换（如 ASR 只收 WAV/Ogg）及官方硬限制由调用方显式传入并明确报错，不静默截断。
 */
import { citeWsPath, readWorkspaceFile, writeWorkspaceFile } from './persist.js';

export const ASR_SAMPLE_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000];
export const IMAGE_DETAILS = ['auto', 'low', 'high', 'original'];
const IMAGE_MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif', apng: 'image/apng' };
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg|avif|apng)$/i;
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|ogv|mov|mkv|avi)$/i;
const MIME_BY_FORMAT = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };

export function isMediaImage(rec, path) {
    return /^image\//i.test(String(rec?.mime || '')) || IMAGE_EXT_RE.test(String(path || rec?.path || ''));
}
export function isMediaVideo(rec, path) {
    return /^video\//i.test(String(rec?.mime || '')) || VIDEO_EXT_RE.test(String(path || rec?.path || ''));
}
function imageMimeOf(rec, path) {
    const declared = String(rec?.mime || '').toLowerCase();
    if (/^image\//.test(declared)) return declared;
    const ext = String(path || '').split('.').pop().toLowerCase();
    return IMAGE_MIME_BY_EXT[ext] || 'application/octet-stream';
}
async function blobOf(wsId, rawPath) {
    const path = String(rawPath || '').trim();
    if (!path) throw new Error('缺少 path');
    const rec = await readWorkspaceFile(wsId, path);
    if (!rec) throw new Error('工作区文件不存在：' + path);
    let blob = rec.blob || null;
    if (!blob && rec.text != null) blob = new Blob([rec.text], { type: rec.mime || 'text/plain' });
    if (!blob) throw new Error('文件正文不可读取：' + path);
    return { rec, blob, path: citeWsPath(rec.path || path) };
}
function round3(n) { return Math.round(Number(n) * 1000) / 1000; }
function numberOrThrow(v, label) {
    const n = Number(v);
    if (v == null || v === '' || !Number.isFinite(n)) throw new Error(label + ' 必须是有限数字');
    return n;
}
function positiveIntegerOrThrow(v, label) {
    const n = numberOrThrow(v, label);
    if (!Number.isInteger(n) || n < 1) throw new Error(label + ' 必须是正整数（≥1）');
    return n;
}
/** 可选 max_edge：只约束为正整数；不设自造上界，实际画布/内存失败由浏览器报出。 */
function optionalMaxEdge(v) {
    if (v == null || v === '') return null;
    return positiveIntegerOrThrow(v, 'max_edge');
}
function qualityOf(v) {
    if (v == null || v === '') return 0.92;
    const n = numberOrThrow(v, 'quality');
    // MDN HTMLCanvasElement.toBlob：quality 是 0 到 1 的 Number；超出范围 Canvas 会改用默认质量，这里改为明确报错。
    if (n < 0 || n > 1) throw new Error('quality=' + n + ' 超出 Canvas 规范的 [0, 1]');
    return n;
}
function detailOf(v) {
    const s = String(v == null || v === '' ? 'auto' : v).toLowerCase();
    if (!IMAGE_DETAILS.includes(s)) throw new Error('detail 必须是 ' + IMAGE_DETAILS.join(' / '));
    return s;
}
function bytesToBase64(bytes) {
    let s = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return btoa(s);
}
function canvasBlob(canvas, mime, quality) {
    return new Promise((resolve, reject) => {
        try { canvas.toBlob((b) => b ? resolve(b) : reject(new Error('画布没有生成图片')), mime, quality); }
        catch (e) { reject(e); }
    });
}
async function encodeCanvas(canvas, outMime, quality) {
    const blob = await canvasBlob(canvas, outMime, quality);
    // MDN：toBlob 对不支持的 type 会静默回退 PNG。这里必须核对实际结果，不能把 PNG 冒充 WebP/JPEG。
    if (String(blob.type).toLowerCase() !== outMime) throw new Error('当前浏览器未按请求输出 ' + outMime + '，实际返回 ' + (blob.type || '未知类型') + '；未回退冒充，请显式改 format 为 png 或 jpeg');
    return blob;
}

async function decodeStill(blob) {
    if (typeof document === 'undefined') throw new Error('当前环境没有浏览器图片解码器');
    if (typeof createImageBitmap === 'function') {
        try {
            const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
            return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => { try { bitmap.close(); } catch { /* ignore */ } } };
        } catch { /* SVG/个别格式退回 <img> */ }
    }
    const url = URL.createObjectURL(blob);
    try {
        const img = new Image(); img.decoding = 'async'; img.src = url;
        await new Promise((resolve, reject) => {
            if (img.complete && img.naturalWidth) { resolve(); return; }
            img.onload = () => resolve(); img.onerror = () => reject(new Error('浏览器无法解码这张图片'));
        });
        return { source: img, width: img.naturalWidth || 0, height: img.naturalHeight || 0, close: () => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } } };
    } catch (e) { try { URL.revokeObjectURL(url); } catch { /* ignore */ } throw e; }
}

/**
 * 默认 source：直接读原字节→data URL（MCP filesystem read_media_file 的 raw 语义）；不解码、不缩放、不改格式。
 * 显式 format=png/jpeg/webp 才转码；detail 原样交给当前接口，由模型选择，不再固定 auto。
 * 图片只发路径开启时仍可调用，但不读取成 data URL/不附图，只回元数据（模型兼容，不是能力封禁）。
 */
export async function readImageForModel(wsId, rawPath, { allowImage = true, format = 'source', detail = 'auto', maxEdge = null, quality = null } = {}) {
    const fmt = String(format == null || format === '' ? 'source' : format).toLowerCase();
    if (!['source', ...Object.keys(MIME_BY_FORMAT)].includes(fmt)) throw new Error('format 必须是 source / png / jpeg / webp');
    const edge = optionalMaxEdge(maxEdge);
    const q = qualityOf(quality);
    const det = detailOf(detail);
    const { rec, blob, path } = await blobOf(wsId, rawPath);
    const mime = imageMimeOf(rec, path);
    if (!isMediaImage(rec, path)) throw new Error('不是图片文件：' + path + '（' + (mime || '未知类型') + '）');
    const bytes = blob.size;
    if (!allowImage) return { result: JSON.stringify({ path, mime, bytes, delivered: false, reason: 'imageSendPathOnly', requested_format: fmt, detail: det, image: null }, null, 2), mediaParts: [] };
    if (fmt === 'source') {
        const dataUrl = 'data:' + mime + ';base64,' + bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
        const metadata = { path, mime, bytes, delivered: true, detail: det, output: { format: 'source', mime, bytes, transcoded: false, width: null, height: null }, note: '原始文件字节透传；未解码/未缩放/未重新压缩' };
        return { result: JSON.stringify(metadata, null, 2), mediaParts: [{ type: 'image_url', image_url: { url: dataUrl, detail: det } }] };
    }
    let decoded = null;
    try {
        decoded = await decodeStill(blob);
        const { source, width, height } = decoded;
        if (!(width > 0 && height > 0)) throw new Error('图片没有有效宽高');
        const scale = edge == null ? 1 : Math.min(1, edge / Math.max(width, height));
        const outW = Math.max(1, Math.round(width * scale)), outH = Math.max(1, Math.round(height * scale));
        let canvas = document.createElement('canvas'); canvas.width = outW; canvas.height = outH;
        let g = canvas.getContext('2d'); if (!g) throw new Error('浏览器画布不可用');
        g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high'; g.drawImage(source, 0, 0, outW, outH);
        const outMime = MIME_BY_FORMAT[fmt];
        if (fmt === 'jpeg') {
            // 只有显式 jpeg 输出才铺白底（JPEG 本身没有 alpha）；source/png/webp 不偷改透明。
            const flat = document.createElement('canvas'); flat.width = outW; flat.height = outH;
            const fg = flat.getContext('2d'); if (!fg) throw new Error('浏览器画布不可用');
            fg.fillStyle = '#fff'; fg.fillRect(0, 0, outW, outH); fg.drawImage(canvas, 0, 0); canvas = flat;
        }
        const outBlob = await encodeCanvas(canvas, outMime, fmt === 'png' ? undefined : q);
        const dataUrl = 'data:' + outMime + ';base64,' + bytesToBase64(new Uint8Array(await outBlob.arrayBuffer()));
        const metadata = { path, mime, bytes, width, height, delivered: true, detail: det,
            output: { format: fmt, mime: outMime, bytes: outBlob.size, width: outW, height: outH, transcoded: true, resized: scale !== 1, scale, quality: fmt === 'png' ? null : q } };
        return { result: JSON.stringify(metadata, null, 2), mediaParts: [{ type: 'image_url', image_url: { url: dataUrl, detail: det } }] };
    } catch (e) { throw new Error('读取图片失败：' + String((e && e.message) || e)); }
    finally { try { decoded?.close?.(); } catch { /* ignore */ } }
}

function waitMediaEvent(el, okEvents, timeoutMs, label) {
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (err) => { if (done) return; done = true; clearTimeout(timer); for (const ev of okEvents) el.removeEventListener(ev, onOk); el.removeEventListener('error', onErr); if (err) reject(err); else resolve(); };
        const timer = setTimeout(() => finish(new Error(label + '超时')), timeoutMs);
        const onOk = () => finish();
        const onErr = () => finish(new Error(label + '：浏览器不支持该编码或文件已损坏'));
        for (const ev of okEvents) el.addEventListener(ev, onOk);
        el.addEventListener('error', onErr);
    });
}

/**
 * 只取调用者明确指定 time_seconds 的这一帧；不抽多帧、不选时间、不自动落盘。
 * 读取本身无工作区写入；只有显式 output_path 时才把这一帧 JPEG/PNG/WebP 存到该路径。
 * 默认 JPEG质量.92、保留源分辨率；max_edge/format/quality/detail 都由调用者控制。
 */
export async function readVideoFrameForModel(wsId, rawPath, args = {}, { allowImage = true } = {}) {
    if (typeof document === 'undefined') throw new Error('当前环境没有浏览器视频解码器');
    const requested = numberOrThrow(args.time_seconds ?? args.timeSeconds, 'time_seconds');
    const edge = optionalMaxEdge(args.max_edge ?? args.maxEdge);
    const fmt = String(args.format == null || args.format === '' ? 'jpeg' : args.format).toLowerCase();
    if (!Object.hasOwn(MIME_BY_FORMAT, fmt)) throw new Error('format 必须是 jpeg / png / webp');
    const quality = qualityOf(args.jpeg_quality ?? args.quality);
    const detail = detailOf(args.detail);
    const outputPathArg = args.output_path ?? args.outputPath;
    let outputPath = null;
    if (outputPathArg != null) {
        if (typeof outputPathArg !== 'string' || !outputPathArg.trim()) throw new Error('output_path 必须是非空工作区相对路径字符串；省略它就不会写任何文件');
        outputPath = outputPathArg.trim();
    }
    const { rec, blob, path } = await blobOf(wsId, rawPath);
    const mime = String(rec.mime || blob.type || '').toLowerCase();
    if (!isMediaVideo(rec, path)) throw new Error('不是视频文件：' + path + '（' + (mime || '未知类型') + '）');
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true; video.preload = 'auto'; video.controls = false;
    video.setAttribute('playsinline', ''); video.setAttribute('aria-hidden', 'true');
    video.style.cssText = 'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    (document.body || document.documentElement).appendChild(video);
    try {
        video.src = url;
        await waitMediaEvent(video, ['loadedmetadata'], 20000, '读取视频元数据');
        const duration = Number(video.duration), srcW = Number(video.videoWidth) || 0, srcH = Number(video.videoHeight) || 0;
        if (!Number.isFinite(duration) || duration <= 0 || !(srcW > 0 && srcH > 0)) throw new Error('视频没有可用的时长或画面信息');
        if (requested < 0 || requested >= duration) throw new Error('time_seconds=' + requested + ' 超出视频时间范围 [0, ' + duration + ')；本工具不会替调用者夹到边界或选别的帧');
        const scale = edge == null ? 1 : Math.min(1, edge / Math.max(srcW, srcH));
        const outW = Math.max(1, Math.round(srcW * scale)), outH = Math.max(1, Math.round(srcH * scale));
        const canvas = document.createElement('canvas'); canvas.width = outW; canvas.height = outH;
        const g = canvas.getContext('2d'); if (!g) throw new Error('浏览器画布不可用');
        g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
        if (Math.abs((Number(video.currentTime) || 0) - requested) > 0.0005) {
            const seeked = waitMediaEvent(video, ['seeked'], 20000, '视频跳转到 ' + requested + ' 秒'); video.currentTime = requested; await seeked;
        } else if (video.readyState < 2) await waitMediaEvent(video, ['loadeddata', 'canplay'], 20000, '读取视频首帧');
        const decodedTime = Number(video.currentTime);
        let frameCallback = false;
        if (typeof video.requestVideoFrameCallback === 'function') {
            frameCallback = await new Promise((resolve) => {
                let done = false, id = 0, timer = 0;
                const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
                try { id = video.requestVideoFrameCallback(() => finish(true)); } catch { finish(false); return; }
                timer = setTimeout(() => { try { video.cancelVideoFrameCallback?.(id); } catch { /* ignore */ } finish(false); }, 600);
            });
        }
        g.drawImage(video, 0, 0, outW, outH);
        const outMime = MIME_BY_FORMAT[fmt];
        const outBlob = await encodeCanvas(canvas, outMime, fmt === 'png' ? undefined : quality);
        let savedPath = null;
        if (outputPath) {
            const wr = await writeWorkspaceFile(wsId, outputPath, outBlob, outMime);
            savedPath = citeWsPath(wr?.path || outputPath);
        }
        const metadata = { path, mime: mime || 'video/*', bytes: blob.size, duration: round3(duration), width: srcW, height: srcH,
            requested_time_seconds: requested, decoded_time_seconds: round3(decodedTime), frame_wait_callback: frameCallback,
            frame: { time_seconds: round3(decodedTime), mime: outMime, format: fmt, width: outW, height: outH, bytes: outBlob.size, resized: scale !== 1, scale, quality: fmt === 'png' ? null : quality },
            saved: !!savedPath, saved_path: savedPath, imagesDelivered: allowImage ? 1 : 0, ...(allowImage ? {} : { imagesWithheld: true, reason: 'imageSendPathOnly' }) };
        const parts = allowImage ? [{ type: 'image_url', image_url: { url: 'data:' + outMime + ';base64,' + bytesToBase64(new Uint8Array(await outBlob.arrayBuffer())), detail } }] : [];
        return { result: JSON.stringify(metadata, null, 2), mediaParts: parts };
    } catch (e) { throw new Error('读取视频帧失败：' + String((e && e.message) || e)); }
    finally { try { video.pause(); video.removeAttribute('src'); video.load(); video.remove(); } catch { /* ignore */ } try { URL.revokeObjectURL(url); } catch { /* ignore */ } }
}

async function decodeAudioBlob(blob) {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    const OAC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!AC && !OAC) throw new Error('当前环境没有音频解码器');
    const ac = AC ? new AC() : new OAC(1, 1, 48000);
    try {
        const ab = await blob.arrayBuffer();
        const decoded = await new Promise((resolve, reject) => {
            let settled = false;
            const ok = (b) => { if (!settled) { settled = true; resolve(b); } };
            const bad = (e) => { if (!settled) { settled = true; reject(e || new Error('浏览器无法解码音频')); } };
            try { const p = ac.decodeAudioData(ab.slice(0), ok, bad); if (p && typeof p.then === 'function') p.then(ok, bad); } catch (e) { bad(e); }
        });
        if (!decoded || !(decoded.duration > 0)) throw new Error('音频没有有效时长');
        return decoded;
    } finally { try { if (typeof ac.close === 'function') await ac.close(); } catch { /* ignore */ } }
}
function pcm16Wav(channels, sampleRate) {
    const ch = channels.length, frames = channels[0].length, dataBytes = frames * ch * 2;
    const buf = new ArrayBuffer(44 + dataBytes), dv = new DataView(buf);
    const str = (off, s) => { for (let i = 0; i < s.length; i += 1) dv.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + dataBytes, true); str(8, 'WAVE'); str(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, ch, true);
    dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * ch * 2, true); dv.setUint16(32, ch * 2, true); dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, dataBytes, true);
    let off = 44;
    for (let i = 0; i < frames; i += 1) for (let c = 0; c < ch; c += 1) {
        const v = Math.max(-1, Math.min(1, Number(channels[c][i]) || 0));
        dv.setInt16(off, v < 0 ? Math.round(v * 32768) : Math.round(v * 32767), true); off += 2;
    }
    return new Blob([buf], { type: 'audio/wav' });
}

/**
 * 把明确的 [start,start+duration) 解码/重采样为16bit PCM WAV。duration省略=剩余整段；不默认截取。
 * sampleRate/channels为编码参数（默认16kHz单声道是工具默认，不是Chat协议要求）；单声道取左声道，
 * 避免浏览器把立体声平均混合成服务端听不懂的内容。超调用方maxDuration/maxBytes抛明确错误，不截断。
 */
export async function prepareSpeechAudio(blob, { start = 0, duration, maxDuration = Infinity, maxBytes = Infinity, sampleRate = 16000, channels = 1 } = {}) {
    const begin = start == null || start === '' ? 0 : numberOrThrow(start, 'start');
    if (begin < 0) throw new Error('start=' + begin + ' 不能为负数');
    let requested = null;
    if (duration != null) { requested = numberOrThrow(duration, 'duration'); if (!(requested > 0)) throw new Error('duration=' + requested + ' 必须大于 0'); }
    const rate = positiveIntegerOrThrow(sampleRate, 'sample_rate');
    if (![1, 2].includes(Number(channels))) throw new Error('channels 只支持 1（左声道/单声道）或 2（立体声）');
    const decoded = await decodeAudioBlob(blob);
    const total = decoded.duration;
    if (begin >= total) throw new Error('start=' + begin + ' 超出音频总时长 ' + round3(total) + ' 秒');
    const remaining = total - begin;
    if (requested != null && requested > remaining + 0.001) throw new Error('duration=' + requested + ' 超过从 start=' + begin + ' 起的剩余时长 ' + round3(remaining) + ' 秒；未自动夹取');
    const actual = requested == null ? remaining : requested;
    if (actual > maxDuration + 0.0001) {
        const err = new Error('请求片段 ' + round3(actual) + ' 秒超过单次硬上限 ' + maxDuration + ' 秒（总时长 ' + round3(total) + ' 秒，start=' + begin + '，剩余 ' + round3(remaining) + ' 秒）；未自动截断，请明确分段');
        err.code = 'OFAI_AUDIO_RANGE'; throw err;
    }
    const frames = Math.max(1, Math.ceil(actual * rate)), bytes = 44 + frames * Number(channels) * 2;
    if (bytes > maxBytes) {
        const err = new Error('按 sample_rate=' + rate + '、channels=' + channels + ' 编码的 WAV 将占 ' + bytes + ' 字节，超过单次硬上限 ' + maxBytes + ' 字节（总时长 ' + round3(total) + ' 秒，start=' + begin + '，请求 ' + round3(actual) + ' 秒）；未自动降采样或截短');
        err.code = 'OFAI_AUDIO_BYTES'; throw err;
    }
    const OAC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!OAC) throw new Error('当前环境没有离线音频重采样器');
    let off;
    try { off = new OAC(Number(channels), frames, rate); } catch (e) { throw new Error('浏览器 OfflineAudioContext 不接受 sample_rate=' + rate + ' / channels=' + channels + '：' + String(e?.message || e)); }
    const src = off.createBufferSource(); src.buffer = decoded;
    if (Number(channels) === 1 && decoded.numberOfChannels > 1) {
        // WebAudio默认把立体声平均下混；DeepSeek ASR只识别左声道，这里明确取left=channel0，和官方语义一致。
        const splitter = off.createChannelSplitter(decoded.numberOfChannels); src.connect(splitter); splitter.connect(off.destination, 0, 0);
    } else src.connect(off.destination);
    src.start(0, begin, actual);
    const rendered = await off.startRendering();
    const arrays = []; for (let c = 0; c < rendered.numberOfChannels; c += 1) arrays.push(rendered.getChannelData(c));
    const wav = pcm16Wav(arrays, rate);
    return { blob: wav, mime: 'audio/wav', sampleRate: rate, channels: Number(channels), duration: round3(actual), totalDuration: round3(total), start: round3(begin), end: round3(begin + actual) };
}

function sniffChatAudio(bytes) {
    if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) return 'wav';
    if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'mp3';
    if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
    return null;
}

/**
 * 给Chat Completions原生input_audio（官方格式只收wav/mp3）。原始MP3/PCM WAV且无需切段/重采样时原字节直传；
 * 仅当源不是wav/mp3、要切段、或显式指定sample_rate/channels时解码转成PCM16 WAV。默认16k/mono是工具默认，可覆盖。
 */
export async function listenAudioForModel(wsId, rawPath, args = {}) {
    const { rec, blob, path } = await blobOf(wsId, rawPath);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const start = args.start == null || args.start === '' ? 0 : numberOrThrow(args.start, 'start');
    if (start < 0) throw new Error('start=' + start + ' 不能为负数');
    let requested = null;
    if (args.duration != null) { requested = numberOrThrow(args.duration, 'duration'); if (!(requested > 0)) throw new Error('duration=' + requested + ' 必须大于 0'); }
    const forcedRate = args.sample_rate != null && args.sample_rate !== '';
    const forcedChannels = args.channels != null && args.channels !== '';
    if (forcedRate) positiveIntegerOrThrow(args.sample_rate, 'sample_rate');
    if (forcedChannels && ![1, 2, '1', '2'].includes(args.channels)) throw new Error('channels 只支持 1 或 2');
    const sniffed = sniffChatAudio(bytes);
    const b64raw = () => bytesToBase64(bytes);
    if (sniffed && start === 0 && requested == null && !forcedRate && !forcedChannels) {
        const metadata = { path, mime: rec.mime || blob.type || '', bytes: blob.size, format: sniffed, start: 0, duration: null, totalDuration: null, sampleRate: null, channels: null, transcoded: false, delivered: true };
        return { result: JSON.stringify(metadata, null, 2), mediaParts: [{ type: 'input_audio', input_audio: { data: b64raw(), format: sniffed } }] };
    }
    let prepared;
    try { prepared = await prepareSpeechAudio(blob, { start, duration: requested, sampleRate: forcedRate ? Number(args.sample_rate) : 16000, channels: forcedChannels ? Number(args.channels) : 1 }); }
    catch (e) { throw new Error('读取音频失败：' + String((e && e.message) || e) + '（需要浏览器可解码的音频文件，或带可解码音轨的视频）'); }
    const b64 = bytesToBase64(new Uint8Array(await prepared.blob.arrayBuffer()));
    const metadata = { path, mime: rec.mime || blob.type || '', bytes: blob.size, format: 'wav', start: prepared.start, end: prepared.end, duration: prepared.duration, totalDuration: prepared.totalDuration, sampleRate: prepared.sampleRate, channels: prepared.channels, transcoded: true, delivered: true };
    return { result: JSON.stringify(metadata, null, 2), mediaParts: [{ type: 'input_audio', input_audio: { data: b64, format: 'wav' } }] };
}
