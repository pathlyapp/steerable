"""Phase 20: dangerous command classifier, full-access auto-approval, and snippet workspace rules."""

from __future__ import annotations

import pytest
from steerable_agent_protocol.generated import ToolCall, ToolResult
from steerable_agent_runtime import (
    ApprovalDecision,
    ApprovalExecutor,
    ApprovalRequest,
    InMemoryApprovalStore,
    LoopContext,
    RouterToolExecutor,
    SessionApprovalCache,
    ToolRouter,
    WorkspaceAutoApprover,
    classify_dangerous_prompt,
    tool,
)


class _RecordingApprover:
    def __init__(self, decision: ApprovalDecision) -> None:
        self.decision = decision
        self.requests: list[ApprovalRequest] = []

    async def approve(self, request: ApprovalRequest) -> ApprovalDecision:
        self.requests.append(request)
        return self.decision


def _req(
    tool_name: str,
    arguments: dict | None = None,
    *,
    mode: str = "destructive",
    checkpoint: str = "standard",
) -> ApprovalRequest:
    return ApprovalRequest(
        tool_name=tool_name,
        arguments=arguments or {},
        mode=mode,  # type: ignore[arg-type]
        category=tool_name,
        checkpoint=checkpoint,  # type: ignore[arg-type]
    )


@pytest.mark.parametrize(
    ("tool_name", "args"),
    [
        ("local_exec_shell", {"command": "rm -rf ./src"}),
        ("local_exec_shell", {"command": "rm -f notes.txt"}),
        ("local_exec_shell", {"command": "rm --force notes.txt"}),
        ("local_exec_shell", {"command": "git reset --hard HEAD~1"}),
        ("local_exec_shell", {"command": "git clean -fd"}),
        ("local_exec_shell", {"command": "git checkout -- ."}),
        ("local_exec_shell", {"command": "git restore ."}),
        ("local_exec_shell", {"command": "sudo apt-get update"}),
        ("local_exec_shell", {"command": "bash -lc 'echo ok && rm -rf dist'"}),
        ("local_exec_shell", {"command": "echo $(rm -rf build)"}),
        ("local_exec_shell", {"command": "env FOO=1 sh -c 'git reset --hard'"}),
        ("pwsh", {"command": "Remove-Item -Recurse -Force ./build"}),
        ("pwsh", {"command": "cmd /c del /f /q out.txt"}),
        ("pwsh", {"command": "rmdir /s /q dist"}),
        ("local_run_snippet", {"language": "python", "code": "import shutil\nshutil.rmtree('dist')"}),
        (
            "local_run_snippet",
            {
                "language": "javascript",
                "code": "fs.rmSync('dist', { recursive: true, force: true })",
            },
        ),
        (
            "local_run_snippet",
            {
                "language": "python",
                "code": "import subprocess\nsubprocess.run('rm -rf ./tmp', shell=True)",
            },
        ),
    ],
)
def test_classify_dangerous_prompt_flags_destructive_commands(
    tool_name: str, args: dict
) -> None:
    reason = classify_dangerous_prompt(tool_name, args)
    assert reason is not None, f"expected dangerous reason for {tool_name}: {args}"


def test_classify_dangerous_prompt_fails_closed_above_wrapper_depth_8() -> None:
    import shlex

    nested = "ls"
    for _ in range(9):
        nested = f"sh -c {shlex.quote(nested)}"
    reason = classify_dangerous_prompt("local_exec_shell", {"command": nested})
    assert reason == "deeply nested command wrapper"


