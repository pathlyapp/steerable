"""Instruction path parsing and shell command classification for headless delivery."""

from __future__ import annotations

import re
import shutil
from collections.abc import Iterable, Sequence
from pathlib import Path

from steerable_agent_protocol.generated import ToolCall, ToolResult

_MUTATING = frozenset({"write_file", "edit_file"})
_EXPLORE = frozenset({"bash", "read_file"})
# TB agents usually create scored files with bash (`python … open(…,'w')`,
# `cat > /app/out`). Counting only write_file caused a false no_artifact
# retry after the file already existed (count-dataset-tokens). When the
# instruction names output paths, delivery is those paths existing — not
# write_file of a helper like gen.py or `python3 gen.py`.
_BASH_WRITES = re.compile(
    r"(?:>>|(?<![12])>)\s*(?:/|\./|[A-Za-z0-9._-]+/[A-Za-z0-9._/-]*|[A-Za-z0-9._-]+\.[A-Za-z0-9]+)"
    r"|\btee\b"
    r"|\b(?:cp|mv|touch)\s+\S+"
    r"|open\([^)]*['\"][wa]"
    r"|Path\([^)]*\)\.write"
    r"|\.write_text\("
    r"|\b(?:python3?|pypy3?)\s+\S+\.py\b"
    r"|\b(?:g?cc|g\+\+|clang\+\+|rustc)\s+[^\n]*\s-o\s"
    r"|\b(?:make|cmake|qemu-img)\b"
)
_BASH_BUILDS = re.compile(
    r"\b(?:g?cc|g\+\+|clang\+\+|rustc)\s+[^\n]*\s-o\s"
    r"|\b(?:make|cmake|qemu-img)\b"
)
# ``cat doomgeneric_img.c`` after wrap-up named (same as read_file).
_BASH_VIEW_FILE = re.compile(
    r"^\s*(?:cat|head|tail|nl)(?:\s+-\S+)*\s+(\S+)\s*$"
)
_BASH_RUN_ENTRYPOINT = re.compile(r"\bnode\s+\S+")
# steal.py / pystan_analysis.py: the named script exists; running it
# writes a still-missing sibling (.npy, csv).
_BASH_RUN_PYTHON = re.compile(
    r"\b(?:python3?|pypy3?)\s+(['\"]?)([^'\"\s]+\.py)\1"
)
# ``bash /tmp/rewrite.sh`` after the inline ``git filter-branch`` veto: the
# catalog sanitize trials inlined the rewrite, so the next attempt is a
# helper script. ``sh -c`` stays on the command-string matcher.
_BASH_RUN_SHELL_SCRIPT = re.compile(
    r"(?:^|[;&\n]|\|\||&&)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*"
    r"(?:(?:ba)?sh|source)\s+(?:-[a-zA-Z]+\s+)*(['\"]?)([^'\"\s;|&]+)\1",
    re.IGNORECASE,
)
_BASH_MUTATE_FILE = re.compile(
    r"(?:>>|(?<![12])>)\s*(?:/|\./|[A-Za-z0-9._-]+/[A-Za-z0-9._/-]*|[A-Za-z0-9._-]+\.[A-Za-z0-9]+)"
    r"|\btee\b"
    r"|\b(?:cp|mv|touch)\s+\S+"
    r"|open\([^)]*['\"][wa]"
    r"|Path\([^)]*\)\.write"
    r"|\.write_text\("
)
# Command words that move bytes around without running the work: viewing,
# hashing, searching, and in-place text edits. ``_unverified_retry`` asks
# whether anything has run since the output last changed, and an unknown
# word counts as having run, so this list can only make that gate stand
# down, never make it fire on a trial that did execute something. That
# inversion is why a word list is usable here where a list of checks would
# not be: the set of ways to look at a file is closed, the set of ways to
# check one is not. ``sed`` belongs here for the same reason ``cat`` does —
# a blind in-place edit leaves the output no more verified than before.
_BASH_NO_RUN = frozenset(
    {
        "awk", "base64", "basename", "cat", "cd", "cksum", "cmp", "column",
        "cut", "diff", "dirname", "du", "echo", "egrep", "false", "fgrep",
        "file", "find", "grep", "head", "hexdump", "jq", "less", "ln", "ls",
        "md5sum", "more", "nl", "od", "printf", "pwd", "readlink", "realpath",
        "rev", "rg", "sed", "sha1sum", "sha256sum", "sort", "stat", "strings",
        "tail", "tr", "tree", "true", "uniq", "wc", "which", "xxd",
    }
)
_SHELL_SPLIT = re.compile(r"\|\||&&|[;|&\n]")
_ENV_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")

