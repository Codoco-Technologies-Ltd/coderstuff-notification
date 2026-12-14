# coderstuff-notification

Decides who hears about an event, on which channel and in what words; `coderstuff-consumer` delivers.
Design: `design/T029-notification.md` and contracts: `events/`, both in coderstuff-docs.

## Run locally

Needs the stack in coderstuff-infra and core-api running.

```sh
npm ci
npm run key   # once
```

Put the first line it prints in `.env` here and the second in core-api's `.env`, then recreate core-api
(`deploy/deploy.sh` in coderstuff-infra) and start this service:

```sh
docker compose up -d --build
```

## Test

```sh
sh tests/services.sh   # throwaway PostgreSQL and RabbitMQ in Docker
npm test
```

## When something fails

An event is tried ten times, 30 seconds apart, then kept in the queue `notification.events.dead` with the reason in
the log. Once the cause is fixed, move it back to `notification.events` (the RabbitMQ shovel or management UI):
nothing already sent is sent again.

Changing `RETRY_MS` needs the queue `notification.events.retry` deleted first, while it is empty.
