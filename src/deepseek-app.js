/**
 * DeepSeek「全家桶」应用 API 适配层。
 *
 * 覆盖 2026-11-13 开放的六件事：
 *   Search  POST /v1/tools/search   网页搜索（结构化结果，带 summary/content）
 *   Fetch   POST /v1/tools/fetch    单页抓取（返回 Markdown）
 *   OCR     POST /v1/tools/ocr      文档/图片逐页文字识别
 *   ASR     POST /v1/tools/asr      语音转写（16bit PCM WAV 或 Ogg Opus，≤8MiB/120s）
 *   Files   POST /files             文件解析，拿 file_id 供对话引用
 *
 * 为什么这个文件零依赖：它只做"拼请求 + 解响应 + 把错误翻成人话"。
 * 不 import 插件的 state/env，是为了能在 Node 里直接跑真接口自测
 * （probe_ds_module.mjs 就是这么验的），也方便换成别的宿主。
 *
 * 密钥不落在这里：所有函数第一个参数都是 { key }，由调用方从设置里取。
 */

export const DS_BASE = 'https://api.deepseek.com';

const ERRORS = {
    400: '请求未通过校验',
    401: 'DeepSeek API 密钥缺失或无效',
    402: '账号余额不足。确认余额充足后重试。',
    403: '请求被服务端策略拦截',
    404: '未能提取可用内容。链接可能已失效、网站可能限制访问，或页面没有正文。',
    408: '上传或读取超时',
    413: '文件过大',
    429: '并发请求过多，已触发服务端限流',
    500: '服务端发生内部错误',
    503: '服务暂时繁忙',
    504: '下游服务响应超时',
};

function errText(status, body) {
    let detail = '';
    try {
        const j = JSON.parse(body);
        detail = j?.error?.message || j?.message || '';
    } catch { /* 不是 JSON 就只留原文片段 */ }
    if (!detail) detail = String(body || '').replace(/\s+/g, ' ').slice(0, 200);
    return `DeepSeek ${status}：${ERRORS[status] || '未知错误'}${detail ? '（' + detail + '）' : ''}`;
}

function requireKey(key) {
    const k = String(key || '').trim();
    if (!k) throw new Error('缺少 DeepSeek API 密钥。');
    return k;
}

async function readJson(res) {
    const text = await res.text();
    if (!res.ok) throw new Error(errText(res.status, text));
    // OCR 会用换行符保活，那些换行是 JSON 的前导空白，直接 parse 即可
    try { return JSON.parse(text.trim()); } catch {
        throw new Error('服务端返回的内容不是 JSON：' + text.replace(/\s+/g, ' ').slice(0, 160));
    }
}

async function postJson(key, path, body, { signal } = {}) {
    const res = await fetch(DS_BASE + path, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + requireKey(key), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
    });
    return readJson(res);
}

async function postForm(key, path, fields, { signal } = {}) {
    const fd = new FormData();
    // 顺序有意义：Files / OCR 都要求 purpose 在 file 之前
    for (const [k, v] of fields) {
        if (k === 'file') fd.append('file', v.blob, v.name || 'file');
        else fd.append(k, String(v));
    }
    const res = await fetch(DS_BASE + path, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + requireKey(key) },
        body: fd,
        signal,
    });
    return readJson(res);
}

/* ─────────────────────────── Search ─────────────────────────── */

/**
 * 网页搜索。返回 { results: [{title,url,snippet,summary,content,date,authority,...}], via }。
 * need_content=true 时每条的 content 会带上正文（结果会变长，注意别一口气塞进上下文）。
 */
export async function dsSearch(key, { query, count = 8, needContent = false, oriQuestion = '', localization = '', signal } = {}) {
    const q = String(query || '').trim();
    if (!q) throw new Error('缺少搜索词（query）。');
    const body = { query: q, count: Math.min(50, Math.max(1, Math.floor(count))) };
    if (needContent) body.need_content = true;
    if (oriQuestion) body.ori_question = String(oriQuestion).slice(0, 128);
    if (localization) body.localization = localization;
    const j = await postJson(key, '/v1/tools/search', body, { signal });
    const results = Array.isArray(j.results) ? j.results : [];
    return { results, via: 'deepseek-search' };
}

