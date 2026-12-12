import { AuditService, type AuditSink } from '../audit/AuditService';
import { withAuditContext } from '../audit/context';
import { ApiKeyService } from '../auth/ApiKeyService';
import { UserService } from '../auth/UserService';
import { UserTokenService } from '../auth/UserTokenService';
import { UserSessionService } from '../auth/UserSessionService';
import { MfaService } from '../auth/MfaService';
import { secretsFromEnv } from '../ai/secrets';
import { ALL_PERMISSIONS, type Permission, type Role } from '../auth/principal';

/** Roles a service account can hold; platform admin is a user flag, not a role to hand out. */
const ASSIGNABLE_ROLES = ['org_admin', 'engineer', 'viewer'] as const;

const USAGE =
  'Usage: xenon-hub admin create-key --org <id> --role <org_admin|engineer|viewer> ' +
  '--name <name> [--scopes a,b]\n' +
  '       xenon-hub admin create-user --email <email> --org <id> ' +
  '--role <org_admin|engineer|viewer> [--platform-admin] [--name <name>]\n' +
  '       xenon-hub admin reset-link --email <email>  (needs XENON_PUBLIC_URL)\n' +
  '       xenon-hub admin set-email --email <current> --new-email <new>\n' +
  '       xenon-hub admin reset-mfa --email <email>  (removes the second factor; sign-ins end)\n' +
  '       xenon-hub admin ip-allowlist-off --org <id>  (turns the IP allowlist off; keeps it)\n' +
  '       (create-user reads the password from a prompt, or XENON_ADMIN_PASSWORD when stdin ' +
  'is not a terminal)';

export interface CreateKeyArgs {
  command: 'create-key';
  orgId: string;
  role: Role;
  name: string;
  scopes: Permission[] | 'all';
}

const OPTIONS: Record<string, 'org' | 'role' | 'name' | 'scopes'> = {
  '--org': 'org',
  '--role': 'role',
  '--name': 'name',
  '--scopes': 'scopes',
};

export function parseAdminArgs(argv: string[]): CreateKeyArgs {
  const [command, ...rest] = argv;
  if (!command) throw new Error(USAGE);
  if (command !== 'create-key') throw new Error(`Unknown admin command: ${command}\n${USAGE}`);

  const values: Partial<Record<'org' | 'role' | 'name' | 'scopes', string>> = {};
  for (let i = 0; i < rest.length; i++) {
    const eq = rest[i].indexOf('=');
    const flag = eq < 0 ? rest[i] : rest[i].slice(0, eq);
    const field = OPTIONS[flag];
    if (!field) throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    const value = eq < 0 ? rest[++i] : rest[i].slice(eq + 1);
    if (value === undefined || value === '') throw new Error(`Option ${flag} needs a value`);
    values[field] = value;
  }

  for (const [field, flag] of [
    ['org', '--org'],
    ['role', '--role'],
    ['name', '--name'],
  ] as const) {
    if (!values[field]) throw new Error(`Missing ${flag}\n${USAGE}`);
  }
  if (!(ASSIGNABLE_ROLES as readonly string[]).includes(values.role!)) {
    throw new Error(`Invalid role "${values.role}": use ${ASSIGNABLE_ROLES.join(', ')}`);
  }
  let scopes: Permission[] | 'all' = 'all';
  if (values.scopes !== undefined) {
    const list = values.scopes
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const bad = list.find((s) => !ALL_PERMISSIONS.includes(s as Permission));
    if (bad) throw new Error(`Invalid scope "${bad}": use ${ALL_PERMISSIONS.join(', ')}`);
    if (list.length === 0) throw new Error('Option --scopes needs a value');
    scopes = list as Permission[];
  }
  return {
    command,
    orgId: values.org!,
    role: values.role as Role,
    name: values.name!,
    scopes,
  };
}

export interface CreateUserArgs {
  command: 'create-user';
  email: string;
  orgId: string;
  role: Role;
  name?: string;
  platformAdmin: boolean;
}

const USER_OPTIONS: Record<string, 'email' | 'org' | 'role' | 'name'> = {
  '--email': 'email',
  '--org': 'org',
  '--role': 'role',
  '--name': 'name',
};

