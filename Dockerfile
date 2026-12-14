# syntax=docker/dockerfile:1

# ---- Build stage: compile TypeScript to dist/ ----
    FROM node:22-alpine AS build
    WORKDIR /app
    
    COPY package.json package-lock.json ./
    RUN npm ci
    
    COPY tsconfig.json ./
    COPY src ./src
    RUN npm run build
    
    # ---- Runtime stage: only what the server needs ----
    FROM node:22-alpine AS runtime
    ENV NODE_ENV=production
    WORKDIR /app
    
    COPY package.json package-lock.json ./
    RUN npm ci --omit=dev && npm cache clean --force
    
    # server.ts resolves public/ and the FAQ files relative to the project root,
    # so they must sit next to dist/ (dist/server.js -> ../public, ../*.md).
    COPY --from=build /app/dist ./dist
    COPY public ./public
    COPY ["Trainee FAQ.md", "Volunteer FAQ.md", "./"]
    
    # Run as the unprivileged user that ships with the node image.
    USER node
    
    # Overridable from Coolify. Keep "Ports Exposes" in Coolify equal to this.
    ENV PORT=3000
    EXPOSE 3000
    
    # Uses Node itself, so no curl/wget is needed inside the image.
    HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
      CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
    
    CMD ["node", "dist/server.js"]
    