import type { RemoteAccessMode, RemoteAccessState } from '@mose/protocol';
import { Check, Copy, ExternalLink, Monitor, Smartphone, X } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { encode } from 'uqr';
import { Button, buttonVariants } from '@/components/ui/button';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { useSettings, useSettingsAction } from '@/hooks/use-settings.ts';
import { describeClient, listSessions, revokeSession, type SignedInSession } from '@/lib/auth.ts';
import { copyText } from '@/lib/clipboard.ts';
import { useAppState, useServices, useSituation } from '@/lib/connection/context.ts';
import { intlLocale, t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { Row, SettingsCard, SettingsHeading, SettingsPending } from './shared.tsx';

/** Copies text and shows "Copied" for two seconds; a failure is a failure toast. */
export function useCopy() {
  const { session } = useServices();
  const [copied, setCopied] = useState(false);
  const copy = async (text: string | null) => {
    if (!text) return;
    try {
      await copyText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      session.fail(t('Could not write to clipboard'));
    }
  };
  return [copied, copy] as const;
}

/** A QR code for a phone camera: dark modules on white in either theme. */
function QrCode({ text, label }: { text: string; label: string }) {
  const { size, data } = encode(text, { border: 2 });
  let path = '';
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (data[y]![x]) path += `M${x} ${y}h1v1h-1z`;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-40 shrink-0 rounded-lg bg-white"
    >
      <path d={path} className="fill-black" />
    </svg>
  );
}

/** A link beside its QR code: what it is for, the address, a copy button and any other buttons. */
function QrLink({
  link,
  qrLabel,
  intro,
  copyLabel,
  children,
}: {
  link: string;
  qrLabel: string;
  intro: string;
  copyLabel: string;
  children?: ReactNode;
}) {
  const [copied, copy] = useCopy();
  return (
    <div className="flex flex-wrap items-center gap-4 border-foreground/8 border-t py-3">
      <QrCode text={link} label={qrLabel} />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="text-caption-1 text-muted-foreground">{intro}</div>
        <div className="break-all font-mono text-subheadline">{link}</div>
        <div className="flex flex-wrap gap-2">
          {children}
          <Button variant="outline" size="sm" className="rounded-full" onClick={() => void copy(link)}>
            {copied ? <Check /> : <Copy />}
            {copied ? t('Copied') : copyLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** An address as host:port for a short list; one that does not parse (it comes from the host) stays as it is. */
export function addressHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** The LAN addresses under the switch once the host listens on them: the first with a QR code, the others listed. */
function LanLinks({ urls }: { urls: readonly string[] }) {
  const [first, ...others] = urls;
  if (!first)
    return (
      <div className="pb-2 text-caption-1 text-muted-foreground">
        {t('No network address found. Check that this computer is on Wi-Fi or Ethernet.')}
      </div>
    );
  return (
    <QrLink
      link={first}
      qrLabel={t('QR code for the LAN link')}
      intro={t('Scan it with a phone camera, or open this address on another device:')}
      copyLabel={t('Copy LAN link')}
    >
      {others.length > 0 && (
        <div className="w-full text-caption-1 text-muted-foreground">
          {t('Other addresses: {list}', { list: others.map(addressHost).join(', ') })}
        </div>
      )}
    </QrLink>
  );
}

/**
 * LAN access: the host also listens on this computer's network addresses. The QR code is the plain address (a phone
 * then signs in with the username and password); turning it off signs LAN pages out. In Docker, compose.yaml decides
 * it and the switch only shows which way. One line under the label: the note, or why turning it on failed.
 */
function LanAccess() {
  const { session } = useServices();
  const settings = useAppState(state => state.settings.state);
  const act = useSettingsAction();
  const offline = useSituation().blocked.actions;
  if (!settings) return null;
  const lan = settings.lan;
  const fixed = lan?.fixed === true;
  const on = fixed ? lan.listening : settings.lanAccess === true;
  const note = lan?.error ? (
    <span className="text-destructive">{lan.error}</span>
  ) : fixed ? (
    t('Set when the host starts: pnpm host:docker --lan. Use a trusted network.')
  ) : (
    `${t('Devices on the same network can open this page. Not encrypted, so use a trusted network.')} ${t('If Windows asks, allow private networks.')}`
  );
  return (
    <>
      <Row label={t('Allow LAN access')} htmlFor="settings-lan" note={note}>
        <Switch
          id="settings-lan"
          checked={on}
          disabled={offline || fixed}
          onCheckedChange={next => act(session.domains.settings.set({ lanAccess: next }))}
        />
      </Row>
      {on && !fixed && !lan?.listening && !lan?.error && (
        <div className="pb-2 text-caption-1 text-muted-foreground">{t('Turning on…')}</div>
      )}
      {lan?.listening && <LanLinks urls={lan.urls} />}
    </>
  );
}

/** An https link from the host, or null: nothing else becomes a link on this page. */
const httpsOnly = (url: string | undefined) => {
  try {
    return url && new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
};

/** Opens an https link from the host in a new tab, as a small outline button. */
function LinkButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'rounded-full')}
    >
      {children}
      <ExternalLink />
    </a>
  );
}

