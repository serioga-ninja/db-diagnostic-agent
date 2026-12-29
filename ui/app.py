"""Web interface for the agent: pnpm ui  (scripts/ui.ts starts it)

Runs the same command as `pnpm dev`, with --json, and shows its events as they come. All the logic
stays in src/: this file only collects the question and draws the answer.
"""

import json
import queue
import re
import subprocess
import threading
import time
from pathlib import Path

import streamlit as st

ROOT = Path(__file__).resolve().parent.parent
# node itself, not pnpm: killing pnpm on Windows would leave the agent running
AGENT = ["node", "--import", "tsx", "src/index.ts", "--json"]

DEFAULT_MODEL = "Default (AGENT_MODEL in .env)"
MODELS = [DEFAULT_MODEL, "claude-haiku-5-5", "claude-sonnet-5-5", "gpt-oss-20b"]
DEFAULT_QUESTION = "Why is this query slow?"
SQL_PLACEHOLDER = "SELECT *\nFROM orders\nWHERE customer_email = 'someone@example.com'"

TOOL_LABELS = {
    "query_schema": "Reading the table schema",
    "run_explain": "Running EXPLAIN ANALYZE",
    "check_index": "Checking an index",
    "search_codebase": "Searching the code",
    "read_file": "Reading a file",
}
REJECTED = {
    "no_plan": "The report had no query plan behind it, so it was sent back to the model.",
    "unconfirmed_index": "The report recommended an unconfirmed index, so it was sent back to the model.",
}


def read_lines(stream, lines):
    for line in stream:
        lines.put(line)
    lines.put(None)


def agent_events(prompt, model):
    """Yields the agent's events, and None about once a second in between.

    Closing the generator stops the agent, so it does not outlive a stopped or closed page.
    """
    command = AGENT + ([] if model == DEFAULT_MODEL else ["--model", model])
    process = subprocess.Popen(
        command,
        cwd=ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        errors="replace",
    )
    lines, log = queue.Queue(), queue.Queue()
    threading.Thread(target=read_lines, args=(process.stdout, lines), daemon=True).start()
    # read as well, or the agent stops once the pipe is full
    threading.Thread(target=read_lines, args=(process.stderr, log), daemon=True).start()
    try:
        try:
            # through stdin: a command line has a length limit, and mangles quotes on Windows
            process.stdin.write(prompt)
            process.stdin.close()
        except OSError:
            pass  # the agent has already exited: its log says why
        finished = False
        while True:
            try:
                line = lines.get(timeout=1)
            except queue.Empty:
                yield None
                continue
            if line is None:
                break
            event = json.loads(line)
            finished = finished or event["type"] in ("result", "failed")
            yield event
        if not finished:
            # e.g. a setting missing in .env: the agent exits before the first event
            process.wait()
            text = "".join(iter(log.get, None)).strip()
            yield {"type": "failed", "message": text[-3000:] or "The agent stopped without an answer."}
    finally:
        process.kill()
        process.wait()


def escape_dollars(markdown):
    """Streamlit draws $...$ as a formula, and reports are full of $1 and prices."""
    parts = re.split(r"(```.*?(?:```|\Z)|`[^`\n]*`)", markdown, flags=re.S)
    return "".join(p if i % 2 else re.sub(r"(?<!\\)\$", r"\\$", p) for i, p in enumerate(parts))


def tool_input(event):
    """The SQL of a call as it is, the other inputs as name: value."""
    values = event["input"]
    if not isinstance(values, dict):
        return str(values)
    return "\n\n".join(
        str(value) if name in ("sql", "createIndex") else f"{name}: {value}"
        for name, value in values.items()
    )


def show_event(event):
    """A finished tool call or a rejected report."""
    if event["type"] == "report_rejected":
        st.warning(REJECTED.get(event["reason"], event["reason"]), icon="↩️")
        return
    output = event["output"]
    label = f"{event['step']}. {TOOL_LABELS.get(event['name'], event['name'])}"
    verdict = re.match(r"Verdict: (.*)", output)
    if event["isError"]:
        label += " · error"
    elif verdict:
        label += " · helps" if verdict[1].startswith("the index HELPS") else " · does not help"
        if "ONLY SLIGHTLY" in verdict[1]:
            label += " only slightly"
    with st.expander(label, icon="❌" if event["isError"] else "🔧"):
        st.code(tool_input(event), language="sql", wrap_lines=True)
        st.code(output, language=None, wrap_lines=True, height=300 if len(output) > 800 else "content")