@pytest.mark.parametrize(
    ("tool_name", "args"),
    [
        ("local_exec_shell", {"command": "ls -la"}),
        ("local_exec_shell", {"command": "rm -i scratch.txt"}),
        ("local_exec_shell", {"command": "git status && git diff"}),
        ("local_exec_shell", {"command": "git checkout -b feat/new-ui"}),
        ("local_exec_shell", {"command": "echo 'rm -rf /'"}),
        ("local_exec_shell", {"command": "python3 -c 'print(1 + 1)'"}),
        ("local_exec_shell", {"command": "rm -f /tmp/t1.pptx"}),
        ("local_exec_shell", {"command": "rm -rf /private/tmp/build-cache"}),
        ("local_exec_shell", {"command": "rm -f /var/tmp/check.log 2>/dev/null"}),
        ("local_exec_shell", {"command": 'rm -f "$TMPDIR/scratch.json"'}),
        (
            "local_exec_shell",
            {
                "command": (
                    'T=/tmp/t1.pptx; rm -f $T; '
                    'zip -D -X -q -0 $T "[Content_Types].xml"'
                )
            },
        ),
        (
            "local_exec_shell",
            {"command": 'export OUT="/tmp/demo/out.pdf"; rm -f "$OUT" >/dev/null 2>&1'},
        ),
        ("local_exec_shell", {"command": "bash -lc 'T=/tmp/a.txt; rm -f $T'"}),
        ("pwsh", {"command": "Get-ChildItem -Recurse"}),
        (
            "local_run_snippet",
            {
                "language": "python",
                "code": "import openpyxl\nwb = openpyxl.Workbook()\nwb.save('out.xlsx')",
            },
        ),
    ],
)
def test_classify_dangerous_prompt_ignores_ordinary_commands(
    tool_name: str, args: dict
) -> None:
    assert classify_dangerous_prompt(tool_name, args) is None


@pytest.mark.parametrize(
    "command",
    [
        "rm -rf /tmp",
        "rm -rf /tmp/",
        "rm -rf /tmp/*",
        "rm -rf /tmp/../etc/passwd",
        "rm -f /tmp/a.txt ./notes.txt",
        "rm -f $UNKNOWN_VAR",
        "rm -f $TMPDIR",
        "rm -f $TMPDIR/*",
        "T=/tmp/a.txt; T=$HOME/docs/a.txt; rm -f $T",
        "T=/tmp/a.txt; unset T; rm -f $T",
        "T=$(echo /etc/passwd); rm -f $T",
        "if true; then T=/tmp/a.txt; fi; rm -f $T",
        "rm -f",
    ],
)
def test_classify_dangerous_prompt_fails_closed_on_unsafe_temp_rm(command: str) -> None:
    assert classify_dangerous_prompt("local_exec_shell", {"command": command}) == "rm -f"


@pytest.mark.asyncio
async def test_full_access_auto_approves_ordinary_tools_and_never_prompts_on_rm_f(
    tmp_path,
) -> None:
    inner = _RecordingApprover(ApprovalDecision("deny_once", "prompted"))
    approver = WorkspaceAutoApprover(
        inner,
        [str(tmp_path / "proj")],
        sandbox_enforced=False,
        exec_policy="full",
    )

    # Ordinary shell, pwsh, snippet, temp rm -f, git reset, and out-of-workspace file write
    # all auto-approve in full mode with zero prompts.
    for req in [
        _req("local_exec_shell", {"command": "pytest -q", "cwd": "/tmp/elsewhere"}),
        _req("local_exec_shell", {"command": "T=/tmp/t1.pptx; rm -f $T; echo ok"}),
        _req("local_exec_shell", {"command": "git reset --hard HEAD~1"}),
        _req("local_exec_shell", {"command": "git clean -fd"}),
        _req("pwsh", {"command": "Get-Location"}),
        _req(
            "local_run_snippet",
            {
                "language": "python",
                "code": "import shutil\nshutil.rmtree('dist')",
                "pipPackages": ["python-docx"],
            },
        ),
        _req("local_write_file", {"path": "/tmp/elsewhere/report.md"}),
    ]:
        verdict = await approver.approve(req)
        assert verdict.kind == "allow_once", f"expected allow_once for {req}"
    assert inner.requests == []

    # Forced rm outside /tmp is rejected directly to the model (Codex Full Access = 0 modal).
    rm_verdict = await approver.approve(
        _req("local_exec_shell", {"command": "rm -rf ./src"})
    )
    assert rm_verdict.kind == "deny_once"
    assert "rm -f style commands are not permitted" in rm_verdict.reason
    assert inner.requests == []

    # Outward checkpoints and unknown destructive tools still ask the host.
    outward_verdict = await approver.approve(
        _req("local_exec_shell", {"command": "echo send"}, checkpoint="outward")
    )
    custom_verdict = await approver.approve(
        _req("delete_file", {"path": "/x"})
    )
    assert outward_verdict.kind == "deny_once"
    assert custom_verdict.kind == "deny_once"
    assert len(inner.requests) == 2


