import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep, parse } from "node:path";
import { BoundedMap, BoundedSet } from "./runtime-primitives.ts";

const MAX_THREADS = 512;
const MAX_GRANTS_PER_THREAD = 256;
const MAX_PENDING_REQUESTS = 1024;

const SAFE_ENV_EXAMPLE = /^\.env\.(example|sample|template|dist)$/i;
const SENSITIVE_BASENAME =
  /^(\.env(\..+)?|.*\.env|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks|.*\.keystore|id_(rsa|dsa|ecdsa|ed25519).*|authorized_keys|known_hosts|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.htpasswd|shadow|master\.passwd|secrets?\.(json|ya?ml|toml|ini|txt|env)|credentials?\.(json|ya?ml|toml|ini|txt)|\.bashrc|\.zshrc|\.profile|\.bash_profile|\.zprofile|\.gitconfig|\.gitmodules|settings\.json|mcp\.json|AGENTS\.md|CLAUDE\.md|GEMINI\.md)$/i;
const SENSITIVE_SEGMENT =
  /^(\.ssh|\.aws|\.gnupg|\.kube|\.config|\.gemini|\.claude|\.codex|\.bb|\.bb-machines|\.local|\.docker|\.git|\.husky|node_modules|__pycache__)$/i;
const SENSITIVE_SUFFIX = /(\.docker\/config\.json|\.config\/gh\/hosts\.yml|\/\.github\/workflows(\/|$))$/i;
const SYSTEM_PREFIX = /^\/(etc|usr|bin|sbin|lib|lib64|var|boot|sys|proc|dev|opt|System|Library)(\/|$)/;
const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|mp3|mp4|mov|wav|pyc|pyo|so|dylib|dll|exe|wasm|db|sqlite3?|db-wal|db-shm)$/i;

function asRecord(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, "/");
}

function isSensitiveWritePath(filePath: string): boolean {
  const posix = toPosixPath(filePath);
  if (!posix || posix.includes("\0")) return true;
  if (/^(?:[a-z]:\/(?:windows|program files(?: \(x86\))?|programdata)(?:\/|$)|\/\/)/i.test(posix)) return true;
  const systemPath = process.platform === "darwin" ? posix.replace(/^\/private\//, "/") : posix;
  const macTemp = process.platform === "darwin" && systemPath.startsWith("/var/folders/");
  if (!macTemp && SYSTEM_PREFIX.test(systemPath)) return true;
  if (SENSITIVE_SUFFIX.test(posix) || /\/\.github\/workflows(\/|$)/i.test(posix)) return true;
  if (BINARY_EXT.test(posix)) return true;
  const segments = posix.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  if (segments.some(segment => SENSITIVE_SEGMENT.test(segment))) return true;
  const base = segments[segments.length - 1]!;
  if (SAFE_ENV_EXAMPLE.test(base)) return false;
  if (SENSITIVE_BASENAME.test(base)) return true;
  if (
    /(^|[._-])(secret|secrets|token|tokens|private[_-]?key|api[_-]?key|password)([._-]|$)/i.test(base) &&
    /\.(json|ya?ml|toml|ini|txt|cfg|conf)$/i.test(base)
  ) {
    return true;
  }
  return false;
}

/** Resolve inside the trusted cwd. Decline aliases and ambiguous or missing parents. */
function writeRoot(raw: string, cwd: string | undefined): string | null {
  if (!cwd || !isAbsolute(cwd) || !raw || raw !== raw.trim() || raw.includes("\0") ||
      raw.split(/[\\/]/).includes("..") || raw.startsWith("~")) return null;
  try {
    const workspace = realpathSync(cwd);
    if (workspace === parse(workspace).root) return null;
    const rel = relative(resolve(cwd), resolve(cwd, raw));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    const file = resolve(workspace, rel);
    if (isSensitiveWritePath(file) || (process.platform === "win32" &&
        rel.split(sep).some(part => /[:. ]$/.test(part) || part.includes(":")))) return null;
    if (realpathSync(dirname(file)) !== dirname(file)) return null;
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) return null;
    const parts = rel.split(sep);
    for (let i = parts.length - 2; i >= 0; i--) {
      if (/^\.?worktrees$/i.test(parts[i]!)) {
        if (i + 2 >= parts.length) return null;
        return resolve(workspace, ...parts.slice(0, i + 2));
      }
    }
    return workspace;
  } catch {
    return null;
  }
}

