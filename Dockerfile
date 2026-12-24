FROM node:22-alpine

WORKDIR /app

COPY package.json LICENSE README.md ./
COPY bin ./bin
COPY src ./src
COPY evals ./evals
COPY sql ./sql
COPY templates ./templates

ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "bin/heyalgo.mjs", "serve"]
