#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { runCli } from "./cli";

process.exit(await runCli(process.argv.slice(2)));
