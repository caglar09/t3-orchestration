/**
 * Pick lists for the terminal. In a real terminal (raw mode available) the arrow keys move the
 * mark and Enter picks; elsewhere (a pipe, tests) the list is printed with numbers and one line is
 * read: Enter keeps the default, a number or an exact value picks that item.
 */
import { emitKeypressEvents } from "node:readline";

import { ask, closeInput } from "./confirm.mjs";
import { UsageError } from "./errors.mjs";

const color = (code, value) => `\x1b[${code}m${value}\x1b[0m`;

/** State after one key: { index, done, cancelled }. Pure, so the keys are tested without a terminal. */
export function menuKey(state, key, count) {
  const name = key?.name;
  if ((key?.ctrl && name === "c") || name === "escape") return { ...state, cancelled: true };
  if (name === "return" || name === "enter") return { ...state, done: true };
  if (name === "up" || name === "k") return { ...state, index: (state.index - 1 + count) % count };
  if (name === "down" || name === "j" || name === "tab") return { ...state, index: (state.index + 1) % count };
  if (name === "home") return { ...state, index: 0 };
  if (name === "end") return { ...state, index: count - 1 };
  const digit = Number(key?.sequence);
  if (Number.isInteger(digit) && digit >= 1 && digit <= Math.min(count, 9)) return { ...state, index: digit - 1 };
  return state;
}

/** The menu's lines for `index`. */
export function menuLines(title, items, index) {
  return [
    `${color("1", "?")} ${title} ${color("2", "(↑/↓, Enter)")}`,
    ...items.map((item, at) => {
      const hint = item.hint ? color("2", `  ${item.hint}`) : "";
      return at === index ? `${color("36", `❯ ${item.label}`)}${hint}` : `  ${item.label}${hint}`;
    }),
  ];
}

const rawCapable = (context) => context.isTTY && typeof context.stdin?.setRawMode === "function" && !context.plainPrompts;

async function rawMenu(context, title, items, initial) {
  closeInput(context);
  const { stdin, stdout } = context;
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  let state = { index: initial, done: false, cancelled: false };
  let drawn = 0;
  const draw = () => {
    if (drawn) stdout.write(`\x1b[${drawn}A\x1b[0J`);
    const lines = menuLines(title, items, state.index);
    stdout.write(`${lines.join("\n")}\n`);
    drawn = lines.length;
  };
  stdout.write("\x1b[?25l");
  draw();
  try {
    await new Promise((resolve) => {
      const onKey = (_chunk, key) => {
        state = menuKey(state, key, items.length);
        if (state.done || state.cancelled) {
          stdin.off("keypress", onKey);
          resolve();
        } else draw();
      };
      stdin.on("keypress", onKey);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    stdout.write(`\x1b[${drawn}A\x1b[0J\x1b[?25h`);
  }
  if (state.cancelled) throw Object.assign(new UsageError("Cancelled. Nothing changed."), { exitCode: 130 });
  stdout.write(`${color("32", "✔")} ${title} ${color("36", items[state.index].label)}\n`);
  return state.index;
}

async function plainMenu(context, title, items, initial) {
  context.out(title);
  items.forEach((item, at) => context.out(`  ${at + 1}) ${item.label}${item.hint ? `  ${item.hint}` : ""}${at === initial ? "  (default)" : ""}`));
  const answer = await ask(context, `Pick [${initial + 1}] `);
  if (!answer) return initial;
  const number = Number(answer);
  if (Number.isInteger(number) && number >= 1 && number <= items.length) return number - 1;
  const named = items.findIndex((item) => item.value === answer);
  if (named >= 0) return named;
  throw new UsageError(`${answer} is not one of the ${items.length} choices.`);
}

/**
 * Asks the user to pick one of `items` ({ label, value, hint? }), `initial` marked. Returns the
 * picked item's index.
 */
export async function select(context, title, items, initial = 0) {
  const start = Math.min(Math.max(initial, 0), items.length - 1);
  return rawCapable(context) ? rawMenu(context, title, items, start) : plainMenu(context, title, items, start);
}
