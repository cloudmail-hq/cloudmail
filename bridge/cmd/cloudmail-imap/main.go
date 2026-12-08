// Command cloudmail-imap is the IMAP bridge for cloudmail: an IMAPS server
// (port 993) for desktop mail apps, backed by a cloudmail deployment's
// /imap-bridge/v1 API. See docs/imap.md in the cloudmail repository.
//
// It stores no mail and no passwords. Each mail app signs in with its
// mailbox address and an app password, which the bridge passes to cloudmail
// on every call, together with the bridge key from Settings.
//
// Configuration, all from the environment:
//
//	CLOUDMAIL_URL         https://mail.example.com (required)
//	CLOUDMAIL_BRIDGE_KEY  cmb_… from Settings → Users & invites (required)
//	IMAP_HOST             imap.example.com: the name mail apps connect to
//	IMAP_LISTEN           :993 (default)
//	TLS                   "acme" (default when IMAP_HOST is set), "files", "pem", or "off"
//	TLS_CERT_FILE, TLS_KEY_FILE   for TLS=files (re-read when they change)
//	TLS_CERT_PEM, TLS_KEY_PEM     for TLS=pem: the PEM text itself
//	ACME_EMAIL            optional contact for Let's Encrypt
//	ACME_LISTEN           :443 (default): where the TLS-ALPN-01 check is answered
//	DATA_DIR              /data (default): where ACME keeps its certificates
//	TLS_OFF_I_KNOW        must be "yes" for TLS=off (TLS ends in front of the bridge)
//	LOG_LEVEL             "debug" logs every IMAP exchange, credentials included; never in production
package main

import (
	"crypto/tls"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"golang.org/x/crypto/acme/autocert"

	"github.com/cloudmail-hq/cloudmail/bridge/internal/api"
	"github.com/cloudmail-hq/cloudmail/bridge/internal/imapsrv"
)

var version = "dev"

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func main() {
	logger := log.New(os.Stderr, "cloudmail-imap ", log.LstdFlags|log.LUTC)
	if err := run(logger); err != nil {
		logger.Fatal(err)
	}
}

func run(logger *log.Logger) error {
	base := env("CLOUDMAIL_URL", "")
	key := env("CLOUDMAIL_BRIDGE_KEY", "")
	if !strings.HasPrefix(base, "https://") && !strings.HasPrefix(base, "http://localhost") && !strings.HasPrefix(base, "http://127.0.0.1") {
		return errors.New("CLOUDMAIL_URL must be the https:// address of your cloudmail deployment")
	}
	if !strings.HasPrefix(key, "cmb_") {
		return errors.New("CLOUDMAIL_BRIDGE_KEY must be the bridge key from Settings → Users & invites (it starts with cmb_)")
	}
	host := env("IMAP_HOST", "")
	listen := env("IMAP_LISTEN", ":993")
	mode := env("TLS", "")
	if mode == "" {
		mode = "acme"
		if host == "" {
			mode = "files"
		}
	}

	tlsConfig, err := tlsFor(mode, host, logger)
	if err != nil {
		return err
	}

	client := &api.Client{
		BaseURL:   base,
		BridgeKey: key,
		UserAgent: "cloudmail-imap/" + version,
		HTTP: &http.Client{
			// Long enough for an IDLE wait (the Worker caps it at 5 minutes).
			Timeout:       6 * time.Minute,
			CheckRedirect: api.NoRedirects,
			Transport: &http.Transport{
				MaxIdleConnsPerHost: 64,
				IdleConnTimeout:     90 * time.Second,
				ForceAttemptHTTP2:   true,
			},
		},
	}
	opts := &imapsrv.Options{API: client, Logger: logger, IdleWait: 240, FetchCache: 16}

	serverOpts := &imapserver.Options{
		NewSession: func(conn *imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return imapsrv.NewSession(opts, conn), nil, nil
		},
		Caps: imap.CapSet{
			imap.CapIMAP4rev1:   {},
			imap.CapIdle:        {},
			imap.CapMove:        {},
			imap.CapUIDPlus:     {},
			imap.CapNamespace:   {},
			imap.CapUnselect:    {},
			imap.CapSpecialUse:  {},
			imap.CapLiteralPlus: {},
			imap.CapChildren:    {},
			imap.CapEnable:      {},
		},
		Logger: logger,
		// TLS ends in front of the bridge only with TLS=off, which needs an explicit yes.
		InsecureAuth: mode == "off",
	}
	if env("LOG_LEVEL", "") == "debug" {
		serverOpts.DebugWriter = os.Stderr
	}
	server := imapserver.New(serverOpts)

	ln, err := net.Listen("tcp", listen)
	if err != nil {
		return err
	}
	if env("PROXY_PROTOCOL", "") == "v1" || env("PROXY_PROTOCOL", "") == "v2" {
		ln = &proxyListener{Listener: ln}
	}
	if tlsConfig != nil {
		ln = tls.NewListener(ln, tlsConfig)
	}
	logger.Printf("version %s, listening on %s (TLS %s), cloudmail at %s", version, listen, mode, base)

	errc := make(chan error, 1)
	go func() { errc <- server.Serve(ln) }()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	select {
	case err := <-errc:
		return err
	case <-stop:
		logger.Print("shutting down")
		return server.Close()
	}
}

