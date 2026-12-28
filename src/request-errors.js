/**
 * 请求失败时给人看的那一版。
 *
 * 参考的是一套成熟做法（DeepSeek harness，`dsh-llm-deepseek` 的 `providerError` + `dsh-client-ui-chat`
 * 的 `failureMessage`）：**错误先按类型归一，再翻译成人话，最后才轮到技术细节**。
 * 它那边的类型是 AUTH / QUOTA / RATE_LIMIT / CONTEXT_WINDOW_EXCEEDED / INVALID_REQUEST / SERVER /
 * HTTP_<状态码>；界面上只显示一句"本轮运行失败"加一句人能看懂的解释，原状态码做一个小角标，
 * 原始报文折叠在里面。这样同一件事在不同提供方下说的话是一样的，用户不会因为换了接口就看到
 * 一句英文栈或者一串 JSON。
 *
 * 这里的差别只有一处：文案是贴着酒馆这边的说法写的（密钥、预设、上下文、代理），
 * 但结构照搬——code 给角标，message 给人看，detail 给排障，retryable 决定要不要自动重试。
 */

/** 自动重试的节奏。与 harness 同一套：指数退避 + 抖动，有上限，不无限重试。 */
export const RETRY_POLICY = {
    /** 最多重试几次（不含首次）。 */
    max: 3,
    /** 第一次等待；之后翻倍。 */
    baseMs: 900,
    /** 单次等待上限。 */
    capMs: 12000,
    /** 抖动比例：把同时涌上来的请求错开，避免"一起重试一起再失败"。 */
    jitter: 0.25,
};

/** 值得重试的类型。其余都是"再试也一样"，重试只会让人多等。 */
const RETRYABLE = new Set(['RATE_LIMIT', 'SERVER', 'NETWORK', 'TIMEOUT']);

/**
 * 每种失败一句人话。**不写技术原文**，原文进 detail。
 *
 * 口径：
 *   · 一句说完：先说发生了什么（哪个环节不对），再说下一步做什么。
 *   · 结构固定为「事实句 + 动作句」：前半句说清哪个环节失败（用术语，不改写成大白话），
 *     后半句给出用户能点到的具体位置或按钮（「模型与 API」「立即同步」「详情」）。
 *   · 不写"建议…后重试"：它只表示"我也没办法"。也不写"换一个""再发"这种省掉宾语的短句 ——
 *     省掉的正是用户需要的那半句（在哪换、发指什么）。
 *   · 主语省略（"服务端在限流"，不写"服务那边在给你限流"），不堆语气词，不道歉。
 */
const COPY = {
    AUTH: '密钥无效或权限不足。在「模型与 API」更换为有权限的密钥后重试。',
    QUOTA: '账户额度已用尽。更换为有可用额度的密钥，或等额度恢复后重试。',
    RATE_LIMIT: '模型服务已限流。稍后重新发送消息。',
    CONTEXT_WINDOW_EXCEEDED: '内容超出模型的上下文窗口。减少引用内容或压缩前文后重试。',
    INVALID_REQUEST: '服务端未接受请求格式。检查「模型与 API」中的预设和工具参数后重试。',
    SERVER: '模型服务端发生错误。稍后重试。',
    NETWORK: '连接模型服务失败。检查网络和代理设置后重试。',
    TIMEOUT: '模型响应超时，本轮已中止。重新发送。',
    EMPTY_RESPONSE: '模型返回的内容为空。重新发送。',
};

/** 取错误对象的文本（含 cause 链，fetch 失败时真正的原因常在 cause 里）。 */
function textOf(err) {
    const parts = [];
    let cur = err;
    for (let depth = 0; cur && depth < 4; depth++) {
        parts.push(String(cur.message || cur.code || ''));
        cur = cur.cause;
    }
    return parts.join(' ').trim();
}

function statusOf(err) {
    const own = Number(err && err.status);
    if (Number.isFinite(own) && own > 0) return own;
    const m = /HTTP\s+(\d{3})/i.exec(textOf(err));
    return m ? Number(m[1]) : 0;
}

function isQuotaText(text) {
    return /quota|insufficient|balance|额度|余额|用量已尽|exceeded your current quota/i.test(text);
}

function isContextText(text) {
    return /context[ _-]?length|context[ _-]?window|maximum context|too many tokens|token limit|上下文.*(超|长)/i.test(text);
}

