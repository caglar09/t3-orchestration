/** An error the user caused by how they called t3o (exit code 2). */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}
