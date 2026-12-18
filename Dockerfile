# Compile TypeScript in a separate stage so build tools stay out of production.
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY public ./public
COPY ["Trainee FAQ.md", "Volunteer FAQ.md", "./"]
USER node
EXPOSE 3000
# Uses Node itself, so no curl/wget is needed inside the image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

COPY migrations ./migrations
# Migrations connect as MIGRATION_DATABASE_URL (the owner) when set, else DATABASE_URL.
CMD ["sh", "-c", "MIGRATE_URL=\"${MIGRATION_DATABASE_URL:-$DATABASE_URL}\"; if [ -n \"$MIGRATE_URL\" ]; then DATABASE_URL=\"$MIGRATE_URL\" npm run migrate; fi && exec node dist/server.js"]

