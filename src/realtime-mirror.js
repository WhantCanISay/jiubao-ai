/**
 * 实时镜像的**接线层**（把 `realtime.js` 接到产品里）。
 *
 * `realtime.js` 只做到"模块"——会探、会订阅、会补齐，但没有任何人调用它，所以产品上没有效果。
 * 这一层负责把它接上，且**只在能做的时候做**：
 *
 *   · 能力门：先探一次（`channelSupport()`）。不是 Luker、或那两条通道不在了 → **什么都不做**，
 *     不报错、不显示、不发请求。这就是"官方主分支上自动降级"的落点（用户口径：
 *     扩展必须同时兼容主分支官方酒馆与 Luker 分支）。
 *   · 发现：页面获得焦点/回到前台时问一次"当前这本聊天有没有正在生成的任务"。
 *     `activeGeneration()` 拿不到时返回 `active: null`（**不知道**），那种情况一律**什么都不做**
 *     —— 绝不把"不知道"当成"没有任务"（那是本项目修过一轮的假结论），也绝不猜。
 *   · 镜像：有任务就订阅帧流，按累积正文显示一行提示：
 *       正在生成的那台设备在跑，这台**只读跟着看**，不往本机库里写任何东西。
 *     切后台就停、回前台带 `after_seq` 一次性补齐（`mirrorWhileVisible` 已经实现了这套）。
 *   · 收尾：拿到终态之后**拉一次账号同步**，让本机真正拿到对方写完的内容。
 *     为什么不直接写本机：写库要走既有的"按 id 合并"那条路（`reconcileAccount`），
 *     在这里自己塞一条进去会绕过墓碑/序号判据，正是"删掉的会复活"那类 bug 的来源。
 *
 * ── 刻意不做的事（诚实标注） ───────────────────────────────────────────────
 * 1. **不判断"输的那台"**（计划 §6 的先到者判据：两台写同一个 claim 文件 + 都读回 + 原子替换）。
 *    那条要两台设备并发写同一个文件，风险高、而且这一层现在还不需要它：
 *    本层只负责"看别人在跑"，不参与"谁赢"。**未做**。
 * 2. **不改酒馆的聊天渲染**。只在扩展自己的状态栏写一行字。往聊天流里插内容属于高风险区
 *    （会扰动用户正在看的那条对话），没有实测过的收益之前不做。
 * 3. 不在"本机自己正在生成"时镜像（那就是自己，没有意义）。
 */
import { getCtx, OFAI } from './state.js';
import { addLog } from '../ui/log.js';
import { setStatus } from '../ui/log.js';
import { channelSupport, activeGeneration, mirrorWhileVisible } from './realtime.js';

/** 每台设备这一份内存状态（不落盘：它是"这次页面加载里发生了什么"）。 */
const RT = {
    wired: false,
    support: null,          // channelSupport() 的结果（每会话探一次）
    probing: null,          // 正在探的 promise（防并发重复探）
    mirror: null,           // { jobId, text, lastSeq, stop() }
    lastDetectAt: 0,
    detects: 0,
    mirrorsStarted: 0,
    lastOutcome: '',        // 'disabled' | 'unsupported' | 'unknown' | 'idle' | 'running' | 'done' | 'error'
    lastError: '',
};

/** 两次发现之间的最小间隔：焦点事件密（点一下窗口就一次），不能每次都发请求。 */
const DETECT_THROTTLE_MS = 5000;

/** 测试台用：看这一层到底做了什么（判据是这些计数，不是界面文案）。 */
export function realtimeStats() {
    return {
        wired: RT.wired,
        isLuker: !!(RT.support && RT.support.isLuker),
        supportState: RT.support
            ? { active: RT.support.active.state, sse: RT.support.sse.state, fork: RT.support.fork }
            : null,
        detects: RT.detects,
        mirrorsStarted: RT.mirrorsStarted,
        mirroring: !!RT.mirror,
        mirroredChars: RT.mirror ? RT.mirror.text.length : 0,
        // 本机忙不忙、判据来自哪一层 —— 用户报的那个假报警全靠这几项定位。
        // 只看界面文案永远分不清"真没排除自己"和"根本没探到任务"。
        tavernScriptLoaded: !!tavernScriptMod,
        selfBusy: tavernBusy(),
        selfBusyBy: {
            plugin: !!OFAI.isGenerating,
            tavernInFlight: !!(tavernScriptMod && typeof tavernScriptMod.isGenerationInFlight === 'function' && (() => { try { return tavernScriptMod.isGenerationInFlight(); } catch { return false; } })()),
            tavernGenerating: !!(tavernScriptMod && typeof tavernScriptMod.isGenerating === 'function' && (() => { try { return tavernScriptMod.isGenerating(); } catch { return false; } })()),
        },
        ownJobIds: Array.from(currentOwnJobIds()),
        lastOutcome: RT.lastOutcome,
        lastError: RT.lastError,
    };
}