/**
 * The page's public HTTPS address from MOSE_PUBLIC_URL on the host, read-only: the host's environment sets it. Shown
 * with a QR code like the LAN link; absent, nothing is shown. An address from Remote access shows there instead.
 */
function PublicAddress() {
  const settings = useAppState(state => state.settings.state);
  const link = settings?.publicUrl;
  if (!link || settings.publicUrlFrom === 'runtime') return null;
  return (
    <>
      <Row
        label={t('Public address')}
        note={t('Anyone on the internet can open this page; only your password protects it. Set by MOSE_PUBLIC_URL.')}
      />
      <QrLink
        link={link}
        qrLabel={t('QR code for the public address')}
        intro={t('Scan it with a phone camera, or open this address on another device:')}
        copyLabel={t('Copy public link')}
      />
    </>
  );
}

/** One line under the Remote access switch: what is happening now, or why it cannot be used. */
export function remoteAccessNote(remote: RemoteAccessState): { text: string; bad?: boolean } {
  if (remote.unavailable) return { text: remote.unavailable };
  if (remote.state === 'error') return { text: remote.error ?? t('Tailscale ran into a problem'), bad: true };
  if (remote.busy && remote.state !== 'connected') return { text: t('Working…') };
  switch (remote.state) {
    case 'off':
      return { text: t('Open mose from anywhere through Tailscale, at an HTTPS address of its own.') };
    case 'starting':
      return { text: t('Starting Tailscale…') };
    case 'needs-login':
      return remote.error
        ? { text: remote.error, bad: true }
        : { text: t('Sign in to Tailscale to add mose to your tailnet.') };
    case 'connected':
      return { text: t('On your tailnet as {name}.', { name: remote.dnsName ?? 'mose' }) };
  }
}

const shareChoices: { mode: RemoteAccessMode; label: string; note: string }[] = [
  {
    mode: 'serve',
    label: t('Only my devices'),
    note: t('Devices signed in to your tailnet. On a phone, install the Tailscale app and sign in there too.'),
  },
  {
    mode: 'funnel',
    label: t('Anyone with the link'),
    note: `${t('Anyone on the internet can reach the page; only your password protects it and everything the agent can do.')} ${t('Pick a strong one.')}`,
  },
];

/** Who may open the page once signed in: only the user's devices (Serve, recommended) or anyone with the link. */
function ShareChoice({
  remote,
  locked,
  share,
}: {
  remote: RemoteAccessState;
  locked: boolean;
  share(mode: RemoteAccessMode): void;
}) {
  return (
    <RadioGroup
      aria-label={t('Who can open mose')}
      value={remote.mode ?? ''}
      onValueChange={value => share(value as RemoteAccessMode)}
      disabled={locked}
      className="gap-0 border-foreground/8 border-t"
    >
      {shareChoices.map(choice => (
        <Row
          key={choice.mode}
          label={
            choice.mode === 'serve' ? (
              <span>
                {choice.label}
                <span className="text-muted-foreground">{` · ${t('Recommended')}`}</span>
              </span>
            ) : (
              choice.label
            )
          }
          note={
            choice.mode === 'funnel' && remote.mode === 'funnel' ? (
              <span className="text-destructive">{choice.note}</span>
            ) : (
              choice.note
            )
          }
        >
          <RadioGroupItem value={choice.mode} aria-label={choice.label} />
        </Row>
      ))}
    </RadioGroup>
  );
}

