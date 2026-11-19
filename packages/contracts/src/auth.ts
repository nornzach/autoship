export interface AuthUser {
  id: string;
  username: string;
}

export interface AuthCredentials { username: string; password: string }
export interface AuthSetupInput extends AuthCredentials { setupToken: string }
export interface AuthPasswordInput { currentPassword: string; password: string }
export interface AuthSession { token: string; user: AuthUser; expiresAt: string }

const username = { type: 'string', minLength: 3, maxLength: 64, pattern: '\\S' } as const;
const password = { type: 'string', minLength: 12, maxLength: 256 } as const;
// The minimum applies to setting a password, not to distinguishing failed logins.
const passwordAttempt = { type: 'string', maxLength: 256 } as const;
export const authLoginSchema = {
  type: 'object', additionalProperties: false, required: ['username', 'password'],
  properties: { username, password: passwordAttempt },
} as const;
export const authSetupSchema = {
  type: 'object', additionalProperties: false, required: ['setupToken', 'username', 'password'],
  properties: { setupToken: { type: 'string', minLength: 1, maxLength: 4096 }, username, password },
} as const;
export const authPasswordSchema = {
  type: 'object', additionalProperties: false, required: ['currentPassword', 'password'],
  properties: { currentPassword: passwordAttempt, password },
} as const;
const authUserSchema = {
  type: 'object', additionalProperties: false, required: ['id', 'username'],
  properties: { id: { type: 'string', format: 'uuid' }, username },
} as const;
export const authStatusSchema = {
  type: 'object', additionalProperties: false, required: ['initialized'],
  properties: { initialized: { type: 'boolean' } },
} as const;
export const authMeSchema = {
  type: 'object', additionalProperties: false, required: ['user'], properties: { user: authUserSchema },
} as const;
export const authSessionSchema = {
  type: 'object', additionalProperties: false, required: ['token', 'user', 'expiresAt'],
  properties: { token: { type: 'string' }, user: authUserSchema, expiresAt: { type: 'string', format: 'date-time' } },
} as const;
