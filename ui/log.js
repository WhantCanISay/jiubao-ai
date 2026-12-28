import { OFAI, toast } from '../src/state.js';
import { $ } from './dom.js';
import { iconEl, iconSvg } from './icons.js';
import { runForConv } from '../src/runs.js';

let metricsRaf = 0;
const emptyMetrics = () => ({ cacheHit: null, tokPerSec: null, contextUsed: null, contextMax: null });

/* ── 底部状态行的归属 ──────────────────────────────────────────────────────
 * 状态行只有一条，但写它的人很多：前台生成每一拍、重试倒计时、等待问卷、
 * 手动压缩、另一台设备的实时镜像、启动恢复……旧实现是一个全局字符串，
 * 谁最后写谁赢：
 *   · 被切到后台的旧轮仍能写前台状态；空闲会话底下一行「生成中…」永远不改；
 *   · 已完成的旧轮 rAF 指标能盖住新轮；
 *   · 压缩/镜像的提示能把正在生成的一整轮进度顶掉，结束后还不还原；
 *   · 重试标签由生成代码写，却只能靠下一轮「就绪」顺手清掉。
 *
 * 现在分成三层，按**当前界面正在看的会话**投影：
 *   1. 活轮：状态与指标都挂在自己 run.uiStatus 上，后台轮照常累计但不画；
 *   2. 该会话上一轮收尾快照：跑完从登记表摘掉后仍能显示它自己的「就绪 + 速率」；
 *   3. ambient：不属于某一轮的全局操作（启动恢复、手动压缩、远端镜像、发送让位）。
 *      前台有活轮时 ambient 写入被忽略，不能抢画；没有活轮时才显示。
 * 正常生成期间不再往状态行写「生成中…」或等待秒数：绿色本身表示在干活，指标直接
 * 显示（没有指标就留空）；重试退避、等确认等需要用户读懂的状态仍照常写文字。
 * 任务用时改在对话末尾的复制按钮旁单独读秒（ui/turn-clock.js），这里不再维护计时器。
 */
const statusSnapshots = new Map();
const ambientStatus = { text: '', color: '#999', metrics: emptyMetrics(), mode: 'neutral' };

function statusColor(color) {
    const raw = String(color == null ? '' : color).trim();
    return ({ info: '#4CAF50', ok: '#4CAF50', warn: '#ff9800', err: '#f44336', error: '#f44336' })[raw] || raw || '#999';
}

/** 正常的“生成中…”占位不再出现在状态行；保留其他具体状态（重试/等确认/失败等）。 */
function statusLabel(text) {
    const s = String(text == null ? '' : text);
    return s === '生成中…' ? '' : s;
}

function visibleStatusId() {
    if (OFAI.viewConversation) return String(OFAI.viewConversation.id || '');
    return String(OFAI.currentConversationId || '');
}

function visibleRun() {
    const id = visibleStatusId();
    return id ? runForConv(id) : null;
}

function visibleRecord() {
    const run = visibleRun();
    if (run && run.uiStatus) return run.uiStatus;
    // 明确的全局通知（手动压缩、发送让位、远端镜像、启动恢复）优先于该会话的上一轮快照；
    // 但轮次自己收尾的「就绪 + 速率」不能被已被清成 neutral 的旧环境状态盖掉。
    if (ambientStatus.mode === 'notice') return ambientStatus;
    const snap = statusSnapshots.get(visibleStatusId());
    if (snap) return snap;
    return ambientStatus;
}

function isProjectedUi(ui) {
    const run = visibleRun();
    if (run) return run.uiStatus === ui;
    return statusSnapshots.get(visibleStatusId()) === ui;
}

/** 一轮（或其中一次模型请求）开始等响应：只切到绿色进行态，不写字、不读等待秒数。 */
export function beginRunWait(run) {
    if (!run || !run.uiStatus) return false;
    const ui = run.uiStatus;
    if (!ui.initialized) { ui.initialized = true; ambientStatus.text = '就绪'; ambientStatus.color = '#999'; ambientStatus.metrics = emptyMetrics(); ambientStatus.mode = 'neutral'; }
    ui.phase = 'waiting';
    ui.waitStartedAt = Date.now();
    ui.text = '';
    ui.color = '#4CAF50';
    ui.updatedAt = Date.now();
    if (run.conversationId) statusSnapshots.set(String(run.conversationId), ui);
    if (isProjectedUi(ui)) paintStatus();
    return visibleRun() === run;
}

