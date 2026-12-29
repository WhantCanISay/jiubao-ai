## 酒保AI `jiubao-ai`

**在 SillyTavern 侧栏里，让 AI 帮你查资料、改设定、写代码、改聊天、查问题。**

酒保是 SillyTavern 的前端扩展：它在侧栏里提供一个独立的 AI 对话工作区，不打断你正在进行的角色扮演，也不替代 SillyTavern。

## 使用前留意

> [!WARNING]
> 新工作区默认采用严格沙盒：页面访问、其他扩展访问和 AI 修改权限均关闭，**AI 调用 Python、bash、Linux 虚拟机的开关也默认关闭**。需要计算时，请在「设置 → 权限 → 工作区权限」中按工作区开启「允许 AI 调用 Python / bash / Linux」；它是可读写当前工作区、可联网的原生运行时，不是页面沙盒。即使开启，只有同时打开「允许 AI 修改权限文件」，AI 才能改工作区权限。**脚本胶囊和启用 EJS 时运行的脚本与 SillyTavern 页面同权**，能读取页面内存，包括你的 API 密钥。请只运行来源可信的脚本。

Python、bash 等运行时可以联网，模型输出或抓取到的内容也可能诱导 AI 调用工具。浏览器内的本地工作区、临时文件和同步缓存按酒馆确认的登录账号隔离；在同一浏览器配置中切换账号时，请让酒馆正常重新载入页面，不要在旧标签页里并发使用另一个账号。旧版无账号后缀的共享库不会自动迁移、删除或分配给先登录的账号，请先自行备份确有需要的旧资料。

## 能做什么

- **独立工作区**：在侧栏和 AI 对话，查资料、整理设定、写代码；支持文件浏览、编辑、预览和任务清单。
- **帮你改 SillyTavern 内容**：聊天楼层、世界书、预设、角色卡、正则和扩展设置。工作区文件与当前楼层可直接写入，其他区域先给你看改动再应用。
- **运行时随包带齐**：JavaScript 沙盒、Python（Pyodide）、bash（bashkit），以及 32 位 Linux 虚拟机，不用另装运行环境。AI 默认只能用隔离的 JavaScript；其余三种须由用户按工作区开启。
- **文本引用**：看到想追问的段落、设定或代码，不用复制粘贴，选中后点击引用就能给到酒保。整个 SillyTavern 任意可选中位置均可被引用，无论引用来自哪个角落，酒保都能找到。

## 安装

打开 SillyTavern →「扩展」→「安装扩展」。**所有版本共用同一个安装地址：**

```text
https://github.com/WhantCanISay/jiubao-ai
```

| 版本（分支名） | 包含的运行时 | 总大小 |
| --- | --- | ---: |
| 全量版 `main`（可不填） | JavaScript 沙盒、Python、bash、Linux 虚拟机 | 38.31 MiB |
| 无 bash `no-bash` | JavaScript 沙盒、Python、Linux 虚拟机 | 30.76 MiB |
| 无 Linux `no-linux` | JavaScript 沙盒、Python、bash | 26.30 MiB |
| 无 Python `no-py` | JavaScript 沙盒、bash、Linux 虚拟机 | 25.27 MiB |
| 仅 Python `no-bash-no-linux` | JavaScript 沙盒、Python | 18.75 MiB |
| 仅 Linux 虚拟机 `no-py-no-bash` | JavaScript 沙盒、Linux 虚拟机 | 17.72 MiB |
| 仅 bash `no-py-no-linux` | JavaScript 沙盒、bash | 13.26 MiB |
| 仅 JS 沙盒 `js-only` | JavaScript 沙盒 | 5.71 MiB |

安装完成后 SillyTavern 会自动刷新。表中为解压后占用大小。离线安装可从 [Releases](https://github.com/WhantCanISay/jiubao-ai/releases) 下载对应 ZIP，解压到 `data/<你的 SillyTavern 用户名>/extensions/jiubao-ai/`。

## 许可

[AGPL-3.0-only](LICENSE) · 第三方组件与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
