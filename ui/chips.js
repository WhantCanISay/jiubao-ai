/**
 * 标签输入框（芯片式）。仿酒馆世界书那个"主要关键字"的手感：打一个词、回车成芯片、× 删掉。
 *
 * ⚠️ **样式全部是自定义的（`ofai-chips*`），一个酒馆原生类名都不借用。**
 * 这是用户点名的要求。理由不只是"看起来不一样"：世界书那个框的样式由酒馆的主题 CSS
 * （`--SmartTheme*` 变量、`.text_pole` 之类）决定，酒馆一改主题、一换 fork，我们的框就会
 * 跟着变形甚至错位；而且用户给酒馆改的样式会顺带改掉我们的界面，那不是他想要的。
 * 自己一套类名 + 自己的变量，就与酒馆主题彻底解耦。
 *
 * 交互约定（都按"用户已经会的那套"来，不发明新手势）：
 *   · 直接打字 → 回车 / 逗号 / 顿号 / 分号 → 变成芯片
 *   · 粘贴一串用逗号分隔的文本 → 一次拆成多个芯片（别让用户一个一个敲）
 *   · 输入框空着按退格 → 删掉最后一个（打错了不用去点那个 ×）
 *   · 失焦 → **什么都不提交**，只收起候选面板；没打完的半截词原样留在输入框里
 *   · 点芯片的**文字**（不是左边那个 ×）→ 就地把这条改名：Enter / 失焦 = 确认，
 *     Esc = 取消，改成空白 = 删掉这条，改成跟别条重复 = 取消这次编辑
 *   · 候选栏由**输入框自己**驱动：空着获得焦点（或点一下它）就列出**别处已经用过的标签**
 *     供点选，打字就按子串筛（大小写不敏感），点一条即加成芯片
 *   · 分色**只加在候选条目上**（正面标签淡绿 / 负面标签淡红，见 styles.css 的 ofai-chips-sug-*）；
 *     已经加成芯片的标签一律是同一块中性底色 —— 用户要的是"在候选里挑的时候一眼看出这个词
 *     是正面还是负面"，而不是让已经躺在框里的芯片去替他记账（框本身已经说明了它是哪一边）
 *   · 一个标签在**正面、负面两边都出现过**（任何一行都算）⇒ 它在候选里画成左半边红、右半边绿
 *     （CSS 渐变切一半，DOM 结构不动），"这个词两边都在用"一眼可见
 *
 * 候选栏原来挂在右上角一个"从用过的标签里挑"的按钮上。用户报的是那个按钮**没有焦点机制**：
 * 点开之后去点别的地方，这层面板关不掉，只能再回去点它一次。而且"展开"和"挑选"本是同一件事
 * ——用户想的是"我要挑一个用过的标签"，手却得先找到那个按钮。改成输入框自己驱动之后，
 * 与模型名那一栏（ui/settings-agents.js 里那个自定义下拉）是同一套手感，用户不用再学一遍。
 */

/** 分隔符：中英文逗号、顿号、分号、换行。顿号是中文里最自然的那个，不能漏。 */
export const CHIP_SPLIT_RE = /[,，、;；\n]/;

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
}

/**
 * 建一个标签输入框。
 *
 * @param {object} opts
 *   value       初始标签数组
 *   placeholder 空的时候输入框里的提示
 *   maxTags     上限（超过就不再收，并调 onOverflow）
 *   onChange    每次内容变化后回调（给的是新数组的副本）
 *   onOverflow  撞上限时回调（参数是上限值）
 *   suggest     () => Array<string | { tag, tone }>，展开候选栏时**现取** —— 现取而不是建的时候就定，
 *               因为别处的标签随时在变（也可能一条都还没用过）。
 *               数组里每一项要么是一个字符串（不给分色，老调用方照旧能用），要么是一个
 *               `{ tag, tone }` 对象：`tag` 是候选文字，`tone` ∈ 'pos' | 'neg' | 'both' | ''，
 *               决定这一条候选条目加哪个颜色类名。
 *               为什么要把 tone 一起传进来而不是在这里自己判定：分色要看**整张名单**（哪些词在正面
 *               出现过、哪些在负面出现过），那个状态住在设置那一层；这里再抄一份，迟早会有一份是旧
 *               ——而"旧的"在这里的表现就是候选颜色和实际数据对不上。子串筛选一律只比 `tag` 文字，
 *               拿对象去比永远筛不出东西（`String(对象)` 是 '[object Object]'）。
 * @returns {{ root: HTMLElement, getValue: () => string[], setValue: (v: string[]) => void }}
 */
