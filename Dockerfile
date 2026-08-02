FROM node:20-alpine

# Docker CLI + Compose V2 + Buildx (prune cache build)
RUN apk add --no-cache docker-cli docker-cli-compose docker-cli-buildx

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY config.js server.js ./
COPY deploy-projects.json ./
COPY lib ./lib
COPY routes ./routes

EXPOSE 3000

CMD ["node", "server.js"]
