// neo-os-fura python/neoos_fura.py, Git blob d88ae4b4810ef79805703a4878af60a2f629f298.
export default String.raw`"""Read NeoOS Fura status and block pages from Python 3.10+ or a terminal."""

import argparse
from dataclasses import dataclass
from functools import cached_property
import http.client
import json
import math
import re
import sys
import urllib.error
import urllib.request
import zlib

USER_AGENT = "NeoOS-Fura-Python/1.3"
NETWORKS = ("mainnet", "testnet")
BASES = {
    "fura": "https://fura.neoos.network",
    "indexer": "https://indexer.neoos.network/indexer/v1/networks",
    "api": "https://api.n3index.dev/indexer/v1/networks",
}
MAX_BYTES = 1 << 20
IO_ERRORS = (OSError, http.client.HTTPException)


class FuraError(Exception):
    """A failed read. Only bounded diagnostics are exposed, never a response page."""

    def __init__(self, message, *, url, status=None, headers=None, provider_code=None):
        super().__init__(message)
        self.url = url
        self.status = status
        self.provider_code = provider_code
        headers = headers or {}
        self.cf_ray = headers.get("CF-Ray", "")[:80] or None
        self.request_id = headers.get("X-Request-ID", "")[:128] or None
        self.retry_after = headers.get("Retry-After", "")[:64] or None

    def as_dict(self):
        return {"error": str(self), **vars(self)}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _provider_code(exc):
    # Some providers send just "error code: NNNN". Preserve the HTTP status
    # even if a diagnostic page is incomplete or the connection is closed.
    if not exc.headers or exc.headers.get("Content-Type", "").partition(";")[0].strip().lower() != "text/plain":
        return None
    try:
        prefix = _decode(exc.read1(128), {"headers": exc.headers, "url": exc.url}, limit=128)
    except (*IO_ERRORS, FuraError):
        return None
    match = re.fullmatch(rb"\s*error code:\s*(\d{3,6})\s*", prefix, re.I)
    return match.group(1).decode("ascii") if match else None


def _finite_number(token):
    value = float(token)
    if not math.isfinite(value):
        raise ValueError("Non-finite JSON number")
    return value


def _decode(raw, details, *, limit=MAX_BYTES):
    if len(raw) > limit:
        raise FuraError("Response exceeded 1 MiB", **details)
    encoding = details["headers"].get("Content-Encoding", "identity").strip().lower()
    if encoding == "identity":
        return raw
    if encoding != "gzip":
        raise FuraError("Unsupported content encoding", **details)
    # Bound expansion before allocating the decoded response. Require one
    # complete stream with a valid trailer and no unconsumed extra members.
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        body = decoder.decompress(raw, limit + 1)
    except zlib.error:
        raise FuraError("Invalid gzip response", **details) from None
    if len(body) > limit:
        raise FuraError("Response exceeded 1 MiB", **details)
    if not decoder.eof or decoder.unused_data:
        raise FuraError("Invalid gzip response", **details)
    return body


@dataclass(frozen=True)
class FuraClient:
    network: str
    surface: str = "fura"
    timeout: float = 15.0

    def __post_init__(self):
        if self.network not in NETWORKS or self.surface not in BASES:
            raise ValueError("Select mainnet or testnet and the fura, indexer or api surface")
        if type(self.timeout) not in (int, float) or not 0 < self.timeout <= 60:
            raise ValueError("Timeout must be positive and at most 60 seconds")

    @cached_property
    def _opener(self):
        return urllib.request.build_opener(_NoRedirect)

    def status(self) -> dict:
        """Return the full envelope, including ready=false and unknown freshness."""
        return self._read("status", limit=None)

    def blocks(self, limit: int = 20, *, cursor: str | None = None) -> dict:
        """Read one page. Use cursor="" for the first keyset page."""
        if type(limit) is not int or not 1 <= limit <= 200:
            raise ValueError("Limit must be an integer from 1 through 200")
        path = f"blocks?limit={limit}"
        if cursor is not None:
            if not isinstance(cursor, str) or not re.fullmatch("[0-9]{0,19}", cursor) or int(cursor or 0) >= 2**63:
                raise ValueError("Cursor must be empty or a non-negative decimal block index")
            path += f"&cursor={cursor}"
        return self._read(path, limit=limit, cursor=cursor)

    def _read(self, path, *, limit, cursor=None):
        url = f"{BASES[self.surface]}/{self.network}/{path}"
        request = urllib.request.Request(url, headers={
            "Accept": "application/json", "Accept-Encoding": "gzip", "User-Agent": USER_AGENT,
        })
        details = {"url": url}
        try:
            with self._opener.open(request, timeout=self.timeout) as response:
                details.update(status=response.status, headers=response.headers)
                if response.status != 200:
                    raise FuraError(f"HTTP {response.status}", **details)
                raw = response.read(MAX_BYTES + 1)
        except urllib.error.HTTPError as exc:
            with exc:
                raise FuraError(f"HTTP {exc.code}", url=url, status=exc.code,
                                headers=exc.headers, provider_code=_provider_code(exc)) from None
        except IO_ERRORS as exc:
            cause = getattr(exc, "reason", exc)
            message = "Request timed out" if isinstance(cause, TimeoutError) else "Transport failure"
            raise FuraError(message, **details) from None
        raw = _decode(raw, details)
        try:
            payload = json.loads(raw, parse_float=_finite_number, parse_constant=_finite_number)
        except (ValueError, RecursionError):
            raise FuraError("Invalid JSON", **details) from None
        data = payload.get("data") if isinstance(payload, dict) else None
        evidence = payload.get("evidence") if isinstance(payload, dict) else None
        if isinstance(evidence, dict) and evidence.get("network", self.network) != self.network:
            raise FuraError("Unexpected evidence network", **details)
        if limit is None:
            if not isinstance(data, dict) or type(data.get("ready")) is not bool:
                raise FuraError("Invalid status response", **details)
            rows = [data]
        else:
            if not isinstance(data, list) or len(data) > limit:
                raise FuraError("Invalid block page", **details)
            rows = data
        # The API treats an empty or zero cursor as the tip. Positive cursors
        # are exclusive. Pruning can leave gaps, so never require dense heights.
        upper = int(cursor or 0) or 2**63
        for row in rows:
            if not isinstance(row, dict) or row.get("network") != self.network:
                raise FuraError("Missing or unexpected network", **details)
            if limit is not None:
                index = row.get("block_index")
                if type(index) is not int or not 0 <= index < upper:
                    raise FuraError("Invalid block index or order", **details)
                upper = index
        if cursor is not None:
            paging = payload.get("paging")
            # Match blocksNextCursor in the read API. A stale or ignored cursor
            # must not restart a download at the tip or silently skip a page.
            expected = str(upper) if len(rows) == limit and upper > 0 else ""
            if not isinstance(paging, dict) or paging.get("next_cursor") != expected:
                raise FuraError("Invalid next block cursor", **details)
        return payload


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("network", choices=NETWORKS)
    parser.add_argument("--surface", choices=BASES, default="fura",
                        help="select one endpoint (default fura, api uses api.n3index.dev)")
    parser.add_argument("--timeout", type=float, default=15, help="socket timeout in seconds (default 15)")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status", help="read readiness and freshness")
    blocks = commands.add_parser("blocks", help="read one block page")
    blocks.add_argument("--limit", type=int, default=20, help="rows per page, 1 to 200")
    blocks.add_argument("--cursor", help="empty string to start keyset paging or the previous next_cursor")
    args = parser.parse_args(argv)
    try:
        client = FuraClient(args.network, args.surface, args.timeout)
        payload = client.status() if args.command == "status" else client.blocks(args.limit, cursor=args.cursor)
    except ValueError as exc:
        parser.error(str(exc))
    except FuraError as exc:
        print(json.dumps(exc.as_dict()), file=sys.stderr)
        return 1
    print(json.dumps(payload, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
`;