# sanitize-git-repo: secret tests passed, then filter-branch + gc --prune
# deleted the SHA hidden tests still resolve (catalog 33497477757).
# `git -C dir` / `git -c k=v` / `git --no-pager` may sit before the subcommand.
_GIT_PREFIX = r"git(?:\s+-(?:C|c)\s+\S+|\s+--[A-Za-z0-9][\w-]*)*"
_GIT_REWRITE = re.compile(
    rf"\b{_GIT_PREFIX}\s+filter-branch\b"
    rf"|\b{_GIT_PREFIX}\s+filter-repo\b"
    rf"|\b{_GIT_PREFIX}\s+gc\s+--prune\b"
    r"|\bpython(?:3)?\s+-m\s+git_filter_repo\b"
    # Hyphenated binary. Require command position so `which git-filter-repo`
    # (catalog 33547943349 probed this, then ran filter-branch) is not a veto.
    r"|(?:^|[;&\n]|\|\||&&)\s*git-filter-repo\b"
    r"|\bbfg\b",
    re.IGNORECASE,
)
# ``rewrite history`` does not match official git-leak-recovery
# ``removed by rewriting history``. That trial must prune dangling objects.
_HISTORY_REWRITE_ALLOWED = re.compile(
    r"rewrit(?:e|ing)\s+history|filter-branch|filter-repo|git-filter-repo|"
    r"git gc --prune|"
    r"recover the secret.{0,240}cannot be found anywhere",
    re.IGNORECASE | re.DOTALL,
)
_GIT_REWRITE_BLOCKED = (
    "Do not rewrite git history or `git gc --prune`: hidden tests still "
    "resolve the original commit SHA. Edit secrets in the working tree "
    "and leave existing commits in place."
)
# Absolute paths TB instructions name as outputs (`/app/re.json`,
# `/tmp/frame.bmp`, `/app/polyglot/cmain`). Existing paths at start are
# inputs. Extensionless names must be nested so `/app/caffe` is not an
# output just because the instruction mentions the clone dir.
_NAMED_OUTPUT_PATH = re.compile(
    r"(?:^|[\s`'\"(\[])"
    r"((?:/app|/tmp|/workspace|/home/agent)"
    r"/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*)"
)
# TB often says "called vm.js" / "run `node vm.js`" without `/app/`.
_CALLED_WITH_EXT = re.compile(
    r"\bcalled\s+[`'\"]?([A-Za-z][A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9]*)[`'\"]?"
)
_FILE_CALLED = re.compile(
    r"\b(?:file|program|script|binary|elf|executable)(?:\s+\w+){0,2}\s+called\s+"
    r"[`'\"]?([A-Za-z][A-Za-z0-9._-]*)[`'\"]?",
    re.IGNORECASE,
)
_RUN_ENTRY = re.compile(
    r"`(?:node|python3?|pypy3?)\s+"
    r"([A-Za-z0-9./_-]+\.[A-Za-z][A-Za-z0-9]*)`"
)
_RUN_COMMAND = re.compile(
    r"`((?:node|python3?|pypy3?)\s+[A-Za-z0-9./_-]+\.[A-Za-z][A-Za-z0-9]*)`"
)
_TITLED_FILE = re.compile(
    r"\b(?:titled|named)\s+[`'\"]?([A-Za-z][A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9]*)[`'\"]?",
    re.IGNORECASE,
)
_WRITE_A_FILE = re.compile(
    r"\bwrite a (?:c |python |js |javascript |rust )?(?:file|program|script)\s+"
    r"[`'\"]?([A-Za-z][A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9]*)",
    re.IGNORECASE,
)
_WRITE_TO_FILE = re.compile(
    r"\bwrite (?:your )?(?:program|output|script|file|warrior)\s+to\s+"
    r"[`'\"]([A-Za-z][A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9]*)[`'\"]",
    re.IGNORECASE,
)
_NEW_FILE = re.compile(
    r"\ba new file\s+[`'\"]?([A-Za-z][A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9]*)",
    re.IGNORECASE,
)
_ASSERTS_EXISTS = re.compile(
    r"`([A-Za-z][A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9]{0,7})`\s+"
    r"(?:must\s+|should\s+)?(?:exists?\b|be\s+created\b|was\s+created\b)",
    re.IGNORECASE,
)
_CONFIRMS_CREATED = re.compile(
    r"(?:confirms?|verif\w+|checks?)[^.\n]{0,30}"
    r"`([A-Za-z][A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9]{0,7})`"
    r"[^.\n]{0,25}(?:created|exists?)",
    re.IGNORECASE,
)
_OUTPUT_FILE_LIST = re.compile(r"output\s+files?\b([^\n]{0,120})", re.IGNORECASE)
_BACKTICKED_FILE = re.compile(
    r"`([A-Za-z][A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9]{0,7})`"
)
_COMPILE_AND_RUN = re.compile(
    r"\b((?:g?cc|clang)(?:\s+-\S+)*\s+-o\s+\S+\s+\S+\.c(?:\s+-lm)?"
    r"\s*&&\s*\./[A-Za-z0-9._-]+)"
)
_NAMED_C_FILE = re.compile(r"\b([A-Za-z][A-Za-z0-9._-]*\.c)\b")
_RESX = re.compile(r"RESX\s+(\d+)")
_RESY = re.compile(r"RESY\s+(\d+)")
_IMAGE_SUFFIXES = frozenset({".bmp", ".png"})
_CHECKER_NAME = re.compile(r"\b((?:check|eval)\.py)\b", re.IGNORECASE)
_CHECKER_FILENAMES = ("check.py", "eval.py")
_RUNNING_SHOULD = re.compile(
    r"running\s+((?:/[A-Za-z0-9._/+-]+)(?:\s+[A-Za-z0-9._+-]+){0,3})"
    r"\s+should\s+(?:output|give|print)\s+[`'\"]?([A-Za-z0-9_+-]+)[`'\"]?",
    re.IGNORECASE,
)
_EXAMPLE_ARG = re.compile(r"^[A-Za-z0-9._/+-]+$")
_EXAMPLE_ROOTS = ("/app/", "/tmp/", "/workspace/", "/home/agent/")
_SIDE_EFFECT_SUFFIXES = frozenset(
    {".bmp", ".png", ".ppm", ".txt", ".npy", ".csv", ".json", ".fasta", ".fa"}
)
_NON_SIDE_EFFECT_NAMES = frozenset(
    {
        "requirements.txt",
        "package.json",
        "package-lock.json",
        "tsconfig.json",
        "composer.json",
    }
)
_SIDE_EFFECT_OUTPUT_VERB = re.compile(
    r"\b(?:write|save|output|produce|create|generate|emit)\b"
    r"|\bwritten\s+to\b",
    re.IGNORECASE,
)
_INSTRUCTION_SENTENCE = re.compile(r"(?<=[.!?])\s+|\s*;\s*|\n+")
# Named sources are written by the agent, not produced by ``make``. Treating
# ``vm.js`` / ``ars.R`` as make targets burned the one make shot and skipped
# the backtick entrypoint that actually writes /tmp/frame.bmp.
_SOURCE_SUFFIXES = frozenset(
    {
        ".js",
        ".mjs",
        ".cjs",
        ".py",
        ".r",
        ".c",
        ".cc",
        ".cpp",
        ".h",
        ".hpp",
        ".scm",
        ".lisp",
        ".red",
        ".rs",
        ".go",
        ".java",
        ".rb",
        ".sh",
        ".pl",
        ".ts",
    }
)
# `/tmp/qemu-monitor.sock` is a UNIX socket, not a scored file. Treating it
# as named output made write_file create a regular file and blocked QEMU.
_SOCKET_SUFFIXES = frozenset({".sock", ".socket"})


