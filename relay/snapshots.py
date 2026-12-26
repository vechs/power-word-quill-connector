"""Opt-in, short-lived copies of approved library documents. No Foundry filesystem access."""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import hmac
import json
import os
from pathlib import Path
import sqlite3
import stat
import time
from typing import NamedTuple


MAX_DOCUMENT = 512 * 1024
MAX_PAGES = 128
MAX_BYTES = 8 * 1024 * 1024
TOTAL_PAGES = 4096
TOTAL_BYTES = 128 * 1024 * 1024
APPLICATION_ID = 0x50575101  # PWQ, schema 1


@dataclass(frozen=True)
class SnapshotConfig:
    path: str
    ttl_seconds: int = 86400
    max_pages: int = MAX_PAGES
    max_bytes: int = MAX_BYTES

    def __post_init__(self):
        if (type(self.path) is not str or not Path(self.path).is_absolute()
                or type(self.ttl_seconds) is not int or not 1 <= self.ttl_seconds <= 604800):
            raise ValueError("Snapshots require an absolute path and a lifetime of 1 to 604800 seconds.")
        if (type(self.max_pages) is not int or not 1 <= self.max_pages <= 1024 or
                type(self.max_bytes) is not int or not 1 <= self.max_bytes <= 32 * 1024 * 1024):
            raise ValueError("Use 1 to 1024 snapshot pages and 1 to 33554432 bytes per user.")


class Grant(NamedTuple):
    world: str
    user: str
    gm: bool
    verifier: str

    def matches(self, secret):
        prefix = "pwq-library-v2" if self.gm else "cn-v1"
        key = f"{prefix}:{self.world}:{self.user}:{secret}".encode()
        return hmac.compare_digest(self.verifier, hashlib.sha256(key).hexdigest())


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode()


def inert(value):
    # A grant on the source does not authorise navigation to a linked target.
    if type(value) is list:
        return [inert(item) for item in value]
    if type(value) is dict:
        return {key: inert(item) for key, item in value.items() if key not in ("uuid", "link", "href")}
    return value


def project(doc):
    # Only called on a fresh, validated detail response. Never store the original
    # frame, secret, controls, audience, role permissions or linked document IDs.
    body = {key: doc[key] for key in ("uuid", "kind", "name", "parent", "revision", "subtype",
                                      "text", "details") if key in doc}
    if "blocks" in doc:
        body["blocks"] = inert(doc["blocks"])
    return body


def private_database(path, *, readonly=False):
    folder = path.parent.lstat()
    if not stat.S_ISDIR(folder.st_mode) or folder.st_uid != os.geteuid() or folder.st_mode & 0o077:
        raise ValueError("Use a private snapshot directory owned by the relay.")
    flags = os.O_RDONLY if readonly else os.O_RDWR | os.O_CREAT
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or
                info.st_mode & 0o077 or info.st_nlink != 1):
            raise ValueError("Use a private snapshot file owned by the relay.")
    finally:
        os.close(fd)
    db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0) if readonly else sqlite3.connect(path, timeout=0)
    try:
        if (readonly or info.st_size) and db.execute("PRAGMA application_id").fetchone()[0] != APPLICATION_ID:
            raise ValueError("Expected a PWQ snapshot file.")
        if readonly:
            # Never run startup recovery, update schema, purge or touch suspended grants.
            db.execute("PRAGMA query_only = ON")
            db.execute("PRAGMA trusted_schema = OFF")
            db.execute("PRAGMA temp_store = MEMORY")
            return db
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("PRAGMA secure_delete = ON")
        db.execute("PRAGMA temp_store = MEMORY")
        db.execute(f"PRAGMA application_id = {APPLICATION_ID}")
        db.execute("""CREATE TABLE IF NOT EXISTS pages (
            world TEXT, user TEXT, gm INTEGER, verifier TEXT, uuid TEXT, revision TEXT,
            saved INTEGER, expires INTEGER, body BLOB, digest BLOB,
            PRIMARY KEY (world, user, uuid))""")
        # A restart between a dirty hint and its checked delta must fail closed.
        with db:
            db.execute("CREATE TABLE IF NOT EXISTS pending (world TEXT,user TEXT,PRIMARY KEY(world,user))")
            db.execute("DELETE FROM pages WHERE (world,user) IN (SELECT world,user FROM pending)")
            db.execute("DELETE FROM pending")
            # A world listing only authorises the pack itself. Its individual
            # entries stay unavailable until the fresh pack index arrives.
            db.execute("""CREATE TABLE IF NOT EXISTS checking (
                world TEXT, user TEXT, uuid TEXT, PRIMARY KEY(world,user,uuid),
                FOREIGN KEY(world,user,uuid) REFERENCES pages ON DELETE CASCADE)""")
            db.execute("DELETE FROM pages WHERE (world,user,uuid) IN (SELECT world,user,uuid FROM checking)")
            db.execute("""CREATE TEMP VIEW available AS SELECT * FROM pages
                WHERE NOT EXISTS (SELECT 1 FROM checking c WHERE c.world=pages.world
                AND c.user=pages.user AND c.uuid=pages.uuid)""")
        return db
    except Exception:
        db.close()
        raise


