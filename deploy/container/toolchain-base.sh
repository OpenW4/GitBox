#!/bin/sh
# What the toolchain images (Containerfile.*) share. Their bases are Docker Hardened Images, dev variants of Debian 13,
# which carry a shell and apt and little else. The images used to start from docker.io/library/rust and node, which are
# built on buildpack-deps; this installs the packages those carried (compilers, git, python3 and the common -dev
# libraries, and gzip, which dhi.io/node lacks), so a build finds what it found before.
#
#   toolchain-base.sh             the packages only (the Node image, whose base has Node)
#   toolchain-base.sh TOOLCHAIN   and rustup with that Rust toolchain (1.100.0, stable) as the default
#
# dhi.io/rust has no rustup: its one compiler has no wasm32 or Windows target and no nightly, and it is not the build the
# CI runners' compile cache is keyed on. So the Rust images take Debian from dhi.io/debian-base and Rust from rustup,
# laid out as in the official Rust image, at the paths AutoCraft's steps name (/usr/local/rustup, /usr/local/cargo): the
# Containerfile sets RUSTUP_HOME, CARGO_HOME and PATH.
set -eux

apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl gnupg netbase sq wget \
  git mercurial openssh-client subversion procps \
  autoconf automake bzip2 default-libmysqlclient-dev dpkg-dev file g++ gcc imagemagick libbz2-dev libc6-dev \
  libcrypt-dev libcurl4-openssl-dev libdb-dev libevent-dev libffi-dev libgdbm-dev libglib2.0-dev libgmp-dev \
  libjpeg-dev libkrb5-dev liblzma-dev libmagickcore-dev libmagickwand-dev libmaxminddb-dev libncurses5-dev \
  libncursesw5-dev libpng-dev libpq-dev libreadline-dev libsqlite3-dev libssl-dev libtool libwebp-dev libxml2-dev \
  libxslt-dev libyaml-dev make patch unzip xz-utils zlib1g-dev \
  python3 gzip
rm -rf /var/lib/apt/lists/*
# A stock Debian has it; dhi.io/debian-base does not, and the Containerfiles install into it.
mkdir -p /usr/local/bin

[ "$#" -gt 0 ] || exit 0

: "${RUSTUP_HOME:?the Containerfile sets RUSTUP_HOME}" "${CARGO_HOME:?the Containerfile sets CARGO_HOME}"
rustup=1.29.3
case "$(uname -m)" in
  x86_64) sum=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 ;;
  aarch64) sum=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282 ;;
  *) echo "no rustup build for $(uname -m)" >&2; exit 1 ;;
esac
host="$(uname -m)-unknown-linux-gnu"
curl -fsSL -o /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/$rustup/$host/rustup-init"
echo "$sum  /tmp/rustup-init" | sha256sum -c -
chmod +x /tmp/rustup-init
/tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain "$1" --default-host "$host"
rm /tmp/rustup-init
# As in the official image: a derived image adds components as its own user (src/worker/environment.ts).
chmod -R a+w "$RUSTUP_HOME" "$CARGO_HOME"
rustup --version
cargo --version
rustc --version
