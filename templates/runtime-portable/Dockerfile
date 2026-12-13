FROM node:26-trixie-slim AS build
WORKDIR /app
RUN npm install -g pnpm@12.29.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY src src
COPY scripts scripts
COPY guide guide
COPY brand brand
COPY web web
COPY index.html *.config.ts wrangler.jsonc tsconfig*.json ./
ENV WRANGLER_SEND_METRICS=false
RUN pnpm build && pnpm prune --prod --ignore-scripts
FROM node:26-trixie-slim
WORKDIR /app
COPY --from=build /app/.cloudflare/output/v1/workers/default/assets .cloudflare/output/v1/workers/default/assets
COPY --from=build /app/node_modules node_modules
COPY package.json .
COPY src src
COPY brand brand
COPY container container
ENV PORT=4400
USER node
EXPOSE 4400
HEALTHCHECK CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/_kit/health').then(r=>process.exit(r.ok?0:1))"]
ENTRYPOINT ["/bin/sh","/app/container/entrypoint.sh"]
