/**
 * argon2-bench.ts — how many candidate logins per second this machine can verify.
 *
 * /auth/login runs Bun.password.verify (argon2id, Bun defaults m=64 MiB, t=2)
 * whenever the exam has passwordRequired on. It is by far the most expensive
 * request the API serves, so it sets the minimum login window for N candidates.
 * Run it ON the instance type you plan to use:
 *
 *   docker run --rm -v "$PWD/tests/load:/b" oven/bun:1-slim bun /b/argon2-bench.ts
 *   bun tests/load/argon2-bench.ts
 *
 * Prints CPU-ms per verify and the verify rate at 1, cores, and 4x cores in flight.
 */

const cores = navigator.hardwareConcurrency;
const hash = await Bun.password.hash("wclrbu2026");
console.log(`hash params: ${hash.split("$")[3]}  cores: ${cores}`);
await Bun.password.verify("wclrbu2026", hash); // warm-up

for (const n of [1, cores, cores * 4]) {
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  await Promise.all(Array.from({ length: n }, () => Bun.password.verify("wclrbu2026", hash)));
  const wallMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  console.log(
    `in flight ${String(n).padStart(3)}: ${(cpuMs / n).toFixed(1)} CPU-ms/verify, ` +
      `${((n / wallMs) * 1000).toFixed(1)} verifies/s, ` +
      `${(cpuMs / wallMs).toFixed(2)} cores busy (${((cpuMs / wallMs / cores) * 100).toFixed(0)}% of machine)`,
  );
}
