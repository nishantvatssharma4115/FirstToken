# OPTIONAL local container recipe. Not built or run by the authors: UNTESTED. Local use needs no container.
# The gateway binds 127.0.0.1 only (by design), so inside a container it is NOT reachable through
# published ports. This recipe is for the self-contained smoke test and in-container health probes.
FROM node:22-alpine
WORKDIR /app
COPY engine.js queue.js gateway.js mock-worker.js compare.js history.js ollama-worker.js serve.js models.json FirstToken.html ./
COPY web ./web
USER node
ENV FIRSTTOKEN_PORT=8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=3s --retries=3 CMD ["node", "serve.js", "--health"]
CMD ["node", "serve.js"]
