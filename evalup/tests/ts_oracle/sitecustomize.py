"""The TypeScript port's oracle hook (docs/ts-port-handoff.md, "The oracle").

Python imports a module named `sitecustomize` at startup when one is on
`sys.path`. This directory is never on it by default: the hook loads only
when a porter puts it on PYTHONPATH, and does nothing unless EVALUP_IMPL is
set. So the normal suite, CI's Python jobs and an installed plugin never run
a line of it.

    EVALUP_IMPL=ts PYTHONPATH=tests/ts_oracle python3 -m unittest ...

The work is in `evalup_ts_oracle.py`, beside this file. Deleted at cutover
with the rest of the oracle.
"""
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))


def _chain():
    """Run the `sitecustomize` this one shadows, if there is one (Homebrew
    and some distributions ship their own)."""
    import importlib.machinery
    import importlib.util
    rest = [p for p in sys.path
            if os.path.abspath(p or os.curdir) != _HERE]
    spec = importlib.machinery.PathFinder.find_spec("sitecustomize", rest)
    if spec is not None and spec.loader is not None:
        spec.loader.exec_module(importlib.util.module_from_spec(spec))


if os.environ.get("EVALUP_IMPL"):
    if _HERE not in sys.path:
        sys.path.insert(0, _HERE)
    import evalup_ts_oracle
    evalup_ts_oracle.install()

_chain()
