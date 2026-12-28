import { contentTextOf, isOwnClientAvailable, packContextAsync, pickUsage, postChatCompletion, readLiveApiSnapshot, shouldFallbackFromOwnClient, snapshotWithOverrides } from './api.js';
import { getCtx } from './env.js';
import { looksBrokenJson, isDomHierarchyError } from './util.js';
import { OFAI } from './state.js';

/** 酒保请求不走酒馆补全预设信封，只发侧栏对话本身。 */
function passthroughPromptMessages({ messages = [], taskSystem = '', taskUser = '' } = {}) {
    const out = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
    if (!out.length) {
        if (String(taskSystem || '').trim()) out.push({ role: 'system', content: String(taskSystem) });
        if (String(taskUser || '').trim()) out.push({ role: 'user', content: String(taskUser) });
    }
    return out;
}

function emptyWorldInfo() {
    return {};
}

/**
 * 酒保请求默认**不挂酒馆的上下文**：只发侧栏对话本身。
 * tavernContext=true 时不注入这一层，于是酒馆自己的 buildPrompt 照常跑
 * （角色卡 / 世界书 / 预设信封都会带上，跟 quiet_generate 那条路一样）。
 */
function outfieldGenerateOpts({ taskMessages, tools, abortSignal, llmPresetName, continueLast, tavernContext = false }) {
    if (tavernContext) {
        return {
            taskMessages,
            tools: Array.isArray(tools) && tools.length ? tools : null,
            toolChoice: Array.isArray(tools) && tools.length ? 'auto' : undefined,
            abortSignal,
            llmPresetName: String(llmPresetName || '').trim(),
            continue: !!continueLast,
            type: continueLast ? 'continue' : undefined,
        };
    }
    return {
        taskMessages,
        includeCharacterCard: false,
        worldInfoSource: 'none',
        runtimeWorldInfo: {},
        forceWorldInfoResimulate: false,
        substituteMacros: false,
        tools: Array.isArray(tools) && tools.length ? tools : null,
        toolChoice: Array.isArray(tools) && tools.length ? 'auto' : undefined,
        abortSignal,
        llmPresetName: String(llmPresetName || '').trim(),
        continue: !!continueLast,
        type: continueLast ? 'continue' : undefined,
    };
}

const BARE_INJECTED = {
    builder: passthroughPromptMessages,
    worldInfoResolver: emptyWorldInfo,
};

/**
 * 调酒馆的生成入口。
 *
 * 关于 `await`：这个 fork 里 `generateTaskStream` 是**同步函数**（`public/scripts/generate-task.js`
 * 里写着 `export function generateTaskStream({...})`，不是 async），它同步返回
 * `{ stream, result }` —— `result` 是函数内部**提前建好的 Promise**，注释里明说
 * "Build the user-facing promise eagerly so caller can `await result` without first consuming
 * the stream"。所以原来那种"不 await、直接解构"的写法一直是**对的**，流式那条路一直是好的。
 *
 * 这里的 `await` 只是**防御**：万一某个实现改成了 async（或者包装层返回 Promise），
 * 不 await 就会解出 undefined、静默退化成非流式。同步实现加 await 也完全等价。
 * 它**不是**在修什么"从来没跑过"的 bug —— 那句话是我曾经根据一个写错的测试桩得出的错误结论。
 */
async function callGenerate(fn, opts, injectBare = true) {
    if (typeof fn !== 'function') return null;
    try {
        return await (injectBare ? fn(opts, { _injected: BARE_INJECTED }) : fn(opts));
    } catch (e) {
        if (isDomHierarchyError(e)) throw e;
        return await fn(opts);
    }
}

function isolateDomError(e) {
    const err = new Error('刷新酒馆界面时出错，异常已隔离，主聊天未修改。');
    err.code = 'st_dom_isolated';
    err.cause = e;
    return err;
}

/**
 * 后台消费 {stream,result} 中的增量流，带“服务端终态已到”屏障。
 * 纯网络消费只把新到的增量交给调用方；result 一旦完成就 stop()，之后缓冲里的续帧全部丢弃，
 * 不让它们继续拖 UI / 计量，完整终态由 result 一次落地。可独立单测，不依赖网络。
 */
