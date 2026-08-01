FROM node:20-alpine

# Docker CLI + Compose V2 (redeploy registry, scripts sur l'hôte)
RUN apk add --no-cache docker-cli docker-cli-compose

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY config.js server.js ./
COPY deploy-projects.json ./
COPY lib ./lib
COPY routes ./routes

EXPOSE 3000

CMD ["node", "server.js"]
