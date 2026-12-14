FROM node:20-alpine

WORKDIR /app

COPY backend-gsp/package*.json ./backend-gsp/

WORKDIR /app/backend-gsp
RUN npm install

WORKDIR /app
COPY . .

EXPOSE 3000

CMD ["node", "backend-gsp/server.js"]