/** 一轮自己的状态；不管在不在前台都记到该轮，只有它是当前可见会话时才动 DOM。 */
export function setRunStatus(run, text, color, phase) {
    if (!run || !run.uiStatus) return false;
    const ui = run.uiStatus;
    if (!ui.initialized) { ui.initialized = true; ambientStatus.text = '就绪'; ambientStatus.color = '#999'; ambientStatus.metrics = emptyMetrics(); ambientStatus.mode = 'neutral'; }
    ui.text = statusLabel(text);
    ui.color = statusColor(color);
    if (phase) ui.phase = String(phase);
    ui.updatedAt = Date.now();
    if (run.conversationId) statusSnapshots.set(String(run.conversationId), ui);
    if (isProjectedUi(ui)) paintStatus();
    return isProjectedUi(ui);
}

function scheduleMetricsPaint() {
    if (metricsRaf) return;
    metricsRaf = requestAnimationFrame(() => {
        metricsRaf = 0;
        paintStatus();
    });
}

/** 这一轮的上下文/速率/缓存只写它自己的状态，不串到别的会话或下一轮。 */
export function setRunStatusMetrics(run, partial) {
    if (!run || !run.uiStatus) return false;
    Object.assign(run.uiStatus.metrics, partial || {});
    run.uiStatus.updatedAt = Date.now();
    const projected = isProjectedUi(run.uiStatus);
    if (projected) scheduleMetricsPaint();
    return projected;
}

/** 当前会话的活轮（没有则只写 ambient），供问卷等由前台生成触发的操作使用。 */
export function setVisibleRunStatus(text, color, phase, allowAmbientFallback = true) {
    const run = visibleRun();
    if (run && run.status === 'running' && run.uiStatus) return setRunStatus(run, text, color, phase || 'run');
    return allowAmbientFallback ? setStatus(text, color) : false;
}

/** 切会话/进预览/回到活轮时重新投影；ticker 也跟着当前可见 run 启停。 */
export function syncVisibleStatus() {
    paintStatus();
}

export function pauseStatusTickerForBackground() {
    // 兼容旧调用点：状态行已无等待计时器；任务用时在 turn-clock.js 独立按墙钟校准。
}

export function resumeStatusTickerForBackground() {
    // 同上：不需要恢复旧的状态行 ticker，回到前台时任务用时由自己的 visibility 监听刷新。
}

/**
 * 统一的报错出口：**界面上给一句人话 + 一个能点开的原文，两个都不能省。**
 *
 * 直接写 toast('error', e.message) 会把 ofai_dest_exists、HTTP 500、
 * "Unexpected token } in JSON" 这类原文摊到用户脸上——他既看不懂，也不知道该做什么。
 * 所以各处报错都改走这里：human 是给人看的一句话（说清发生了什么 + 下一步），
 * technical 原样留着，**在界面上就能展开**（以前只写进控制台，等于手机用户没有）。
 *
 * 请求类失败（密钥、额度、限流、断网…）另走 request-errors.js 那条路：它会翻成一句人话，
 * 直接落在轮次末尾并自带「详细」折叠，不再用 toast —— 用户回头还能看到"这一轮为什么没了"。
 */
export function failToast(human, technical) {
    const detail = detailTextOf(technical);
    try { addLog(human, detail || null); } catch { /* 写日志失败不能连累提示本身 */ }
    toast('error', human);
    if (detail) showFailStrip(String(human || '操作失败'), detail);
}

/** 错误对象 → 可读原文（message 在前，栈在后；都有就拼起来，别只留一半）。 */
function detailTextOf(technical) {
    if (technical == null) return '';
    if (typeof technical === 'string') return technical;
    const msg = technical.message || String(technical);
    const stack = technical.stack && String(technical.stack).includes(String(msg))
        ? String(technical.stack) : '';
    return stack ? stack : msg;
}

// 输入框上面那条"上一次失败"的常驻提示：手机上没有控制台，
// 所以原因必须能在这里点开看（弹窗里可复制，用户发给我就能接着查）。
const FAIL_STRIP_ID = 'ofai-fail-strip';

function showFailStrip(human, detail) {
    const sidebar = $('ofai-sidebar');
    if (!sidebar) return;                 // 侧栏没开，至少 toastr 已经提示过了
    let strip = $('ofai-fail-strip');
    if (!strip) {
        strip = document.createElement('div');
        strip.className = 'ofai-fail-strip';
        strip.id = FAIL_STRIP_ID;
        strip.setAttribute('role', 'alert');
        const dot = document.createElement('span');
        dot.className = 'ofai-fail-dot';
        const text = document.createElement('span');
        text.className = 'ofai-fail-text';
        const more = document.createElement('button');
        more.className = 'ofai-fail-more';
        more.type = 'button';
        more.textContent = '详情';
        const close = document.createElement('button');
        close.className = 'ofai-fail-close';
        close.type = 'button';
        close.title = '关闭提示';
        close.textContent = '✕';
        close.onclick = () => strip.remove();
        strip.append(dot, text, more, close);
        // 摆在输入框上面：用户点完东西失败时视线就在这里
        const inputArea = sidebar.querySelector(':scope > .ofai-input-area');
        sidebar.insertBefore(strip, inputArea || null);
    }
    const textEl = strip.querySelector('.ofai-fail-text');
    if (textEl) textEl.textContent = human;
    const moreBtn = strip.querySelector('.ofai-fail-more');
    if (moreBtn) moreBtn.onclick = () => showErrorDetail(human, detail);
}

