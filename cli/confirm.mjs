import { createInterface } from "node:readline/promises";

/** Raised when a confirmation is needed but there is no terminal to ask and no --yes (exit 2). */
export class ConfirmationNeeded extends Error {
  constructor(question) {
    super(`${question} Not asked: no terminal. Run again with --yes to apply.`);
    this.exitCode = 2;
  }
}

/** Asks a yes/no question, default no. `--yes` answers yes without reading. */
export async function confirm(context, question, { yes } = {}) {
  if (yes) return true;
  if (!context.isTTY) throw new ConfirmationNeeded(question);
  return /^y(es)?$/i.test(await ask(context, `${question} [y/N] `));
}

/**
 * Reads one line from the terminal; returns "" at end of input. One reader serves every question
 * of a run (a second reader would lose lines the first had buffered); main() closes it.
 */
export async function ask(context, prompt) {
  if (!context.lines) {
    const reader = createInterface({ input: context.stdin, terminal: false });
    context.lines = { reader, iterator: reader[Symbol.asyncIterator]() };
  }
  context.stdout.write(prompt);
  const { value, done } = await context.lines.iterator.next();
  return done ? "" : String(value).trim();
}

export function closeInput(context) {
  context.lines?.reader.close();
  context.lines = null;
}
