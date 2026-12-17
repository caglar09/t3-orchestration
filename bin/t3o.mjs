#!/usr/bin/env node
// The t3o command. Install once with `npm link` in the clone; see `t3o --help`.
import { main } from "../cli/main.mjs";

process.exitCode = await main(process.argv.slice(2));