func tlsFor(mode, host string, logger *log.Logger) (*tls.Config, error) {
	switch mode {
	case "off":
		if env("TLS_OFF_I_KNOW", "") != "yes" {
			return nil, errors.New("TLS=off sends passwords in the clear unless TLS ends in front of the bridge; set TLS_OFF_I_KNOW=yes if it does")
		}
		return nil, nil
	case "pem":
		// The certificate itself in the environment, for a Cloudflare Container
		// that gets it as a secret.
		cert, err := tls.X509KeyPair([]byte(os.Getenv("TLS_CERT_PEM")), []byte(os.Getenv("TLS_KEY_PEM")))
		if err != nil {
			return nil, fmt.Errorf("reading TLS_CERT_PEM and TLS_KEY_PEM: %w", err)
		}
		return &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{cert}}, nil
	case "files":
		certFile, keyFile := env("TLS_CERT_FILE", ""), env("TLS_KEY_FILE", "")
		if certFile == "" || keyFile == "" {
			return nil, errors.New("set IMAP_HOST for an automatic certificate, or TLS_CERT_FILE and TLS_KEY_FILE")
		}
		loader := &certLoader{certFile: certFile, keyFile: keyFile}
		loader.mu.Lock()
		_, err := loader.load()
		loader.mu.Unlock()
		if err != nil {
			return nil, fmt.Errorf("reading the certificate: %w", err)
		}
		return &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: loader.get}, nil
	case "acme":
		if host == "" {
			return nil, errors.New("TLS=acme needs IMAP_HOST")
		}
		m := &autocert.Manager{
			Prompt:     autocert.AcceptTOS,
			HostPolicy: autocert.HostWhitelist(host),
			Cache:      autocert.DirCache(env("DATA_DIR", "/data") + "/acme"),
			Email:      env("ACME_EMAIL", ""),
		}
		// Let's Encrypt checks the name over TLS on port 443 (TLS-ALPN-01).
		acmeListen := env("ACME_LISTEN", ":443")
		go func() {
			ln, err := net.Listen("tcp", acmeListen)
			if err != nil {
				logger.Printf("ACME check listener on %s failed: %v (certificates can't renew)", acmeListen, err)
				return
			}
			srv := &http.Server{TLSConfig: m.TLSConfig(), ReadHeaderTimeout: 10 * time.Second, Handler: http.NotFoundHandler()}
			_ = srv.ServeTLS(ln, "", "")
		}()
		// Get the certificate before mail apps connect, so the first one does not wait.
		go func() {
			if _, err := m.GetCertificate(&tls.ClientHelloInfo{ServerName: host, SupportedProtos: []string{"imap"}}); err != nil {
				logger.Printf("certificate for %s: %v", host, err)
			}
		}()
		cfg := m.TLSConfig()
		// A mail app set up with an IP address, or one that sends no server
		// name, still gets the certificate for IMAP_HOST (and a name mismatch
		// it can explain) instead of a bare handshake failure.
		getCert := cfg.GetCertificate
		cfg.GetCertificate = func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
			if hello.ServerName == "" || net.ParseIP(hello.ServerName) != nil {
				copied := *hello
				copied.ServerName = host
				return getCert(&copied)
			}
			return getCert(hello)
		}
		cfg.MinVersion = tls.VersionTLS12
		cfg.NextProtos = append([]string{"imap"}, cfg.NextProtos...)
		return cfg, nil
	}
	return nil, fmt.Errorf("unknown TLS mode %q (use acme, files, pem or off)", mode)
}

// certLoader re-reads the certificate files when they change, so a renewed
// certificate is used without a restart.
type certLoader struct {
	mu                sync.Mutex
	certFile, keyFile string
	cert              *tls.Certificate
	modTime           time.Time
	checked           time.Time
}

func (l *certLoader) load() (*tls.Certificate, error) {
	info, err := os.Stat(l.certFile)
	if err != nil {
		return nil, err
	}
	if l.cert != nil && !info.ModTime().After(l.modTime) {
		return l.cert, nil
	}
	cert, err := tls.LoadX509KeyPair(l.certFile, l.keyFile)
	if err != nil {
		return nil, err
	}
	l.cert, l.modTime = &cert, info.ModTime()
	return l.cert, nil
}

func (l *certLoader) get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	// Called from every handshake at once.
	l.mu.Lock()
	defer l.mu.Unlock()
	if time.Since(l.checked) > time.Minute {
		l.checked = time.Now()
		if c, err := l.load(); err == nil {
			return c, nil
		}
	}
	return l.cert, nil
}
