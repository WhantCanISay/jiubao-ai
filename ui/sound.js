/**
 * AI 停止干活时的提示音。
 *
 * 规格来自用户给的参考（不使用音频文件、采样、MIDI 或第三方素材）：
 *   · 第一声 A5 = 880 Hz，从 0 秒开始，持续约 0.32 秒；
 *   · 第二声 E6 = 1318.51 Hz，延迟 0.12 秒进入，持续约 0.5 秒；
 *   · 两声都是正弦波，各自 15ms 指数起音到峰值增益 0.14，随后指数衰减到接近静音；
 *   · 浏览器 Web Audio 的 OscillatorNode → GainNode → destination 实时合成。
 *
 * 只在“确实不再自动干活、需要用户注意”的状态上响：
 *   · 所有主对话运行轮都结束（正常完成、失败、被停止都算，全局 isGenerating 真→假）；
 *   · AI 新提出一组必须由用户回答的问题（pendingAsk 出现新的 id）；
 *   · AI 挂起等待用户确认写入（runs.js 的标记等待确认由假变真）。
 * 内部子 Agent 的成功不单独响：它只是 AI 工作过程中的一步，主轮最终收尾或转去
 * 等用户时再统一提示；连续状态变化在同一微任务内合为一次，避免替换问卷时连响。
 */
import { OFAI } from '../src/state.js';

export const CHIME_SPEC = Object.freeze({
    voices: Object.freeze([
        Object.freeze({ name: 'A5', frequency: 880, offset: 0, duration: 0.32 }),
        Object.freeze({ name: 'E6', frequency: 1318.51, offset: 0.12, duration: 0.5 }),
    ]),
    type: 'sine',
    attack: 0.015,
    peak: 0.14,
    floor: 0.0001,
});

/**
 * 蓝牙/无线耳机从“只有零电平的休眠输出”醒过来需要时间。若一拿到 running 就立刻从
 * currentTime+30ms 起播，设备冷启动吞掉的前一两百毫秒正好是第一声的起音。
 * 常见耳机唤醒会吞掉约 300–500ms，部分桌面蓝牙栈更久。这里不改两声旋律本身，
 * 只在它前面加 800ms 的极低电平预热，让输出管线先真正有信号可传；预热后第一声 A5
 * 才按原规格从自己的 0 秒起播。纯数字静音不能保证唤醒省电的蓝牙链路，
 * 所以预热是一段约 -74dBFS 的确定性微弱噪声，低于正常听阈，不是可听见的第三声。
 */
export const OUTPUT_WARMUP_MS = 800;
export const WAKE_GAIN = 0.0002;
/** 试听按钮保持“播放中”的总反馈：800ms 预热 + 最迟 620ms 的尾音，另留少量余量。 */
export const PREVIEW_FEEDBACK_MS = 1600;

let ctx = null;
let wakeBuffer = null;
let wakeBufferCtx = null;
let installed = false;
let wasBusy = false;
let lastAskId = null;
let evaluationQueued = false;
let confirmationSignal = false;
const activeVoices = new Set();

/** 用户在设置里关掉后，新事件不响；试听按钮是显式 force，不受开关拦截。 */
export function notificationSoundEnabled() {
    return OFAI.settings.completionSoundEnabled !== false;
}

function audioContextCtor() {
    return (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) || null;
}

function ensureContext() {
    if (ctx && ctx.state !== 'closed') return ctx;
    const Ctor = audioContextCtor();
    if (!Ctor) return null;
    wakeBuffer = null;
    wakeBufferCtx = null;
    try { ctx = new Ctor(); } catch { ctx = null; }
    return ctx;
}

