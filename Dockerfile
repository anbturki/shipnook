FROM --platform=$BUILDPLATFORM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
COPY client/package.json client/
COPY server/package.json server/
RUN bun install --frozen-lockfile --production

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
ENV NODE_ENV=production
COPY --from=dependencies /app ./
COPY LICENSE NOTICE THIRD_PARTY_LICENSES ./
COPY client/src client/src
COPY server/src server/src
# The driver's socket folder stays with root: the server may use the socket, never replace it.
RUN mkdir -p /run/driver /run/gate /data && chown node:node /run/gate /data
USER node
EXPOSE 3930 3931
CMD ["node", "server/src/api/main.ts"]
