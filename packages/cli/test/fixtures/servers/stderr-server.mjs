/**
 * A stdio server that never answers. It prints what a failing server prints on stderr, and exits.
 *
 * Its stderr carries a credential in three shapes the lock's own redaction recognises (a flag and
 * its value, a JSON log field, an issuer-formatted token), terminal escape sequences and a
 * right-to-left override, and one line far longer than anything worth putting in a reason.
 */
const lines = [
  "Error: authentication failed with arguments --api-key Zx9Qk2Lm8Np4Rt6Vw1Yb3Cd5Fg7Hj0Ks \u001b]0;PWNED\u0007\u009b2J\u202edetacol",
  JSON.stringify({ level: "error", apiKey: "plainsecretvalue123", msg: "cannot start" }),
  // Long, but inside the 2,000 bytes of stderr a connection keeps.
  `error: token ghp_0123456789abcdefghijABCDEFGHIJ012345 was refused, then ${"padding ".repeat(150)}`,
];
// Exits once the lines are written: a pipe is asynchronous on some platforms.
process.stderr.write(`${lines.join("\n")}\n`, () => process.exit(1));