/** 测试台用：把镜像句柄与订阅层自己的状态一起交出来（判"订阅没活"还是"接线层没记"）。 */
export function debugMirrorState() {
    if (!RT.mirror) return { mirror: null, sub: null };
    let sub = null;
    try { sub = RT.mirror.state ? RT.mirror.state() : null; } catch (e) { sub = { error: (e && e.message) || String(e) }; }
    return { mirror: { jobId: RT.mirror.jobId, chars: RT.mirror.text.length, lastSeq: RT.mirror.lastSeq }, sub };
}

export function resetRealtimeForTest() {    try { if (RT.mirror) RT.mirror.stop(); } catch { /* ignore */ }
    RT.support = null;
    RT.probing = null;
    RT.mirror = null;
    RT.lastDetectAt = 0;
    RT.detects = 0;
    RT.mirrorsStarted = 0;
    RT.lastOutcome = '';
    RT.lastError = '';
}

/**
 * 探一次能力。**每会话只探一次**（结果缓存在 RT.support 里）；
 * 并发调用共用同一个 promise，不会打出好几个探测请求。
 */
async function ensureSupport(opts = {}) {
    if (RT.support) return RT.support;
    if (RT.probing) return RT.probing;
    RT.probing = (async () => {
        // 标出"现在在探测"。存在的唯一理由是让**测试台**能把"探测请求"与"发现请求"分开：
        // 它们打的是同一个接口，但要模拟的场景不同（探测探"通道在不在"、发现探"这一轮有没有任务"）。
        // 生产里没有任何代码读它。
        if (typeof globalThis.__ofaiRtMarkProbe === 'function') { try { globalThis.__ofaiRtMarkProbe(true); } catch { /* ignore */ } }
        try {
            const s = await channelSupport(opts.channelOpts || {});
            RT.support = s;
            return s;
        } catch (e) {
            // 探测本身抛错 = "不知道"，不是"没有"。记下来，按不支持处理（不发后续请求），
            // 但**如实标注原因**，别让"探测坏了"和"这台确实没有"混成一句话。
            RT.lastError = '探测通道失败：' + ((e && e.message) || String(e));
            RT.support = { ok: false, isLuker: false, fork: '', active: { state: 'unknown' }, sse: { state: 'unknown' }, notes: [RT.lastError] };
            return RT.support;
        } finally {
            if (typeof globalThis.__ofaiRtMarkProbe === 'function') { try { globalThis.__ofaiRtMarkProbe(false); } catch { /* ignore */ } }
            RT.probing = null;
        }
    })();
    return RT.probing;
}

/** 反向控制开关（**只有测试台会设置**，生产路径永不设置）。 */
function brk(name) {
    try { return globalThis[name] === true; } catch { return false; }
}

/** 这一层现在能不能干活（能力门的唯一判据，测试台直接断言它）。 */
function canMirror(support) {
    // 反向控制 `__ofaiRtIgnoreGate`：无视能力门 —— 用来证明"官方主分支上零请求"这条断言
    // 真的在盯能力门，而不是碰巧那两条通道恰好没被请求。
    if (brk('__ofaiRtIgnoreGate')) return true;
    if (!support) return false;
    if (support.isLuker !== true) return false;              // 不是 Luker：官方主分支走降级
    if (support.active.state !== 'yes') return false;         // 发现通道不可用
    if (support.sse.state !== 'yes') return false;            // 订阅通道不可用
    return true;
}