export function createChipInput({ value = [], placeholder = '', maxTags = 12, onChange, onOverflow, suggest } = {}) {
    const root = el('div', 'ofai-chips');
    // 反向控制 `__ofaiChipNativeStyle`（**只有测试台会设置**，生产永不设置）：
    // 装一个酒馆原生类名上去，模拟"借用了酒馆样式"的旧做法 ——
    // 用来证明"一个原生类名都不许借用"那条断言真的会红（不然它可能只是碰巧通过）。
    if (globalThis.__ofaiChipNativeStyle === true) root.className += ' text_pole';
    const list = el('div', 'ofai-chips-list');
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ofai-chips-input';
    input.placeholder = placeholder;
    const pop = el('div', 'ofai-chips-pop');
    pop.style.display = 'none';
    // 反向控制 `__ofaiChipPickButtonOnly`（**只有测试台会设置**，生产永不设置）：
    // 把"右上角一个按钮、只有点它才展开、展开后不筛选"的旧做法整套装回来。
    // 没有这一档，"聚焦空框就全显示""打字即筛选"这些断言永远碰不到反面 ——
    // 碰不到反面的断言，绿了也说明不了它在盯什么。
    const pickOnly = globalThis.__ofaiChipPickButtonOnly === true;
    const pick = pickOnly ? el('button', 'ofai-chips-pick') : null;
    if (pick) {
        pick.type = 'button';
        pick.title = '从用过的标签里挑';
        // 图标还是旧那三道横线。样式表里 `.ofai-chips-pick*` 那几条已经删掉了（那是死代码：
        // 这个按钮只在反向控制档下存在），所以这一档下它就是个没样式的原生按钮。
        pick.innerHTML = '<span class="ofai-chips-pick-icon"></span>';
    }

    // ⚠️ 必须在这里就把 value 收进来。第一版忘了这一步（只用它做了参数默认值），
    // 于是"传了初始标签却一个都不显示"——在设置面板上表现为"存进去的标签打开面板就没了"。
    // 测试台 ① 第一条就是这么红的。
    let items = Array.isArray(value) ? value.map((s) => String(s).trim()).filter(Boolean) : [];
    let muted = false;
    // Esc 之后把候选栏**压住**的开关：用户按 Esc 说的就是"别挡着我"，这之后光靠打字
    // 不该把它再喊回来（一敲键就又弹出来的话，Esc 等于白按）。解压只有两个口子：
    // 重新聚焦、或用鼠标再点一下输入框。
    let popSuppressed = false;

    // 就地改名（点芯片文字）的状态。同一时刻最多只允许一个编辑框，所以记一个下标就够。
    // 记**下标**而不是节点引用：render() 每次都会把芯片节点整批重建，抓着的旧节点立刻变成
    // 悬空引用（改的是一个已经不在页面上的元素，看起来就是"点了没反应"）。
    let editingIndex = -1;
    // 当前那个编辑框元素。用它做两件事：读用户敲进去的字、以及给 blur 处理器判断
    // "这个 blur 是不是我这一轮编辑的"（被删掉的旧编辑框补发的 blur 不许再确认一次）。
    let editEl = null;

    const snapshot = () => items.slice();

    function emit() {
        if (muted) return;
        if (typeof onChange === 'function') onChange(snapshot());
    }

    /**
     * 只重建**芯片**，绝不碰输入框本身。
     *
     * ⚠️ 这里原来是 `list.textContent = ''` 清空整个列表、再 `list.appendChild(input)` 把输入框
     * 重新挂回去。摘出 DOM 的那一瞬间焦点就没了 —— 用户按回车加一个标签，光标就掉出输入框，
     * 得再点一下才能接着打（用户报的就是这个）。所以现在改成"把旧芯片删掉、新芯片插到输入框
     * **前面**"，输入框自始至终没离开过 DOM，焦点自然留着。
     * 反向控制 `__ofaiChipDetachOnRender` 可以把旧写法装回去，证明这条断言真的在盯。
     */
    function render() {
        if (globalThis.__ofaiChipDetachOnRender === true) {
            list.textContent = '';
            appendChips(true);
            list.appendChild(input);
            return;
        }
        Array.from(list.children).forEach((n) => { if (n !== input) n.remove(); });
        appendChips(false);
    }

    function appendChips(byAppend) {
        items.forEach((tag, i) => {
            const chip = el('span', 'ofai-chips-chip');
            // × 在**左**边：照用户画的那张图（[×] 月影百合）。顺手也更不容易误点 ——
            // 点在芯片右端时手指容易压到下一个芯片上。
            const x = el('button', 'ofai-chips-x', '×');
            x.type = 'button';
            x.title = '删掉这个';
            // 按下时**只**阻止默认行为（也就是只不抢焦点），真正的删除仍然放在 click 里。
            // 为什么非这样不可：正在就地改名时去点 ×，如果让 mousedown 把编辑框的焦点抢走，
            // 编辑框会先 blur → 确认 → render()，而 render() 会把整个芯片（连同这个 ×）重建掉；
            // 紧随其后的 click 就落在一个已经被移除的节点上，用户看到的是"点了 × 没反应"。
            // 阻止默认行为不等于取消点击，所以 click 照旧会来。
            x.onmousedown = (ev) => { ev.preventDefault(); };
            x.onclick = () => {
                // 先记下这一条的**身份**（文字）：下面要落定一次改名，而改名有可能删掉或改掉
                // 别的条目，items 的下标会整体挪位 —— 拿旧下标去 splice 会删错人。
                const me = items[i];
                // 编辑框里那半截改名按"确认"落定，和"点别处"是同一个语义，不额外发明规则。
                flushEdit();
                const at = items.indexOf(me);
                if (at >= 0) items.splice(at, 1);
                render();
                emit();
                // 点 × 那个按钮马上就被删掉了，焦点会掉到 body 上；这一下是"继续编辑标签"，
                // 所以把光标交回输入框（和按回车之后的行为一致）。
                try { input.focus(); } catch { /* 聚焦失败不影响删除本身 */ }
            };
            chip.appendChild(x);
            if (i === editingIndex) {
                // 就地改名。为什么不复用主输入框：主输入框装的是"还没成为标签的半截词"，
                // 这里装的是"一个已经存在的标签"。两者对失焦的语义**正好相反**
                // （前者失焦不许提交，后者失焦就是确认），共用一个元素必然把两套语义搅在一起，
                // 于是要么半截词又被吞，要么改了名不生效。
                const inp = document.createElement('input');
                inp.type = 'text';
                inp.className = 'ofai-chips-edit';
                inp.value = tag;
                inp.onkeydown = (ev) => {
                    // refocus=true：Enter / Esc 之后光标交回主输入框（和"加完标签接着打"一致）
                    if (ev.key === 'Enter') { ev.preventDefault(); endEdit(true, true); return; }
                    // Esc 取消这次编辑。分隔符在这里**故意不**收词：用户是在改一个已经有主的
                    // 标签，不是在新建标签，这时候吃掉逗号只会把标签名字改残。
                    if (ev.key === 'Escape') { ev.preventDefault(); endEdit(false, true); }
                };
                // 失焦 = 确认。就地改名用这个是常规手感（改完直接去点下一个，不用先按回车）。
                // 和主输入框"失焦不提交"不冲突：那一条说的是**还没成为标签的半截词**，
                // 丢了要重打，所以不许替他提交；这一条改的是**已经存在的标签**，
                // 点别处就是"我改完了"最自然的表达，不确认反而等于白改。
                // 用 `editEl === inp` 认领：编辑框被 render() 移除时，部分浏览器会补发一个
                // blur，不认领的话一次回车会被确认两次。
                // refocus=false：用户正点去别的地方，别把焦点抢回来。
                inp.onblur = () => { if (editEl === inp) endEdit(true, false); };
                chip.appendChild(inp);
                editEl = inp;
            } else {
                const text = el('span', 'ofai-chips-text', tag);
                // 用 mousedown 而不是 click 起步：点下去会先把上一条正在编辑的改动落定并重画，
                // 重画会把被点的这个节点换掉，等 mouseup 时 click 就落空了（表现是"得点两次"）。
                // 这里要 preventDefault 也只是不抢焦点，编辑框的聚焦由 beginEditByTag 自己给。
                text.onmousedown = (ev) => { ev.preventDefault(); beginEditByTag(tag); };
                chip.appendChild(text);
            }
            // 插在输入框**前面**：输入框永远是列表里的最后一个子节点。
            // `byAppend` 只给反向控制用（那时输入框已经被摘掉了，没有"前面"可插）。
            if (byAppend) list.appendChild(chip);
            else list.insertBefore(chip, input);
        });
    }

    /**
     * 落定"正在就地编辑的那一条"，**只改数据、不重画**。返回数据是否真的变了。
     *
     * 为什么非要单独有这么一层：改名确认要走"改 items → 重画 → 回调"三步，而有的调用点
     * （比如正在编辑时去点另一条的 ×）在改完之后**还要接着按身份操作**。如果中间先重画，
     * 一次"改成空 ⇒ 删掉这条"就会让 items 的下标整体前移，接着那一步就作用在错的人身上。
     * 所以数据先一口气落定，重画和回调由调用点各自做一次。
     */
    function flushEdit() {
        if (editingIndex < 0) return false;
        const idx = editingIndex;
        const raw = editEl ? editEl.value : '';
        editingIndex = -1;
        // ⚠️ 先断引用再去 render()：render() 会把编辑框从 DOM 里删掉，而"被删掉的元素"
        // 在部分浏览器里会补发一个 blur。那个 blur 如果不认领，就会把一次回车确认当成两次
        // ——第二次读到的值已经是空了，于是刚改好的标签被顺手删掉。
        editEl = null;
        return applyEdit(idx, raw);
    }

    /**
     * 把"第 idx 条的改名结果"落到 items 上，返回是否真的改了。三条规矩都是用户点名的：
     *   · 去掉空白后为空 ⇒ **删掉这一条**（删标签的常规手势，不用再去够左边那个 ×）
     *   · 跟**另一条**已存在的标签重复 ⇒ 取消这次编辑、原样保留（不许静默变两条一样的，
     *     也不许静默替用户删掉一条 —— 两种都是在替他做一个他没说过的决定）
     *   · 其余 ⇒ 就地替换
     */
    function applyEdit(idx, raw) {
        if (idx < 0 || idx >= items.length) return false;
        const next = String(raw == null ? '' : raw).trim();
        if (!next) { items.splice(idx, 1); return true; }
        if (items.some((t, k) => k !== idx && t === next)) return false;
        if (items[idx] === next) return false;
        items[idx] = next;
        return true;
    }

    /**
     * 结束就地编辑：commit=true 应用（Enter / 失焦），false 丢弃（Esc）。
     *
     * `refocus` 只给**键盘动作**（Enter / Esc）用：那时编辑框马上要被删掉，不主动把光标交回
     * 主输入框，焦点就掉到 body 上，用户接着打字会打空。失焦那条路（用户去点别处）绝不能交回去
     * —— 那会把焦点从他刚点的地方抢走，他去点的那个输入框就吃不到光标了。
     */
    function endEdit(commit, refocus) {
        if (editingIndex < 0) return;
        let changed = false;
        if (commit) {
            changed = flushEdit();
        } else {
            // Esc：这次改动作废。编辑框里的是"还没落地的临时输入"，取消它本来就不该动 items。
            editingIndex = -1;
            editEl = null;
        }
        render();
        if (changed) emit();
        if (refocus) { try { input.focus(); } catch { /* 聚焦失败不影响改名本身 */ } }
    }

    /**
     * 点芯片文字 → 就地在原地改名。
     *
     * 参数传**标签文字**而不是下标：点下去的第一件事是落定上一条正在编辑的改动，
     * 而那次落定有可能删掉/改掉某一条，下标就全挪位了。标签文字在一个输入框里是唯一的
     * （重复的收不进来），拿它当身份再查一次下标最稳。
     */
    function beginEditByTag(tag) {
        // 反向控制 `__ofaiChipNoInlineEdit`（**只有测试台会设置**，生产永不设置）：
        // 点文字不进入编辑，装回"芯片只有 × 能删"的旧行为 ——
        // 用来证明"点芯片文字会出现就地编辑框"那一组断言真的在盯。
        if (globalThis.__ofaiChipNoInlineEdit === true) return;
        // 点芯片说明用户已经选定要改哪一条了，候选面板（"从用过的标签里挑"）留着只会挡路。
        // 这里必须自己收：起点是 mousedown + preventDefault，主输入框不会失焦，也就没人替我们收。
        hidePop();
        // 已经在这一条上了就别重来：重来会重新 render()，把用户刚改到一半的字和全选状态冲掉。
        if (editingIndex >= 0 && items[editingIndex] === tag) return;
        const pending = flushEdit();
        const at = items.indexOf(tag);
        if (at < 0) {
            // 那一条正好被上一次落定删掉了（改成空 = 删）。重画一下把编辑框收掉就完事。
            render();
            if (pending) emit();
            return;
        }
        editingIndex = at;
        render();
        if (pending) emit();
        // render() 刚把编辑框建出来，这里给它焦点并**全选**：用户接下来的打字应当整体替换，
        // 而不是追加在原文字后面（改名场景下追加几乎从来不是他要的）。
        try { editEl.focus(); } catch { /* 聚焦失败也照样是编辑态，用户点一下就行 */ }
        try { editEl.select(); } catch { /* 选不中顶多是追加而不是替换，不影响功能 */ }
    }

    /** 收一个词。空串 / 重复 / 超上限都直接忽略（不弹东西，不值得打断）。 */
    function add(raw) {
        // 先把可能正在进行的就地改名落定：add() 最后要 render()，而 render() 会把编辑框
        // 整个重建。不先落定就等于把用户刚敲进去的半截改名悄悄吞掉，还留下一个没人管的编辑框。
        const flushed = flushEdit();
        if (flushed) emit();
        // 反向控制 `__ofaiChipNoSplit`（**只有测试台会设置**，生产永不设置）：
        // 不按分隔符拆，把"一次只能收一个词"的旧行为装回去 ——
        // 用来证明"粘贴一串逗号分隔的文本会一次拆成多个"那条断言真的在盯。
        const whole = String(raw || '').trim();
        const parts = (globalThis.__ofaiChipNoSplit === true)
            ? (whole ? [whole] : [])
            : whole.split(CHIP_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
        let changed = false;
        for (const p of parts) {
            if (items.includes(p)) continue;
            if (items.length >= maxTags) {
                if (typeof onOverflow === 'function') onOverflow(maxTags);
                break;
            }
            items.push(p);
            changed = true;
        }
        if (changed) {
            input.value = '';
            render();
            emit();
            // 加完之后接着把剩下的候选摆出来：输入框已经清空、光标还在里面，正好就是
            // "聚焦且空 ⇒ 全显示"那个状态（用户多半要连着加几个标签，别让他每加一个都重来一遍）。
            refreshAfterAdd();
        } else if (flushed) {
            render();
        }
        return changed;
    }

    /** 把输入框里没提交的半截词收进去。 */
    function commitPending() {
        if (input.value.trim()) add(input.value);
    }

    input.onkeydown = (e) => {
        // Esc：收起候选栏并**压住**它（理由见 popSuppressed 那段注释）。注意是"先压住再收"：
        // 只收起不压住的话，用户接着敲的下一键又会让 oninput 把它弹回来，等于没关掉。
        if (e.key === 'Escape') {
            popSuppressed = true;
            hidePop();
            return;
        }
        if (e.key === 'Enter') {
            e.preventDefault();
            commitPending();
            return;
        }
        // 分隔符：直接吃进去。默认行为会让逗号留在框里，看起来像"没生效"。
        if (e.key === ',' || e.key === '，' || e.key === '、' || e.key === ';' || e.key === '；') {
            e.preventDefault();
            commitPending();
            return;
        }
        if (e.key === 'Backspace' && !input.value && items.length) {
            // 退格删最后一条之前也把就地改名落定：这条路同样会 render()，不落定就会
            // 把编辑框里改到一半的字冲掉（和 add() 里那一段是同一个理由）。
            const flushed = flushEdit();
            items.pop();
            render();
            emit();
            if (flushed) emit();
        }
    };
    // 粘贴一串"a, b, c"：一次拆完，别让用户一个一个敲。
    input.onpaste = (e) => {
        const text = String((e.clipboardData && e.clipboardData.getData('text')) || '');
        if (!CHIP_SPLIT_RE.test(text)) return;      // 单个词走默认粘贴，光标行为更自然
        e.preventDefault();
        add(input.value + text);
    };
    // 失焦**不再提交**（改了：原来是 `commitPending(); hidePop();`）。
    // 用户的场景：打了半截词，想先去别的设置项看一眼，一失焦那半截就被吞成了一个标签，
    // 而且他多半没发现 —— 直到发现 AI 收到一个莫名其妙的标签。半截词是"还没提交的临时输入"，
    // 用户没说要它变成标签，就不该替他决定。所以失焦只收起候选面板，字原样留在输入框里，
    // 回来接着打完，回车照样成芯片。
    //
    // 有意接受的代价：**打了半截就跑去点保存，那半截不会被存下来**（getValue() 只读已经提交的
    // 芯片）。这里是有意选"没存上"而不是"静默变成标签"：没存上只是白打一次，静默变标签却会
    // 污染 AI 看到的那一行，而且用户几乎不可能自己发现是哪来的。
    // 反向控制 `__ofaiChipBlurCommit`（**只有测试台会设置**，生产永不设置）：
    // 把"失焦即提交"的旧行为装回去 —— 用来证明"失焦不吞半截词"那两条断言真的在盯。
    input.onblur = () => {
        if (globalThis.__ofaiChipBlurCommit === true) commitPending();
        hidePop();
    };

    // 聚焦 / 点击输入框：把候选摆出来。这是新交互的起点 —— 光标进框就该看到有哪些用过的标签，
    // 而不是先去右上角找一个按钮。**空框全显示，框里有字就按它筛**（框里那串字无论刚打的
    // 还是上次失焦留下的半截词，都是用户当下在找的东西，拿它当筛选条件是自然的）。
    // 这两条同时还要解掉 Esc 的压制：Esc 是"这一会儿别挡着"，不是"永久关掉"，
    // 用户用鼠标再点回来必须能重新展开。
    // 反向控制档**不挂**这三个处理器：那一档只认按钮，聚焦和打字都不许展开。
    if (!pickOnly) {
        input.onfocus = () => { popSuppressed = false; refreshPop(); };
        input.onclick = () => { popSuppressed = false; refreshPop(); };
        input.oninput = () => { refreshPop(); };
    }

    function hidePop() { pop.style.display = 'none'; }

    /**
     * 现取一批候选：suggest() → 去掉已经加进去的 → 再按 `need` 做大小写不敏感的子串筛选。
     *
     * 为什么现取：别处的标签随时在变（这是原来那个按钮的做法，保留）。
     * 为什么一定要去掉已经加进去的：面板就贴在输入框底下，列一个已经有了的标签出来，
     * 用户点它等于白点（add() 会按重复丢掉），看起来就是"点了没反应"。
     *
     * 返回 `[{ tag, tone }]`（不是字符串数组）：`tone` 是候选条目底色要用的那个分色标记，
     * 由调用方算好一起给（理由见 createChipInput 的 suggest 说明）。一律**先统一成对象**再往下走，
     * 免得后面每个用到候选的地方都要判断"这到底是字符串还是对象" —— 那种判断漏一处就是一处静默失效。
     * 纯字符串的候选补一个空 tone：它照旧是一条没有任何颜色类名的候选（老调用方的行为一个字没变）。
     * tone 只认白名单那四个值，别的一律当空 —— 一个拼错的 tone 不该变成一个不存在的类名糊在候选上。
     *
     * ⚠️ 子串筛选比的是 `tag` 文字，**不是对象**：`String({})` 是 '[object Object]'，
     * 拿对象去 includes() 的结果是"永远筛不出东西"（打字之后候选全没了，看起来像池子空了）。
     */
    function freshPool(need) {
        let pool = [];
        try { pool = (typeof suggest === 'function' ? suggest() : []) || []; } catch { pool = []; }
        const q = String(need == null ? '' : need).trim().toLowerCase();
        return (Array.isArray(pool) ? pool : [])
            .map((it) => {
                // 字符串 / { tag, tone } 两种都收；其余形状（null、数字、没有 tag 的对象）直接丢，
                // 而不是兜一个 '[object Object]' 出来让用户去点。
                if (it && typeof it === 'object') {
                    const t = String(it.tag == null ? '' : it.tag).trim();
                    const tn = String(it.tone == null ? '' : it.tone);
                    return { tag: t, tone: ['pos', 'neg', 'both'].includes(tn) ? tn : '' };
                }
                return { tag: String(it == null ? '' : it).trim(), tone: '' };
            })
            .filter((it) => it.tag && !items.includes(it.tag))
            .filter((it) => !q || it.tag.toLowerCase().includes(q));
    }

    /**
     * 画一批候选。**空列表直接收起** —— 一个空白框比不弹更让人困惑
     * （用户原话：没有匹配就收起面板，不要弹个空壳）。
     * `emptyHint` 只给反向控制那条旧路用：老按钮弹出来的是一句"还没有别处用过的标签"的提示，
     * 复现旧行为就得连它一起复现，不然那一档就不是原来那个样子了。
     */
    function paint(fresh, emptyHint) {
        pop.textContent = '';
        if (!fresh.length) {
            if (!emptyHint) { hidePop(); return; }
            pop.appendChild(el('div', 'ofai-chips-empty', '还没有别处用过的标签'));
            pop.style.display = '';
            return;
        }
        fresh.forEach(({ tag, tone }) => {
            // 反向控制 `__ofaiChipOneTone`（**只有测试台会设置**，生产永不设置）：
            // 候选条目一个 tone 类名都不加，装回"候选全是一个颜色"的旧样子 —— 用来证明
            // "正面候选带 ofai-chips-sug-pos、负面带 sug-neg、两边都有带 sug-both"那几条断言真的在盯。
            // 这一支只是"少加几个类名"，自己就能干净走完（反向控制不许自己抛错）。
            const item = el('button', 'ofai-chips-sug'
                + (!globalThis.__ofaiChipOneTone && tone ? ' ofai-chips-sug-' + tone : ''), tag);
            item.type = 'button';
            // ⚠️ 必须用 mousedown + preventDefault，不能等 click：click 之前先来 blur，
            // 而 blur 里我们收起面板；一个被收起的面板里的条目不再是"可见元素"，
            // click 便永远收不到 —— 表现就是"候选项点不动"。
            // preventDefault 的另一半作用：别让条目把焦点从输入框抢走（抢了同样先 blur 再收面板）。
            // 不抢焦点还顺手满足了用户要的那条：点完候选项，光标仍留在输入框里。
            // 点进去的是 **tag 文字**（不是那个对象）：add() 只认字符串，把对象喂给它，
            // 加出来的芯片文字会是 '[object Object]'。
            item.onmousedown = (ev) => {
                ev.preventDefault();
                add(tag);
            };
            pop.appendChild(item);
        });
        pop.style.display = '';
    }

    /**
     * 按输入框**当前**内容刷新候选栏。聚焦、点击、打字、加完一个标签全走它，
     * 所以"什么时候该开、开出来是什么"只有这一处定义（几处各写一份必定会走岔）。
     */
    function refreshPop() {
        if (pickOnly) return;
        if (popSuppressed) return;
        paint(freshPool(input.value), false);
    }

    /**
     * 加完东西之后接着摆候选。只在**光标还在这个输入框里**时做：连着加几个标签时它是帮手，
     * 而 add() 也可能被别处或程序性调用，那种时候凭空弹一个面板出来只会挡路。
     */
    function refreshAfterAdd() {
        if (document.activeElement !== input) return;
        refreshPop();
    }

    // 反向控制那一档的旧按钮：点一下开/关，展开的是**全部**候选，不拿输入框里的字筛选。
    if (pick) {
        pick.onmousedown = (e) => {
            // 不让按钮抢焦点：抢了的话输入框（以及可能正在进行的就地改名）会先失焦，
            // 而失焦会把刚打开的候选面板收掉 —— 顺序上就是"点一下什么都看不到"。
            e.preventDefault();
            if (pop.style.display !== 'none') { hidePop(); return; }
            paint(freshPool(''), true);
        };
    }

    root.appendChild(list);
    // 输入框**先挂进去**再画芯片：render() 用的是 `insertBefore(chip, input)`，
    // input 自己得先在这个列表里（第一次画的时候尤其要注意）。
    list.appendChild(input);
    root.appendChild(pop);
    // 按钮只在反向控制档下存在（见上面 pickOnly 那段），默认档的节点树里根本没有它。
    if (pick) root.appendChild(pick);

    render();
    return {
        root,
        getValue: snapshot,
        setValue(v) {
            items = Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean) : [];
            // 外面整份替换（设置面板重新载入那一类）：正在进行的就地编辑作废。
            // 它针对的是旧那份数据里的某一条，留着只会把改名落到错的条目上。
            editingIndex = -1;
            editEl = null;
            muted = true;
            input.value = '';
            render();
            muted = false;
        },
    };
}
