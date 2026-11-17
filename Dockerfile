FROM node:24-alpine

# Docker CLI + Compose V2 + Buildx (prune cache build)
# sqlite : lecture Fail2Ban (fail2ban.sqlite3) depuis /hostfs
RUN apk add --no-cache docker-cli docker-cli-compose docker-cli-buildx sqlite

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY config.js server.js ./
COPY lib ./lib
COPY routes ./routes

EXPOSE 3000

CMD ["node", "server.js"]