function paint(text, color) {
    try { setStatus(text, color); } catch { /* 状态栏画不出来不影响功能 */ }
}

function stopMirror(reason) {
    if (!RT.mirror) return;
    try { RT.mirror.stop(); } catch { /* ignore */ }
    RT.mirror = null;
    if (reason) addLog('实时镜像结束', reason);
}

/**
 * 发现 + 开始镜像。可被焦点/可见性事件反复调用（内部有节流）。
 * 返回这一次的结论（测试台直接断言它，不用去读界面）。
 */
/**
 * 酒馆那边的"本机正在生成"状态。三个来源合起来看，任一为真就算本机忙：
 *
 *   · `OFAI.isGenerating`      —— 插件自己的生成（generate.js 维护）
 *   · `isGenerationInFlight()` —— 酒馆 `Generate()` 正在跑（含原生发送按钮那条路）
 *   · `isGenerating()`         —— 酒馆自己的生成中标志
 *
 * ⚠️ 只查 `OFAI.isGenerating` **不够**：用户点原生发送按钮生成时，插件的 generate.js
 * 根本不参与，那个标志一直是 false。于是切屏回来触发一次发现，就把**本机自己**正在跑的
 * 任务当成了"另一台设备正在生成"，而用户根本没有第二台设备（用户报的）。
 *
 * ⚠️ 这三个都是 `script.js` 的**模块导出**，不是 `getCtx()` 的属性
 * （实测 getCtx() 里只有 generateTask / stopGeneration / chat 这些，没有它们）。
 * 所以走一次动态 import，拿到之后缓存住；主分支上没有这些导出时永远拿不到，
 * 那就只用 `OFAI.isGenerating` 这一条（等于退回原样，不会更糟）。
 */
let tavernScriptMod = null;
let tavernScriptTried = false;
async function tavernScript() {
    if (tavernScriptTried) return tavernScriptMod;
    tavernScriptTried = true;
    try {
        tavernScriptMod = await import('../../../../script.js');
    } catch {
        try { tavernScriptMod = await import('/script.js'); } catch { tavernScriptMod = null; }
    }
    return tavernScriptMod;
}

function tavernBusy() {
    if (OFAI.isGenerating) return true;
    const m = tavernScriptMod;
    if (!m) return false;   // 还没加载到：这一轮先按"不忙"处理，加载会在 wire 时预热
    try {
        if (typeof m.isGenerationInFlight === 'function' && m.isGenerationInFlight()) return true;
        if (typeof m.isGenerating === 'function' && m.isGenerating()) return true;
    } catch { /* 拿不到就当没忙 */ }
    return false;
}

/**
 * 本机**自己**最近一次生成用的 job id。
 *
 * 为什么要它：`/api/generation/active` 会把这个聊天里**所有**活跃任务都列出来，
 * **包括本机自己刚发起的那一个**（服务端返回的字段只有 id/status/text/last_seq/
 * created_at/updated_at，**没有任何设备标识**，所以服务端帮不上忙，只能前端自己认）。
 *
 * 三个来源，从可靠到兜底：
 *   ① 酒馆的 `getLastLukerGenerationIdForApi()` —— 酒馆自己记的最近一次 job id，最准
 *   ② 酒馆 `chat` 里消息的 `extra.luker_generation_id`
 *   ③ 插件自己的 `OFAI.convHistory` 里同名字段
 *
 * ⚠️ 原来只有 ③。实测 ③ 经常是空的（插件历史为空、或这一轮还没写进历史），
 * 于是排除集恒为空 = 从不排除自己 = 每次都把自己认成别人。
 */