function wakeBufferFor(audio) {
    if (wakeBuffer && wakeBufferCtx === audio) return wakeBuffer;
    if (!audio || typeof audio.createBuffer !== 'function') return null;
    const rate = Math.max(8000, Number(audio.sampleRate) || 48000);
    try {
        const frames = Math.max(1, Math.round(rate * 0.05));
        const buf = audio.createBuffer(1, frames, rate);
        const lane = buf.getChannelData(0);
        // 固定种子：每次试听/触发的预热量一致，方便离线逐采样核对。
        let seed = 0x0fa1cafe;
        for (let i = 0; i < lane.length; i++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            lane[i] = (seed / 4294967296) * 2 - 1;
        }
        wakeBuffer = buf;
        wakeBufferCtx = audio;
        return buf;
    } catch { return null; }
}

/**
 * 可独立离线核对的输出预热声部：零均值噪声缓冲 → WAKE_GAIN → destination。
 * 只在预热窗口出现，最后 40ms 线性淡出，在正式提示音开始前留 15ms 间隔。
 */
export function scheduleOutputWake(audio, beginAt, endAt) {
    if (!audio || typeof audio.createBufferSource !== 'function' || typeof audio.createGain !== 'function') return null;
    const base = Number(audio.currentTime) || 0;
    const begin = Number.isFinite(beginAt) ? beginAt : base + 0.005;
    const end = Number.isFinite(endAt) ? endAt : begin + OUTPUT_WARMUP_MS / 1000;
    if (!(end - begin >= 0.05)) return null;
    const buf = wakeBufferFor(audio);
    if (!buf) return null;
    try {
        const src = audio.createBufferSource();
        const gain = audio.createGain();
        src.buffer = buf;
        src.loop = true;
        gain.gain.setValueAtTime(0, begin);
        gain.gain.linearRampToValueAtTime(WAKE_GAIN, begin + 0.012);
        gain.gain.setValueAtTime(WAKE_GAIN, end - 0.04);
        gain.gain.linearRampToValueAtTime(0, end);
        src.connect(gain);
        gain.connect(audio.destination);
        src.start(begin);
        src.stop(end + 0.005);
        return { name: 'wake', begin, end, osc: src, gain };
    } catch { return null; }
}

/**
 * 纯调度：把两个音排到给定 Web Audio 上下文。导出是为了用 OfflineAudioContext/假上下文
 * 精确核对频率、起止时间和增益包络；真实播放也走这一份，不维护第二套参数。
 */
export function scheduleCompletionChime(audio, startAt) {
    if (!audio || typeof audio.createOscillator !== 'function' || typeof audio.createGain !== 'function') return [];
    const base = Number.isFinite(startAt) ? startAt : Number(audio.currentTime || 0) + 0.03;
    const made = [];
    for (const v of CHIME_SPEC.voices) {
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        const begin = base + v.offset;
        osc.type = CHIME_SPEC.type;
        osc.frequency.value = v.frequency;
        // exponentialRamp 不能从0开始；从可听的极小底噪起，15ms指数到峰值再指数衰减。
        gain.gain.setValueAtTime(CHIME_SPEC.floor, begin);
        gain.gain.exponentialRampToValueAtTime(CHIME_SPEC.peak, begin + CHIME_SPEC.attack);
        gain.gain.exponentialRampToValueAtTime(CHIME_SPEC.floor, begin + v.duration);
        osc.connect(gain);
        gain.connect(audio.destination);
        osc.start(begin);
        osc.stop(begin + v.duration);
        made.push({ ...v, begin, end: begin + v.duration, osc, gain });
    }
    return made;
}

function releaseVoice(voice) {
    activeVoices.delete(voice);
    try { voice.osc.disconnect(); } catch { /* ignore */ }
    try { voice.gain.disconnect(); } catch { /* ignore */ }
}

function cancelVoice(voice) {
    try { voice.osc.onended = null; } catch { /* ignore */ }
    try { voice.osc.stop(); } catch { /* 已结束 */ }
    releaseVoice(voice);
}

/** 关开关时把预热中或还在响的尾音立即停掉；下次试听/事件重新调度。 */
export function stopNotificationSound() {
    for (const v of [...activeVoices]) cancelVoice(v);
    activeVoices.clear();
}