export function startGuardedStreamConsumer({ stream, onDelta, abortSignal }) {
    let terminal = false;
    let consumerEnded = false;
    let droppedChunks = 0, droppedChars = 0;
    const done = (async () => {
        try {
            for await (const chunk of stream) {
                if (abortSignal?.aborted) break;
                if (terminal) {
                    const d = String(chunk?.delta || '');
                    if (d) { droppedChunks += 1; droppedChars += d.length; }
                    continue;
                }
                if (chunk?.type === 'text' && chunk.delta) {
                    try { onDelta(chunk.delta, 'text'); } catch { /* 侧栏刷新不得打断流 */ }
                    if (OFAI.activeTextEdit) {
                        try {
                            const { appendTextDelta } = await import('./sink.js');
                            appendTextDelta(chunk.delta);
                        } catch { /* ignore */ }
                    }
                }
                if (chunk?.type === 'reasoning' && chunk.delta) {
                    try { onDelta(chunk.delta, 'reasoning'); } catch { /* ignore */ }
                }
                if ((chunk?.type === 'tool_args' || chunk?.type === 'tool_argument') && chunk.delta) {
                    try { onDelta(chunk.delta, 'tool_args'); } catch { /* ignore */ }
                }
            }
        } catch {
            /* terminal error comes from result */
        } finally {
            consumerEnded = true;
        }
    })();
    return {
        done,
        stop() { terminal = true; },
        stats() { return { terminal, consumerEnded, droppedChunks, droppedChars }; },
    };
}