export function parseCreateUserArgs(argv: string[]): CreateUserArgs {
  const [command, ...rest] = argv;
  if (command !== 'create-user') throw new Error(USAGE);
  const values: Partial<Record<'email' | 'org' | 'role' | 'name', string>> = {};
  let platformAdmin = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--platform-admin') {
      platformAdmin = true;
      continue;
    }
    const eq = rest[i].indexOf('=');
    const flag = eq < 0 ? rest[i] : rest[i].slice(0, eq);
    const field = USER_OPTIONS[flag];
    if (!field) throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    const value = eq < 0 ? rest[++i] : rest[i].slice(eq + 1);
    if (value === undefined || value === '') throw new Error(`Option ${flag} needs a value`);
    values[field] = value;
  }
  for (const [field, flag] of [
    ['email', '--email'],
    ['org', '--org'],
    ['role', '--role'],
  ] as const) {
    if (!values[field]) throw new Error(`Missing ${flag}\n${USAGE}`);
  }
  if (!(ASSIGNABLE_ROLES as readonly string[]).includes(values.role!)) {
    throw new Error(`Invalid role "${values.role}": use ${ASSIGNABLE_ROLES.join(', ')}`);
  }
  return {
    command,
    email: values.email!,
    orgId: values.org!,
    role: values.role as Role,
    name: values.name,
    platformAdmin,
  };
}

export interface PasswordSource {
  isTTY: boolean;
  env: Record<string, string | undefined>;
  /** Asks for one line without echoing it. */
  prompt: (question: string) => Promise<string>;
}

/** From a prompt (asked twice) on a terminal, else XENON_ADMIN_PASSWORD; never from arguments. */
export async function readAdminPassword(source: PasswordSource): Promise<string> {
  if (source.isTTY) {
    const first = await source.prompt('Password: ');
    const second = await source.prompt('Repeat password: ');
    if (first !== second) throw new Error('Passwords do not match');
    return first;
  }
  const fromEnv = source.env.XENON_ADMIN_PASSWORD;
  if (!fromEnv) {
    throw new Error(
      'No password: run in a terminal to be prompted, or set XENON_ADMIN_PASSWORD when stdin is not a terminal',
    );
  }
  return fromEnv;
}

/** Reads one line from the terminal without echoing it. Prompt goes to stderr. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    let value = '';
    const finish = (fn: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      fn();
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish(() => resolve(value));
        if (ch === '\u0003') return finish(() => reject(new Error('Cancelled')));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

export interface RunAdminIo {
  /** Password for create-user; the CLI entry point reads it before calling. */
  password?: string;
  /** XENON_PUBLIC_URL, the base of the reset link. */
  publicUrl?: string;
  /** Where the changes are audited, as the `system` actor `cli`; the CLI entry point passes it. */
  audit?: AuditSink;
}

const CLI_ACTOR = { type: 'system' as const, id: 'cli' };

/** Creates a user with one membership and returns its id. Nothing is left behind on failure. */
async function runCreateUser(
  argv: string[],
  db: any,
  password: string,
  audit?: AuditSink,
): Promise<string> {
  const args = parseCreateUserArgs(argv);
  if (!(await db.organization.findUnique({ where: { id: args.orgId } }))) {
    throw new Error(`Organisation "${args.orgId}" does not exist`);
  }
  const users = new UserService(db, { audit });
  const user = await users.createUser({
    email: args.email,
    name: args.name,
    password,
    platformAdmin: args.platformAdmin,
  });
  try {
    await users.addMembership(
      user.id,
      args.orgId,
      args.role as 'org_admin' | 'engineer' | 'viewer',
    );
  } catch (err) {
    await db.user.delete({ where: { id: user.id } }).catch(() => undefined);
    throw err;
  }
  return user.id;
}

/** Prints one password-reset link for the user: the whole of stdout. */
async function runResetLink(
  argv: string[],
  db: any,
  publicUrl: string | undefined,
  audit?: AuditSink,
): Promise<string> {
  let email: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const eq = argv[i].indexOf('=');
    const flag = eq < 0 ? argv[i] : argv[i].slice(0, eq);
    if (flag !== '--email') throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    email = eq < 0 ? argv[++i] : argv[i].slice(eq + 1);
    if (!email) throw new Error('Option --email needs a value');
  }
  if (!email) throw new Error(`Missing --email\n${USAGE}`);
  if (!publicUrl) {
    throw new Error("XENON_PUBLIC_URL must be set: the link is built on the Hub's public address");
  }
  const users = new UserService(db, { audit });
  const user = await users.findByEmail(email);
  if (!user) throw new Error(`No user with email ${email.trim().toLowerCase()}`);
  const { url } = await new UserTokenService(db, { publicUrl, users, audit }).createReset(user.id);
  return url;
}

