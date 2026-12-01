# syntax=docker/dockerfile:1

FROM rust:1.88-bookworm AS rust-builder

WORKDIR /source
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN --mount=type=cache,id=omnicli-recording-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=omnicli-recording-target,target=/source/target \
    cargo build --locked --release && \
    cp target/release/omnicli /tmp/omnicli

FROM node:24-bookworm AS bridge-builder

WORKDIR /source
# agent-sdk is an npm workspace; the root lockfile owns its dependencies.
COPY package.json package-lock.json ./
COPY agent-sdk/package.json ./agent-sdk/
RUN --mount=type=cache,id=omnicli-recording-npm,target=/root/.npm npm ci
COPY agent-sdk/tsconfig.json ./agent-sdk/
COPY agent-sdk/src ./agent-sdk/src
RUN npm --prefix agent-sdk run build && npm prune --omit=dev

FROM oven/bun:1.3.14 AS bun-runtime

FROM ghcr.io/charmbracelet/vhs:latest

COPY --from=rust-builder /tmp/omnicli /usr/local/bin/omnicli
COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/omnicli-bridge-bun
COPY --from=bridge-builder /source/agent-sdk/package.json /opt/omnicli/agent-sdk/package.json
COPY --from=bridge-builder /source/agent-sdk/dist /opt/omnicli/agent-sdk/dist
COPY --from=bridge-builder /source/node_modules /opt/omnicli/node_modules
RUN chmod +x /usr/local/bin/omnicli /usr/local/bin/omnicli-bridge-bun && mkdir -p /root/.claude

WORKDIR /workspace/omni-code-cli
ENTRYPOINT ["/usr/bin/vhs"]
CMD ["/recording/demo.tape"]
