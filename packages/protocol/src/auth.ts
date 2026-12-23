// Sign-in to the app itself, over REST (not the WebSocket). One account per install.
//   GET  /api/auth/status  → AuthStatus
//   POST /api/auth/setup   { username, password }  first run only (no account yet) → 204 + session cookie
//   POST /api/auth/login   { username, password, client? }  → 204 + session cookie; 401 { error } on a wrong password.
//        client: 'app' (the iOS app) → 200 AppSignIn instead: the token itself, no cookie. The app keeps it and sends
//        `Authorization: Bearer <token>` on every request and on /ws, /vnc and /voice, without an Origin.
//   POST /api/auth/logout  → 204, clears the cookie
//   POST /api/auth/password  { currentPassword, newPassword } (signed in) → 204; 403 { error } on a wrong current
//        password. Every other session is signed out (its pages close); the asking one stays.
//   GET  /api/auth/sessions  → SessionsList (signed in): the browsers signed in, most recently used first
//   DELETE /api/auth/sessions/<id>  → 204 (signed in); 404 { error } when there is no such session. Signing this
//        browser's own session out also clears its cookie.
// The session cookie is HttpOnly, SameSite=Strict, __Host- prefixed when served over HTTPS. State-changing requests
// from another Origin are refused. /ws, /vnc and /voice require a session, and a socket without an Origin (not a
// browser) only a Bearer token. Cookie and token sessions are the same sessions (Settings → Devices lists both).
import { z } from 'zod';

export const AuthStatusSchema = z.object({
  /** No account yet: the page shows setup. */
  setup: z.boolean(),
  signedIn: z.boolean(),
  username: z.exactOptional(z.string()),
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const CredentialsBodySchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(8).max(256),
});
export type CredentialsBody = z.infer<typeof CredentialsBodySchema>;

/** A sign-in's body: the credentials, and client 'app' for a client that holds the token itself. */
export const LoginBodySchema = CredentialsBodySchema.extend({ client: z.exactOptional(z.enum(['web', 'app'])) });
export type LoginBody = z.infer<typeof LoginBodySchema>;

/** Settings → Account → Change password: the current password, and the new one (8–256, like at setup). */
export const ChangePasswordBodySchema = z.object({
  currentPassword: z.string().max(256),
  newPassword: z.string().min(8).max(256),
});
export type ChangePasswordBody = z.infer<typeof ChangePasswordBodySchema>;

/** The answer to an app's sign-in: its session token, and when it ends unless used (it slides, like the cookie). */
export const AppSignInSchema = z.object({ username: z.string(), token: z.string(), expiresAt: z.string() });
export type AppSignIn = z.infer<typeof AppSignInSchema>;

/** A signed-in browser: userAgent as it signed in (absent when it sent none); current: the one asking. */
export const SignedInSessionSchema = z.object({
  id: z.string(),
  userAgent: z.exactOptional(z.string()),
  createdAt: z.string(),
  lastSeenAt: z.string(),
  expiresAt: z.string(),
  current: z.boolean(),
});
export type SignedInSession = z.infer<typeof SignedInSessionSchema>;

export const SessionsListSchema = z.object({ username: z.string(), sessions: z.array(SignedInSessionSchema) });
export type SessionsList = z.infer<typeof SessionsListSchema>;