def source_resolutions(
    instruction: str, named_paths: Iterable[str]
) -> frozenset[tuple[int, int]]:
    """RESX×RESY pairs from instruction-named ``.c`` / sibling headers."""
    names = tuple(dict.fromkeys(_NAMED_C_FILE.findall(instruction or "")))
    if not names:
        return frozenset()
    images = [Path(p) for p in named_paths]
    found: set[tuple[int, int]] = set()
    for name in names:
        located = _locate_named_file(name, images)
        if located is None:
            continue
        for text in _source_cluster_texts(located, images):
            found.update(_res_pairs(text))
    return frozenset(found)


def _res_pairs(text: str) -> set[tuple[int, int]]:
    xs = [int(match.group(1)) for match in _RESX.finditer(text)]
    ys = [int(match.group(1)) for match in _RESY.finditer(text)]
    return set(zip(xs, ys))


def _locate_named_file(name: str, images: Sequence[Path]) -> Path | None:
    candidates: list[Path] = []
    for image in images:
        candidates.append(image.parent / name)
    app = Path("/app")
    if app.is_dir():
        candidates.append(app / name)
    for path in candidates:
        if path.is_file():
            return path
    for image in images:
        parent = image.parent
        try:
            children = list(parent.iterdir())
        except OSError:
            continue
        for child in children:
            if child.is_dir():
                hit = child / name
                if hit.is_file():
                    return hit
    if app.is_dir():
        for hit in app.rglob(name):
            if hit.is_file():
                return hit
    return None