/** Connected to the tailnet: who may open the page, why sharing failed, the address, and signing out of Tailscale. */
function Connected({
  remote,
  locked,
  share,
  signOut,
}: {
  remote: RemoteAccessState;
  locked: boolean;
  share(mode: RemoteAccessMode): void;
  signOut(): void;
}) {
  const adminUrl = httpsOnly(remote.adminUrl);
  const url = httpsOnly(remote.url);
  return (
    <>
      <ShareChoice remote={remote} locked={locked} share={share} />
      {!remote.mode && (
        <div className="pb-2 text-caption-1 text-muted-foreground">
          {t('Choose who can open mose to get its address.')}
        </div>
      )}
      {remote.mode && remote.error && (
        <div className="space-y-2 border-foreground/8 border-t py-3">
          <div className="text-caption-1 text-destructive">{remote.error}</div>
          <div className="flex flex-wrap gap-2">
            {adminUrl && <LinkButton href={adminUrl}>{t('Open Tailscale admin console')}</LinkButton>}
            <Button
              variant="outline"
              size="sm"
              className="rounded-full"
              disabled={locked}
              onClick={() => remote.mode && share(remote.mode)}
            >
              {t('Try again')}
            </Button>
          </div>
        </div>
      )}
      {url && (
        <QrLink
          link={url}
          qrLabel={t('QR code for the remote address')}
          intro={
            remote.mode === 'funnel'
              ? t('Scan it with a phone camera, or open this address anywhere:')
              : t('Scan it on a device signed in to your tailnet, or open this address there:')
          }
          copyLabel={t('Copy link')}
        />
      )}
      <Row
        label={t('Tailscale account')}
        note={t('Signing out removes mose from your tailnet; turning it on again starts as a new machine.')}
      >
        <Button variant="outline" size="sm" className="rounded-full" disabled={locked} onClick={signOut}>
          {t('Sign out')}
        </Button>
      </Row>
    </>
  );
}

/**
 * Remote access through the Tailscale sidecar on the host: off by default; on, it shows Tailscale's sign-in link with
 * a QR code, then who may open the page. With MOSE_PUBLIC_URL set the host says why it is off.
 */
export function RemoteAccessSettings() {
  const { session } = useServices();
  const remote = useAppState(state => state.settings.state?.remoteAccess);
  const act = useSettingsAction();
  const offline = useSituation().blocked.actions;
  if (!remote) return null;
  const settings = session.domains.settings;
  const on = remote.state !== 'off';
  const locked = offline || remote.busy === true || remote.unavailable !== undefined;
  const note = remoteAccessNote(remote);
  const loginUrl = remote.state === 'needs-login' ? httpsOnly(remote.loginUrl) : null;
  const adminUrl = httpsOnly(remote.adminUrl);
  return (
    <>
      <SettingsHeading>{t('Remote access')}</SettingsHeading>
      <SettingsCard className="py-1.5">
        <Row
          label={t('Remote access with Tailscale')}
          htmlFor="settings-remote-access"
          note={note.bad ? <span className="text-destructive">{note.text}</span> : note.text}
        >
          {remote.busy && <Spinner className="size-4 text-muted-foreground" />}
          <Switch
            id="settings-remote-access"
            checked={on}
            disabled={locked}
            onCheckedChange={next => act(settings.remoteAccess(next ? 'remoteAccess.turnOn' : 'remoteAccess.turnOff'))}
          />
        </Row>
        {loginUrl && (
          <QrLink
            link={loginUrl}
            qrLabel={t('QR code for the Tailscale sign-in link')}
            intro={t('Scan it with a phone camera, or open the link here, and sign in to Tailscale:')}
            copyLabel={t('Copy sign-in link')}
          >
            <LinkButton href={loginUrl}>{t('Open sign-in page')}</LinkButton>
          </QrLink>
        )}
        {remote.state === 'needs-login' && adminUrl && (
          <div className="flex flex-wrap gap-2 border-foreground/8 border-t py-3">
            <LinkButton href={adminUrl}>{t('Open Tailscale admin console')}</LinkButton>
          </div>
        )}
        {remote.state === 'connected' && (
          <Connected
            remote={remote}
            locked={locked}
            share={mode => act(settings.shareRemoteAccess(mode))}
            signOut={() => act(settings.remoteAccess('remoteAccess.signOut'))}
          />
        )}
      </SettingsCard>
    </>
  );
}

