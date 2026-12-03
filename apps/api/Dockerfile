FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci -w @depix/api
COPY apps/api apps/api
RUN npm run build -w @depix/api && npm prune --omit=dev -w @depix/api

FROM node:26-slim
WORKDIR /app
COPY --from=build /app /app
USER node
EXPOSE 3001
CMD ["sh", "-c", "node apps/api/dist/migrate.js && exec node apps/api/dist/main.js"]
