const cdnRuntimeURL = "https://cdn.jsdelivr.net/pyodide/v0.29.3/full/";
const siteRuntimeURL = new URL("./runtime/v0.29.3/", import.meta.url).href;
const runtimeURL = new URL(import.meta.url).searchParams.has("cdn") ? cdnRuntimeURL : siteRuntimeURL;
const maxOutput = 256 * 1024;
const waiting = -2;
const runnerFilename = "<skillissues>";
const batchInputPath = "/tmp/skillissues-input";

const runScript = `
import asyncio
import atexit
import builtins
import os
import runpy
import sys
import time
import traceback

console_out, console_err = sys.stdout, sys.stderr

def install_console_input(set_prompt):
    native_input = builtins.input
    stdin, stdout = sys.stdin, sys.stdout

    def input(prompt="", /):
        if sys.stdin is not stdin or sys.stdout is not stdout:
            return native_input(prompt)
        set_prompt(str(prompt))
        try:
            return native_input()
        finally:
            set_prompt("")

    builtins.input = input

def install_batch_input():
    # A real file on descriptor 0 behaves like the redirected input of a judge.
    descriptor = os.open(batch_input_path, os.O_RDONLY)
    os.dup2(descriptor, 0)
    os.close(descriptor)

def install_sleep(flush_console):
    native_sleep = time.sleep

    def sleep(seconds, /):
        flush_console()
        native_sleep(seconds)

    time.sleep = sleep

class ConsoleSelector:
    # Timers are the only event source: the runtime has no sockets or threads.
    def select(self, timeout=None):
        if timeout is None or timeout > 0:
            time.sleep(3600 if timeout is None else timeout)
        return []

class ConsoleEventLoop(asyncio.BaseEventLoop):
    def __init__(self):
        super().__init__()
        self._selector = ConsoleSelector()

    def _process_events(self, events):
        pass

    def _write_to_self(self):
        pass

class ConsoleEventLoopPolicy(asyncio.DefaultEventLoopPolicy):
    _loop_factory = ConsoleEventLoop

def install_event_loop():
    # Pyodide's browser loop only advances after the script has returned.
    asyncio._set_running_loop(None)
    asyncio.set_event_loop_policy(ConsoleEventLoopPolicy())

def user_traceback(error):
    # Keep runner frames out of the traceback.
    frame = error.__traceback__
    while frame and frame.tb_frame.f_code.co_filename != "main.py":
        frame = frame.tb_next
    current = frame
    while current:
        while current.tb_next and current.tb_next.tb_frame.f_code.co_filename == runner_filename:
            current.tb_next = current.tb_next.tb_next
        current = current.tb_next
    return frame

def execute():
    try:
        runpy.run_path("main.py", run_name="__main__")
    except SystemExit as error:
        if error.code is None:
            return 0
        if isinstance(error.code, int):
            return error.code & 255
        print(error.code, file=sys.stderr)
        return 1
    except BaseException as error:
        traceback.print_exception(type(error), error, user_traceback(error))
        return 1
    return 0

def flush_streams():
    for stream in (sys.stdout, sys.stderr, console_out, console_err):
        try:
            stream.flush()
        except Exception:
            pass  # The program may have closed or replaced its streams.

def run_script(trace=None):
    sys.argv[:] = ["main.py"]
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
    try:
        if trace is not None:
            sys.settrace(trace)
        return execute()
    finally:
        if trace is not None:
            sys.settrace(None)
        atexit._run_exitfuncs()
        flush_streams()

if batch_mode:
    install_batch_input()
else:
    install_console_input(set_console_prompt)
install_sleep(flush_console)
install_event_loop()
`;