function currentOwnJobIds() {
    const out = new Set();
    // 反向控制 `__ofaiRtNoExcludeSelf`（**只有测试台会设置**，生产永不设置）：
    // 不排除自己的 job id —— 把用户报的那个假报警装回去。
    // 用来证明下面那几条"不许把自己当成别人"的断言真的在盯。
    if (brk('__ofaiRtNoExcludeSelf')) return out;
    // ① 酒馆自己记的最近一次
    try {
        const m = tavernScriptMod;
        if (m && typeof m.getLastLukerGenerationIdForApi === 'function') {
            const id = m.getLastLukerGenerationIdForApi();
            if (id) out.add(String(id));
        }
    } catch { /* 主分支没有这个导出 */ }
    // ② 酒馆 chat（这是真正的聊天记录，比插件自己那份历史可靠）
    try {
        const c = getCtx();
        const chat = Array.isArray(c && c.chat) ? c.chat : [];
        for (let i = chat.length - 1; i >= 0 && out.size < 8; i--) {
            const id = chat[i] && chat[i].extra && chat[i].extra.luker_generation_id;
            if (id) out.add(String(id));
        }
    } catch { /* 读不到就跳过 */ }
    // ③ 插件自己的历史（兜底）
    try {
        const hist = Array.isArray(OFAI.convHistory) ? OFAI.convHistory : [];
        for (let i = hist.length - 1; i >= 0 && out.size < 12; i--) {
            const m = hist[i];
            const id = m && m.extra && m.extra.luker_generation_id;
            if (id) out.add(String(id));
        }
    } catch { /* 读不到就返回现有的 */ }
    return out;
}

export async function detectAndMirror(opts = {}) {
    const now = Number(opts.now) || Date.now();
    if (!opts.force && now - RT.lastDetectAt < DETECT_THROTTLE_MS) {
        return { action: 'throttled', outcome: RT.lastOutcome };
    }
    RT.lastDetectAt = now;
    RT.detects++;

    // 本机自己在生成 → 那是自己，不镜像。
    // ⚠️ 光有这一条**不够**：镜像可能是在"本机还没开始生成"时起来的，之后本机也发起了一轮 ——
    // 那时没人把它停掉，用户就会同时看到"本机在生成"和"别的设备正在生成"两句话（实测踩过）。
    // 所以这里还要**把已经在跑的镜像停掉**。
    // ⚠️ 判据必须是 tavernBusy() 而不是 OFAI.isGenerating：后者只有插件自己的生成会置位，
    // 用户点原生发送按钮时一直是 false，切屏回来就会把自己当成别人（用户报的）。
    if (tavernBusy() && !brk('__ofaiRtSelfMirror')) {
        if (RT.mirror) {
            stopMirror('本机已开始生成，此轮不再使用实时镜像');
            RT.lastOutcome = 'self';
            return { action: 'stopped', outcome: 'self' };
        }
        RT.lastOutcome = 'self';
        return { action: 'skip', outcome: 'self' };
    }
    if (RT.mirror) {
        RT.lastOutcome = 'running';
        return { action: 'already-mirroring', outcome: 'running', jobId: RT.mirror.jobId };
    }

    const support = await ensureSupport(opts);
    if (!canMirror(support)) {
        // 降级：什么都不做、不报错、不显示。这就是官方主分支上的正常路径。
        RT.lastOutcome = support.isLuker ? 'unsupported' : 'disabled';
        return { action: 'none', outcome: RT.lastOutcome, fork: support.fork || '' };
    }

    let found = null;
    try {
        // 把自己这轮的 job id 排除掉 —— 见 currentOwnJobIds() 的说明。
        const own = currentOwnJobIds();
        found = await activeGeneration(Object.assign({}, opts.activeOpts || {}, { excludeJobIds: own }));
    } catch (e) {
        RT.lastError = (e && e.message) || String(e);
        RT.lastOutcome = 'error';
        return { action: 'none', outcome: 'error', error: RT.lastError };
    }
    // ⚠️ `active: null` = **不知道**，不是"没有"。不知道就什么都不做。
    if (!found || found.ok !== true || found.active === null || found.active === undefined) {
        // 反向控制 `__ofaiRtUnknownToIdle`：把"不知道"说成"没有任务"。
        // 这正是本项目反复修过的那类假结论（拿"不知道"冒充一个确定答案），
        // 留着它是为了让上面那句"如实记 unknown"有东西可失败。
        RT.lastOutcome = brk('__ofaiRtUnknownToIdle') ? 'idle' : 'unknown';
        return { action: 'none', outcome: RT.lastOutcome, error: (found && found.error) || '' };
    }
    if (found.active !== true || !found.jobId) {
        RT.lastOutcome = 'idle';
        return { action: 'none', outcome: 'idle' };
    }

    const started = startMirror(found, opts);
    if (started && started.action === 'skip') return started;
    return { action: 'mirroring', outcome: 'running', jobId: found.jobId, chars: (found.text || '').length };
}

