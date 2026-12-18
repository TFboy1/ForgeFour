FROM node:24-alpine AS frontend
WORKDIR /build
COPY build.mjs dashboard.html ./
RUN node build.mjs dist

FROM node:24-alpine
WORKDIR /srv/exposure
ENV NODE_ENV=production PORT=8080 DATA_DIR=/var/lib/exposure
RUN mkdir -p "$DATA_DIR" && chown node:node "$DATA_DIR"
COPY *.mjs ./
COPY --from=frontend /build/dist/dashboard.html ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
