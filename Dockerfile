# syntax=docker/dockerfile:1

FROM golang:1.26.2-alpine AS builder

ARG GOPROXY=https://proxy.golang.org,direct
ENV GOTOOLCHAIN=local \
    GOPROXY=${GOPROXY}

WORKDIR /src

# 国内服务器访问 dl-cdn.alpinelinux.org 很慢，换成阿里云镜像
ARG APK_MIRROR=mirrors.aliyun.com
RUN sed -i "s/dl-cdn.alpinelinux.org/${APK_MIRROR}/g" /etc/apk/repositories \
    && apk add --no-cache ca-certificates git

COPY go.mod go.sum ./
RUN go mod download

COPY . .

RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/lanroom .

FROM alpine:3.20

ARG APK_MIRROR=mirrors.aliyun.com
RUN sed -i "s/dl-cdn.alpinelinux.org/${APK_MIRROR}/g" /etc/apk/repositories \
    && apk add --no-cache ca-certificates tzdata wget iproute2 su-exec \
    && adduser -D -h /app -u 1000 lanroom

WORKDIR /app

COPY --from=builder /out/lanroom /app/lanroom
COPY scripts/docker-entrypoint.sh /app/docker-entrypoint.sh

RUN chmod +x /app/docker-entrypoint.sh \
    && mkdir -p /data/uploads \
    && chown -R lanroom:lanroom /app /data/uploads

# entrypoint 以 root 修正卷权限后 su-exec 降权
USER root

ENV LANROOM_UPLOAD_DIR=/data/uploads

EXPOSE 8787

VOLUME ["/data/uploads"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q --spider http://127.0.0.1:8787/api/info || exit 1

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["-port", "8787"]
