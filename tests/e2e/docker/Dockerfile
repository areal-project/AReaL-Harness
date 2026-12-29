ARG BASE_IMAGE=alpine:3.22.4
ARG RUST_IMAGE=rust:1.100-alpine
ARG BUILD_PROFILE=release

FROM ${RUST_IMAGE} AS chef

RUN apk add --no-cache git build-base cmake python3 curl xz
# 固定官方预编译工具及摘要，避免在 CI 现场 cargo install。
RUN case "$(uname -m)" in \
      x86_64) chef_target=x86_64-unknown-linux-musl; chef_sha=aca691abfbfbbe00d482e0ed2249eec3091b65e96a0ce92947fb5b254d48b16d ;; \
      aarch64) chef_target=aarch64-unknown-linux-musl; chef_sha=cd59b90fce5fa84c4189648fec33404ec5491791eebdb812df5e7fca8336408d ;; \
      *) echo "unsupported cargo-chef architecture" >&2; exit 1 ;; \
    esac \
    && curl --fail --silent --show-error --location \
      "https://github.com/LukeMathWalker/cargo-chef/releases/download/v0.1.78/cargo-chef-${chef_target}.tar.xz" -o /tmp/cargo-chef.tar.xz \
    && echo "${chef_sha}  /tmp/cargo-chef.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/cargo-chef.tar.xz -C /usr/local/bin --strip-components=1 \
    && rm /tmp/cargo-chef.tar.xz
WORKDIR /src

FROM chef AS planner
COPY upstream/pins.json ./upstream/pins.json
COPY Cargo.toml Cargo.lock ./
COPY core ./core
COPY clients/client-core ./clients/client-core
COPY clients/client-transport ./clients/client-transport
COPY clients/cli ./clients/cli
COPY clients/tui ./clients/tui
COPY runtime ./runtime
COPY scripts/launch.py ./scripts/launch.py
COPY scripts/install.py ./scripts/install.py
RUN cargo chef prepare --recipe-path /src/recipe.json

FROM chef AS runtime-builder
ARG BUILD_PROFILE
# 仅清单与锁文件决定依赖层；普通源码变化复用已编译的第三方依赖。
COPY --from=planner /src/recipe.json /src/recipe.json
RUN cargo chef cook --locked --profile "${BUILD_PROFILE}" --recipe-path /src/recipe.json \
    -p areal-runtime -p areal-runtime-fs -p areal-runtime-exec-native -p areal-cli
COPY upstream/pins.json ./upstream/pins.json
COPY Cargo.toml Cargo.lock ./
COPY core ./core
COPY clients/client-core ./clients/client-core
COPY clients/client-transport ./clients/client-transport
COPY clients/cli ./clients/cli
COPY clients/tui ./clients/tui
COPY runtime ./runtime
COPY scripts/launch.py ./scripts/launch.py
COPY scripts/install.py ./scripts/install.py
COPY schemas/provider-config/definitions.json ./schemas/provider-config/definitions.json
COPY schemas/areal-core-v1.json ./schemas/areal-core-v1.json
COPY schemas/areal-host-protocol-v1.json ./schemas/areal-host-protocol-v1.json
COPY skills/native-swarm/SKILL.md ./skills/native-swarm/SKILL.md
COPY clients/gui/packages/workbench/assets ./clients/gui/packages/workbench/assets
RUN cargo build --locked --profile "${BUILD_PROFILE}" -p areal-runtime -p areal-runtime-fs -p areal-runtime-exec-native -p areal-cli

FROM runtime-builder AS runtime-tests

# 与正式运行镜像一致提供 /bin/bash；Git 凭据回归使用临时 agent 与签名密钥，只在测试镜像安装 SSH 客户端。
RUN apk add --no-cache bash bubblewrap python3 coreutils openssh-client
RUN test -x /bin/bash && test -x /usr/bin/ssh-agent && test -x /usr/bin/ssh-keygen && test -x /usr/bin/ssh-add
RUN cargo build --locked --profile ci -p areal-runtime -p areal-runtime-fs \
    && cargo test --locked --profile ci -p areal-runtime-exec-native -p areal-runtime --features areal-runtime/native-tests --no-run \
    && cargo test --locked --profile ci -p areal-engine --features native-tests --test provider_replay --no-run \
    && cargo test --locked --profile ci -p areal-app-server --test side_workspace_read --no-run
COPY tests/fixtures/mcp-server.py ./tests/fixtures/mcp-server.py
# Cargo 测试使用 profile 根目录的 reaper，另为平铺的预编译测试宿主准备同目录副本。
RUN cargo build --offline --locked --profile ci -p areal-runtime-exec-native --bin areal-runtime-reaper \
    && mkdir -p target/ci/deps \
    && install -m 755 target/ci/areal-runtime-reaper target/ci/deps/areal-runtime-reaper \
    && test -x target/ci/areal-runtime \
    && test -x target/ci/areal-runtime-fs \
    && test -x target/ci/deps/areal-runtime-reaper \
    && test -r tests/fixtures/mcp-server.py
