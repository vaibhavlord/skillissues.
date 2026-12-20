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
import ast
import copy
import json
import math
import opcode
from collections import Counter, OrderedDict, defaultdict, deque
from itertools import islice

trace_limit = 1000
trace_size_limit = 12 * 1024 * 1024
trace_count = 0
trace_size = 0
trace_done = False
value_budget = 0
statements = {}
nodes = {}
pointers = {}
frame_ids = {}
pending = {}
last_frame_id = 0
last_error = None
dict_kinds = (dict, defaultdict, OrderedDict, Counter)
sequence_kinds = (list, tuple, set, frozenset, deque)
statement_kinds = {
    "AsyncFor": "for", "FunctionDef": "def", "AsyncFunctionDef": "def", "ClassDef": "class",
    "AnnAssign": "assign", "AugAssign": "assign", "ImportFrom": "import", "AsyncWith": "with",
    "TryStar": "try", "ExceptHandler": "except", "match_case": "case",
}

class Unknown(Exception):
    pass

def shorten(text, limit):
    return text if len(text) <= limit else text[:limit - 1] + "…"

# Describe the program once, so every step can refer to a whole statement.
def analyze(source):
    lines = source.split(chr(10))

    def text(node):
        if node.lineno == node.end_lineno:
            value = lines[node.lineno - 1].encode()[node.col_offset:node.end_col_offset].decode()
        else:
            value = ast.unparse(node)
        return shorten(value, 80)

    tree = ast.parse(source)
    for node in ast.walk(tree):
        if not isinstance(node, (ast.stmt, ast.ExceptHandler, ast.match_case)):
            continue
        name = type(node).__name__
        kind = statement_kinds.get(name, name.lower())
        line = node.pattern.lineno if kind == "case" else node.lineno
        info = {"kind": kind, "line": line}
        first, last = line, getattr(node, "end_lineno", line)
        body = getattr(node, "body", None)
        if kind == "match":
            last = line
        elif body:
            last = max(line, body[0].lineno - 1)
            info["body"] = [body[0].lineno, body[-1].end_lineno]
        if kind == "for":
            info["target"], info["iter"] = text(node.target), text(node.iter)
        elif kind in ("while", "if"):
            info["test"] = text(node.test)
        elif kind in ("def", "class"):
            info["name"] = node.name
            first = min([line] + [item.lineno for item in node.decorator_list])
        elif kind == "import":
            info["names"] = [item.asname or item.name for item in node.names]
        elif kind == "except":
            info["test"] = text(node.type) if node.type else ""
        elif kind == "case":
            info["test"] = text(node.pattern)
        elif kind == "assign" and not isinstance(node, ast.Assign):
            info["target"] = text(node.target)
        elif kind == "assign" and len(node.targets) == 1:
            info["target"] = text(node.targets[0])
        elif kind == "expr" and isinstance(node.value, ast.Constant):
            info["kind"] = "note"
        nodes[line] = node
        for number in range(first, last + 1):
            statements.setdefault(number, info)
    find_pointers(tree)

def index_names(node):
    if isinstance(node, ast.Name):
        return {node.id}
    if isinstance(node, ast.BinOp):
        return index_names(node.left) | index_names(node.right)
    return set()

# Variables such as i, low, and mid are drawn as markers below the list they index.
def find_pointers(tree):
    sources = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name):
            pointers.setdefault(node.value.id, set()).update(index_names(node.slice))
        elif isinstance(node, ast.Assign) and isinstance(node.value, ast.BinOp):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    sources.setdefault(target.id, set()).update(index_names(node.value))
    for names in pointers.values():
        for name in list(names):
            names |= sources.get(name, set())

def instance_fields(value):
    # Read stored attributes without running the program's own methods.
    try:
        fields = object.__getattribute__(value, "__dict__")
    except Exception:
        return None
    return fields if type(fields) is dict else None

def class_name(kind):
    return type.__getattribute__(kind, "__name__")

def is_user_object(kind):
    return type.__getattribute__(kind, "__dict__").get("__module__") == "__main__"

