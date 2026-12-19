import { config } from '../config.js';
import { log } from '../log.js';
import { closeBrowser, errMsg, ToledoSession } from './session.js';

/**
 * Keeps one Toledo session per authenticated MCP user (not per MCP connection),
 * so a client reconnecting or opening a new chat does not force a new QR scan.
 * Sessions close after `IDLE_TIMEOUT_MINUTES` without a tool call.
 */
export class SessionManager {
  private sessions = new Map<string, ToledoSession>();
  private sweeper: NodeJS.Timeout;

  constructor() {
    this.sweeper = setInterval(() => void this.sweep(), 30_000);
    this.sweeper.unref();
  }

  /** Get (or create) the user's session and count this as activity. */
  forUser(userKey: string): ToledoSession {
    let s = this.sessions.get(userKey);
    if (!s || s.state === 'closed') {
      s = new ToledoSession(userKey);
      this.sessions.set(userKey, s);
    }
    s.touch();
    return s;
  }

  byLoginId(loginId: string): ToledoSession | undefined {
    for (const s of this.sessions.values()) if (s.loginId && s.loginId === loginId) return s;
    return undefined;
  }

  async close(userKey: string, reason: string, logout = false): Promise<boolean> {
    const s = this.sessions.get(userKey);
    if (!s || s.state === 'closed') return false;
    await s.close(reason, { logout });
    this.sessions.delete(userKey);
    return true;
  }

  async closeAll(): Promise<void> {
    clearInterval(this.sweeper);
    await Promise.all([...this.sessions.values()].map(s => s.close('server shutdown', { keepPersisted: true })));
    this.sessions.clear();
    await closeBrowser();
  }

  private async sweep(): Promise<void> {
    const now = Date.now();
    for (const [key, s] of this.sessions) {
      if (s.state === 'closed') {
        this.sessions.delete(key);
      } else if (now - s.lastActivity > config.idleTimeoutMs) {
        log.info(`[${key}] idle for ${Math.round((now - s.lastActivity) / 60_000)} min`);
        this.sessions.delete(key);
        await s.close('idle timeout').catch(err => log.warn(`close failed: ${errMsg(err)}`));
      }
    }
  }
}
