package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"net"
	"strings"
	"testing"
	"time"
)

func TestProxyV1(t *testing.T) {
	br := bufio.NewReader(strings.NewReader("PROXY TCP4 203.0.113.7 10.0.0.1 51000 993\r\n* rest"))
	addr, err := readProxyHeader(br)
	if err != nil {
		t.Fatal(err)
	}
	if addr.(*net.TCPAddr).IP.String() != "203.0.113.7" {
		t.Errorf("got %v", addr)
	}
	rest, _ := br.ReadString('t')
	if rest != "* rest" {
		t.Errorf("bytes after the header were lost: %q", rest)
	}
}

func TestProxyV2IPv4(t *testing.T) {
	var b bytes.Buffer
	b.Write(v2sig)
	b.WriteByte(0x21) // version 2, PROXY
	b.WriteByte(0x11) // TCP over IPv4
	body := make([]byte, 12)
	copy(body[0:4], net.IPv4(198, 51, 100, 9).To4())
	copy(body[4:8], net.IPv4(10, 0, 0, 1).To4())
	binary.BigEndian.PutUint16(body[8:10], 40000)
	binary.BigEndian.PutUint16(body[10:12], 993)
	_ = binary.Write(&b, binary.BigEndian, uint16(len(body)))
	b.Write(body)
	addr, err := readProxyHeader(bufio.NewReader(&b))
	if err != nil {
		t.Fatal(err)
	}
	if a := addr.(*net.TCPAddr); a.IP.String() != "198.51.100.9" || a.Port != 40000 {
		t.Errorf("got %v", a)
	}
}

func TestProxyRefusesMissingHeader(t *testing.T) {
	if _, err := readProxyHeader(bufio.NewReader(strings.NewReader("a1 LOGIN x y\r\n"))); err == nil {
		t.Error("a connection without the header was accepted")
	}
}

func TestProxyV2RefusesHugeLength(t *testing.T) {
	var b bytes.Buffer
	b.Write(v2sig)
	b.WriteByte(0x21)
	b.WriteByte(0x11)
	_ = binary.Write(&b, binary.BigEndian, uint16(60000))
	if _, err := readProxyHeader(bufio.NewReader(&b)); err == nil {
		t.Error("a 60000-byte header was accepted")
	}
}

func TestSilentPeerDoesNotBlockOthers(t *testing.T) {
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := &proxyListener{Listener: inner}
	defer ln.Close()
	silent, err := net.Dial("tcp", inner.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	good, err := net.Dial("tcp", inner.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer good.Close()
	_, _ = good.Write([]byte("PROXY TCP4 203.0.113.1 10.0.0.1 1 993\r\n"))
	done := make(chan net.Conn, 1)
	go func() {
		c, _ := ln.Accept()
		done <- c
	}()
	select {
	case c := <-done:
		if c == nil || c.RemoteAddr().(*net.TCPAddr).IP.String() != "203.0.113.1" {
			t.Errorf("wrong connection accepted: %v", c)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a silent peer held up the next connection")
	}
}

func TestCertLoaderConcurrent(t *testing.T) {
	l := &certLoader{certFile: "/nonexistent", keyFile: "/nonexistent"}
	done := make(chan struct{})
	for i := 0; i < 8; i++ {
		go func() {
			_, _ = l.get(nil)
			done <- struct{}{}
		}()
	}
	for i := 0; i < 8; i++ {
		<-done
	}
}

func TestCloseReleasesAccept(t *testing.T) {
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := &proxyListener{Listener: inner}
	done := make(chan error, 1)
	go func() {
		_, err := ln.Accept()
		done <- err
	}()
	time.Sleep(50 * time.Millisecond)
	_ = ln.Close()
	select {
	case err := <-done:
		if err == nil {
			t.Error("Accept returned no error after Close")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Accept still blocked after Close")
	}
}

type tempErr struct{}

func (tempErr) Error() string   { return "temporary" }
func (tempErr) Timeout() bool   { return false }
func (tempErr) Temporary() bool { return true }

type flakyListener struct {
	net.Listener
	fails int
}

func (f *flakyListener) Accept() (net.Conn, error) {
	if f.fails > 0 {
		f.fails--
		return nil, tempErr{}
	}
	return f.Listener.Accept()
}

func TestTemporaryAcceptErrorKeepsListening(t *testing.T) {
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := &proxyListener{Listener: &flakyListener{Listener: inner, fails: 3}}
	defer ln.Close()
	c, err := net.Dial("tcp", inner.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Write([]byte("PROXY TCP4 203.0.113.2 10.0.0.1 1 993\r\n"))
	got := make(chan net.Conn, 1)
	go func() {
		conn, _ := ln.Accept()
		got <- conn
	}()
	select {
	case conn := <-got:
		if conn == nil {
			t.Fatal("listener stopped after temporary errors")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("listener stopped after temporary errors")
	}
}

func TestProxyV1LineIsCapped(t *testing.T) {
	long := "PROXY " + strings.Repeat("x", 10<<20)
	if _, err := readProxyHeader(bufio.NewReader(strings.NewReader(long))); err == nil {
		t.Error("an endless v1 line was accepted")
	}
}

func TestProxyV2RefusesOtherVersions(t *testing.T) {
	var b bytes.Buffer
	b.Write(v2sig)
	b.WriteByte(0x31) // version 3
	b.WriteByte(0x11)
	_ = binary.Write(&b, binary.BigEndian, uint16(12))
	b.Write(make([]byte, 12))
	if _, err := readProxyHeader(bufio.NewReader(&b)); err == nil {
		t.Error("a version 3 header was accepted")
	}
}
