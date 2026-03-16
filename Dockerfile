FROM node:20-alpine

WORKDIR /app

RUN apk add --no-cache curl bash

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 8080

CMD ["npm", "start"]
