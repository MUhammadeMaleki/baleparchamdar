FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node index.js ./
RUN chown node:node /app
USER node
ENV NODE_ENV=production
CMD ["node", "index.js"]