def issuer_keys(cfg):
    return {w.world: hmac.digest(w.gm_secret.encode(),
            canonical(["pwq-snapshot-v1", cfg.foundry_origin, w.world]), "sha256")
            for w in cfg.worlds}


def page_digest(key, grant, uuid, revision, saved, expires, body):
    header = canonical([grant, uuid, revision, saved, expires])
    return hmac.digest(key, header + body, "sha256")


def snapshot_manifest(cfg, world, user):
    """Local operator inventory of verified, currently eligible copies for one account."""
    key = issuer_keys(cfg).get(world)
    if key is None or not cfg.snapshots:
        raise ValueError("Unknown snapshot scope.")
    # A single read transaction excludes interrupted updates even while the relay is stopped.
    sql = """SELECT gm, verifier, uuid, revision, saved, expires, body, digest FROM pages p
             WHERE p.world=? AND p.user=?
             AND NOT EXISTS (SELECT 1 FROM pending WHERE world=p.world AND user=p.user)
             AND NOT EXISTS (SELECT 1 FROM checking WHERE world=p.world AND user=p.user AND uuid=p.uuid)
             AND saved<=? AND saved>? AND expires>?"""
    db = private_database(Path(cfg.snapshots.path), readonly=True)
    try:
        now = int(time.time())
        ttl = cfg.snapshots.ttl_seconds
        scope = None
        fingerprints = {}
        size = 0
        until = None
        for gm, verifier, uuid, revision, saved, expires, body, digest in db.execute(
                sql, (world, user, now, now - ttl, now)):
            grant = Grant(world, user, bool(gm), verifier)
            if (scope is not None and grant != scope or type(body) is not bytes
                    or len(body) > MAX_DOCUMENT or type(digest) is not bytes or not hmac.compare_digest(
                        page_digest(key, grant, uuid, revision, saved, expires, body), digest)):
                raise ValueError("Invalid snapshot grant or contents.")
            size += len(body)
            if size > cfg.snapshots.max_bytes or len(fingerprints) >= cfg.snapshots.max_pages:
                raise ValueError("Snapshot scope over quota.")
            scope = grant
            end = min(expires, saved + ttl)
            until = min(until, end) if until is not None else end
            # Separate per-grant domains prevent guessing titles, comparing users or
            # correlating records across token rotations. Renewal alone is not a change.
            doc_key = hmac.digest(key, canonical(["pwq-manifest-v1", grant, uuid]), "sha256")
            identity = hmac.digest(doc_key, b"id", "sha256").hex()
            fingerprints[identity] = hmac.digest(doc_key, b"body:" + body, "sha256").hex()
        if until is not None and until <= time.time():
            raise ValueError("A copy expired during inventory.")
        return {"version": 1, "copies": fingerprints}
    finally:
        db.close()


