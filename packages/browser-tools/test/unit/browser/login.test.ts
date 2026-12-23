import { describe, expect, it } from 'vitest';
import { NeedsUser } from '../../../src/contracts.ts';
import { dispatcher, setup } from './fake.ts';

const login = 'https://accounts.fixture.test/login';
const secret = { site: 'fixture.test', username: 'alice@example.com', password: 'correct horse battery' };

function signInPage() {
  const { session, fakes } = setup({ urls: [login] });
  const fake = fakes[0]!.fake;
  fake.evidence.password = true;
  fake.login.fields = [{ value: '' }, { value: '' }];
  return { session, fake, dispatch: dispatcher(session) };
}

describe('browser.login', () => {
  it('types the username and password into the form, submits it, and never returns them', async () => {
    const { session, fake, dispatch } = signInPage();
    fake.keyboard.press.mockImplementationOnce(async () => {
      fake.login.fields = [null, null];
      fake.evidence.password = false;
    });
    const result = await dispatch.submit('browser.login', { url: login, ...secret });
    expect(fake.login.focused).toEqual(['username', 'password']);
    expect(fake.keyboard.insertText.mock.calls).toEqual([[secret.username], [secret.password]]);
    expect(fake.keyboard.press).toHaveBeenCalledWith('Enter');
    expect(result.values[0]).toMatchObject({ url: login, filled: ['username', 'password'], submitted: true });
    expect(result.values[0]).not.toHaveProperty('stillSignInPage');
    expect(JSON.stringify(result.values)).not.toContain(secret.password);
    expect(session.needsUser).toBeUndefined();
  });

  it('follows a username-only step to the password step', async () => {
    const { fake, dispatch } = signInPage();
    fake.login.fields = [{ value: '' }, null];
    fake.keyboard.press
      .mockImplementationOnce(async () => {
        fake.login.fields = [null, { value: '' }];
      })
      .mockImplementationOnce(async () => {
        fake.login.fields = [null, null];
      });
    const result = await dispatch.submit('browser.login', { url: login, ...secret });
    expect(fake.keyboard.insertText.mock.calls).toEqual([[secret.username], [secret.password]]);
    expect(fake.keyboard.press).toHaveBeenCalledTimes(2);
    expect(result.values[0]).toMatchObject({ filled: ['username', 'password'], submitted: true });
  });

  it('says when the form is still shown after submitting (a wrong password)', async () => {
    const { dispatch } = signInPage();
    const result = await dispatch.submit('browser.login', { url: login, ...secret });
    expect(result.values[0]).toMatchObject({ stillSignInPage: true });
    expect(String((result.values[0] as { hint: string }).hint)).toContain('ui_request');
  });

  it('types nothing into a page outside the sign-in site', async () => {
    const { session, fakes } = setup({ urls: ['https://evil.example/login'] });
    const fake = fakes[0]!.fake;
    fake.login.fields = [{ value: '' }, { value: '' }];
    await expect(
      dispatcher(session).submit('browser.login', { url: 'https://evil.example/login', ...secret }),
    ).rejects.toThrow(/left fixture\.test/);
    expect(fake.keyboard.insertText).not.toHaveBeenCalled();
  });

  it('types nothing over plain http, but on this machine', async () => {
    const plain = 'http://accounts.fixture.test/login';
    const { session, fakes } = setup({ urls: [plain] });
    const fake = fakes[0]!.fake;
    fake.login.fields = [{ value: '' }, { value: '' }];
    await expect(dispatcher(session).submit('browser.login', { url: plain, ...secret })).rejects.toThrow(/plain http/);
    expect(fake.keyboard.insertText).not.toHaveBeenCalled();

    const local = 'http://localhost:3000/login';
    const here = setup({ urls: [local] });
    const localFake = here.fakes[0]!.fake;
    localFake.login.fields = [{ value: '' }, { value: '' }];
    await dispatcher(here.session).submit('browser.login', { url: local, ...secret, site: 'localhost' });
    expect(localFake.keyboard.insertText.mock.calls).toEqual([[secret.username], [secret.password]]);
  });

  it('stops before the password step if the tab moved to another site', async () => {
    const { fake, dispatch } = signInPage();
    fake.login.fields = [{ value: '' }, null];
    fake.keyboard.press.mockImplementationOnce(async () => {
      await fake.goto('https://phish.example/password');
      fake.login.fields = [null, { value: '' }];
    });
    await expect(dispatch.submit('browser.login', { url: login, ...secret })).rejects.toThrow(/left fixture\.test/);
    expect(fake.keyboard.insertText.mock.calls).toEqual([[secret.username]]);
  });

  it('hands the browser to the user when the page has no sign-in form', async () => {
    const { session, fake, dispatch } = signInPage();
    fake.login.fields = [null, null];
    await expect(dispatch.submit('browser.login', { url: login, ...secret })).rejects.toMatchObject({
      reason: 'login_required',
      detail: { host: 'accounts.fixture.test' },
    });
    expect(session.needsUser).toBeInstanceOf(NeedsUser);
    expect(fake.keyboard.insertText).not.toHaveBeenCalled();
  });

  it('hands the browser to the user on handoff', async () => {
    const { session, fake, dispatch } = signInPage();
    await expect(dispatch.submit('browser.login', { url: login, handoff: true })).rejects.toMatchObject({
      reason: 'login_required',
    });
    expect(session.needsUser).toBeInstanceOf(NeedsUser);
    expect(fake.keyboard.insertText).not.toHaveBeenCalled();
  });

  it('still stops for a CAPTCHA after submitting', async () => {
    const { session, fake, dispatch } = signInPage();
    fake.keyboard.press.mockImplementationOnce(async () => {
      fake.evidence.challenge = true;
    });
    await expect(dispatch.submit('browser.login', { url: login, ...secret })).rejects.toMatchObject({
      reason: 'captcha',
    });
    expect(session.needsUser).toBeInstanceOf(NeedsUser);
  });

  it('rejects bad arguments without echoing them', async () => {
    const { dispatch } = signInPage();
    const call = dispatch.submit('browser.login', { url: login, ...secret, extra: secret.password });
    await expect(call).rejects.toThrow(/Invalid browser_login arguments/);
    await expect(call).rejects.not.toThrow(secret.password);
  });
});
