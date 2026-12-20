import { highlight } from "./highlight.js";

const speeds = { slow: 2400, normal: 1300, fast: 500 };

function element(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

const code = (text) => ({ code: String(text) });
const isSequence = (value) => Array.isArray(value?.items);
const isContainer = (value) => isSequence(value) || Array.isArray(value?.pairs) || Array.isArray(value?.fields);
const sameValue = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const article = (word) => (/^[aeiou]/i.test(word) ? "an " : "a ") + word;
const plural = (count, word) => count + " " + word + (count === 1 ? "" : "s");

function brackets(type) {
  if (type === "tuple") return ["(", ")"];
  return type === "set" || type === "frozenset" ? ["{", "}"] : ["[", "]"];
}

// A short, code-like form of a value for use inside a sentence.
function brief(value) {
  if (!isContainer(value)) return value.v;
  if (value.fields) {
    const simple = value.fields.filter(([, item]) => !isContainer(item)).slice(0, 2);
    const parts = simple.map(([name, item]) => name + "=" + item.v);
    if (parts.length < value.n) parts.push("…");
    return value.t + "(" + parts.join(", ") + ")";
  }
  const parts = value.items ? value.items.map(brief) : value.pairs.map(([key, item]) => brief(key) + ": " + brief(item));
  if (parts.length < value.n) parts.push("…");
  const [open, close] = value.items ? brackets(value.t) : ["{", "}"];
  return open + parts.join(", ") + close;
}

function describeValue(value) {
  const text = brief(value);
  if (!isContainer(value) || value.fields || (value.n && text.length <= 60)) return [code(text)];
  if (!value.n) return ["an empty " + value.t];
  return [article(value.t) + " with " + plural(value.n, "item")];
}

function replaced(path, before, after) {
  if (isContainer(before) || isContainer(after)) return [code(path), " is now ", ...describeValue(after), "."];
  return [code(path), " changes from ", code(before.v), " to ", code(after.v), "."];
}

function sequenceChanges(path, before, after) {
  const old = before.items;
  const now = after.items;
  if (after.t === "set") {
    const oldKeys = new Set(old.map((item) => JSON.stringify(item)));
    const nowKeys = new Set(now.map((item) => JSON.stringify(item)));
    const changes = now.filter((item) => !oldKeys.has(JSON.stringify(item))).map((item) => ["Adds ", code(brief(item)), " to ", code(path), "."]);
    changes.push(...old.filter((item) => !nowKeys.has(JSON.stringify(item))).map((item) => ["Removes ", code(brief(item)), " from ", code(path), "."]));
    return changes;
  }
  const startsWith = (long, short) => short.every((item, index) => sameValue(item, long[index]));
  if (after.n === before.n + 1) {
    if (startsWith(now, old)) {
      const added = now[before.n];
      return [["Adds ", added ? code(brief(added)) : "an item", " to the end of ", code(path), "."]];
    }
    if (startsWith(now.slice(1), old.slice(0, now.length - 1))) return [["Adds ", code(brief(now[0])), " to the front of ", code(path), "."]];
  }
  if (after.n === before.n - 1) {
    if (startsWith(old, now)) {
      const removed = old[after.n];
      return [["Removes the last item", ...(removed ? [", ", code(brief(removed)), ","] : []), " from ", code(path), "."]];
    }
    if (startsWith(old.slice(1), now.slice(0, old.length - 1))) return [["Removes the first item, ", code(brief(old[0])), ", from ", code(path), "."]];
  }
  if (after.n !== before.n) return [[code(path), " now has " + plural(after.n, "item") + "."]];
  return now.flatMap((item, index) => old[index] ? valueChanges(path + "[" + index + "]", old[index], item) : []);
}

function entryChanges(before, after, pathOf, added, removed) {
  const old = new Map(before.map(([key, value]) => [JSON.stringify(key), value]));
  const changes = [];
  for (const [key, value] of after) {
    const id = JSON.stringify(key);
    changes.push(...(old.has(id) ? valueChanges(pathOf(key), old.get(id), value) : [added(key, value)]));
    old.delete(id);
  }
  for (const [key] of before) if (old.has(JSON.stringify(key))) changes.push(removed(key));
  return changes;
}

function valueChanges(path, before, after) {
  if (sameValue(before, after)) return [];
  if (!isContainer(before) || !isContainer(after) || before.i !== after.i) return [replaced(path, before, after)];
  if (after.items && before.items) return sequenceChanges(path, before, after);
  if (after.pairs && before.pairs) {
    const pathOf = (key) => path + "[" + brief(key) + "]";
    return entryChanges(before.pairs, after.pairs, pathOf,
      (key, value) => ["Sets ", code(pathOf(key)), " to ", ...describeValue(value), "."],
      (key) => ["Removes the key ", code(brief(key)), " from ", code(path), "."]);
  }
  if (after.fields && before.fields) {
    const pathOf = (name) => path + "." + name;
    return entryChanges(before.fields, after.fields, pathOf,
      (name, value) => ["Sets ", code(pathOf(name)), " to ", ...describeValue(value), "."],
      (name) => ["Removes ", code(pathOf(name)), "."]);
  }
  return [replaced(path, before, after)];
}

function frameChanges(frame, earlier) {
  const old = new Map(earlier?.variables);
  const changes = [];
  for (const [name, value] of frame.variables) {
    if (!old.has(name)) changes.push(["Creates ", code(name), " = ", ...describeValue(value), "."]);
    else changes.push(...valueChanges(name, old.get(name), value));
  }
  return changes;
}

function listParts(items) {
  return items.flatMap((item, index) => [index ? (index === items.length - 1 ? " and " : ", ") : "", ...item]);
}

// Turn one recorded step into sentences. Each sentence is a list of text and code pieces.
function explain(step, info, changes, printed, returned) {
  const name = step.name && code(step.name + "()");
  const sentences = [];
  let result;
  const inBody = info.body && step.next >= info.body[0] && step.next <= info.body[1];
  const oneLine = info.body && info.body[0] === info.line;

  switch (step.kind) {
    case "call": {
      const inputs = step.frames[0].variables.map(([key, value]) => [code(key + " = " + brief(value))]);
      sentences.push(["Calls ", name, ...(inputs.length ? [" with ", ...listParts(inputs)] : []), "."]);
      sentences.push([step.caller ? "Python jumps here from line " + step.caller + " and runs the function’s code." : "Python runs the function’s code."]);
      return { sentences, result };
    }
    case "return":
      if (step.generator) {
        sentences.push([name, " is finished and has no more values to give."]);
      } else if (step.explicit && step.value.t !== "None") {
        sentences.push([name, " is finished. It returns ", ...describeValue(step.value), "."]);
        if (!isContainer(step.value)) result = step.value.v;
      } else {
        sentences.push([name, " is finished" + (step.explicit ? " and returns nothing (" : ". It had no return value, so it gives back "), code("None"), step.explicit ? ")." : "."]);
      }
      if (step.frames[1]) sentences.push(["Python goes back to line " + step.frames[1].line + "."]);
      return { sentences, result };
    case "yield":
      return { sentences: [[name, " hands out ", ...describeValue(step.value), " and pauses until the next value is needed."]] };
    case "pause":
      return { sentences: [[name, " pauses here and waits."]] };
    case "resume":
      return { sentences: [[name, " continues from where it paused."]] };
    case "error": {
      const [type, message] = step.error;
      if (type === "SystemExit") return { sentences: [["The program asks Python to stop here."]] };
      if (!step.raised) return { sentences: [["The ", code(type), " was not handled, so it comes back to this line."]] };
      return { sentences: [["This line causes an error: ", code(type + (message ? ": " + message : "")), "."]] };
    }
  }

  switch (info.kind) {
    case "for":
      if (oneLine) sentences.push(["Runs the whole loop on this line."]);
      else if (inBody) {
        const item = step.frames[0].variables.find(([key]) => key === info.target)?.[1];
        sentences.push(["The loop takes the next item from ", code(info.iter), ...(item ? [", so ", code(info.target), " is now ", ...describeValue(item)] : []), "."]);
        if (item) changes = [];
      }
      else sentences.push(["There are no more items in ", code(info.iter), ", so the loop ends."]);
      break;
    case "while":
      if (oneLine) sentences.push(["Runs the whole loop on this line."]);
      else {
        result = inBody ? "True" : "False";
        sentences.push([code(info.test), " is ", code(result), inBody ? ", so the loop runs." : ", so the loop ends."]);
      }
      break;
    case "if":
      if (oneLine) sentences.push(["Checks ", code(info.test), ". If it is true, the rest of the line runs."]);
      else {
        result = inBody ? "True" : "False";
        sentences.push([code(info.test), " is ", code(result), inBody ? ", so Python goes inside this block." : ", so Python skips this block."]);
      }
      break;
    case "def":
      sentences.push(["Saves the function ", code(info.name + "()"), " for later. Its code runs only when it is called."]);
      break;
    case "class":
      sentences.push(["Creates the class ", code(info.name), ", a blueprint for making objects."]);
      break;
    case "import":
      sentences.push(["Loads ", ...listParts(info.names.map((item) => [code(item)])), info.names.length > 1 ? " so the program can use them." : " so the program can use it."]);
      break;
    case "case":
      sentences.push([code(info.test), inBody || oneLine ? " matches, so Python runs this case." : " does not match, so Python tries the next case."]);
      break;
    case "match": sentences.push(["Compares the value with each case below."]); break;
    case "try": sentences.push(["Starts a protected block. If a line inside fails, Python looks for a matching ", code("except"), "."]); break;
    case "except":
      sentences.push(inBody || oneLine
        ? [...(info.test ? ["Catches the ", code(info.test)] : ["Catches the error"]), ", so the program keeps running."]
        : [code(info.test), " does not match this error."]);
      break;
    case "with": sentences.push([inBody ? "Opens the block and gets it ready." : "Leaves the block and cleans up."]); break;
    case "break": sentences.push(["Stops the loop right away."]); break;
    case "continue": sentences.push(["Skips the rest of this round and goes back to the top of the loop."]); break;
    case "pass": sentences.push(["Does nothing. ", code("pass"), " only fills an empty block."]); break;
    case "note": sentences.push(["This is a note for people reading the code."]); break;
    case "assert": sentences.push(["The check passes, so the program continues."]); break;
    case "delete": sentences.push(["Deletes the name or item."]); break;
  }

  sentences.push(...changes.slice(0, 3));
  if (changes.length > 3) sentences.push(["And " + plural(changes.length - 3, "more change") + " below."]);
  if (printed) {
    const lines = printed.replace(/\n$/, "").split("\n");
    if (!printed.trim()) sentences.push(["Prints an empty line."]);
    else if (lines.length === 1 && lines[0].length <= 70) sentences.push(["Prints ", code(lines[0]), "."]);
    else sentences.push(["Prints " + plural(lines.length, "line") + " of output."]);
  }
  if (!sentences.length) {
    if (returned) sentences.push(["The call is finished, so this line is done."]);
    else sentences.push(info.kind === "assign" && info.target ? [code(info.target), " keeps the same value."] : ["Runs this line. No variables change."]);
  }
  if (info.kind === "assign" && step.math) {
    const target = step.frames[0].variables.find(([key]) => key === info.target)?.[1];
    if (target && !isContainer(target)) result = target.v;
  }
  return { sentences, result };
}

export function createVisualizer(showLine) {
  const get = (id) => document.getElementById("trace-" + id);
  const panel = get("panel");
  const head = get("head");
  const notice = get("notice");
  const content = get("content");
  const back = get("back");
  const next = get("next");
  const play = get("play");
  const speed = get("speed");
  const range = get("range");
  const position = get("position");
  const location = get("location");
  const line = get("line");
  const explanation = get("explanation");
  const working = get("working");
  const frames = get("frames");
  const output = get("output");
  let source = "";
  let paintedLines = [];
  let statements = {};
  let pointers = {};
  let steps = [];
  let seen = new Map();
  let printed = "";
  let index = 0;
  let limited = false;
  let timer = 0;

  function refreshLine(scroll = false) {
    if (panel.hidden) pause();
    showLine(content.hidden ? undefined : steps[index]?.line, source, scroll);
  }

  function renderCell(value, before, className) {
    const cell = renderValue(value, before);
    cell.classList.add(className);
    if (before === null || (before && !isContainer(value) && !sameValue(before, value))) cell.classList.add("trace-changed");
    return cell;
  }

  // before is the same value one step earlier, undefined when unknown, or null when the value is new.
  function renderValue(value, before, markers) {
    if (!isContainer(value)) return element("span", "trace-value trace-type-" + value.t, value.v);
    const earlier = before && before.i === value.i ? before : undefined;
    const omitted = (shown) => shown < value.n ? [element("span", "trace-more", "+" + (value.n - shown) + " more")] : [];

    if (value.items) {
      if (!value.n) return element("span", "trace-value trace-empty", "empty " + value.t);
      const ordered = value.t !== "set" && value.t !== "frozenset";
      const rows = value.items.every(isContainer);
      const list = element("span", "trace-list" + (rows ? " trace-rows" : ""));
      value.items.forEach((item, position) => {
        const old = earlier?.items ? earlier.items[position] ?? (earlier.n <= position ? null : undefined) : undefined;
        const slot = element("span", "trace-slot", renderCell(item, ordered ? old : undefined, "trace-cell"));
        if (ordered) slot.append(element("span", "trace-index", String(position)));
        const names = markers?.get(position);
        if (names) slot.append(element("span", "trace-marker", (rows ? "← " : "↑ ") + names.join(", ")));
        list.append(slot);
      });
      list.append(...omitted(value.items.length));
      return list;
    }

    const entries = value.pairs ?? value.fields;
    if (!value.n) return element("span", "trace-value trace-empty", value.pairs ? "empty " + value.t : value.t);
    const old = new Map((earlier?.pairs ?? earlier?.fields)?.map(([key, item]) => [JSON.stringify(key), item]));
    const table = element("span", "trace-entries");
    if (value.fields) table.append(element("span", "trace-object", value.t));
    for (const [key, item] of entries) {
      const previous = earlier ? old.get(JSON.stringify(key)) ?? null : undefined;
      table.append(element("span", "trace-entry",
        element("span", "trace-key", value.fields ? key : brief(key)), renderCell(item, previous, "trace-item")));
    }
    table.append(...omitted(entries.length));
    return table;
  }

  function findMarkers(name, value, variables) {
    const markers = new Map();
    if (!isSequence(value)) return markers;
    for (const [other, item] of variables) {
      if (item.t !== "int" || !pointers[name]?.includes(other)) continue;
      const at = Number(item.v);
      if (at >= 0 && at < value.items.length) markers.set(at, [...(markers.get(at) ?? []), other]);
    }
    return markers;
  }

  function renderFrame(frame, depth, step) {
    const earlier = step.before.get(frame.id);
    const old = new Map(earlier?.variables);
    const active = depth === 0;
    const card = element("section", "trace-frame" + (active ? " active" : ""));
    const title = element("h4", "", frame.name ? "Inside " : "Main program");
    if (frame.name) title.append(element("code", "", frame.name + "()"));
    card.append(element("div", "trace-frame-title", title, element("span", "", active ? "running now" : "waiting at line " + frame.line)));
    for (const [name, value] of frame.variables) {
      const isNew = step.kind !== "call" && !old.has(name);
      const before = old.get(name);
      const changed = !isNew && before && !sameValue(before, value);
      const markers = findMarkers(name, value, frame.variables);
      const shown = element("div", "trace-shown");
      if (changed && !isContainer(value) && !isContainer(before)) {
        shown.append(element("del", "", before.v), element("span", "trace-arrow", "→"));
      }
      shown.append(renderValue(value, before, markers));
      const row = element("div", "trace-variable" + (isNew ? " is-new" : changed ? " is-changed" : ""),
        element("div", "trace-name", element("code", "", name), element("small", "", value.t)), shown);
      if (isNew || changed) row.append(element("span", "trace-badge", isNew ? "new" : "changed"));
      card.append(row);
    }
    if (!frame.variables.length) card.append(element("p", "trace-note", "No variables yet"));
    if (frame.more) card.append(element("p", "trace-note", "More variables are not shown"));
    return card;
  }

  function renderSentence(parts) {
    const sentence = element("p");
    for (const part of parts) sentence.append(typeof part === "string" ? part : element("code", "", part.code));
    return sentence;
  }

  function render() {
    const step = steps[index];
    const last = index === steps.length - 1;
    const info = statements[step.line] ?? {};
    back.disabled = index === 0;
    next.disabled = last;
    range.disabled = steps.length < 2;
    range.max = steps.length - 1;
    range.value = index;
    range.setAttribute("aria-valuetext", `Step ${index + 1} of ${steps.length}`);
    position.textContent = `Step ${index + 1} of ${steps.length}`;

    location.textContent = "Line " + step.line;
    line.innerHTML = (paintedLines[step.line - 1] ?? "").replace(/^\s+/, "");

    // A list passed to a function is the same list in both places, so describe it once.
    let changes = [];
    for (const frame of step.kind === "line" ? step.frames : []) {
      if (!step.before.has(frame.id) && frame !== step.frames[0]) continue;
      changes = frameChanges(frame, step.before.get(frame.id));
      if (changes.length) break;
    }
    const start = index ? steps[index - 1].outputEnd : 0;
    const end = last && !limited ? printed.length : step.outputEnd;
    const { sentences, result } = explain(step, info, changes, printed.slice(start, end), steps[index - 1]?.kind === "return");
    if (last && step.end) sentences.push(["The program is finished."]);
    if (last && step.kind === "error" && step.error[0] !== "SystemExit") sentences.push(["Nothing handles this error, so the program stops."]);
    explanation.replaceChildren(...sentences.map(renderSentence));
    explanation.dataset.kind = step.kind;
    working.hidden = !step.math;
    working.replaceChildren();
    if (step.math) {
      working.append("With the values filled in: ", element("code", "", step.math));
      if (result !== undefined) working.append(" → ", element("code", "", result));
    }

    const cards = step.frames.map((frame, depth) => renderFrame(frame, depth, step));
    if (step.hidden) cards.splice(-1, 0, element("p", "trace-note", plural(step.hidden, "more call") + " waiting"));
    frames.replaceChildren(...cards);

    output.replaceChildren();
    if (end) output.append(printed.slice(0, start), element("mark", "", printed.slice(start, end)));
    else output.append(element("span", "trace-note", "Nothing printed yet"));
    output.scrollTop = output.scrollHeight;
    refreshLine(true);
    revealChange();
  }

  // Keep the variable this step changed in view below the explanation.
  function revealChange() {
    const row = frames.querySelector(".active :is(.is-new, .is-changed)");
    if (!row) return;
    const pinned = getComputedStyle(head).position === "sticky";
    if (!pinned) return;
    const bounds = row.getBoundingClientRect();
    const top = head.getBoundingClientRect().bottom + 8;
    const bottom = panel.getBoundingClientRect().bottom - 8;
    if (bounds.top < top || bounds.height > bottom - top) panel.scrollTop += bounds.top - top;
    else if (bounds.bottom > bottom) panel.scrollTop += bounds.bottom - bottom;
  }

  function pause() {
    window.clearInterval(timer);
    timer = 0;
    play.textContent = "Play";
  }

  function seek(step) {
    index = Math.min(steps.length - 1, Math.max(0, step));
    render();
    if (index === steps.length - 1) pause();
  }

  function startPlaying() {
    pause();
    if (index === steps.length - 1) seek(0);
    if (steps.length < 2) return;
    play.textContent = "Pause";
    timer = window.setInterval(() => seek(index + 1), speeds[speed.value]);
  }

  function move(step) {
    pause();
    seek(step);
  }

  back.addEventListener("click", () => move(index - 1));
  next.addEventListener("click", () => move(index + 1));
  play.addEventListener("click", () => { if (timer) pause(); else startPlaying(); });
  speed.addEventListener("change", () => { if (timer) startPlaying(); });
  range.addEventListener("input", () => move(Number(range.value)));
  panel.addEventListener("keydown", (event) => {
    if (content.hidden || event.target === range || event.target === speed || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    move(index + (event.key === "ArrowRight" ? 1 : -1));
  });

  return {
    refreshLine,
    start(text) {
      pause();
      source = text;
      paintedLines = highlight(text);
      statements = {};
      pointers = {};
      steps = [];
      seen = new Map();
      printed = "";
      index = 0;
      limited = false;
      content.hidden = true;
      notice.textContent = "Recording your program…";
      notice.hidden = false;
      refreshLine();
    },
    describe(info) { ({ statements, pointers } = info); },
    addOutput(text) { printed += text; },
    addStep(step) {
      // Keep each function call's previous variables to show what this step changed.
      step.before = new Map(step.frames.filter(({ id }) => seen.has(id)).map(({ id }) => [id, seen.get(id)]));
      for (const frame of step.frames) seen.set(frame.id, frame);
      step.outputEnd = printed.length;
      steps.push(step);
    },
    limit() { limited = true; },
    finish(event) {
      const failed = event.error || event.message
        || (event.exitCode === 0 ? "" : steps.length ? `The program stopped with exit code ${event.exitCode}. See the last step and the Output tab.` : "Python could not start this program. See the Output tab for the error.");
      notice.textContent = [
        failed,
        limited ? `This is a long run, so only the first ${steps.length.toLocaleString("en")} steps are shown.` : "",
        steps.length || failed ? "" : "There are no steps to show.",
      ].filter(Boolean).join(" ");
      notice.hidden = !notice.textContent;
      content.hidden = !steps.length;
      if (steps.length) render();
    },
  };
}
