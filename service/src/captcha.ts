import type { GatewayConfig } from './config';

/**
 * CAPTCHA at registration (the only free action a stranger can take): pluggable so a
 * deployment can pick its provider; `none` for development and private gateways.
 */
export type CaptchaVerifier = {
  readonly provider: string;
  readonly required: boolean;
  verify(token: string | undefined, remoteIp: string): Promise<boolean>;
};

export function noneCaptcha(): CaptchaVerifier {
  return { provider: 'none', required: false, verify: () => Promise.resolve(true) };
}

type FetchLike = (
  input: string,
  init: { method: string; body: URLSearchParams }
) => Promise<{ json(): Promise<unknown> }>;

const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

function isSuccess(payload: unknown): boolean {
  return typeof payload === 'object' && payload !== null && 'success' in payload && payload.success === true;
}

export function turnstileCaptcha(secret: string, fetchLike: FetchLike = fetch): CaptchaVerifier {
  return {
    provider: 'turnstile',
    required: true,
    async verify(token, remoteIp) {
      if (!token) return false;
      const body = new URLSearchParams({ secret, response: token, remoteip: remoteIp });
      try {
        const res = await fetchLike(TURNSTILE_URL, { method: 'POST', body });
        return isSuccess(await res.json());
      } catch {
        return false;
      }
    }
  };
}

export function createCaptcha(cfg: GatewayConfig): CaptchaVerifier {
  if (cfg.captcha.provider === 'turnstile' && cfg.captcha.turnstileSecret) {
    return turnstileCaptcha(cfg.captcha.turnstileSecret);
  }
  return noneCaptcha();
}