/**
 * 复制一段纯文本。**必须能在 http 下工作**：酒馆常常跑在
 * http://内网IP:端口，不是安全上下文，`navigator.clipboard` 直接是 undefined；
 * 手机上也一样。所以先试标准 API，再退回那个老但到处都能用的 execCommand。
 */
export function copyPlainText(text) {
    const s = String(text || '');
    if (!s) return false;
    if (navigator.clipboard && globalThis.isSecureContext) {
        try { navigator.clipboard.writeText(s); return true; } catch { /* 落到下面的兜底 */ }
    }
    const ta = document.createElement('textarea');
    ta.value = s;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-2000px;left:0;opacity:0;';
    document.body.appendChild(ta);
    let ok = false;
    try {
        ta.select();
        ta.setSelectionRange(0, s.length);
        ok = document.execCommand('copy');
    } catch { ok = false; }
    ta.remove();
    return ok;
}

/** 复制不动就把原文整段选中，用户长按/按键也能拿走。 */
function selectNode(el) {
    try {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return true;
    } catch { return false; }
}

/**
 * 完整原文弹窗：能滚动、能整段选中、能一键复制。
 * 复用了确认框那套样式壳（.ofai-confirm-modal / -box），但按钮是「复制 / 关闭」。
 */
export function showErrorDetail(title, detail) {
    const existing = $('ofai-error-modal');
    if (existing) existing.remove();
    const modal = document.createElement('div');
    modal.className = 'ofai-confirm-modal';
    modal.id = 'ofai-error-modal';
    const box = document.createElement('div');
    box.className = 'ofai-confirm-box ofai-error-box';
    const head = document.createElement('div');
    head.className = 'ofai-error-title';
    head.textContent = String(title || '失败详情');
    const pre = document.createElement('pre');
    pre.className = 'ofai-error-pre';
    pre.textContent = String(detail || '（暂无更多信息）').slice(0, 8000);
    const btns = document.createElement('div');
    btns.className = 'ofai-confirm-btns';
    const copyBtn = document.createElement('button');
    copyBtn.className = 'ofai-confirm-yes';
    copyBtn.type = 'button';
    copyBtn.textContent = '复制';
    copyBtn.onclick = async () => {
        const text = String(detail || '');
        copyBtn.textContent = copyPlainText(text) ? '已复制' : (selectNode(pre) ? '已选中' : '复制失败');
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
    };
    const closeBtn = document.createElement('button');
    closeBtn.className = 'ofai-confirm-no';
    closeBtn.type = 'button';
    closeBtn.textContent = '关闭';
    closeBtn.onclick = () => modal.remove();
    modal.onclick = (ev) => { if (ev.target === modal) modal.remove(); };
    btns.append(copyBtn, closeBtn);
    box.append(head, pre, btns);
    modal.appendChild(box);
    document.body.appendChild(modal);
}

// 日志条数上限：logEntries 原来没有上限，聊久了会攒到几千条（每条还带 JSON 化的 data），
// 内存一路涨、每次重画面板也更贵。只留最近的，够排障就行。
const MAX_LOG_ENTRIES = 400;
// 面板重画合并到每一帧一次：一次工具调用可能连着写好几条日志，
// 原来每条都同步重建一遍（100 个 DOM 节点），白干好几轮。
let logPaintRaf = 0;
function scheduleLogPanelPaint() {
    // 面板已经不摆了（见 sidebar.js 里那段说明），没有元素就别排队重画 ——
    // 一次工具调用会连着写好几条日志，白排几次 rAF 不如不排。
    if (!document.getElementById('ofai-log-body')) return;
    if (logPaintRaf) return;
    logPaintRaf = requestAnimationFrame(() => {
        logPaintRaf = 0;
        renderLogPanel();
    });
}

