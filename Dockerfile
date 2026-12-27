FROM node:24-alpine
RUN apk add --no-cache su-exec
WORKDIR /app
COPY server.js preview.js entrypoint.sh ./
COPY public ./public
RUN chmod +x entrypoint.sh
ENV DATA_DIR=/data PORT=3000
VOLUME /data
EXPOSE 3000
HEALTHCHECK CMD wget -qO- http://127.0.0.1:3000/health || exit 1
ENTRYPOINT ["./entrypoint.sh"]