/** The signed-in browsers and apps (GET /api/auth/sessions) and a refresh; null until they load, or if they cannot. */
function useSignedIn() {
  const [sessions, setSessions] = useState<SignedInSession[] | null>(null);
  const refresh = useCallback(() => {
    listSessions().then(
      list => setSessions(list.sessions),
      () => setSessions(null),
    );
  }, []);
  useEffect(refresh, [refresh]);
  return [sessions, refresh] as const;
}

/** The phone app, or a browser on a phone. */
const isPhone = (session: SignedInSession) => /iPhone|iPad|Android/.test(session.userAgent ?? '');

/** Signed-in browsers and apps, most recently used first; any but this one can be signed out here. */
export function SessionList({ sessions, onChange }: { sessions: SignedInSession[]; onChange(): void }) {
  const { session: app } = useServices();
  const offline = useSituation().blocked.actions;
  const [busy, setBusy] = useState<string | null>(null);
  const when = (at: string) => new Date(at).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });
  const signOut = async (id: string) => {
    setBusy(id);
    try {
      await revokeSession(id);
    } catch (error) {
      app.fail(error instanceof Error ? error.message : t('Could not sign it out'));
    }
    setBusy(null);
    onChange();
  };
  return (
    <>
      {sessions.map(session => (
        <Row
          key={session.id}
          icon={isPhone(session) ? <Smartphone /> : <Monitor />}
          label={
            <span>
              {describeClient(session)}
              {session.current && <span className="text-muted-foreground">{` · ${t('This browser')}`}</span>}
            </span>
          }
          note={t('Last active {time}', { time: when(session.lastSeenAt) })}
        >
          {!session.current && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground hover:text-destructive"
              aria-label={t('Sign out {device}', { device: describeClient(session) })}
              title={t('Sign out')}
              disabled={offline || busy === session.id}
              onClick={() => void signOut(session.id)}
            >
              <X />
            </Button>
          )}
        </Row>
      ))}
    </>
  );
}

/**
 * The browsers and apps signed in to this page, then how other devices reach it: LAN access, which decides who can
 * reach the sign-in page, the public address when MOSE_PUBLIC_URL sets one, and Remote access through Tailscale.
 */
export function Devices() {
  const { state, unavailable, error, retry } = useSettings();
  const [sessions, refresh] = useSignedIn();
  return (
    <>
      {sessions && sessions.length > 0 && (
        <>
          <SettingsHeading>{t('Signed-in browsers and apps')}</SettingsHeading>
          <SettingsCard className="py-1.5">
            <SessionList sessions={sessions} onChange={refresh} />
          </SettingsCard>
        </>
      )}
      <SettingsHeading>{t('Access from other devices')}</SettingsHeading>
      {state ? (
        <>
          <SettingsCard className="py-1.5">
            <LanAccess />
            <PublicAddress />
          </SettingsCard>
          <RemoteAccessSettings />
        </>
      ) : (
        <SettingsCard>
          <SettingsPending unavailable={unavailable} error={error} onRetry={retry} />
        </SettingsCard>
      )}
    </>
  );
}