export async function runGenerateRound({
    taskMessages,
    tools = null,
    abortSignal,
    onDelta,
    onRetry,
    onRetryTick,
    onAttemptStart,
    llmPresetName = '',
    snapshot = null,
    model = '',
    responseLength = null,
    jsonSchema = null,
    tavernContext = false,
    continue: continueLast = false,
    onPhase = null,
} = {}) {
    // 观测钩子：只在"真的把请求发出去"和"准备重发"这两个时刻各叫一次。
    // 用来给 tok/s 打时间基准 —— 打包提示词、解析快照、算上下文这些都不是模型耗时。
    // 钩子里的异常一律吞掉：观测不许影响生成。
    const phase = (p) => { try { if (onPhase) onPhase(p); } catch { /* ignore */ } };
    const ctx = getCtx();
    let live = null;
    try { live = readLiveApiSnapshot(); } catch { live = null; }
    let snap = live;
    if (snapshot && typeof snapshot === 'object') {
        snap = {
            ...(live || {}),
            ...snapshot,
            ctx: (live && live.ctx) || snapshot.ctx || ctx,
            oai: snapshot.oai || (live && live.oai) || {},
            source: snapshot.source || (live && live.source) || '',
            model: snapshot.model || (live && live.model) || '',
            maxTokens: snapshot.maxTokens || (live && live.maxTokens),
            maxContext: snapshot.maxContext || (live && live.maxContext),
        };
    }
    if (snap) {
        try { snap = snapshotWithOverrides(snap, { model, responseLength }); } catch { /* keep snap */ }
    }
    // 裁剪判断走异步版：同步版要在主线程上逐字符数一遍整份提示词（实测 7.4 秒），
    // 那正好砸在「点了发送、AI 还没开口」这段时间上，用户看到的就是整页卡死。
    const packedMessages = snap ? await packContextAsync(taskMessages, snap) : taskMessages;
    const sinkOnDelta = typeof onDelta === 'function'
        ? (delta, channel) => {
            onDelta(delta, channel);
            if ((channel || 'text') === 'text' && OFAI.activeTextEdit && delta) {
                import('./sink.js').then((m) => {
                    try { m.appendTextDelta(delta); } catch { /* ignore */ }
                }).catch(() => {});
            }
        }
        : null;
    if (isOwnClientAvailable(snap)) {
        try {
            phase('dispatch');
            const out = await postChatCompletion({
                messages: packedMessages,
                tools,
                abortSignal,
                onDelta: sinkOnDelta,
                onRetry,
                onRetryTick,
                onAttemptStart,
                snapshot: snap,
                packed: true,
            });
            return annotateTruncation(out);
        } catch (e) {
            if (abortSignal?.aborted || e?.name === 'AbortError' || /abort|停止/i.test(String(e?.message || ''))) throw e;
            if (e?.code === 'tool_call_parse' || /arguments failed JSON\.parse/i.test(String(e?.message || ''))) {
                return {
                    assistantText: '',
                    toolCalls: [],
                    truncated: true,
                    finishReason: 'length',
                    parseError: e.message,
                    raw: e.details || null,
                };
            }
            if (!shouldFallbackFromOwnClient(e)) throw e;
        }
    }

    const opts = outfieldGenerateOpts({
        taskMessages: packedMessages,
        tools,
        abortSignal,
        llmPresetName,
        continueLast,
        tavernContext,
    });
    // tavernContext=true 时**不注入**酒保那层 bare builder，让酒馆自己的上下文构建跑
    // （角色卡 / 世界书 / 预设都带上），跟 quiet_generate 那条路一致。
    const injectBare = !tavernContext;
    const extraGen = {};
    if (responseLength != null) extraGen.responseLength = responseLength;
    if (jsonSchema != null) extraGen.jsonSchema = jsonSchema;
    const taskOpts = Object.keys(extraGen).length ? { ...opts, ...extraGen } : opts;

    const canStream = typeof ctx.generateTaskStream === 'function';
    const wantStream = !!onDelta && canStream;

    if (wantStream) {
        try {
            phase('dispatch');
            let packed = await callGenerate(ctx.generateTaskStream, taskOpts, injectBare);
            // 兜底：万一某个实现返回的不是 {stream,result} 而是**一个 Promise<结果对象>**
            // （或者包了一层 thenable），就把它当"只等终态"处理，而不是当成 stream_unavailable
            // 再走一遍 generateTask（那样等于同一次生成跑两遍）。
            // 这个 fork 的真实实现是**同步返回 {stream,result}**，走不到这里。
            if (packed && typeof packed.then === 'function') packed = await packed;
            if (packed && !packed.stream && !packed.result && (packed.assistantText != null || packed.content != null)) {
                return annotateTruncation({ ...packed, toolCalls: packed.toolCalls || [], truncated: isTruncatedResult(packed) });
            }
            const { stream, result } = packed || {};
            if (!stream || !result) throw new Error('stream_unavailable');
            // 终态屏障：result 先于后台 consumer 处理完最后几帧时，旧实现会把“已收完的存量”继续逐帧
            // onDelta，界面就显得比服务端慢、还在打字。终态一到立刻停止增量回放，由完整 result 一次显示。
            const consumer = startGuardedStreamConsumer({ stream, onDelta, abortSignal });
            let out;
            try {
                out = await result;
            } catch (e) {
                consumer.stop();
                if (isDomHierarchyError(e)) throw isolateDomError(e);
                throw e;
            }
            // 在让出事件循环给调用方之前先立屏障；从此不再有任何增量回调能改 UI / 计量。
            consumer.stop();
            try { globalThis.__ofaiStreamTerminal = Object.assign({ at: Date.now(), textChars: String(out && out.assistantText || '').length }, consumer.stats()); } catch { /* ignore */ }
            return annotateTruncation(out);
        } catch (e) {
            if (e?.code === 'tool_call_parse' || /arguments failed JSON\.parse/i.test(String(e?.message || ''))) {
                return {
                    assistantText: '',
                    toolCalls: [],
                    truncated: true,
                    finishReason: 'length',
                    parseError: e.message,
                    raw: e.details || null,
                };
            }
            const code = e?.code || e?.type || e?.name;
            if (String(code) !== 'stream_unavailable' && !/stream_unavailable|streaming is not available/i.test(String(e?.message || ''))) {
                throw e;
            }
        }
    }

    if (typeof ctx.generateTask === 'function') {
        try {
            phase('dispatch');
            const out = await callGenerate(ctx.generateTask, taskOpts, injectBare);
            return annotateTruncation(out);
        } catch (e) {
            if (isDomHierarchyError(e)) throw isolateDomError(e);
            throw e;
        }
    }

    if (typeof ctx.generateRaw === 'function') {
        phase('dispatch');
        return generateViaRaw(ctx, {
            taskMessages: packedMessages,
            abortSignal,
            llmPresetName,
            tools,
            onDelta,
            responseLength,
            jsonSchema,
        });
    }

    if (ctx.ChatCompletionService && typeof ctx.ChatCompletionService.sendRequest === 'function') {
        throw new Error('已找到 ChatCompletionService，但它未封装为酒保生成入口。请使用提供 generateRaw / generateTask 的酒馆，或在设置中改用纯文本函数调用后重试。');
    }

    throw new Error('没有可用的生成后端：generateTaskStream / generateTask / generateRaw 均不可用。可用 inspect_env 查看当前环境的能力列表。');
}