/**
 * 把一个异常翻译成 { code, title, message, detail, retryable }。
 * 叫停（AbortError / 已停止）不算失败，返回 null —— 那一轮由"已停止"自己交代。
 */
export function classifyRequestError(err) {
    if (!err) return null;
    const name = String(err.name || '');
    const text = textOf(err);
    if (name === 'AbortError' || err.ofaiStopped === true || /^已停止$/.test(text)) return null;

    const status = statusOf(err);
    let code = '';
    if (err.code === 'STREAM_INTERRUPTED') code = 'NETWORK';
    else if (status === 401 || status === 403) code = 'AUTH';
    else if (status === 402 || isQuotaText(text)) code = 'QUOTA';
    else if (status === 429) code = 'RATE_LIMIT';
    else if (isContextText(text)) code = 'CONTEXT_WINDOW_EXCEEDED';
    else if (status === 400 || status === 413 || status === 422) code = 'INVALID_REQUEST';
    else if (status >= 500) code = 'SERVER';
    else if (status) code = 'HTTP_' + status;
    else if (err.ofaiFailure && err.ofaiFailure.code) code = err.ofaiFailure.code;
    else if (/timeout|timed out|ETIMEDOUT|超时/i.test(text)) code = 'TIMEOUT';
    else if (/failed to fetch|networkerror|net::|ENOTFOUND|ECONNREFUSED|ECONNRESET|离线|offline/i.test(text)) code = 'NETWORK';
    else if (/empty response|空内容/i.test(text)) code = 'EMPTY_RESPONSE';
    else code = 'SERVER';

    const retryable = RETRYABLE.has(code) || /^HTTP_5\d\d$/.test(code);
    const copy = COPY[code];
    const detail = text || '';
    return {
        code,
        title: '本轮运行失败',
        message: copy || (status ? '模型服务返回 HTTP ' + status + '。稍后重试。' : '本轮未完成。重新发送；如果仍然失败，可展开「详情」查看原因。'),
        detail,
        status,
        retryable,
        retryAfterMs: retryAfterOf(err),
    };
}

/**
 * 只有调用方主动 abort 的控制器才代表「用户叫停」。
 * 浏览器/网络层自己抛出的 AbortError（代理断流、手机切网、页面取消请求等）名称一样，
 * 但我们的 AbortSignal 并未 aborted：那不是停止，而是连接在响应完成前中断。
 * 把这种错误归一成可重试的 STREAM_INTERRUPTED，交给既有重试/失败界面，不能写成「已停止」。
 */
export function normalizeUnexpectedAbort(err) {
    if (!err) return err;
    const name = String(err.name || '');
    const code = String(err.code || '');
    if (name !== 'AbortError' && code !== 'ABORT_ERR') return err;
    const wrapped = new Error('模型连接的响应流在完成前中断。');
    wrapped.name = 'StreamInterruptedError';
    wrapped.code = 'STREAM_INTERRUPTED';
    wrapped.cause = err;
    if (err.status != null) wrapped.status = err.status;
    return wrapped;
}

/**
 * 服务端说"等多久再来"时就用它（`Retry-After`，秒数或 HTTP 日期两种写法都认）。
 * 比我们自己算的退避准 —— 限流窗口是它定的。
 */
export function retryAfterOf(err) {
    const explicit = Number(err && err.retryAfterMs);
    if (Number.isFinite(explicit) && explicit > 0) return Math.min(explicit, RETRY_POLICY.capMs);
    const raw = err && err.retryAfter;
    if (raw == null) return 0;
    const s = String(raw).trim();
    let ms = 0;
    if (/^\d+(\.\d+)?$/.test(s)) ms = Number(s) * 1000;
    else {
        const at = Date.parse(s);
        if (Number.isFinite(at)) ms = at - Date.now();
    }
    if (!Number.isFinite(ms) || ms <= 0) return 0;
    return Math.min(ms, RETRY_POLICY.capMs);
}

/** 第 n 次重试前等多久：指数退避 + 抖动，封顶。 */
export function backoffMs(retry, random = Math.random) {
    const exponent = Math.min(Math.max(0, retry - 1), 16);
    const base = Math.min(RETRY_POLICY.baseMs * 2 ** exponent, RETRY_POLICY.capMs);
    const jitter = 1 - RETRY_POLICY.jitter + 2 * RETRY_POLICY.jitter * random();
    return Math.max(0, Math.min(base * jitter, RETRY_POLICY.capMs));
}
