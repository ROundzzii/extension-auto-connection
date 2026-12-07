FROM node:22-alpine
WORKDIR /app
COPY server.js add-user.js ./
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 HOST=0.0.0.0
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/v1/health || exit 1
CMD ["node", "server.js"]
