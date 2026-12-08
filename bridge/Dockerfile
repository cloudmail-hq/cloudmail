# The cloudmail IMAP bridge. A static binary on a distroless base: no shell,
# no package manager, runs as a non-root user.
#
#   docker build -t cloudmail-imap bridge/
#
# Port 993 is IMAPS. Port 443 answers only the Let's Encrypt TLS-ALPN-01
# check, when TLS=acme. /data keeps the certificates across restarts.
FROM golang:1.27-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/cloudmail-imap ./cmd/cloudmail-imap
# The data directory, owned by the nonroot user (65532) so a new named volume
# mounted there is writable for the ACME certificates.
RUN mkdir -p /out/data/acme && chown -R 65532:65532 /out/data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/cloudmail-imap /cloudmail-imap
COPY --from=build --chown=65532:65532 /out/data /data
VOLUME ["/data"]
EXPOSE 993 443
USER nonroot:nonroot
ENTRYPOINT ["/cloudmail-imap"]
