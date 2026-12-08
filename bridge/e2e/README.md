# IMAP bridge end-to-end check

Against the offline demo instance, with a real IMAP client (Python imaplib).
Run on a Linux box, from the repository root:

```bash
npx vite dev --config scripts/demo/vite.demo.config.ts --host 127.0.0.1 --port 5173 &
node bridge/e2e/seed.mjs > /tmp/seed.json        # owner, mailbox, 3 messages, IMAP on, app password
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout /tmp/imap.key -out /tmp/imap.crt -days 2 -subj /CN=imap.test
(cd bridge && go build -o /tmp/cloudmail-imap ./cmd/cloudmail-imap)
CLOUDMAIL_URL=http://127.0.0.1:5173 CLOUDMAIL_BRIDGE_KEY=$(jq -r .bridgeKey /tmp/seed.json) \
  TLS=files TLS_CERT_FILE=/tmp/imap.crt TLS_KEY_FILE=/tmp/imap.key IMAP_LISTEN=127.0.0.1:9993 /tmp/cloudmail-imap &
python3 -I bridge/e2e/client.py 127.0.0.1 9993 support@northwind.example "$(jq -r .password /tmp/seed.json)"
```

It checks sign-in, folders, fetch, flags, search, move, expunge, append,
folder changes, IDLE push and changes made by another client. The values in
`seed.mjs` are the demo instance's local-only ones.
