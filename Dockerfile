FROM docker.io/denoland/deno:2.9.7 AS deno

# Build on the target platform: the Rust library must match the bundled Deno.
# Keep the Rust toolchain in sync with .github/workflows/release-binary.yml.
FROM docker.io/library/rust:1.99.1-bookworm AS native-build
WORKDIR /build
COPY --from=deno /usr/bin/deno /usr/local/bin/deno
COPY native/turso-ffi ./native/turso-ffi
COPY tools/native-build.sh tools/native-source-bytes.ts ./tools/
RUN sh tools/native-build.sh && rm -rf .native-cache

FROM deno AS app-build
WORKDIR /build
COPY deno.json deno.lock cli.ts main.ts ./
COPY api ./api
COPY defaults ./defaults
COPY tools ./tools
COPY web ./web
COPY --from=native-build /build/.native/libturso_ffi.so ./.native/libturso_ffi.so
RUN deno task build:web && sh tools/build-binary.sh && \
    mv dist/communico-linux-"$(uname -m | sed 's/^aarch64$/arm64/')" dist/communico

FROM docker.io/library/debian:bookworm-slim AS runtime
LABEL org.opencontainers.image.source="https://github.com/thrudhame/communico"
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates openssl gpg gpg-agent curl jq gosu libcap2-bin && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --gid 1000 communico && \
    useradd --uid 1000 --gid 1000 --home-dir /data --shell /usr/sbin/nologin communico && \
    install -d -o communico -g communico -m 0750 /data

COPY --from=app-build /build/dist/communico /usr/local/bin/communico
COPY --chmod=755 deploy/docker/entrypoint.sh /usr/local/bin/communico-entrypoint.sh
COPY --chmod=755 deploy/docker/healthcheck.sh /usr/local/bin/communico-healthcheck.sh
RUN setcap cap_net_bind_service=+ep /usr/local/bin/communico

ENV HOME=/data \
    COMMUNICO_CONFIG=/data/communico.toml \
    COMMUNICO_SETUP_DEFAULT_ADMIN_BIND=0.0.0.0
WORKDIR /data
VOLUME ["/data"]
EXPOSE 80 443 8000 8008 8009 8443 8448
HEALTHCHECK --interval=15s --timeout=10s --start-period=30s \
    CMD ["/usr/local/bin/communico-healthcheck.sh"]
ENTRYPOINT ["/usr/local/bin/communico-entrypoint.sh"]
