import { SocksProxyAgent } from 'socks-proxy-agent';
import { readEnvFile } from './env.js';
import { log } from './log.js';

// null = not yet computed; undefined = computed, no proxy configured.
let cached: SocksProxyAgent | undefined | null = null;

/**
 * SOCKS5 proxy agent for all WhatsApp egress, from WA_PROXY_URL (.env or env).
 * Baileys uses WebSockets, so HTTPS_PROXY/ALL_PROXY are ignored — the agent
 * must be passed explicitly as both `agent` and `fetchAgent` on makeWASocket.
 * Returns undefined when unset, so Baileys falls back to a direct connection.
 */
export function getWaProxyAgent(): SocksProxyAgent | undefined {
  if (cached !== null) return cached ?? undefined;
  const url = readEnvFile(['WA_PROXY_URL']).WA_PROXY_URL || process.env.WA_PROXY_URL;
  if (!url) {
    log.warn('WA_PROXY_URL not set — WhatsApp would connect over the datacenter IP');
    cached = undefined;
    return undefined;
  }
  cached = new SocksProxyAgent(url);
  try {
    log.info('WhatsApp routing through SOCKS proxy', { host: new URL(url).host });
  } catch {
    log.info('WhatsApp routing through SOCKS proxy');
  }
  return cached;
}
