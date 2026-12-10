// Known-bad: a bare built-in (no node: prefix). Must fail core-pure-imports.
import { readFile } from "fs/promises";
export const read = readFile;