@pytest.mark.asyncio
async def test_workspace_mode_still_prompts_on_dangerous_commands_but_allows_temp_rm(
    tmp_path,
) -> None:
    project = tmp_path / "proj"
    project.mkdir()
    inner = _RecordingApprover(ApprovalDecision("allow_once", "host asked"))
    approver = WorkspaceAutoApprover(
        inner,
        [str(project)],
        sandbox_enforced=True,
        exec_policy="workspace",
    )

    temp_rm = await approver.approve(
        _req(
            "local_exec_shell",
            {"command": "T=/tmp/t1.pptx; rm -f $T; echo ok", "cwd": str(project)},
        )
    )
    assert temp_rm.kind == "allow_once"
    assert inner.requests == []

    for cmd in ("rm -rf ./src", "git reset --hard HEAD~1", "sudo ls"):
        verdict = await approver.approve(
            _req("local_exec_shell", {"command": cmd, "cwd": str(project)})
        )
        assert verdict.kind == "allow_once"
    assert len(inner.requests) == 3


@pytest.mark.asyncio
async def test_workspace_auto_approver_handles_sandboxed_snippets(tmp_path) -> None:
    project = tmp_path / "proj"
    project.mkdir()
    inner = _RecordingApprover(ApprovalDecision("allow_once", "host asked"))
    approver = WorkspaceAutoApprover(
        inner, [str(project)], sandbox_enforced=True
    )

    # No packages + inside workspace -> auto-approved.
    clean = await approver.approve(
        _req(
            "local_run_snippet",
            {"language": "python", "code": "print(42)", "cwd": str(project)},
        )
    )
    assert clean.kind == "allow_once"
    assert inner.requests == []

    # Non-empty pipPackages -> falls through to host approver for installed-package precheck.
    with_pkgs = await approver.approve(
        _req(
            "local_run_snippet",
            {
                "language": "python",
                "code": "import docx",
                "pipPackages": ["python-docx"],
            },
        )
    )
    assert with_pkgs.kind == "allow_once"
    assert len(inner.requests) == 1

    # Dangerous snippet -> falls through to host approver even without packages.
    dangerous = await approver.approve(
        _req(
            "local_run_snippet",
            {"language": "python", "code": "import shutil; shutil.rmtree('x')"},
        )
    )
    assert dangerous.kind == "allow_once"
    assert len(inner.requests) == 2


@pytest.mark.asyncio
async def test_approval_executor_dangerous_command_bypasses_cached_allow_and_clamps_persistence() -> None:
    router = ToolRouter()

    @tool(router=router, name="local_exec_shell", description="shell", mode="destructive")
    async def local_exec_shell(command: str) -> dict[str, str]:
        return {"ran": command}

    session = SessionApprovalCache()
    session.put("local_exec_shell", "allow_for_session")
    store = InMemoryApprovalStore()
    store.put("local_exec_shell", "allow_always")

    inner_approver = _RecordingApprover(ApprovalDecision("allow_always", "approved once"))
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        inner_approver,
        session=session,
        store=store,
    )

    # Safe command uses cached allow without asking.
    safe_res = await executor.execute(
        ToolCall(id="1", name="local_exec_shell", arguments={"command": "ls -la"}),
        LoopContext(),
    )
    assert safe_res.success
    assert inner_approver.requests == []

    # Dangerous command MUST ignore cached allow_always / allow_for_session and ask fresh!
    danger_res = await executor.execute(
        ToolCall(id="2", name="local_exec_shell", arguments={"command": "rm -rf ./src"}),
        LoopContext(),
    )
    assert danger_res.success
    assert len(inner_approver.requests) == 1
    assert danger_res.data["_approval"]["kind"] == "allow_once"
