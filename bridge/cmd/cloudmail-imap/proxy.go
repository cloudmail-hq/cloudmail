package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"time"
)

// proxyListener reads a PROXY protocol header (v1 text or v2 binary) from
// each connection, so the bridge sees the mail app's address when a load
// balancer or Cloudflare Spectrum sits in front of it. Set PROXY_PROTOCOL=v1
// or v2 only when something in front sends it: a connection without the
// header is refused.
type proxyListener struct {
	net.Listener
	once   sync.Once
	conns  chan net.Conn
	errc   chan error
	closed chan struct{}
	shut   sync.Once
}

func (l *proxyListener) start() {
	l.once.Do(func() {
		l.conns = make(chan net.Conn)
		l.errc = make(chan error, 1)
		l.closed = make(chan struct{})
		go l.loop()
	})
}

// Accept hands out connections whose PROXY header has been read. Headers are
// read in their own goroutines, so a peer that connects and says nothing
// holds up only itself, never the connections behind it.
func (l *proxyListener) Accept() (net.Conn, error) {
	l.start()
	select {
	case c := <-l.conns:
		return c, nil
	case err := <-l.errc:
		return nil, err
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *proxyListener) Close() error {
	l.start()
	l.shut.Do(func() { close(l.closed) })
	return l.Listener.Close()
}

func (l *proxyListener) loop() {
	var delay time.Duration
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			// A temporary error (out of file descriptors, say) passes; the
			// listener keeps accepting, as net/http and go-imap do.
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() || isTemporary(err) {
				if delay == 0 {
					delay = 5 * time.Millisecond
				} else if delay *= 2; delay > time.Second {
					delay = time.Second
				}
				select {
				case <-time.After(delay):
					continue
				case <-l.closed:
					return
				}
			}
			select {
			case l.errc <- err:
			case <-l.closed:
			}
			return
		}
		delay = 0
		go func() {
			_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
			br := bufio.NewReaderSize(c, 256)
			remote, err := readProxyHeader(br)
			_ = c.SetReadDeadline(time.Time{})
			if err != nil {
				_ = c.Close()
				return
			}
			select {
			case l.conns <- &proxyConn{Conn: c, r: br, remote: remote}:
			case <-l.closed:
				_ = c.Close()
			}
		}()
	}
}

// isTemporary reports the errors net.Error.Temporary used to name, without
// the deprecated method: EMFILE, ENFILE, ENOBUFS, ECONNABORTED and the like.
func isTemporary(err error) bool {
	var t interface{ Temporary() bool }
	return errors.As(err, &t) && t.Temporary()
}

type proxyConn struct {
	net.Conn
	r      *bufio.Reader
	remote net.Addr
}

func (c *proxyConn) Read(p []byte) (int, error) { return c.r.Read(p) }

func (c *proxyConn) RemoteAddr() net.Addr {
	if c.remote != nil {
		return c.remote
	}
	return c.Conn.RemoteAddr()
}

var v2sig = []byte("\r\n\r\n\x00\r\nQUIT\n")

func readProxyHeader(br *bufio.Reader) (net.Addr, error) {
	peek, err := br.Peek(12)
	if err != nil {
		return nil, err
	}
	if bytes.Equal(peek, v2sig) {
		head := make([]byte, 16)
		if _, err := io.ReadFull(br, head); err != nil {
			return nil, err
		}
		n := int(binary.BigEndian.Uint16(head[14:16]))
		// An address block with TLVs is a few hundred bytes; refuse more.
		if n > 1024 {
			return nil, errors.New("PROXY v2 header too long")
		}
		body := make([]byte, n)
		if _, err := io.ReadFull(br, body); err != nil {
			return nil, err
		}
		if head[12]>>4 != 2 {
			return nil, errors.New("unknown PROXY version")
		}
		if head[12]&0x0f == 0 { // LOCAL: health check, no address
			return nil, nil
		}
		switch head[13] >> 4 {
		case 1: // IPv4
			if n < 12 {
				return nil, errors.New("short PROXY v2 header")
			}
			return &net.TCPAddr{IP: net.IP(body[0:4]), Port: int(binary.BigEndian.Uint16(body[8:10]))}, nil
		case 2: // IPv6
			if n < 36 {
				return nil, errors.New("short PROXY v2 header")
			}
			return &net.TCPAddr{IP: net.IP(body[0:16]), Port: int(binary.BigEndian.Uint16(body[32:34]))}, nil
		}
		return nil, nil
	}
	// A v1 line is at most 107 bytes with its CRLF (the spec's limit). It is
	// read a byte at a time from br, so nothing past the line is consumed and
	// a peer can't make it grow.
	var buf []byte
	for len(buf) < 108 {
		b, err := br.ReadByte()
		if err != nil {
			return nil, errors.New("no PROXY header")
		}
		buf = append(buf, b)
		if b == '\n' {
			break
		}
	}
	line := string(buf)
	if !strings.HasSuffix(line, "\n") || !strings.HasPrefix(line, "PROXY ") {
		return nil, errors.New("no PROXY header")
	}
	f := strings.Fields(strings.TrimSpace(line))
	if len(f) >= 2 && f[1] == "UNKNOWN" {
		return nil, nil
	}
	if len(f) != 6 {
		return nil, errors.New("bad PROXY header")
	}
	ip := net.ParseIP(f[2])
	if ip == nil {
		return nil, errors.New("bad PROXY address")
	}
	return &net.TCPAddr{IP: ip}, nil
}
