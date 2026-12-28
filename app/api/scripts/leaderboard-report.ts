/**
 * Fill candidate details from the master list into an exported leaderboard,
 * matched on username, and write a new .xlsx. Reads and writes files only; it
 * never touches the database.
 *
 * Usage:
 *   bun run report:leaderboard <leaderboard.csv|xlsx> [output.xlsx] [master.xlsx]
 */
import { resolve } from "node:path";
import * as XLSX from "xlsx";
import { readRows } from "./_lib.ts";

const REPORT_DIR = resolve(import.meta.dirname, "../../../report/csv");
const [input, output = `${REPORT_DIR}/leaderboard.details.xlsx`, master = `${REPORT_DIR}/candidates.master.list.xlsx`] =
  process.argv.slice(2);
if (!input) {
  console.error("usage: bun run report:leaderboard <leaderboard.csv|xlsx> [output.xlsx] [master.xlsx]");
  process.exit(1);
}

const book = XLSX.readFile(input, { raw: true });
// Displayed text, not readRows(): that helper turns Excel time cells into dates.
const board = XLSX.utils.sheet_to_json<Record<string, string>>(book.Sheets[book.SheetNames[0]], {
  raw: false,
  defval: "",
});
const candidates = readRows(master);

function requireColumns(file: string, row: object | undefined, columns: string[]): void {
  const missing = columns.filter((c) => !row || !(c in row));
  if (missing.length === 0) return;
  console.error(`${file}: no rows, or missing column(s): ${missing.join(", ")}. Nothing written.`);
  process.exit(1);
}
requireColumns(input, board[0], ["Rank", "Username", "Name", "Duration (sec)", "Score", "Started at", "Submitted at"]);
requireColumns(master, candidates[0], ["user name", "display name", "discipline", "grade", "place of posting"]);

const byUsername = new Map(candidates.map((c) => [c["user name"].toLowerCase(), c]));
/** Excel drops the leading zero of a time ("9:05:00"). */
const time = (t: string) => t && t.padStart(8, "0");
const unmatched: string[] = [];

const rows = board.map((b) => {
  const username = b["Username"].trim();
  const c = byUsername.get(username.toLowerCase());
  if (!c) unmatched.push(username);
  const seconds = b["Duration (sec)"];
  return {
    RANK: Number(b["Rank"]),
    "EIS NO": username,
    "NAME OF THE EXECUTIVE": c?.["display name"] || b["Name"],
    DISCIPLINE: c?.["discipline"] ?? "",
    GRADE: c?.["grade"] ?? "",
    "PLACE OF POSTING": c?.["place of posting"] ?? "",
    DURATION: seconds && new Date(Number(seconds) * 1000).toISOString().slice(11, 19),
    "DURATION SECONDS": seconds && Number(seconds),
    SCORE: Number(b["Score"]),
    "STARTED AT": time(b["Started at"]),
    "SUBMITTED AT": time(b["Submitted at"]),
  };
});

const sheet = XLSX.utils.json_to_sheet(rows);
sheet["!cols"] = [6, 12, 34, 26, 8, 20, 11, 18, 8, 12, 14].map((wch) => ({ wch }));
const out = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(out, sheet, "leaderboard");
XLSX.writeFile(out, output);

console.log(`Wrote ${rows.length} row(s) to ${resolve(output)}`);
if (unmatched.length > 0) {
  console.warn(`Not in the master list, details left blank (${unmatched.length}): ${unmatched.join(", ")}`);
}