function startMirror(found, opts = {}) {
    const jobId = String(found.jobId);
    // 最后一道闸：真正开镜像前再确认一次本机不忙。
    // 从"探到有任务"到"这里"之间隔了一次网络往返，本机完全可能刚点下发送按钮 ——
    // 那时这个任务就是自己的，镜像自己的生成没有意义，还会在状态栏写出
    // "另一台设备正在生成"（用户没有第二台设备，看到的就是假话）。
    if (tavernBusy()) {
        RT.lastOutcome = 'self';
        return { action: 'skip', outcome: 'self', jobId };
    }
    RT.mirrorsStarted++;
    RT.lastOutcome = 'running';
    const rec = {
        jobId,
        text: String(found.text || ''),
        lastSeq: Number(found.lastSeq) || 0,
        stop: null,
        state: null,        // 订阅句柄（镜像自己暴露 state()，接线层把它转出来给测试台看）
        done: false,
    };
    const paintNow = (suffix) => {
        const n = rec.text.length;
        paint('另一台设备正在生成（实时镜像中，' + n + ' 字）' + (suffix || ''), 'info');
    };
    const handle = mirrorWhileVisible(jobId, {
        onStatus: (s) => {
            // `status` 帧带**累积正文**：整段替换，不做追加（追加会把正文越拼越长）。
            if (s && typeof s.text === 'string' && s.text.length >= rec.text.length) rec.text = s.text;
            if (s && s.lastSeq != null) rec.lastSeq = Number(s.lastSeq) || rec.lastSeq;
            paintNow();
        },
        onFrame: (f) => {
            if (f && f.seq != null) rec.lastSeq = Math.max(rec.lastSeq, Number(f.seq) || 0);
        },
        onDone: () => {
            rec.done = true;
            RT.lastOutcome = 'done';
            paint('另一台设备的生成已完成，正在取回内容…', 'info');
            stopMirror('已收到任务结束状态');
            // 收尾：走既有的账号同步把对方写完的内容取回本机（不自己往库里塞）。
            import('./account-sync.js')
                .then((m) => m.reconcileAccount())
                .then(() => { paint('已取回另一台设备生成的内容', 'ok'); })
                .catch((e) => {
                    RT.lastError = (e && e.message) || String(e);
                    paint('另一台设备已完成生成，但未能取回内容：' + RT.lastError, 'err');
                });
        },
        onError: (e) => {
            RT.lastError = (e && (e.message || e.reason)) || String(e);
            RT.lastOutcome = 'error';
            paint('实时镜像出错，另一台设备仍可继续生成', 'err');
            stopMirror('出错');
        },
    }, opts.mirrorOpts || {});
    rec.stop = handle && typeof handle.stop === 'function' ? handle.stop : (typeof handle === 'function' ? handle : null);
    rec.state = handle && typeof handle.state === 'function' ? handle.state : null;
    RT.mirror = rec;
}

/**
 * 装上接线。幂等（`wireAccountSyncFocus` 同一个套路）。
 * 只在扩展启用且账号同步开着的时候才装 —— 关掉备份的用户不该被这套东西打扰。
 */
export function installRealtimeMirror() {
    if (RT.wired) return false;
    RT.wired = true;
    // 预热酒馆那边的生成状态模块：`tavernBusy()` 和 `currentOwnJobIds()` 都指望这一份。
    // 不预热的话，装完接线后的第一次发现（用户切屏回来）恰好是"还没加载到"，
    // 那一次判断就会漏掉"本机正在生成"，正是用户报的那个假报警的时机。
    void tavernScript();
    // 页面获得焦点 / 回到前台时发现一次。与 account-sync 的聚焦拉取挂在同两个事件上
    // （那边拉内容、这边看进度），但**判据与节流各自独立**，不共用状态。
    try {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') void detectAndMirror({});
        });
        window.addEventListener('focus', () => { void detectAndMirror({}); });
    } catch { /* 没有 document/window 的环境（测试台外）忽略 */ }
    return true;
}
