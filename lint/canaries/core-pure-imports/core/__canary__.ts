// Known-bad: pure code importing a driver. Must fail core-pure-imports.
import postgres from "postgres";
export const sql = postgres();
