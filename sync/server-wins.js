// 多端冲突：服务端（后写者）优先。本机分歧版本直接放弃，不再另存会话分支。
// 唯一例外是文件改动已由独立的单调闸保证新版本不被旧整包盖回；这里只处理会话。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function note(o) {
    try {
        const ws = globalThis.__ofaiServerWins || (globalThis.__ofaiServerWins = {});
        (ws.events || (ws.events = [])).push(Object.assign({ at: Date.now() }, o));
        if (ws.events.length > 120) ws.events.splice(0, ws.events.length - 120);
    } catch { /* ignore */ }
}

/**
 * 让本机这条会话安静下来，准备接受服务器版本：
 *   1. 若它正在生成：只中止这一条会话的轮次（模型请求、工具、待确认写入、自动续跑）；
 *   2. 等这一轮 finally 真正退出（该轮的落盘与回写已被 __ofaiServerWinsAbort 拦住）；
 *   3. 撤回这一轮工具做过的编辑（撤销组），清掉未触发的回写定时器和未落库脏标记。
 * 返回 { ok:true, stopped, undone } 才能覆盖本地；仍在停止中返回 { ok:false, skipped:'stopping' } 由下一拍重试。
 */
export async function ensureConversationIdleForServer(id) {
    const cid = String(id || '');
    let runs = null;
    try { runs = await import('../src/runs.js'); } catch { runs = null; }
    let run = runs && typeof runs.runForConv === 'function' ? runs.runForConv(cid) : null;
    let stopped = false;
    let undone = null;
    if (run) {
        try { run.__ofaiServerWinsAbort = true; } catch { /* ignore */ }
        if (run.status === 'running') {
            try {
                const G = await import('../src/generate.js');
                if (typeof G.stopGenerationForSync === 'function') stopped = !!G.stopGenerationForSync(cid).ok;
                else if (typeof runs.停止 === 'function') { runs.停止(run, 'sync-server-wins', 'server-wins'); stopped = true; }
            } catch (e) { note({ ev: 'stop-failed', id: cid, err: String((e && e.message) || e).slice(0, 120) }); }
            note({ ev: 'stop-requested', id: cid, seq: run.seq, stopped });
        }
        const t0 = Date.now();
        while (runs && runs.runForConv(cid) && Date.now() - t0 < 12000) await sleep(80);
        if (runs && runs.runForConv(cid)) {
            note({ ev: 'still-stopping', id: cid, ms: Date.now() - t0 });
            return { ok: false, skipped: 'stopping', stopped, undone: null };
        }
        // 生成轮已退出：把它在本轮做过的工具编辑按组撤回（聊天楼层、文件、世界书等，凡是入了撤销栈的）。
        const gid = String(run.__ofaiUndoGroupId || '');
        if (gid) {
            try {
                const U = await import('../src/undo.js');
                undone = await U.undoGroup(gid);
                note({ ev: 'undo', id: cid, gid, result: undone && { ok: undone.ok, count: undone.count, attempted: undone.attempted, error: undone.error || '' } });
            } catch (e) { note({ ev: 'undo-failed', id: cid, gid, err: String((e && e.message) || e).slice(0, 120) }); }
        } else {
            note({ ev: 'no-undo-group', id: cid });
        }
    }
    // 未触发的生成回写、已落库但未上传的脏标记都作废：本机版本已经决定放弃。
    try {
        const S = await import('./sync.js');
        if (typeof S.cancelConversationPush === 'function') S.cancelConversationPush(cid);
    } catch { /* ignore */ }
    try {
        const C = await import('../persist/core.js');
        if (typeof C.flushDirtyMeta === 'function') { try { await C.flushDirtyMeta(); } catch { /* ignore */ } }
        if (typeof C.clearEntityDirty === 'function') C.clearEntityDirty('conv', cid);
    } catch { /* ignore */ }
    return { ok: true, stopped, undone };
}

/**
 * 放弃本机在 cid 上的分歧版本，用服务器当前版本覆盖同一条会话。
 * 成功条件是：最终库里正文确实等于服务器那一版（pullEntityIfStale 写完会返回 pulled/digest）。
 */
export async function convergeConversationToServer(id, why = 'server-wins') {
    const cid = String(id || '');
    note({ ev: 'converge-start', id: cid, why });
    const prep = await ensureConversationIdleForServer(cid);
    if (!prep.ok) { note({ ev: 'converge-deferred', id: cid, why, skipped: prep.skipped }); return prep; }
    let r = null;
    try {
        const P = await import('./pull-entity.js');
        r = await P.pullEntityIfStale('conv', cid, { force: true, serverWins: true, 已留档: true });
    } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    if (r && (r.ok === false || r.skipped === 'stopping' || (!r.pulled && !r.fresh))) {
        note({ ev: 'converge-incomplete', id: cid, why, r: { ok: r.ok, skipped: r.skipped || '', error: r.error || '' } });
        return { ok: false, skipped: r.skipped || (r.ok ? 'not-verified' : 'pull-failed'), error: r.error || '', result: r, stopped: prep.stopped, undone: prep.undone };
    }
    // 库已覆盖；若界面正开着这条，把内存正文也换成库里的权威版本。
    try {
        const P2 = await import('../src/persist.js');
        if (P2 && typeof P2.runEntityPulledHook === 'function') await P2.runEntityPulledHook({ kind: 'conv', id: cid, digest: (r && r.digest) || '' });
    } catch { /* 下一次实时刷新还会再对齐 */ }
    note({ ev: 'converged', id: cid, why, pulled: !!(r && r.pulled), digest: String((r && r.digest) || '').slice(0, 16), skipped: (r && r.skipped) || '', stopped: prep.stopped, undone: prep.undone && { ok: prep.undone.ok, count: prep.undone.count } });
    addLogSafe('账号同步：以服务器为准，本机这条会话的分歧版本已放弃并换成服务器版本');
    return { ok: true, pulled: !!(r && r.pulled), result: r, digest: (r && r.digest) || '', stopped: prep.stopped, undone: prep.undone };
}

function addLogSafe(msg) { try { return import('../ui/log.js').then((m) => m.addLog(msg)).catch(() => null); } catch { return null; } }