const traceScript = `
import json
from itertools import islice

trace_limit = 350
trace_count = 0

def shorten(text, limit):
    return text if len(text) <= limit else text[:limit - 1] + "…"

def preview(value, depth=0):
    kind = type(value)
    if kind is str or kind is bytes:
        return repr(value[:48]) + ("…" if len(value) > 48 else "")
    if kind is int and value.bit_length() > 256:
        return f"<{value.bit_length()}-bit int>"
    if kind is int or kind is bool or kind is float or kind is complex or value is None:
        return repr(value)
    if kind is dict:
        if depth >= 1 and value:
            return "{…}"
        items = [f"{preview(key, depth + 1)}: {preview(item, depth + 1)}"
                 for key, item in islice(value.items(), 6)]
        if len(value) > 6:
            items.append("…")
        return "{" + ", ".join(items) + "}"
    if kind is list or kind is tuple or kind is set or kind is frozenset:
        if kind is list:
            start, end = "[", "]"
        elif kind is tuple:
            start, end = "(", ",)" if len(value) == 1 else ")"
        elif kind is frozenset:
            start, end = "frozenset({", "})"
        else:
            start, end = "{", "}"
        if not value:
            return repr(value)
        if depth >= 1:
            return start + "…" + end
        items = [preview(item, depth + 1) for item in islice(value, 6)]
        if len(value) > 6:
            items.append("…")
        return start + ", ".join(items) + end
    # Avoid calling user-defined repr methods while inspecting a program.
    return "<" + type.__getattribute__(kind, "__name__") + ">"

def snapshot(name, namespace):
    variables = []
    for key, value in namespace.items():
        if type(key) is not str or key.startswith("__"):
            continue
        if len(variables) == 12:
            return {"name": name, "variables": variables, "more": True}
        kind = type.__getattribute__(type(value), "__name__")
        variables.append([shorten(key, 64), shorten(kind, 40), shorten(preview(value), 120)])
    return {"name": name, "variables": variables, "more": False}

def trace_user_code(frame, event, arg):
    global trace_count
    if frame.f_code.co_filename != "main.py":
        return None
    if event in ("line", "return") and frame.f_lineno > 0:
        if trace_count >= trace_limit:
            report_trace_limit()
            sys.settrace(None)
            return None
        trace_count += 1
        if not console_out.closed:
            console_out.flush()
        frames = []
        current = frame
        while current is not None and len(frames) < 4:
            if current.f_code.co_filename == "main.py":
                name = current.f_code.co_name
                if name == "<module>":
                    break
                frames.append(snapshot(shorten(name, 64), current.f_locals))
            current = current.f_back
        frames.append(snapshot("Globals", frame.f_globals))
        record_trace_step(json.dumps({"line": frame.f_lineno, "event": event, "frames": frames}))
    return trace_user_code

run_script(trace_user_code)
`;

async function loadPython() {
  const { loadPyodide } = await import(runtimeURL + "pyodide.mjs");
  return loadPyodide({ indexURL: runtimeURL, packageBaseUrl: cdnRuntimeURL });
}

const pythonReady = loadPython().then((pyodide) => {
  self.postMessage({ type: "ready" });
  return pyodide;
}, () => {
  self.postMessage({ type: "unavailable" });
});

