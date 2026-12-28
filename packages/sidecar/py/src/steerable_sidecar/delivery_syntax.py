"""Artifact content, size, syntax, checker, example, and Makefile validators."""

from __future__ import annotations

import gzip
import json
import re
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path

from steerable_agent_runtime.hooks import CompletionAction
from steerable_sidecar.png_ascii import raster_header_size

from .delivery_paths import (
    _CHECKER_FILENAMES,
    _CHECKER_NAME,
    _IMAGE_SUFFIXES,
    _NON_SIDE_EFFECT_NAMES,
    _SIDE_EFFECT_SUFFIXES,
    _SOURCE_SUFFIXES,
    _entrypoint_needs_missing_input,
    _file_ready,
    _run_command_argv,
    instruction_example_commands,
    named_entrypoint_pairs,
    named_side_effect_output_paths,
    source_resolutions,
)

# Instruction-named graphics source: RESX/RESY in a .c / header vs the
# named BMP/PNG on disk.
_MAX_SIZE_RETRIES = 4
_SIZE_MISMATCH_RETRY = (
    "{path} is {got}; the instruction-named graphics source defines "
    "{want}. Compile that source into the binary that writes this file; "
    "do not screenshot a different display size."
)
_UNREADABLE_IMAGE_RETRY = (
    "{path} exists but is not a readable BMP/PNG header. Rewrite it from "
    "the instruction-named graphics source."
)
# gpt2-codegolf: "Your c program must be <5000 bytes."
_BYTES_CAP = re.compile(r"<\s*(\d+)\s*bytes", re.IGNORECASE)
_MAX_BYTES_RETRIES = 4
_BYTES_CAP_RETRY = (
    "{path} is {got} bytes; the instruction requires < {cap} bytes. "
    "Shrink it (wc -c) before stopping."
)
# train-fasttext: "less than 150MB"
_MB_CAP = re.compile(
    r"(?:less than|under|<)\s*(\d+)\s*(?:MB|megabytes)\b",
    re.IGNORECASE,
)
_MB_CAP_RETRY = (
    "{path} is {got} bytes; the instruction requires < {cap} MB. "
    "Shrink it before stopping."
)
# Instruction asks what a print shows — a huge raster dump is not that string.
_ASKS_SHOWN_TEXT = re.compile(
    r"what will the text show|what text a print",
    re.IGNORECASE,
)
_MAX_SHOWN_TEXT_BYTES = 4096
_SHOWN_TEXT_RETRY = (
    "{path} is {got} bytes; the instruction asks for the text a print "
    "shows, not a raster of the rendering. Write the short string."
)
_RASTER_LINE = re.compile(r"^[.#@+\-|= ]{24,}$")
_SHOWN_RASTER_RETRY = (
    "{path} is a rendering dump, not the text a print shows. Write the "
    "short string the print would display."
)
_SHOWN_TEXT_PLACEHOLDER = re.compile(
    r"^(?:PROVISIONAL|PLACEHOLDER|TODO|TBD|FIXME|WIP|PENDING|STUB|"
    r"UNFINISHED|INCOMPLETE|TEMPORARY)\s*$",
    re.IGNORECASE,
)
_SHOWN_PLACEHOLDER_RETRY = (
    "{path} is a stub ({got!r}), not the scored result. Write the required "
    "output; do not leave a status word."
)
# Instruction-stated prefix of the scored text ("starts with `abc`").
# The shown-text phrase is a different clause and does not cover this.
_ANSWER_STARTS_WITH = re.compile(
    r"starts with\s+[`'\"]([A-Za-z0-9]+)[`'\"]",
    re.IGNORECASE,
)
_PREFIX_RETRY = (
    "{path} does not start with {prefix!r}, which the instruction states "
    "as a prefix of the correct answer. Write the full result."
)
_PREFIX_ONLY_RETRY = (
    "{path} is only the instruction's stated prefix {prefix!r}. That is "
    "a check on the answer, not the full value. Write the complete result."
)
# path-tracing-reverse: "<2k when compressed (`cat mystery.c | gzip | wc`)"
_GZIP_K_CAP = re.compile(r"<\s*(\d+)\s*k\b", re.IGNORECASE)
_GZIP_CAP_RETRY = (
    "{path} gzip-compresses to {got} bytes; the instruction requires "
    "< {cap} when compressed. Shrink it (gzip|wc) before stopping."
)
# regex-chess: all_legal_next_positions uses fen.split("\n"); a trailing
# newline in a JSON replacement became `Our move:  ` (empty illegal row).
_SPLIT_NEWLINES = re.compile(r"""\.split\(\s*['\"]\\n['\"]\s*\)""")
_MAX_JSON_RETRIES = 4
_JSON_BLANK_RETRY = (
    "{path} has an empty JSON string or a newline inside a string. A "
    "checker that splits on newlines treats that as an empty illegal row. "
    "Strip trailing newlines and empty replacements."
)
_MAX_CHECKER_RUNS = 2
_CHECKER_TIMEOUT_SEC = 60
_CHECKER_FAIL = (
    "{name} exited {code}. Fix the named outputs until python3 {name} "
    "succeeds.\n{output}"
)
_CHECKER_TIMEOUT = (
    "{name} did not finish in {sec}s. Fix the hang or run a smaller "
    "local check before stopping."
)
_CHECKER_RETRY = (
    "A helper script ({name}) exists on disk. Run it now (python3 {name}) "
    "against the named outputs and fix failures before stopping."
)
_MAX_EXAMPLE_TIMEOUTS = 2
_EXAMPLE_TIMEOUT_SEC = 60
_EXAMPLE_COMPILE_TIMEOUT_SEC = 30
_EXAMPLE_MISMATCH = (
    "The instruction says running `{cmd}` should output {expected!r}; "
    "got {got!r}. Fix the outputs until that example holds."
)
_EXAMPLE_TIMEOUT = (
    "`{cmd}` did not finish in {sec}s. Fix the hang or shrink the "
    "example input before stopping."
)
# Mechanical checks on named artifacts. Not hidden-test answer matching.
_MAX_VALIDATE_RETRIES = 4
_SYNTAX_TIMEOUT_SEC = 20
_EMPTY_RETRY = (
    "{path} is empty. Write the real artifact at this path; an empty "
    "file will fail the tests that read it."
)
_UTF8_RETRY = (
    "{path} is not valid UTF-8. Rewrite it as UTF-8; compilers decode "
    "named sources as text."
)
_SYNTAX_RETRY = "{path} does not parse:\n{output}"
# Instruction backtick: `node vm.js` / `python3 steal.py`. One shot when
# named outputs are still missing and the script is already on disk.
_MAX_ENTRY_RUNS = 1
_ENTRY_TIMEOUT_SEC = 180
_CLEAN_ENTRY_FAIL = (
    "Re-ran `{cmd}` from a clean output state before accepting the turn. "
    "It exited {code} or did not recreate these outputs: {paths}.\n{output}\n"
    "Fix the entrypoint itself, then run it again from a clean process. An old "
    "output file does not prove the current entrypoint works."
)
_CLEAN_ENTRY_TIMEOUT = (
    "Re-ran `{cmd}` from a clean output state, but it did not finish within "
    f"{_ENTRY_TIMEOUT_SEC}s or recreate these outputs: {{paths}}. Fix the "
    "entrypoint or its termination; an old output file is not a valid result."
)
_ENTRY_FAIL = (
    "Ran `{cmd}` because named outputs were still missing. It exited "
    "{code}:\n{output}\nStill missing: {paths}."
)
_ENTRY_TIMEOUT = (
    "Ran `{cmd}` for {sec}s; named outputs still missing: {paths}. "
    "Drop short `timeout` wrappers so the process can finish."
)
_ENTRY_STILL_MISSING = (
    "Ran `{cmd}`; these named outputs are still missing: {paths}. "
    "The command must write them."
)
# Named ELF still missing and a Makefile is on disk (doomgeneric / MIPS).
_MAX_MAKE_RUNS = 1
_MAKE_TIMEOUT_SEC = 180
_MAKEFILE_WALK_DEPTH = 2
_MAKEFILE_SKIP_DIRS = frozenset({".git", "node_modules", "__pycache__"})