def encode(value, depth=0):
    global value_budget
    value_budget -= 1
    kind = type(value)
    name = shorten(class_name(kind), 40)
    if kind is str or kind is bytes:
        return {"t": name, "v": repr(value[:60]) + ("…" if len(value) > 60 else "")}
    if kind is int and value.bit_length() > 256:
        return {"t": name, "v": f"a number with {value.bit_length()} bits"}
    if value is None:
        return {"t": "None", "v": "None"}
    if kind in (int, bool, float, complex, range):
        return {"t": name, "v": repr(value)}

    folded = depth > 3 or value_budget <= 0
    limit = (30, 12, 8, 4)[min(depth, 3)]
    if kind in dict_kinds:
        shared = {"t": name, "i": id(value), "n": len(value)}
        if folded:
            return {**shared, "v": "{…}"}
        return {**shared, "pairs": [[encode(key, 4), encode(item, depth + 1)]
                                    for key, item in islice(dict.items(value), limit)]}
    is_tuple = isinstance(value, tuple)
    if kind in sequence_kinds or is_tuple:
        size = tuple.__len__(value) if is_tuple else len(value)
        shared = {"t": name, "i": id(value), "n": size}
        if folded:
            return {**shared, "v": "[…]"}
        items = tuple.__iter__(value) if is_tuple else value
        return {**shared, "items": [encode(item, depth + 1) for item in islice(items, limit)]}
    if isinstance(value, type):
        return {"t": "class", "v": class_name(value)}
    module = kind.__module__
    if module == "builtins" and name in ("function", "builtin_function_or_method", "method"):
        return {"t": "function", "v": value.__name__ + "()"}
    if name == "module":
        return {"t": "module", "v": value.__name__}
    if module in ("decimal", "fractions", "datetime") or (name == "ndarray" and value.size <= 100):
        return {"t": name, "v": shorten(repr(value), 300)}
    if isinstance(value, BaseException):
        return {"t": name, "v": name + "(" + shorten(repr(BaseException.__str__(value)), 120) + ")"}
    if is_user_object(kind):
        fields = instance_fields(value)
        if fields is not None:
            shared = {"t": name, "i": id(value), "n": len(fields)}
            if folded:
                return {**shared, "v": name + " {…}"}
            return {**shared, "fields": [[shorten(str(key), 40), encode(item, depth + 1)]
                                         for key, item in islice(fields.items(), 12)]}
    # Avoid calling user-defined repr methods while inspecting a program.
    return {"t": name, "v": "<" + name + ">"}

def is_definition(key, value):
    kind = type(value)
    if kind.__name__ == "module" or kind.__module__ == "typing":
        return True
    if isinstance(value, type) or kind.__name__ in ("function", "builtin_function_or_method"):
        return getattr(value, "__name__", None) == key
    return False

def snapshot(frame):
    variables = []
    more = False
    for key, value in list(frame.f_locals.items()):
        if type(key) is not str or key.startswith("__") or key.startswith(".") or is_definition(key, value):
            continue
        if len(variables) == 24:
            more = True
            break
        variables.append([shorten(key, 64), encode(value)])
    module = frame.f_code.co_name == "<module>"
    return {
        "id": frame_ids.get(id(frame), 0),
        "name": None if module else shorten(frame.f_code.co_name, 64),
        "line": statement_line(frame.f_lineno),
        "variables": variables,
        "more": more,
    }

class Substitute(ast.NodeTransformer):
    def __init__(self, frame):
        self.frame = frame

    def lookup(self, name):
        for namespace in (self.frame.f_locals, self.frame.f_globals):
            if name in namespace:
                return namespace[name]
        raise Unknown

    # Only built-in containers and plain numbers, so nothing here runs the program's code.
    def evaluate(self, node):
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Name):
            return self.lookup(node.id)
        if isinstance(node, ast.Attribute):
            fields = instance_fields(self.evaluate(node.value))
            if fields and node.attr in fields:
                return fields[node.attr]
        elif isinstance(node, ast.Subscript):
            container, index = self.evaluate(node.value), self.evaluate(node.slice)
            if type(container) in dict_kinds and type(index) in (int, str):
                if dict.__contains__(container, index):
                    return dict.__getitem__(container, index)
            elif type(container) in (list, tuple, str) and type(index) is int:
                if -len(container) <= index < len(container):
                    return container[index]
        elif isinstance(node, ast.BinOp):
            left, right = self.evaluate(node.left), self.evaluate(node.right)
            if type(left) is int and type(right) is int and max(left.bit_length(), right.bit_length()) <= 64:
                if isinstance(node.op, ast.Add):
                    return left + right
                if isinstance(node.op, ast.Sub):
                    return left - right
                if isinstance(node.op, ast.Mult):
                    return left * right
                if isinstance(node.op, ast.FloorDiv) and right:
                    return left // right
                if isinstance(node.op, ast.Mod) and right:
                    return left % right
        elif isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            value = self.evaluate(node.operand)
            if type(value) is int:
                return -value
        raise Unknown

    def replace(self, node):
        try:
            value = self.evaluate(node)
        except Unknown:
            return node
        kind = type(value)
        if value is None or kind is bool or (kind is str and len(value) <= 20):
            return ast.Constant(value)
        if (kind is int and value.bit_length() <= 64) or (kind is float and math.isfinite(value)):
            return ast.Constant(value) if value >= 0 else ast.UnaryOp(ast.USub(), ast.Constant(-value))
        return node

    visit_Name = visit_Attribute = visit_Subscript = replace

    def visit_Call(self, node):
        if isinstance(node.func, ast.Name) and node.func.id == "len" and len(node.args) == 1:
            try:
                value = self.evaluate(node.args[0])
            except Unknown:
                return node
            if type(value) in dict_kinds + sequence_kinds + (str,):
                return ast.Constant(len(value))
            return node
        node.args = [self.visit(item) for item in node.args]
        return node

    def visit_JoinedStr(self, node):
        return node

