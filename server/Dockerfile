# Ics Desk signaling server - container image.
# The server is unchanged by this file: it is the same server.js, on PORT 8080.
# Build from the repository root:  docker build -f server/Dockerfile -t icsdesk-signal .
# Run:                            docker run -p 8080:8080 icsdesk-signal
FROM node:20-alpine

WORKDIR /app
COPY server/package.json ./package.json
RUN npm install --omit=dev
COPY server/server.js ./server.js

ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
