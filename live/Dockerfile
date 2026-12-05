# SPDX-License-Identifier: Apache-2.0
# Atlas live run: one scheduled run per container start, then exit.
#
# Build context: a staged directory, not the repository root. The repository root
# .dockerignore admits the local demo files and excludes live/, so RUNBOOK.md copies
# this Dockerfile and live/.dockerignore to the top of a clean staging directory
# together with the source this run needs. Paths below are relative to that directory.
#
# Testnet keys reach the container as Secret Manager environment variables at run
# time. Nothing secret is copied into the image.

# Stage 1: install the locked dependencies. The full image has git, which the
# lockfile needs for forge-std (a dev dependency pinned to a GitHub SSH URL).
FROM node:24-bookworm AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN git config --global url."https://github.com/".insteadOf ssh://git@github.com/ \
    && npm ci --no-audit --no-fund --ignore-scripts

# Stage 2: slim runtime with the run-once source and the installed modules.
FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false
WORKDIR /home/node/app
RUN chown node:node /home/node/app
USER node

COPY --chown=node:node --from=deps /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json tsconfig.json ./
COPY --chown=node:node agent ./agent
COPY --chown=node:node sdk ./sdk
COPY --chown=node:node live ./live
# The staging step always creates this directory empty: nothing outside git enters the
# image, and run-once reads the public vault and token addresses from the job's env vars.
COPY --chown=node:node deployments ./deployments
# agent/market.ts appends CoinMarketCap call metadata to evidence/cmc-calls.jsonl.
RUN mkdir -p evidence

# `npx --no` refuses to download anything at run time; tsx comes from node_modules.
# Job args are appended, so `gcloud run jobs update --args=--dry-run` gives a dry run.
ENTRYPOINT ["npx", "--no", "tsx", "live/run-once.ts"]
CMD []
