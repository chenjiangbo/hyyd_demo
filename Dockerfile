FROM node:20-bookworm-slim AS build

WORKDIR /app
RUN sed -i 's|http://deb.debian.org/debian|http://mirrors.aliyun.com/debian|g; s|http://deb.debian.org/debian-security|http://mirrors.aliyun.com/debian-security|g' /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@9.15.9 --activate
ENV DATABASE_URL=postgresql://user:pass@localhost:5432/db

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/backend/package.json packages/backend/package.json
COPY packages/admin-web/package.json packages/admin-web/package.json
COPY packages/shared-types/package.json packages/shared-types/package.json

# 后端的远端字典库驱动由此构建阶段按 package.json 下载；开发机无需安装。
# 非冻结模式也让部署环境在新增依赖后能够同步生成锁定版本。
RUN pnpm install --no-frozen-lockfile

COPY packages/backend packages/backend
COPY packages/admin-web packages/admin-web
COPY packages/tray-app/src/pet packages/tray-app/src/pet
COPY packages/shared-types packages/shared-types
RUN ln -s ../admin-web/node_modules packages/tray-app/node_modules

RUN pnpm --filter @huanyu/backend db:generate
RUN pnpm --filter admin-web build
RUN pnpm --filter @huanyu/backend build

FROM node:20-bookworm-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV TZ=Asia/Shanghai
RUN sed -i 's|http://deb.debian.org/debian|http://mirrors.aliyun.com/debian|g; s|http://deb.debian.org/debian-security|http://mirrors.aliyun.com/debian-security|g' /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends tzdata openssl ffmpeg \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@9.15.9 --activate

COPY --from=build /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/backend/package.json packages/backend/package.json
COPY --from=build /app/packages/backend/dist packages/backend/dist
COPY --from=build /app/packages/backend/public packages/backend/public
COPY --from=build /app/packages/backend/prisma packages/backend/prisma
COPY --from=build /app/packages/backend/node_modules packages/backend/node_modules
COPY --from=build /app/packages/admin-web/dist packages/admin-web/dist
COPY --from=build /app/packages/admin-web/dist-h5 packages/admin-web/dist-h5
COPY --from=build /app/packages/shared-types/package.json packages/shared-types/package.json
COPY --from=build /app/packages/shared-types/src packages/shared-types/src

EXPOSE 13000

CMD ["pnpm", "--filter", "@huanyu/backend", "start"]
