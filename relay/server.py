"""Isolated worlds on one Foundry instance. No chat history, disk queue or credential logging."""
from __future__ import annotations

import argparse
import asyncio
import base64
from collections import deque
from dataclasses import dataclass
import hashlib
import hmac
from ipaddress import ip_address
import json
from math import ceil
import os
from pathlib import Path
import re
import unicodedata
import secrets
import sqlite3
import ssl
import time
import unicodedata
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web
import yaml

if __package__:
    from .snapshots import Grant, SnapshotConfig, SnapshotStore, snapshot_manifest
else:
    from snapshots import Grant, SnapshotConfig, SnapshotStore, snapshot_manifest

TITLE = "PW: Quill (Relay)"
HEX = re.compile(r"[0-9a-f]{64}")
ID = re.compile(r"[a-zA-Z0-9_-]{1,64}")
PROTOCOL = 1
PROTOCOL_HEADER = "X-Call-Notes-Protocol"
CONNECTOR_VERSION = re.compile(r"[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}")
BUILD = os.environ.get("PWQ_RELAY_VERSION", "dev")
RELAY_VERSION = BUILD if (CONNECTOR_VERSION.fullmatch(BUILD) or re.fullmatch(r"git-[a-f0-9]{12,40}", BUILD)) else "dev"
MARKERS = {
    "encounter_start": "Encounter started",
    "encounter_end": "Encounter ended",
    "round": r"Round [1-9][0-9]{0,4}",
}
KINDS = frozenset("chat roll attack damage spell check save initiative healing action hero_point turn".split()) | MARKERS.keys()


@dataclass(frozen=True)
class World:
    world: str
    gm_secret: str
    wizard_secret: str | None = None

    def __post_init__(self):
        if not ID.fullmatch(self.world) or not HEX.fullmatch(self.gm_secret):
            raise ValueError("Set world ID and a 64-character lowercase hex GM key.")
        if self.wizard_secret is not None and (type(self.wizard_secret) is not str or
                                                not HEX.fullmatch(self.wizard_secret)):
            raise ValueError("A wizard signing key must be a 64-character lowercase hex string.")


@dataclass(frozen=True)
class Config:
    foundry_origin: str
    worlds: tuple[World, ...]
    foundry_url: str = "http://localhost:30000"
    listen: str = "127.0.0.1"
    port: int = 8443
    tls_certificate: str | None = None
    tls_key: str | None = None
    auth_attempts_per_minute: int = 120
    auth_global_per_minute: int = 600
    trusted_proxies: tuple[str, ...] = ()
    snapshots: SnapshotConfig | None = None
    pwq_origins: tuple[str, ...] = ()

    def __post_init__(self):
        if not self.worlds or len({w.world for w in self.worlds}) != len(self.worlds):
            raise ValueError("Configure one or more distinct worlds.")
        if len({w.gm_secret for w in self.worlds}) != len(self.worlds):
            raise ValueError("Give each world a different GM key.")
        keys = {w.gm_secret for w in self.worlds}
        for world in self.worlds:
            if world.wizard_secret:
                if world.wizard_secret in keys:
                    raise ValueError("Use independent GM and wizard signing keys for each world.")
                keys.add(world.wizard_secret)
        if not isinstance(self.listen, str) or not self.listen.strip() or type(self.port) is not int or not 1 <= self.port <= 65535:
            raise ValueError("Invalid listener address or port.")
        for limit in (self.auth_attempts_per_minute, self.auth_global_per_minute):
            if type(limit) is not int or not 1 <= limit <= 100000:
                raise ValueError("Authentication limits must be positive integers up to 100000.")
        for proxy in self.trusted_proxies:
            if not isinstance(proxy, str) or "%" in proxy or ip_address(proxy).is_unspecified:
                raise ValueError("Use exact IP addresses for trusted proxies.")
        if self.tls_certificate is not None or self.tls_key is not None:
            if not all(isinstance(v, str) and v.strip() for v in (self.tls_certificate, self.tls_key)):
                raise ValueError("Configure both TLS paths or omit both.")
        for allowed in self.pwq_origins:
            if (not isinstance(allowed, str) or not allowed.isascii()
                    or any(c.isspace() or c in "*\\%" for c in allowed)):
                raise ValueError("Use exact HTTPS origins for PWQ viewers.")
            parsed = urlsplit(allowed)
            if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                    or allowed != "https://" + parsed.netloc or parsed.netloc.endswith(":")
                    or parsed.port == 0):
                raise ValueError("PWQ origins must omit paths, credentials and wildcards.")
        if not isinstance(self.foundry_origin, str) or not isinstance(self.foundry_url, str):
            raise ValueError("Expected Foundry URLs as strings.")
        origin = urlsplit(self.foundry_origin)
        if (origin.scheme != "https" or not origin.hostname or origin.username is not None
                or self.foundry_origin != "https://" + origin.netloc):
            raise ValueError("foundry_origin must be an exact HTTPS origin with no path.")
        url = urlsplit(self.foundry_url)
        if url.scheme not in ("http", "https") or not url.hostname or url.username is not None or url.query or url.fragment:
            raise ValueError("foundry_url must be a trusted Foundry URL without credentials.")

    @classmethod
    def read(cls, path):
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Expected a configuration mapping.")
        if any(key in data and data[key] is None for key in ("tls_key", "tls_certificate")):
            raise ValueError("Omit both TLS settings for proxy termination.")
        # Scope overrides by world ID, never by array order.
        if "worlds" not in data and "world" in data:
            keys = ("world", "gm_secret", "wizard_secret", "gm_secret_file", "wizard_secret_file")
            data["worlds"] = [{k: data.pop(k) for k in keys if k in data}]
        if not isinstance(data.get("worlds"), list):
            raise ValueError("Expected a list of worlds.")
        for row in data["worlds"]:
            if not isinstance(row, dict) or not valid_id(row.get("world")):
                raise ValueError("Invalid world configuration.")
            for name in ("gm_secret", "wizard_secret"):
                key = "PWQ_RELAY_" + name.upper() + "_" + row["world"]
                if key in os.environ:
                    row[name] = os.environ[key]
                filename = os.environ.get(key + "_FILE", row.pop(name + "_file", None))
                if filename is None:
                    continue
                if not isinstance(filename, str) or not filename:
                    raise ValueError("Invalid world credential file.")
                try:
                    row[name] = (path.parent / filename).read_text(encoding="utf-8").rstrip("\r\n")
                except FileNotFoundError:
                    if not row.get(name):
                        raise ValueError("Missing world credential file.") from None
        if "snapshots" in data:
            if type(data["snapshots"]) is not dict:
                raise ValueError("Omit snapshots or supply private storage settings.")
            data["snapshots"] = SnapshotConfig(**data["snapshots"])
        if "pwq_origins" in data:
            if not isinstance(data["pwq_origins"], list):
                raise ValueError("Expected a list of PWQ HTTPS origins.")
            data["pwq_origins"] = tuple(data["pwq_origins"])
        if "trusted_proxies" in data:
            if not isinstance(data["trusted_proxies"], list):
                raise ValueError("Expected a list of trusted proxy IP addresses.")
            data["trusted_proxies"] = tuple(data["trusted_proxies"])
        data["worlds"] = tuple(World(**world) for world in data["worlds"])
        return cls(**data)

    def tls_context(self, directory):
        if self.tls_certificate is None:
            return None
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(directory / self.tls_certificate, directory / self.tls_key)
        return context


def limited(seconds):
    return web.HTTPTooManyRequests(headers={"Retry-After": str(max(1, ceil(seconds))),
                                            "Cache-Control": "no-store"})


class AuthLimits:
    """Bound all handshake paths together, before reads or token checks."""

    def __init__(self, cfg):
        self.proxies = {ip_address(addr) for addr in cfg.trusted_proxies}
        self.source_limit = cfg.auth_attempts_per_minute
        self.global_limit = cfg.auth_global_per_minute
        self.history = deque()
        self.sources = {}

    def source(self, request):
        peer = request.remote or "unknown"
        if self.proxies:
            try:
                forwarded = request.headers.getall("X-Forwarded-For", [])
                # Only the last hop set by the explicitly trusted peer is usable.
                if len(forwarded) == 1 and ip_address(peer) in self.proxies:
                    addr = forwarded[0].rsplit(",", 1)[-1].strip()
                    if "%" not in addr:
                        return str(ip_address(addr))
            except ValueError:
                pass
        return peer

    def check(self, source, now):
        # Every accepted attempt has exactly one timestamp in each index.
        # Blocked attempts allocate no entries, even under IP address churn.
        while self.history and self.history[0][0] <= now - 60:
            _, old = self.history.popleft()
            self.sources[old].popleft()
            if not self.sources[old]:
                del self.sources[old]
        attempts = self.sources.get(source)
        if attempts and len(attempts) >= self.source_limit:
            raise limited(attempts[0] + 60 - now)
        if len(self.history) >= self.global_limit:
            raise limited(self.history[0][0] + 60 - now)
        self.history.append((now, source))
        self.sources.setdefault(source, deque()).append(now)


def valid_text(text, limit=100):
    return (type(text) is str and 0 < len(text) <= limit and text == text.strip()
            and not re.search(r"[a-fA-F0-9]{64}", text)
            and all(c not in "<>" and unicodedata.category(c) not in {"Cc", "Cs", "Cf", "Zl", "Zp"} for c in text))


def valid_id(value):
    return type(value) is str and bool(ID.fullmatch(value))


def valid_dice(detail, d20):
    if type(detail) is not dict or detail.keys() - {"faces", "keep"}:
        return False
    faces = detail.get("faces")
    if type(faces) is not list or not 2 <= len(faces) <= 16:
        return False
    kept = []
    for die in faces:
        if (type(die) is not dict or die.keys() != {"sides", "value", "state"}
                or type(die["sides"]) is not int or not 2 <= die["sides"] <= 20
                or type(die["value"]) is not int or not 1 <= die["value"] <= die["sides"]
                or die["state"] not in ("kept", "dropped", "rerolled")):
            return False
        if die["state"] == "kept":
            kept.append(die["value"])
    if not kept or (d20 is not None and (kept != [d20] or any(die["sides"] != 20 for die in faces))):
        return False
    if "keep" not in detail:
        return True
    if d20 is None or len(faces) != 2 or not any(die["state"] == "dropped" for die in faces):
        return False
    values = [die["value"] for die in faces]
    return ((detail["keep"] == "highest" and d20 == max(values)) or
            (detail["keep"] == "lowest" and d20 == min(values)))


def valid_event(event):
    if type(event) is not dict or event.keys() - {"id", "kind", "user", "token", "text", "total", "d20", "dieStyle", "dice"}:
        return False
    if not valid_id(event.get("id")) or type(event.get("kind")) is not str or event["kind"] not in KINDS:
        return False
    if not valid_text(event.get("user")) or not valid_text(event.get("text"), 1000):
        return False
    if "token" in event and not valid_text(event["token"]):
        return False
    if "d20" in event and ("total" not in event or type(event["d20"]) is not int or not 1 <= event["d20"] <= 20):
        return False
    if "dice" in event and ("total" not in event or not valid_dice(event["dice"], event.get("d20"))):
        return False
    if "dieStyle" in event:
        style = event["dieStyle"]
        if ("d20" not in event or type(style) is not dict or "body" not in style
                or style.keys() - {"body", "label", "edge"}
                or any(type(value) is not int or not 0 <= value <= 0xffffff for value in style.values())):
            return False
    if event["kind"] in MARKERS:
        return (event["user"] == "Encounter" and "total" not in event and "token" not in event
                and re.fullmatch(MARKERS[event["kind"]], event["text"]) is not None)
    if event["kind"] == "turn":
        return event["text"] == "Player turn" and "total" not in event
    if "total" in event:
        return event["kind"] != "chat" and type(event["total"]) is int and abs(event["total"]) <= 2147483647
    return True


def parse_roster(packet):
    if type(packet) is not dict or set(packet) != {"players"}:
        raise ValueError()
    players = packet["players"]
    if type(players) is not list or len(players) > 200:
        raise ValueError()
    by_id = {}
    for player in players:
        if type(player) is not dict or set(player) != {"id", "name", "token", "verifier"}:
            raise ValueError()
        user = player["id"]
        if (not valid_id(user) or user in by_id or not valid_text(player["name"])
                or (player["token"] != "" and not valid_text(player["token"]))
                or not HEX.fullmatch(player["verifier"])):
            raise ValueError()
        by_id[user] = player
    return by_id


