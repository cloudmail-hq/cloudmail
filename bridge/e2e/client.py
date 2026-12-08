"""IMAP client check against the bridge, the way a mail app uses it.

Usage: python3 -I client.py HOST PORT USER PASSWORD
Exits non-zero on the first failed check.
"""
import imaplib
import re
import ssl
import subprocess
import sys
import threading
import time

host, port, user, password = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE

passed = []


def check(name, cond, detail=""):
    if not cond:
        print(f"FAIL {name}: {detail}")
        sys.exit(1)
    passed.append(name)
    print(f"ok   {name}")


def connect():
    m = imaplib.IMAP4_SSL(host, port, ssl_context=ctx)
    return m


# Wrong password is refused.
m = connect()
try:
    m.login(user, "k7mq-2xdn-p4wv-8hcr-t6yb-3fjz")
    check("bad password refused", False, "login succeeded")
except imaplib.IMAP4.error as e:
    check("bad password refused", "AUTHENTICATIONFAILED" in str(e) or "failed" in str(e).lower(), str(e))
m.logout()

m = connect()
typ, _ = m.login(user, password)
check("login", typ == "OK")
typ, caps = m.capability()
capstr = caps[0].decode()
check("capabilities", all(c in capstr for c in ["IDLE", "MOVE", "UIDPLUS", "SPECIAL-USE"]), capstr)

typ, folders = m.list()
names = [f.decode() for f in folders]
check("list has INBOX", any('"INBOX"' in n or " INBOX" in n for n in names), names)
check("list has special-use Trash", any("\\Trash" in n for n in names), names)
check("list hides Scheduled", not any("Scheduled" in n for n in names), names)

typ, data = m.select("INBOX")
exists = int(data[0])
check("select INBOX", typ == "OK" and exists == 3, data)
typ, uv = m.response("UIDVALIDITY")
check("uidvalidity", uv[0] is not None and int(uv[0]) > 0, uv)

typ, data = m.uid("FETCH", "1:*", "(UID FLAGS RFC822.SIZE INTERNALDATE ENVELOPE)")
check("fetch metadata", typ == "OK" and len([d for d in data if isinstance(d, bytes) and b"UID" in d]) == 3, data)

typ, data = m.uid("FETCH", "1", "(BODY.PEEK[])")
body = data[0][1]
check("fetch original bytes", b"Subject: Ticket 1 about invoices" in body and b"ticket number 1" in body, body[:200])
typ, data = m.uid("FETCH", "1", "(FLAGS)")
check("peek leaves unread", b"\\Seen" not in data[0], data)

typ, data = m.uid("FETCH", "2", "(BODY[])")
typ, data = m.uid("FETCH", "2", "(FLAGS)")
check("BODY[] marks read", b"\\Seen" in data[0], data)

typ, data = m.uid("STORE", "3", "+FLAGS", "(\\Flagged \\Answered)")
check("store flags", typ == "OK" and b"\\Flagged" in data[0] and b"\\Answered" in data[0], data)

typ, data = m.uid("SEARCH", None, "UNSEEN")
check("search unseen", data[0].split() == [b"1", b"3"], data)
typ, data = m.uid("SEARCH", None, "SUBJECT", "invoices")
check("search subject (FTS)", data[0].split() == [b"1", b"2", b"3"], data)
typ, data = m.uid("SEARCH", None, "FLAGGED")
check("search flagged", data[0].split() == [b"3"], data)

typ, data = m.uid("MOVE", "1", "Archive")
check("move to Archive", typ == "OK", data)
typ, data = m.response("COPYUID")
check("COPYUID returned", data[0] is not None, data)

typ, data = m.uid("STORE", "2", "+FLAGS", "(\\Deleted)")
typ, data = m.expunge()
check("expunge to Trash", typ == "OK" and data[0] is not None, data)

typ, data = m.select("Trash")
check("Trash has the expunged message", typ == "OK" and int(data[0]) == 1, data)
typ, data = m.select("Archive")
check("Archive has the moved message", typ == "OK" and int(data[0]) == 1, data)

