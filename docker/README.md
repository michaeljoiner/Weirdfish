# docker

`Dockerfile` is the build container (`ovaltine-build`): Ubuntu 24.04 on arm64 with the kernel and image build tools.
It runs natively on an Apple silicon Mac under colima or on arm64 Linux; there is no cross toolchain.

```sh
docker build -t ovaltine-build docker/
```

What runs in it: [docs/INSTALL.md](../docs/INSTALL.md), section 8.
