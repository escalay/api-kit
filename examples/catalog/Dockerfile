FROM node:26-bookworm-slim AS base
RUN npm install -g pnpm@12.29.0
WORKDIR /workspace/examples/catalog
COPY examples/catalog/package.json examples/catalog/pnpm-lock.yaml examples/catalog/pnpm-workspace.yaml ./

FROM base AS production
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM base AS build
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY cli.mjs package.json registry.json /workspace/
COPY src/ /workspace/src/
COPY templates/brand/ /workspace/templates/brand/
COPY examples/catalog/ ./
RUN pnpm check

FROM node:26-bookworm-slim
WORKDIR /app
COPY --from=production /workspace/examples/catalog/node_modules ./node_modules
COPY --from=build /workspace/examples/catalog/package.json ./
COPY --from=build /workspace/examples/catalog/brand ./brand
COPY --from=build /workspace/examples/catalog/src ./src
COPY --from=build /workspace/examples/catalog/dist ./dist
USER node
RUN mkdir /home/node/state
EXPOSE 4400
CMD ["node", "--import", "tsx", "src/server.ts"]
