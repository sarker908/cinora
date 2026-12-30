#!/usr/bin/env python3
"""Content-addressed JSON sharding based on encoded UTF-8 byte size."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path


DEFAULT_SHARD_BYTES = 1_500_000


def encode_json(value) -> bytes:
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def _write_payload(output_dir: Path, prefix: str, payload: bytes) -> str:
    digest = hashlib.sha256(payload).hexdigest()[:16]
    name = f"{prefix}-{digest}.json"
    output_dir.mkdir(parents=True, exist_ok=True)
    (output_dir / name).write_bytes(payload)
    return name


def write_list_shards(rows, output_dir: Path, prefix: str, max_bytes: int = DEFAULT_SHARD_BYTES):
    """Split records by actual encoded size. A single oversized record gets its own shard."""
    if max_bytes < 1024:
        raise ValueError("Shard byte limit must be at least 1024 bytes.")
    names, batch = [], []
    for row in rows:
        candidate = batch + [row]
        payload = encode_json(candidate)
        if batch and len(payload) > max_bytes:
            names.append(_write_payload(output_dir, prefix, encode_json(batch)))
            batch = [row]
            payload = encode_json(batch)
        else:
            batch = candidate
        if len(payload) > max_bytes:
            print(f"::warning::{prefix} contains one record larger than the {max_bytes:,}-byte shard target ({len(payload):,} bytes); keeping it intact.")
            names.append(_write_payload(output_dir, prefix, payload))
            batch = []
    if batch:
        names.append(_write_payload(output_dir, prefix, encode_json(batch)))
    return names


def write_mapping_shards(mapping, output_dir: Path, prefix: str, max_bytes: int = DEFAULT_SHARD_BYTES):
    """Split a mapping into byte-sized JSON object shards without splitting values."""
    names, batch = [], {}
    for key, value in mapping.items():
        candidate = dict(batch)
        candidate[str(key)] = value
        payload = encode_json(candidate)
        if batch and len(payload) > max_bytes:
            names.append(_write_payload(output_dir, prefix, encode_json(batch)))
            batch = {str(key): value}
            payload = encode_json(batch)
        else:
            batch = candidate
        if len(payload) > max_bytes:
            print(f"::warning::{prefix} contains one oversized mapping value ({len(payload):,} bytes); keeping it intact.")
            names.append(_write_payload(output_dir, prefix, payload))
            batch = {}
    if batch:
        names.append(_write_payload(output_dir, prefix, encode_json(batch)))
    return names
