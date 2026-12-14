/**
 * No test may reach osv.dev. `check` and `review` look up advisories by default, so a test that
 * pins an npm or PyPI release through a stubbed or local registry would otherwise ask the real
 * service: slow, flaky, and a third party told what the suite runs. A request there is refused as
 * though the network were down (which the lookup reports as "not checked"), and fails the file.
 * Tests of the lookup itself hand it a fetch of their own.
 */
import { afterAll } from "vitest";

const reached: string[] = [];
const real = globalThis.fetch;

globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (/^https?:\/\/([^/]*\.)?osv\.dev(?:[:/]|$)/i.test(url)) {
    reached.push(url);
    throw new TypeError("fetch failed", { cause: { code: "TEST_REFUSED_OSV" } });
  }
  return real(input, init);
}) as typeof fetch;

afterAll(() => {
  if (reached.length > 0) throw new Error(`a test reached osv.dev, which no test may: ${[...new Set(reached)].join(", ")}`);
});
