#!/usr/bin/env bun
import { runCli } from "./cli";
import "./monitors/store-ledgers";

process.exit(await runCli(process.argv.slice(2)));