# Library traffic is independent of the v1 event stream. The authenticated
# Foundry tab remains the only source of document data and write decisions.
LIBRARY_LIMIT = 4 * 1024 * 1024
DOCUMENT_TYPES = {
    "actor": re.compile(rf"Actor\.{ID.pattern}"),
    "item": re.compile(rf"(?:Actor\.{ID.pattern}\.)?Item\.{ID.pattern}"),
    "scene": re.compile(rf"Scene\.{ID.pattern}"),
    "journal": re.compile(rf"JournalEntry\.{ID.pattern}\.JournalEntryPage\.{ID.pattern}"),
}


def valid_uuid(value, kind=None):
    if type(value) is not str:
        return False
    if kind is not None:
        return type(kind) is str and kind in DOCUMENT_TYPES and bool(DOCUMENT_TYPES[kind].fullmatch(value))
    return any(pattern.fullmatch(value) for pattern in DOCUMENT_TYPES.values())


def snapshot_uuid(value):
    return (type(value) is str and not value.startswith("Compendium.") and
            any(valid_uuid(value, kind) for kind in ("journal", "actor", "item")))


def valid_audience(ids):
    return ids == ["*"] or (type(ids) is list and len(ids) <= 256 and
                            all(valid_id(value) for value in ids) and len(set(ids)) == len(ids))


PACK_ID = re.compile(r"[a-zA-Z0-9_-]{1,128}\.[a-zA-Z0-9_-]{1,128}")
PACK_UUID = re.compile(rf"Compendium\.({PACK_ID.pattern})\.(Actor|Item|JournalEntry)\.({ID.pattern})")
PACK_KINDS = {"Actor": "actor", "Item": "item", "JournalEntry": "journal"}


def pack_uuid(value, kind=None, pack=None):
    match = type(value) is str and PACK_UUID.fullmatch(value)
    return bool(match and (pack is None or match[1] == pack) and
                (kind is None or PACK_KINDS[match[2]] == kind))


def sequence(value):
    return type(value) is int and 0 < value < 2**53


def wizard_links(value):
    """Only named references in descriptions, never raw enrichers or rolls."""
    if "[[[" in value or "]]]" in value or "]]{" in value:
        return False
    while "[[" in value:
        before, _, tail = value.partition("[[")
        token, end, value = tail.partition("]]")
        name, sep, kind = token.partition("|")
        if (not end or "]]" in before or not 1 <= len(name) <= 80 or name != name.strip() or
                not name[0].isalpha() or re.match(r"[Dd][0-9]", name) or
                any(unicodedata.category(c)[0] not in "LMN" and c not in " '’‘-–—&.,:()" for c in name) or
                (sep and not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9-]{0,31}", kind))):
            return False
    return "]]" not in value


def valid_wizard(request, artwork_origin=None, *, rule_profiles=True, template_origin=True):
    """Only closed, bounded PF2e schemas may reach a GM review dialog."""
    def text(value, description=False, links=False, limit=80):
        return (type(value) is str and
                (len(value) <= 3000 if description else 1 <= len(value) <= limit and value.strip() == value) and
                not re.search(r"[<>]|@[\w.:-]+\s*\[|\{\{|[a-fA-F0-9]{64}", value) and
                (wizard_links(value) if links else "[[" not in value and "]]" not in value) and
                not any(unicodedata.category(c) in ("Cc", "Cf", "Cs") and
                        not (description and c == "\n") for c in value))

    def integer(value, low, high):
        return type(value) is int and low <= value <= high

    damage_types = ("slashing", "piercing", "bludgeoning", "bleed", "acid", "cold", "electricity", "fire",
                    "sonic", "force", "vitality", "void", "mental", "poison", "spirit", "untyped")

    def shape(obj, required, optional=()):
        return type(obj) is dict and set(obj).difference(optional) == required

    def origin(row):
        return (template_origin and shape(row, {"name", "text"}, {"publication"}) and text(row["name"]) and
                ("publication" not in row or text(row["publication"], limit=200)) and
                type(row["text"]) is list and len(row["text"]) <= 256 and
                all(type(h) is str and HEX.fullmatch(h) for h in row["text"]))

    def detail(value):
        return text(value, True) and len(value) <= 500

    def condition(value):
        return detail(value) and 1 <= len(value) <= 160 and bool(value.strip())

    def slug(value):
        return text(value) and re.fullmatch(r"[a-z0-9][a-z0-9:_-]*", value) is not None

    def optional_list(obj, key, limit, check):
        if key not in obj:
            return True
        rows = obj[key]
        return type(rows) is list and 1 <= len(rows) <= limit and all(check(row) for row in rows)

    def rule(r):
        if type(r) is not dict or not optional_list(r, "predicate", 16, slug):
            return False
        # Profiles are exact native structures. A predicate, an additional
        # effect, or even a different exception needs its own reviewed schema.
        if r.get("key") == "Aura":
            return (rule_profiles and shape(r, {"key", "slug", "traits", "radius"}) and
                    r["slug"] == "frightful-presence" and r["traits"] == ["emotion", "fear", "mental"] and
                    integer(r["radius"], 1, 240))
        if r.get("key") == "AdjustDegreeOfSuccess":
            return (rule_profiles and shape(r, {"key", "selector", "adjustment"}) and
                    r["selector"] in ("fortitude", "reflex", "will") and
                    r["adjustment"] == {"all": "one-degree-better"})
        if r.get("key") == "ActiveEffectLike":
            return (rule_profiles and shape(r, {"key", "mode", "path", "value"}) and
                    r["mode"] == "override" and r["path"] == "system.attributes.hp.negativeHealing" and
                    r["value"] is True)
        if r.get("key") == "Resistance" and r.get("type") == "physical":
            return (rule_profiles and shape(r, {"key", "type", "value", "exceptions"}) and
                    integer(r["value"], 1, 50) and r["exceptions"] == [{
                        "definition": ["item:magical", "damage:type:bludgeoning"],
                        "label": "PF2E.IWR.Custom.MagicalBludgeoning"}])
        keys = set(r) - {"predicate"}
        if r.get("key") == "RollOption":
            return (keys == {"key", "domain", "option"} and
                    r["domain"] in ("all", "attack-roll", "damage", "skill-check") and slug(r["option"]))
        if r.get("key") == "DamageDice":
            return (keys == {"key", "selector", "diceNumber", "dieSize", "damageType"} and
                    r["selector"] in ("damage", "strike-damage") and integer(r["diceNumber"], 1, 20) and
                    r["dieSize"] in ("d4", "d6", "d8", "d10", "d12") and r["damageType"] in damage_types)
        if r.get("key") == "FlatModifier":
            return (keys == {"key", "selector", "type", "value"} and
                    r["selector"] in ("ac", "fortitude", "reflex", "will", "perception", "attack-roll",
                                      "damage", "saving-throw", "skill-check", "initiative", "speed",
                                      "strike-attack-roll", "strike-damage") and
                    r["type"] in ("status", "circumstance", "item", "untyped") and
                    (r["value"] == "@actor.level" or (integer(r["value"], -20, 20) and r["value"] != 0)))
        return (keys == {"key", "type", "value"} and r["key"] in ("Resistance", "Weakness") and
                r["type"] in damage_types and r["type"] != "untyped" and
                (r["value"] == "@actor.level" or integer(r["value"], 1, 50)))

    def frequency(row):
        return (shape(row, {"max", "per"}) and integer(row["max"], 1, 100) and
                row["per"] in ("turn", "round", "minute", "10-minutes", "hour", "day", "week", "month", "year"))

    def feature(row, action=False):
        required = {"name", "description", "cost"} if action else {"name", "description"}
        optional = {"rules", "trigger", "requirements", "frequency"} if action else {"rules"}
        return (shape(row, required, optional) and text(row["name"]) and
                text(row["description"], True, links=True) and len(row["description"]) <= 500 and
                (not action or ((integer(row["cost"], 0, 3) or row["cost"] == "reaction") and row["description"].strip())) and
                all(k not in row or detail(row[k]) for k in ("trigger", "requirements")) and
                ("frequency" not in row or frequency(row["frequency"])) and optional_list(row, "rules", 32, rule))

    def skill(row):
        if not shape(row, {"name", "modifier"}, {"kind"}):
            return False
        if "kind" in row:
            return (row["kind"] == "lore" and text(row["name"], limit=160) and
                    integer(row["modifier"], -10, 200))
        return text(row["name"]) and integer(row["modifier"], -10, 60)

    def special(row):
        return (shape(row, {"name", "modifier", "condition"}) and text(row["name"]) and
                integer(row["modifier"], -50, 100) and condition(row["condition"]))

    def defense(row):
        return shape(row, {"name", "value"}) and text(row["name"]) and integer(row["value"], 1, 999)

    def speed(row):
        return (shape(row, {"name", "value"}) and row["name"] in ("fly", "swim", "climb", "burrow") and
                integer(row["value"], 1, 500))

    def sense(row):
        return (shape(row, {"name", "acuity"}, {"range"}) and text(row["name"]) and
                row["acuity"] in ("precise", "imprecise", "vague") and
                ("range" not in row or integer(row["range"], 1, 5000)))

    def spell(row):
        return (shape(row, {"name", "rank"}, {"uses"}) and text(row["name"]) and integer(row["rank"], 0, 10) and
                ("uses" not in row or integer(row["uses"], 1, 100)))

    def casting(row):
        return (shape(row, {"name", "mode", "dc", "attack"}, {"tradition", "slots", "spells"}) and
                text(row["name"]) and row["mode"] in ("prepared", "spontaneous", "innate", "focus", "ritual") and
                ((row["mode"] == "ritual" and "tradition" not in row) or
                 row.get("tradition") in ("arcane", "divine", "occult", "primal")) and
                integer(row["dc"], 0, 100) and integer(row["attack"], -10, 60) and
                optional_list(row, "slots", 11, lambda n: integer(n, 0, 99)) and
                optional_list(row, "spells", 256, spell))

    def damage(row, prefix=""):
        return (type(row["damage"]) is str and row["damage_type"] in damage_types and
                re.fullmatch(r"(?:[1-9][0-9]{0,2}|(?:[1-9]|[1-4][0-9]|50)d(?:4|6|8|10|12)(?:[+-](?:0|[1-9][0-9]?|100))?)",
                             row["damage"]) is not None and
                (prefix+"category" not in row or row[prefix+"category"] in ("persistent", "precision", "splash")) and
                (prefix+"condition" not in row or condition(row[prefix+"condition"])))

    def extra(row):
        return shape(row, {"damage", "damage_type"}, {"category", "condition"}) and damage(row)

    strike_options = {"attack_traits", "extra_damage", "damage_category", "damage_condition",
                      "range_increment", "range_max"}

    def strike(row):
        return (shape(row, {"name", "attack", "damage", "damage_type"}, strike_options) and
                text(row["name"]) and integer(row["attack"], -10, 60) and damage(row, "damage_") and
                not ("range_increment" in row and "range_max" in row) and
                all(k not in row or integer(row[k], 1, 10000) for k in ("range_increment", "range_max")) and
                optional_list(row, "attack_traits", 256, lambda t: slug(t) and ":" not in t) and
                optional_list(row, "extra_damage", 256, extra))

    if type(request) is not dict or set(request) != {"op", "draft"} or request["op"] != "wizard":
        return False
    d = request["draft"]
    common = {"kind", "system", "name", "description"}
    if (type(d) is not dict or d.get("system") != "pf2e" or not text(d.get("name")) or
            not text(d.get("description"), True, links=True)):
        return False
    registry = d.get("game_notices", {})
    if "game_notices" in d and (type(registry) is not dict or not registry or
                                len(registry) > 32 or "attribution" not in d):
        return False
    try:
        if len(json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode()) > (196608 if registry else 32768):
            return False
        for key, body in registry.items():
            if (type(body) is not str or not body.strip() or len(body.encode()) > 131072
                    or hashlib.sha256(body.encode()).hexdigest() != key):
                return False
    except (UnicodeError, TypeError, ValueError):
        return False
    if "attribution" in d:
        rows = d["attribution"]
        fields = {"id","system","revision","publication","license","notice","ai","export"}
        if type(rows) is not list or not 1 <= len(rows) <= 32:
            return False
        used = set()
        for entry in rows:
            if type(entry) is not dict:
                return False
            linked = "notice_id" in entry
            if linked:
                key = entry["notice_id"]
                if type(key) is not str or key not in registry:
                    return False
                used.add(key)
            elif type(entry.get("notice")) is not str or not entry["notice"].strip() or len(entry["notice"]) > 21000:
                return False
            if (not shape(entry, (fields - {"notice"}) | {"notice_id"} if linked else fields) or entry["export"] is not True or
                    type(entry["ai"]) is not bool or entry["system"] != "pf2e" or
                    entry["license"] not in ("ORC","OGL") or entry["license"] != rows[0]["license"] or
                    type(entry["id"]) is not str or not HEX.fullmatch(entry["id"]) or
                    any(type(entry[key]) is not str or not entry[key].strip() or len(entry[key]) > limit
                        for key, limit in (("revision",100),("publication",160)))):
                return False
        try:
            if (used != registry.keys() or len({r["id"] for r in rows}) != len(rows) or
                    len(json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode()) > 24000):
                return False
        except UnicodeError:
            return False
        d = {key: value for key,value in d.items() if key not in {"attribution", "game_notices"}}
    if "artwork" in d:
        art = d["artwork"]
        if (d.get("kind") not in ("monster", "item") or not artwork_origin or
                not artwork_origin.startswith("https://") or
                not shape(art, {"url", "sha256"}) or type(art["sha256"]) is not str or
                not HEX.fullmatch(art["sha256"]) or type(art["url"]) is not str or
                len(art["url"]) > 1024 or not art["url"].startswith(artwork_origin + "/") or
                not re.fullmatch(r"(?:/[A-Za-z0-9_-][A-Za-z0-9._~-]*)*/api/v1/wizard/artwork/[0-9a-f]{64}",
                                 art["url"][len(artwork_origin):])):
            return False
        # Art is a separately bounded, signed transfer capability. Only the
        # mechanics count against the editor limit. The frame is still 32 KiB.
        d = {key: value for key, value in d.items() if key != "artwork"}
    try:
        if len(json.dumps(d, ensure_ascii=False, separators=(",", ":")).encode()) > 30000:
            return False
    except (ValueError, TypeError, RecursionError):
        return False
    if d.get("kind") == "item":
        return (set(d) - {"item_type", "traits", "rules"} == common | {"level", "price_gp", "rarity", "bulk"} and
                optional_list(d, "traits", 256, text) and optional_list(d, "rules", 32, rule) and
                d.get("item_type", "equipment") in ("equipment", "treasure") and
                integer(d["level"], 0, 30) and integer(d["price_gp"], 0, 1000000) and
                d["rarity"] in ("common", "uncommon", "rare", "unique") and
                d["bulk"] in ("0", "L", "1", "2", "3", "4", "5"))
    if d.get("kind") == "monster":
        stats = {"fortitude", "reflex", "will", "perception"}
        primary = {"strike", "attack", "damage", "damage_type"} | strike_options
        has_strike = not primary.isdisjoint(d)
        if has_strike:
            row = {k: d[k] for k in primary if k in d}
            row["name"] = row.pop("strike", None)
            if not strike(row):
                return False
        lists = {
            "traits": text, "languages": text, "skills": skill, "skill_modifiers": special,
            "actions": lambda row: feature(row, action=True), "passives": feature, "effects": feature,
            "items": feature, "immunities": lambda row: shape(row, {"name"}) and text(row["name"]),
            "resistances": defense, "weaknesses": defense, "senses": sense, "speeds": speed, "spellcasting": casting,
        }
        if "template_origin" in d and not origin(d["template_origin"]):
            return False
        optional = primary | {"adjustment", "attacks", "template_origin"} | set(lists)
        return (shape(d, common | stats | {"level", "hp", "ac", "speed"}, optional) and
                integer(d["level"], -1, 25) and integer(d["hp"], 1, 5000) and integer(d["ac"], 1, 80) and
                integer(d["speed"], 0, 200) and all(integer(d[k], -10, 60) for k in stats) and
                d.get("adjustment", "normal") in ("weak", "normal", "elite") and
                optional_list(d, "attacks", 9 if has_strike else 10, strike) and
                all(optional_list(d, key, 256, check) for key, check in lists.items()))
    return (d.get("kind") == "encounter" and set(d) == common | {"party_level", "party_size", "creatures"} and
            integer(d["party_level"], 1, 20) and integer(d["party_size"], 1, 12) and
            type(d["creatures"]) is list and 1 <= len(d["creatures"]) <= 12 and
            all(type(c) is dict and set(c) == {"name", "level", "count"} and text(c["name"]) and
                integer(c["level"], -1, 25) and abs(c["level"] - d["party_level"]) <= 4 and
                integer(c["count"], 1, 20) for c in d["creatures"]))


def valid_request(data, sync=False, levels=False, book_pages=False, directory=False):
    if type(data) is not dict:
        return False
    if directory and "cursor" in data:
        if type(data["cursor"]) is not str or not HEX.fullmatch(data["cursor"]):
            return False
        return ((set(data) == {"op", "cursor"} and data["op"] == "list") or
                (sync and set(data) == {"op", "pack", "cursor"} and data["op"] == "pack" and
                 type(data["pack"]) is str and PACK_ID.fullmatch(data["pack"])))
    if data == {"op": "list"}:
        return True
    if sync and data.get("op") == "sync":
        return set(data) == {"op", "since"} and sequence(data["since"])
    if sync and data.get("op") == "pack":
        return (set(data) in ({"op", "pack"}, {"op", "pack", "revision"}) and
                type(data["pack"]) is str and PACK_ID.fullmatch(data["pack"]) and
                ("revision" not in data or type(data["revision"]) is str and HEX.fullmatch(data["revision"])))
    if data.get("op") == "read":
        if sync and book_pages and set(data) == {"op", "uuid", "page"}:
            return (pack_uuid(data["uuid"], "journal") and type(data["page"]) is int and
                    1 <= data["page"] <= 10000)
        if levels and set(data) == {"op", "uuid", "level"}:
            return valid_uuid(data["uuid"], "scene") and valid_id(data["level"])
        return set(data) == {"op", "uuid"} and (valid_uuid(data["uuid"]) or sync and pack_uuid(data["uuid"]))
    if data.get("op") != "publish" or set(data) != {"op", "name", "text", "audience", "uuid", "revision"}:
        return False
    return (valid_text(data["name"], 160) and type(data["text"]) is str and
            0 < len(data["text"]) <= 32768 and data["text"].strip() and
            not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]", data["text"]) and
            valid_audience(data["audience"]) and
            ((data["uuid"] == "" and data["revision"] == "") or
             (valid_uuid(data["uuid"], "journal") and
              type(data["revision"]) is str and HEX.fullmatch(data["revision"]))))