ENV AREAL_REQUIRE_NATIVE=1
ENV AREAL_TEST_BIN_DIR=/src/target/ci
CMD ["sh", "-c", "result=0; cargo test --offline --locked --no-fail-fast --profile ci -p areal-runtime-exec-native -p areal-runtime --features areal-runtime/native-tests || result=$?; cargo test --offline --locked --profile ci -p areal-engine --features native-tests --test provider_replay || result=$?; cargo test --offline --locked --profile ci -p areal-app-server --test side_workspace_read -- --ignored || result=$?; exit $result"]

FROM ${BASE_IMAGE}

ARG BUILD_PROFILE
ARG CODEX_VERSION=0.145.0
ARG INSTALL_CODEX=1
ARG CLAUDE_CODE_VERSION=2.1.273
ARG INSTALL_CLAUDE_CODE=1
ARG INSTALL_DSH=0
ARG DSH_VERSION=0.1.2-alpha.5
ARG DSH_NODE_VERSION=22.23.2
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG CLAUDE_CODE_NPM_REGISTRY=https://registry.npmjs.org

USER root
ENV PATH="/opt/areal-node/node_modules/node/bin:/opt/areal-perf-tools/bin:${PATH}"

RUN if command -v apt-get >/dev/null; then \
      apt-get update \
      && apt-get install -y --no-install-recommends bash ca-certificates git nodejs npm python3 zstd bubblewrap \
      && rm -rf /var/lib/apt/lists/*; \
    elif command -v apk >/dev/null; then \
      apk add --no-cache bash ca-certificates git nodejs npm python3 zstd bubblewrap; \
    elif command -v dnf >/dev/null; then \
      dnf install -y bash python3.11 git zstd bubblewrap \
      && dnf clean all \
      && command -v node && command -v npm; \
    else \
      echo "unsupported base image: apt-get, apk or dnf is required" >&2; exit 1; \
    fi

RUN if [ "${INSTALL_CODEX}" = "1" ]; then \
      npm config set registry "${NPM_REGISTRY}" \
      && npm install --global --prefix /opt/areal-perf-tools "@openai/codex@${CODEX_VERSION}" \
      && npm cache clean --force \
      && codex --version; \
    fi

RUN if [ "${INSTALL_CLAUDE_CODE}" = "1" ]; then \
      npm install --global --prefix /opt/areal-perf-tools --registry "${CLAUDE_CODE_NPM_REGISTRY}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      && npm cache clean --force \
      && claude --version \
      && test "$(claude --version)" = "${CLAUDE_CODE_VERSION} (Claude Code)"; \
    fi

COPY --from=runtime-builder /src/target/${BUILD_PROFILE}/areal-runtime /usr/local/libexec/areal/areal-runtime
COPY --from=runtime-builder /src/target/${BUILD_PROFILE}/areal-runtime-fs /usr/local/libexec/areal/areal-runtime-fs
COPY --from=runtime-builder /src/target/${BUILD_PROFILE}/areal-runtime-reaper /usr/local/libexec/areal/areal-runtime-reaper
COPY --from=runtime-builder /src/target/${BUILD_PROFILE}/areal /usr/local/bin/areal
COPY tests/perf/runner /opt/areal-perf
COPY tests/perf/trace_metrics.py /opt/areal-perf/trace_metrics.py
COPY scripts/launch.py /opt/areal-launch/launch.py

RUN if [ "${INSTALL_DSH}" = "1" ]; then \
      if ! node -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)'; then \
        npm install --prefix /opt/areal-node --registry "${NPM_REGISTRY}" "node@${DSH_NODE_VERSION}"; \
      fi \
      && node -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)' \
      && npm install --prefix /opt/areal-dsh --registry "${NPM_REGISTRY}" "@deepseek-ai/dsh@${DSH_VERSION}" \
      && mkdir -p /opt/areal-perf-tools/bin \
      && ln -s /opt/areal-dsh/node_modules/.bin/dsh /opt/areal-perf-tools/bin/dsh \
      && dsh --version; \
    fi

ARG PERF_SOURCE_SHA256=unknown
LABEL org.opencontainers.image.title="AReaL-Harness local performance runner" \
      org.opencontainers.image.source="https://github.com/areal-project/AReaL-Harness" \
      org.opencontainers.image.version="${CODEX_VERSION}" \
      io.areal.perf.codex-installed="${INSTALL_CODEX}" \
      io.areal.perf.claudecode-installed="${INSTALL_CLAUDE_CODE}" \
      io.areal.perf.claudecode-version="${CLAUDE_CODE_VERSION}" \
      io.areal.perf.dsh-installed="${INSTALL_DSH}" \
      io.areal.perf.dsh-version="${DSH_VERSION}" \
      io.areal.perf.build-profile="${BUILD_PROFILE}" \
      io.areal.perf.source-sha256="${PERF_SOURCE_SHA256}"

ENTRYPOINT ["python3", "/opt/areal-perf/agent_entrypoint.py"]
