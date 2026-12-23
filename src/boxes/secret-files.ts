const ENV_EXAMPLE = /^\.env(\..+)?\.(example|sample|template|dist|defaults)$/;
const ENV_FILE = /^\.env(\..+)?$/;
const PRIVATE_KEY_FILE = /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$|\.(pem|key|p8|p12|pfx|ppk|jks|keystore)$/;

export function looksLikeSecretFile(filePath: string): boolean {
  const name = filePath.slice(filePath.lastIndexOf("/") + 1).toLowerCase();
  if (ENV_EXAMPLE.test(name)) return false;
  return ENV_FILE.test(name) || PRIVATE_KEY_FILE.test(name);
}