def valid_href(value):
    # Only canonical HTTPS links emitted by the module. No userinfo,
    # local hosts, IP literals, credentials in queries or active schemes.
    if (type(value) is not str or len(value) > 2048 or not value.startswith("https://")
            or re.search(r"[\s\\<>?\x00-\x1f\x7f-\x9f\ud800-\udfff]|[a-fA-F0-9]{64}", value)):
        return False
    try:
        url = urlsplit(value)
        host = url.hostname or ""
        return (not url.username and "@" not in url.netloc and
                bool(re.fullmatch(r"[a-z0-9.-]+\.[a-z]{2,}", host)) and
                not host.endswith((".localhost", ".local", ".lan", ".internal")) and
                (url.port is None or 0 < url.port <= 65535))
    except ValueError:
        return False


def valid_blocks(blocks, sync=False):
    """Bound the inert description vocabulary independently of the frame size."""
    if type(blocks) is not list or len(blocks) > 2048:
        return False
    budget = 16384
    styles = {"bold", "italic", "underline", "strike", "code", "link"}

    def runs(values):
        nonlocal budget
        if type(values) is not list or len(values) > min(budget, 1024):
            return False
        budget -= len(values)
        for run in values:
            if (type(run) is not dict or type(run.get("text")) is not str or
                    re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]", run["text"]) or
                    run.keys() - styles - {"text", "href", "uuid"} or
                    any(run[key] is not True for key in styles.intersection(run)) or
                    len({"link", "href", "uuid"}.intersection(run)) > 1 or
                    ("href" in run and not valid_href(run["href"])) or
                    ("uuid" in run and not (valid_uuid(run["uuid"]) or sync and pack_uuid(run["uuid"])))):
                return False
        return True

    for block in blocks:
        if type(block) is not dict:
            return False
        kind = block.get("kind")
        if kind == "rule":
            if set(block) != {"kind"}:
                return False
        elif kind == "table":
            rows = block.get("rows")
            if set(block) != {"kind", "rows"} or type(rows) is not list or not 1 <= len(rows) <= 256:
                return False
            for row in rows:
                if type(row) is not list or not 1 <= len(row) <= 24:
                    return False
                for cell in row:
                    if (type(cell) is not dict or cell.keys() - {"runs", "header"} or
                            cell.get("header", True) is not True or not runs(cell.get("runs"))):
                        return False
        elif kind in ("paragraph", "quote", "heading", "bullet", "number"):
            keys = {"kind", "runs"}
            if kind in ("heading", "bullet", "number"):
                keys.add("level")
                if type(block.get("level")) is not int or not int(kind == "heading") <= block["level"] <= 6:
                    return False
            if kind == "number":
                keys.add("number")
                if type(block.get("number")) is not int or not 1 <= block["number"] <= 100000:
                    return False
            if set(block) != keys or not runs(block["runs"]):
                return False
        else:
            return False
    return True


