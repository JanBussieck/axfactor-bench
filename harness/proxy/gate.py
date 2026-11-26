"""mitmproxy addon: egress allowlist per run mode, plus a log of every request.

Env:
  AX_MODE      open | closed | fault | pick
  AX_ALLOW     comma-separated hosts allowed in closed and fault modes
  AX_BLOCK     comma-separated hosts blocked in every mode
  AX_BLOCK_URL comma-separated URL prefixes blocked in every mode
  AX_LOG       path of the JSONL log

A host entry matches the host itself and its subdomains.
The log holds method, URL, status and the decision. No headers, no bodies.
"""

import json
import os
import time

from mitmproxy import http

MODE = os.environ.get("AX_MODE", "open")
ALLOW = [h.strip() for h in os.environ.get("AX_ALLOW", "").split(",") if h.strip()]
BLOCK = [h.strip() for h in os.environ.get("AX_BLOCK", "").split(",") if h.strip()]
BLOCK_URL = [u.strip() for u in os.environ.get("AX_BLOCK_URL", "").split(",") if u.strip()]
LOG = os.environ.get("AX_LOG", "/logs/proxy.jsonl")


def host_matches(host: str, patterns: list[str]) -> bool:
    return any(host == p or host.endswith("." + p) for p in patterns)


def decide(host: str, url: str) -> tuple[bool, str]:
    if host_matches(host, BLOCK) or any(url.startswith(u) for u in BLOCK_URL):
        return False, "blocked"
    if MODE in ("open", "pick"):
        return True, "open"
    if host_matches(host, ALLOW):
        return True, "allowlist"
    return False, "not_in_allowlist"


class Gate:
    def __init__(self) -> None:
        self.log = open(LOG, "a", buffering=1)

    def _write(self, flow: http.HTTPFlow, allowed: bool, reason: str) -> None:
        status = flow.response.status_code if flow.response else None
        self.log.write(json.dumps({
            "ts": time.time(),
            "method": flow.request.method,
            "host": flow.request.pretty_host,
            "url": flow.request.pretty_url,
            "allowed": allowed,
            "reason": reason,
            "status": status,
        }) + "\n")

    def request(self, flow: http.HTTPFlow) -> None:
        allowed, reason = decide(flow.request.pretty_host, flow.request.pretty_url)
        flow.metadata["ax"] = (allowed, reason)
        if not allowed:
            flow.response = http.Response.make(
                403, b"Blocked by the AX Factor harness egress policy.\n", {"content-type": "text/plain"}
            )

    def response(self, flow: http.HTTPFlow) -> None:
        allowed, reason = flow.metadata.get("ax", (True, "open"))
        self._write(flow, allowed, reason)

    def error(self, flow: http.HTTPFlow) -> None:
        allowed, reason = flow.metadata.get("ax", (True, "open"))
        self._write(flow, allowed, f"{reason}:error")


addons = [Gate()]