msg = b"From: support@northwind.example\r\nTo: x@customer.example\r\nSubject: Draft from IMAP\r\nMessage-ID: <imapdraft1@northwind.example>\r\n\r\nDraft body\r\n"
typ, data = m.append("Drafts", "(\\Seen \\Draft)", None, msg)
check("append to Drafts", typ == "OK" and b"APPENDUID" in data[0], data)
m.select("Drafts")
typ, data = m.uid("FETCH", "1:*", "(BODY.PEEK[])")
check("appended draft comes back byte for byte", any(isinstance(d, tuple) and d[1] == msg for d in data), data)

own = b"From: support@northwind.example\r\nTo: x@customer.example\r\nSubject: Sent from IMAP\r\nMessage-ID: <imapsent1@northwind.example>\r\n\r\nSent copy\r\n"
typ, data = m.append("Sent", "(\\Seen)", None, own)
check("append own mail to Sent", typ == "OK", data)
forged = b"From: ceo@evil.example\r\nSubject: forged\r\n\r\nx\r\n"
try:
    typ, data = m.append("Sent", None, None, forged)
    check("append foreign mail to Sent refused", typ != "OK", data)
except imaplib.IMAP4.error as e:
    check("append foreign mail to Sent refused", True, str(e))
m.select("Archive")
try:
    typ, data = m.uid("MOVE", "1", "Sent")
    check("move received mail into Sent refused", typ != "OK", data)
except imaplib.IMAP4.error as e:
    check("move received mail into Sent refused", True, str(e))

typ, data = m.create("Projects")
check("create folder", typ == "OK", data)
typ, data = m.rename("Projects", "Clients")
check("rename folder", typ == "OK", data)
typ, data = m.delete("Clients")
check("delete folder", typ == "OK", data)

# EXAMINE opens the folder read-only: the tagged answer says so, and a STORE is refused.
tag = m._new_tag()
m.send(tag + b" EXAMINE INBOX\r\n")
while True:
    line = m.readline()
    if line.startswith(tag):
        break
check("EXAMINE answers READ-ONLY", b"[READ-ONLY]" in line, line)
try:
    typ, data = m.uid("STORE", "3", "+FLAGS", "(\\Seen)")
    check("STORE refused while read-only", typ != "OK", data)
except imaplib.IMAP4.error as e:
    check("STORE refused while read-only", True, str(e))
m.select("INBOX")

# IDLE: deliver a message while idling, expect EXISTS.
m.select("INBOX")
tag = m._new_tag()
m.send(tag + b" IDLE\r\n")
line = m.readline()
check("idle continuation", line.startswith(b"+"), line)
started = time.time()


def deliver():
    time.sleep(3)
    subprocess.run(["node", "bridge/e2e/deliver.mjs", "idle1"], check=False, capture_output=True)


threading.Thread(target=deliver, daemon=True).start()
m.sock.settimeout(90)
got = b""
while time.time() - started < 90:
    line = m.readline()
    got += line
    if re.search(rb"\* \d+ EXISTS", got):
        break
check("IDLE push of new mail", re.search(rb"\* \d+ EXISTS", got) is not None, got)
print(f"     pushed after {time.time() - started:.1f}s")
m.send(b"DONE\r\n")
while True:
    line = m.readline()
    if line.startswith(tag):
        break
check("idle done", b"OK" in line, line)

# A change from elsewhere (another client) shows up on NOOP.
other = connect()
other.login(user, password)
other.select("INBOX")
other.uid("STORE", "3", "+FLAGS", "(\\Seen)")
other.logout()
typ, data = m.noop()
untagged = m.untagged_responses.get("FETCH", [])
check("flag change from another client on NOOP", any(b"\\Seen" in u for u in untagged), untagged)

m.logout()
print(f"ALL {len(passed)} CHECKS PASSED")
