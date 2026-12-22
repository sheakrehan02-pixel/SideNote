#!/usr/bin/env python3
"""Run the Side Note backend (API + website on one port).

Listens on this computer only. To let other computers in, set
SIDENOTE_HOST=0.0.0.0. Browsers allow the camera only on localhost or HTTPS,
so students on other machines also need an HTTPS address.
"""

import os

import uvicorn

if __name__ == "__main__":
    uvicorn.run(
        "backend.app:app",
        host=os.environ.get("SIDENOTE_HOST", "127.0.0.1"),
        port=int(os.environ.get("SIDENOTE_PORT", "8000")),
    )