/* ──────────────────────────── Fetch ─────────────────────────── */

/** 抓单个网页，返回 { title, content(Markdown) }。 */
export async function dsFetch(key, { url, signal } = {}) {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) throw new Error('fetch 仅支持 http/https 网址。');
    if (u.length > 8192) throw new Error('网址超过长度上限（8192 字符）。');
    const j = await postJson(key, '/v1/tools/fetch', { url: u }, { signal });
    return { title: String(j.title || ''), content: String(j.content || ''), via: 'deepseek-fetch' };
}

/* ───────────────────────────── OCR ──────────────────────────── */

/**
 * 逐页文字识别。purpose:
 *   text_recognition        只取文字（Word/PPT 无图时直接抽文本）
 *   rich_layout_recognition 逐页识别，保留 <｜ref｜>/<｜box｜> 标记与坐标
 * 返回 { id, pageCount, pages:[{index,text,finishReason}] }。
 */
export async function dsOcr(key, { blob, filename = 'file', purpose = 'text_recognition', signal } = {}) {
    if (!blob) throw new Error('提供要识别的文件。');
    const j = await postForm(key, '/v1/tools/ocr', [
        ['purpose', purpose],
        ['file', { blob, name: filename }],
    ], { signal });
    // 识别失败时状态码已是 200，错误落在 body 里
    if (j?.error) throw new Error('OCR 失败：' + String(j.error.message || '').slice(0, 200));
    const pages = (Array.isArray(j.pages) ? j.pages : []).map((p) => ({
        index: Number(p.index) || 0,
        text: String(p.text || ''),
        finishReason: String(p.finish_reason || ''),
    }));
    return { id: String(j.id || ''), pageCount: Number(j.page_count) || pages.length, pages, via: 'deepseek-ocr' };
}

/* ───────────────────────────── ASR ──────────────────────────── */

/** 语音转写。音频须 16bit PCM WAV 或 Ogg Opus，≤8MiB、≤120s。返回 { text, durationMs }。 */
export async function dsAsr(key, { blob, filename = 'audio.wav', signal } = {}) {
    if (!blob) throw new Error('提供要转写的音频。');
    if (blob.size > 8 * 1024 * 1024) throw new Error('音频大小超过 8MiB。');
    const j = await postForm(key, '/v1/tools/asr', [['file', { blob, name: filename }]], { signal });
    return { text: String(j.text || ''), durationMs: Number(j.duration_ms) || 0, via: 'deepseek-asr' };
}

/* ──────────────────────────── Files ─────────────────────────── */

/**
 * 上传并解析文件，返回 file_id。purpose:
 *   text_recognition / rich_layout_recognition  需解析的 PDF/Office/图片（上传时就解析，按页计费）
 *   user_data                                    txt/md/csv/json/代码/XLSX/EPUB 等（转 Markdown，不计费）
 */
export async function dsUploadFile(key, { blob, filename = 'file', purpose = 'text_recognition', signal } = {}) {
    if (!blob) throw new Error('缺少文件');
    const j = await postForm(key, '/files', [
        ['purpose', purpose],
        ['file', { blob, name: filename }],
    ], { signal });
    return { id: String(j.id || ''), purpose: String(j.purpose || purpose), bytes: Number(j.bytes) || blob.size, via: 'deepseek-files' };
}

/**
 * 用 users 自己的 DeepSeek API 密钥，让官方 deepseek-flash 阅读已上传的 file_id 并回答 question。
 * 当前官方 File Parsing 文档的 Chat Completions 请求形状：
 *   POST https://api.deepseek.com/chat/completions
 *   user.content = [{type:'file', file_id:'file-api-...'}, ..., {type:'text', text: question}]
 * 这是 DeepSeek 专用块，所以只在本函数里发往 api.deepseek.com，绝不注入到当前任意主聊天接口。
 */