export function addLog(msg, data) {
    const time = new Date().toLocaleTimeString();
    const entry = { time, message: msg, data: null };
    if (data !== null && data !== undefined) {
        try {
            entry.data = typeof data === 'object' ? JSON.stringify(data, null, 2) : String(data);
        } catch {
            entry.data = '[无法序列化]';
        }
    }
    OFAI.logEntries.push(entry);
    if (OFAI.logEntries.length > MAX_LOG_ENTRIES) {
        OFAI.logEntries.splice(0, OFAI.logEntries.length - MAX_LOG_ENTRIES);
    }
    console.log('[酒保]', msg, data || '');
    scheduleLogPanelPaint();
}

// 状态行只摆"有数"的项。没有数据的时候原来会写成
// 「状态 · 缓存 — · — · 上下文 —」，手机上一行本来就窄，三个短横线把
// 真正有用的词全挤到看不见的地方去了。缺哪项就整段不出现。
function formatStatusLine() {
    const status = String(OFAI.statusText || '');
    const m = OFAI.statusMetrics || {};
    const parts = status ? [status] : [];

    if (m.cacheHit != null && Number.isFinite(Number(m.cacheHit))) {
        parts.push('缓存 ' + Number(m.cacheHit).toFixed(1) + '%');
    }
    if (m.tokPerSec != null && Number.isFinite(Number(m.tokPerSec))) {
        parts.push('速率 ' + (m.tokExact === true ? '' : '≈ ') + Number(m.tokPerSec).toFixed(1) + ' tok/s');
    }
    const used = m.contextUsed;
    const max = m.contextMax;
    if (used != null && max != null
        && Number.isFinite(Number(used)) && Number.isFinite(Number(max))
        && Number(max) > 0) {
        // provider 真实 prompt_tokens 才不带 ≈；本地分词/估算明确标近似，别让估算冒充账单读数。
        parts.push('上下文 ' + (m.contextExact === true ? '' : '≈ ') + Math.round(Number(used)) + ' / ' + Math.round(Number(max)));
    }
    return parts.join(' · ');
}

export function paintStatus() {
    const rec = visibleRecord();
    OFAI.statusText = rec.text || '';
    OFAI.statusColor = statusColor(rec.color);
    OFAI.statusMetrics = { ...(rec.metrics || emptyMetrics()) };
    const el = $('ofai-status');
    if (el) {
        el.textContent = formatStatusLine();
        el.style.color = OFAI.statusColor || '#999';
    }
}

export function setStatus(text, color) {
    // ambient 提示不能覆盖当前可见会话的活轮。返回值表示这次是否真的落到状态行。
    if (visibleRun()) return false;
    ambientStatus.text = statusLabel(text);
    ambientStatus.color = statusColor(color);
    ambientStatus.mode = 'notice';
    paintStatus();
    return true;
}

export function setStatusMetrics(partial) {
    // 指标也必须归当前可见活轮；外部旧回调（附件变路径、上一轮迟到估算）不能改它的数。
    if (visibleRun()) return false;
    if (ambientStatus.mode !== 'notice' && statusSnapshots.has(visibleStatusId())) return false;
    Object.assign(ambientStatus.metrics, partial || {});
    // 兼容直接读 OFAI.statusMetrics 的调用方：字段立即可见，DOM 仍合并到下一帧只画一次。
    OFAI.statusMetrics = { ...(ambientStatus.metrics || emptyMetrics()) };
    scheduleMetricsPaint();
    return true;
}

export function renderLogPanel() {
    const body = $('ofai-log-body');
    if (!body) return;
    body.innerHTML = '';
    const start = Math.max(0, OFAI.logEntries.length - 100);
    for (let i = start; i < OFAI.logEntries.length; i++) {
        const entry = OFAI.logEntries[i];
        const item = document.createElement('div');
        item.className = 'ofai-log-entry';
        const hdr = document.createElement('div');
        hdr.className = 'ofai-log-entry-hdr';
        const hasData = entry.data !== null;
        hdr.innerHTML = '<span class="time">[' + entry.time + ']</span> <span></span>' + (hasData ? '<span class="toggle">' + iconSvg('chevron-right', 10) + '</span>' : '');
        hdr.querySelector('span:nth-child(2)').textContent = entry.message;
        if (hasData) {
            const detail = document.createElement('div');
            detail.className = 'ofai-log-detail';
            detail.textContent = entry.data;
            hdr.onclick = () => {
                const hidden = detail.style.display !== 'block';
                detail.style.display = hidden ? 'block' : 'none';
                const tg = hdr.querySelector('.toggle');
                if (tg) tg.innerHTML = iconSvg(hidden ? 'chevron-down' : 'chevron-right', 10);
            };
            item.appendChild(hdr);
            item.appendChild(detail);
        } else {
            item.appendChild(hdr);
        }
        body.appendChild(item);
    }
    body.scrollTop = body.scrollHeight;
}
