"""Passphrase-encrypted corpus export (F-SAFE-04).

Envelope format (JSON, safe to store/share anywhere)::

    { "format": "birag-encrypted", "version": 1, "kdf": "pbkdf2-sha256",
      "iterations": 600000, "salt": "<b64>", "nonce": "<b64>",
      "ciphertext": "<b64>", "exported_at": "...", "documents": <count>,
      "corpus_version": 1 }

Key = PBKDF2-HMAC-SHA256(passphrase, salt, iterations, 32 bytes);
cipher = AES-256-GCM(key, nonce) over the plain corpus-export JSON.
A wrong passphrase fails GCM authentication — surfaced as one clear error,
never partial plaintext.
"""

from __future__ import annotations

import base64
import os
from datetime import UTC, datetime
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

ENVELOPE_FORMAT = "birag-encrypted"
ENVELOPE_VERSION = 1
KDF_NAME = "pbkdf2-sha256"
ITERATIONS = 600_000
SALT_BYTES = 16
NONCE_BYTES = 12
KEY_BYTES = 32


class DecryptError(ValueError):
    """Wrong passphrase or corrupted envelope (single user-facing message)."""


def _derive_key(passphrase: str, salt: bytes, iterations: int) -> bytes:
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=KEY_BYTES, salt=salt, iterations=iterations)
    return kdf.derive(passphrase.encode("utf-8"))


def encrypt_export(passphrase: str, plaintext: bytes, *, document_count: int) -> dict[str, Any]:
    if len(passphrase or "") < 8:
        raise ValueError("Use a passphrase of at least 8 characters")
    salt = os.urandom(SALT_BYTES)
    nonce = os.urandom(NONCE_BYTES)
    key = _derive_key(passphrase, salt, ITERATIONS)
    ciphertext = AESGCM(key).encrypt(nonce, plaintext, None)
    return {
        "format": ENVELOPE_FORMAT,
        "version": ENVELOPE_VERSION,
        "kdf": KDF_NAME,
        "iterations": ITERATIONS,
        "salt": base64.b64encode(salt).decode("ascii"),
        "nonce": base64.b64encode(nonce).decode("ascii"),
        "ciphertext": base64.b64encode(ciphertext).decode("ascii"),
        "exported_at": datetime.now(UTC).isoformat(),
        "documents": document_count,
        "corpus_version": 1,
    }


def decrypt_export(passphrase: str, envelope: dict[str, Any]) -> bytes:
    try:
        if envelope.get("format") != ENVELOPE_FORMAT:
            raise DecryptError("This file is not an encrypted Browser Intelligence export")
        if int(envelope.get("version") or 0) != ENVELOPE_VERSION:
            raise DecryptError(f"Unsupported encrypted-export version {envelope.get('version')}")
        if envelope.get("kdf") != KDF_NAME:
            raise DecryptError(f"Unsupported encryption: {envelope.get('kdf')}")
        salt = base64.b64decode(envelope["salt"], validate=True)
        nonce = base64.b64decode(envelope["nonce"], validate=True)
        ciphertext = base64.b64decode(envelope["ciphertext"], validate=True)
        iterations = int(envelope["iterations"])
        if not (100_000 <= iterations <= 5_000_000):
            raise DecryptError("Unreasonable KDF iteration count in this file")
        key = _derive_key(passphrase or "", salt, iterations)
        return AESGCM(key).decrypt(nonce, ciphertext, None)
    except DecryptError:
        raise
    except (InvalidTag, ValueError, KeyError, TypeError) as exc:
        raise DecryptError(
            "Could not decrypt this file — the passphrase is wrong or the file is corrupted"
        ) from exc
