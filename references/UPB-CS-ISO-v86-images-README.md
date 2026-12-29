# v86-images

Disk and kernel images for the [v86](https://github.com/copy/v86) emulator, used by the
interactive lectures of the *Introduction to Operating Systems* (ISO / USO) course at
Politehnica Bucharest ("A real Linux" page of
[lecture 02](https://linux-101.wyliodrin.com/courses/02-files-management/index.html#sandbox/linux)).

The files are served to the browser by jsDelivr, which allows any website to load them:

```
https://cdn.jsdelivr.net/gh/UPB-CS-ISO/v86-images@1.0/buildroot-bzimage68.bin
```

Always use a tag (`@1.0`), never a branch: a tag keeps the same file for every student.

## Files

| File | What it is | Size | SHA-256 |
|---|---|---|---|
| `buildroot-bzimage68.bin` | Linux 6.8.12 `bzImage` with a Buildroot root file system (BusyBox) built into it, as an initramfs | 10 068 480 bytes | `507a759c70ab7a490a233be454d0b5b88bc667956a410b531cb4edc091e2eb1c` |

## Where it comes from

`buildroot-bzimage68.bin` is the Buildroot Linux image of the v86 project, by Fabian Hemmer,
downloaded unchanged from `https://i.copy.sh/buildroot-bzimage68.bin` (the image server of
[copy.sh/v86](https://copy.sh/v86/)). It is copied here because `i.copy.sh` only serves its
images to copy.sh.

For how the v86 images are built, see the [v86 repository](https://github.com/copy/v86).

## Licenses

The image contains free software, each part under its own license:

- the Linux kernel: GPL-2.0, sources at <https://www.kernel.org> (version 6.8.12)
- BusyBox and the other Buildroot packages: GPL-2.0 and other free licenses, sources through
  <https://buildroot.org>
- v86 itself (not in this repository): BSD-2-Clause, <https://github.com/copy/v86>
