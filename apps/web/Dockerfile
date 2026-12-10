FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci -w @depix/web
COPY apps/web apps/web
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_ESPLORA_URL=/esplora
ARG ESPLORA_UPSTREAM=https://liquid.network/api
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL NEXT_PUBLIC_ESPLORA_URL=$NEXT_PUBLIC_ESPLORA_URL ESPLORA_UPSTREAM=$ESPLORA_UPSTREAM
RUN npm run build -w @depix/web

FROM nginx:1-alpine
COPY --from=build /app/apps/web/out /usr/share/nginx/html
COPY --from=build /app/apps/web/nginx.conf /etc/nginx/conf.d/default.conf
RUN nginx -t