self.addEventListener("message", async ({ data: { source, sharedInput, batchInput, visualize } }) => {
  const pyodide = await pythonReady;
  if (!pyodide) return;
  const emit = self.postMessage.bind(self);
  const inputState = sharedInput ? new Int32Array(sharedInput, 0, 1) : null;
  const inputBytes = sharedInput ? new Uint8Array(sharedInput, Int32Array.BYTES_PER_ELEMENT) : null;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const inputDecoder = new TextDecoder();
  const batchBytes = typeof batchInput === "string" ? encoder.encode(batchInput) : null;
  const stderrDecoder = batchBytes ? new TextDecoder() : decoder;
  let remainder = new Uint8Array();
  let inputEnded = false;
  let inputPrompt = "";
  let output = "";
  let errors = "";
  let outputBytes = 0;
  let flushWindow = -Infinity;
  let flushes = 0;
  let inputWait = 0;
  let stopped = false;
  let started;

  function flushOutput() {
    if (!output && !errors) return;
    if (output) emit({ type: "output", text: output });
    if (errors) emit({ type: "stderr", text: errors });
    output = "";
    errors = "";
  }

  // Send the first lines at once, then batch while a program prints quickly.
  function canFlushNow() {
    const now = performance.now();
    if (now - flushWindow >= 25) {
      flushWindow = now;
      flushes = 0;
    }
    return flushes++ < 40;
  }

  function done(exitCode, details) {
    if (stopped) return;
    stopped = true;
    output += decoder.decode();
    if (batchBytes) errors += stderrDecoder.decode();
    flushOutput();
    emit({ type: "done", exitCode, milliseconds: Math.round(performance.now() - started - inputWait), ...details });
  }

  function write(buffer, isError = false) {
    if (stopped) return buffer.length;
    const accepted = Math.min(buffer.length, maxOutput - outputBytes);
    outputBytes += accepted;
    const bytes = buffer.subarray(0, accepted);
    if (isError && batchBytes) errors += stderrDecoder.decode(bytes, { stream: true });
    else output += decoder.decode(bytes, { stream: true });
    if (accepted < buffer.length) done(1, { message: "Run stopped after reaching the console output limit." });
    else if (output.length + errors.length >= 4096 || canFlushNow()) flushOutput();
    return buffer.length;
  }

  function setPrompt(text) {
    const length = encoder.encode(text).length;
    if (length > maxOutput - outputBytes) {
      done(1, { message: "Run stopped after reaching the console output limit." });
      return;
    }
    outputBytes += length;
    inputPrompt = text;
  }

  function readLine() {
    if (stopped || inputEnded) return null;
    if (!inputState) {
      done(1, { error: "Console input needs a cross-origin-isolated preview. Open the localhost preview or use the included hosting headers." });
      return null;
    }
    flushOutput();
    Atomics.store(inputState, 0, waiting);
    emit({ type: "input", prompt: inputPrompt });
    inputPrompt = "";
    const waitStarted = performance.now();
    while (Atomics.load(inputState, 0) === waiting) Atomics.wait(inputState, 0, waiting);
    inputWait += performance.now() - waitStarted;
    const byteCount = Atomics.load(inputState, 0);
    if (byteCount === -1) {
      inputEnded = true;
      return null;
    }
    return inputDecoder.decode(inputBytes.slice(0, byteCount));
  }

  function read(buffer) {
    if (!buffer.length) return 0;
    if (batchBytes) return 0;
    if (!remainder.length) {
      const line = readLine();
      if (line === null) return 0;
      remainder = encoder.encode(line + "\n");
    }
    const length = Math.min(buffer.length, remainder.length);
    buffer.set(remainder.subarray(0, length));
    remainder = remainder.subarray(length);
    return length;
  }

  async function loadPackages() {
    let announced = false;
    const messageCallback = () => {
      if (!announced) emit({ type: "packages" });
      announced = true;
    };
    try {
      await pyodide.loadPackagesFromImports(source, { messageCallback, errorCallback() {} });
    } catch {
      // The import itself reports a missing package.
    }
  }

  await loadPackages();
  started = performance.now();
  try {
    pyodide.setStdin({ read });
    pyodide.setStdout({ write });
    pyodide.setStderr({ write: (buffer) => write(buffer, true) });
    pyodide.globals.set("set_console_prompt", setPrompt);
    pyodide.globals.set("flush_console", flushOutput);
    pyodide.globals.set("runner_filename", runnerFilename);
    pyodide.globals.set("batch_mode", !!batchBytes);
    if (batchBytes) {
      pyodide.FS.writeFile(batchInputPath, batchBytes);
      pyodide.globals.set("batch_input_path", batchInputPath);
    }
    if (visualize) {
      pyodide.globals.set("record_trace_step", (step) => {
        if (stopped) return;
        flushOutput();
        emit({ type: "trace", step: JSON.parse(step) });
      });
      pyodide.globals.set("report_trace_limit", () => emit({ type: "trace-limit" }));
    }
    pyodide.FS.writeFile("main.py", source);
    emit({ type: "started" });
    done(pyodide.runPython(runScript + (visualize ? traceScript : "\nrun_script()"), { filename: runnerFilename }));
  } catch (error) {
    // os._exit() unwinds the runtime with its exit status.
    if (typeof error.status === "number") {
      done(error.status & 255);
      return;
    }
    if (batchBytes) errors += error.message + "\n";
    else output += error.message + "\n";
    done(1);
  }
}, { once: true });