def scene_png(text):
    if type(text) is not str or len(text) > 699052:
        return False
    try:
        data = base64.b64decode(text, validate=True)
    except ValueError:
        return False
    return (33 <= len(data) <= 524288 and data.startswith(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") and
            all(1 <= int.from_bytes(data[i:i + 4], "big") <= 2048 for i in (16, 20)))


def valid_document(doc, gm, detail=False, *, sync=False, pack=None, layout=False, levels=False,
                   book_pages=False, categories=False, journal_preview=False, pf2e=False):
    keys = {"kind", "name", "uuid", "access", "revision", "parent", "links", "managed", "audience"}
    if type(doc) is dict and "pf2eKind" in doc:
        if not (gm and pf2e and not detail and doc.get("kind") == "item" and
                doc["pf2eKind"] in ("items", "attacks", "effects", "actions", "passives")):
            return False
        keys.add("pf2eKind")
    if type(doc) is dict and "category" in doc:
        if not (categories and pack is None and doc.get("kind") == "journal" and
                "subtype" not in doc and valid_text(doc["category"], 160)):
            return False
        keys.add("category")
    if type(doc) is dict and "subtype" in doc:
        keys.add("subtype")
        if (doc.get("kind") != "journal" or doc.get("managed") or doc.get("secret") or
                doc["subtype"] not in ("journalentry", "person", "place", "poi", "organization", "quest", "event")):
            return False
    if detail:
        keys.update(("text", "secret"))
        if type(doc) is dict and "blocks" in doc:
            keys.add("blocks")
            if doc.get("kind") not in ("journal", "item") or not valid_blocks(doc["blocks"], sync):
                return False
        if type(doc) is dict and "page" in doc:
            keys.update(("page", "pageCount", "pageName"))
            if not (sync and layout and book_pages and pack and doc.get("kind") == "journal" and
                    "pages" not in doc and type(doc["page"]) is int and type(doc.get("pageCount")) is int and
                    1 <= doc["page"] <= doc["pageCount"] <= 10000 and valid_text(doc.get("pageName"), 160)):
                return False
        if type(doc) is dict and "pages" in doc:
            keys.add("pages")
            pages, blocks = doc["pages"], doc.get("blocks", [])
            if (not layout or not pack or doc.get("kind") != "journal" or type(pages) is not list or
                    not 2 <= len(pages) <= len(blocks) or pages[0] != 0 or
                    not all(type(i) is int and 0 <= i < len(blocks) and blocks[i]["kind"] == "heading"
                            for i in pages) or any(i >= j for i, j in zip(pages, pages[1:]))):
                return False
        if type(doc) is dict and "details" in doc:
            keys.add("details")
            details = doc["details"]
            actor = layout and doc.get("kind") == "actor" and (gm or doc.get("access") == "owner")
            if (not (actor or doc.get("kind") == "item") or type(details) is not list or len(details) > 24 or
                    not all(type(d) is dict and set(d) == {"label", "value"} and
                            valid_text(d["label"], 80) and valid_text(d["value"], 320) for d in details)):
                return False
        if type(doc) is dict and doc.get("kind") == "journal" and "map" in doc:
            if not (journal_preview and gm and layout and pack is None and not doc.get("managed") and
                    "subtype" not in doc and not doc.get("secret") and scene_png(doc["map"])):
                return False
            keys.add("map")
        if type(doc) is dict and doc.get("kind") == "scene":
            if "level" in doc or "levels" in doc:
                options = doc.get("levels")
                if (not layout or not levels or not gm or type(options) is not list or
                        not 1 <= len(options) <= 64 or
                        not all(type(item) is dict and set(item) == {"id", "name"} and
                                valid_id(item["id"]) and valid_text(item["name"], 160) for item in options)):
                    return False
                ids = {item["id"] for item in options}
                if len(ids) != len(options) or not valid_id(doc.get("level")) or doc["level"] not in ids:
                    return False
                keys.update(("level", "levels"))
            if "map" in doc:
                if not layout or not gm or not scene_png(doc["map"]):
                    return False
                keys.add("map")
            keys.add("pins")
            pins = doc.get("pins")
            if type(pins) is not list or len(pins) > 512 or type(doc.get("links")) is not list:
                return False
            if not all(type(pin) is dict and set(pin) == {"uuid", "x", "y"} and
                       pin["uuid"] in doc["links"] and all(type(pin[k]) in (int, float) and
                       0 <= pin[k] <= 1 for k in ("x", "y")) for pin in pins):
                return False
    return (type(doc) is dict and set(doc) == keys and type(doc["kind"]) is str and
            (valid_uuid(doc["uuid"], doc["kind"]) if pack is None else
             (pack_uuid(doc["uuid"], doc["kind"], pack) and not doc["managed"] and
              not doc.get("secret") and "subtype" not in doc and not doc["links"])) and
            doc["access"] in ("owner", "observer") and type(doc["managed"]) is bool and
            (not doc["managed"] or (gm and doc["kind"] == "journal")) and
            valid_audience(doc["audience"]) and (doc["managed"] or not doc["audience"]) and
            valid_text(doc["name"], 160) and (doc["parent"] == "" or valid_text(doc["parent"], 160)) and
            type(doc["revision"]) is str and HEX.fullmatch(doc["revision"]) and
            type(doc["links"]) is list and len(doc["links"]) <= 512 and
            all(valid_uuid(u) for u in doc["links"]) and
            (not detail or (type(doc["text"]) is str and type(doc["secret"]) is str and
                            (not doc["secret"] or (gm and doc["kind"] == "journal")))))


def valid_offline(doc, detail):
    match = PACK_UUID.fullmatch(doc["uuid"])
    return ((match or snapshot_uuid(doc["uuid"])) and
            valid_document(doc, False, detail, pack=match[1] if match else None))


def valid_delta(data, request, gm):
    if (set(data) != {"op", "base", "seq", "remove", "upsert"} or
            not sequence(data["base"]) or not sequence(data["seq"]) or
            data["base"] != request["since"] or data["seq"] != data["base"] + 1 or
            type(data["remove"]) is not list or type(data["upsert"]) is not list or
            len(data["remove"]) + len(data["upsert"]) > 10000 or
            not all(valid_uuid(key) for key in data["remove"]) or
            not all(valid_document(d, gm, categories=request.get("directoryCursor"),
                                   pf2e=request.get("pf2eKinds") and not request.get("snapshot")) for d in data["upsert"])):
        return False
    keys = data["remove"] + [d["uuid"] for d in data["upsert"]]
    return len(set(keys)) == len(keys)


def valid_pack(data, request, gm):
    return (set(data) == {"op", "pack", "revision", "docs", "truncated", "unchanged"} and
            data["op"] == "pack" and data["pack"] == request["pack"] and
            type(data["revision"]) is str and HEX.fullmatch(data["revision"]) and
            type(data["truncated"]) is bool and type(data["unchanged"]) is bool and
            type(data["docs"]) is list and len(data["docs"]) <= 10000 and
            (not data["unchanged"] or not data["docs"] and request.get("revision") == data["revision"]) and
            all(valid_document(d, gm, pack=data["pack"],
                               pf2e=request.get("pf2eKinds") and not request.get("snapshot")) for d in data["docs"]) and
            len({d["uuid"] for d in data["docs"]}) == len(data["docs"]))


def valid_packs(packs):
    return (type(packs) is list and len(packs) <= 512 and
            all(type(p) is dict and set(p) == {"id", "name", "kind"} and
                type(p["id"]) is str and PACK_ID.fullmatch(p["id"]) and
                valid_text(p["name"], 160) and p["kind"] in PACK_KINDS.values() for p in packs) and
            len({p["id"] for p in packs}) == len(packs))


def valid_response(data, request, world, user, gm, sync=False):
    if type(data) is not dict:
        return False
    if data.get("op") == "error":
        if sync and data == {"op": "error", "code": "stale"}:
            return True
        return set(data) == {"op", "code"} and data["code"] in (
            "invalid", "conflict", "denied", "unavailable", "rejected", "busy")
    if request["op"] == "publish":
        return (gm and set(data) == {"op", "uuid", "revision"} and data["op"] == "published" and
                valid_uuid(data["uuid"], "journal") and
                (not request["uuid"] or data["uuid"] == request["uuid"]) and
                type(data["revision"]) is str and HEX.fullmatch(data["revision"]))
    if request["op"] == "read":
        match = sync and PACK_UUID.fullmatch(request["uuid"])
        return (set(data) == {"op", "doc"} and data["op"] == "read" and
                valid_document(data["doc"], gm, True, sync=sync, pack=match[1] if match else None,
                               layout=bool(request.get("layout") and not request.get("snapshot")),
                               categories=request.get("directoryCursor") and not request.get("snapshot"),
                               journal_preview=request.get("journalPreview") and not request.get("snapshot"),
                               levels=request.get("levels", False), book_pages=request.get("bookPages", False)) and
                ("page" not in request or data["doc"].get("page") == request["page"]) and
                ("page" not in data["doc"] or data["doc"]["page"] == request.get("page", 1)) and
                ("level" not in request or data["doc"].get("level") == request["level"]) and
                data["doc"]["uuid"] == request["uuid"])
    if "cursor" in request or "cursor" in data or "next" in data:
        if (not request.get("directoryCursor") or request.get("snapshot") or
                data.get("op") not in ("list", "pack") or
                ("cursor" in request) != ("cursor" in data) or
                ("cursor" in request and (type(data["cursor"]) is not str or not HEX.fullmatch(data["cursor"]) or
                                          data["cursor"] != request["cursor"])) or
                ("next" in data and (type(data["next"]) is not str or not HEX.fullmatch(data["next"]) or
                                     data["next"] == data.get("cursor") or data.get("truncated") is not True))):
            return False
        data = {k: v for k, v in data.items() if k not in ("next", "cursor")}
    if request["op"] == "pack":
        return sync and valid_pack(data, request, gm)
    if request["op"] == "sync" and data.get("op") == "delta":
        return sync and valid_delta(data, request, gm)
    keys = {"op", "world", "user", "name", "gm", "players", "docs", "truncated"}
    if sync and "seq" in data:
        if not sequence(data["seq"]) or not valid_packs(data.get("packs")):
            return False
        keys.update(("seq", "packs"))
    return (set(data) == keys and
            data["op"] == "list" and data["world"] == world and data["user"] == user and
            valid_text(data["name"], 100) and data["gm"] is gm and type(data["truncated"]) is bool and
            type(data["players"]) is list and len(data["players"]) <= 256 and (gm or not data["players"]) and
            all(type(p) is dict and set(p) == {"id", "name"} and valid_id(p["id"]) and
                valid_text(p["name"]) for p in data["players"]) and
            type(data["docs"]) is list and len(data["docs"]) <= 10000 and
            all(valid_document(d, gm, categories=request.get("directoryCursor"),
                                   pf2e=request.get("pf2eKinds") and not request.get("snapshot")) for d in data["docs"]))


def browser_blocks(blocks, listed):
    """Project validated inert styles and exact links to the current browser page only."""
    def runs(values):
        return [{key: value for key, value in run.items() if key not in ("href", "link") and
                 (key != "uuid" or value in listed)} for run in values]

    result = []
    for block in blocks:
        if block["kind"] == "table":
            rows = [[dict(cell, runs=runs(cell["runs"])) for cell in row] for row in block["rows"]]
            result.append(dict(block, rows=rows))
        elif "runs" in block:
            result.append(dict(block, runs=runs(block["runs"])))
        else:
            result.append(block)
    return result


class Library:
    """One enrolled browser, at most one desktop reader and one in-flight operation."""

    def __init__(self, world, module, user, gm, verifier, snapshots=None):
        self.world, self.module, self.user = world, module, user
        self.gm, self.verifier = gm, verifier
        self.grant = Grant(world, user, gm, verifier)
        self.snapshots = snapshots
        self.sync = False
        self.current = None
        self.reader = None
        self.browser = self.wizard = self.choices = self.directory = False
        self.listed = {}
        self.browser_packs = {}
        self.session = None
        self.pending = None
        self.timer = None
        self.invalidated = False
        self.delta = False
        self.parts = []
        self.clear_plan()

    def clear_plan(self):
        self.seq = None
        self.dirty = False
        self.revisions = {}
        self.packs = {}
        self.selected = None
        self.active_pack = None
        self.pack_revisions = {}

    def matches_gm(self, secret):
        return self.gm and self.grant.matches(secret)

    def detach(self):
        ws = self.reader
        if self.snapshots:
            self.snapshots.abandon_delta(self.grant)
        if self.timer:
            self.timer.cancel()
        self.browser = self.wizard = self.choices = self.directory = False
        self.clear_browser()
        self.timer = self.pending = self.reader = self.session = self.current = None
        self.parts.clear()
        self.clear_plan()
        self.invalidated = False
        return ws

    def clear_browser(self):
        self.listed.clear()
        self.browser_packs.clear()

    def browser_request(self, request):
        # A browser never inherits desktop writes, snapshot controls, scene
        # options, conditional pack checks or sync deltas with its live reads.
        if not valid_request(request, sync=self.directory, book_pages=self.directory, directory=self.directory):
            return False
        if request["op"] == "read":
            return request["uuid"] in self.listed
        if request["op"] == "pack":
            return self.directory and "revision" not in request and request["pack"] in self.browser_packs
        return request["op"] == "list"

    def browser_projection(self, data):
        # Never forward audience, links, identifiers of users, secrets, maps
        # or unreviewed fields. Bind reads to the current authorised directory.
        if self.invalidated or data["op"] == "invalidate":
            self.clear_browser()
            return {"op": "invalidate"}
        if self.choices:
            # Only labels can become wizard inputs. No parent names, object
            # keys, world metadata, descriptions or capabilities cross here.
            if data["op"] != "list":
                return {"op": "invalidate"}
            choices = []
            for row in data["docs"]:
                if ("pf2eKind" in row and valid_text(row["name"], 80) and
                        not re.search(r"@[\w.:-]+\s*\[|\[\[|\]\]|\{\{", row["name"])):
                    choices.append({"name": row["name"], "pf2eKind": row["pf2eKind"]})
                    if len(choices) > 2048:
                        break
            return {"op": "choices", "choices": choices[:2048], "truncated": data["truncated"] or len(choices) > 2048}
        if data["op"] in ("list", "pack"):
            extra = {}
            if data["op"] == "list":
                self.browser_packs.clear()
                if self.directory and "packs" in data:
                    self.browser_packs = {p["id"]: p["kind"] for p in data["packs"]}
                    extra["packs"] = data["packs"]
            else:
                kind = self.browser_packs.get(data["pack"])
                if not self.directory or not kind or any(d["kind"] != kind for d in data["docs"]):
                    self.clear_browser()
                    return {"op": "invalidate"}
                extra["pack"] = data["pack"]
            fields = ("uuid", "name", "parent", "kind", "category") if self.directory else ("uuid", "name", "parent", "kind")
            docs = [{k: d[k] for k in fields if k in d}
                    for d in data["docs"] if d["kind"] in ("actor", "journal", "item")]
            self.listed = {d["uuid"]: d["revision"] for d in data["docs"] if d["kind"] in ("actor", "journal", "item")}
            return {"op": data["op"], "docs": docs, "truncated": data["truncated"], **extra,
                    **{k: data[k] for k in ("cursor", "next") if k in data}}
        if data["op"] == "read":
            doc = data["doc"]
            if self.listed.get(doc["uuid"]) == doc["revision"]:
                fields = ("uuid", "kind", "name", "parent", "text", "details")
                body = {k: doc[k] for k in fields if k in doc}
                if self.directory:
                    for key in ("category", "page", "pageName", "pageCount", "pages"):
                        if key in doc:
                            body[key] = doc[key]
                    if "blocks" in doc:
                        body["blocks"] = browser_blocks(doc["blocks"], self.listed)
                return {"op": "read", "doc": body}
            self.clear_browser()
            return {"op": "invalidate"}
        if data["op"] == "error":
            if self.directory and data.get("code") in ("denied", "stale"):
                self.clear_browser()
                return {"op": "invalidate"}
            return data
        raise ValueError()

    async def forward(self, data):
        reader = self.reader
        if not reader or reader.closed:
            return
        if self.browser:
            if not self.current():
                return await reader.close(code=1008)
            data = self.browser_projection(data)
        try:
            await asyncio.wait_for(reader.send_json(data, dumps=encode), 5)
        except (ConnectionError, asyncio.TimeoutError):
            await reader.close(code=1011)

    def snapshot_request(self, request):
        """Consume a local command or return a fresh browser request. No desktop bodies."""
        invalid = {"op": "error", "code": "invalid"}
        denied = {"op": "error", "code": "denied"}
        stale = {"op": "error", "code": "stale"}
        if not self.sync or not self.snapshots:
            return invalid
        if not self.current():
            return denied
        uuid = request.get("uuid")
        if request["op"] == "snapshot":
            if set(request) == {"op", "uuid"}:
                # Keep the single-document, explicit world save on older clients.
                return {"op": "read", "uuid": uuid} if snapshot_uuid(uuid) else invalid
            if (set(request) != {"op", "uuid", "revision"} or
                    not (snapshot_uuid(uuid) or pack_uuid(uuid)) or
                    type(request["revision"]) is not str or not HEX.fullmatch(request["revision"])):
                return invalid
        if self.seq is None or self.dirty:
            return stale
        if request["op"] == "autosync":
            packs = request.get("packs")
            if (set(request) != {"op", "packs"} or type(packs) is not list or len(packs) > 32 or
                    not all(type(p) is str and PACK_ID.fullmatch(p) for p in packs) or
                    len(set(packs)) != len(packs)):
                return invalid
            if not set(packs) <= self.packs.keys():
                return denied
            self.selected = set(packs)
            self.active_pack = None
            self.pack_revisions.clear()
            return self.snapshots.plan(self.grant, self.selected)
        if self.selected is None:
            return denied
        if request["op"] == "pack":
            if (set(request) != {"op", "pack", "snapshot"} or request["snapshot"] is not True or
                    type(request.get("pack")) is not str):
                return invalid
            if request["pack"] not in self.selected:
                return denied
            # Only one automated pack index is retained. Interactive pack
            # navigation does not displace the current background selection.
            self.active_pack = None
            self.pack_revisions.clear()
            return {"op": "pack", "pack": request["pack"]}
        known = self.pack_revisions if pack_uuid(uuid) else self.revisions
        if known.get(uuid) != request["revision"]:
            return stale
        return {"op": "read", "uuid": uuid}

    def snapshot_response(self, data):
        store = self.snapshots
        pending = self.pending
        snapshot = pending.get("snapshot")
        if snapshot:
            if not self.current():
                return {"op": "error", "code": "denied"}
            if self.invalidated:
                # A concurrent incremental edit needs a new sync plan. A
                # denial instead discards the desktop's authorised directory.
                retry = self.dirty and self.delta and "revision" in pending
                return {"op": "error", "code": "stale" if retry else "denied"}
        if data["op"] == "list" and not self.invalidated:
            store.abandon_delta(self.grant)
            self.clear_plan()
            self.seq = None if "next" in data or "cursor" in data else data.get("seq")
            self.revisions = {row["uuid"]: row["revision"] for row in data["docs"]}
            self.packs = {p["id"]: p["kind"] for p in data.get("packs", ())}
            store.reconcile(self.grant, self.revisions, packs=self.packs)
            if self.sync:
                data["snapshots"] = True
                if self.seq is not None:
                    data["autoSync"] = True
        elif data["op"] == "delta" and not self.invalidated:
            if self.seq is not None:
                if self.seq != data["base"]:
                    self.clear_plan()
                    store.revoke(self.world, self.user)
                    return {"op": "error", "code": "stale"}
                for key in data["remove"]:
                    self.revisions.pop(key, None)
                self.revisions.update((row["uuid"], row["revision"]) for row in data["upsert"])
                if len(self.revisions) > 10000:
                    raise ValueError()
                self.seq = data["seq"]
                self.dirty = False
            store.complete_delta(self.grant, data)
        elif data["op"] == "pack" and not data["unchanged"] and not self.invalidated:
            pack = data["pack"]
            revisions = {row["uuid"]: row["revision"] for row in data["docs"]}
            if pack in self.packs and any(row["kind"] != self.packs[pack] for row in data["docs"]):
                raise ValueError()
            store.reconcile(self.grant, revisions, pack=pack)
            if snapshot:
                self.active_pack = pack
            if self.active_pack == pack:
                self.pack_revisions = revisions
            if snapshot:
                # Stay within the 4 MiB frame even with a full cache inventory.
                data["docs"] = [{key: row[key] for key in ("uuid", "kind", "revision")}
                                for row in data["docs"]]
                data.update(store.inventory(self.grant, pack))
        elif data["op"] == "read":
            doc = data["doc"]
            store.reconcile(self.grant, {doc["uuid"]: doc["revision"]})
            known = self.pack_revisions if pack_uuid(doc["uuid"]) else self.revisions
            if known.get(doc["uuid"]) != doc["revision"]:
                known.pop(doc["uuid"], None)
            if snapshot:
                if "revision" in pending and pending["revision"] != doc["revision"]:
                    return {"op": "error", "code": "stale"}
                pack = PACK_UUID.fullmatch(doc["uuid"])
                expires = store.save(self.grant, doc, pack=pack[1] if pack else None)
                if expires is None:
                    return {"op": "error", "code": "busy"}
                return {"op": "saved", "uuid": doc["uuid"], "expires": expires}
        elif data.get("code") == "denied":
            if pending["op"] == "pack":
                if self.active_pack == pending["pack"]:
                    self.pack_revisions.clear()
                store.reconcile(self.grant, {}, pack=pending["pack"])
            elif pending["op"] == "read":
                if pack_uuid(pending["uuid"]):
                    self.pack_revisions.pop(pending["uuid"], None)
                    store.reconcile(self.grant, {pending["uuid"]: None})
                elif snapshot_uuid(pending["uuid"]):
                    self.clear_plan()
                    store.revoke(self.world, self.user)
        return data

    async def receive(self, packet):
        if not self.reader or self.session != packet.get("session"):
            return  # A reply to an expired desktop connection.
        if packet.get("invalidate") is True:
            delta = self.sync and packet.get("delta") is True
            if self.snapshots:
                if delta:
                    self.dirty = True
                    self.snapshots.suspend(self.grant)
                else:
                    self.clear_plan()
                    self.snapshots.revoke(self.world, self.user)
            if self.wizard:
                return  # Never return directory changes to a create-only session.
            if self.pending:
                self.delta = delta and (not self.invalidated or self.delta)
                self.invalidated = True
            else:
                await self.forward({"op": "invalidate", "delta": True} if delta else {"op": "invalidate"})
            return
        # Keep the v1 socket's 64 KiB frame limit, including before authentication.
        chunk = packet.get("chunk")
        if (not self.pending or type(chunk) is not str or not 0 < len(chunk) <= 8192 or
                len(self.parts) >= 514 or type(packet.get("last")) is not bool):
            raise ValueError()
        self.parts.append(chunk)
        if not packet["last"]:
            return
        payload = "".join(self.parts)
        self.parts.clear()
        if len(payload.encode()) > LIBRARY_LIMIT:
            raise ValueError()
        data = json.loads(payload)
        if self.wizard:
            reader = self.reader
            # Newer replies and older-module errors alike disclose only a status.
            status = "failed"
            if (type(data) is dict and set(data) == {"op", "status"} and data["op"] == "result" and
                    data["status"] in ("created", "reused", "rejected", "conflict", "partial")):
                status = data["status"]
            if self.current():
                await asyncio.wait_for(reader.send_json({"op": "result", "status": status}), 3)
            await reader.close()
            return
        if not valid_response(data, self.pending, self.world, self.user, self.gm, self.sync or self.directory):
            # Drop the entire projection on a malformed live pack read. A
            # formatting defect in one entry must not kill the event socket.
            if (self.pending["op"] == "read" and pack_uuid(self.pending["uuid"]) and
                    not self.pending.get("snapshot") and type(data) is dict and data.get("op") == "read" and
                    type(data.get("doc")) is dict and data["doc"].get("uuid") == self.pending["uuid"]):
                data = {"op": "error", "code": "unavailable"}
            else:
                raise ValueError()
        if self.snapshots and not self.browser:
            data = self.snapshot_response(data)
        session = self.session
        self.timer.cancel()
        self.pending = self.timer = None
        await self.forward(data)
        if self.session == session and not self.pending and self.invalidated:
            self.invalidated = False
            if self.browser:
                return  # Already replaced the pending payload with invalidate.
            await self.forward({"op": "invalidate", "delta": True} if self.delta else {"op": "invalidate"})

    async def serve(self, ws, sync=False, current=None, layout=False, levels=False, browser=False, wizard=False,
                    book_pages=False, directory=False, journal_preview=False, pf2e_kinds=False, choices=False,
                    capabilities=None, grant=None, artwork_origin=None):
        self.wizard = wizard
        self.choices = choices
        requested = False
        expiry = None
        self.browser = browser
        self.sync, self.current = sync, current
        self.reader = ws
        self.session = secrets.token_hex(16)
        try:
            if wizard or choices:
                if choices:
                    expiry = asyncio.get_running_loop().call_later(60, lambda: asyncio.create_task(ws.close()))
                self.timer = asyncio.get_running_loop().call_later(
                    15, lambda: asyncio.create_task(ws.close(code=1008)))
                await asyncio.wait_for(ws.send_json({"op": "ready", **(capabilities or {})}), 3)
            elif browser:
                await asyncio.wait_for(ws.send_json({"ready": True, "protocol": 2, "directory": 1}), 3)
            async for frame in ws:
                if (self.reader is not ws or self.module.closed or self.pending or
                        frame.type != aiohttp.WSMsgType.TEXT):
                    break
                request = frame.json()
                if choices:
                    if requested or not self.gm or not current() or request != {"op": "list"}:
                        await ws.close(code=1008)
                        break
                    requested = True
                    self.timer.cancel()
                elif wizard:
                    # Verify the exact frame once at dispatch. The GM may finish
                    # reviewing after grant expiry, but no second submission is valid.
                    features = (capabilities or {}).get("features", [])
                    if (requested or not self.gm or not current() or
                            not valid_wizard(request, artwork_origin if grant else None,
                                             rule_profiles="wizard_rule_profiles" in features,
                                             template_origin="wizard_template_origin" in features) or
                            ("game_notices" in request["draft"] and "wizard_notices" not in features) or
                            (grant and (time.time() >= grant["expires"] or
                                        hashlib.sha256(frame.data.encode()).hexdigest() != grant["digest"]))):
                        await ws.send_json({"op": "result", "status": "failed"})
                        break
                    requested = True
                    self.timer.cancel()
                elif browser:
                    if not current():
                        break
                    if (type(request) is dict and type(request.get("cursor")) is int and
                            request == {"op": "list", "cursor": 1}):
                        self.directory = directory = True
                        request = {"op": "list"}
                    if not self.browser_request(request):
                        # Invalid commands disclose nothing and do not affect
                        # the currently authorised selection.
                        await asyncio.wait_for(ws.send_json({"op": "error", "code": "denied"}), 5)
                        continue
                    if request["op"] in ("list", "pack"):
                        self.listed.clear()
                snapshot = type(request) is dict and (
                    request.get("op") in ("autosync", "snapshot") or
                    request.get("op") == "pack" and "snapshot" in request)
                if snapshot:
                    original = request
                    request = self.snapshot_request(original)
                    if request["op"] in ("plan", "error"):
                        await self.forward(request)
                        continue
                allow_levels = self.gm and layout and levels and not snapshot
                allow_pages = self.directory or (
                    book_pages and self.sync and layout and not snapshot and not browser and not wizard)
                allow_cursor = directory and (self.sync or browser) and not snapshot and not wizard
                if not wizard and not valid_request(request, self.sync or self.directory, allow_levels, allow_pages, allow_cursor):
                    await self.forward({"op": "error", "code": "invalid"})
                    continue
                if request["op"] == "publish" and not self.gm:
                    await self.forward({"op": "error", "code": "denied"})
                    continue
                self.pending = {"op": request["op"], "uuid": request.get("uuid")}
                if request["op"] in ("sync", "pack"):
                    self.pending = request.copy()
                if snapshot:
                    self.pending["snapshot"] = True
                    if "revision" in original:
                        self.pending["revision"] = original["revision"]
                self.timer = asyncio.get_running_loop().call_later(
                    120, lambda: asyncio.create_task(ws.close(code=1008)))
                envelope = {"library": 2, "session": self.session, "request": request}
                if allow_cursor and request["op"] in ("list", "sync", "pack", "read"):
                    self.pending["directoryCursor"] = True
                    envelope["directoryCursor"] = 1
                    if "cursor" in request:
                        self.pending["cursor"] = request["cursor"]
                if (self.gm and (pf2e_kinds or choices) and not snapshot and
                        request["op"] in ("list", "sync", "pack")):
                    envelope["pf2eKinds"] = 1
                    self.pending["pf2eKinds"] = True
                if wizard:
                    envelope["wizard"] = 1
                    if grant:
                        envelope["wizardGrant"] = 1
                        if "artwork" in request["draft"]:
                            envelope["artworkOrigin"] = artwork_origin
                if snapshot:
                    envelope["snapshot"] = 1
                if self.sync or self.directory:
                    envelope["sync"] = 1
                if request["op"] == "read":
                    # Older modules ignore the capability and send plain text.
                    envelope["rich"] = 1
                    if layout and not snapshot:
                        envelope["layout"] = 1
                        self.pending["layout"] = True
                        if journal_preview and self.gm and not browser and valid_uuid(request["uuid"], "journal"):
                            self.pending["journalPreview"] = True
                            envelope["journalPreview"] = 1
                        if allow_pages and pack_uuid(request["uuid"], "journal"):
                            envelope["bookPages"] = 1
                            self.pending["bookPages"] = True
                            if "page" in request:
                                self.pending["page"] = request["page"]
                        if allow_levels and valid_uuid(request["uuid"], "scene"):
                            envelope["levels"] = 1
                            self.pending["levels"] = True
                            if "level" in request:
                                self.pending["level"] = request["level"]
                await asyncio.wait_for(self.module.send_json(envelope, dumps=encode), 5)
        finally:
            if expiry:
                expiry.cancel()
            if self.reader is ws:
                session = self.session
                self.detach()
                if not self.module.closed:
                    await asyncio.wait_for(self.module.send_json(
                        {"library": 2, "session": session, "close": True,
                         **({"wizardGrant": 1} if grant else {})}), 3)


class WorldSession:
    def __init__(self, cfg, snapshots=None):
        self.snapshots = snapshots
        self.cfg = cfg
        self.gm = None
        self.connector = None
        self.artwork = False
        self.notices = False
        self.rule_profiles = False
        self.template_origin = False
        self.catalogue = False
        self.queries = {}
        self.wizard = None
        self.spent = {}
        self.recorder = None
        self.detailed_rolls = set()
        self.styled_rolls = set()
        self.dice_details = set()
        self.roster = {}
        self.tickets = {}
        self.publishers = {}
        self.desktops = {}
        self.libraries = {}

    def capabilities(self):
        live = self.connector if self.gm and not self.gm.closed else None
        features = ["export_folders", "encounter_set", "strike_range"] if live else []
        if live and self.notices:
            features.append("wizard_notices")
        if live and self.rule_profiles:
            features.append("wizard_rule_profiles")
        if live and self.template_origin:
            features.append("wizard_template_origin")
        if live and self.wizard:
            features.append("wizard_grant")
            if self.catalogue:
                features.append("pf2e_catalogue")
            if self.artwork:
                features.append("wizard_artwork")
        return {"relay": RELAY_VERSION, "connector": live, "features": features}

    def redeem(self, auth, *, catalogue=False):
        """Spend an exact-world, exact-proposal grant before any await or GM dispatch."""
        key = self.cfg.wizard_secret
        if (not key or not self.gm or self.gm.closed or not self.wizard or self.wizard.reader or
                set(auth) != {"world", "nonce", "expires", "digest", "proof"} or
                auth["world"] != self.cfg.world or type(auth["expires"]) is not int or
                type(auth["nonce"]) is not str or not re.fullmatch("[0-9a-f]{32}", auth["nonce"]) or
                not all(type(auth[k]) is str and HEX.fullmatch(auth[k]) for k in ("digest", "proof"))):
            raise ValueError()
        now = time.time()
        nonce, expires = auth["nonce"], auth["expires"]
        if not now < expires <= now + 60:
            raise ValueError()
        purpose = "catalogue" if catalogue else "wizard"
        message = f"pwq-{purpose}-v1:{self.cfg.world}:{expires}:{nonce}:{auth['digest']}"
        proof = hmac.new(key.encode("ascii"), message.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(proof, auth["proof"]):
            raise ValueError()
        # Retain replay protection through reconnects without persisting credentials.
        self.spent = {n: exp for n, exp in self.spent.items() if exp > now}
        if nonce in self.spent or len(self.spent) >= 1024:
            raise ValueError()
        self.spent[nonce] = expires
        return self.wizard

    async def query(self, ws, auth):
        """One bounded read. Never attach the reader to publication or snapshots."""
        if not self.catalogue or len(self.queries) >= 4:
            raise ValueError()
        self.redeem(auth, catalogue=True)
        gm, nonce = self.gm, auth["nonce"]
        wire = await ws.receive_str(timeout=5)
        if hashlib.sha256(wire.encode()).hexdigest() != auth["digest"]:
            raise ValueError()
        request = json.loads(wire)
        if (gm is not self.gm or not self.catalogue or type(request) is not dict or
                request.get("op") not in ("open", "search", "read", "verify", "close") or
                type(request.get("scope")) is not str or not HEX.fullmatch(request["scope"]) or
                len(self.queries) >= 4):
            raise ValueError()
        done = asyncio.get_running_loop().create_future()
        self.queries[nonce] = done, []
        try:
            await asyncio.wait_for(gm.send_json(dict(library=2, catalogue=1, nonce=nonce, request=request)), 3)
            answer = await asyncio.wait_for(done, 90 if request["op"] == "open" else 20)
            if gm is not self.gm or gm.closed or not answer:
                raise ValueError()
            await ws.send_str(answer)
        finally:
            self.queries.pop(nonce, None)

    def revoke(self, module, invalid):
        bridge = self.libraries.pop(module, None)
        if bridge and bridge.reader:
            invalid.append(bridge.detach())

    async def control(self, ws, user, version, packet):
        if type(packet) is not dict or packet.get("library") != 2:
            return False
        if "catalogue" in packet:
            if ws is not self.gm or not self.catalogue or packet["catalogue"] != 1:
                raise ValueError()
            pending = self.queries.get(packet.get("nonce"))
            if pending and not pending[0].done():
                done, chunks = pending
                chunk = packet.get("chunk")
                if type(chunk) is not str or len(chunks) >= 48 or len(chunk.encode()) > 32000:
                    done.set_result(None)
                else:
                    chunks.append(chunk)
                    if packet.get("last") is True:
                        answer = "".join(chunks)
                        done.set_result(answer if len(answer.encode()) <= 131072 else None)
            return True
        if "wizardGrant" in packet:
            if not self.wizard or ws is not self.gm or packet["wizardGrant"] != 1:
                raise ValueError()
            await self.wizard.receive(packet)
            return True
        if packet == {"library": 2, "revoke": True}:
            if self.snapshots:
                self.snapshots.revoke(self.cfg.world, user)
            bridge = self.libraries.pop(ws, None)
            if bridge and bridge.reader:
                await bridge.detach().close(code=1008)
            return True
        bridge = self.libraries.get(ws)
        if bridge is not None:
            await bridge.receive(packet)
        else:
            gm = version is None
            value = packet.get("enable")
            if ((gm and (type(value) is not str or not HEX.fullmatch(value))) or
                    (not gm and value is not True)):
                raise ValueError()
            bridge = Library(self.cfg.world, ws, user, gm, value if gm else version, self.snapshots)
            self.libraries[ws] = bridge
            if self.snapshots:
                for grant in self.snapshots.grants():
                    if grant[:2] == bridge.grant[:2] and grant != bridge.grant:
                        self.snapshots.revoke(grant.world, grant.user)
                self.snapshots.changed()
        return True

    def verify(self, user, secret):
        member = self.roster.get(user)
        if not self.gm or self.gm.closed or not member:
            return False
        digest = hashlib.sha256(f"cn-v1:{self.cfg.world}:{user}:{secret}".encode()).hexdigest()
        return hmac.compare_digest(member["verifier"], digest)

    def publisher(self, user):
        # None is reserved for the active GM. Player ids are always strings.
        if user is None:
            if self.recorder and self.gm and not self.gm.closed:
                return self.recorder.verifier, self.gm
            return None
        return self.publishers.get(user)

    async def forward_event(self, user, version, frame, event):
        if len(frame.data) > 16384 or not valid_event(event):
            raise ValueError()
        desktop = self.desktops.get(user)
        if desktop and desktop[0] == version:
            target = desktop[1]
            if target not in self.detailed_rolls:
                event.pop("d20", None)
            if target not in self.dice_details:
                event.pop("dice", None)
            if target not in self.styled_rolls:
                event.pop("dieStyle", None)
            try:
                await asyncio.wait_for(target.send_json(event, dumps=encode), 3)
            except (ConnectionError, asyncio.TimeoutError):
                await target.close(code=1011)

    async def replace_roster(self, updated):
        previous, self.roster = self.roster, updated
        # A disconnected GM clears the in-memory roster, not the offline grants.
        if self.gm and self.snapshots:
            for grant in self.snapshots.grants():
                if grant.world != self.cfg.world or grant.gm:
                    continue
                if (grant.user in previous or grant.user in updated) and (
                        updated.get(grant.user, {}).get("verifier") != grant.verifier):
                    self.snapshots.revoke(grant.world, grant.user)
            self.snapshots.changed()
        invalid = []
        for group in (self.desktops, self.publishers):
            for user, (version, ws) in list(group.items()):
                if user is None and self.gm:
                    continue
                if updated.get(user, {}).get("verifier") != version:
                    del group[user]
                    invalid.append(ws)
                    self.revoke(ws, invalid)
        if not self.gm:
            self.tickets.clear()
        await asyncio.shield(asyncio.gather(*(ws.close(code=1008) for ws in invalid), return_exceptions=True))

    async def serve_module(self, ws, principal):
        try:
            user, version = principal
            if version is None:
                if self.gm is not None:
                    raise ValueError()
                self.gm = ws
                if self.snapshots:
                    for grant in self.snapshots.grants():
                        if grant.world == self.cfg.world and (grant.user == user) != grant.gm:
                            self.snapshots.revoke(grant.world, grant.user)
                await ws.send_json({"ready": True, "library": 2, "gmEvents": 1, "rolls": 1,
                                    "wizard": 1, "wizardNotices": 1, "wizardRuleProfiles": 1, "wizardTemplateOrigin": 1,
                                    "wizardGrant": bool(self.cfg.wizard_secret),
                                    **({"wizardArtwork": 1, "catalogue": 1} if self.cfg.wizard_secret else {})})
                async for frame in ws:
                    if frame.type != aiohttp.WSMsgType.TEXT:
                        break
                    packet = frame.json()
                    if type(packet) is dict and set(packet) - {"wizardArtwork", "wizardNotices", "wizardRuleProfiles", "wizardTemplateOrigin", "catalogue"} == {"wizard", "connector"}:
                        if (self.connector is not None or type(packet["wizard"]) is not int or
                                packet["wizard"] != 1 or type(packet["connector"]) is not str or
                                not CONNECTOR_VERSION.fullmatch(packet["connector"])):
                            raise ValueError()
                        if "wizardNotices" in packet:
                            if type(packet["wizardNotices"]) is not int or packet["wizardNotices"] != 1:
                                raise ValueError()
                            self.notices = True
                        if "wizardRuleProfiles" in packet:
                            if type(packet["wizardRuleProfiles"]) is not int or packet["wizardRuleProfiles"] != 1:
                                raise ValueError()
                            self.rule_profiles = True
                        if "wizardTemplateOrigin" in packet:
                            if type(packet["wizardTemplateOrigin"]) is not int or packet["wizardTemplateOrigin"] != 1:
                                raise ValueError()
                            self.template_origin = True
                        if "catalogue" in packet:
                            if not self.cfg.wizard_secret or type(packet["catalogue"]) is not int or packet["catalogue"] != 1:
                                raise ValueError()
                            self.catalogue = True
                        if "wizardArtwork" in packet:
                            if (not self.cfg.wizard_secret or type(packet["wizardArtwork"]) is not int or
                                    packet["wizardArtwork"] != 1):
                                raise ValueError()
                            self.artwork = True
                        self.connector = packet["connector"]
                        if self.cfg.wizard_secret:
                            # This channel never enters libraries, registrations,
                            # snapshots or event subscriptions.
                            self.wizard = Library(self.cfg.world, ws, user, True, None)
                        continue
                    if await self.control(ws, user, version, packet):
                        continue
                    if type(packet) is dict and set(packet) == {"recorder"}:
                        digest = packet["recorder"]
                        if self.recorder or type(digest) is not str or not HEX.fullmatch(digest):
                            raise ValueError()
                        self.recorder = Grant(self.cfg.world, user, True, digest)
                    elif self.recorder and type(packet) is dict and "kind" in packet:
                        await self.forward_event(None, self.recorder.verifier, frame, packet)
                    else:
                        await self.replace_roster(parse_roster(packet))
            else:
                if user in self.publishers or self.roster.get(user, {}).get("verifier") != version:
                    raise ValueError()
                self.publishers[user] = (version, ws)
                await ws.send_json({"ready": True, "library": 2, "rolls": 1, **self.subscription(user)})
                async for frame in ws:
                    if frame.type != aiohttp.WSMsgType.TEXT:
                        break
                    if self.publishers.get(user) != (version, ws):
                        break
                    event = frame.json()
                    if await self.control(ws, user, version, event):
                        continue
                    await self.forward_event(user, version, frame, event)
        finally:
            invalid = []
            self.revoke(ws, invalid)
            if self.gm is ws:
                if self.wizard and self.wizard.reader:
                    invalid.append(self.wizard.detach())
                self.gm = self.connector = self.wizard = None
                self.notices = self.rule_profiles = self.template_origin = self.artwork = self.catalogue = False
                for done, _ in self.queries.values():
                    if not done.done():
                        done.set_result(None)
                self.recorder = None
                await self.replace_roster({})
            else:
                for user, (_, current) in list(self.publishers.items()):
                    if current is ws:
                        del self.publishers[user]
                        # Never leave a connected indicator on a silent recorder.
                        desktop = self.desktops.pop(user, None)
                        if desktop:
                            invalid.append(desktop[1])
            await asyncio.gather(*(sock.close(code=1008) for sock in invalid), return_exceptions=True)

    def subscription(self, user):
        desktop = self.desktops.get(user)
        capabilities = {"listening": desktop is not None}
        if desktop and desktop[1] in self.styled_rolls:
            capabilities["dieStyle"] = 1
        if desktop and desktop[1] in self.dice_details:
            capabilities["dice"] = 1
        return capabilities

    async def notify(self, user):
        current = self.publisher(user)
        if current:
            _, publisher = current
            try:
                await asyncio.wait_for(publisher.send_json(self.subscription(user)), 3)
            except (ConnectionError, asyncio.TimeoutError):
                await publisher.close(code=1011)


class Relay:
    # Hosted ingress can check support before forwarding a browser request.
    BROWSER_PATHS = ("/v2/browser-catalogue", "/v1/browser-events", "/v2/browser-choices", "/v2/browser-wizard", "/v2/browser-library")

    def __init__(self, cfg):
        self.cfg = cfg
        self.offline = {}
        self.snapshots = SnapshotStore(cfg, self.recheck_offline) if cfg.snapshots else None
        self.worlds = {item.world: WorldSession(item, self.snapshots) for item in cfg.worlds}
        self.sockets = set()
        self.limits = AuthLimits(cfg)
        self.pending = 0

    @web.middleware
    async def guard(self, request, handler):
        if request.method != "OPTIONS" and request.path in ("/v1/ticket", "/v1/module", "/v1/events", "/v2/library", *self.BROWSER_PATHS):
            self.limits.check(self.limits.source(request), time.monotonic())
        if request.query_string:
            raise web.HTTPBadRequest()
        return await handler(request)

    async def compatibility(self, request):
        # A public status check never lists worlds, credentials, users or tenant IDs.
        # On shared relays world-specific details are reserved for the handshake.
        headers = {"Cache-Control": "no-store", "Vary": "Origin"}
        origins = request.headers.getall("Origin", [])
        if len(origins) == 1 and origins[0] in self.cfg.pwq_origins:
            headers["Access-Control-Allow-Origin"] = origins[0]
        info = (next(iter(self.worlds.values())).capabilities() if len(self.worlds) == 1 else
                {"relay": RELAY_VERSION, "connector": None, "features": []})
        return web.json_response(info, headers=headers)

    async def prepare(self, request, response):
        # The browser must be able to distinguish protocol and rate errors
        # from transport failures, including when rejected before authentication.
        if request.path in ("/v1/ticket", "/v1/events", "/v2/library", *self.BROWSER_PATHS):
            response.headers[PROTOCOL_HEADER] = "2" if request.path.startswith("/v2/") else str(PROTOCOL)
            response.headers["Cache-Control"] = "no-store"
        if request.path == "/v1/ticket" and request.headers.getall("Origin", []) == [self.cfg.foundry_origin]:
            response.headers.update({
                "Access-Control-Allow-Origin": self.cfg.foundry_origin,
                "Access-Control-Allow-Methods": "POST",
                "Access-Control-Allow-Headers": "Authorization, Content-Type",
                "Access-Control-Expose-Headers": f"Retry-After, {PROTOCOL_HEADER}",
            })

    @staticmethod
    def bearer(request):
        headers = request.headers.getall("Authorization", [])
        if len(headers) != 1 or not re.fullmatch("Bearer [0-9a-f]{64}", headers[0]):
            raise web.HTTPUnauthorized()
        return headers[0][7:]

    def origin(self, request):
        if request.headers.getall("Origin", []) != [self.cfg.foundry_origin]:
            raise web.HTTPForbidden()

    async def ticket(self, request):
        self.origin(request)
        if request.method == "OPTIONS":
            return web.Response(status=204)
        secret = self.bearer(request)
        try:
            auth = await asyncio.wait_for(request.json(), 5)
        except asyncio.TimeoutError:
            raise web.HTTPRequestTimeout()
        except (ValueError, RecursionError):
            raise web.HTTPBadRequest()
        if type(auth) is not dict:
            raise web.HTTPBadRequest()
        if type(auth.get("protocol")) is not int or auth["protocol"] != PROTOCOL:
            raise web.HTTPUpgradeRequired()
        if (set(auth) != {"id", "role", "world", "protocol"}
                or not valid_id(auth["id"]) or not valid_id(auth["world"]) or auth["world"] not in self.worlds):
            raise web.HTTPForbidden()
        world = self.worlds[auth["world"]]
        user = auth["id"]
        if auth["role"] == "gm" and hmac.compare_digest(secret, world.cfg.gm_secret):
            if world.gm is not None:
                raise web.HTTPConflict()
            # Probe reachability once at registration. Never forward an API
            # key, proxy cookie or player credential to the Foundry server.
            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=4)) as client:
                    async with client.get(self.cfg.foundry_url, allow_redirects=False) as response:
                        if response.status >= 400:
                            raise web.HTTPServiceUnavailable()
            except (aiohttp.ClientError, asyncio.TimeoutError):
                raise web.HTTPServiceUnavailable()
            principal = (user, None)
        elif auth["role"] == "player":
            if not world.gm or world.gm.closed:
                raise web.HTTPServiceUnavailable()
            if not world.verify(user, secret):
                raise web.HTTPForbidden()
            if user in world.publishers:
                raise web.HTTPConflict()
            principal = (user, world.roster[user]["verifier"])
        else:
            raise web.HTTPForbidden()

        now = time.monotonic()
        world.tickets = {k: v for k, v in world.tickets.items() if v[0] > now}
        if len(world.tickets) >= 256:
            raise limited(15)
        ticket = secrets.token_hex(32)
        world.tickets[ticket] = now + 15, principal
        return web.json_response({"ticket": ticket, "protocol": PROTOCOL})

    async def module(self, request):
        self.origin(request)
        if self.pending >= 64:
            raise limited(5)
        ws = web.WebSocketResponse(heartbeat=20, compress=False, max_msg_size=65536, timeout=2)
        try:
            self.pending += 1
            try:
                await ws.prepare(request)
                self.sockets.add(ws)
                ticket = await ws.receive_str(timeout=5)
            finally:
                self.pending -= 1
            if not HEX.fullmatch(ticket):
                raise ValueError()
            # Only the authenticated, single-use ticket determines the world.
            world = next((w for w in self.worlds.values() if ticket in w.tickets), None)
            if world is None:
                raise ValueError()
            expiry, principal = world.tickets.pop(ticket)
            if expiry < time.monotonic():
                raise ValueError()
            await world.serve_module(ws, principal)
        except (TypeError, ValueError, RecursionError, ConnectionError, asyncio.TimeoutError, aiohttp.WSMessageTypeError):
            await ws.close(code=1008)
        finally:
            self.sockets.discard(ws)
            if ws.prepared:
                await ws.close()
        return ws

    def subscriber(self, secret):
        # The desktop only sends its campaign token. Never pick the first
        # world if a player has reused a token across registrations.
        if any(hmac.compare_digest(secret, w.gm_secret) for w in self.cfg.worlds):
            return None
        matches = [(world, user) for world in self.worlds.values()
                   for user in world.roster if world.verify(user, secret)]
        matches.extend((world, None) for world in self.worlds.values()
                       if world.publisher(None) and world.recorder.matches(secret))
        return matches[0] if len(matches) == 1 else None

    def registrations(self, secret):
        # Even a disconnected player publisher counts for ambiguity checks.
        if any(hmac.compare_digest(secret, w.gm_secret) for w in self.cfg.worlds):
            raise web.HTTPForbidden()
        matches = {}
        for world in self.worlds.values():
            if not world.gm or world.gm.closed:
                continue
            gm = world.libraries.get(world.gm)
            if gm and gm.matches_gm(secret):
                matches[gm.grant] = gm
            for user, member in world.roster.items():
                if world.verify(user, secret):
                    publisher = world.publishers.get(user)
                    grant = Grant(world.cfg.world, user, False, member["verifier"])
                    matches[grant] = world.libraries.get(publisher[1]) if publisher else None
        return matches

    def library_match(self, secret, current=None):
        matches = self.registrations(secret)
        if not any(w.gm and not w.gm.closed for w in self.worlds.values()):
            raise web.HTTPServiceUnavailable()
        if len(matches) != 1:
            raise web.HTTPForbidden()
        grant, bridge = next(iter(matches.items()))
        if self.snapshots and self.snapshots.matches(secret) - {grant}:
            raise web.HTTPForbidden()
        if not bridge or bridge.module.closed:
            raise web.HTTPBadGateway()
        if bridge.reader and bridge is not current:
            raise web.HTTPConflict()
        return bridge

    def offline_match(self, secret):
        if not self.snapshots:
            raise web.HTTPForbidden()
        grants = self.snapshots.matches(secret)
        if len(grants) != 1 or self.registrations(secret).keys() - grants:
            raise web.HTTPForbidden()
        grant = next(iter(grants))
        if grant in self.offline:
            raise web.HTTPConflict()
        return grant

    def recheck_offline(self, world=None, user=None):
        for grant, (ws, valid) in list(self.offline.items()):
            if (world, user) == grant[:2] or not valid():
                del self.offline[grant]
                asyncio.create_task(ws.close(code=1008))

    async def serve_offline(self, ws, grant, secret):
        store = self.snapshots
        expires = store.expires(grant)

        def valid():
            return (time.time() < expires and store.matches(secret) == {grant} and
                    not self.registrations(secret).keys() - {grant})

        self.offline[grant] = ws, valid
        timer = asyncio.get_running_loop().call_later(
            max(0, expires - time.time()), lambda: asyncio.create_task(ws.close(code=1008)))
        try:
            async for frame in ws:
                if (self.offline.get(grant) != (ws, valid) or not valid() or
                        frame.type != aiohttp.WSMsgType.TEXT):
                    break
                request = frame.json()
                if request == {"op": "clear"}:
                    del self.offline[grant]
                    # A live read already in flight must not restore a just-cleared copy.
                    live = self.registrations(secret).get(grant)
                    if live:
                        live.clear_plan()
                        if live.pending and live.pending.get("snapshot"):
                            live.invalidated = True
                    store.revoke(grant.world, grant.user)
                    await asyncio.wait_for(ws.send_json({"op": "cleared"}), 5)
                    break
                listing = request == {"op": "list"}
                if listing or (valid_request(request, sync=True) and request["op"] == "read" and
                               (snapshot_uuid(request["uuid"]) or pack_uuid(request["uuid"]))):
                    docs = store.load(grant, request.get("uuid"))
                    if docs is None or not all(valid_offline(doc, not listing) for doc in docs):
                        store.revoke(grant.world, grant.user)
                        break
                    if listing:
                        data = {"op": "list", "world": grant.world, "user": grant.user,
                                "name": grant.user, "gm": False, "players": [], "docs": docs,
                                "truncated": False, "offline": True, "snapshots": True, "expires": expires}
                    else:
                        data = {"op": "read", "doc": docs[0]} if docs else {"op": "error", "code": "denied"}
                else:
                    data = {"op": "error", "code": "denied"}
                if time.time() >= expires:
                    break
                await asyncio.wait_for(ws.send_json(data, dumps=encode), 5)
        finally:
            timer.cancel()
            if self.offline.get(grant) == (ws, valid):
                del self.offline[grant]

    async def library(self, request):
        if "Origin" in request.headers:
            raise web.HTTPForbidden()
        secret = self.bearer(request)
        if request.headers.getall(PROTOCOL_HEADER, []) != ["2"]:
            raise web.HTTPUpgradeRequired()
        sync = request.headers.getall("X-PWQ-Library", []) == ["sync1"]
        offline = request.headers.getall("X-PWQ-Offline", [])
        if offline and (offline != ["1"] or not sync):
            raise web.HTTPBadRequest()
        match = self.offline_match if offline else self.library_match
        bridge = match(secret)
        ws = web.WebSocketResponse(heartbeat=20, compress=False, max_msg_size=262144, timeout=2)
        await ws.prepare(request)
        self.sockets.add(ws)
        try:
            if match(secret) != bridge:
                raise ValueError()
            if offline:
                await self.serve_offline(ws, bridge, secret)
            else:
                def current():
                    try:
                        return self.library_match(secret, bridge) is bridge and not ws.closed
                    except web.HTTPException:
                        return False
                await bridge.serve(ws, sync, current,
                                   request.headers.getall("X-PWQ-Documents", []) == ["1"],
                                   request.headers.getall("X-PWQ-Scene-Levels", []) == ["1"],
                                   book_pages=request.headers.getall("X-PWQ-Book-Pages", []) == ["1"],
                                   directory=request.headers.getall("X-PWQ-Directory-Cursor", []) == ["1"],
                                   pf2e_kinds=sync and request.headers.getall("X-PWQ-PF2e-Kinds", []) == ["1"],
                                   journal_preview=request.headers.getall("X-PWQ-Journal-Preview", []) == ["1"])
        except (web.HTTPException, ValueError, TypeError, RecursionError, ConnectionError, asyncio.TimeoutError):
            await ws.close(code=1008)
        finally:
            self.sockets.discard(ws)
            await ws.close()
        return ws

    async def browser_viewer(self, request):
        if request.path not in self.BROWSER_PATHS:
            raise web.HTTPNotFound()
        # An authorised browser cannot supply a WebSocket Authorization header.
        # Pin the viewer origin before checking the world and scoped credential.
        origins = request.headers.getall("Origin", [])
        if len(origins) != 1 or origins[0] not in self.cfg.pwq_origins or "Authorization" in request.headers:
            raise web.HTTPForbidden()
        if self.pending >= 64:
            raise limited(5)
        catalogue = request.path == "/v2/browser-catalogue"
        wizard = request.path == "/v2/browser-wizard"
        choices = request.path == "/v2/browser-choices"
        # A full compendium UUID can exceed the 256-byte authentication cap.
        limit = 2048 if catalogue else 196609 if wizard else 512 if request.path == "/v2/browser-library" else 256
        ws = web.WebSocketResponse(heartbeat=20, compress=False, max_msg_size=limit, timeout=2)
        try:
            self.pending += 1
            try:
                await ws.prepare(request)
                self.sockets.add(ws)
                frame = await ws.receive_str(timeout=5)
                if len(frame.encode()) > (384 if wizard or catalogue else 256):
                    raise ValueError()
                auth = json.loads(frame)
            finally:
                self.pending -= 1
            if catalogue:
                if type(auth) is not dict or not valid_id(auth.get("world")) or auth["world"] not in self.worlds:
                    raise ValueError()
                await self.worlds[auth["world"]].query(ws, auth)
                return ws
            if wizard and type(auth) is dict and "proof" in auth:
                if not valid_id(auth.get("world")) or auth["world"] not in self.worlds:
                    raise ValueError()
                world = self.worlds[auth["world"]]
                bridge = world.redeem(auth)

                def connected():
                    return world.wizard is bridge and world.gm is bridge.module and not (ws.closed or bridge.module.closed)

                await bridge.serve(ws, current=connected, browser=True, wizard=True,
                                   capabilities=world.capabilities(), grant=auth,
                                   artwork_origin=origins[0] if world.artwork else None)
                return ws
            if (type(auth) is not dict or set(auth) != {"world", "token"}
                    or not valid_id(auth["world"]) or type(auth["token"]) is not str
                    or not HEX.fullmatch(auth["token"])):
                raise ValueError()
            if wizard or choices or request.path == "/v2/browser-library":
                secret = auth["token"]
                bridge = self.library_match(secret)
                if bridge.gm != (wizard or choices) or bridge.world != auth["world"]:
                    raise ValueError()

                def current():
                    try:
                        return self.library_match(secret, bridge) is bridge and not ws.closed
                    except web.HTTPException:
                        return False

                capabilities = self.worlds[bridge.world].capabilities() if wizard else None
                await bridge.serve(ws, current=current, layout=True, browser=True, wizard=wizard, choices=choices,
                                   capabilities=capabilities)
                return ws
            match = self.subscriber(auth["token"])
            if not match or match[0].cfg.world != auth["world"]:
                raise ValueError()
            world, user = match
            publisher = world.publisher(user)
            if not publisher or publisher[1].closed or user in world.desktops:
                raise ValueError()
            return await self.stream(ws, world, user, publisher[0], True, True, True, browser=True)
        except (web.HTTPException, TypeError, ValueError, RecursionError, ConnectionError, asyncio.TimeoutError, aiohttp.WSMessageTypeError):
            if ws.prepared:
                await ws.close(code=1008)
        finally:
            self.sockets.discard(ws)
            if ws.prepared:
                await ws.close()
        return ws

    async def events(self, request):
        if "Origin" in request.headers:
            raise web.HTTPForbidden()
        secret = self.bearer(request)
        if request.headers.getall(PROTOCOL_HEADER, []) != [str(PROTOCOL)]:
            raise web.HTTPUpgradeRequired()
        if not any(w.gm and not w.gm.closed for w in self.worlds.values()):
            raise web.HTTPServiceUnavailable()
        match = self.subscriber(secret)
        if match is None:
            raise web.HTTPForbidden()
        world, user = match
        publisher = world.publisher(user)
        if not publisher or publisher[1].closed:
            raise web.HTTPBadGateway()
        if user in world.desktops:
            raise web.HTTPConflict()
        version = publisher[0]
        ws = web.WebSocketResponse(heartbeat=20, compress=False, max_msg_size=256, timeout=2)
        await ws.prepare(request)
        if (self.subscriber(secret) != match or user in world.desktops
                or world.publisher(user) != publisher or publisher[1].closed):
            await ws.close(code=1008)
            return ws
        return await self.stream(ws, world, user, version,
                                 request.headers.getall("X-PWQ-Rolls", []) == ["1"],
                                 request.headers.getall("X-PWQ-Dice", []) == ["1"],
                                 request.headers.getall("X-PWQ-Die-Style", []) == ["1"])

    async def stream(self, ws, world, user, version, rolls, dice, styled, *, browser=False):
        # No yield between checking the registration and occupying its sole slot.
        self.sockets.add(ws)
        world.desktops[user] = version, ws
        if rolls:
            world.detailed_rolls.add(ws)
            if dice:
                world.dice_details.add(ws)
            if styled:
                world.styled_rolls.add(ws)
        try:
            if browser:
                await asyncio.wait_for(ws.send_json({"ready": True, "protocol": PROTOCOL}), 3)
            await world.notify(user)
            # The desktop endpoint is receive-only. aiohttp handles pongs.
            async for _ in ws:
                await ws.close(code=1008)
                break
        finally:
            self.sockets.discard(ws)
            world.detailed_rolls.discard(ws)
            world.dice_details.discard(ws)
            world.styled_rolls.discard(ws)
            if world.desktops.get(user) == (version, ws):
                del world.desktops[user]
                await world.notify(user)
            await ws.close()
        return ws

    async def snapshot_cleanup(self, _):
        async def prune():
            while True:
                await asyncio.sleep(60)
                self.snapshots.purge()

        task = asyncio.create_task(prune())
        try:
            yield
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            self.snapshots.close()

    async def shutdown(self, _):
        await asyncio.gather(*(ws.close(code=1001) for ws in tuple(self.sockets)), return_exceptions=True)