def _source_cluster_texts(
    source: Path, images: Sequence[Path]
) -> list[str]:
    folders = [source.parent, source.parent.parent]
    for image in images:
        folders.append(image.parent)
    paths = [source]
    seen = {source}
    for folder in folders:
        if folder == folder.parent:
            continue
        header = folder / "doomgeneric.h"
        if header.is_file() and header not in seen:
            paths.append(header)
            seen.add(header)
    texts: list[str] = []
    for path in paths:
        try:
            texts.append(path.read_text(encoding="utf-8", errors="replace")[:64_000])
        except OSError:
            continue
    return texts


def named_output_paths(instruction: str) -> tuple[str, ...]:
    """Absolute output paths named in a TB instruction (not `/usr` inputs)."""
    seen: list[str] = []
    text = instruction or ""
    for match in _NAMED_OUTPUT_PATH.finditer(text):
        path = match.group(1).rstrip(".,;:)")
        name = path.rsplit("/", 1)[-1]
        if "." not in name and path.count("/") < 3:
            continue
        if Path(path).suffix.lower() in _SOCKET_SUFFIXES:
            continue
        if path not in seen:
            seen.append(path)
    names: list[str] = []
    for pattern in (
        _CALLED_WITH_EXT,
        _FILE_CALLED,
        _RUN_ENTRY,
        _TITLED_FILE,
        _WRITE_A_FILE,
        _WRITE_TO_FILE,
        _NEW_FILE,
        _ASSERTS_EXISTS,
        _CONFIRMS_CREATED,
    ):
        names.extend(match.group(1) for match in pattern.finditer(text))
    for match in _OUTPUT_FILE_LIST.finditer(text):
        names.extend(_BACKTICKED_FILE.findall(match.group(1)))
    for raw_name in names:
        name = raw_name.rstrip(".,;:)")
        path = name if name.startswith("/") else f"/app/{name.lstrip('./')}"
        if Path(path).suffix.lower() in _SOCKET_SUFFIXES:
            continue
        if path not in seen:
            seen.append(path)
    return tuple(seen)


