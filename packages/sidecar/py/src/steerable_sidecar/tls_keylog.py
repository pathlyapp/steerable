"""Keep an unusable ``SSLKEYLOGFILE`` from disabling every HTTP client.

``ssl.create_default_context()`` opens the file named by ``SSLKEYLOGFILE`` and
lets the ``OSError`` escape. httpx builds that context while constructing a
client, for ``http://`` endpoints and under ``trust_env=False`` alike, so a
machine-wide variable this process cannot write to fails every provider call
before a request is sent. Endpoint-security products on Windows set such a
variable, and the sidecar's sandbox denies writes outside its own roots.

Key logging is a debugging aid: losing it is preferable to losing the network.
"""

from __future__ import annotations

import logging
import os
from collections.abc import MutableMapping

_ENV = "SSLKEYLOGFILE"

logger = logging.getLogger("steerable_sidecar")


def drop_unusable_tls_keylog(environ: MutableMapping[str, str] | None = None) -> bool:
    """Remove ``SSLKEYLOGFILE`` when its file cannot be opened for appending.

    Call at process start, before any TLS context exists; child processes then
    inherit the corrected environment. A usable file is left configured. The
    check runs once, so a file that becomes unwritable later still fails.
    Returns whether the variable was removed.
    """
    env = os.environ if environ is None else environ
    path = env.get(_ENV)
    if not path:
        return False
    try:
        # The mode CPython uses for the same file; it creates a missing one.
        with open(path, "a+b"):
            return False
    except OSError as exc:
        del env[_ENV]
        logger.warning("ignoring %s: cannot open %r (%s)", _ENV, path, exc)
        return True
