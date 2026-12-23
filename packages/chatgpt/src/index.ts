// @mose/chatgpt: a ChatGPT plan as a model source. Sign-in (auth/), the signed-in account and its refresh (session.ts),
// the fetch that reaches the ChatGPT backend (fetch.ts), the AI SDK model on it (models.ts) and dictation
// (transcribe.ts). The backend in use is
// one value (backend.ts): swapping it for OpenAI's official "Sign in with ChatGPT" changes nothing else here.

export {
  DEVICE_SIGN_IN_TIMEOUT_MS,
  type DeviceCode,
  type DeviceGrant,
  DeviceSignIn,
  type DeviceSignInOptions,
  exchangeDeviceGrant,
  pollDeviceCode,
  requestDeviceCode,
} from './auth/device.ts';
export {
  authorizeUrl,
  codeFromRedirect,
  createPkce,
  exchangeCode,
  type Pkce,
  SIGN_IN_TIMEOUT_MS,
  SignIn,
  type SignInOptions,
} from './auth/sign-in.ts';
export {
  ChatGptAuthError,
  type ChatGptAuthErrorCode,
  type ChatGptTokens,
  jwtClaims,
  refreshTokens,
  savedTokens,
  tokensFrom,
} from './auth/tokens.ts';
export type { DeviceAuthPaths } from './backend.ts';
export { type ChatGptBackend, codexBackend, redirectUri } from './backend.ts';
export { type ChatGptFailure, chatgptFailure } from './errors.ts';
export { backendBody, type ChatGptFetchOptions, chatgptFetch } from './fetch.ts';
export {
  ChatGptImageError,
  type GeneratedImage,
  generateImage,
  IMAGE_SIZES,
  type ImageBackground,
  type ImageErrorCode,
  type ImageQuality,
  type ImageRequest,
  type ImageSize,
  type ImageUsage,
  imageFrom,
  imageRequestBody,
} from './images.ts';
export { type ChatGptModel, chatgptModel, DEFAULT_MODEL, FALLBACK_MODELS, listModels, modelsFrom } from './models.ts';
export { chatgptTools, WEB_SEARCH_TOOL } from './search.ts';
export {
  type ChatGptAccount,
  ChatGptSession,
  type ChatGptSessionOptions,
  REFRESH_MARGIN_MS,
  type TokenStore,
} from './session.ts';
export {
  ChatGptTranscribeError,
  MAX_TRANSCRIBE_ANSWER_BYTES,
  type TranscribeOptions,
  transcribe,
  transcribeForm,
} from './transcribe.ts';
export {
  PLAN_LIMITS_TIMEOUT_MS,
  type PlanLimits,
  PlanLimitsError,
  type PlanWindow,
  planLimitsFrom,
  readPlanLimits,
} from './usage.ts';
