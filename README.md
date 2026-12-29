# 酒保 1.0 · Linux 镜像源码与构建材料索引

`linux-source-1.0` 是轻量的源码材料分支，只保存配置、补丁、许可原文、来源记录、哈希清单和核验脚本。**原始上游归档不进入 Git 历史**；它们作为 GitHub Release `v1.0.0` 的附件单独提供。这个分支不是酒保的安装分支，各上游组件仍保留自己的许可。

## 需要下载什么

到本仓库 Releases 的 `v1.0.0` 下载两个源码附件（名称、大小与 SHA-256 也记录在 [`ARCHIVES.json`](ARCHIVES.json)）：

| Release 附件 | 上传字节数 | SHA-256 | 内容 |
| --- | ---: | --- | --- |
| `jiubao-1.0.0-buildroot-inputs.tar.gz` | 398,047,623 | `d1241a4dd694c3db027aaa50e20b1cbaf540238de08ef2dd038a1a6a54ce45ee` | Buildroot 2024.05.2 自身，加上该配置实际下载闭包：50 个原始归档，解包后 398,404,216 字节 |
| `jiubao-1.0.0-bootlin-sources.tar.gz` | 342,120,816 | `8d2492de8bbd17285bdca38df75bf6c1fe8dc0634220a81f848cf87fe0e8716c` | Bootlin 官方清单内的 22 个组件源码归档，以及对应历史构建配方 1 个，共 23 个；解包后 342,044,355 字节 |

两个附件合计 **740,168,439 字节**，解包后共 **73 个原始归档／740,448,571 字节**。外层的 `tar.gz` 只是为了方便作为两个附件下载；里面的上游归档保持原始字节，没有再改写、替换或重新压缩内容。Git 分支本身不含这些大归档。

## 取回与校验

先在本分支根目录校验下载到的两个附件（Python 3，仅标准库）：

```sh
python scripts/verify_sources.py --assets /path/to/downloaded
```

再把两个附件解到**同一个目录**。它们都使用同一个顶层目录 `jiubao-linux-source-1.0.0/`，解包内容会合并：

```sh
mkdir -p /tmp/jiubao-source-raw
tar -xzf /path/to/downloaded/jiubao-1.0.0-buildroot-inputs.tar.gz -C /tmp/jiubao-source-raw
tar -xzf /path/to/downloaded/jiubao-1.0.0-bootlin-sources.tar.gz -C /tmp/jiubao-source-raw
python scripts/verify_sources.py --sources /tmp/jiubao-source-raw/jiubao-linux-source-1.0.0
```

第二条核验会逐个检查 73 个原始归档的字节数和 SHA-256，预期结尾为 `Verified 73 raw upstream archives, 740448571 bytes.`。本分支的[`SHA256SUMS`](SHA256SUMS)另校验分支内每个文件。`ARCHIVES.json` 是机器可读清单：`assets` 记录两个附件，`archives` 记录每个上游归档属于哪个附件、原始路径、字节数和 SHA-256。

## 镜像是哪来的

- 随包文件：`bin/buildroot-bzimage68.bin`，10,068,480 字节，SHA-256 `507a759c70ab7a490a233be454d0b5b88bc667956a410b531cb4edc091e2eb1c`。
- 这是 v86 作者发布、由 UPB‑CS‑ISO/v86-images 原样转载的预构建 Buildroot i686 镜像。酒保没有修改这个上游镜像，也没有在本次整理中自行编译它。
- 启动日志报告 Linux `6.8.12`、i686、`PREEMPT_DYNAMIC`，编译器为 Bootlin i686 工具链 GCC 13.2.0，BusyBox 为 1.36.1。来源快照在 `references/`。
- `configs/buildroot-i686-uclibc.config`、`configs/linux-6.8.12.config` 和 `configs/rootfs.patch` 是从 `copy/v86#725` 公开镜像提取材料整理的配置与补丁，不是上游签发的逐位复现证明。

## Buildroot 闭包（附件一）

以 `configs/buildroot-i686-uclibc.config` 为配置，实际运行 Buildroot 自己的 `make source`，下载目标返回 **exit 0**，得到附件一中的 49 个下载归档，共 390,930,387 字节。附件同时带上官方 Buildroot 2024.05.2 原始源码归档（SHA-256 `f1eb7db083c5bfce0a9da7418edb6624b2145935449f1499402318f101f1cf63`），所以附件一共 50 个原始归档。

闭包既包括目标软件 Linux、BusyBox、Lua、curl/libcurl、util-linux、kmod、NTP、网络和抓包工具等，也包括该配置选中的宿主构建工具与依赖。Buildroot 在下载时逐项校验了其源码树内的 `.hash` 声明。