class SnapshotStore:
    """Keep small local transactions synchronous with relay grant changes."""

    def __init__(self, cfg, changed=lambda *args: None):
        self.changed = changed
        self.ttl = cfg.snapshots.ttl_seconds
        self.max_pages = cfg.snapshots.max_pages
        self.max_bytes = cfg.snapshots.max_bytes
        self.keys = issuer_keys(cfg)
        self.db = private_database(Path(cfg.snapshots.path))
        self.purge()
        # A reduced per-user quota must take effect before the first inventory.
        with self.db:
            self.db.execute("DELETE FROM pages WHERE length(body)>?", (self.max_bytes,))
            self.db.execute("""DELETE FROM pages WHERE rowid IN (
                SELECT id FROM (
                    SELECT rowid AS id, row_number() OVER newest AS position,
                           sum(length(body)) OVER newest AS used FROM pages
                    WINDOW newest AS (PARTITION BY world,user ORDER BY saved DESC,rowid DESC)
                ) WHERE position>? OR used>?)""", (self.max_pages, self.max_bytes))
        # Changing the issuer or world secret invalidates all its previous grants.
        for grant in self.grants():
            if grant.world not in self.keys or self.load(grant) is None:
                self.revoke(grant.world, grant.user)

    def close(self):
        self.db.close()

    def purge(self):
        now = int(time.time())
        with self.db:
            self.db.execute("DELETE FROM pages WHERE saved > ? OR saved <= ? OR expires <= ?",
                            (now, now - self.ttl, now))

    def grants(self):
        rows = self.db.execute("""SELECT DISTINCT world, user, gm, verifier FROM pages""")
        return [Grant(w, u, bool(gm), v) for w, u, gm, v in rows]

    def matches(self, secret):
        return {grant for grant in self.grants()
                if grant.matches(secret) and self.expires(grant) > time.time()}

    def expires(self, grant):
        now = int(time.time())
        if self.db.execute("SELECT 1 FROM pending WHERE world=? AND user=?", grant[:2]).fetchone():
            return 0
        end, start = self.db.execute("""SELECT min(expires), min(saved) FROM available
            WHERE world=? AND user=? AND gm=? AND verifier=? AND saved<=? AND saved>? AND expires>?""",
            (*grant, now, now - self.ttl, now)).fetchone()
        return min(end, start + self.ttl) if end is not None else 0

    def suspend(self, grant):
        # A selective update can concern any previously visible page. Block
        # offline reads until the paired browser confirms the affected IDs.
        if not self.db.execute("SELECT 1 FROM pages WHERE world=? AND user=?", grant[:2]).fetchone():
            return
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO pending VALUES (?,?)", grant[:2])
        self.changed(grant.world, grant.user)

    def complete_delta(self, grant, data):
        # Revoke all touched rows, including a change without a new modifiedTime.
        affected = data["remove"] + [doc["uuid"] for doc in data["upsert"]]
        with self.db:
            self.db.executemany("""DELETE FROM pages WHERE world=? AND user=? AND gm=?
                                AND verifier=? AND uuid=?""", ((*grant, key) for key in affected))
            self.db.execute("DELETE FROM pending WHERE world=? AND user=?", grant[:2])
        self.changed(grant.world, grant.user)

    def abandon_delta(self, grant):
        if self.db.execute("SELECT 1 FROM pending WHERE world=? AND user=?", grant[:2]).fetchone():
            self.revoke(*grant[:2])

    def revoke(self, world, user):
        with self.db:
            self.db.execute("DELETE FROM pages WHERE world=? AND user=?", (world, user))
            self.db.execute("DELETE FROM pending WHERE world=? AND user=?", (world, user))
        self.changed(world, user)

    def reconcile(self, grant, revisions, *, packs=None, pack=None):
        """Check a world directory, one pack index, or only the named documents."""
        stale, checking, checked = [], [], []
        query = "SELECT uuid, revision FROM pages WHERE world=? AND user=? AND gm=? AND verifier=?"
        # Most calls check one detail against a potentially large library.
        if pack is None and packs is None and len(revisions) == 1:
            existing = self.db.execute(query + " AND uuid=?", (*grant, next(iter(revisions))))
        else:
            existing = self.db.execute(query, grant)
        for uuid, revision in existing:
            if pack is not None:
                if not uuid.startswith(f"Compendium.{pack}."):
                    continue
                checked.append((*grant[:2], uuid))
            elif packs is not None and uuid.startswith("Compendium."):
                if uuid.removeprefix("Compendium.").rsplit(".", 2)[0] in packs:
                    checking.append((*grant[:2], uuid))
                    continue
            elif packs is None and uuid not in revisions:
                continue
            if revision != revisions.get(uuid):
                stale.append((*grant, uuid))
        if stale or checked or checking:
            with self.db:
                self.db.executemany("""DELETE FROM pages
                    WHERE world=? AND user=? AND gm=? AND verifier=? AND uuid=?""", stale)
                self.db.executemany("INSERT OR IGNORE INTO checking VALUES (?,?,?)", checking)
                self.db.executemany("DELETE FROM checking WHERE world=? AND user=? AND uuid=?", checked)
            self.changed(grant.world, grant.user)

    def inventory(self, grant, pack=None):
        now = int(time.time())
        rows = self.db.execute("""SELECT uuid,revision,min(expires,saved+?) FROM available
            WHERE world=? AND user=? AND gm=? AND verifier=? AND saved<=? AND saved>? AND expires>?
            ORDER BY uuid""", (self.ttl, *grant, now, now - self.ttl, now))
        cached = [dict(uuid=uuid, revision=revision, expires=end) for uuid, revision, end in rows
                  if pack is None or uuid.startswith(f"Compendium.{pack}.")]
        reserved, = self.db.execute("SELECT count(*) FROM checking WHERE world=? AND user=?", grant[:2]).fetchone()
        return dict(cached=cached, reserved=reserved)

    def plan(self, grant, selected):
        self.purge()
        existing = self.db.execute("""SELECT uuid FROM pages WHERE world=? AND user=? AND gm=?
                                   AND verifier=? AND uuid GLOB 'Compendium.*'""", grant)
        dropped = {uuid: None for uuid, in existing
                   if uuid.removeprefix("Compendium.").rsplit(".", 2)[0] not in selected}
        if dropped:
            self.reconcile(grant, dropped)
        return dict(op="plan", limit=self.max_pages, ttl=self.ttl, **self.inventory(grant))

    def digest(self, grant, uuid, revision, saved, expires, body):
        return page_digest(self.keys[grant.world], grant, uuid, revision, saved, expires, body)

    def save(self, grant, doc, *, pack=None):
        if (doc["kind"] not in ("journal", "item", "actor") or
                (doc["uuid"].startswith("Compendium.") and
                 (not pack or not doc["uuid"].startswith(f"Compendium.{pack}.")))):
            raise ValueError("Only world documents and selected pack entries may be saved.")
        body = canonical(project(doc))
        if len(body) > MAX_DOCUMENT:
            return None
        self.purge()
        now = int(time.time())
        expires = now + self.ttl
        uuid, revision = doc["uuid"], doc["revision"]
        digest = self.digest(grant, uuid, revision, now, expires, body)
        with self.db:
            self.db.execute("""INSERT OR REPLACE INTO pages VALUES (?,?,?,?,?,?,?,?,?,?)""",
                            (*grant, uuid, revision, now, expires, body, digest))
            count, size, total, used = self.db.execute("""SELECT
                sum(world=? AND user=?), sum(CASE WHEN world=? AND user=? THEN length(body) ELSE 0 END),
                count(*), sum(length(body)) FROM pages""", (*grant[:2], *grant[:2])).fetchone()
            if count > self.max_pages or size > self.max_bytes or total > TOTAL_PAGES or used > TOTAL_BYTES:
                self.db.rollback()
                return None
        self.changed(grant.world, grant.user)
        return expires

    def load(self, grant, uuid=None):
        query = """SELECT uuid, revision, saved, expires, body, digest FROM available
            WHERE world=? AND user=? AND gm=? AND verifier=?"""
        args = grant
        if uuid is not None:
            query += " AND uuid=?"
            args = (*grant, uuid)
        docs = []
        now = int(time.time())
        for key, revision, saved, expires, body, digest in self.db.execute(query + " ORDER BY uuid", args):
            if type(body) is not bytes or type(digest) is not bytes or not hmac.compare_digest(
                    self.digest(grant, key, revision, saved, expires, body), digest):
                return None
            if not saved <= now < min(expires, saved + self.ttl):
                continue
            doc = json.loads(body)
            if uuid is None:
                for field in ("text", "blocks", "details"):
                    doc.pop(field, None)
            else:
                doc["secret"] = ""
            docs.append(dict(doc, access="observer", links=[], managed=False, audience=[]))
        return docs
