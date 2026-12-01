FROM golang:1.24-alpine AS build

WORKDIR /app
COPY go.mod go.sum* ./
RUN go mod download

COPY *.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /media_go .

FROM alpine:latest AS runtime

RUN apk add --no-cache ca-certificates curl ffmpeg
WORKDIR /app
COPY --from=build /media_go /app/media_go

ENV MEDIA_LISTEN_ADDR=127.0.0.1:4100 \
    DATA_DIR=/app/data \
    PYTHON_UPSTREAM=http://127.0.0.1:8080 \
    MEDIA_CACHE_MAX_MB=2048

EXPOSE 4100

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD curl -fsS http://127.0.0.1:4100/health || exit 1

CMD ["/app/media_go"]
