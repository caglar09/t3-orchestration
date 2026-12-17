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

/** Reads one line from the terminal; returns "" at end of input. */
export async function ask(context, prompt) {
  const reader = createInterface({ input: context.stdin, output: context.stdout, terminal: false });
  try {
    context.stdout.write(prompt);
    const iterator = reader[Symbol.asyncIterator]();
    const { value, done } = await iterator.next();
    return done ? "" : String(value).trim();
  } finally {
    reader.close();
  }
}