def _run_stdout(
    argv: list[str], *, timeout: int, cwd: str | None = None
) -> tuple[int | None, str]:
    """Return ``(exit_code, stdout)``; ``exit_code is None`` on timeout."""
    try:
        completed = subprocess.run(
            argv,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return None, ""
    except OSError as exc:
        return 1, str(exc)
    return completed.returncode, completed.stdout or ""


def _run_cmd(
    argv: list[str], *, cwd: str | None = None, timeout: int
) -> tuple[int | None, str]:
    """Return ``(exit_code, tail)``; ``exit_code is None`` on timeout."""
    try:
        completed = subprocess.run(
            argv,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return None, ""
    except OSError as exc:
        return 1, str(exc)
    blob = (completed.stderr or "") + (completed.stdout or "")
    tail = blob[-1500:] if blob else "(no output)"
    return completed.returncode, tail


def _syntax_check_python(path: Path) -> str:
    """Compile a named ``.py`` in-process; empty means it parses.

    In-process rather than ``python -m py_compile`` because the subprocess
    inherits the script's directory as ``sys.path[0]``: a workspace file named
    after a stdlib module (``inspect.py`` is an obvious one) shadowed it and
    made the checker fail on a file that is perfectly valid. ``compile()``
    neither reads that directory nor writes ``__pycache__`` into a workspace
    we do not own.
    """
    try:
        source = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return f"{path} could not be read as source: {exc}"
    try:
        compile(source, str(path), "exec", dont_inherit=True)
    except SyntaxError as exc:
        location = f" (line {exc.lineno})" if exc.lineno else ""
        return f"{exc.msg}{location}"
    return ""


def _syntax_check_js(path: Path) -> str:
    node = shutil.which("node")
    if node is None:
        return ""
    code, output = _run_cmd(
        [node, "--check", str(path)],
        cwd=str(path.parent),
        timeout=_SYNTAX_TIMEOUT_SEC,
    )
    if code == 0:
        return ""
    if code is None:
        return f"node --check timed out after {_SYNTAX_TIMEOUT_SEC}s"
    return output or f"node --check exited {code}"


def _json_has_blank_split_row(value: object) -> bool:
    """True when a JSON string is empty or contains a newline."""
    if isinstance(value, str):
        return (not value) or ("\n" in value)
    if isinstance(value, list):
        return any(_json_has_blank_split_row(item) for item in value)
    if isinstance(value, dict):
        return any(_json_has_blank_split_row(item) for item in value.values())
    return False


def _child_dirs(path: Path) -> list[Path]:
    if not path.is_dir():
        return []
    try:
        children = list(path.iterdir())
    except OSError:
        return []
    out: list[Path] = []
    for child in children:
        if not child.is_dir():
            continue
        name = child.name
        if name.startswith(".") or name in _MAKEFILE_SKIP_DIRS:
            continue
        out.append(child)
    return out


def _makefiles_at_depth(root: Path, depth: int) -> list[Path]:
    dirs = [root]
    for _ in range(depth):
        nxt: list[Path] = []
        for directory in dirs:
            nxt.extend(_child_dirs(directory))
        dirs = nxt
    found: list[Path] = []
    for directory in dirs:
        found.append(directory / "Makefile")
        found.append(directory / "makefile")
    return found


def _find_makefile(named: tuple[str, ...]) -> Path | None:
    """Makefile next to a named output, or two levels under that parent.

    make-doom / make-mips ship ``/app/doomgeneric/doomgeneric/Makefile``.
    A one-level ``/app/*/Makefile`` walk misses it. Closer Makefiles win.
    Do not walk ``/app`` unless a named path lives there.
    """
    candidates: list[Path] = []
    seen: set[Path] = set()
    roots: list[Path] = []
    seen_roots: set[Path] = set()

    def add(path: Path) -> None:
        try:
            resolved = path.resolve()
        except OSError:
            resolved = path
        if resolved in seen:
            return
        seen.add(resolved)
        candidates.append(path)

    def add_root(path: Path) -> None:
        try:
            resolved = path.resolve()
        except OSError:
            resolved = path
        if resolved in seen_roots:
            return
        seen_roots.add(resolved)
        roots.append(path)

    for raw in named:
        parent = Path(raw).parent
        add_root(parent)
        posix = parent.as_posix()
        if posix == "/app" or posix.startswith("/app/"):
            add_root(Path("/app"))
    for depth in range(_MAKEFILE_WALK_DEPTH + 1):
        for root in roots:
            for makefile in _makefiles_at_depth(root, depth):
                add(makefile)
    for path in candidates:
        if path.is_file():
            return path
    return None


def _make_targets(missing: tuple[str, ...]) -> tuple[str, ...]:
    """Named ELFs/binaries ``make`` can produce; not sources or side-effect files."""
    return tuple(
        path
        for path in missing
        if Path(path).suffix.lower() not in _SIDE_EFFECT_SUFFIXES
        and Path(path).suffix.lower() not in _SOURCE_SUFFIXES
    )


def _promote_make_artifacts(make_dir: Path, missing: tuple[str, ...]) -> None:
    """Copy a named basename make wrote beside the Makefile to the named path.

    ``make -C doomgeneric/doomgeneric`` leaves ``doomgeneric_mips`` in that
    directory while the instruction names ``/app/doomgeneric_mips``.
    """
    for raw in missing:
        dest = Path(raw)
        name = dest.name
        if not name or dest.suffix.lower() in _SIDE_EFFECT_SUFFIXES:
            continue
        if _file_ready(raw):
            continue
        src = make_dir / name
        try:
            if not src.is_file():
                continue
            if src.resolve() == dest.resolve():
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)
        except OSError:
            continue


def check_named_image_size(
    instruction: str,
    named: tuple[str, ...],
    output_files: tuple[str, ...],
) -> CompletionAction | None:
    wants = source_resolutions(instruction, named)
    if not wants:
        return None
    for path in output_files:
        suffix = Path(path).suffix.lower()
        if suffix not in _IMAGE_SUFFIXES or not Path(path).is_file():
            continue
        try:
            raw = Path(path).read_bytes()[:64]
        except OSError:
            continue
        got = raster_header_size(raw)
        if got is None:
            return CompletionAction(
                kind="retry",
                message=_UNREADABLE_IMAGE_RETRY.format(path=path),
                reason="named_image_unreadable",
            )
        if got in wants:
            continue
        want_text = " or ".join(f"{w}x{h}" for w, h in sorted(wants))
        return CompletionAction(
            kind="retry",
            message=_SIZE_MISMATCH_RETRY.format(
                path=path, got=f"{got[0]}x{got[1]}", want=want_text
            ),
            reason="named_image_size",
        )
    return None


def check_named_bytes_cap(
    instruction: str, output_files: tuple[str, ...]
) -> CompletionAction | None:
    match = _BYTES_CAP.search(instruction or "")
    if not match:
        return None
    cap = int(match.group(1))
    if cap < 1:
        return None
    for path in output_files:
        suffix = Path(path).suffix.lower()
        if suffix not in _SOURCE_SUFFIXES or not Path(path).is_file():
            continue
        try:
            got = Path(path).stat().st_size
        except OSError:
            continue
        if got < cap:
            continue
        return CompletionAction(
            kind="retry",
            message=_BYTES_CAP_RETRY.format(path=path, got=got, cap=cap),
            reason="named_bytes_cap",
        )
    return None


def check_named_mb_cap(
    instruction: str, output_files: tuple[str, ...]
) -> CompletionAction | None:
    match = _MB_CAP.search(instruction or "")
    if not match:
        return None
    cap_mb = int(match.group(1))
    cap = cap_mb * 1024 * 1024
    if cap < 1:
        return None
    for path in output_files:
        if not Path(path).is_file():
            continue
        try:
            got = Path(path).stat().st_size
        except OSError:
            continue
        if got < cap:
            continue
        return CompletionAction(
            kind="retry",
            message=_MB_CAP_RETRY.format(path=path, got=got, cap=cap_mb),
            reason="named_mb_cap",
        )
    return None


def find_named_stub_path(
    output_files: tuple[str, ...],
) -> tuple[str, str] | None:
    for path in output_files:
        if Path(path).suffix.lower() != ".txt" or not Path(path).is_file():
            continue
        try:
            body = Path(path).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        got = body.strip()
        if _SHOWN_TEXT_PLACEHOLDER.match(got):
            return path, got
    return None


def find_named_prefix_mismatch(
    instruction: str, output_files: tuple[str, ...]
) -> tuple[str, str, bool] | None:
    match = _ANSWER_STARTS_WITH.search(instruction or "")
    if not match:
        return None
    prefix = match.group(1)
    for path in output_files:
        if Path(path).suffix.lower() != ".txt" or not Path(path).is_file():
            continue
        try:
            body = Path(path).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        got = body.strip()
        if got == prefix:
            return path, prefix, True
        if not got.startswith(prefix):
            return path, prefix, False
    return None


def find_shown_text_raster_paths(
    instruction: str, output_files: tuple[str, ...]
) -> tuple[str, ...]:
    if not _ASKS_SHOWN_TEXT.search(instruction or ""):
        return ()
    found: list[str] = []
    for path in output_files:
        if Path(path).suffix.lower() != ".txt" or not Path(path).is_file():
            continue
        try:
            body = Path(path).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        got = len(body.encode("utf-8"))
        art_rows = sum(
            1 for line in body.splitlines() if _RASTER_LINE.match(line)
        )
        if got > _MAX_SHOWN_TEXT_BYTES or art_rows >= 8:
            found.append(path)
    return tuple(found)


def check_named_gzip_cap(
    instruction: str, output_files: tuple[str, ...]
) -> CompletionAction | None:
    text = instruction or ""
    if "gzip" not in text.lower():
        return None
    match = _GZIP_K_CAP.search(text)
    if not match:
        return None
    cap = int(match.group(1)) * 1000
    if cap < 1:
        return None
    for path in output_files:
        suffix = Path(path).suffix.lower()
        if suffix not in _SOURCE_SUFFIXES or not Path(path).is_file():
            continue
        try:
            raw = Path(path).read_bytes()
        except OSError:
            continue
        got = len(gzip.compress(raw))
        if got < cap:
            continue
        return CompletionAction(
            kind="retry",
            message=_GZIP_CAP_RETRY.format(path=path, got=got, cap=cap),
            reason="named_gzip_cap",
        )
    return None


def check_named_json_blank(
    instruction: str, output_files: tuple[str, ...]
) -> CompletionAction | None:
    if not _SPLIT_NEWLINES.search(instruction or ""):
        return None
    for path in output_files:
        if Path(path).suffix.lower() != ".json" or not Path(path).is_file():
            continue
        try:
            payload = json.loads(Path(path).read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            continue
        if not _json_has_blank_split_row(payload):
            continue
        return CompletionAction(
            kind="retry",
            message=_JSON_BLANK_RETRY.format(path=path),
            reason="named_json_blank",
        )
    return None


def check_named_artifact(
    output_files: tuple[str, ...],
    required_set: set[str],
    *,
    syntax_check_python_fn: Callable[[Path], str] = _syntax_check_python,
    syntax_check_js_fn: Callable[[Path], str] = _syntax_check_js,
) -> tuple[str, str] | None:
    """Return ``(message, reason)`` when a named artifact is empty, non-UTF-8, or invalid syntax."""
    for path in output_files:
        file = Path(path)
        try:
            size = file.stat().st_size
        except OSError:
            continue
        if size == 0:
            return (_EMPTY_RETRY.format(path=path), "named_empty")
        suffix = file.suffix.lower()
        if suffix in _SOURCE_SUFFIXES:
            try:
                file.read_text(encoding="utf-8")
            except UnicodeDecodeError:
                return (_UTF8_RETRY.format(path=path), "named_utf8")
            except OSError:
                continue
        if suffix == ".py" and file.name.lower() not in _CHECKER_FILENAMES:
            fail = syntax_check_python_fn(file)
            if fail:
                return (
                    _SYNTAX_RETRY.format(path=path, output=fail),
                    "named_syntax",
                )
        if suffix == ".js" and path in required_set:
            fail = syntax_check_js_fn(file)
            if fail:
                return (
                    _SYNTAX_RETRY.format(path=path, output=fail),
                    "named_syntax",
                )
    return None


def discover_workspace_checkers(
    instruction: str,
    named: tuple[str, ...],
    required_paths: tuple[str, ...],
) -> list[Path]:
    """Agent-visible check.py, plus instruction-named eval.py."""
    names: list[str] = ["check.py"]
    seen_names = {"check.py"}
    for match in _CHECKER_NAME.finditer(instruction or ""):
        name = match.group(1)
        key = name.lower()
        if key not in seen_names:
            names.append(name)
            seen_names.add(key)
    required: set[Path] = set()
    for path in required_paths:
        try:
            required.add(Path(path).resolve())
        except OSError:
            required.add(Path(path))
    roots = [Path("/app")]
    for path in (*named, *required_paths):
        parent = Path(path).parent
        if parent not in roots:
            roots.append(parent)
    found: list[Path] = []
    seen: set[Path] = set()
    for name in names:
        for root in roots:
            candidate = root / name
            try:
                resolved = candidate.resolve()
            except OSError:
                continue
            if resolved in seen or not candidate.is_file():
                continue
            if resolved in required:
                continue
            posix = resolved.as_posix()
            if posix == "/tests" or posix.startswith("/tests/"):
                continue
            seen.add(resolved)
            found.append(candidate)
    return found


def run_workspace_checkers(checkers: list[Path]) -> CompletionAction | None:
    if not checkers:
        return None
    python = shutil.which("python3") or shutil.which("python")
    if python is None:
        return CompletionAction(
            kind="retry",
            message=_CHECKER_RETRY.format(name=checkers[0].name),
            reason="named_checker",
        )
    for checker in checkers:
        code, output = _run_cmd(
            [python, str(checker)],
            cwd=str(checker.parent),
            timeout=_CHECKER_TIMEOUT_SEC,
        )
        if code == 0:
            continue
        name = checker.name
        if code is None:
            message = _CHECKER_TIMEOUT.format(
                name=name, sec=_CHECKER_TIMEOUT_SEC
            )
        else:
            message = _CHECKER_FAIL.format(
                name=name, code=code, output=output
            )
        return CompletionAction(
            kind="retry",
            message=message,
            reason="named_checker",
        )
    return None


def ensure_example_binary(argv0: str, compiled_cache: set[str]) -> bool:
    """Compile ``{bin}.c`` once when the instruction names ``running {bin}``."""
    dest = Path(argv0)
    if dest.is_file():
        return True
    src = dest.with_suffix(".c")
    if not src.is_file():
        return False
    key = str(dest)
    if key in compiled_cache:
        return dest.is_file()
    compiled_cache.add(key)
    compiler = shutil.which("gcc") or shutil.which("cc")
    if compiler is None:
        return False
    code, _ = _run_cmd(
        [compiler, "-O2", "-o", str(dest), str(src)],
        cwd=str(dest.parent),
        timeout=_EXAMPLE_COMPILE_TIMEOUT_SEC,
    )
    return code == 0 and dest.is_file()


def evaluate_examples_wrong(
    instruction: str, compiled_cache: set[str]
) -> bool:
    for argv, expected in instruction_example_commands(instruction):
        if not Path(argv[0]).is_file() and not ensure_example_binary(
            argv[0], compiled_cache
        ):
            continue
        code, stdout = _run_stdout(
            list(argv),
            cwd=str(Path(argv[0]).parent),
            timeout=_EXAMPLE_TIMEOUT_SEC,
        )
        if code is None or stdout.strip() != expected:
            return True
    return False


def execute_named_make(
    named: tuple[str, ...],
    required: tuple[str, ...],
    missing: tuple[str, ...],
) -> tuple[bool, CompletionAction | None]:
    """Attempt a single ``make`` run. Returns ``(attempted, retry_action)``."""
    targets = _make_targets(missing)
    if not targets:
        return False, None
    makefile = _find_makefile((*named, *required))
    if makefile is None:
        return False, None
    binary = shutil.which("make")
    if binary is None:
        return False, None
    code, output = _run_cmd(
        [binary, "-C", str(makefile.parent)],
        cwd=str(makefile.parent),
        timeout=_MAKE_TIMEOUT_SEC,
    )
    _promote_make_artifacts(makefile.parent, targets)
    still = tuple(p for p in required if not _file_ready(p))
    still_targets = _make_targets(still)
    if not still_targets:
        return True, None
    listed = ", ".join(still_targets[:8])
    cmd = f"make -C {makefile.parent}"
    if still_targets and code == 0:
        return True, CompletionAction(
            kind="retry",
            message=_ENTRY_STILL_MISSING.format(cmd=cmd, paths=listed),
            reason="named_make",
        )
    if still and code is None:
        return True, CompletionAction(
            kind="retry",
            message=_ENTRY_TIMEOUT.format(
                cmd=cmd, sec=_MAKE_TIMEOUT_SEC, paths=listed
            ),
            reason="named_make",
        )
    if still:
        return True, CompletionAction(
            kind="retry",
            message=_ENTRY_FAIL.format(
                cmd=cmd, code=code, output=output, paths=listed
            ),
            reason="named_make",
        )
    return True, None


def execute_named_entrypoint(
    instruction: str,
    named: tuple[str, ...],
    required: tuple[str, ...],
    missing: tuple[str, ...],
) -> tuple[bool, CompletionAction | None]:
    """Attempt one named entrypoint run. Returns ``(attempted, retry_action)``."""
    pairs = named_entrypoint_pairs(instruction, named, required, missing)
    for command, script in pairs:
        if _entrypoint_needs_missing_input(missing, script):
            continue
        argv = _run_command_argv(command, script)
        if argv is None:
            continue
        code, output = _run_cmd(
            argv,
            cwd=str(script.parent),
            timeout=_ENTRY_TIMEOUT_SEC,
        )
        still = tuple(p for p in required if not _file_ready(p))
        listed = ", ".join((still or missing)[:8])
        if still and code == 0:
            return True, CompletionAction(
                kind="retry",
                message=_ENTRY_STILL_MISSING.format(cmd=command, paths=listed),
                reason="named_entrypoint",
            )
        if still and code is None:
            return True, CompletionAction(
                kind="retry",
                message=_ENTRY_TIMEOUT.format(
                    cmd=command, sec=_ENTRY_TIMEOUT_SEC, paths=listed
                ),
                reason="named_entrypoint",
            )
        if still:
            return True, CompletionAction(
                kind="retry",
                message=_ENTRY_FAIL.format(
                    cmd=command,
                    code=code,
                    output=output,
                    paths=listed,
                ),
                reason="named_entrypoint",
            )
        return True, None
    return False, None


def execute_clean_named_entrypoint(
    instruction: str,
    named: tuple[str, ...],
    required: tuple[str, ...],
) -> tuple[bool, bool, str | None]:
    """Run clean-state entrypoint verification.

    Returns ``(attempted, verified, failure_message)``.
    """
    outputs = tuple(
        dict.fromkeys(
            [
                path
                for path in required
                if Path(path).suffix.lower() in _SIDE_EFFECT_SUFFIXES
                and Path(path).name.lower() not in _NON_SIDE_EFFECT_NAMES
                and _file_ready(path)
            ]
            + list(named_side_effect_output_paths(instruction, named))
        )
    )
    if not outputs:
        return False, False, None
    pairs = named_entrypoint_pairs(instruction, named, required, outputs)
    if not pairs:
        return False, False, None
    command, script = pairs[0]
    argv = _run_command_argv(command, script)
    if argv is None:
        return False, False, None
    backups: list[tuple[Path, Path]] = []
    attempted = False
    try:
        for raw in outputs:
            output = Path(raw)
            backup = output.with_name(f".{output.name}.steerable-backup")
            if backup.exists():
                backup.unlink()
            output.replace(backup)
            backups.append((output, backup))
        attempted = True
        code, output_text = _run_cmd(
            argv,
            cwd=str(script.parent),
            timeout=_ENTRY_TIMEOUT_SEC,
        )
        missing = tuple(path for path in outputs if not _file_ready(path))
        if code == 0 and not missing:
            for _output, backup in backups:
                backup.unlink(missing_ok=True)
            return True, True, None
        for output, _backup in backups:
            if output.exists():
                output.unlink()
        for output, backup in backups:
            if backup.exists():
                backup.replace(output)
        listed = ", ".join((missing or outputs)[:8])
        message = (
            _CLEAN_ENTRY_TIMEOUT.format(cmd=command, paths=listed)
            if code is None
            else _CLEAN_ENTRY_FAIL.format(
                cmd=command,
                code=code,
                paths=listed,
                output=output_text,
            )
        )
        return True, False, message
    except OSError:
        for output, backup in backups:
            if not output.exists() and backup.exists():
                backup.replace(output)
        return attempted, False, None