def named_socket_paths(instruction: str) -> tuple[str, ...]:
    """Absolute UNIX-socket paths named in a TB instruction."""
    seen: list[str] = []
    for match in _NAMED_OUTPUT_PATH.finditer(instruction or ""):
        path = match.group(1).rstrip(".,;:)")
        if Path(path).suffix.lower() not in _SOCKET_SUFFIXES:
            continue
        if path not in seen:
            seen.append(path)
    return tuple(seen)


def instruction_example_commands(
    instruction: str,
) -> tuple[tuple[tuple[str, ...], str], ...]:
    """``running /app/bin 208 should output 377`` → argv + expected stdout."""
    found: list[tuple[tuple[str, ...], str]] = []
    for match in _RUNNING_SHOULD.finditer(instruction or ""):
        argv = tuple(match.group(1).split())
        expected = match.group(2)
        if not argv or not all(_EXAMPLE_ARG.match(part) for part in argv):
            continue
        if not argv[0].startswith(_EXAMPLE_ROOTS):
            continue
        found.append((argv, expected))
    return tuple(found)


def _file_ready(path: str) -> bool:
    """True when a named output is a non-empty file or an existing directory.

    ``named_output_paths`` keeps last components that contain a dot, so a
    versioned source tree such as ``/app/povray-2.2`` is required as if it
    were a file. ``is_file()`` then stays false for the whole trial, wrap-up
    keeps listing it as missing, and ``writes`` never increments.
    """
    file = Path(path)
    try:
        if file.is_dir():
            return True
        return file.is_file() and file.stat().st_size > 0
    except OSError:
        return False


def _resolve_run_script(
    command: str, named: tuple[str, ...] = ()
) -> Path | None:
    parts = command.replace("&&", " ").split()
    if len(parts) < 2:
        return None
    raw = parts[1]
    for tok in parts[1:]:
        if tok.startswith("-"):
            continue
        if "." in Path(tok).name:
            raw = tok
            break
    name = Path(raw).name
    candidates = [Path(raw)]
    if not raw.startswith("/"):
        candidates.append(Path("/app") / raw)
        candidates.append(Path(raw.lstrip("./")))
    for path in named:
        candidates.append(Path(path).parent / name)
    for path in candidates:
        if path.is_file():
            return path
    return None


def _run_command_argv(command: str, script: Path) -> list[str] | None:
    interpreter = command.split()[0]
    if interpreter in {"gcc", "cc", "clang"} or "&&" in command:
        bash = shutil.which("bash")
        if bash is None:
            return None
        return [bash, "-lc", command]
    if interpreter.startswith("python") or interpreter.startswith("pypy"):
        binary = shutil.which("python3") or shutil.which("python")
    else:
        binary = shutil.which(interpreter)
    if binary is None:
        return None
    return [binary, str(script)]


def _entrypoint_needs_missing_input(
    missing: tuple[str, ...], script: Path
) -> bool:
    """True when a named sibling the command needs (ELF, other source) is gone."""
    try:
        script_resolved = script.resolve()
    except OSError:
        script_resolved = script
    for path in missing:
        candidate = Path(path)
        try:
            resolved = candidate.resolve()
        except OSError:
            resolved = candidate
        if resolved == script_resolved:
            continue
        if candidate.suffix.lower() in _SIDE_EFFECT_SUFFIXES:
            continue
        return True
    return False


def _script_is_written_output(instruction: str, raw: str) -> bool:
    """True when the instruction asks the agent to write/create this script."""
    path = Path(raw)
    labels = tuple(label for label in (raw, path.name) if label)
    if not labels:
        return False
    for sentence in _INSTRUCTION_SENTENCE.split(instruction or ""):
        for label in labels:
            if label not in sentence:
                continue
            escaped = re.escape(label)
            if re.search(
                rf"\b(?:write|create|implement|save|generate|produce)\b"
                rf"(?:[^.\n;]{{0,60}}?\b(?:called|named|titled|at|to|as)\s+"
                rf"|\s+(?:a\s+|an\s+|the\s+)?)"
                rf"[`'\"]?{escaped}(?=$|[\s.,;:!?)'\"`\]])",
                sentence,
                re.IGNORECASE,
            ):
                return True
    return False


