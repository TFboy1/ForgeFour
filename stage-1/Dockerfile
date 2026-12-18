FROM node:24-bookworm-slim
WORKDIR /srv/exposure
ENV NODE_ENV=production PORT=8080 DATA_DIR=/var/lib/exposure
RUN mkdir -p "$DATA_DIR" && chown node:node "$DATA_DIR"
COPY *.mjs ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