function annotateTruncation(result) {
    if (!result || typeof result !== 'object') return result;
    result.truncated = isTruncatedResult(result);
    const usage = pickUsage(result.usage)
        || pickUsage(result.raw && result.raw.usage)
        || pickUsage(result.usageMetadata);
    if (usage) result.usage = usage;
    return result;
}

export function isTruncatedResult(result) {
    if (!result) return false;
    if (result.truncated === true) return true;
    const fr = String(result.finishReason || result.finish_reason || '').toLowerCase();
    if (fr === 'length') return true;
    const calls = result.toolCalls || result.tool_calls || [];
    for (const c of calls) {
        const rawArgs = c.raw?.function?.arguments || c.function?.arguments;
        if (typeof rawArgs === 'string' && rawArgs.trim() && looksBrokenJson(rawArgs)) return true;
    }
    return false;
}

async function generateViaRaw(ctx, { taskMessages, abortSignal, llmPresetName, tools, onDelta, responseLength = null, jsonSchema = null }) {
    const system = (taskMessages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const rest = (taskMessages || []).filter((m) => m.role !== 'system').map((m) => ({
        role: m.role === 'tool' ? 'user' : (m.role || 'user'),
        content: typeof m.content === 'string' ? m.content : contentTextOf(m.content),
    }));
    const extra = (Array.isArray(tools) && tools.length)
        ? '\\n\\n（当前环境不支持原生 tool calling，请用 <ofai_func> 标签。）'
        : '';
    if (extra && rest.length) {
        const last = rest[rest.length - 1];
        rest[rest.length - 1] = { ...last, content: (last.content || '') + extra };
    } else if (extra) {
        rest.push({ role: 'user', content: extra.trim() });
    }
    // responseLength / jsonSchema 是酒馆 generateRaw 自己的参数，给了就原样透传。
    // （不给时**一个字段都不加**，免得改动前那台酒馆收到不认识的键。）
    const rawOpts = {
        prompt: rest.length ? rest : '',
        systemPrompt: system,
        instructOverride: true,
        quietToLoud: true,
        trimNames: false,
        llmPresetName,
        abortSignal,
    };
    if (responseLength != null) rawOpts.responseLength = responseLength;
    if (jsonSchema != null) rawOpts.jsonSchema = jsonSchema;
    const text = await ctx.generateRaw(rawOpts);
    const out = {
        assistantText: typeof text === 'string' ? text : '',
        toolCalls: [],
        finishReason: 'stop',
        backend: 'generateRaw',
        truncated: false,
    };
    if (onDelta && out.assistantText) onDelta(out.assistantText, 'text');
    return out;
}

export function normalizeToolCalls(result) {
    if (Array.isArray(result?.toolCalls) && result.toolCalls.length) {
        return result.toolCalls.map((call, i) => {
            const rawArgs = call.raw?.function?.arguments || call.function?.arguments;
            return {
                id: call.raw?.id || call.id || ('call_' + i),
                name: call.name || call.raw?.function?.name || '',
                args: call.args && typeof call.args === 'object' ? call.args : {},
                raw: call.raw || call,
                broken: !!call.broken || (typeof rawArgs === 'string' && looksBrokenJson(rawArgs)),
            };
        });
    }
    if (Array.isArray(result?.tool_calls) && result.tool_calls.length) {
        return result.tool_calls.map((call, i) => {
            let args = {};
            try {
                args = JSON.parse(call.function?.arguments || '{}');
            } catch {
                args = {};
            }
            return {
                id: call.id || ('call_' + i),
                name: call.function?.name || '',
                args,
                raw: call,
                broken: looksBrokenJson(call.function?.arguments || ''),
            };
        });
    }
    return [];
}

export function assistantTextOf(result) {
    if (!result) return '';
    if (typeof result.assistantText === 'string') return result.assistantText;
    if (typeof result.content === 'string') return result.content;
    if (typeof result === 'string') return result;
    return '';
}

export function reasoningOf(result) {
    if (!result) return '';
    if (typeof result.reasoning === 'string') return result.reasoning;
    if (typeof result.reasoning_content === 'string') return result.reasoning_content;
    return '';
}

export function finishReasonOf(result) {
    return result?.finishReason || result?.finish_reason || '';
}