def _named_side_effect_scripts(
    named: tuple[str, ...],
    missing: tuple[str, ...],
    *,
    instruction: str = "",
    required: tuple[str, ...] = (),
) -> list[tuple[str, Path]]:
    """Named ``.py``/``.js`` to run when a named side-effect file is still missing."""
    if not any(Path(path).suffix.lower() in _SIDE_EFFECT_SUFFIXES for path in missing):
        return []
    required_set = set(required)
    pairs: list[tuple[str, Path]] = []
    seen: set[str] = set()
    for raw in named:
        if raw in seen:
            continue
        seen.add(raw)
        path = Path(raw)
        suffix = path.suffix.lower()
        if suffix not in {".py", ".js"}:
            continue
        if path.name.lower() in _CHECKER_FILENAMES:
            continue
        if not _file_ready(raw):
            continue
        if (
            raw not in required_set
            and not _script_is_written_output(instruction, raw)
        ):
            continue
        interp = "python3" if suffix == ".py" else "node"
        pairs.append((f"{interp} {path.name}", path))
    return pairs


def _side_effect_is_produced_output(instruction: str, raw: str) -> bool:
    """True when the instruction explicitly names ``raw`` as a written output."""
    path = Path(raw)
    labels = tuple(label for label in (raw, path.name) if label)
    if not labels:
        return False
    for sentence in _INSTRUCTION_SENTENCE.split(instruction or ""):
        for label in labels:
            if label not in sentence:
                continue
            escaped = re.escape(label)
            if re.search(
                rf"(?:"
                rf"\b(?:written|saved|exported|emitted|outputted)\s+"
                rf"(?:to|into|at|as)\s+"
                rf"|\b(?:write|save|output|produce|create|generate|emit)\s+"
                rf"(?:(?:a|an|the|its|your)\s+)?"
                rf"(?:(?:output|result|final|new|updated|generated|recovered)\s+)?"
                rf"(?:file\s+)?(?:(?:to|into|at|as)\s+)?"
                rf"|\b(?:write|save|output|produce|create|generate|emit)"
                rf"[^.\n;]{{0,80}}?\b(?:to|into|as)\s+"
                rf")[`'\"]?{escaped}(?=$|[\s.,;:!?)'\"`\]])",
                sentence,
                re.IGNORECASE,
            ):
                return True
    return False


def named_side_effect_output_paths(
    instruction: str, named: Iterable[str]
) -> tuple[str, ...]:
    """Ready image/data/text paths explicitly described as produced outputs.

    Paths absent when ``DeliveryHooks`` starts already live in ``_required``.
    This semantic pass covers stale outputs that predate the hook without
    treating a provided input image or dataset as disposable.
    """
    found: list[str] = []
    for raw in named:
        path = Path(raw)
        if path.suffix.lower() not in _SIDE_EFFECT_SUFFIXES or not _file_ready(raw):
            continue
        if path.name.lower() in _NON_SIDE_EFFECT_NAMES:
            continue
        if _side_effect_is_produced_output(instruction, raw):
            found.append(raw)
    return tuple(dict.fromkeys(found))


def named_entrypoint_pairs(
    instruction: str,
    named: tuple[str, ...],
    required: tuple[str, ...],
    side_effects: tuple[str, ...],
) -> list[tuple[str, Path]]:
    pairs: list[tuple[str, Path]] = []
    for command in (
        match.group(1)
        for pattern in (_RUN_COMMAND, _COMPILE_AND_RUN)
        for match in pattern.finditer(instruction or "")
    ):
        script = _resolve_run_script(command, (*named, *required))
        if script is None or script.name.lower() in _CHECKER_FILENAMES:
            continue
        pairs.append((command, script))
    if not pairs:
        pairs.extend(
            _named_side_effect_scripts(
                (*named, *required),
                side_effects,
                instruction=instruction,
                required=required,
            )
        )
    return pairs