export interface SetEmailArgs {
  command: 'set-email';
  email: string;
  newEmail: string;
}

const SET_EMAIL_OPTIONS: Record<string, 'email' | 'newEmail'> = {
  '--email': 'email',
  '--new-email': 'newEmail',
};

export function parseSetEmailArgs(argv: string[]): SetEmailArgs {
  const [command, ...rest] = argv;
  if (command !== 'set-email') throw new Error(USAGE);
  const values: Partial<Record<'email' | 'newEmail', string>> = {};
  for (let i = 0; i < rest.length; i++) {
    const eq = rest[i].indexOf('=');
    const flag = eq < 0 ? rest[i] : rest[i].slice(0, eq);
    const field = SET_EMAIL_OPTIONS[flag];
    if (!field) throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    const value = eq < 0 ? rest[++i] : rest[i].slice(eq + 1);
    if (value === undefined || value === '') throw new Error(`Option ${flag} needs a value`);
    values[field] = value;
  }
  if (!values.email) throw new Error(`Missing --email\n${USAGE}`);
  if (!values.newEmail) throw new Error(`Missing --new-email\n${USAGE}`);
  return { command, email: values.email, newEmail: values.newEmail };
}

/**
 * Changes a local account's address, so an Entra sign-in denied `email_taken` can create its own
 * user. Prints one confirmation line; nothing secret.
 */
async function runSetEmail(argv: string[], db: any, audit?: AuditSink): Promise<string> {
  const args = parseSetEmailArgs(argv);
  const users = new UserService(db, { audit });
  const user = await users.findByEmail(args.email);
  if (!user) throw new Error(`No user with email ${args.email.trim().toLowerCase()}`);
  const email = await users.setEmail(user.id, args.newEmail);
  return `Changed the email of user ${user.id} to ${email}`;
}

export function parseResetMfaArgs(argv: string[]): { email: string } {
  const [command, ...rest] = argv;
  if (command !== 'reset-mfa') throw new Error(USAGE);
  let email: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const eq = rest[i].indexOf('=');
    const flag = eq < 0 ? rest[i] : rest[i].slice(0, eq);
    if (flag !== '--email') throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    const value = eq < 0 ? rest[++i] : rest[i].slice(eq + 1);
    if (value === undefined || value === '') throw new Error(`Option ${flag} needs a value`);
    email = value;
  }
  if (!email) throw new Error(`Missing --email\n${USAGE}`);
  return { email };
}

/**
 * Removes a person's second factor (ADR-0052): the recovery path when they lost it and no admin
 * can sign in. Their browser sign-ins end; they enroll again where an organisation requires it.
 */
async function runResetMfa(argv: string[], db: any, audit?: AuditSink): Promise<string> {
  const { email } = parseResetMfaArgs(argv);
  const users = new UserService(db, { audit });
  const user = await users.findByEmail(email);
  if (!user) throw new Error(`No user with email ${email.trim().toLowerCase()}`);
  const removed = await new MfaService(db, secretsFromEnv({})).remove(user.id);
  if (!removed) return `User ${user.id} has no second factor`;
  await new UserSessionService(db).revokeAllForUser(user.id);
  await users.recordForUser(user.id, {
    action: 'member.mfa_reset',
    target: { type: 'user', id: user.id },
  });
  return `Removed the second factor of user ${user.id}; their browser sign-ins ended`;
}

export function parseIpAllowlistOffArgs(argv: string[]): { orgId: string } {
  const [command, ...rest] = argv;
  if (command !== 'ip-allowlist-off') throw new Error(USAGE);
  let orgId: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const eq = rest[i].indexOf('=');
    const flag = eq < 0 ? rest[i] : rest[i].slice(0, eq);
    if (flag !== '--org') throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    const value = eq < 0 ? rest[++i] : rest[i].slice(eq + 1);
    if (value === undefined || value === '') throw new Error(`Option ${flag} needs a value`);
    orgId = value;
  }
  if (!orgId) throw new Error(`Missing --org\n${USAGE}`);
  return { orgId };
}

