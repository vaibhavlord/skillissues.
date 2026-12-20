# skillissues

**A browser-based runner for Python scripts and competitive programming test cases.** I built the editor, execution controls, and input/output bridge in JavaScript. [Pyodide](https://pyodide.org/en/0.29.3/) supplies the WebAssembly build of CPython that compiles and runs each script.

## How I built it

- **Worker-based execution.** The page loads Pyodide in a standby Web Worker. Pressing Play sends the source to that worker, which writes a virtual `main.py` and runs it with `runpy.run_path()`. It streams stdout and stderr back to the output pane while the editor stays responsive. [Worker implementation](web/python-worker.js)
- **Interactive input and output.** When Python reads input, the Input tab opens and focuses the cursor beside any `input()` prompt. Enter submits a reply, and Ctrl+D sends end of input. The worker waits on `Atomics.wait()`, and the page uses a `SharedArrayBuffer` and `Atomics.notify()` to resume it. A regular run opens Output to show stdout and stderr. Live input uses the cross-origin isolation headers included for local preview and hosting. [Console and input handling](web/app.js)
- **Code visualizer.** Click Visualize to record execution with `sys.settrace()`. The Trace tab replays up to 1,000 steps. Each step shows one line, explains in plain language what it did, and fills in the values it used, such as `5 > 2 → True`. Lists, dictionaries, and objects are drawn as boxes, index variables point at their list items, and changes are highlighted. Use Back, Next, or Play, or the arrow keys. Use Input as usual if your program prompts for a value. The full transcript stays in Output. [Trace playback](web/visualizer.js)
- **Stop and reset.** Stop terminates the worker, including when a script is stuck in a loop or waiting for input. A new worker per run gives each script a fresh Python runtime and virtual filesystem. The next worker starts loading as soon as a run begins, so a rerun or a run after Stop usually starts at once. Execution and output limits keep runaway programs from flooding the console. [Run lifecycle](web/app.js)
- **Editor.** The syntax highlighter classifies Python tokens for display. Only the lines that change are redrawn, so typing stays quick in long files. The editor also handles indentation (Tab and Shift+Tab move selected lines), matching brackets and quotes, and saving code in browser storage. [Syntax highlighter](web/highlight.js)

## Python support

- **Packages.** Imports of packages that Pyodide ships, such as `numpy`, `pandas`, or `sqlite3`, are downloaded from jsDelivr before the script starts. The first use needs a connection.
- **`asyncio`.** `asyncio.run()` works with coroutines, tasks, and timers. There are no network sockets.
- **Not available.** WebAssembly CPython cannot start threads or subprocesses, so `threading.Thread(...).start()` raises `RuntimeError`.

## Where compilation happens

A compiler translates source into instructions for a target. Here, the target for user scripts is **CPython bytecode**.

1. **Tokenize and parse.** CPython groups source into tokens such as names, operators, and indentation, then parses them into an abstract syntax tree (AST).
2. **Analyze and generate code.** CPython builds a symbol table to determine scope, turns the AST into instructions, optimizes control flow, and assembles bytecode.
3. **Execute.** CPython’s interpreter executes those instructions. A missing colon can raise a `SyntaxError` before execution, while `ZeroDivisionError` occurs when execution reaches a division by zero.

The WebAssembly module is the CPython runtime itself. The Python script you type is compiled to bytecode inside that runtime. [CPython compiler source](https://github.com/python/cpython/blob/main/Python/compile.c)

## Run locally

```sh
python3 server.py
```

Open [localhost:4173](http://127.0.0.1:4173/). If you have the old preview running, stop it with **Ctrl+C** and start it again from this folder.

Run `npm run check` before you push. It catches syntax errors, leftover merge conflict markers, and imports a browser cannot load. `npm run build` runs it too, so a broken version fails the deployment instead of replacing the working site.

## Runtime downloads and offline use

Vercel runs `npm run build` to include Pyodide in the static deployment. To include the same files in your local preview or on another static host, run `npm install` and `npm run build` before serving `web/`.

Python starts loading when the editor opens. If the site's copy fails to initialize or stalls, the app tries jsDelivr in a fresh worker. Vercel serves the versioned runtime files with long-lived browser caching. On HTTPS and localhost, a service worker keeps the app and downloaded Python files in the browser's Cache Storage. Run once while connected to set up offline use. An uncached runtime and additional Python packages may need a network connection, and clearing site data removes the offline copy.