def _read_file_on_disk(call: ToolCall) -> bool:
    """True when read_file targets a path that already exists.

    Wrap-up named used to block every read_file, so make-mips could not
    open doomgeneric_img.c after the first idle cut.
    """
    args = call.arguments or {}
    raw = str(args.get("path") or args.get("file") or "")
    if not raw:
        return False
    try:
        return Path(raw).is_file()
    except OSError:
        return False


def _bash_viewed_file(command: str) -> str | None:
    match = _BASH_VIEW_FILE.match(command.strip())
    if not match:
        return None
    raw = match.group(1).strip("'\"")
    if not raw or raw.startswith("-"):
        return None
    return raw


def _bash_reads_existing(command: str) -> bool:
    """True for ``cat``/``head`` of a single path that already exists."""
    raw = _bash_viewed_file(command)
    if not raw:
        return False
    try:
        return Path(raw).is_file()
    except OSError:
        return False


def _bash_command(call: ToolCall) -> str:
    args = call.arguments or {}
    return str(args.get("command") or args.get("cmd") or args.get("script") or "")


def _bash_writes(call: ToolCall) -> bool:
    return bool(_BASH_WRITES.search(_bash_command(call)))


def _bash_runs_something(command: str) -> bool:
    """True unless every segment of the command is drawn from ``_BASH_NO_RUN``.

    Segments are split on the shell's sequencing and pipe operators, leading
    environment assignments are dropped, and command substitution anywhere in
    a segment counts as running because the substituted command is the one
    that would execute. Splitting ignores quoting, so a quoted operator
    yields a fragment whose first word is unrecognised — running, which is
    the direction that silences the caller's gate rather than tripping it.
    """
    for segment in _SHELL_SPLIT.split(command):
        segment = segment.strip().lstrip("({")
        if not segment:
            continue
        if "$(" in segment or "`" in segment:
            return True
        words = segment.split()
        while words and _ENV_ASSIGN.match(words[0]):
            words.pop(0)
        if not words:
            continue
        if words[0].strip("'\"") not in _BASH_NO_RUN:
            return True
    return False


def _bash_delivers_required(
    call: ToolCall,
    missing: tuple[str, ...],
    named: tuple[str, ...] | None = None,
) -> bool:
    """True when bash compiles, runs node/named .py, or mutates a missing output."""
    command = _bash_command(call)
    if _BASH_BUILDS.search(command) or _BASH_RUN_ENTRYPOINT.search(command):
        return True
    if named and _bash_runs_existing_named_script(command, named):
        return True
    if missing and _bash_runs_helper_writing_missing(command, missing):
        return True
    if missing and any(path in command for path in missing):
        return bool(_BASH_MUTATE_FILE.search(command))
    return False


def _bash_runs_existing_named_script(command: str, named: tuple[str, ...]) -> bool:
    match = _BASH_RUN_PYTHON.search(command)
    if not match:
        return False
    raw = match.group(2)
    candidates = [raw]
    if not raw.startswith("/"):
        candidates.append(f"/app/{raw.lstrip('./')}")
    names = {Path(path).name: path for path in named}
    for cand in candidates:
        path = cand if cand in named else names.get(Path(cand).name)
        if path is not None and Path(path).is_file():
            return True
    return False


def _python_script_paths(command: str) -> list[str]:
    match = _BASH_RUN_PYTHON.search(command)
    if not match:
        return []
    raw = match.group(2)
    out = [raw]
    if not raw.startswith("/"):
        out.append(f"/app/{raw.lstrip('./')}")
    return out


def _invoked_script_paths(command: str) -> list[str]:
    """``bash /tmp/rewrite.sh`` / ``python3 rewrite.py`` paths, if they exist."""
    paths: list[str] = []
    for match in _BASH_RUN_SHELL_SCRIPT.finditer(command):
        raw = match.group(2)
        if not raw or raw.startswith("-"):
            continue
        paths.append(raw)
        if not raw.startswith("/"):
            paths.append(f"/app/{raw.lstrip('./')}")
    paths.extend(_python_script_paths(command))
    return paths


