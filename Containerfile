# GitHub builds and starts this image for every change (.github/workflows/replay.yml). test/ops-verify.test.mjs runs the same files without Docker.
#   docker build -f Containerfile -t firsttoken .
#   docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges -p 127.0.0.1:8787:8787 firsttoken
# Keep the 127.0.0.1 in -p. The gateway has no login, and without it the port is open to the whole network.
FROM node:22.18.0-alpine
WORKDIR /app
COPY package.json *.js models.json FirstToken.html ./
COPY web ./web
COPY scheduler ./scheduler
COPY sim ./sim
COPY advisor ./advisor
COPY runtime ./runtime
COPY fleet ./fleet
COPY ml/runtime.mjs ml/features.mjs ml/prompt-features.mjs ./ml/
COPY ml/artifacts ./ml/artifacts
COPY ml/length/artifacts ./ml/length/artifacts
COPY mlops/registry.json mlops/registry.mjs mlops/artifacts.mjs mlops/drift.mjs ./mlops/
COPY mlops/length/registry.json ./mlops/length/
COPY research/results ./research/results
USER node
# 0.0.0.0 is the container's own interface. ALLOWED_HOSTS lists the Host headers accepted besides loopback.
ENV FIRSTTOKEN_PORT=8787 FIRSTTOKEN_BIND=0.0.0.0 FIRSTTOKEN_ALLOWED_HOSTS=firsttoken
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD ["node", "serve.js", "--health"]
CMD ["node", "serve.js"]