export async function dsAskFile(key, { fileIds, question, signal } = {}) {
    const ids = (Array.isArray(fileIds) ? fileIds : []).map((x) => String(x || '').trim()).filter(Boolean);
    if (!ids.length) throw new Error('file_ids 至少需要一个 ds_upload_file 返回的 file_id。');
    const q = String(question == null ? '' : question).trim();
    if (!q) throw new Error('question 不能为空。');
    const j = await postJson(key, '/chat/completions', {
        model: 'deepseek-flash',
        stream: false,
        messages: [{ role: 'user', content: [...ids.map((id) => ({ type: 'file', file_id: id })), { type: 'text', text: q }] }],
    }, { signal });
    const choice = j?.choices?.[0];
    const msg = choice?.message || {};
    const text = typeof msg.content === 'string' ? msg.content : '';
    return { text, model: String(j?.model || 'deepseek-flash'), usage: j?.usage || null, fileIds: ids, finishReason: String(choice?.finish_reason || '') };
}

/** 列出已上传的文件（GET /files）。 */
export async function dsListFiles(key, { signal } = {}) {
    const res = await fetch(DS_BASE + '/files', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + requireKey(key) },
        signal,
    });
    return readJson(res);
}

/* ─────────────────────── 给模型用的工具定义 ─────────────────────── */

export const DS_TOOL_DEFS = {
    ds_search: {
        type: 'function',
        function: {
            name: 'ds_search',
            description: '使用 DeepSeek 搜索引擎搜索网页，返回 title/url/snippet/summary，可选取回正文。支持 site:、-"短语"、lang:、after:/before: 等语法。要搜索本地资料，请用 library_grep。',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: '搜索词，长度为 1~128 字符，可使用搜索语法。' },
                    count: { type: 'integer', description: '返回条数，范围为 1~50，默认 8。' },
                    need_content: { type: 'boolean', description: '是否同时取回正文，默认 false（正文可能较长）。' },
                },
                required: ['query'],
            },
        },
    },
    ds_fetch: {
        type: 'function',
        function: {
            name: 'ds_fetch',
            description: '提取公网网页正文并返回 Markdown。被站点策略拦截时，返回 404 及原因。与 fetch_url 不同：不经酒馆服务器，不使用酒馆的内网守卫，仅返回正文文本。',
            parameters: {
                type: 'object',
                properties: { url: { type: 'string', description: 'http/https 网址' } },
                required: ['url'],
            },
        },
    },
    ds_ocr: {
        type: 'function',
        function: {
            name: 'ds_ocr',
    description: '逐页识别 PDF/Word/PPT/图片中的文字，返回每页文本。',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: '工作区里的文件路径（ws/… 或 library 路径）' },
                    purpose: { type: 'string', description: 'text_recognition（默认，仅提取文字）或 rich_layout_recognition（保留图片和坐标标记）。' },
                },
                required: ['path'],
            },
        },
    },
    ds_upload_file: {
        type: 'function',
        function: {
            name: 'ds_upload_file',
            description: '将 PDF/Office/图片/表格/电子书等上传至 DeepSeek 官方 Files API解析，返回 file_id/purpose/bytes。txt/md/csv/json/代码/表格/EPUB/电子书等用 user_data（上传转Markdown，不计费）；PDF/Office/图片等按页解析计费。只上传并返回元数据，不修改当前聊天请求；要让 DeepSeek 读取已上传文档使用 ds_ask_file。原文件与解析结果不可下载。',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: '工作区里的文件路径' },
                    purpose: { type: 'string', description: 'text_recognition / rich_layout_recognition / user_data' },
                },
                required: ['path'],
            },
        },
    },
    ds_ask_file: {
        type: 'function',
        function: {
            name: 'ds_ask_file',
            description: '让 DeepSeek 官方 deepseek-flash 基于已上传的 file_id 文档内容回答问题。使用本插件配置的 DeepSeek API 密钥，直接请求 api.deepseek.com/chat/completions；不经过当前主聊天接口，不要求当前模型支持file块。输入是要阅读的file_id列表与明确问题；返回模型答复文字及usage。服务端约束：文件先用ds_upload_file(text_recognition或rich_layout_recognition等)上传，单次最多引用20个文档、解析文本合计≤8MiB，超出由服务端400；按模型输入token计费。',
            parameters: {
                type: 'object',
                properties: {
                    file_ids: { type: 'array', items: { type: 'string' }, minItems: 1, description: '必填：一个或多个 ds_upload_file 返回的 file-api-… ID' },
                    question: { type: 'string', description: '必填：要模型基于这些文件回答的问题或任务' },
                },
                required: ['file_ids', 'question'],
            },
        },
    },
    ds_transcribe: {
        type: 'function',
        function: {
            name: 'ds_transcribe',
            description: '将工作区中调用者指定的音频/视频音轨交给DeepSeek官方ASR转写。官方接受16bit PCM WAV（采样率8000/16000/22050/24000/32000/44100/48000）或Ogg Opus；立体声只识别左声道。浏览器只做协议必需的解码与PCM16 WAV编码，默认sample_rate=16000、单声道取左声道，可显式改采样率。start省略=0，duration省略=到结尾；可显式指定片段。官方硬上限120秒/8MiB：超限明确报错并给总时长/剩余/预计字节，不自动截断或降采样。',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: '工作区里的音频或带可解码音轨的视频路径' },
                    start: { type: 'number', description: '可选：片段起点秒数，省略为0' },
                    duration: { type: 'number', description: '可选：片段长度秒数；省略为到音频结尾。显式值必须在剩余时长内，且整段不超过120秒硬上限' },
                    sample_rate: { type: 'integer', enum: [8000, 16000, 22050, 24000, 32000, 44100, 48000], description: '可选：输出WAV采样率，官方支持这7档，默认16000' },
                },
                required: ['path'],
            },
        },
    },
};

