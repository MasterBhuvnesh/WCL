"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Download } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Pager } from "@/components/ui/pager";
import { Tray, TrayInner, TrayLabel, TrayStrip } from "@/components/ui/tray";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { adminWsUrl, apiFetch, API_BASE, DEFAULT_EXAM_ID, getToken } from "@/lib/api";

interface Entry {
  rank: number;
  participantId: string;
  username: string;
  displayName: string | null;
  durationSeconds: number | null;
  score: number;
  startedAt: string | null;
  submittedAt: string | null;
}
interface Board {
  examId: string;
  total: number;
  entries: Entry[];
}

const PAGE = 50;

function fmt(iso: string | null): string {
  if (!iso) return "-";
  return new Date(iso).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** HH:MM:SS */
function duration(seconds: number | null): string {
  return seconds === null ? "-" : new Date(seconds * 1000).toISOString().slice(11, 19);
}

export default function LeaderboardPage() {
  const [examId, setExamId] = useState(DEFAULT_EXAM_ID);
  const [offset, setOffset] = useState(0);
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [q, setQ] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<Board>(
        `/admin/leaderboard?examId=${encodeURIComponent(examId)}&limit=${PAGE}&offset=${offset}`,
      );
      setBoard(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load leaderboard");
    }
  }, [examId, offset]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- setState happens only after await (data fetch); the sync path sets no state
    void load();
  }, [load]);

  // Live updates: the API publishes wcl:leaderboard:{examId} on every score
  // change. Refetch the current page at most once a second: at the deadline
  // hundreds arrive together. ponytail: full refetch, not a client-side merge/re-sort.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ws = new WebSocket(adminWsUrl());
    ws.onopen = () => setLive(true);
    ws.onclose = () => setLive(false);
    ws.onmessage = (ev) => {
      try {
        const frame = JSON.parse(ev.data) as { channel?: string };
        if (frame.channel === `wcl:leaderboard:${examId}`) {
          timer ??= setTimeout(() => {
            timer = undefined;
            void loadRef.current();
          }, 1000);
        }
      } catch {
        // Ignore malformed frames.
      }
    };
    return () => {
      clearTimeout(timer);
      ws.close();
    };
  }, [examId]);

  async function exportCsv() {
    try {
      const res = await fetch(
        `${API_BASE}/admin/export/leaderboard.csv?examId=${encodeURIComponent(examId)}`,
        { headers: { authorization: `Bearer ${getToken() ?? ""}` } },
      );
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `leaderboard-${examId}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Export failed");
    }
  }

  const needle = q.trim().toLowerCase();
  const shownEntries = (board?.entries ?? []).filter(
    (e) =>
      !needle ||
      e.username.toLowerCase().includes(needle) ||
      (e.displayName ?? "").toLowerCase().includes(needle),
  );

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6 sm:py-10">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Leaderboard</h1>
          <p className="text-muted-foreground text-sm">Ranked by score, then least time taken · {board?.total ?? 0} ranked</p>
        </div>
        <div className="flex items-end gap-3">
          {(board?.total ?? 0) > 0 && (
            <Button variant="outline" size="sm" onClick={exportCsv}>
              <Download /> Export CSV
            </Button>
          )}
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">Exam ID</span>
            <Input value={examId} onChange={(e) => { setOffset(0); setExamId(e.target.value); }} className="w-44" />
          </label>
        </div>
      </header>

      {error && <p className="text-destructive text-sm">{error}</p>}

      <Tray>
        <TrayStrip className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
          <TrayLabel>Standings</TrayLabel>
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search this page…"
              className="h-7 w-full min-w-0 flex-1 sm:w-48 sm:flex-none"
            />
            <Badge variant={live ? "secondary" : "outline"}>
              <span className={`size-1.5 rounded-full ${live ? "bg-emerald-500" : "bg-muted-foreground"}`} />
              {live ? "Live" : "Offline"}
            </Badge>
          </div>
        </TrayStrip>
        <TrayInner className="overflow-hidden p-0">
        {shownEntries.length > 0 ? (
          <>
          <div className="hidden lg:block">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-16 text-right">Rank</TableHead>
                <TableHead>Username</TableHead>
                <TableHead>Name</TableHead>
                <TableHead className="text-right">Duration</TableHead>
                <TableHead className="text-right">Duration (sec)</TableHead>
                <TableHead className="text-right">Score</TableHead>
                <TableHead>Started at</TableHead>
                <TableHead>Submitted at</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shownEntries.map((e) => (
                <TableRow key={e.participantId}>
                  <TableCell className="text-right font-medium tabular-nums">{e.rank}</TableCell>
                  <TableCell className="font-medium">{e.username}</TableCell>
                  <TableCell className="text-muted-foreground">{e.displayName ?? "-"}</TableCell>
                  <TableCell className="text-right tabular-nums">{duration(e.durationSeconds)}</TableCell>
                  <TableCell className="text-right tabular-nums">{e.durationSeconds ?? "-"}</TableCell>
                  <TableCell className="text-right font-medium tabular-nums">{e.score}</TableCell>
                  <TableCell className="text-muted-foreground tabular-nums">{fmt(e.startedAt)}</TableCell>
                  <TableCell className="text-muted-foreground tabular-nums">{fmt(e.submittedAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          </div>
          <div className="flex flex-col gap-2 p-3 lg:hidden">
            {shownEntries.map((e) => (
              <div key={e.participantId} className="flex items-center justify-between gap-3 rounded-xl border border-border p-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="font-medium tabular-nums">{e.rank}</span>
                  <div className="min-w-0">
                    <p className="truncate font-medium">{e.username}</p>
                    <p className="text-muted-foreground truncate text-sm">{e.displayName ?? "-"}</p>
                    <p className="text-muted-foreground text-sm tabular-nums">
                      {duration(e.durationSeconds)} ({e.durationSeconds ?? "-"} sec)
                    </p>
                    <p className="text-muted-foreground text-xs tabular-nums">
                      {fmt(e.startedAt)} to {fmt(e.submittedAt)}
                    </p>
                  </div>
                </div>
                <span className="font-medium tabular-nums">{e.score}</span>
              </div>
            ))}
          </div>
          </>
        ) : (
          <p className="text-muted-foreground px-6 py-16 text-center text-sm">
            {board && board.entries.length > 0 ? "No entries match the search on this page." : "No ranked results yet."}
          </p>
        )}
        </TrayInner>
        <TrayStrip className="flex items-center justify-between">
          <Pager offset={offset} total={board?.total ?? 0} page={PAGE} onOffset={setOffset} />
        </TrayStrip>
      </Tray>
    </main>
  );
}