def encode(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def application(config):
    relay = Relay(config)
    app = web.Application(client_max_size=2048, middlewares=[relay.guard])
    app.on_response_prepare.append(relay.prepare)
    app.add_routes([web.get("/compatibility.json", relay.compatibility, allow_head=False),
                    web.post("/v1/ticket", relay.ticket),
                    web.options("/v1/ticket", relay.ticket),
                    web.get("/v1/module", relay.module, allow_head=False),
                    web.get("/v1/events", relay.events, allow_head=False),
                    *(web.get(path, relay.browser_viewer, allow_head=False) for path in relay.BROWSER_PATHS),
                    web.get("/v2/library", relay.library, allow_head=False)])
    if relay.snapshots:
        app.cleanup_ctx.append(relay.snapshot_cleanup)
    app.on_shutdown.append(relay.shutdown)
    return app


def main():
    parser = argparse.ArgumentParser(description=TITLE)
    parser.add_argument("config", type=Path, nargs="?", default=Path("config.yaml"))
    parser.add_argument("--listen", help="Override config listen address, e.g. inside a container")
    maintenance = parser.add_mutually_exclusive_group()
    maintenance.add_argument("--clear-snapshots", nargs=2, metavar=("WORLD", "USER"),
                             help="Delete a user's saved copies with the relay stopped and exit")
    maintenance.add_argument("--snapshot-manifest", nargs=2, metavar=("WORLD", "USER"),
                             help="Print a read-only inventory of keyed hashes of saved copies and exit")
    maintenance.add_argument("--check-config", action="store_true", help="Validate configuration without opening sockets")
    maintenance.add_argument("--print-config", action="store_true", help="Show anonymous configuration status")
    args = parser.parse_args()
    path = Path(os.environ.get("PWQ_CONFIG_FILE", args.config))
    try:
        cfg = Config.read(path)
    except (TypeError, ValueError, yaml.YAMLError, OSError):
        raise SystemExit("Invalid relay config. Check the example and the quoted GM key.") from None
    if args.check_config or args.print_config:
        if args.print_config:
            print(json.dumps({"worlds": len(cfg.worlds),
                              "wizard_bindings": sum(bool(w.wizard_secret) for w in cfg.worlds),
                              "tls": bool(cfg.tls_key), "snapshots": bool(cfg.snapshots),
                              "browser_origins": len(cfg.pwq_origins)}))
        else:
            cfg.tls_context(path.parent)
            print("Relay configuration valid.")
        return
    scope = args.clear_snapshots or args.snapshot_manifest
    if scope and (not cfg.snapshots or not all(valid_id(value) for value in scope)):
        raise SystemExit("Configure snapshots and supply a world and user ID.")
    if args.snapshot_manifest:
        try:
            manifest = snapshot_manifest(cfg, *scope)
        except (ValueError, TypeError, OSError, sqlite3.Error):
            raise SystemExit("Snapshot inventory unavailable. Check the scope and private store.") from None
        print(json.dumps(manifest, sort_keys=True, indent=2))
        return
    if args.clear_snapshots:
        store = SnapshotStore(cfg)
        try:
            store.revoke(*args.clear_snapshots)
        finally:
            store.close()
        return
    # Missing or broken certificate files are fatal. Never silently downgrade.
    web.run_app(application(cfg), host=args.listen or cfg.listen, port=cfg.port,
                ssl_context=cfg.tls_context(path.parent), access_log=None,
                print=lambda message: print(f"{TITLE} · {message}"))


if __name__ == "__main__":
    main()
