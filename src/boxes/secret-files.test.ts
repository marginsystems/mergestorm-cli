import assert from "node:assert/strict";
import { test } from "node:test";
import { looksLikeSecretFile } from "./secret-files.js";

test("env files and private keys look like secrets, examples do not", () => {
  for (const name of [".env", "api/.env", ".env.local", ".ENV", ".env.production.local", "id_rsa", "ssh/id_ed25519", "tls/server.key", "AuthKey.p8", "cert.pem", "a.pfx"]) {
    assert.equal(looksLikeSecretFile(name), true, name);
  }
  for (const name of [".env.example", "api/.env.sample", ".env.local.example", ".env.template", "env.ts", ".environment", "id_rsa.pub", "keys.ts", "monkey", ".env/readme.txt"]) {
    assert.equal(looksLikeSecretFile(name), false, name);
  }
});