/**
 * 结果 → 给模型看的紧凑文本（省 token，同时不丢链接）。
 *
 * 体积闸（实测撑爆过）：DeepSeek 单条 summary 能到 4,402 字，
 * 而开了 need_content 之后单条 content 实测 13,636 / 16,004 字 —— 8 条就是十几万字，
 * 一次搜索就能把整轮上下文吃掉。这里按「每条多少字 / 总共多少字」两级截断，
 * 并且**明确告诉模型截断了**（否则它会以为没写全，反复重搜同一个词）。
 */
const PER_RESULT_CHARS = 1200;
const TOTAL_CHARS = 12000;

export function formatSearchForModel({ results }) {
    if (!results.length) return '未找到匹配的搜索结果。';
    const rows = [];
    let used = 0;
    let dropped = 0;
    for (let i = 0; i < results.length; i += 1) {
        const r = results[i];
        const head = `${i + 1}. ${r.title || '(无标题)'}`;
        const meta = [r.url, r.date ? '时间 ' + r.date : '', r.authority >= 3 ? '权威性高' : ''].filter(Boolean).join(' · ');
        let body = String(r.summary || r.snippet || '').trim();
        if (body.length > PER_RESULT_CHARS) body = body.slice(0, PER_RESULT_CHARS) + '…（本条结果已截断）';
        const block = `${head}\n${meta}${body ? '\n' + body : ''}`;
        if (used + block.length > TOTAL_CHARS && rows.length) {
            dropped = results.length - i;
            break;
        }
        rows.push(block);
        used += block.length;
    }
    return rows.join('\n\n')
        + (dropped ? `\n\n（另有 ${dropped} 条因篇幅未列出。）` : '');
}

export function formatOcrForModel({ pages, pageCount }) {
    if (!pages.length) return 'OCR 未识别到文字。';
    const body = pages.map((p) => `【第 ${p.index + 1} 页】${p.finishReason === 'length' ? '（本页内容已截断）' : ''}\n${p.text}`).join('\n\n');
    return `共 ${pageCount} 页。\n\n${body}`;
}
