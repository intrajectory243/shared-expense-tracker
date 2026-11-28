FROM node:24-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server server
COPY frontend frontend
COPY VERSION VERSION

USER node
EXPOSE 8000
CMD ["node", "server/node.js"]
