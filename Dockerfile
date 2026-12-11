# One image for every role (api, fanout, dispatcher, worker, receipts, reaper, fake providers,
# migrate, bench): the ECS task definition's command picks the entry point. Node 26 runs the .ts
# sources directly (type stripping), so there is no build step.
# node:26.15.0-trixie-slim, pinned by its multi-arch index digest.
FROM node@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
ENV NODE_ENV=production
WORKDIR /app
RUN npm install -g pnpm@12.28.0 && npm cache clean --force
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY app/ui/package.json app/ui/package.json
RUN pnpm install --prod --frozen-lockfile --filter alert-fanout && pnpm store prune
COPY contracts contracts
COPY core core
COPY adapters adapters
COPY app app
USER node
CMD ["node", "app/api/main.ts"]
