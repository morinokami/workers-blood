// A certificate for localhost that workerd trusts. Import this before `harness.js`: Miniflare reads the variable when
// it loads.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const folder = mkdtempSync(path.join(tmpdir(), "workers-blood-"));
process.on("exit", () => rmSync(folder, { recursive: true }));

const keyFile = path.join(folder, "key.pem");
const certFile = path.join(folder, "cert.pem");
// The `openssl` of macOS describes the curve by its numbers unless it is told to name it, and workerd wants the name.
const curve = ["-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve"];
const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
// On macOS, workerd only trusts a server when its certificate says that it is for one.
const purpose = ["-addext", "extendedKeyUsage=serverAuth"];
const files = ["-keyout", keyFile, "-out", certFile];
const args = [
  "req",
  "-x509",
  "-newkey",
  "ec",
  ...curve,
  "-nodes",
  "-days",
  "1",
  ...subject,
  ...purpose,
  ...files,
];
execFileSync("openssl", args, { stdio: "ignore" });
process.env.NODE_EXTRA_CA_CERTS = certFile;

export const certificate = { key: readFileSync(keyFile), cert: readFileSync(certFile) };
