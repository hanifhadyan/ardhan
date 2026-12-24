Sources: ECC skills/python-patterns and skills/python-testing @ 4adeee67 (MIT), merged and shortened.

# Python

Read `pyproject.toml` or `requirements*.txt` (Python version, framework, linter, type checker, test runner) and a neighbouring module first. Repo conventions beat the advice below.

Code:
- Plain and explicit over clever. Type hints on public functions, in the syntax the project's Python version supports. Use the project's type checker settings.
- Catch specific exceptions, never a bare `except:`. Keep the cause with `raise NewError(...) from err`. Do not swallow errors with `pass`.
- Use context managers (`with`) for files, locks, connections. No mutable default arguments (`def f(x=[])`).
- `dataclass` or the project's model library (pydantic, attrs) for records. Do not hand-write `__init__` for plain data.
- Generators or iterators for large data. Do not build a full list when the caller streams.
- Concurrency: threads for blocking I/O, `asyncio` for many connections, processes for CPU work. Never call blocking code inside `async def`. Await every coroutine and keep task references.
- Imports at the top, absolute within the package, no wildcard imports, no import cycles. Match the existing package layout.
- Secrets and paths come from config or environment, never literals.
- Injected user input stays out of `eval`, `exec`, `pickle.loads`, `subprocess(shell=True)` and string-built SQL.

pytest:
- Plain `assert`. `pytest.raises(Err, match=...)` for errors. Assert the observable result, not call counts.
- Share setup with fixtures. Pick the narrowest scope that works. Use `yield` fixtures for teardown, `tmp_path` for files, `monkeypatch` for env and attributes.
- `@pytest.mark.parametrize` with `ids` for case tables.
- Patch where the name is looked up (`mymodule.requests.get`), not where it is defined. Prefer `autospec=True`. Mock only external boundaries: network, clock, filesystem, third-party APIs.
- Async code: the project's plugin (`pytest-asyncio` or `anyio`). Check the marker or mode in config before writing.
- Tests do not depend on order or shared state. Use the markers and config already in `pyproject.toml` or `pytest.ini`.
- Test side effects (calls, writes, emitted events) through the boundary mock, plus the error path.

Checks: the project's formatter, linter and type check (`ruff`, `black`, `mypy` or `pyright` when configured), then `pytest` on the touched paths before the full suite. Run these checks only when this brief lets you run commands. In a read-only brief (a cross-check, or any rule against running code), name each check and read the existing results instead.

Avoid: bare `except`, mutable defaults, `import *`, blocking calls in async code, tests that share state, patching the wrong import path.
