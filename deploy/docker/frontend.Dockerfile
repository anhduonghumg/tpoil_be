# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
# Only explicitly selected frontend source enters this image; never COPY . .
COPY index.html vite.config.* tsconfig*.json ./
COPY src ./src
COPY public ./public
ENV VITE_API_URL="" VITE_API_PREFIX=/api VITE_API_VERSION=""
RUN npm run build

FROM caddy:2-alpine
COPY --from=build /app/dist /srv
