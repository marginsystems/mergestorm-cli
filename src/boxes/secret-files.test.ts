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

test("files that hold a login by convention look like secrets in every folder", () => {
  for (const name of [
    "prod.env", "config/test.env", "Staging.ENV", ".envrc", ".dev.vars", "worker/.dev.vars.staging",
    ".netrc", "_netrc", ".git-credentials", ".pypirc", ".pgpass", "nginx/.htpasswd", "credentials.json",
    "client_secret.json", "client_secret_123-abc.apps.googleusercontent.com.json",
    "service-account.json", "service_account.json", "serviceAccount.json", "serviceAccountKey.json", "gcp-service-account.json", "keys/firebase_service-account-key.json", "service_account_credentials.json",
    "terraform.tfstate", "infra/prod.tfstate", "terraform.tfstate.backup", "terraform.tfstate.1700000000.backup",
    ".aws/credentials", "home/.kube/config", ".docker/config.json",
  ]) {
    assert.equal(looksLikeSecretFile(name), true, name);
  }
});

test("examples and ordinary files with similar names do not look like secrets", () => {
  for (const name of [
    "example.env", "sample.env", "deploy/template.env", "defaults.env", "prod.env.example", ".envrc.sample", ".dev.vars.example", ".env.dist", "credentials.json.example", "terraform.tfstate.template",
    ".npmrc", ".yarnrc.yml", "env", "environment.ts", "credentials.ts", "my-credentials.json.ts", "service-accounts.json", "service-account.schema.json", "customerserviceaccount.json", "client_secret.ts",
    "main.tf", "prod.tfvars", "tfstate.ts", "secrets.yaml", "known_hosts",
    ".aws/config", "aws/credentials", "config", "kube/config", "config.json", "docker/config.json", ".docker/config.json/readme.md",
  ]) {
    assert.equal(looksLikeSecretFile(name), false, name);
  }
});
