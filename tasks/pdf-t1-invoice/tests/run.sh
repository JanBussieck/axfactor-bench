#!/bin/sh
# Entry point for the verifier container. Workspace at /workspace, results to /out/results.json.
exec python3 /tests/test_invoice.py /workspace /out/results.json