/**
 * Turns an organisation's IP allowlist off (ADR-0053), keeping its entries: the recovery path when
 * a list locked every admin out. Running Hubs apply it within their cache time (about 10 s).
 */
async function runIpAllowlistOff(argv: string[], db: any, audit?: AuditSink): Promise<string> {
  const { orgId } = parseIpAllowlistOffArgs(argv);
  if (!(await db.organization.findUnique({ where: { id: orgId } }))) {
    throw new Error(`Organisation "${orgId}" does not exist`);
  }
  const { count } = await db.orgSecuritySettings.updateMany({
    where: { organizationId: orgId, ipAllowlistEnabled: true },
    data: { ipAllowlistEnabled: false, updatedBy: 'cli' },
  });
  if (count === 0) return `The IP allowlist of ${orgId} was already off`;
  await audit?.record({
    orgId,
    action: 'security.update',
    target: { type: 'organization', id: orgId },
    detail: { ipAllowlistEnabled: false, source: 'cli' },
  });
  return `Turned the IP allowlist of ${orgId} off (its entries are kept)`;
}

/** Creates a service account in the organisation and returns its first key, the only copy. */
export function runAdmin(argv: string[], db: any, io: RunAdminIo = {}): Promise<string> {
  return withAuditContext({ actor: CLI_ACTOR, ip: null }, () => runAdminCommand(argv, db, io));
}

async function runAdminCommand(argv: string[], db: any, io: RunAdminIo): Promise<string> {
  if (argv[0] === 'create-user') {
    if (io.password === undefined) throw new Error('A password is required');
    return runCreateUser(argv, db, io.password, io.audit);
  }
  if (argv[0] === 'reset-link') return runResetLink(argv, db, io.publicUrl, io.audit);
  if (argv[0] === 'set-email') return runSetEmail(argv, db, io.audit);
  if (argv[0] === 'reset-mfa') return runResetMfa(argv, db, io.audit);
  if (argv[0] === 'ip-allowlist-off') return runIpAllowlistOff(argv, db, io.audit);
  const args = parseAdminArgs(argv);
  if (!(await db.organization.findUnique({ where: { id: args.orgId } }))) {
    throw new Error(`Organisation "${args.orgId}" does not exist`);
  }
  const account = await db.serviceAccount.create({
    data: { organizationId: args.orgId, name: args.name, role: args.role, createdBy: 'cli' },
  });
  try {
    const { key } = await new ApiKeyService(db, { audit: io.audit }).create({
      orgId: args.orgId,
      owner: { type: 'service_account', id: account.id },
      name: args.name,
      scopes: args.scopes,
    });
    await io.audit?.record({
      orgId: args.orgId,
      action: 'service_account.create',
      target: { type: 'service_account', id: account.id },
      detail: { name: args.name, role: args.role },
    });
    return key;
  } catch (err) {
    await db.serviceAccount.delete({ where: { id: account.id } }).catch(() => undefined);
    throw err;
  }
}

/** Entry point for `xenon-hub admin ...`: one line on stdout, errors on stderr, exit code. */
export async function runAdminCli(argv: string[]): Promise<number> {
  try {
    const { getDbClient, disconnectDb } = await import('@xenon-device-management/core');
    // Validate before touching the database so a typo never needs DATABASE_URL.
    const isUser = argv[0] === 'create-user';
    const isLink = argv[0] === 'reset-link';
    if (isUser) parseCreateUserArgs(argv);
    else if (argv[0] === 'set-email') parseSetEmailArgs(argv);
    else if (argv[0] === 'reset-mfa') parseResetMfaArgs(argv);
    else if (argv[0] === 'ip-allowlist-off') parseIpAllowlistOffArgs(argv);
    else if (!isLink) parseAdminArgs(argv);
    let password: string | undefined;
    if (isUser) {
      password = await readAdminPassword({
        isTTY: process.stdin.isTTY === true,
        env: process.env,
        prompt: promptHidden,
      });
    }
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL environment variable is required');
    const db = getDbClient();
    try {
      process.stdout.write(
        `${await runAdmin(argv, db, {
          password,
          publicUrl: process.env.XENON_PUBLIC_URL?.trim() || undefined,
          audit: new AuditService(db),
        })}\n`,
      );
    } finally {
      await disconnectDb();
    }
    return 0;
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return 1;
  }
}
