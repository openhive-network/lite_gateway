# syntax=docker/dockerfile:1
# check=skip=InvalidDefaultArgInFrom
# lite_gateway service image. Commands (docker/entrypoint.sh):
#   serve          run the gateway (default)
#   install_app    create/upgrade the lite_gateway schema + grants (as haf_admin)
#   uninstall_app  drop the schema
#
# Node comes from hive/common-ci-configuration: CI builds with
# --build-arg NODE_VERSION=$NODE_IMAGE_VERSION (ccc's single Node pin); this file names none.
ARG NODE_VERSION
FROM node:${NODE_VERSION}-alpine AS build
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/lite-account/package.json packages/lite-account/
COPY service/package.json service/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/lite-account packages/lite-account
COPY service service
RUN pnpm -r build && pnpm --filter @hiveio/lite-gateway --prod deploy --legacy /deploy

FROM node:${NODE_VERSION}-alpine
RUN apk add --no-cache bash postgresql-client wget
WORKDIR /app
COPY --from=build /deploy /app
COPY db /app/db
COPY docker/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh /app/db/*.sh
ENV NODE_ENV=production
EXPOSE 3000
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["serve"]

# Labels at the end for better layer caching
ARG BUILD_TIME
ARG GIT_COMMIT_SHA
ARG GIT_CURRENT_BRANCH
ARG GIT_LAST_LOG_MESSAGE
ARG GIT_LAST_COMMITTER
ARG GIT_LAST_COMMIT_DATE
ARG CI_COMMIT_TAG
LABEL org.opencontainers.image.created="$BUILD_TIME"
LABEL org.opencontainers.image.url="https://hive.io/"
LABEL org.opencontainers.image.documentation="https://gitlab.syncad.com/hive/lite_gateway"
LABEL org.opencontainers.image.source="https://gitlab.syncad.com/hive/lite_gateway"
LABEL org.opencontainers.image.version="$CI_COMMIT_TAG"
LABEL org.opencontainers.image.revision="$GIT_COMMIT_SHA"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.title="Lite Gateway"
LABEL org.opencontainers.image.description="Relays bridged comments for Hive lite accounts through a pool of L1 gate accounts"
LABEL io.hive.image.branch="$GIT_CURRENT_BRANCH"
LABEL io.hive.image.commit.log_message="$GIT_LAST_LOG_MESSAGE"
LABEL io.hive.image.commit.author="$GIT_LAST_COMMITTER"
LABEL io.hive.image.commit.date="$GIT_LAST_COMMIT_DATE"