/**
 * 播放提示音。返回 Promise<boolean>：是否真正拿到了 running 的 AudioContext 并排上两个音。
 * 未经过用户手势解锁时浏览器可能拒绝 resume，此时安静返回 false，等下一次手势解锁。
 */
export async function playNotificationSound({ force = false } = {}) {
    if (!force && !notificationSoundEnabled()) return false;
    const audio = ensureContext();
    if (!audio) return false;
    let wake = null;
    try {
        if (audio.state === 'suspended' && typeof audio.resume === 'function') await audio.resume();
        if (audio.state !== 'running') return false;
        const now = Number(audio.currentTime) || 0;
        const startAt = now + OUTPUT_WARMUP_MS / 1000;
        wake = scheduleOutputWake(audio, now + 0.005, startAt - 0.015);
        const voices = scheduleCompletionChime(audio, startAt);
        if (!voices.length) {
            if (wake) cancelVoice(wake);
            return false;
        }
        for (const v of [wake, ...voices]) {
            if (!v) continue;
            activeVoices.add(v);
            v.osc.onended = () => releaseVoice(v);
        }
        wake = null; // 已和两声一起纳入 activeVoices，由 onended 或关开关统一释放。
        return true;
    } catch {
        if (wake) cancelVoice(wake);
        return false;
    }
}

/** 试听：即使开关关着也允许，因为这是一次用户明确点击的试听。 */
export function previewNotificationSound() {
    return playNotificationSound({ force: true });
}

function unlockAudio() {
    if (!notificationSoundEnabled()) return;
    const audio = ensureContext();
    if (audio && audio.state === 'suspended' && typeof audio.resume === 'function') {
        try { void Promise.resolve(audio.resume()).catch(() => {}); } catch { /* ignore */ }
    }
}

function evaluateAiState() {
    evaluationQueued = false;
    const busy = !!OFAI.isGenerating;
    const askId = OFAI.pendingAsk && OFAI.pendingAsk.id ? String(OFAI.pendingAsk.id) : null;
    const finished = wasBusy && !busy;
    const asked = !!askId && askId !== lastAskId;
    const confirming = confirmationSignal;
    confirmationSignal = false;
    wasBusy = busy;
    lastAskId = askId;
    // 同一拍里“主轮收尾 + 已经挂起问题”只响一次；问题优先归类，声音规格相同。
    if (finished || asked || confirming) {
        const reason = asked ? 'ask' : (confirming ? 'confirm' : 'done');
        void playNotificationSound().then((ok) => {
            try { document.dispatchEvent(new CustomEvent('ofai-sound-played', { detail: { kind: reason, played: ok } })); } catch { /* ignore */ }
        });
    }
}

function queueEvaluation() {
    if (evaluationQueued) return;
    evaluationQueued = true;
    Promise.resolve().then(() => {
        try { evaluateAiState(); } catch { evaluationQueued = false; }
    });
}

/** 安装一次；多次调用无副作用。同时负责在第一次用户手势时解锁浏览器音频。 */
export function installNotificationSound() {
    if (installed || typeof document === 'undefined') return;
    installed = true;
    wasBusy = !!OFAI.isGenerating;
    lastAskId = OFAI.pendingAsk && OFAI.pendingAsk.id ? String(OFAI.pendingAsk.id) : null;
    document.addEventListener('ofai-status-changed', queueEvaluation);
    document.addEventListener('ofai-ai-waiting', (e) => {
        const kind = e && e.detail && e.detail.kind;
        if (kind === 'confirm') { confirmationSignal = true; queueEvaluation(); }
    });
    // 捕获阶段：任何发送键、输入框或设置按钮的第一次点击/按键都顺手解锁；不去拦截事件。
    document.addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
    document.addEventListener('keydown', unlockAudio, { capture: true });
}
