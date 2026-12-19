ARG MEDIASOUP_VERSION=3.26.0

FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /app

FROM base AS mediasoup-worker
ARG MEDIASOUP_VERSION
ARG TARGETARCH
ADD https://github.com/versatica/mediasoup/releases/download/${MEDIASOUP_VERSION}/mediasoup-worker-${MEDIASOUP_VERSION}-linux-x64-kernel6.tgz /tmp/worker-amd64.tgz
ADD https://github.com/versatica/mediasoup/releases/download/${MEDIASOUP_VERSION}/mediasoup-worker-${MEDIASOUP_VERSION}-linux-arm64-kernel6.tgz /tmp/worker-arm64.tgz
RUN mkdir -p /opt/mediasoup \
	&& tar -xzf "/tmp/worker-${TARGETARCH}.tgz" -C /opt/mediasoup \
	&& env -i /opt/mediasoup/mediasoup-worker >/dev/null 2>&1; test $? -eq 41

FROM base AS deps
ARG MEDIASOUP_VERSION
ENV PIP_BREAK_SYSTEM_PACKAGES=1
ENV MEDIASOUP_WORKER_BIN=/opt/mediasoup/mediasoup-worker
COPY --from=mediasoup-worker /opt/mediasoup /opt/mediasoup
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		ca-certificates \
		build-essential \
		python3 \
		python3-pip \
	&& rm -rf /var/lib/apt/lists/*
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/admin/package.json apps/admin/
COPY apps/appview/package.json apps/appview/
COPY apps/bridge/package.json apps/bridge/
COPY apps/migrate/package.json apps/migrate/
COPY apps/rehome/package.json apps/rehome/
COPY packages/blobs/package.json packages/blobs/
COPY packages/bridge-core/package.json packages/bridge-core/
COPY packages/bridge-discord/package.json packages/bridge-discord/
COPY packages/community/package.json packages/community/
COPY packages/db/package.json packages/db/
COPY packages/embeds/package.json packages/embeds/
COPY packages/emoji/package.json packages/emoji/
COPY packages/identity/package.json packages/identity/
COPY packages/lexicons/package.json packages/lexicons/
COPY packages/notifications/package.json packages/notifications/
COPY packages/projections/package.json packages/projections/
COPY packages/space/package.json packages/space/
COPY packages/space-sync/package.json packages/space-sync/
COPY packages/telemetry/package.json packages/telemetry/
COPY packages/voice/package.json packages/voice/
RUN pnpm install --frozen-lockfile \
	&& installed="$(cd packages/voice && node -p "require('./node_modules/mediasoup/package.json').version")" \
	&& if [ "$installed" != "$MEDIASOUP_VERSION" ]; then echo "mediasoup $installed is installed, set MEDIASOUP_VERSION in the Dockerfile to match" >&2; exit 1; fi

FROM deps AS build
COPY . .
RUN pnpm build

FROM base AS runtime
ENV NODE_ENV=production
ENV PIP_BREAK_SYSTEM_PACKAGES=1
ENV ANSIBLE_CONFIG=/app/deploy/ansible/ansible.cfg
ARG ANSIBLE_CORE_VERSION=2.18.1
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		ca-certificates \
		tini \
		python3 \
		python3-pip \
		openssh-client \
	&& pip3 install --no-cache-dir "ansible-core==${ANSIBLE_CORE_VERSION}" \
	&& rm -rf /var/lib/apt/lists/* /root/.cache \
	&& useradd --system --create-home --shell /usr/sbin/nologin colibri

ENV MEDIASOUP_WORKER_BIN=/opt/mediasoup/mediasoup-worker
COPY --from=mediasoup-worker /opt/mediasoup /opt/mediasoup
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps ./apps
COPY --from=build /app/package.json ./package.json
COPY deploy/ansible ./deploy/ansible
COPY deploy/uptime-kuma ./deploy/uptime-kuma
COPY deploy/observability ./deploy/observability
COPY deploy/postgres ./deploy/postgres

RUN chmod +x apps/admin/dist/index.js \
	&& ln -s /app/apps/admin/dist/index.js /usr/local/bin/colibri-admin \
	&& mkdir -p /data && chown colibri:colibri /data
USER colibri
VOLUME ["/data"]
ENV DATABASE_URL=file:/data/colibri.db
EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=6 \
	CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "apps/appview/dist/index.js"]