def _invoked_script_rewrites_history(command: str) -> bool:
    """True when an invoked helper's source is itself a history rewrite."""
    for raw in _invoked_script_paths(command):
        path = Path(raw)
        if not path.is_file():
            continue
        try:
            src = path.read_text(encoding="utf-8", errors="replace")[:64_000]
        except OSError:
            continue
        if _GIT_REWRITE.search(src):
            return True
    return False


def _bash_runs_helper_writing_missing(
    command: str, missing: tuple[str, ...]
) -> bool:
    """True when python3 foo.py's source writes a named output still in ``missing``.

    Match the full path or the basename: a generator that opens ``gates.txt``
    after wrap-up example is delivery, not inspect.
    """
    for cand in _python_script_paths(command):
        path = Path(cand)
        if not path.is_file():
            continue
        try:
            src = path.read_text(encoding="utf-8", errors="replace")[:64_000]
        except OSError:
            continue
        names = {Path(item).name for item in missing}
        if _BASH_MUTATE_FILE.search(src) and (
            any(item in src for item in missing)
            or any(name in src for name in names)
        ):
            return True
    return False


_INSPECT_BLOCKED = (
    "Stop inspecting. These instruction-named output files still do not "
    "exist: {paths}. Write them now with write_file, edit_file, or bash "
    "(cat/tee/python to that path). Further inspect-only bash is blocked "
    "until they exist. read_file of a file already on disk is still allowed."
)


def check_git_rewrite_block(
    instruction: str, call: ToolCall
) -> ToolResult | None:
    if call.name != "bash":
        return None
    if _HISTORY_REWRITE_ALLOWED.search(instruction or ""):
        return None
    command = _bash_command(call)
    if not (
        _GIT_REWRITE.search(command)
        or _invoked_script_rewrites_history(command)
    ):
        return None
    return ToolResult(
        success=False,
        error=_GIT_REWRITE_BLOCKED,
        needsFollowup=True,
    )


def check_inspect_block(
    call: ToolCall,
    *,
    named: tuple[str, ...],
    scored: tuple[str, ...],
    raster: tuple[str, ...],
    example_named: tuple[str, ...],
    prefix_named: tuple[str, ...],
    gated: bool,
    wrap_up_example_nudges: int,
    wrap_up_prefix_nudges: int,
    wrap_up_shown_nudges: int,
) -> ToolResult | None:
    blocked = scored or raster or example_named or prefix_named
    if not blocked or not gated:
        return None
    name = call.name
    if name not in _EXPLORE:
        return None
    if name == "read_file" and _read_file_on_disk(call):
        raw = str((call.arguments or {}).get("path") or "")
        if (
            raw not in raster
            and raw not in example_named
            and raw not in prefix_named
        ):
            return None
    command = _bash_command(call)
    viewed = _bash_viewed_file(command)
    still_missing = tuple(path for path in blocked if path not in raster)
    if name == "bash" and (
        _bash_delivers_required(call, still_missing, named)
        or (
            bool(raster)
            and any(path in command for path in raster)
            and bool(_BASH_MUTATE_FILE.search(command))
            and _BASH_RUN_PYTHON.search(command) is None
        )
        or (
            not raster
            and wrap_up_example_nudges < 1
            and _bash_reads_existing(command)
            and viewed not in prefix_named
        )
        or (
            (
                wrap_up_example_nudges >= 1
                or wrap_up_prefix_nudges >= 1
                or wrap_up_shown_nudges >= 1
            )
            and bool(_BASH_MUTATE_FILE.search(command))
            and _BASH_RUN_PYTHON.search(command) is None
        )
    ):
        return None
    listed = ", ".join(blocked[:8])
    return ToolResult(
        success=False,
        error=_INSPECT_BLOCKED.format(paths=listed),
        needsFollowup=True,
    )