interface PendingGrantRequest {
  threadId: string;
  root: string;
}

export interface SessionGrantControllerOptions {
  replyToBridge: (line: string) => void;
  getThreadCwd: (threadId: string) => string | undefined;
  isBlockedApproval?: (message: unknown) => boolean;
}

export function createSessionGrantController(options: SessionGrantControllerOptions) {
  const grantsByThread = new BoundedMap<string, BoundedSet<string>>(MAX_THREADS);
  const pendingById = new BoundedMap<string | number, PendingGrantRequest | null>(MAX_PENDING_REQUESTS);

  /**
   * Inspects an outbound `interaction/request` from the ACP bridge:
   * - `"intercepted"`: already covered by a session grant; auto-replied `allow_once`.
   * - `"modified"`: enriched with `"allow_for_session"` (and `sessionGrant` for `file_change`).
   * - `"unchanged"`: left untouched (e.g. non-approval, blocked, sensitive, or already native).
   */
  function processOutboundMessage(message: unknown): "intercepted" | "modified" | "unchanged" {
    const msg = asRecord(message);
    if (msg?.jsonrpc !== "2.0" || msg.method !== "interaction/request") return "unchanged";
    const id = msg.id;
    if (typeof id !== "string" && typeof id !== "number") return "unchanged";
    const params = asRecord(msg.params);
    const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return "unchanged";
    if (options.isBlockedApproval?.(msg)) return "unchanged";

    const payload = asRecord(params?.payload);
    if (payload?.kind !== "approval" || !Array.isArray(payload.availableDecisions)) return "unchanged";
    const decisions = payload.availableDecisions as unknown[];
    if (!decisions.includes("allow_once")) return "unchanged";

    const subject = asRecord(payload.subject);
    if (subject?.kind !== "file_change" || typeof subject.writeScope !== "string" ||
        subject.sessionGrant != null || decisions.includes("allow_for_session")) return "unchanged";
    const root = writeRoot(subject.writeScope, options.getThreadCwd(threadId));
    if (!root) return "unchanged";

    if (grantsByThread.get(threadId)?.has(root)) {
      options.replyToBridge(JSON.stringify({ jsonrpc: "2.0", id, result: { decision: "allow_once", grantedPermissions: null } }));
      return "intercepted";
    }

    if (pendingById.size >= MAX_PENDING_REQUESTS || pendingById.has(id)) return "unchanged";
    decisions.splice(decisions.indexOf("allow_once") + 1, 0, "allow_for_session");
    subject.sessionGrant = { network: null, fileSystem: { read: [], write: [root] } };
    pendingById.set(id, { threadId, root });
    return "modified";
  }

  /**
   * Inspects an inbound JSON-RPC response from BB to an earlier `interaction/request`.
   * Returns a rewritten JSON line (`allow_for_session` -> `allow_once`) when intercepted,
   * or `null` when the original line should be forwarded unchanged.
   */
  function handleInboundResponse(parsed: unknown): string | null {
    const msg = asRecord(parsed);
    if (!msg || typeof msg.method === "string") return null;
    const id = msg.id;
    if (typeof id !== "string" && typeof id !== "number") return null;
    const pending = pendingById.get(id);
    if (pending === undefined) return null;
    pendingById.delete(id);

    if (pending === null) {
      return JSON.stringify({ ...msg, result: { decision: "deny", grantedPermissions: null } });
    }
    const result = asRecord(msg.result);
    if (!result) return null;
    if (result.decision === "allow_for_session") {
      const roots = grantsByThread.get(pending.threadId) ?? new BoundedSet<string>(MAX_GRANTS_PER_THREAD);
      roots.add(pending.root);
      grantsByThread.set(pending.threadId, roots);
      return JSON.stringify({
        ...msg,
        result: { decision: "allow_once", grantedPermissions: null },
      });
    }
    if (result.decision === "deny") {
      grantsByThread.get(pending.threadId)?.delete(pending.root);
    }
    return null;
  }

  function clearThread(threadId: string): void {
    grantsByThread.delete(threadId);
    for (const [id, pending] of [...pendingById]) {
      if (pending?.threadId === threadId) pendingById.set(id, null);
    }
  }

  function dispose(): void {
    grantsByThread.clear();
    pendingById.clear();
  }

  return {
    processOutboundMessage,
    handleInboundResponse,
    onThreadStop: clearThread,
    onThreadDiscard: clearThread,
    onSessionEnded: clearThread,
    dispose,
  };
}