# "total + price" becomes "3 + 4" with the values the line is about to use.
def worked_out(line, frame):
    node = nodes.get(line)
    if isinstance(node, (ast.If, ast.While)):
        expression = node.test
    elif isinstance(node, ast.AugAssign):
        expression = ast.BinOp(node.target, node.op, node.value)
    elif isinstance(node, (ast.Assign, ast.Return)):
        expression = node.value
    else:
        return None
    if not isinstance(expression, (ast.BinOp, ast.BoolOp, ast.Compare, ast.UnaryOp)):
        return None
    if any(isinstance(item, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp,
                             ast.NamedExpr, ast.Await, ast.Yield, ast.YieldFrom)) for item in ast.walk(expression)):
        return None
    try:
        result = ast.unparse(Substitute(frame).visit(copy.deepcopy(expression)))
    except Exception:
        return None
    return result if result != ast.unparse(expression) and len(result) <= 90 else None

def is_visible(frame):
    code = frame.f_code
    if code.co_filename != "main.py":
        return False
    # Class bodies, lambdas, and comprehensions belong to the line that contains them.
    return code.co_name == "<module>" or (code.co_flags & 1 and not code.co_name.startswith("<"))

def visible_caller(frame):
    frame = frame.f_back
    while frame is not None and not is_visible(frame):
        frame = frame.f_back
    return frame

def statement_line(number):
    info = statements.get(number)
    return info["line"] if info else number

def emit(kind, line, frame, **details):
    global trace_count, trace_size, trace_done, value_budget
    if trace_done:
        return
    if trace_count >= trace_limit or trace_size >= trace_size_limit:
        trace_done = True
        report_trace_limit()
        sys.settrace(None)
        return
    trace_count += 1
    if not console_out.closed:
        console_out.flush()
    value_budget = 600
    frames = []
    hidden = 0
    current = frame
    while current is not None:
        if is_visible(current):
            if len(frames) < 5 or current.f_code.co_name == "<module>":
                frames.append(snapshot(current))
            else:
                hidden += 1
        current = current.f_back
    step = json.dumps({"kind": kind, "line": line, "frames": frames, "hidden": hidden, **details})
    trace_size += len(step)
    record_trace_step(step)

def trace_user_code(frame, event, arg):
    global last_frame_id, last_error
    if trace_done or not is_visible(frame):
        return None
    key = id(frame)
    code = frame.f_code
    module = code.co_name == "<module>"
    operation = opcode.opname[code.co_code[frame.f_lasti]]

    if event == "call":
        if module:
            frame_ids[key] = 0
        elif operation == "RESUME" and code.co_code[frame.f_lasti + 1] & 3 and key in frame_ids:
            emit("resume", statement_line(frame.f_lineno), frame, name=code.co_name)
        else:
            last_frame_id += 1
            frame_ids[key] = last_frame_id
            pending.pop(key, None)
            caller = visible_caller(frame)
            emit("call", statement_line(code.co_firstlineno), frame, name=code.co_name,
                 caller=statement_line(caller.f_lineno) if caller else None)
    elif event == "line":
        line = statement_line(frame.f_lineno)
        previous = pending.get(key)
        if previous and previous[0] == line:
            return trace_user_code
        if previous:
            emit("line", previous[0], frame, next=line, math=previous[1])
        pending[key] = (line, worked_out(line, frame))
    elif event == "exception":
        error = arg[1]
        line = statement_line(frame.f_lineno)
        name = class_name(arg[0])
        if name == "StopIteration" and statements.get(line, {}).get("kind") == "for":
            return trace_user_code
        pending.pop(key, None)
        if last_error != (id(error), key):
            raised = last_error is None or last_error[0] != id(error)
            last_error = (id(error), key)
            if raised or name != "SystemExit":
                message = BaseException.__str__(error) if isinstance(error, BaseException) else ""
                emit("error", line, frame, error=[name, shorten(message, 200)], raised=raised)
    elif event == "return":
        previous = pending.pop(key, None)
        line = statement_line(frame.f_lineno)
        if operation == "RESUME":
            waits = code.co_code[frame.f_lasti + 1] & 3 != 1
            emit("pause" if waits else "yield", line, frame, name=code.co_name, value=None if waits else encode(arg))
            return trace_user_code
        if operation in ("RETURN_VALUE", "RETURN_CONST"):
            if module:
                if previous:
                    emit("line", previous[0], frame, next=None, math=previous[1], end=True)
            else:
                explicit = statements.get(line, {}).get("kind") == "return"
                if previous and not explicit:
                    emit("line", previous[0], frame, next=None, math=previous[1])
                emit("return", line, frame, name=code.co_name, value=encode(arg), explicit=explicit,
                     generator=bool(code.co_flags & 32),
                     math=previous[1] if previous and explicit else None)
        frame_ids.pop(key, None)
    return trace_user_code

try:
    with open("main.py", encoding="utf-8") as program:
        analyze(program.read())
except (SyntaxError, ValueError, RecursionError):
    pass  # Running the program reports the problem.
report_trace_info(json.dumps({"statements": statements, "pointers": {key: sorted(names) for key, names in pointers.items()}}))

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
      pyodide.globals.set("report_trace_info", (info) => emit({ type: "trace-info", info: JSON.parse(info) }));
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
