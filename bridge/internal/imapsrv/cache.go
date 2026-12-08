package imapsrv

import (
	"sync"

	gomessage "github.com/emersion/go-message"
	"github.com/emersion/go-message/textproto"
)

// bodyCache keeps the last few message bodies one session fetched, because a
// mail app often asks for a message in pieces (headers, then structure, then
// a part) in separate FETCH commands. Small and per connection; nothing is
// shared or written to disk.
type bodyCache struct {
	mu    sync.Mutex
	max   int
	order []uint32
	items map[uint32][]byte
	bytes int
}

// Bodies above this are not kept, so one big attachment does not fill memory.
const maxCachedBody = 8 << 20

// Total kept per session.
const maxCacheBytes = 32 << 20

func newBodyCache(max int) *bodyCache {
	if max <= 0 {
		max = 16
	}
	return &bodyCache{max: max, items: map[uint32][]byte{}}
}

func (c *bodyCache) get(uid uint32) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.items[uid]
}

func (c *bodyCache) put(uid uint32, b []byte) {
	if len(b) > maxCachedBody {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.items[uid]; ok {
		return
	}
	c.items[uid] = b
	c.order = append(c.order, uid)
	c.bytes += len(b)
	for len(c.order) > c.max || c.bytes > maxCacheBytes {
		old := c.order[0]
		c.order = c.order[1:]
		c.bytes -= len(c.items[old])
		delete(c.items, old)
	}
}

func (c *bodyCache) drop(uid uint32) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if b, ok := c.items[uid]; ok {
		c.bytes -= len(b)
		delete(c.items, uid)
		for i, u := range c.order {
			if u == uid {
				c.order = append(c.order[:i], c.order[i+1:]...)
				break
			}
		}
	}
}

func (c *bodyCache) reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items = map[uint32][]byte{}
	c.order = nil
	c.bytes = 0
}

func messageHeader(h textproto.Header) gomessage.Header {
	return gomessage.Header{Header: h}
}
