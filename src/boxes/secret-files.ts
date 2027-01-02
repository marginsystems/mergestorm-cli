const EXAMPLE = /\.(example|sample|template|dist|defaults)$|^(example|sample|template|defaults)\.env$/;
const ENV_FILE = /^\.env(\..+)?$|.\.env$|^\.envrc$|^\.dev\.vars(\..+)?$/;
const PRIVATE_KEY_FILE = /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$|\.(pem|key|p8|p12|pfx|ppk|jks|keystore)$/;
const LOGIN_FILE = /^(\.netrc|_netrc|\.git-credentials|\.pypirc|\.pgpass|\.htpasswd|credentials\.json|client_secret.*\.json)$/;
const SERVICE_ACCOUNT_KEY = /(^|[-_.])service[-_]?account([-_]?(key|credentials))?\.json$/;
const TERRAFORM_STATE = /\.tfstate(\.(\d+\.)?backup)?$/;
const SECRET_NAMES = [ENV_FILE, PRIVATE_KEY_FILE, LOGIN_FILE, SERVICE_ACCOUNT_KEY, TERRAFORM_STATE];
const LOGIN_PATH = /(^|\/)(\.aws\/credentials|\.kube\/config|\.docker\/config\.json)$/;

export function looksLikeSecretFile(filePath: string): boolean {
  const lowerPath = filePath.toLowerCase();
  const name = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
  if (EXAMPLE.test(name)) return false;
  return SECRET_NAMES.some((pattern) => pattern.test(name)) || LOGIN_PATH.test(lowerPath);
}