本次只导出源码，没有在 Windows 上编译。为让官方下载规则能在这台没有 GNU 主机构建工具链的机器上运行，只在临时解压副本里绕过了与下载无关的主机依赖检查、去掉了单进程不需要的锁、修正了路径传递；没有改配置、包选择、版本、官方地址或哈希验证。分支提供的是原始 Buildroot 归档，实际编译应在 Linux 上使用未修改的原始源码。

`buildroot/dl/toolchain-external-bootlin/x86-i686--uclibc--bleeding-edge-2024.02-1.tar.bz2` 是 Buildroot 下载的**预编译工具链二进制**，不是源码。Buildroot 下载所得 SHA-256 与 Bootlin 官方声明一致：`510ca03d4d8952bdc91ebc5ac3c9ab5019f519d174071e88f566ae9746098d29`。保留它是为了校验和离线重建；它的对应源码在附件二。两附件共约 705.9 MiB，其中这个二进制约 152.3 MiB。

## Bootlin 工具链对应源码（附件二）

实际预编译工具链根目录所带 `README.txt` 写明，全部组件源码位于 Bootlin 官方的 `/downloads/releases/sources/`；包内 `summary.csv` 与官网提供的该文件 SHA-256 同为 `b0ff6ed19a6b75ce72bd380d66f93bd933438707ce2b29066c2883da2332e722`。本分支沿该官方线索归档：

- **22 个不重复组件源码归档，共 335,538,574 字节**：GCC 13.2.0、binutils 2.42、GDB 14.1、uClibc‑ng 1.0.45、Linux headers 5.15.149、binutils 2.41 的 libiberty，以及构建所需 Python、GMP、MPFR、MPC、expat、ncurses、libffi、zlib、autoconf/automake/libtool、pkgconf、patchelf 等。22 个归档的 SHA-256 全部独立对上历史配方 tag 仓库的包哈希声明，而且都通过归档成员读取测试。
- **1 个历史构建配方归档，6,505,781 字节**：官方 `bootlin/buildroot-toolchains` 仓库 tag `toolchains.bootlin.com-2024.02.1`，提交 `e2962af957ec814d01dc6bd7ff8daa68510bdb37`。上游 README 给出的复现方法是 checkout 该 tag，以其 defconfig 为 `.config`，运行 `make` 和 `make sdk`。归档 SHA-256 为 `091186c518e3bb54229746951889ea46ad6f8c5710502b261c844fca96e85e71`。
- `bootlin/licenses/`：从 Bootlin 官方许可端点保存的 **38 个许可/版权原文文件**，保留按组件的目录。
- `bootlin/metadata/`：工具链内嵌及官网对应的 README、defconfig、summary、官方工具链 SHA-256、配方仓库 README，以及 `PROVENANCE.json`。后者也说明二进制与官方哈希一致、两份 summary 字节相同。
- `bootlin/site-snapshot-2026-12-29/`：整理当天从官方 `/sources/` 另行保存的 96 个小文件（补丁和版本辅助文件，共 458,661 字节）。官网某些包目录的补丁可能后来追加，所以这只是**后来日期的官方补充快照**，不冒充 2024 年 2 月构建时的冻结补丁集；历史配方以附件二中的 tag 源码归档为准。

## 尝试重建

解包并校验两个附件后，在 Linux 主机上可按上游公开材料尝试（这些是整理出的步骤；**本次没有实际执行完整 Linux 编译，也没有验证生成的镜像与上游逐位一致**）：

```sh
RAW=/tmp/jiubao-source-raw/jiubao-linux-source-1.0.0
cd "$RAW"
tar -xf buildroot/source/buildroot-2024.05.2.tar.gz
cd buildroot-2024.05.2
cp /path/to/this/branch/configs/buildroot-i686-uclibc.config .config
cp /path/to/this/branch/configs/linux-6.8.12.config linux-config
patch -p1 < /path/to/this/branch/configs/rootfs.patch
export BR2_DL_DIR="$RAW/buildroot/dl"
make olddefconfig
make
# 预期镜像路径：output/images/bzImage
```

主 Buildroot 会优先使用闭包里的官方预编译工具链，通常不需要先重编 Bootlin 工具链。若要从源码重建工具链，解压附件二中的 `bootlin/sources/buildroot/buildroot-toolchains-2024.02.1.tar.gz`，按其中 README 和 `bootlin/metadata/toolchain.defconfig` 操作。

## 结论的边界

已经完成：实际 Buildroot `make source` 配置闭包、Bootlin 官方清单内全部组件源码与历史配方、官方许可文本的收集；原始归档哈希、附件解包内容、分支文件校验均有机器记录。本次没有在 Linux 上编译完整内核/rootfs，也没有证明能逐位重现上游 bzImage；不能把“对应源码材料已收齐并校验”写成“已经重新造出相同成品”。各软件包继续受各自许可约束，上游源码中的公开作者邮箱和构建路径不是本机隐私。