def show_answer(run):
    failure = run.get("failed") or run["result"].get("error")
    if failure:
        st.error("The agent could not finish.")
        st.code(failure, language=None, wrap_lines=True)
        if run.get("failed"):
            return

    result = run["result"]
    cost = result.get("costUsd")
    numbers = {
        "Model": result["model"],
        "Time": f"{result['durationMs'] / 1000:.0f} s",
        "Steps": str(result["steps"]),
        "Cost": "unknown" if cost is None else "free (local)" if result["provider"] == "local" else f"${cost:.4f}",
    }
    st.caption(escape_dollars(" · ".join(f"{name}: {value}" for name, value in numbers.items())))

    report = result.get("report")
    if not result["finished"] and not failure:
        reason = {
            "max_steps": "The agent used up its steps (MAX_STEPS in .env) before a final report.",
            "no_plan": "The agent never got a query plan, so nothing below is backed by one.",
        }.get(result["stopReason"], f"The agent ended without a final report ({result['stopReason']}).")
        st.warning(reason + (" This is only a draft." if report else ""), icon="⚠️")
    if result["unconfirmedIndexes"]:
        st.warning("These indexes were not confirmed by check_index. Check them before creating:", icon="⚠️")
        for index in result["unconfirmedIndexes"]:
            st.code(index["statement"], language="sql", wrap_lines=True)
            st.caption(escape_dollars(index["reason"]))
    if report:
        with st.container(border=True):
            st.markdown(escape_dollars(report))
        st.download_button(
            "Download report", report, file_name="report.md", mime="text/markdown", on_click="ignore"
        )


def run_agent(prompt, model):
    """Draws the run live and returns what is needed to draw it again."""
    run = {"events": []}
    started = time.monotonic()
    pending = None
    current = "Starting"
    with st.status("Starting…", expanded=True) as status:
        for event in agent_events(prompt, model):
            kind = event["type"] if event else None
            if kind == "start":
                current = f"{event['model']} is thinking"
            elif kind == "tool_start":
                pending = event
                current = TOOL_LABELS.get(event["name"], event["name"])
            elif kind == "tool_end":
                done = {**event, "input": pending["input"]}
                run["events"].append(done)
                show_event(done)
                current = "Thinking"
            elif kind == "report_rejected":
                run["events"].append(event)
                show_event(event)
            elif kind == "result":
                run["result"] = event["result"]
            elif kind == "failed":
                run["failed"] = event["message"]
            status.update(
                label=f"{current}… {time.monotonic() - started:.0f} s", expanded=True
            )
    return run


st.set_page_config(page_title="DB diagnostic agent", page_icon="🩺")
st.title("🩺 DB diagnostic agent")
st.write(
    "Paste a slow PostgreSQL query. The agent looks at the tables, the query plan and the code, "
    "and explains what to fix."
)

with st.form("query", border=False):
    sql = st.text_area("SQL query", height=220, placeholder=SQL_PLACEHOLDER)
    question = st.text_input("Question or details (optional)", placeholder=DEFAULT_QUESTION)
    model = st.selectbox(
        "Model",
        MODELS,
        accept_new_options=True,
        help="claude-* runs on Anthropic, any other name on the local server from .env. You can type a name.",
    )
    submitted = st.form_submit_button("Find the cause", type="primary")
st.caption(
    "The agent runs the query itself to get its plan: read-only, up to 5 minutes. "
    "With a claude-* model the query, the schema, the plan and code fragments go to Anthropic."
)

if submitted and not sql.strip():
    st.session_state.pop("run", None)
    st.warning("Paste a query first.")
elif submitted:
    st.session_state.pop("run", None)
    # any click reruns the page, which ends the run and stops the agent
    live = st.empty()
    with live.container():
        st.button("Stop")
        run = run_agent(f"{question.strip() or DEFAULT_QUESTION}\n\n{sql.strip()}", model)
    live.empty()
    st.session_state["run"] = run

if "run" in st.session_state:
    run = st.session_state["run"]
    show_answer(run)
    if run["events"]:
        with st.expander(f"What the agent did ({len(run['events'])})"):
            for event in run["events"]:
                show_event(event)
