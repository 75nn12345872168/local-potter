FROM node:22-slim

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY src ./src
COPY public ./public
COPY examples ./examples

RUN mkdir -p /app/data

ENV NODE_ENV=production \
    PUBLIC_MODE=1 \
    HOST=0.0.0.0 \
    PORT=10000

EXPOSE 10000

CMD ["node", "src/server.mjs"]
