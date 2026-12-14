#!/bin/sh
# Starts a throwaway PostgreSQL and RabbitMQ for the tests. CI runs this before them.
set -eu
db=notification-test-postgres
broker=notification-test-rabbitmq
docker rm -f "$db" "$broker" >/dev/null 2>&1 || true
docker run -d --name "$db" -p 127.0.0.1:5433:5432 -e POSTGRES_USER=coderstuff -e POSTGRES_PASSWORD=localdev \
    postgres:19.0-alpine >/dev/null
docker run -d --name "$broker" -p 127.0.0.1:5674:5672 -e RABBITMQ_DEFAULT_USER=coderstuff \
    -e RABBITMQ_DEFAULT_PASS=localdev rabbitmq:4.4.1-alpine >/dev/null

# wait_for <container> <check...>
wait_for() {
    container=$1
    shift
    for _ in $(seq 60); do
        docker exec "$container" "$@" >/dev/null 2>&1 && return 0
        sleep 1
    done
    docker logs "$container"
    exit 1
}

wait_for "$db" pg_isready -h 127.0.0.1 -U coderstuff
# A port check: rabbitmqctl run this early writes a cookie the broker then cannot read.
wait_for "$broker" nc -z 127.0.0.1 5672
