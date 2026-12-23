import { describe, expect, it } from 'vitest';
import { ChatGptAuthError, jwtClaims, refreshTokens, savedTokens, tokensFrom } from '../src/auth/tokens.ts';
import { codexBackend } from '../src/backend.ts';
import { fakeFetch, idToken, json, jwt, tokens } from './helpers.ts';

describe('jwtClaims', () => {
  it('reads a payload and refuses anything else', () => {
    expect(jwtClaims(jwt({ a: 1 }))).toEqual({ a: 1 });
    expect(jwtClaims('not-a-jwt')).toBeUndefined();
    expect(jwtClaims('a.!!!.c')).toBeUndefined();
    expect(jwtClaims(undefined)).toBeUndefined();
  });
});

describe('tokensFrom', () => {
  it('takes the account, email and plan from the ID token', () => {
    const result = tokensFrom(
      { access_token: 'a', refresh_token: 'r', id_token: idToken('acct-9'), expires_in: 3600 },
      1000,
    );
    expect(result).toMatchObject({
      accessToken: 'a',
      refreshToken: 'r',
      accountId: 'acct-9',
      email: 'user@example.com',
      planType: 'plus',
      expiresAt: 1000 + 3_600_000,
    });
  });

  it('falls back to a top-level claim, then the first organization', () => {
    expect(tokensFrom({ access_token: jwt({ chatgpt_account_id: 'top' }), refresh_token: 'r' }, 0).accountId).toBe(
      'top',
    );
    expect(
      tokensFrom({ access_token: 'a', refresh_token: 'r', id_token: jwt({ organizations: [{ id: 'org-1' }] }) }, 0)
        .accountId,
    ).toBe('org-1');
  });

  it("uses the access token's exp when there is no expires_in", () => {
    expect(
      tokensFrom({ access_token: jwt({ exp: 50, chatgpt_account_id: 'x' }), refresh_token: 'r' }, 0).expiresAt,
    ).toBe(50_000);
  });

  it('keeps what a refresh leaves out', () => {
    const previous = tokens({ idToken: idToken() });
    const result = tokensFrom({ access_token: 'new' }, 0, previous);
    expect(result).toMatchObject({
      accessToken: 'new',
      refreshToken: 'refresh-1',
      accountId: 'acct-1',
      planType: 'plus',
    });
  });

  it('refuses an answer without tokens or an account', () => {
    expect(() => tokensFrom({ refresh_token: 'r' }, 0)).toThrow(ChatGptAuthError);
    expect(() => tokensFrom({ access_token: 'a', refresh_token: 'r' }, 0)).toThrowError(/no-account/);
  });
});

describe('savedTokens', () => {
  it('reads back what was saved and refuses a broken file', () => {
    const saved = tokens();
    expect(savedTokens(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(savedTokens({ ...saved, expiresAt: 'soon' })).toBeUndefined();
    expect(savedTokens({ ...saved, accountId: undefined })).toBeUndefined();
    expect(savedTokens(null)).toBeUndefined();
  });
});

describe('refreshTokens', () => {
  it('posts the refresh token as a form to the token endpoint', async () => {
    const fake = fakeFetch(() => json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 60 }));
    const result = await refreshTokens(codexBackend, tokens(), fake.fetch, () => 0);
    expect(result).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2', accountId: 'acct-1' });
    const [call] = fake.calls;
    expect(call?.url).toBe('https://auth.openai.com/oauth/token');
    expect(call?.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(call?.body))).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: codexBackend.clientId,
    });
  });

  it("is 'expired' when the server refuses, without quoting its description", async () => {
    const fake = fakeFetch(() => json(400, { error: 'invalid_grant', error_description: 'token refresh-1 reused' }));
    const error = await refreshTokens(codexBackend, tokens(), fake.fetch, () => 0).catch(e => e);
    expect(error).toBeInstanceOf(ChatGptAuthError);
    expect(error.code).toBe('expired');
    expect(error.message).toContain('invalid_grant');
    expect(error.message).not.toContain('refresh-1');
  });

  it("is 'network' when OpenAI cannot be reached", async () => {
    const fake = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    await expect(refreshTokens(codexBackend, tokens(), fake.fetch, () => 0)).rejects.toMatchObject({ code: 'network' });
  });
});
