# 第三方组件与许可

本发行包包含或改编了以下第三方作品。各第三方组件适用其自己的许可，而不是项目主许可。

| 组件 | 用途 | 位置 | 许可 |
| --- | --- | --- | --- |
| rough-notation | 正文手绘下划线 | `vendor/rough-notation.iife.js` | MIT，全文见 `vendor/rough-notation.LICENSE` |
| Lucide 图标（v1.77.0） | 界面 SVG 图标路径 | `ui/icons.js` | ISC；部分图标源自 Feather（MIT），全文见 `vendor/LUCIDE.LICENSE.txt` |
| Pyodide（314.0.8） | 浏览器内 Python 运行时加载器与 Micropip | `vendor/pyodide/` | MPL-2.0，全文见 `vendor/pyodide/LICENSE`；Micropip 0.11.1 及随 wheel 附带的许可原文一并在目录中 |
| CPython（3.14.2）标准库 | Pyodide 的 Python 标准库 | `vendor/pyodide/python_stdlib.zip` | PSF License，全文见 `vendor/pyodide/CPYTHON-LICENSE.txt` |
| bashkit-wasm（0.24.0） | 浏览器内 bash 解释器 | `vendor/bashkit/` | MIT，全文见 `vendor/bashkit/LICENSE`；NOTICE 与相关第三方许可见同目录 `NOTICE`、`THIRD_PARTY_LICENSES/` |

## 内置运行文件

本分支随附的运行文件：Python（Pyodide）、bash（bashkit）。它们随扩展安装；使用时只从扩展自身目录读到浏览器内存，不由 CDN 下载。脚本主动联网装包或访问网页与运行文件随包是两回事。

Lucide 图标按实际使用清单保留 Feather 的 MIT 声明；rough-notation 与 v86 的许可原文随包分发，不要删除。
