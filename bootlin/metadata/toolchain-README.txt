x86-i686--uclibc--bleeding-edge-2024.02-1

This is a toolchain provided by the https://toolchains.bootlin.com/
service. This toolchain was built using Buildroot.

The complete source code for all components of the toolchain can be
found at http://toolchains.bootlin.com/downloads/releases/sources/.

The complete license text of all components of the toolchain can be
found at http://toolchains.bootlin.com/downloads/releases/licenses/.

This toolchain is based on:

    gcc                  version     13.2.0
    binutils             version       2.42
    gdb                  version       14.1
    uclibc               version     1.0.45

For those who would like to reproduce the toolchain, you can just
follow these steps:

    git clone https://github.com/bootlin/buildroot-toolchains.git buildroot
    cd buildroot
    git checkout toolchains.bootlin.com-2024.02.1

    curl http://toolchains.bootlin.com/downloads/releases/toolchains/x86-i686/build_fragments/x86-i686--uclibc--bleeding-edge-2024.02-1.defconfig > .config
    make olddefconfig
    make
    make sdk
