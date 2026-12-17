FROM node:24-slim AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3000
# Mount your config at /config/guarded.config.yaml and pass key env vars.
ENTRYPOINT ["node", "dist/cli.js", "--config", "/config/guarded.config.yaml", "--http", "--host", "0.0.0.0"]
