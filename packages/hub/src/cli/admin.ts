import { ApiKeyService } from '../auth/ApiKeyService';
import { ALL_PERMISSIONS, type Permission, type Role } from '../auth/principal';

/** Roles a service account can hold; platform admin is a user flag, not a role to hand out. */
const ASSIGNABLE_ROLES = ['org_admin', 'engineer', 'viewer'] as const;

const USAGE =
  'Usage: xenon-hub admin create-key --org <id> --role <org_admin|engineer|viewer> ' +
  '--name <name> [--scopes a,b]';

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

/** Creates a service account in the organisation and returns its first key, the only copy. */
export async function runAdmin(argv: string[], db: any): Promise<string> {
  const args = parseAdminArgs(argv);
  if (!(await db.organization.findUnique({ where: { id: args.orgId } }))) {
    throw new Error(`Organisation "${args.orgId}" does not exist`);
  }
  const account = await db.serviceAccount.create({
    data: { organizationId: args.orgId, name: args.name, role: args.role, createdBy: 'cli' },
  });
  try {
    const { key } = await new ApiKeyService(db).create({
      orgId: args.orgId,
      owner: { type: 'service_account', id: account.id },
      name: args.name,
      scopes: args.scopes,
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
    const { getDbClient, disconnectDb } = await import('@xenon/core');
    // Validate before touching the database so a typo never needs DATABASE_URL.
    parseAdminArgs(argv);
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL environment variable is required');
    const db = getDbClient();
    try {
      process.stdout.write(`${await runAdmin(argv, db)}\n`);
    } finally {
      await disconnectDb();
    }
    return 0;
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return 1;
  }
}
